import { PoolClient } from 'pg';
import { enqueueDomainEvent } from '../messaging/domain-events';
import { MessagingLogger } from '../messaging/log';
import { WorkerDb } from '../messaging/worker-db';
import { CoverageException, SemanticEngine, evaluateInteraction, precheck } from './evaluator';
import { loadEvidence, persistEvaluation, selectPublishedScorecard } from './evidence';
import { isOperationalConversation } from '../common/data-origin';

const DEFAULT_ELIGIBLE = ['RESOLVED', 'CLOSED', 'ABANDONED'];

export interface QaRunResult {
  processed: number;
  evaluated: number;
  exceptions: number;
  notEligible: number;
  errors: number;
}

/**
 * Pipeline de QA automática (Fase 5, GAP-M18-001; Blueprint §10.1).
 *
 * Por cada interacción terminada en un estado elegible:
 *  1. registra la cobertura de captura (mensajes, grabación, transcripción);
 *  2. decide la elegibilidad (participación de un asesor o agente IA);
 *  3. elige la versión de scorecard publicada (nunca demostración ni sintética);
 *  4. evalúa (reglas deterministas + motor semántico si existe) o registra la excepción con motivo;
 *  5. marca la revisión humana requerida (criterios sin evaluar, error crítico, excepción).
 * Cada interacción tiene una fila en qa.qa_interaction_coverage: ninguna sale del denominador.
 * Idempotente: una evaluación automática por interacción (índice único) y reintentos acotados de
 * las excepciones transitorias. No ejecuta acciones laborales ni sanciones.
 */
export class QaPipeline {
  constructor(
    private readonly db: WorkerDb,
    private readonly logger: MessagingLogger,
    /** null = sin motor semántico aprobado (producción hoy). Un mock solo existe en pruebas. */
    private readonly semantic: SemanticEngine | null = null,
    private readonly options: { batchSize?: number; retryAfterMs?: number } = {},
  ) {}

  async runOnce(at: Date = new Date(), opts: { conversationIds?: string[] } = {}): Promise<QaRunResult> {
    const total: QaRunResult = { processed: 0, evaluated: 0, exceptions: 0, notEligible: 0, errors: 0 };
    const tenants = await this.db.query<{ t: string }>('SELECT t FROM qa.qa_pending_tenants() AS t');
    for (const { t } of tenants.rows) {
      const r = await this.db.withTenantTx(t, 'qa-pipeline', (c) => this.runTenant(c, t, at, opts.conversationIds ?? null));
      for (const k of Object.keys(total) as Array<keyof QaRunResult>) total[k] += r[k];
    }
    if (total.processed > 0) this.logger.log('info', 'qa.pipeline.run', { ...total });
    return total;
  }

