import { INestApplication } from '@nestjs/common';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseService } from '../src/database/database.service';
import { WorkerDb } from '../src/messaging/worker-db';
import { createConfiguredApp } from '../src/main';
import { evidenceDigest, SemanticEngine } from '../src/qa/evaluator';
import { loadEvidence } from '../src/qa/evidence';
import { QaPipeline } from '../src/qa/pipeline';
import { adminTokens, freshTotp, login, loginFull } from './helpers/auth';
import { createUserWithPassword } from './helpers/users';

/** F13-21: la clave demo publicada ya no vale para cuentas nuevas; esta es solo de prueba. */
const NEW_USER_PASSWORD = 'ClaveDePrueba2026!';

/**
 * Fase 5 — QA automática, cobertura con excepciones, calibración y apelaciones (API, worker y base reales).
 * Interacciones SINTÉTICAS creadas por la prueba (sin datos personales reales). Base desechable.
 * El motor semántico de QA-08 es un MOCK de prueba identificado como tal (MOCK-TEST-ONLY).
 */
const ACME = '11111111-1111-1111-1111-111111111111';
const NOVA = '22222222-2222-2222-2222-222222222222';
const run = randomBytes(3).toString('hex').toUpperCase();
const workerErrors: string[] = [];
/** Registro del worker en la prueba: descarta lo informativo y conserva los errores para mostrarlos si una aserción falla. */
const silent = { log: (level: string, event: string, data?: Record<string, unknown>) => {
  if (level === 'error') workerErrors.push(`${event} ${JSON.stringify(data)}`);
} };

const CRITERIA = [
  { code: 'SALUDO_AUTENTICACION', category: 'PROTOCOLO', description: 'Saludo inicial', weightPct: 15, method: 'DETERMINISTIC', ruleCode: 'GREETING_PRESENT' },
  { code: 'CLASIFICACION', category: 'NECESIDAD', description: 'Interacción clasificada', weightPct: 10, method: 'DETERMINISTIC', ruleCode: 'CONVERSATION_CLASSIFIED' },
  { code: 'EXACTITUD', category: 'RESPUESTA', description: 'Respuesta exacta (semántico)', weightPct: 20, method: 'SEMANTIC' },
  { code: 'PRIVACIDAD', category: 'CUMPLIMIENTO', description: 'Identidad verificada', weightPct: 15, method: 'DETERMINISTIC', ruleCode: 'IDENTITY_VERIFIED' },
  { code: 'CONOCIMIENTO_CITAS', category: 'CONOCIMIENTO', description: 'Cita fuentes', weightPct: 10, method: 'DETERMINISTIC', ruleCode: 'KNOWLEDGE_CITED' },
  { code: 'RESOLUCION_CIERRE', category: 'RESOLUCION', description: 'Cierre', weightPct: 10, method: 'DETERMINISTIC', ruleCode: 'CLOSING_PRESENT',
    applicability: { requiresComplete: true } },
  { code: 'ESCALAMIENTO', category: 'RESOLUCION', description: 'Escala si se pide', weightPct: 5, method: 'DETERMINISTIC', ruleCode: 'HANDOFF_WHEN_REQUESTED' },
  { code: 'ERRORES_CRITICOS', category: 'RIESGO', description: 'Sin datos sensibles', weightPct: 15, method: 'DETERMINISTIC', ruleCode: 'NO_SENSITIVE_DATA_EXPOSED',
    isCritical: true },
];

