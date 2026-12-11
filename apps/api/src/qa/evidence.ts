import { PoolClient } from 'pg';
import {
  CriterionDef,
  CriterionResult,
  EvaluationOutcome,
  EvidenceTurn,
  InteractionEvidence,
  ScorecardDef,
  Speaker,
  evidenceDigest,
} from './evaluator';

/**
 * Acceso a datos de QA compartido por el worker (pipeline) y la API (revisión, apelación y
 * calibración). Todas las consultas corren dentro de una transacción con contexto de tenant (RLS).
 */

const VOICE_CHANNELS = ['TELEPHONY', 'VOICEBOT'];

interface ConversationRow {
  id: string;
  channel_type: string;
  status: string;
  detected_language: string;
  detected_intent: string | null;
  assigned_user_id: string | null;
  active_ai_agent_id: string | null;
  had_human_handoff: boolean;
  contact_id: string;
  started_at: Date;
  ended_at: Date;
  has_disposition: boolean;
}

export interface LoadedConversation {
  evidence: InteractionEvidence;
  endedAt: Date;
}

/** Normaliza la evidencia de una interacción: mensajes (texto) o transcripción (voz). */
export async function loadEvidence(client: PoolClient, conversationId: string): Promise<LoadedConversation | null> {
  const cv = (await client.query<ConversationRow>(
    `SELECT cv.id, cv.channel_type::text, cv.status::text, cv.detected_language, cv.detected_intent, cv.assigned_user_id,
            cv.active_ai_agent_id, cv.had_human_handoff, cv.contact_id, cv.started_at,
            COALESCE(cv.closed_at, cv.resolved_at, cv.last_message_at, cv.started_at) AS ended_at,
            EXISTS (SELECT 1 FROM conversation.conversation_dispositions d
                     WHERE d.tenant_id = cv.tenant_id AND d.conversation_id = cv.id) AS has_disposition
       FROM conversation.conversations cv WHERE cv.id = $1`,
    [conversationId],
  )).rows[0];
  if (!cv) return null;

  const isVoice = VOICE_CHANNELS.includes(cv.channel_type);
  const captureGaps: string[] = [];
  let turns: EvidenceTurn[] = [];
  let source: InteractionEvidence['source'] = 'NONE';
  let transcript: InteractionEvidence['transcript'] = null;
  let language = cv.detected_language || 'es';
  let dtmfSession: string | null = null;

  const messages = (await client.query<{
    id: string; sender_type: string; body_text: string; sent_at: Date; ai_interaction_id: string | null; locale: string | null;
  }>(
    `SELECT id, sender_type::text, body_text, sent_at, ai_interaction_id, locale
       FROM conversation.messages
      WHERE conversation_id = $1 AND content_type NOT IN ('INTERNAL_NOTE', 'EVENT')
        AND body_text IS NOT NULL AND length(trim(body_text)) > 0
      ORDER BY sent_at, created_at, id`,
    [conversationId],
  )).rows;
  const messageTurns: EvidenceTurn[] = messages.map((m) => ({
    locator: { type: 'MESSAGE', id: m.id, at: new Date(m.sent_at).toISOString() },
    speaker: m.sender_type as Speaker,
    text: m.body_text,
    confidence: null,
    aiInteractionId: m.ai_interaction_id,
  }));

  if (isVoice) {
    const sessions = (await client.query<{ id: string; dtmf_verified: boolean; recordings: number }>(
      `SELECT cs.id, cs.dtmf_verified,
              (SELECT count(*) FROM conversation.call_recordings r WHERE r.tenant_id = cs.tenant_id AND r.call_session_id = cs.id)::int AS recordings
         FROM conversation.call_sessions cs WHERE cs.conversation_id = $1 ORDER BY cs.started_at`,
      [conversationId],
    )).rows;
    if (sessions.length === 0) captureGaps.push('NO_CALL_SESSION');
    else if (!sessions.some((s) => s.recordings > 0)) captureGaps.push('NO_RECORDING');
    dtmfSession = sessions.find((s) => s.dtmf_verified)?.id ?? null;

    const t = (await client.query<{
      id: string; avg_confidence: string | null; asr_provider: string; asr_model_version: string; language: string;
    }>(
      `SELECT id, avg_confidence::text, asr_provider, asr_model_version, language
         FROM conversation.call_transcripts WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [conversationId],
    )).rows[0];
    if (!t) {
      captureGaps.push('NO_TRANSCRIPT');
    } else {
      const segments = (await client.query<{
        id: string; speaker_type: string | null; start_ms: number; end_ms: number; text_content: string; confidence: string | null;
      }>(
        `SELECT id, speaker_type::text, start_ms, end_ms, text_content, confidence::text
           FROM conversation.transcript_segments WHERE call_transcript_id = $1 ORDER BY segment_index`,
        [t.id],
      )).rows;
      if (segments.length === 0) captureGaps.push('EMPTY_TRANSCRIPT');
      transcript = {
        id: t.id,
        avgConfidence: t.avg_confidence === null ? null : Number(t.avg_confidence),
        asrProvider: t.asr_provider,
        asrModelVersion: t.asr_model_version,
        language: t.language,
      };
      language = t.language || language;
      turns = segments.map((s) => ({
        locator: { type: 'TRANSCRIPT_SEGMENT', id: s.id, transcriptId: t.id, startMs: s.start_ms, endMs: s.end_ms },
        speaker: (s.speaker_type ?? 'UNKNOWN') as Speaker,
        text: s.text_content,
        confidence: s.confidence === null ? null : Number(s.confidence),
        aiInteractionId: null,
      }));
      source = turns.length ? 'TRANSCRIPT' : 'NONE';
    }
    // Un voicebot puede dejar mensajes de texto aunque falte la transcripción
    if (source === 'NONE' && messageTurns.length) {
      turns = messageTurns;
      source = 'MESSAGES';
    }
  } else {
    turns = messageTurns;
    source = turns.length ? 'MESSAGES' : 'NONE';
    if (!turns.length) captureGaps.push('NO_MESSAGES');
  }

  // Verificación de identidad durante la interacción (registro de CRM o DTMF)
  const verification = (await client.query<{ id: string }>(
    `SELECT id FROM crm.contact_identity_verifications
      WHERE contact_id = $1 AND verification_status = 'VERIFIED'
        AND verified_at BETWEEN $2::timestamptz AND $3::timestamptz + interval '1 minute'
      ORDER BY verified_at LIMIT 1`,
    [cv.contact_id, cv.started_at, cv.ended_at],
  )).rows[0];

  // F13-14: cuenta también lo que envió una persona a partir de una sugerencia (mensaje enlazado)
  const aiIds = [...new Set(turns.filter((t) => t.speaker !== 'CONTACT' && t.aiInteractionId).map((t) => t.aiInteractionId!))];
  const citations = aiIds.length
    ? (await client.query<{ ai_interaction_id: string; n: number }>(
        `SELECT i.id AS ai_interaction_id,
                (SELECT count(*) FROM ai.ai_source_citations c WHERE c.tenant_id = i.tenant_id AND c.ai_interaction_id = i.id)::int AS n
           FROM ai.ai_interactions i WHERE i.id = ANY($1::uuid[])`,
        [aiIds],
      )).rows
    : [];

  const hasHuman = turns.some((t) => t.speaker === 'HUMAN_AGENT') || !!cv.assigned_user_id;
  const hasAi = turns.some((t) => t.speaker === 'AI_AGENT') || !!cv.active_ai_agent_id;
  let subjectUserId = cv.assigned_user_id;
  if (!subjectUserId && hasHuman) {
    const r = (await client.query<{ sender_user_id: string | null }>(
      `SELECT sender_user_id FROM conversation.messages
        WHERE conversation_id = $1 AND sender_type = 'HUMAN_AGENT' AND sender_user_id IS NOT NULL
        ORDER BY sent_at DESC LIMIT 1`, [conversationId])).rows[0];
    subjectUserId = r?.sender_user_id ?? null;
  }

  return {
    endedAt: new Date(cv.ended_at),
    evidence: {
      conversationId: cv.id,
      channelType: cv.channel_type,
      status: cv.status,
      language,
      intent: cv.detected_intent,
      hasDisposition: cv.has_disposition,
      hadHumanHandoff: cv.had_human_handoff,
      subjectType: hasHuman ? 'HUMAN_AGENT' : hasAi ? 'AI_AGENT' : null,
      subjectUserId: hasHuman ? subjectUserId : null,
      subjectAiAgentId: !hasHuman && hasAi ? cv.active_ai_agent_id : null,
      source,
      turns,
      transcript,
      isVoice,
      captureGaps,
      identity: verification
        ? { verified: true, locator: { type: 'IDENTITY_VERIFICATION', id: verification.id } }
        : dtmfSession
          ? { verified: true, locator: { type: 'CALL_SESSION', id: dtmfSession } }
          : { verified: false, locator: null },
      aiAnswers: citations.map((c) => ({ aiInteractionId: c.ai_interaction_id, citations: c.n })),
    },
  };
}

interface VersionRow {
  id: string; scorecard_id: string; code: string; version_number: number; status: string; data_origin: string;
  passing_score: string; min_evidence_confidence: string; supported_languages: string[]; created_by: string;
  target_subject_type: string; channel_types: string[];
}

async function criteriaFor(client: PoolClient, versionId: string): Promise<CriterionDef[]> {
  const rows = (await client.query<{
    id: string; criterion_code: string; category: string; description: string; weight_pct: string; is_critical_fail: boolean;
    evaluation_method: string; rule_code: string | null; rule_config: Record<string, unknown>; applicability: CriterionDef['applicability'];
  }>(
    `SELECT id, criterion_code, category, description, weight_pct::text, is_critical_fail, evaluation_method, rule_code,
            rule_config, applicability
       FROM qa.qa_criteria WHERE scorecard_version_id = $1 ORDER BY display_order, criterion_code`,
    [versionId],
  )).rows;
  return rows.map((r) => ({
    id: r.id,
    code: r.criterion_code,
    category: r.category,
    description: r.description,
    weightPct: Number(r.weight_pct),
    isCritical: r.is_critical_fail,
    method: r.evaluation_method as CriterionDef['method'],
    ruleCode: r.rule_code,
    ruleConfig: r.rule_config ?? {},
    applicability: r.applicability ?? {},
  }));
}

const toDef = async (client: PoolClient, v: VersionRow): Promise<ScorecardDef> => ({
  versionId: v.id,
  scorecardId: v.scorecard_id,
  code: v.code,
  versionNumber: v.version_number,
  status: v.status,
  dataOrigin: v.data_origin,
  passingScore: Number(v.passing_score),
  minEvidenceConfidence: Number(v.min_evidence_confidence),
  supportedLanguages: v.supported_languages,
  createdBy: v.created_by,
  criteria: await criteriaFor(client, v.id),
});

const VERSION_SQL = `
  SELECT v.id, v.scorecard_id, s.code, v.version_number, v.status, v.data_origin, v.passing_score::text,
         v.min_evidence_confidence::text, v.supported_languages, v.created_by, s.target_subject_type,
         s.channel_types::text[] AS channel_types
    FROM qa.qa_scorecard_versions v
    JOIN qa.qa_scorecards s ON s.tenant_id = v.tenant_id AND s.id = v.scorecard_id`;

export async function loadScorecardVersion(client: PoolClient, versionId: string): Promise<ScorecardDef | null> {
  const v = (await client.query<VersionRow>(`${VERSION_SQL} WHERE v.id = $1`, [versionId])).rows[0];
  return v ? toDef(client, v) : null;
}

/**
 * Versión publicada y operativa aplicable: sujeto (o HYBRID) y canal; gana la específica del
 * canal y, a igualdad, la aprobada más recientemente. Nunca usa datos de demostración ni sintéticos.
 */
export async function selectPublishedScorecard(
  client: PoolClient, subjectType: string, channelType: string,
): Promise<ScorecardDef | null> {
  const v = (await client.query<VersionRow>(
    `${VERSION_SQL}
      WHERE v.status = 'PUBLISHED' AND v.data_origin = 'OPERATIONAL' AND s.is_active
        AND s.target_subject_type IN ($1, 'HYBRID')
        AND (cardinality(s.channel_types) = 0 OR $2::channel.channel_type = ANY (s.channel_types))
      ORDER BY (cardinality(s.channel_types) > 0) DESC, (s.target_subject_type = $1) DESC, v.approved_at DESC
      LIMIT 1`,
    [subjectType, channelType],
  )).rows[0];
  return v ? toDef(client, v) : null;
}

export interface PersistOptions {
  evaluatorUserId?: string | null;
  supersedesEvaluationId?: string | null;
  correlationId?: string | null;
  summaryNotes?: string | null;
}

/** Inserta una evaluación inmutable con sus resultados por criterio. */
export async function persistEvaluation(
  client: PoolClient,
  tenantId: string,
  ev: InteractionEvidence,
  sc: ScorecardDef,
  outcome: EvaluationOutcome,
  opts: PersistOptions = {},
): Promise<string> {
  const digest = evidenceDigest(ev);
  const calib = outcome.evaluatorType === 'HUMAN_QA' || outcome.evaluatorType === 'APPEAL_REVIEW'
    ? 'NOT_APPLICABLE'
    : (await client.query<{ s: string }>(`SELECT qa.calibration_state($1, $2, $3) AS s`,
        [sc.versionId, outcome.engine.code, outcome.engine.version])).rows[0].s;
  const ins = await client.query<{ id: string }>(
    `INSERT INTO qa.qa_evaluations (
       tenant_id, conversation_id, scorecard_version_id, evaluated_subject_type, evaluated_user_id, evaluated_ai_agent_id,
       evaluator_type, evaluator_user_id, evaluation_status, total_score, passed, critical_fail_triggered, summary_notes,
       engine_code, engine_version, confidence, limitations, evidence_manifest, evidence_sha256, scored_weight_pct,
       calibration_state, review_reasons, supersedes_evaluation_id, correlation_id, data_origin
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::jsonb, $18::jsonb, $19, $20,
               $21, $22, $23, $24, 'OPERATIONAL')
     RETURNING id`,
    [
      tenantId, ev.conversationId, sc.versionId, ev.subjectType ?? 'HUMAN_AGENT', ev.subjectUserId, ev.subjectAiAgentId,
      outcome.evaluatorType, opts.evaluatorUserId ?? null, outcome.status, outcome.totalScore, outcome.passed, outcome.criticalFail,
      opts.summaryNotes ?? null, outcome.engine.code, outcome.engine.version, outcome.confidence,
      JSON.stringify(outcome.limitations), JSON.stringify(digest.manifest), digest.sha256, outcome.scoredWeightPct,
      calib, outcome.reviewReasons, opts.supersedesEvaluationId ?? null, opts.correlationId ?? null,
    ],
  );
  const evaluationId = ins.rows[0].id;
  for (const it of outcome.items) await insertItem(client, tenantId, evaluationId, it);
  return evaluationId;
}

async function insertItem(client: PoolClient, tenantId: string, evaluationId: string, it: CriterionResult): Promise<void> {
  const loc = it.locator;
  await client.query(
    `INSERT INTO qa.qa_evaluation_items (
       tenant_id, evaluation_id, criterion_id, score_awarded, max_score, passed, critical_failed, evidence_excerpt,
       evidence_message_id, evidence_timestamp_ms, rationale, result, evaluation_method, evidence_locator, confidence, limitation
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15, $16)`,
    [
      tenantId, evaluationId, it.criterionId, it.scoreAwarded, it.maxScore, it.passed, it.criticalFailed, it.excerpt,
      loc?.type === 'MESSAGE' ? loc.id : null, loc?.type === 'TRANSCRIPT_SEGMENT' ? loc.startMs : null,
      it.rationale, it.result, it.method, loc ? JSON.stringify(loc) : null, it.confidence, it.limitation,
    ],
  );
}