  private async runTenant(client: PoolClient, tenantId: string, at: Date, ids: string[] | null): Promise<QaRunResult> {
    const r: QaRunResult = { processed: 0, evaluated: 0, exceptions: 0, notEligible: 0, errors: 0 };
    const settings = (await client.query<{ eligible_statuses: string[]; require_participation: boolean }>(
      `SELECT eligible_statuses::text[] AS eligible_statuses, require_participation FROM qa.qa_program_settings`,
    )).rows[0] ?? { eligible_statuses: DEFAULT_ELIGIBLE, require_participation: true };
    const retryBefore = new Date(at.getTime() - (this.options.retryAfterMs ?? 3_600_000));
    const candidates = await client.query<{ id: string }>(
      `SELECT cv.id
         FROM conversation.conversations cv
         LEFT JOIN qa.qa_interaction_coverage cov ON cov.tenant_id = cv.tenant_id AND cov.conversation_id = cv.id
        WHERE cv.status::text = ANY ($1::text[])
          AND ${isOperationalConversation('cv')}
          AND (cov.conversation_id IS NULL OR cov.auto_status = 'PENDING'
               OR (cov.exception_retryable AND ($3::uuid[] IS NOT NULL OR cov.last_attempt_at < $2)))
          AND ($3::uuid[] IS NULL OR cv.id = ANY ($3::uuid[]))
        ORDER BY cv.updated_at
        LIMIT $4`,
      [settings.eligible_statuses, retryBefore, ids, this.options.batchSize ?? 100],
    );
    for (const { id } of candidates.rows) {
      r.processed += 1;
      await client.query('SAVEPOINT qa_conversation');
      try {
        const outcome = await this.processConversation(client, tenantId, id, settings.require_participation, at);
        r[outcome] += 1;
        await client.query('RELEASE SAVEPOINT qa_conversation');
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT qa_conversation');
        r.errors += 1;
        const msg = err instanceof Error ? err.message.slice(0, 200) : String(err);
        this.logger.log('error', 'qa.pipeline.conversation_failed', { tenantId, conversationId: id, error: msg });
        // Fallo técnico: excepción transitoria con motivo; se reintenta en el siguiente ciclo.
        const ended = await client.query<{ channel_type: string; status: string; ended_at: Date }>(
          `SELECT channel_type::text, status::text, COALESCE(closed_at, resolved_at, last_message_at, started_at) AS ended_at
             FROM conversation.conversations WHERE id = $1`, [id]);
        const row = ended.rows[0];
        if (row) {
          await this.upsertCoverage(client, tenantId, id, row.channel_type, row.status, row.ended_at, {
            eligibility: 'ELIGIBLE', capture: 'PARTIAL', gaps: ['EVALUATOR_ERROR_UNKNOWN_CAPTURE'], auto: 'EXCEPTION',
            exception: { code: 'ENGINE_ERROR', detail: 'Error técnico del evaluador (ver registro del worker)', retryable: true, humanReview: false },
          }, at);
        }
      }
    }
    return r;
  }

  private async processConversation(
    client: PoolClient, tenantId: string, conversationId: string, requireParticipation: boolean, at: Date,
  ): Promise<'evaluated' | 'exceptions' | 'notEligible'> {
    const loaded = await loadEvidence(client, conversationId);
    if (!loaded) throw new Error('Conversación no encontrada');
    const ev = loaded.evidence;
    const capture = ev.source === 'NONE' ? 'MISSING' : ev.captureGaps.length ? 'PARTIAL' : 'CAPTURED';
    const base = { channel: ev.channelType, status: ev.status, endedAt: loaded.endedAt };

    if (!ev.subjectType && requireParticipation) {
      await this.upsertCoverage(client, tenantId, conversationId, base.channel, base.status, base.endedAt, {
        eligibility: 'NOT_ELIGIBLE', reason: 'NO_AGENT_PARTICIPATION', capture, gaps: ev.captureGaps, auto: 'NOT_APPLICABLE',
      }, at);
      return 'notEligible';
    }

    const sc = await selectPublishedScorecard(client, ev.subjectType ?? 'HUMAN_AGENT', ev.channelType);
    const exception: CoverageException | null = !sc
      ? { code: 'NO_PUBLISHED_SCORECARD', detail: `Sin scorecard publicado para ${ev.subjectType ?? 'sujeto desconocido'} en ${ev.channelType}`,
          retryable: true, humanReview: false }
      : precheck(ev, sc);
    if (exception) {
      await this.upsertCoverage(client, tenantId, conversationId, base.channel, base.status, base.endedAt, {
        eligibility: 'ELIGIBLE', capture, gaps: ev.captureGaps, auto: 'EXCEPTION', exception, scorecardVersionId: sc?.versionId ?? null,
      }, at);
      return 'exceptions';
    }

    const outcome = await evaluateInteraction(ev, sc!, this.semantic);
    const evaluationId = await persistEvaluation(client, tenantId, ev, sc!, outcome, { correlationId: 'qa-pipeline' });
    await this.upsertCoverage(client, tenantId, conversationId, base.channel, base.status, base.endedAt, {
      eligibility: 'ELIGIBLE', capture, gaps: ev.captureGaps, auto: 'EVALUATED', evaluationId, scorecardVersionId: sc!.versionId,
      reviewReasons: outcome.reviewReasons,
    }, at);
    if (outcome.reviewReasons.length) {
      await enqueueDomainEvent(client, tenantId, 'QaEvaluationReviewRequired', evaluationId,
        { evaluationId, conversationId, reasons: outcome.reviewReasons, criticalFail: outcome.criticalFail },
        { producer: 'omnicontact-worker', dedupeKey: `qa-review-required:${evaluationId}` });
    }
    return 'evaluated';
  }