describe('Fase 5 — QA automática, cobertura, calibración y apelaciones (API, worker y base reales)', () => {
  let app: INestApplication;
  let db: DatabaseService;
  const workerDb = new WorkerDb();
  const pipeline = new QaPipeline(workerDb, silent);
  let designer: string; // diseña la rúbrica (QA_LEAD sintético con MFA)
  let approver: string; // aprueba, revisa y resuelve (QA_LEAD sintético con MFA)
  let approverId: string;
  let designerId: string;
  let agent: string;
  let agentId: string;
  let novaAdmin: string;
  let contactId: string; // contacto con identidad: se usa en interacciones con verificación
  let plainContactId: string; // contacto sin verificaciones: interacciones sin verificación de identidad
  let identityId: string;
  const ch: Record<string, string> = {};
  const conv: Record<string, string> = {};
  const state: Record<string, any> = {};

  const http = () => app.getHttpServer();
  const api = (token: string) => ({
    get: (url: string) => request(http()).get(url).set('Authorization', `Bearer ${token}`),
    post: (url: string, body?: object) => request(http()).post(url).set('Authorization', `Bearer ${token}`).send(body ?? {}),
    put: (url: string, body?: object) => request(http()).put(url).set('Authorization', `Bearer ${token}`).send(body ?? {}),
  });
  const q = <R = any>(sql: string, params: unknown[] = [], tenant = ACME) =>
    db.withTenantTx({ tenantId: tenant, actorId: null, correlationId: `test-f5-${run}` }, async (c) => (await c.query(sql, params)).rows as R[]);
  const sqlError = async (sql: string, params: unknown[] = []) => {
    try {
      await q(sql, params);
      return null;
    } catch (err) {
      return (err as { code?: string }).code ?? 'ERR';
    }
  };

  async function qaLead(label: string): Promise<{ token: string; id: string }> {
    const roles = await api(adminTokens().acmeAdmin).get('/api/v1/admin/roles');
    const role = (roles.body.items as Array<{ id: string; code: string }>).find((r) => r.code === 'QA_LEAD')!;
    const email = `f5.${label}.${run.toLowerCase()}@acmefin.co`;
    const created = await createUserWithPassword(http(), adminTokens().acmeAdmin, { email, fullName: `QA sintético ${label}`, roleIds: [role.id] }, NEW_USER_PASSWORD);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const first = await login(http(), email, 'acme-fin-co', NEW_USER_PASSWORD);
    const start = await api(first.body.accessToken).post('/api/v1/auth/mfa/enrollment');
    const confirm = await api(first.body.accessToken).post('/api/v1/auth/mfa/enrollment/confirm', { code: await freshTotp(start.body.secret) });
    expect(confirm.status, JSON.stringify(confirm.body)).toBe(201);
    return { token: confirm.body.accessToken, id: created.body.id };
  }

  /** Interacción sintética: conversación + mensajes (texto) o llamada + transcripción (voz). */
  async function interaction(key: string, o: {
    channel?: string; status?: string; language?: string; intent?: string | null; assigned?: string | null;
    messages?: Array<[string, string]>; verified?: boolean;
    call?: { recording?: boolean; transcript?: Array<[string, string, number]>; avgConfidence?: number; language?: string };
  }) {
    const channel = o.channel ?? 'WHATSAPP';
    const [c] = await q<{ id: string }>(
      `INSERT INTO conversation.conversations (tenant_id, contact_id, channel_account_id, channel_type, status, assigned_user_id,
         detected_language, detected_intent, started_at, resolved_at, closed_at, last_message_at, metadata)
       VALUES ($1, $2, $3, $4::channel.channel_type, $5::conversation.conversation_status, $6, $7, $8, now() - interval '50 minutes',
               CASE WHEN $5::text IN ('RESOLVED', 'CLOSED') THEN now() - interval '5 minutes' END,
               CASE WHEN $5::text = 'CLOSED' THEN now() - interval '4 minutes' END, now() - interval '6 minutes',
               jsonb_build_object('synthetic', 'F5-' || $9::text))
       RETURNING id`,
      [ACME, o.verified ? contactId : plainContactId, ch[channel], channel, o.status ?? 'RESOLVED', o.assigned === undefined ? agentId : o.assigned,
        o.language ?? 'es', o.intent === undefined ? 'GENERAL_SUPPORT_INQUIRY' : o.intent, `${run}-${key}`]);
    conv[key] = c.id;
    for (const [i, [speaker, text]] of (o.messages ?? []).entries()) {
      await q(
        `INSERT INTO conversation.messages (tenant_id, conversation_id, channel_account_id, channel_type, direction, sender_type,
           sender_contact_id, sender_user_id, body_text, sent_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() - interval '45 minutes' + make_interval(secs => $10))`,
        [ACME, c.id, ch[channel], channel, speaker === 'CONTACT' ? 'INBOUND' : 'OUTBOUND', speaker,
          speaker === 'CONTACT' ? (o.verified ? contactId : plainContactId) : null, speaker === 'HUMAN_AGENT' ? agentId : null, text, i * 30]);
    }
    if (o.verified) {
      await q(
        `INSERT INTO crm.contact_identity_verifications (tenant_id, contact_id, contact_identity_id, verification_method,
           verification_status, verified_at) VALUES ($1, $2, $3, 'OTP_SMS', 'VERIFIED', now() - interval '40 minutes')`,
        [ACME, contactId, identityId]);
    }
    if (o.call) {
      const [cs] = await q<{ id: string }>(
        `INSERT INTO conversation.call_sessions (tenant_id, conversation_id, channel_account_id, provider_call_id, direction, call_status,
           started_at, ended_at) VALUES ($1, $2, $3, $4, 'INBOUND', 'COMPLETED', now() - interval '50 minutes', now() - interval '6 minutes')
         RETURNING id`, [ACME, c.id, ch[channel], `SINT-${run}-${key}`]);
      state[`call-${key}`] = cs.id;
      if (o.call.recording) {
        await q(`INSERT INTO conversation.call_recordings (tenant_id, call_session_id, storage_uri, sha256_hash, duration_sec, file_size_bytes)
                 VALUES ($1, $2, 'sintetico://grabacion-de-prueba', $3, 600, 1024)`, [ACME, cs.id, '0'.repeat(64)]);
      }
      if (o.call.transcript) await addTranscript(key, o.call.transcript, o.call.avgConfidence ?? 0.9, o.call.language ?? 'es');
    }
    return c.id;
  }

  async function addTranscript(key: string, segments: Array<[string, string, number]>, avg: number, language = 'es') {
    const [t] = await q<{ id: string }>(
      `INSERT INTO conversation.call_transcripts (tenant_id, call_session_id, conversation_id, asr_provider, asr_model_version, language,
         full_text, avg_confidence) VALUES ($1, $2, $3, 'ASR-SINTETICO-PRUEBA', 'test-0', $4, $5, $6) RETURNING id`,
      [ACME, state[`call-${key}`], conv[key], language, segments.map((s) => s[1]).join(' '), avg]);
    for (const [i, [speaker, text, conf]] of segments.entries()) {
      await q(
        `INSERT INTO conversation.transcript_segments (tenant_id, call_transcript_id, segment_index, speaker_label, speaker_type,
           start_ms, end_ms, text_content, confidence) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [ACME, t.id, i, speaker === 'CONTACT' ? 'spk_0' : 'spk_1', speaker, i * 4000, i * 4000 + 3500, text, conf]);
    }
  }

  const coverage = async (key: string) =>
    (await q(`SELECT * FROM qa.qa_interaction_coverage WHERE conversation_id = $1`, [conv[key]]))[0];
  const autoEval = async (key: string) =>
    (await q(`SELECT * FROM qa.qa_evaluations WHERE conversation_id = $1 AND evaluator_type IN ('AUTOMATED_RULES', 'AI_AUTOMATED')`, [conv[key]]))[0];
  const runFor = (...keys: string[]) => pipeline.runOnce(new Date(), { conversationIds: keys.map((k) => conv[k]) });

  async function publishedScorecard(changeSummary: string, scorecardId?: string) {
    const body = {
      ...(scorecardId ? { scorecardId } : { code: `TEST-QA-${run}` }),
      name: `Scorecard FICTICIO de prueba ${run}`, targetSubjectType: 'HYBRID', channelTypes: [], passingScore: 80,
      minEvidenceConfidence: 0.6, supportedLanguages: ['es', 'en'], changeSummary, criteria: CRITERIA,
      reason: 'Scorecard sintético para pruebas de la Fase 5',
    };
    const draft = await api(designer).post('/api/v1/qa/scorecards', body);
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const ok = await api(approver).post(`/api/v1/qa/scorecard-versions/${draft.body.id}/publish`, {
      approvalReference: `ACTA-QA-SINT-${run}`, reason: 'Aprobación sintética (cuatro ojos) de prueba',
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    return draft.body as { id: string; scorecardId: string; versionNumber: number };
  }

  beforeAll(async () => {
    app = await createConfiguredApp();
    await app.init();
    db = app.get(DatabaseService);
    ({ novaAdmin } = adminTokens());
    agent = await loginFull(http(), 'agente1@acmefin.co', 'acme-fin-co');
    agentId = (await api(agent).get('/api/v1/me')).body.userId;
    ({ token: designer, id: designerId } = await qaLead('disenio'));
    ({ token: approver, id: approverId } = await qaLead('aprobacion'));
    for (const c of ['WHATSAPP', 'TELEPHONY', 'WEB_CHAT']) {
      ch[c] = (await q<{ id: string }>(`SELECT id FROM channel.channel_accounts WHERE channel_type = $1 ORDER BY created_at LIMIT 1`, [c]))[0].id;
    }
    const ident = (await q<{ id: string; contact_id: string }>(`SELECT id, contact_id FROM crm.contact_identities ORDER BY created_at LIMIT 1`))[0];
    identityId = ident.id;
    contactId = ident.contact_id;
    plainContactId = (await q<{ id: string }>(
      `SELECT c.id FROM crm.contacts c WHERE c.id <> $1
          AND NOT EXISTS (SELECT 1 FROM crm.contact_identity_verifications v WHERE v.contact_id = c.id)
        ORDER BY c.created_at LIMIT 1`, [contactId]))[0].id;
  });

  afterAll(async () => {
    await app?.close();
    await workerDb.close();
  });

  it('QA-01: sin scorecard publicado la interacción NO desaparece: excepción con motivo; el seed sintético no se publica; la demo está marcada', async () => {
    await interaction('A', {
      verified: true,
      messages: [['CONTACT', 'Necesito saber el saldo de mi cuenta'], ['HUMAN_AGENT', 'Hola, buenos días. Con gusto te ayudo.'],
        ['HUMAN_AGENT', 'Ya validé tu identidad; el saldo está disponible en la app. ¿Algo más en lo que pueda ayudarte?']],
    });
    // Este bloque solo es determinista si aún no hay otro scorecard operativo publicado en la base
    const published = await q(`SELECT 1 FROM qa.qa_scorecard_versions WHERE status = 'PUBLISHED' AND data_origin = 'OPERATIONAL'`);
    if (published.length === 0) {
      await runFor('A');
      expect(await coverage('A')).toMatchObject({ eligibility: 'ELIGIBLE', auto_status: 'EXCEPTION', exception_code: 'NO_PUBLISHED_SCORECARD',
        exception_retryable: true, capture_status: 'CAPTURED' });
      const audit = await q(`SELECT 1 FROM audit.audit_events WHERE action = 'QA_COVERAGE_EXCEPTION' AND resource_id = $1`, [conv.A]);
      expect(audit.length).toBe(1);
    }
    // El scorecard sintético de desarrollo existe en borrador y la base impide publicarlo
    const synth = await q<{ id: string }>(`SELECT v.id FROM qa.qa_scorecard_versions v WHERE v.data_origin = 'SYNTHETIC_DEV' LIMIT 1`);
    expect(synth.length).toBe(1);
    const pub = await api(approver).post(`/api/v1/qa/scorecard-versions/${synth[0].id}/publish`, {
      approvalReference: 'NO-DEBE-PUBLICARSE', reason: 'Intento de publicar el scorecard sintético' });
    expect(pub.status).toBe(409);
    // Las evaluaciones semilla quedan marcadas como demostración y fuera de los datos operativos
    const all = await api(approver).get('/api/v1/qa/evaluations?origin=SEED_DEMO&limit=100');
    expect(all.body.total).toBeGreaterThanOrEqual(20);
    expect(all.body.items.every((e: any) => e.is_demo === true)).toBe(true);
    const ops = await api(approver).get('/api/v1/qa/evaluations?origin=OPERATIONAL&limit=100');
    expect(ops.body.items.some((e: any) => e.data_origin !== 'OPERATIONAL')).toBe(false);
    // La demo no se calibra ni se apela
    const seedEval = all.body.items[0].id as string;
    expect((await api(approver).post(`/api/v1/qa/evaluations/${seedEval}/calibrate`, {
      calibratedScore: 50, agreementStatus: 'MAJOR_DISCREPANCY', disagreementNotes: 'Intento sobre dato de demostración' })).status).toBe(409);
  });

  it('QA-02: scorecards versionados con cuatro ojos, MFA y motivo; publicada = inmutable; la versión nueva retira la anterior', async () => {
    // Pesos que no suman 100 → no se publica
    const bad = await api(designer).post('/api/v1/qa/scorecards', {
      code: `TEST-QA-BAD-${run}`, name: 'Pesos inválidos', targetSubjectType: 'HYBRID', passingScore: 80, changeSummary: 'pesos que no suman',
      criteria: [{ ...CRITERIA[0], weightPct: 50 }], reason: 'Borrador sintético con pesos inválidos',
    });
    expect(bad.status).toBe(201);
    const badPub = await api(approver).post(`/api/v1/qa/scorecard-versions/${bad.body.id}/publish`, { approvalReference: 'X-1', reason: 'Intento con pesos inválidos' });
    expect(badPub.status).toBe(409);
    expect(JSON.stringify(badPub.body)).toContain('sumar 100');
    // Asesor → 403; administración sin permiso de QA → 403
    expect((await api(agent).post('/api/v1/qa/scorecards', {})).status).toBe(403);
    expect((await api(adminTokens().acmeAdmin).post(`/api/v1/qa/scorecard-versions/${bad.body.id}/publish`, {})).status).toBe(403);

    const v1 = await publishedScorecard('Versión 1 sintética');
    // Autoaprobación prohibida
    const v2draft = await api(designer).post('/api/v1/qa/scorecards', {
      scorecardId: v1.scorecardId, name: 'Versión 2', targetSubjectType: 'HYBRID', passingScore: 80, supportedLanguages: ['es', 'en'],
      changeSummary: 'Versión 2 sintética', criteria: CRITERIA, reason: 'Nueva versión sintética de la rúbrica',
    });
    expect(v2draft.status, JSON.stringify(v2draft.body)).toBe(201);
    expect(v2draft.body.versionNumber).toBe(2);
    const self = await api(designer).post(`/api/v1/qa/scorecard-versions/${v2draft.body.id}/publish`, { approvalReference: 'X-2', reason: 'Intento de autoaprobación' });
    expect(self.status).toBe(409);
    expect(JSON.stringify(self.body)).toContain('Cuatro ojos');
    const ok = await api(approver).post(`/api/v1/qa/scorecard-versions/${v2draft.body.id}/publish`, { approvalReference: `ACTA-QA-V2-${run}`, reason: 'Aprobación sintética v2' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const versions = await q<{ id: string; status: string }>(`SELECT id, status FROM qa.qa_scorecard_versions WHERE scorecard_id = $1 ORDER BY version_number`, [v1.scorecardId]);
    expect(versions.map((v) => v.status)).toEqual(['RETIRED', 'PUBLISHED']);
    // Inmutabilidad (base): ni criterios ni nota de una versión publicada
    expect(await sqlError(`UPDATE qa.qa_criteria SET weight_pct = 1 WHERE scorecard_version_id = $1`, [v2draft.body.id])).toBe('42501');
    expect(await sqlError(`UPDATE qa.qa_scorecard_versions SET passing_score = 10 WHERE id = $1`, [v2draft.body.id])).toBe('42501');
    expect(await sqlError(`DELETE FROM qa.qa_scorecard_versions WHERE id = $1`, [v2draft.body.id])).toBe('42501');
    // Auditoría con motivo
    const audit = await q<{ action: string; reason: string }>(
      `SELECT action, reason FROM audit.audit_events WHERE resource_id = $1 ORDER BY created_at`, [v2draft.body.id]);
    expect(audit.map((a) => a.action)).toEqual(['QA_SCORECARD_PROPOSED', 'QA_SCORECARD_PUBLISHED']);
    expect(audit[1].reason).toBe('Aprobación sintética v2');
    state.version = v2draft.body.id;
    state.scorecardId = v1.scorecardId;
  });

  it('QA-03: evaluación automática con todos los campos exigidos, evidencia verificable, idempotente y auditada', async () => {
    await interaction('B', {
      messages: [['CONTACT', 'Hola, ¿mi tarjeta está activa?'],
        ['HUMAN_AGENT', 'Hola, buenas tardes. Su tarjeta 4111 1111 1111 1111 está activa. ¿Algo más?']],
    });
    await interaction('V', {
      channel: 'TELEPHONY', verified: true,
      call: { recording: true, avgConfidence: 0.9, transcript: [['CONTACT', 'quiero saber mi saldo', 0.95],
        ['HUMAN_AGENT', 'hola buenos días con gusto le ayudo', 0.88], ['HUMAN_AGENT', 'algo más en lo que pueda ayudarle', 0.91]] },
    });
    const r = await runFor('A', 'B', 'V');
    expect(r.errors, workerErrors.join('\n')).toBe(0);
    for (const k of ['A', 'B', 'V']) expect((await coverage(k)).auto_status).toBe('EVALUATED');

    const a = await autoEval('A');
    // interactionId, tenant, rúbrica/versión, evaluador/versión, fecha, puntaje, resultado por criterio, evidencia, confianza/limitación, críticos
    expect(a).toMatchObject({ conversation_id: conv.A, tenant_id: ACME, scorecard_version_id: state.version, evaluator_type: 'AUTOMATED_RULES',
      engine_code: 'QA_RULES', engine_version: '1.0.0', data_origin: 'OPERATIONAL', evaluated_user_id: agentId, evaluation_status: 'NEEDS_HUMAN_REVIEW',
      critical_fail_triggered: false, calibration_state: 'UNCALIBRATED' });
    expect(a.evaluated_at).toBeTruthy();
    expect(Number(a.total_score)).toBe(100);
    expect(a.passed).toBeNull(); // el criterio semántico no se evaluó: sin veredicto hasta la revisión humana
    expect(a.limitations).toContain('SEMANTIC_ENGINE_NOT_CONFIGURED');
    expect(a.review_reasons).toEqual(['CRITERIA_NOT_EVALUATED']);
    const items = await q(`SELECT c.criterion_code, i.result, i.evidence_locator, i.confidence, i.limitation FROM qa.qa_evaluation_items i
                            JOIN qa.qa_criteria c ON c.id = i.criterion_id WHERE i.evaluation_id = $1`, [a.id]);
    expect(items).toHaveLength(CRITERIA.length);
    const byCode = Object.fromEntries(items.map((i: any) => [i.criterion_code, i]));
    expect(byCode.SALUDO_AUTENTICACION).toMatchObject({ result: 'PASS', evidence_locator: { type: 'MESSAGE' } });
    expect(byCode.PRIVACIDAD).toMatchObject({ result: 'PASS', evidence_locator: { type: 'IDENTITY_VERIFICATION' } });
    expect(byCode.EXACTITUD).toMatchObject({ result: 'NOT_EVALUATED', limitation: 'SEMANTIC_ENGINE_NOT_CONFIGURED' });
    expect(byCode.CONOCIMIENTO_CITAS.result).toBe('NOT_APPLICABLE');
    // Evidencia verificable: la huella se recalcula desde la base y coincide
    const recomputed = await db.withTenantTx({ tenantId: ACME, actorId: null, correlationId: null }, async (c) => evidenceDigest((await loadEvidence(c, conv.A))!.evidence));
    expect(recomputed.sha256).toBe(a.evidence_sha256);
    expect(JSON.stringify(a.evidence_manifest)).not.toContain('saldo'); // solo hashes y localizadores

    // Error crítico: enmascarado, revisión humana y aviso a QA por la Outbox (sin sanción)
    const b = await autoEval('B');
    expect(b).toMatchObject({ critical_fail_triggered: true, passed: false, evaluation_status: 'NEEDS_HUMAN_REVIEW' });
    expect(b.review_reasons).toEqual(expect.arrayContaining(['CRITICAL_FAIL']));
    const crit = (await q(`SELECT i.evidence_excerpt, i.critical_failed FROM qa.qa_evaluation_items i JOIN qa.qa_criteria c ON c.id = i.criterion_id
                           WHERE i.evaluation_id = $1 AND c.criterion_code = 'ERRORES_CRITICOS'`, [b.id]))[0];
    expect(crit.critical_failed).toBe(true);
    expect(crit.evidence_excerpt).not.toMatch(/\d/);
    const events = await q(`SELECT event_type FROM integration.outbox_events WHERE aggregate_id = $1`, [b.id]);
    expect(events.map((e: any) => e.event_type)).toContain('QaEvaluationReviewRequired');
    expect((await coverage('B'))).toMatchObject({ human_review_status: 'REQUIRED' });

    // Voz: localizadores de segmento y confianza ASR
    const v = await autoEval('V');
    const vs = (await q(`SELECT i.evidence_locator, i.confidence FROM qa.qa_evaluation_items i JOIN qa.qa_criteria c ON c.id = i.criterion_id
                         WHERE i.evaluation_id = $1 AND c.criterion_code = 'SALUDO_AUTENTICACION'`, [v.id]))[0];
    expect(vs.evidence_locator).toMatchObject({ type: 'TRANSCRIPT_SEGMENT', startMs: 4000 });
    expect(Number(vs.confidence)).toBe(0.88);

    // Idempotencia: otra pasada no crea evaluaciones nuevas; un INSERT duplicado lo rechaza la base
    await runFor('A', 'B', 'V');
    const count = await q(`SELECT count(*)::int AS n FROM qa.qa_evaluations WHERE conversation_id = ANY ($1::uuid[])`, [[conv.A, conv.B, conv.V]]);
    expect(count[0].n).toBe(3);
    const audit = await q(`SELECT 1 FROM audit.audit_events WHERE action = 'QA_EVALUATION_RECORDED' AND resource_id = $1`, [a.id]);
    expect(audit.length).toBe(1);
    state.evalA = a.id;
    state.evalB = b.id;
  });

  it('QA-04: cobertura separada — sin audio/transcripción, baja calidad, otro idioma y sin participación; denominadores claros', async () => {
    await interaction('NOAUDIO', { channel: 'TELEPHONY', call: {} });
    await interaction('LOWQ', { channel: 'TELEPHONY', call: { recording: true, avgConfidence: 0.35,
      transcript: [['CONTACT', 'ruido', 0.3], ['HUMAN_AGENT', 'hola buenos días', 0.4]] } });
    await interaction('PT', { language: 'pt', messages: [['CONTACT', 'Olá, preciso de ajuda'], ['HUMAN_AGENT', 'Olá, bom dia!']] });
    await interaction('NOBODY', { status: 'ABANDONED', assigned: null, messages: [['CONTACT', 'Hola, ¿hay alguien?']] });
    await runFor('NOAUDIO', 'LOWQ', 'PT', 'NOBODY');
    expect(await coverage('NOAUDIO')).toMatchObject({ auto_status: 'EXCEPTION', exception_code: 'NO_EVIDENCE', exception_retryable: true,
      capture_status: 'MISSING' });
    expect((await coverage('NOAUDIO')).capture_gaps).toEqual(expect.arrayContaining(['NO_RECORDING', 'NO_TRANSCRIPT']));
    expect(await coverage('LOWQ')).toMatchObject({ exception_code: 'LOW_QUALITY_EVIDENCE', human_review_status: 'REQUIRED' });
    expect(await coverage('PT')).toMatchObject({ exception_code: 'UNSUPPORTED_LANGUAGE', human_review_status: 'REQUIRED' });
    expect(await coverage('NOBODY')).toMatchObject({ eligibility: 'NOT_ELIGIBLE', ineligibility_reason: 'NO_AGENT_PARTICIPATION',
      auto_status: 'NOT_APPLICABLE' });
    // La transcripción llega después: la excepción reintentable se reevalúa
    await addTranscript('NOAUDIO', [['CONTACT', 'necesito ayuda', 0.9], ['HUMAN_AGENT', 'hola buenos días', 0.9]], 0.9);
    await runFor('NOAUDIO');
    expect(await coverage('NOAUDIO')).toMatchObject({ auto_status: 'EVALUATED', exception_code: null, attempts: 2 });
    expect((await coverage('NOAUDIO')).capture_gaps).toContain('NO_RECORDING'); // la grabación sigue faltando y se reporta

    // Panel: elegibles = evaluadas + excepciones + pendientes de procesar (nada sale del denominador)
    const d = await api(approver).get('/api/v1/qa/dashboard?days=7');
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    const c = d.body.coverage;
    expect(c.eligible).toBe(c.auto_evaluated + c.exceptions + c.not_yet_processed);
    expect(c.finished).toBe(c.eligible + c.not_eligible);
    expect(c.fullyAccounted).toBe(c.not_yet_processed === 0);
    const codes = d.body.exceptions.map((e: any) => e.exception_code);
    expect(codes).toEqual(expect.arrayContaining(['LOW_QUALITY_EVIDENCE', 'UNSUPPORTED_LANGUAGE']));
    expect(d.body.engine.semantic).toBe('NONE');
    expect(d.body.excludedDemoData.evaluations).toBeGreaterThanOrEqual(20);
    const list = await api(approver).get('/api/v1/qa/coverage?autoStatus=EXCEPTION&limit=200');
    expect(list.body.items.find((i: any) => i.conversation_id === conv.PT)).toMatchObject({ exception_detail: expect.stringContaining('pt') });
  });

  it('F13-13 QA: una conversación de la semilla o sintética no se evalúa ni entra en el denominador de cobertura', async () => {
    const before = await api(approver).get('/api/v1/qa/dashboard');
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    await interaction('semilla', { messages: [['HUMAN_AGENT', 'Hola, ¿en qué te ayudo?'], ['CONTACT', 'Consulta general']] });
    await interaction('sintetica', { messages: [['HUMAN_AGENT', 'Hola, ¿en qué te ayudo?'], ['CONTACT', 'Consulta general']] });
    await q(`UPDATE conversation.conversations SET data_origin = 'SEED_DEMO' WHERE id = $1`, [conv.semilla]);
    await q(`UPDATE conversation.conversations SET data_origin = 'SYNTHETIC_DEV' WHERE id = $1`, [conv.sintetica]);
    const r = await runFor('semilla', 'sintetica');
    expect(r.processed).toBe(0);
    expect(await q(`SELECT 1 FROM qa.qa_interaction_coverage WHERE conversation_id = ANY ($1::uuid[])`, [[conv.semilla, conv.sintetica]])).toHaveLength(0);
    const after = await api(approver).get('/api/v1/qa/dashboard');
    expect(after.body.coverage.finished).toBe(before.body.coverage.finished);
  });

  it('QA-05: conversación incompleta y criterio no aplicable; pedido de humano atendido', async () => {
    await interaction('INC', { status: 'ABANDONED', messages: [['CONTACT', 'Hola, quiero hablar con un asesor'],
      ['HUMAN_AGENT', 'Hola, buenos días, soy tu asesora.'], ['CONTACT', '¿Sigues ahí?']] });
    await runFor('INC');
    const e = await autoEval('INC');
    expect(e.limitations).toContain('INCOMPLETE_CONVERSATION');
    const items = Object.fromEntries((await q(`SELECT c.criterion_code, i.result, i.rationale FROM qa.qa_evaluation_items i
      JOIN qa.qa_criteria c ON c.id = i.criterion_id WHERE i.evaluation_id = $1`, [e.id])).map((i: any) => [i.criterion_code, i]));
    expect(items.RESOLUCION_CIERRE).toMatchObject({ result: 'NOT_APPLICABLE' });
    expect(items.ESCALAMIENTO.result).toBe('PASS');
    expect(items.PRIVACIDAD.result).toBe('FAIL'); // sin verificación de identidad registrada en esta interacción
  });

  it('QA-06: revisión humana — segregación, evaluación nueva que reemplaza y conserva la original, inmutabilidad', async () => {
    const evalA = state.evalA as string;
    expect((await api(agent).post(`/api/v1/qa/evaluations/${evalA}/reviews`, {})).status).toBe(403);
    const partial = await api(approver).post(`/api/v1/qa/evaluations/${evalA}/reviews`, {
      items: [{ criterionCode: 'EXACTITUD', result: 'PASS', rationale: 'Correcta' }], summary: 'Incompleta', reason: 'Revisión humana sintética' });
    expect(partial.status).toBe(400);
    const items = CRITERIA.map((c) => ({ criterionCode: c.code, result: c.code === 'CONOCIMIENTO_CITAS' ? 'NOT_APPLICABLE' : 'PASS',
      rationale: 'Revisado por QA (sintético)' }));
    const ok = await api(approver).post(`/api/v1/qa/evaluations/${evalA}/reviews`, { items, summary: 'Revisión humana completa', reason: 'Revisión humana sintética' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body).toMatchObject({ supersedes: evalA, totalScore: 100, passed: true });
    const [orig] = await q(`SELECT evaluation_status, superseded_by_evaluation_id, total_score FROM qa.qa_evaluations WHERE id = $1`, [evalA]);
    expect(orig).toMatchObject({ evaluation_status: 'SUPERSEDED', superseded_by_evaluation_id: ok.body.id });
    expect(Number(orig.total_score)).toBe(100); // la original conserva su puntaje
    const [final] = await q(`SELECT evaluator_type, evaluator_user_id, engine_code, evaluation_status, calibration_state FROM qa.qa_evaluations WHERE id = $1`, [ok.body.id]);
    expect(final).toMatchObject({ evaluator_type: 'HUMAN_QA', evaluator_user_id: approverId, engine_code: 'HUMAN_REVIEW', evaluation_status: 'COMPLETED',
      calibration_state: 'NOT_APPLICABLE' });
    expect((await coverage('A')).human_review_status).toBe('DONE');
    // Inmutabilidad (base): ni puntaje, ni criterios, ni borrado
    expect(await sqlError(`UPDATE qa.qa_evaluations SET total_score = 1 WHERE id = $1`, [ok.body.id])).toBe('42501');
    expect(await sqlError(`UPDATE qa.qa_evaluation_items SET score_awarded = 0 WHERE evaluation_id = $1`, [ok.body.id])).toBe('42501');
    expect(await sqlError(`DELETE FROM qa.qa_evaluations WHERE id = $1`, [evalA])).toBe('42501');
    // La revisada ya no admite otra revisión
    expect((await api(approver).post(`/api/v1/qa/evaluations/${evalA}/reviews`, { items, summary: 'Segunda revisión', reason: 'Segunda revisión indebida' })).status).toBe(409);
    state.finalA = ok.body.id;
  });

  it('QA-07: apelación — solo la persona evaluada, una instancia, revisión independiente, original y final conservadas', async () => {
    // Quien no es la persona evaluada no apela (QA tampoco)
    expect((await api(approver).post(`/api/v1/qa/evaluations/${state.finalA}/disputes`, { reason: 'Apelación de un tercero' })).status).toBe(403);
    const raised = await api(agent).post(`/api/v1/qa/evaluations/${state.finalA}/disputes`, { reason: 'No estoy de acuerdo con el resultado' });
    expect(raised.status, JSON.stringify(raised.body)).toBe(201);
    expect(raised.body).toMatchObject({ status: 'OPEN', instance_number: 1, prior_evaluation_status: 'COMPLETED' });
    // Una sola instancia por interacción (configuración por defecto)
    expect((await api(agent).post(`/api/v1/qa/evaluations/${state.finalA}/disputes`, { reason: 'Segunda apelación' })).status).toBe(409);
    // La persona evaluada no resuelve (sin permiso) y quien revisó la evaluación apelada tampoco (independencia)
    expect((await api(agent).post(`/api/v1/qa/disputes/${raised.body.id}/resolve`, {})).status).toBe(403);
    const items = CRITERIA.map((c) => ({ criterionCode: c.code, result: c.code === 'CONOCIMIENTO_CITAS' ? 'NOT_APPLICABLE' : c.code === 'CLASIFICACION' ? 'FAIL' : 'PASS',
      rationale: 'Resultado final de la apelación (sintético)' }));
    const notIndependent = await api(approver).post(`/api/v1/qa/disputes/${raised.body.id}/resolve`, {
      decision: 'PARTIALLY_ADJUSTED', notes: 'Intento de quien hizo la revisión', items, reason: 'Resolución no independiente' });
    expect(notIndependent.status).toBe(403);
    const resolved = await api(designer).post(`/api/v1/qa/disputes/${raised.body.id}/resolve`, {
      decision: 'PARTIALLY_ADJUSTED', notes: 'Se ajusta la clasificación tras revisar la evidencia', items, reason: 'Revisión independiente sintética' });
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(201);
    expect(resolved.body).toMatchObject({ status: 'PARTIALLY_ADJUSTED', reviewed_by_user_id: designerId });
    expect(Number(resolved.body.adjusted_score)).toBeCloseTo((80 / 90) * 100, 2); // CLASIFICACION falla; CITAS no aplica
    const detail = await api(agent).get(`/api/v1/qa/evaluations/${resolved.body.final_evaluation_id}`);
    expect(detail.status).toBe(200);
    // Historial completo: automática → revisión humana → apelación
    expect(detail.body.history.map((h: any) => [h.evaluator_type, h.evaluation_status])).toEqual([
      ['AUTOMATED_RULES', 'SUPERSEDED'], ['HUMAN_QA', 'OVERTURNED'], ['APPEAL_REVIEW', 'COMPLETED']]);
    expect(detail.body.disputes[0]).toMatchObject({ status: 'PARTIALLY_ADJUSTED' });
    const ev = await q(`SELECT event_type FROM integration.outbox_events WHERE aggregate_id = $1 ORDER BY created_at`, [raised.body.id]);
    expect(ev.map((e: any) => e.event_type)).toEqual(['QaAppealRaised', 'QaAppealResolved']);
    const audit = await q(`SELECT action FROM audit.audit_events WHERE resource_id = $1 ORDER BY created_at`, [raised.body.id]);
    expect(audit.map((a: any) => a.action)).toEqual(['QA_APPEAL_RAISED', 'QA_APPEAL_PARTIALLY_ADJUSTED']);
    // Rechazo: la evaluación recupera su estado anterior
    const rb = await api(agent).post(`/api/v1/qa/evaluations/${state.evalB}/disputes`, { reason: 'El dato no fue expuesto por mí' });
    expect(rb.status, JSON.stringify(rb.body)).toBe(201);
    const rej = await api(designer).post(`/api/v1/qa/disputes/${rb.body.id}/resolve`, { decision: 'REJECTED', notes: 'La evidencia confirma la exposición del dato', reason: 'Rechazo sintético de apelación' });
    expect(rej.status, JSON.stringify(rej.body)).toBe(201);
    const [bNow] = await q(`SELECT evaluation_status FROM qa.qa_evaluations WHERE id = $1`, [state.evalB]);
    expect(bNow.evaluation_status).toBe('NEEDS_HUMAN_REVIEW');
    // Una apelación resuelta no se reabre ni se modifica
    expect(await sqlError(`UPDATE qa.qa_disputes SET status = 'OPEN' WHERE id = $1`, [rb.body.id])).toBe('42501');
  });

  it('QA-08: calibración humano vs evaluador — dataset, desacuerdos por severidad, correcciones, segregación y recalibración', async () => {
    const set = await api(designer).post('/api/v1/qa/reference-sets', { scorecardId: state.scorecardId, code: `REF-${run}`,
      name: 'Dataset de referencia sintético', reason: 'Dataset sintético de calibración' });
    expect(set.status, JSON.stringify(set.body)).toBe(201);
    // El diseñador etiqueta (una etiqueta errónea a propósito en un criterio crítico)
    const labels = await api(designer).post(`/api/v1/qa/reference-sets/${set.body.id}/labels`, { reason: 'Etiquetado sintético del diseñador', labels: [
      { conversationId: conv.A, criterionCode: 'SALUDO_AUTENTICACION', expected: 'PASS' },
      { conversationId: conv.A, criterionCode: 'EXACTITUD', expected: 'PASS' },
      { conversationId: conv.B, criterionCode: 'ERRORES_CRITICOS', expected: 'PASS' }, // errónea
      { conversationId: conv.B, criterionCode: 'PRIVACIDAD', expected: 'PASS' }, // el evaluador dirá FAIL → MINOR
      { conversationId: conv.V, criterionCode: 'RESOLUCION_CIERRE', expected: 'FAIL' }, // el evaluador dirá PASS → MAJOR
    ] });
    expect(labels.status, JSON.stringify(labels.body)).toBe(201);
    const run1 = await api(designer).post('/api/v1/qa/calibration-runs', { scorecardVersionId: state.version, referenceSetId: set.body.id, reason: 'Calibración sintética 1' });
    expect(run1.status, JSON.stringify(run1.body)).toBe(201);
    expect(run1.body).toMatchObject({ criteriaCompared: 4, agreements: 1, notEvaluated: 1, critical: 1, major: 1, minor: 1, agreementRate: 0.25 });
    // Quien diseñó la rúbrica no decide; con un crítico abierto no se acepta
    expect((await api(designer).post(`/api/v1/qa/calibration-runs/${run1.body.id}/decide`, { decision: 'ACCEPTED', reason: 'Autoaceptación indebida' })).status).toBe(409);
    const blocked = await api(approver).post(`/api/v1/qa/calibration-runs/${run1.body.id}/decide`, { decision: 'ACCEPTED', reason: 'Aceptación con crítico abierto' });
    expect(blocked.status).toBe(409);
    const runs = await api(approver).get(`/api/v1/qa/calibration-runs?scorecardVersionId=${state.version}`);
    const critical = runs.body.items[0].disagreements.find((d: any) => d.severity === 'CRITICAL');
    const res = await api(designer).post(`/api/v1/qa/calibration-runs/${run1.body.id}/disagreements/${critical.id}/resolve`, {
      resolution: 'LABEL_CORRECTED', notes: 'La etiqueta de referencia era errónea', reason: 'Resolución de desacuerdo sintética' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    // Resuelto el crítico, sigue bloqueada: solo etiquetó quien diseñó la rúbrica
    const onlyAuthor = await api(approver).post(`/api/v1/qa/calibration-runs/${run1.body.id}/decide`, { decision: 'ACCEPTED', reason: 'Aceptación con un solo calibrador' });
    expect(onlyAuthor.status).toBe(409);
    expect(JSON.stringify(onlyAuthor.body)).toContain('distinto a quien diseñó');
    expect((await api(approver).post(`/api/v1/qa/calibration-runs/${run1.body.id}/decide`, { decision: 'REJECTED', reason: 'Se rechaza por etiquetas erróneas' })).status).toBe(201);
    // Otra especialista corrige las etiquetas (corrección registrada) y se recalibra
    const fix = await api(approver).post(`/api/v1/qa/reference-sets/${set.body.id}/labels`, { reason: 'Corrección de etiquetas por segunda especialista', labels: [
      { conversationId: conv.B, criterionCode: 'ERRORES_CRITICOS', expected: 'FAIL', notes: 'Expone número de tarjeta' },
      { conversationId: conv.B, criterionCode: 'PRIVACIDAD', expected: 'FAIL' },
      { conversationId: conv.V, criterionCode: 'RESOLUCION_CIERRE', expected: 'PASS' },
    ] });
    expect(fix.body).toEqual({ created: 0, corrected: 3 });
    const corr = await q(`SELECT count(*)::int AS n FROM qa.qa_reference_labels WHERE reference_set_id = $1 AND corrects_label_id IS NOT NULL`, [set.body.id]);
    expect(corr[0].n).toBe(3);
    const run2 = await api(designer).post('/api/v1/qa/calibration-runs', { scorecardVersionId: state.version, referenceSetId: set.body.id, reason: 'Calibración sintética 2' });
    expect(run2.body).toMatchObject({ criteriaCompared: 4, agreements: 4, critical: 0, agreementRate: 1 });
    const accepted = await api(approver).post(`/api/v1/qa/calibration-runs/${run2.body.id}/decide`, { decision: 'ACCEPTED', reason: 'Calibración aceptada por especialista independiente' });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
    // Las evaluaciones posteriores con el mismo par (rúbrica, motor) quedan calibradas
    await interaction('CAL', { verified: true, messages: [['CONTACT', 'Consulta'], ['HUMAN_AGENT', 'Hola, buenos días'], ['HUMAN_AGENT', '¿Algo más?']] });
    await runFor('CAL');
    expect((await autoEval('CAL')).calibration_state).toBe('CALIBRATED');
    // Cambio de motor (MOCK de prueba): el par nuevo no está calibrado → hay que recalibrar
    const mock: SemanticEngine = { code: 'MOCK-TEST-ONLY', version: '0.0.0-test',
      evaluate: async () => ({ result: 'PASS', rationale: 'MOCK de prueba (no es un modelo)', confidence: 0.6 }) };
    await interaction('MOCK', { verified: true, messages: [['CONTACT', 'Consulta'], ['HUMAN_AGENT', 'Hola, buenos días'], ['HUMAN_AGENT', '¿Algo más?']] });
    await new QaPipeline(workerDb, silent, mock).runOnce(new Date(), { conversationIds: [conv.MOCK] });
    expect(await autoEval('MOCK')).toMatchObject({ evaluator_type: 'AI_AUTOMATED', engine_code: 'QA_RULES+MOCK-TEST-ONLY', calibration_state: 'UNCALIBRATED' });
    // Cambio de rúbrica: versión 3 publicada → sin calibrar
    const v3 = await publishedScorecard('Versión 3 sintética', state.scorecardId);
    await interaction('V3', { verified: true, messages: [['CONTACT', 'Consulta'], ['HUMAN_AGENT', 'Hola, buenos días'], ['HUMAN_AGENT', '¿Algo más?']] });
    await runFor('V3');
    expect(await autoEval('V3')).toMatchObject({ scorecard_version_id: v3.id, calibration_state: 'UNCALIBRATED' });
    const audit = await q(`SELECT action FROM audit.audit_events WHERE resource_id IN ($1, $2) ORDER BY created_at`, [run1.body.id, run2.body.id]);
    expect(audit.map((a: any) => a.action)).toEqual(['QA_CALIBRATION_RUN', 'QA_CALIBRATION_REJECTED', 'QA_CALIBRATION_RUN', 'QA_CALIBRATION_ACCEPTED']);
  });

  it('QA-09: multi-tenant y ABAC — otra organización no ve la cobertura ni las evaluaciones; el asesor solo ve las suyas', async () => {
    const other = await q(`SELECT count(*)::int AS n FROM qa.qa_interaction_coverage WHERE conversation_id = $1`, [conv.A], NOVA);
    expect(other[0].n).toBe(0);
    const otherEval = await q(`SELECT count(*)::int AS n FROM qa.qa_evaluations WHERE id = $1`, [state.evalA], NOVA);
    expect(otherEval[0].n).toBe(0);
    expect((await api(novaAdmin).get(`/api/v1/qa/evaluations/${state.evalA}`)).status).toBe(404);
    const mine = await api(agent).get('/api/v1/qa/evaluations?origin=ALL&limit=100');
    expect(mine.status).toBe(200);
    expect(mine.body.items.every((e: any) => e.evaluated_user_id === agentId)).toBe(true);
    // El worker no gobierna scorecards (privilegios)
    const denied = await workerDb.withTenantTx(ACME, 'test', async (c) => {
      try { await c.query(`UPDATE qa.qa_scorecard_versions SET change_summary = 'x' WHERE id = $1`, [state.version]); return null; }
      catch (err) { return (err as { code?: string }).code; }
    });
    expect(denied).toBe('42501');
  });

  it('QA-10: ninguna puntuación dispara acciones laborales; la configuración de apelación es auditada', async () => {
    // Sin efectos en formación ni en la cuenta del asesor por evaluaciones de esta prueba
    const training = await q(`SELECT count(*)::int AS n FROM training.coaching_sessions WHERE linked_evaluation_id = ANY ($1::uuid[])`,
      [[state.evalA, state.evalB, state.finalA]]);
    expect(training[0].n).toBe(0);
    const membership = await q(`SELECT membership_status FROM iam.user_tenant_memberships WHERE user_id = $1`, [agentId]);
    expect(membership[0].membership_status).toBe('ACTIVE');
    // Plazo de apelación configurable (hoy sin plazo): MFA + motivo + auditoría
    expect((await api(agent).put('/api/v1/qa/settings', {})).status).toBe(403);
    const put = await api(approver).put('/api/v1/qa/settings', { eligibleStatuses: ['RESOLVED', 'CLOSED', 'ABANDONED'], requireParticipation: true,
      disputeWindowDays: null, maxDisputeInstances: 1, reason: 'Configuración sintética sin plazo (decisión pendiente)' });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body).toMatchObject({ dispute_window_days: null, max_dispute_instances: 1, semantic_engine_code: 'NONE' });
    const audit = await q(`SELECT reason FROM audit.audit_events WHERE action = 'QA_PROGRAM_SETTINGS_CHANGED' ORDER BY created_at DESC LIMIT 1`);
    expect(audit[0].reason).toBe('Configuración sintética sin plazo (decisión pendiente)');
  });
});