  private async upsertCoverage(
    client: PoolClient, tenantId: string, conversationId: string, channel: string, status: string, endedAt: Date,
    c: {
      eligibility: 'ELIGIBLE' | 'NOT_ELIGIBLE'; reason?: string; capture: string; gaps: string[];
      auto: 'EVALUATED' | 'EXCEPTION' | 'NOT_APPLICABLE'; exception?: CoverageException; evaluationId?: string;
      scorecardVersionId?: string | null; reviewReasons?: string[];
    },
    at: Date,
  ): Promise<void> {
    const reviewReasons = c.exception?.humanReview ? [c.exception.code] : (c.reviewReasons ?? []);
    const prev = await client.query<{ exception_code: string | null }>(
      `SELECT exception_code FROM qa.qa_interaction_coverage WHERE conversation_id = $1`, [conversationId]);
    await client.query(
      `INSERT INTO qa.qa_interaction_coverage (
         tenant_id, conversation_id, channel_type, conversation_status, interaction_ended_at, eligibility, ineligibility_reason,
         capture_status, capture_gaps, auto_status, exception_code, exception_detail, exception_retryable, evaluation_id,
         scorecard_version_id, attempts, human_review_status, human_review_reasons, last_attempt_at, updated_at
       ) VALUES ($1, $2, $3::channel.channel_type, $4::conversation.conversation_status, $5, $6, $7, $8, $9, $10, $11, $12, $13,
                 $14, $15, 1, $16, $17, $18, $18)
       ON CONFLICT (tenant_id, conversation_id) DO UPDATE SET
         conversation_status = EXCLUDED.conversation_status, interaction_ended_at = EXCLUDED.interaction_ended_at,
         eligibility = EXCLUDED.eligibility, ineligibility_reason = EXCLUDED.ineligibility_reason,
         capture_status = EXCLUDED.capture_status, capture_gaps = EXCLUDED.capture_gaps, auto_status = EXCLUDED.auto_status,
         exception_code = EXCLUDED.exception_code, exception_detail = EXCLUDED.exception_detail,
         exception_retryable = EXCLUDED.exception_retryable, evaluation_id = EXCLUDED.evaluation_id,
         scorecard_version_id = EXCLUDED.scorecard_version_id, attempts = qa_interaction_coverage.attempts + 1,
         human_review_status = EXCLUDED.human_review_status, human_review_reasons = EXCLUDED.human_review_reasons,
         last_attempt_at = EXCLUDED.last_attempt_at, updated_at = EXCLUDED.updated_at`,
      [
        tenantId, conversationId, channel, status, endedAt, c.eligibility, c.reason ?? null, c.capture, c.gaps, c.auto,
        c.exception?.code ?? null, c.exception?.detail ?? null, c.exception?.retryable ?? false, c.evaluationId ?? null,
        c.scorecardVersionId ?? null, reviewReasons.length ? 'REQUIRED' : 'NOT_REQUIRED', reviewReasons, at,
      ],
    );
    // Auditoría de la excepción (solo cuando aparece o cambia de motivo)
    if (c.exception && prev.rows[0]?.exception_code !== c.exception.code) {
      await client.query(
        `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
         VALUES ($1, 'SYSTEM', NULL, 'QA_COVERAGE_EXCEPTION', 'conversation.conversations', $2, $3::jsonb, 'qa-pipeline')`,
        [tenantId, conversationId, JSON.stringify({ code: c.exception.code, detail: c.exception.detail,
          retryable: c.exception.retryable, humanReview: c.exception.humanReview })],
      );
    }
  }
}
