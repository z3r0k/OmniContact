import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { DatabaseError, PoolClient } from 'pg';
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { AuthUser, CurrentUser, RequireMfa } from '../../auth/auth.types';
import { hasPermission, PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { DatabaseService } from '../../database/database.service';
import { enqueueDomainEvent } from '../../messaging/domain-events';
import { CalibrationError, runCalibration } from '../../qa/calibration';
import {
  CriterionResult,
  EvaluationOutcome,
  HUMAN_REVIEW_ENGINE,
  itemFromResult,
  scoreResults,
} from '../../qa/evaluator';
import { loadEvidence, loadScorecardVersion, persistEvaluation } from '../../qa/evidence';

const reason = z.string().trim().min(10, 'El motivo debe tener al menos 10 caracteres').max(500);
const uuid = z.string().uuid();
const CHANNELS = ['WHATSAPP', 'TELEPHONY', 'EMAIL', 'VOICEBOT', 'WEB_CHAT', 'SOCIAL_FACEBOOK', 'SOCIAL_INSTAGRAM', 'SOCIAL_X', 'OTHER'] as const;
const RULES = ['GREETING_PRESENT', 'CLOSING_PRESENT', 'IDENTITY_VERIFIED', 'NO_SENSITIVE_DATA_EXPOSED',
  'CONVERSATION_CLASSIFIED', 'KNOWLEDGE_CITED', 'HANDOFF_WHEN_REQUESTED'] as const;
const CONV_STATUSES = ['RESOLVED', 'CLOSED', 'ABANDONED', 'FAILED', 'TRANSFERRED'] as const;
const code = z.string().trim().regex(/^[A-Z0-9][A-Z0-9_-]{1,63}$/, 'Código en mayúsculas, números, guion o guion bajo');

const criterionSchema = z.object({
  code,
  category: z.string().trim().min(2).max(60),
  description: z.string().trim().min(5).max(500),
  weightPct: z.number().min(0).max(100),
  isCritical: z.boolean().default(false),
  method: z.enum(['DETERMINISTIC', 'SEMANTIC', 'HUMAN_ONLY']),
  ruleCode: z.enum(RULES).optional(),
  ruleConfig: z.record(z.unknown()).default({}),
  applicability: z.object({
    channels: z.array(z.string()).optional(),
    subjectTypes: z.array(z.enum(['HUMAN_AGENT', 'AI_AGENT'])).optional(),
    intents: z.array(z.string()).optional(),
    requiresComplete: z.boolean().optional(),
  }).default({}),
}).refine((c) => (c.method === 'DETERMINISTIC') === Boolean(c.ruleCode), 'Un criterio DETERMINISTIC exige ruleCode (y solo él)');

const scorecardSchema = z.object({
  /** Para crear la versión siguiente de un scorecard existente. */
  scorecardId: uuid.optional(),
  code: code.optional(),
  name: z.string().trim().min(3).max(200),
  description: z.string().trim().max(1000).optional(),
  targetSubjectType: z.enum(['HUMAN_AGENT', 'AI_AGENT', 'HYBRID']),
  channelTypes: z.array(z.enum(CHANNELS)).max(9).default([]),
  passingScore: z.number().min(0).max(100),
  minEvidenceConfidence: z.number().min(0).max(1).default(0.6),
  supportedLanguages: z.array(z.string().trim().regex(/^[a-z]{2}$/)).min(1).max(10).default(['es']),
  changeSummary: z.string().trim().min(5).max(1000),
  criteria: z.array(criterionSchema).min(1).max(40),
  reason,
}).refine((b) => Boolean(b.scorecardId) !== Boolean(b.code), 'Indique scorecardId (versión nueva) o code (scorecard nuevo)');

const approveSchema = z.object({ approvalReference: z.string().trim().min(3).max(200), reason });
const reasonOnly = z.object({ reason });

const settingsSchema = z.object({
  eligibleStatuses: z.array(z.enum(CONV_STATUSES)).min(1),
  requireParticipation: z.boolean(),
  disputeWindowDays: z.number().int().min(1).max(365).nullable(),
  maxDisputeInstances: z.number().int().min(1).max(3),
  reason,
});

const itemDecision = z.object({
  criterionCode: code,
  result: z.enum(['PASS', 'FAIL', 'NOT_APPLICABLE']),
  rationale: z.string().trim().min(3).max(1000),
});
const reviewSchema = z.object({ items: z.array(itemDecision).min(1).max(40), summary: z.string().trim().min(5).max(2000), reason });

const calibrateSchema = z.object({
  calibratedScore: z.number().min(0).max(100),
  agreementStatus: z.enum(['FULL_AGREEMENT', 'MINOR_VARIANCE', 'MAJOR_DISCREPANCY', 'OVERTURNED']),
  disagreementNotes: z.string().trim().min(3).max(2000),
});

const disputeSchema = z.object({
  reason: z.string().trim().min(5).max(2000),
  supportingEvidence: z.string().trim().max(2000).optional(),
});
const resolveDisputeSchema = z.object({
  decision: z.enum(['REJECTED', 'UPHELD', 'PARTIALLY_ADJUSTED']),
  notes: z.string().trim().min(10).max(2000),
  /** Obligatorio si la decisión cambia la evaluación: resultado final por criterio. */
  items: z.array(itemDecision).max(40).optional(),
  reason,
}).refine((b) => b.decision === 'REJECTED' || (b.items?.length ?? 0) > 0, 'Una apelación aceptada exige el resultado final por criterio');

const referenceSetSchema = z.object({
  scorecardId: uuid, code, name: z.string().trim().min(3).max(200), description: z.string().trim().max(1000).optional(), reason,
});
const labelsSchema = z.object({
  labels: z.array(z.object({
    conversationId: uuid, criterionCode: code, expected: z.enum(['PASS', 'FAIL', 'NOT_APPLICABLE']), notes: z.string().trim().max(1000).optional(),
  })).min(1).max(500),
  reason,
});
const runSchema = z.object({ scorecardVersionId: uuid, referenceSetId: uuid, reason });
const resolveDisagreementSchema = z.object({
  resolution: z.enum(['LABEL_CORRECTED', 'RULE_TO_ADJUST', 'ACCEPTED_VARIANCE']), notes: z.string().trim().min(5).max(1000), reason,
});
const decideRunSchema = z.object({ decision: z.enum(['ACCEPTED', 'REJECTED']), reason });

const ackAlertSchema = z.object({
  actionTaken: z.enum(['ACKNOWLEDGED', 'INTERVENED', 'REASSIGNED', 'ESCALATED', 'RESOLVED', 'FALSE_POSITIVE']),
  notes: z.string().optional(),
});

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body);
  if (!r.success) throw new BadRequestException(r.error.issues.map((i) => i.message).join(', '));
  return r.data;
}
function assertUuid(id: string, what: string): void {
  if (!uuid.safeParse(id).success) throw new NotFoundException(`${what} no encontrado`);
}

/** Las reglas de gobierno y segregación viven en la base (script 28); aquí se traducen a 409. */
function asConflict(err: unknown): never {
  if (err instanceof CalibrationError) {
    throw err.status === 404 ? new NotFoundException(err.message) : new ConflictException({ message: err.message, code: 'QA_RULE' });
  }
  if (err instanceof DatabaseError && ['42501', '23514', '23505', '23503', 'P0001', '22023'].includes(err.code ?? '')) {
    throw new ConflictException({ message: err.message, code: err.code === '23505' ? 'DUPLICATE' : 'QA_RULE' });
  }
  throw err;
}

const ORIGINS = ['ALL', 'OPERATIONAL', 'SEED_DEMO'] as const;

/**
 * QA (Fase 5, GAP-M18-001; Blueprint §10). Las evaluaciones automáticas las crea el worker
 * (qa/pipeline.ts). Esta API gobierna scorecards (cuatro ojos), registra revisiones humanas y
 * apelaciones (evaluaciones nuevas que conservan la original), calibra contra un dataset de
 * referencia y expone la cobertura con denominadores explícitos. Ninguna operación produce
 * decisiones laborales: las puntuaciones son apoyo a la supervisión.
 */
@Injectable()
export class QaService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  private ctx(user: AuthUser) {
    return { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId };
  }

  private async govern<T>(user: AuthUser, why: string, fn: (c: PoolClient) => Promise<T>): Promise<T> {
    try {
      return await this.db.withTenantTx(this.ctx(user), async (c) => {
        await c.query(`SELECT set_config('app.audit_reason', $1, true)`, [why]);
        return fn(c);
      });
    } catch (err) {
      return asConflict(err);
    }
  }

  private readonly ownOnly = (user: AuthUser) =>
    !hasPermission(user, PERMISSIONS.QA_MANAGE) && !hasPermission(user, PERMISSIONS.CONVERSATION_MONITOR);

  // ------------------------------------------------------------------ evaluaciones
  async listEvaluations(user: AuthUser, q: { subjectType?: string; origin?: string; status?: string; limit: number; offset: number }) {
    const safeLimit = Math.min(Math.max(q.limit, 1), 100);
    const origin = (ORIGINS as readonly string[]).includes(q.origin ?? '') ? q.origin! : 'ALL';
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      const params: unknown[] = [];
      const where: string[] = [];
      if (q.subjectType) where.push(`qe.evaluated_subject_type = $${params.push(q.subjectType)}`);
      if (origin !== 'ALL') where.push(`qe.data_origin = $${params.push(origin)}`);
      if (q.status) where.push(`qe.evaluation_status = $${params.push(q.status)}`);
      // ABAC: un asesor solo ve sus propias evaluaciones (para conocerlas y apelarlas)
      if (this.ownOnly(user)) where.push(`qe.evaluated_user_id = $${params.push(user.userId)}`);
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const countRes = await client.query<{ total: string }>(`SELECT count(*) AS total FROM qa.qa_evaluations qe ${whereSql}`, params);
      params.push(safeLimit, Math.max(q.offset, 0));
      const res = await client.query(
        `SELECT qe.id, qe.conversation_id, qe.evaluated_subject_type, qe.evaluated_user_id, qe.evaluator_type, qe.evaluation_status,
                qe.total_score, qe.passed, qe.critical_fail_triggered, qe.summary_notes, qe.evaluated_at, qe.data_origin,
                (qe.data_origin <> 'OPERATIONAL') AS is_demo, qe.engine_code, qe.engine_version, qe.confidence,
                qe.scored_weight_pct, qe.calibration_state, qe.review_reasons, qe.limitations,
                qe.supersedes_evaluation_id, qe.superseded_by_evaluation_id,
                sv.version_number AS scorecard_version, s.code AS scorecard_code,
                u.full_name AS evaluated_agent_name, a.name AS evaluated_ai_agent_name,
                cv.channel_type, cv.detected_intent,
                (SELECT count(*) FROM qa.qa_calibrations qc WHERE qc.tenant_id = qe.tenant_id AND qc.evaluation_id = qe.id)::int AS calibrations_count,
                (SELECT count(*) FROM qa.qa_disputes qd WHERE qd.tenant_id = qe.tenant_id AND qd.evaluation_id = qe.id)::int AS disputes_count
           FROM qa.qa_evaluations qe
           JOIN conversation.conversations cv ON cv.tenant_id = qe.tenant_id AND cv.id = qe.conversation_id
           JOIN qa.qa_scorecard_versions sv ON sv.tenant_id = qe.tenant_id AND sv.id = qe.scorecard_version_id
           JOIN qa.qa_scorecards s ON s.tenant_id = sv.tenant_id AND s.id = sv.scorecard_id
           LEFT JOIN iam.users u ON u.id = qe.evaluated_user_id
           LEFT JOIN ai.ai_agents a ON a.tenant_id = qe.tenant_id AND a.id = qe.evaluated_ai_agent_id
           ${whereSql}
          ORDER BY qe.evaluated_at DESC, qe.created_at DESC
          LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      );
      return { items: res.rows, total: Number(countRes.rows[0]?.total ?? 0), limit: safeLimit, offset: Math.max(q.offset, 0), origin };
    });
  }

  async getEvaluation(user: AuthUser, id: string) {
    assertUuid(id, 'Evaluación');
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      const ev = (await client.query(
        `SELECT qe.*, (qe.data_origin <> 'OPERATIONAL') AS is_demo, sv.version_number AS scorecard_version, sv.passing_score,
                s.code AS scorecard_code, s.name AS scorecard_name, cv.channel_type, cv.status AS conversation_status
           FROM qa.qa_evaluations qe
           JOIN qa.qa_scorecard_versions sv ON sv.tenant_id = qe.tenant_id AND sv.id = qe.scorecard_version_id
           JOIN qa.qa_scorecards s ON s.tenant_id = sv.tenant_id AND s.id = sv.scorecard_id
           JOIN conversation.conversations cv ON cv.tenant_id = qe.tenant_id AND cv.id = qe.conversation_id
          WHERE qe.id = $1`, [id])).rows[0];
      if (!ev || (this.ownOnly(user) && ev.evaluated_user_id !== user.userId)) {
        throw new NotFoundException(`Evaluación QA ${id} no encontrada`);
      }
      const items = await client.query(
        `SELECT i.id, c.criterion_code, c.category, c.description, c.weight_pct, c.is_critical_fail, i.result, i.evaluation_method,
                i.score_awarded, i.max_score, i.passed, i.critical_failed, i.evidence_locator, i.evidence_excerpt, i.rationale,
                i.confidence, i.limitation
           FROM qa.qa_evaluation_items i
           JOIN qa.qa_criteria c ON c.tenant_id = i.tenant_id AND c.id = i.criterion_id
          WHERE i.evaluation_id = $1 ORDER BY c.display_order, c.criterion_code`, [id]);
      // Historial: la cadena completa de evaluaciones de la interacción (original → final)
      const chain = await client.query(
        `SELECT id, evaluator_type, evaluation_status, total_score, passed, critical_fail_triggered, evaluated_at,
                supersedes_evaluation_id, superseded_by_evaluation_id, engine_code, engine_version
           FROM qa.qa_evaluations WHERE conversation_id = $1 AND data_origin = $2 ORDER BY created_at`,
        [ev.conversation_id, ev.data_origin]);
      const disputes = await client.query(
        `SELECT id, status, instance_number, reason, raised_at, resolved_at, resolution_notes, adjusted_score, final_evaluation_id,
                raised_by_user_id, reviewed_by_user_id
           FROM qa.qa_disputes WHERE evaluation_id = ANY ($1::uuid[]) ORDER BY raised_at`,
        [chain.rows.map((r) => r.id)]);
      const coverage = await client.query(
        `SELECT capture_status, capture_gaps, auto_status, human_review_status, human_review_reasons
           FROM qa.qa_interaction_coverage WHERE conversation_id = $1`, [ev.conversation_id]);
      return { ...ev, items: items.rows, history: chain.rows, disputes: disputes.rows, coverage: coverage.rows[0] ?? null };
    });
  }

  /** Construye una evaluación humana completa (revisión o apelación) a partir de decisiones por criterio. */
  private async humanOutcome(
    client: PoolClient, versionId: string, previousId: string, decisions: z.infer<typeof itemDecision>[],
    evaluatorType: 'HUMAN_QA' | 'APPEAL_REVIEW',
  ) {
    const sc = await loadScorecardVersion(client, versionId);
    if (!sc) throw new NotFoundException('Versión de scorecard no encontrada');
    const prevItems = (await client.query<{ criterion_id: string; evidence_locator: CriterionResult['locator']; evidence_excerpt: string | null }>(
      `SELECT criterion_id, evidence_locator, evidence_excerpt FROM qa.qa_evaluation_items WHERE evaluation_id = $1`, [previousId])).rows;
    const missing = sc.criteria.filter((c) => !decisions.some((d) => d.criterionCode === c.code)).map((c) => c.code);
    if (missing.length) throw new BadRequestException(`Falta el resultado de los criterios: ${missing.join(', ')}`);
    const unknown = decisions.filter((d) => !sc.criteria.some((c) => c.code === d.criterionCode)).map((d) => d.criterionCode);
    if (unknown.length) throw new BadRequestException(`Criterios desconocidos en la versión: ${unknown.join(', ')}`);
    const items = sc.criteria.map((c) => {
      const d = decisions.find((x) => x.criterionCode === c.code)!;
      const prev = prevItems.find((p) => p.criterion_id === c.id);
      return itemFromResult(c, { result: d.result, rationale: d.rationale, confidence: 1, locator: prev?.evidence_locator ?? null,
        excerpt: prev?.evidence_excerpt ?? null });
    });
    const score = scoreResults(items, sc);
    // Una persona ya revisó: el error crítico queda registrado, pero no hay otra revisión pendiente
    const outcome: EvaluationOutcome = { ...score, status: 'COMPLETED', reviewReasons: [], engine: { ...HUMAN_REVIEW_ENGINE },
      evaluatorType, items, limitations: [] };
    return { sc, outcome };
  }

  async review(user: AuthUser, id: string, body: z.infer<typeof reviewSchema>) {
    assertUuid(id, 'Evaluación');
    return this.govern(user, body.reason, async (client) => {
      const prev = (await client.query<{ id: string; conversation_id: string; scorecard_version_id: string; evaluation_status: string;
        evaluated_user_id: string | null; evaluator_user_id: string | null; data_origin: string }>(
        `SELECT id, conversation_id, scorecard_version_id, evaluation_status, evaluated_user_id, evaluator_user_id, data_origin
           FROM qa.qa_evaluations WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!prev) throw new NotFoundException(`Evaluación QA ${id} no encontrada`);
      if (prev.data_origin !== 'OPERATIONAL') throw new ConflictException('Los datos de demostración no se revisan');
      if (!['COMPLETED', 'NEEDS_HUMAN_REVIEW', 'CALIBRATED'].includes(prev.evaluation_status)) {
        throw new ConflictException(`La evaluación en estado ${prev.evaluation_status} no admite revisión`);
      }
      if (prev.evaluated_user_id === user.userId || prev.evaluator_user_id === user.userId) {
        throw new ForbiddenException('Segregación: la persona evaluada o quien evaluó no puede revisar esta evaluación');
      }
      const loaded = await loadEvidence(client, prev.conversation_id);
      if (!loaded) throw new NotFoundException('Interacción no encontrada');
      const { sc, outcome } = await this.humanOutcome(client, prev.scorecard_version_id, prev.id, body.items, 'HUMAN_QA');
      const newId = await persistEvaluation(client, user.tenantId, loaded.evidence, sc, outcome, {
        evaluatorUserId: user.userId, supersedesEvaluationId: prev.id, correlationId: user.correlationId, summaryNotes: body.summary,
      });
      await client.query(
        `UPDATE qa.qa_evaluations SET evaluation_status = 'SUPERSEDED', superseded_by_evaluation_id = $2, updated_at = now() WHERE id = $1`,
        [prev.id, newId]);
      await client.query(
        `UPDATE qa.qa_interaction_coverage SET human_review_status = 'DONE', updated_at = now() WHERE conversation_id = $1`,
        [prev.conversation_id]);
      return { id: newId, supersedes: prev.id, totalScore: outcome.totalScore, passed: outcome.passed, criticalFail: outcome.criticalFail };
    });
  }

  async calibrate(user: AuthUser, evaluationId: string, body: z.infer<typeof calibrateSchema>) {
    assertUuid(evaluationId, 'Evaluación');
    return this.govern(user, body.disagreementNotes, async (client) => {
      const ev = await client.query<{ total_score: string | null }>(`SELECT total_score FROM qa.qa_evaluations WHERE id = $1`, [evaluationId]);
      if (!ev.rows[0]) throw new NotFoundException(`Evaluación QA ${evaluationId} no encontrada`);
      const delta = Number((body.calibratedScore - Number(ev.rows[0].total_score ?? 0)).toFixed(2));
      // Dispara qa.enforce_calibration_independence (segregación; sin calibrar datos de demostración)
      const cal = await client.query(
        `INSERT INTO qa.qa_calibrations (tenant_id, evaluation_id, reviewer_user_id, is_independent_calibration, calibrated_score,
           score_delta, agreement_status, disagreement_notes)
         VALUES ($1, $2, $3, true, $4, $5, $6, $7) RETURNING *`,
        [user.tenantId, evaluationId, user.userId, body.calibratedScore, delta, body.agreementStatus, body.disagreementNotes]);
      return cal.rows[0];
    });
  }

  // ------------------------------------------------------------------ apelaciones
  async createDispute(user: AuthUser, evaluationId: string, body: z.infer<typeof disputeSchema>) {
    assertUuid(evaluationId, 'Evaluación');
    return this.govern(user, body.reason, async (client) => {
      const ev = (await client.query<{ evaluated_user_id: string | null }>(
        `SELECT evaluated_user_id FROM qa.qa_evaluations WHERE id = $1`, [evaluationId])).rows[0];
      if (!ev) throw new NotFoundException(`Evaluación QA ${evaluationId} no encontrada`);
      if (ev.evaluated_user_id !== user.userId) {
        throw new ForbiddenException('Solo la persona evaluada puede apelar su evaluación');
      }
      // qa.guard_dispute: plazo, instancias, estado y datos de demostración
      const res = await client.query<{ id: string }>(
        `INSERT INTO qa.qa_disputes (tenant_id, evaluation_id, raised_by_user_id, reason, supporting_evidence)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [user.tenantId, evaluationId, user.userId, body.reason, body.supportingEvidence ?? null]);
      await client.query(`UPDATE qa.qa_evaluations SET evaluation_status = 'DISPUTED', updated_at = now() WHERE id = $1`, [evaluationId]);
      await enqueueDomainEvent(client, user.tenantId, 'QaAppealRaised', res.rows[0].id,
        { disputeId: res.rows[0].id, evaluationId, raisedByUserId: user.userId }, { dedupeKey: `qa-appeal-raised:${res.rows[0].id}` });
      return res.rows[0];
    });
  }

  async listDisputes(user: AuthUser, status?: string) {
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      const params: unknown[] = [];
      const where = [`d.data_origin = 'OPERATIONAL'`];
      if (status) where.push(`d.status = $${params.push(status)}`);
      if (!hasPermission(user, PERMISSIONS.QA_MANAGE)) where.push(`d.raised_by_user_id = $${params.push(user.userId)}`);
      const res = await client.query(
        `SELECT d.id, d.evaluation_id, d.status, d.instance_number, d.reason, d.raised_at, d.resolved_at, d.resolution_notes,
                d.adjusted_score, d.final_evaluation_id, d.raised_by_user_id, d.reviewed_by_user_id, d.prior_evaluation_status,
                e.total_score AS original_score, e.conversation_id
           FROM qa.qa_disputes d JOIN qa.qa_evaluations e ON e.tenant_id = d.tenant_id AND e.id = d.evaluation_id
          WHERE ${where.join(' AND ')} ORDER BY d.raised_at DESC LIMIT 100`, params);
      return { items: res.rows };
    });
  }

  async resolveDispute(user: AuthUser, disputeId: string, body: z.infer<typeof resolveDisputeSchema>) {
    assertUuid(disputeId, 'Apelación');
    return this.govern(user, body.reason, async (client) => {
      const d = (await client.query<{ id: string; evaluation_id: string; status: string; raised_by_user_id: string;
        prior_evaluation_status: string | null; data_origin: string }>(
        `SELECT id, evaluation_id, status, raised_by_user_id, prior_evaluation_status, data_origin
           FROM qa.qa_disputes WHERE id = $1 FOR UPDATE`, [disputeId])).rows[0];
      if (!d) throw new NotFoundException(`Apelación ${disputeId} no encontrada`);
      if (d.data_origin !== 'OPERATIONAL') throw new ConflictException('Los datos de demostración no se resuelven');
      if (!['OPEN', 'UNDER_REVIEW'].includes(d.status)) throw new ConflictException('La apelación ya fue resuelta');
      const ev = (await client.query<{ conversation_id: string; scorecard_version_id: string; evaluated_user_id: string | null;
        evaluator_user_id: string | null }>(
        `SELECT conversation_id, scorecard_version_id, evaluated_user_id, evaluator_user_id FROM qa.qa_evaluations WHERE id = $1`,
        [d.evaluation_id])).rows[0];
      if ([d.raised_by_user_id, ev.evaluated_user_id, ev.evaluator_user_id].includes(user.userId)) {
        throw new ForbiddenException('Revisión independiente: no puede resolverla la persona evaluada ni quien evaluó');
      }
      let finalId: string | null = null;
      let adjusted: number | null = null;
      if (body.decision === 'REJECTED') {
        await client.query(`UPDATE qa.qa_evaluations SET evaluation_status = $2, updated_at = now() WHERE id = $1`,
          [d.evaluation_id, d.prior_evaluation_status ?? 'COMPLETED']);
      } else {
        const loaded = await loadEvidence(client, ev.conversation_id);
        if (!loaded) throw new NotFoundException('Interacción no encontrada');
        const { sc, outcome } = await this.humanOutcome(client, ev.scorecard_version_id, d.evaluation_id, body.items!, 'APPEAL_REVIEW');
        finalId = await persistEvaluation(client, user.tenantId, loaded.evidence, sc, outcome, {
          evaluatorUserId: user.userId, supersedesEvaluationId: d.evaluation_id, correlationId: user.correlationId, summaryNotes: body.notes,
        });
        adjusted = outcome.totalScore;
        await client.query(
          `UPDATE qa.qa_evaluations SET evaluation_status = 'OVERTURNED', superseded_by_evaluation_id = $2, updated_at = now() WHERE id = $1`,
          [d.evaluation_id, finalId]);
        await client.query(
          `UPDATE qa.qa_interaction_coverage SET human_review_status = 'DONE', updated_at = now() WHERE conversation_id = $1`,
          [ev.conversation_id]);
      }
      const res = await client.query(
        `UPDATE qa.qa_disputes SET status = $2, reviewed_by_user_id = $3, resolution_notes = $4, resolved_at = now(),
                final_evaluation_id = $5, adjusted_score = $6
          WHERE id = $1 RETURNING *`,
        [disputeId, body.decision, user.userId, body.notes, finalId, adjusted]);
      await enqueueDomainEvent(client, user.tenantId, 'QaAppealResolved', disputeId,
        { disputeId, evaluationId: d.evaluation_id, decision: body.decision, raisedByUserId: d.raised_by_user_id, actorId: user.userId },
        { dedupeKey: `qa-appeal-resolved:${disputeId}` });
      return res.rows[0];
    });
  }

  // ------------------------------------------------------------------ scorecards y configuración
  async listScorecards(user: AuthUser) {
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      const versions = await client.query(
        `SELECT v.id, v.scorecard_id, s.code, s.name, s.target_subject_type, s.channel_types, v.version_number, v.status,
                v.data_origin, v.passing_score, v.min_evidence_confidence, v.supported_languages, v.change_summary,
                v.created_by, v.approved_by, v.approval_reference, v.approved_at, v.retired_at, v.created_at,
                (SELECT COALESCE(json_agg(json_build_object('code', c.criterion_code, 'category', c.category, 'description', c.description,
                        'weightPct', c.weight_pct, 'isCritical', c.is_critical_fail, 'method', c.evaluation_method, 'ruleCode', c.rule_code,
                        'applicability', c.applicability) ORDER BY c.display_order, c.criterion_code), '[]')
                   FROM qa.qa_criteria c WHERE c.tenant_id = v.tenant_id AND c.scorecard_version_id = v.id) AS criteria,
                (SELECT json_agg(json_build_object('id', r.id, 'engine', r.engine_code, 'engineVersion', r.engine_version, 'status', r.status,
                        'agreementRate', r.agreement_rate, 'createdAt', r.created_at) ORDER BY r.created_at DESC)
                   FROM qa.qa_calibration_runs r WHERE r.tenant_id = v.tenant_id AND r.scorecard_version_id = v.id) AS calibration_runs
           FROM qa.qa_scorecard_versions v JOIN qa.qa_scorecards s ON s.tenant_id = v.tenant_id AND s.id = v.scorecard_id
          ORDER BY (v.data_origin = 'OPERATIONAL') DESC, s.code, v.version_number DESC`);
      return { items: versions.rows };
    });
  }

  async createScorecardVersion(user: AuthUser, b: z.infer<typeof scorecardSchema>) {
    return this.govern(user, b.reason, async (client) => {
      let scorecardId = b.scorecardId;
      if (scorecardId) {
        const s = (await client.query<{ data_origin: string }>(`SELECT data_origin FROM qa.qa_scorecards WHERE id = $1`, [scorecardId])).rows[0];
        if (!s) throw new NotFoundException('Scorecard no encontrado');
        if (s.data_origin !== 'OPERATIONAL') {
          throw new ConflictException('Un scorecard de demostración o sintético no se versiona: cree un scorecard operativo nuevo');
        }
      } else {
        scorecardId = (await client.query<{ id: string }>(
          `INSERT INTO qa.qa_scorecards (tenant_id, code, name, description, target_subject_type, channel_types, created_by, data_origin)
           VALUES ($1, $2, $3, $4, $5, $6::channel.channel_type[], $7, 'OPERATIONAL') RETURNING id`,
          [user.tenantId, b.code, b.name, b.description ?? null, b.targetSubjectType, b.channelTypes, user.userId])).rows[0].id;
      }
      const next = (await client.query<{ n: number }>(
        `SELECT COALESCE(max(version_number), 0) + 1 AS n FROM qa.qa_scorecard_versions WHERE scorecard_id = $1`, [scorecardId])).rows[0].n;
      const v = (await client.query<{ id: string }>(
        `INSERT INTO qa.qa_scorecard_versions (tenant_id, scorecard_id, version_number, passing_score, status, created_by, change_summary,
           min_evidence_confidence, supported_languages, data_origin)
         VALUES ($1, $2, $3, $4, 'DRAFT', $5, $6, $7, $8, 'OPERATIONAL') RETURNING id`,
        [user.tenantId, scorecardId, next, b.passingScore, user.userId, b.changeSummary, b.minEvidenceConfidence, b.supportedLanguages])).rows[0];
      for (const [i, c] of b.criteria.entries()) {
        await client.query(
          `INSERT INTO qa.qa_criteria (tenant_id, scorecard_version_id, criterion_code, category, description, weight_pct, is_critical_fail,
             display_order, evaluation_method, rule_code, rule_config, applicability)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb)`,
          [user.tenantId, v.id, c.code, c.category, c.description, c.weightPct, c.isCritical, i + 1, c.method, c.ruleCode ?? null,
            JSON.stringify(c.ruleConfig), JSON.stringify(c.applicability)]);
      }
      return { id: v.id, scorecardId, versionNumber: next, status: 'DRAFT' };
    });
  }

  async publishScorecardVersion(user: AuthUser, id: string, b: z.infer<typeof approveSchema>) {
    assertUuid(id, 'Versión de scorecard');
    return this.govern(user, b.reason, async (client) => {
      const v = (await client.query<{ scorecard_id: string; status: string }>(
        `SELECT scorecard_id, status FROM qa.qa_scorecard_versions WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!v) throw new NotFoundException('Versión de scorecard no encontrada');
      if (v.status !== 'DRAFT' && v.status !== 'CALIBRATING') throw new ConflictException(`La versión está ${v.status}`);
      // La versión publicada anterior se retira (queda en el historial; sus evaluaciones conservan su versión)
      await client.query(
        `UPDATE qa.qa_scorecard_versions SET status = 'RETIRED', retired_at = now()
          WHERE scorecard_id = $1 AND status = 'PUBLISHED' AND data_origin = 'OPERATIONAL' AND id <> $2`, [v.scorecard_id, id]);
      const res = await client.query(
        `UPDATE qa.qa_scorecard_versions SET status = 'PUBLISHED', approved_by = $2, approval_reference = $3, approved_at = now(),
                published_at = now()
          WHERE id = $1 RETURNING id, scorecard_id, version_number, status, approved_by, approval_reference, approved_at`,
        [id, user.userId, b.approvalReference]);
      return res.rows[0];
    });
  }

  async retireScorecardVersion(user: AuthUser, id: string, b: z.infer<typeof reasonOnly>) {
    assertUuid(id, 'Versión de scorecard');
    return this.govern(user, b.reason, async (client) => {
      const res = await client.query(
        `UPDATE qa.qa_scorecard_versions SET status = 'RETIRED', retired_at = now() WHERE id = $1 AND status = 'PUBLISHED'
          RETURNING id, status, retired_at`, [id]);
      if (!res.rows[0]) throw new ConflictException('Solo se retira una versión publicada');
      return res.rows[0];
    });
  }

  async getSettings(user: AuthUser) {
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      const r = (await client.query(`SELECT * FROM qa.qa_program_settings`)).rows[0];
      return r ?? { tenant_id: user.tenantId, eligible_statuses: ['RESOLVED', 'CLOSED', 'ABANDONED'], require_participation: true,
        dispute_window_days: null, max_dispute_instances: 1, semantic_engine_code: 'NONE', defaults: true };
    });
  }

  async putSettings(user: AuthUser, b: z.infer<typeof settingsSchema>) {
    return this.govern(user, b.reason, async (client) => {
      const r = await client.query(
        `INSERT INTO qa.qa_program_settings (tenant_id, eligible_statuses, require_participation, dispute_window_days, max_dispute_instances,
           updated_by, updated_at)
         VALUES ($1, $2::conversation.conversation_status[], $3, $4, $5, $6, now())
         ON CONFLICT (tenant_id) DO UPDATE SET eligible_statuses = EXCLUDED.eligible_statuses,
           require_participation = EXCLUDED.require_participation, dispute_window_days = EXCLUDED.dispute_window_days,
           max_dispute_instances = EXCLUDED.max_dispute_instances, updated_by = EXCLUDED.updated_by, updated_at = now()
         RETURNING *`,
        [user.tenantId, b.eligibleStatuses, b.requireParticipation, b.disputeWindowDays, b.maxDisputeInstances, user.userId]);
      return r.rows[0];
    });
  }

  // ------------------------------------------------------------------ calibración humano vs evaluador
  async createReferenceSet(user: AuthUser, b: z.infer<typeof referenceSetSchema>) {
    return this.govern(user, b.reason, async (client) => {
      const r = await client.query(
        `INSERT INTO qa.qa_reference_sets (tenant_id, scorecard_id, code, name, description, created_by)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [user.tenantId, b.scorecardId, b.code, b.name, b.description ?? null, user.userId]);
      return r.rows[0];
    });
  }

  async listReferenceSets(user: AuthUser) {
    return this.db.withTenantTx(this.ctx(user), async (client) => ({
      items: (await client.query(
        `SELECT rs.*, (SELECT count(*) FROM qa.qa_reference_labels l WHERE l.tenant_id = rs.tenant_id AND l.reference_set_id = rs.id AND l.is_active)::int AS active_labels,
                (SELECT count(DISTINCT l.labeled_by) FROM qa.qa_reference_labels l WHERE l.tenant_id = rs.tenant_id AND l.reference_set_id = rs.id AND l.is_active)::int AS labelers,
                (SELECT count(*) FROM qa.qa_reference_labels l WHERE l.tenant_id = rs.tenant_id AND l.reference_set_id = rs.id AND l.corrects_label_id IS NOT NULL)::int AS corrections
           FROM qa.qa_reference_sets rs ORDER BY rs.created_at DESC`)).rows,
    }));
  }

  async addLabels(user: AuthUser, setId: string, b: z.infer<typeof labelsSchema>) {
    assertUuid(setId, 'Dataset de referencia');
    return this.govern(user, b.reason, async (client) => {
      if (!(await client.query(`SELECT 1 FROM qa.qa_reference_sets WHERE id = $1`, [setId])).rows[0]) {
        throw new NotFoundException('Dataset de referencia no encontrado');
      }
      let created = 0;
      let corrected = 0;
      for (const l of b.labels) {
        const active = (await client.query<{ id: string; expected_result: string }>(
          `SELECT id, expected_result FROM qa.qa_reference_labels
            WHERE reference_set_id = $1 AND conversation_id = $2 AND criterion_code = $3 AND is_active FOR UPDATE`,
          [setId, l.conversationId, l.criterionCode])).rows[0];
        if (active && active.expected_result === l.expected) continue;
        if (active) await client.query(`UPDATE qa.qa_reference_labels SET is_active = false WHERE id = $1`, [active.id]);
        await client.query(
          `INSERT INTO qa.qa_reference_labels (tenant_id, reference_set_id, conversation_id, criterion_code, expected_result, labeled_by,
             notes, corrects_label_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [user.tenantId, setId, l.conversationId, l.criterionCode, l.expected, user.userId, l.notes ?? null, active?.id ?? null]);
        if (active) corrected += 1;
        else created += 1;
      }
      return { created, corrected };
    });
  }

  async runCalibration(user: AuthUser, b: z.infer<typeof runSchema>) {
    // La API no tiene motor semántico aprobado: los criterios semánticos cuentan como no evaluados.
    return this.govern(user, b.reason, (client) =>
      runCalibration(client, user.tenantId, user.userId, b.scorecardVersionId, b.referenceSetId, null));
  }

  async listCalibrationRuns(user: AuthUser, scorecardVersionId?: string) {
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      const runs = await client.query(
        `SELECT r.*, (SELECT COALESCE(json_agg(d ORDER BY d.severity, d.criterion_code), '[]')
                        FROM qa.qa_calibration_disagreements d WHERE d.tenant_id = r.tenant_id AND d.calibration_run_id = r.id) AS disagreements
           FROM qa.qa_calibration_runs r WHERE ($1::uuid IS NULL OR r.scorecard_version_id = $1) ORDER BY r.created_at DESC LIMIT 50`,
        [scorecardVersionId && uuid.safeParse(scorecardVersionId).success ? scorecardVersionId : null]);
      return { items: runs.rows };
    });
  }

  async resolveDisagreement(user: AuthUser, runId: string, did: string, b: z.infer<typeof resolveDisagreementSchema>) {
    assertUuid(runId, 'Calibración');
    assertUuid(did, 'Desacuerdo');
    return this.govern(user, b.reason, async (client) => {
      const r = await client.query(
        `UPDATE qa.qa_calibration_disagreements SET resolution = $3, resolution_notes = $4, resolved_by = $5, resolved_at = now()
          WHERE id = $1 AND calibration_run_id = $2 RETURNING *`, [did, runId, b.resolution, b.notes, user.userId]);
      if (!r.rows[0]) throw new NotFoundException('Desacuerdo no encontrado');
      return r.rows[0];
    });
  }

  async decideCalibrationRun(user: AuthUser, runId: string, b: z.infer<typeof decideRunSchema>) {
    assertUuid(runId, 'Calibración');
    return this.govern(user, b.reason, async (client) => {
      const r = await client.query(
        `UPDATE qa.qa_calibration_runs SET status = $2, decided_by = $3, decided_at = now(), decision_reason = $4
          WHERE id = $1 RETURNING id, status, decided_by, decided_at, agreement_rate, engine_code, engine_version, scorecard_version_id`,
        [runId, b.decision, user.userId, b.reason]);
      if (!r.rows[0]) throw new NotFoundException('Calibración no encontrada');
      return r.rows[0];
    });
  }

  // ------------------------------------------------------------------ panel
  async dashboard(user: AuthUser, days: number) {
    const span = Math.min(Math.max(Math.trunc(days) || 30, 1), 366);
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      const since = `now() - make_interval(days => ${span})`;
      const coverage = (await client.query(
        `WITH fin AS (
           SELECT cv.id, cov.*
             FROM conversation.conversations cv
             LEFT JOIN qa.qa_program_settings s ON s.tenant_id = cv.tenant_id
             LEFT JOIN qa.qa_interaction_coverage cov ON cov.tenant_id = cv.tenant_id AND cov.conversation_id = cv.id
            WHERE cv.status = ANY (COALESCE(s.eligible_statuses, '{RESOLVED,CLOSED,ABANDONED}'::conversation.conversation_status[]))
              AND COALESCE(cv.closed_at, cv.resolved_at, cv.last_message_at, cv.started_at) >= ${since})
         SELECT count(*)::int AS finished,
                count(*) FILTER (WHERE conversation_id IS NULL OR auto_status = 'PENDING')::int AS not_yet_processed,
                count(*) FILTER (WHERE capture_status = 'CAPTURED')::int AS capture_complete,
                count(*) FILTER (WHERE capture_status = 'PARTIAL')::int AS capture_partial,
                count(*) FILTER (WHERE capture_status = 'MISSING')::int AS capture_missing,
                count(*) FILTER (WHERE eligibility = 'NOT_ELIGIBLE')::int AS not_eligible,
                count(*) FILTER (WHERE eligibility IS DISTINCT FROM 'NOT_ELIGIBLE')::int AS eligible,
                count(*) FILTER (WHERE auto_status = 'EVALUATED')::int AS auto_evaluated,
                count(*) FILTER (WHERE auto_status = 'EXCEPTION')::int AS exceptions,
                count(*) FILTER (WHERE human_review_status = 'REQUIRED')::int AS human_review_required,
                count(*) FILTER (WHERE human_review_status = 'DONE')::int AS human_review_done
           FROM fin`)).rows[0];
      const exceptions = (await client.query(
        `SELECT exception_code, count(*)::int AS total, bool_or(exception_retryable) AS retryable
           FROM qa.qa_interaction_coverage WHERE auto_status = 'EXCEPTION' AND interaction_ended_at >= ${since}
          GROUP BY exception_code ORDER BY total DESC`)).rows;
      const ineligible = (await client.query(
        `SELECT ineligibility_reason, count(*)::int AS total FROM qa.qa_interaction_coverage
          WHERE eligibility = 'NOT_ELIGIBLE' AND interaction_ended_at >= ${since} GROUP BY 1`)).rows;
      // Evaluación vigente por interacción: la última de la cadena (no reemplazada)
      const current = `qa.qa_evaluations e WHERE e.data_origin = 'OPERATIONAL' AND e.superseded_by_evaluation_id IS NULL
                        AND e.evaluated_at >= ${since}`;
      const distribution = (await client.query(
        `SELECT CASE WHEN total_score IS NULL THEN 'SIN_PUNTAJE' WHEN total_score < 60 THEN '0-59' WHEN total_score < 70 THEN '60-69'
                     WHEN total_score < 80 THEN '70-79' WHEN total_score < 90 THEN '80-89' ELSE '90-100' END AS bucket,
                count(*)::int AS total
           FROM ${current} GROUP BY 1 ORDER BY 1`)).rows;
      const byStatus = (await client.query(
        `SELECT evaluation_status, evaluator_type, count(*)::int AS total FROM ${current} GROUP BY 1, 2 ORDER BY 1, 2`)).rows;
      const critical = (await client.query(
        `SELECT c.criterion_code, count(*)::int AS total
           FROM qa.qa_evaluations e
           JOIN qa.qa_evaluation_items i ON i.tenant_id = e.tenant_id AND i.evaluation_id = e.id
           JOIN qa.qa_criteria c ON c.tenant_id = i.tenant_id AND c.id = i.criterion_id
          WHERE i.critical_failed AND e.data_origin = 'OPERATIONAL' AND e.superseded_by_evaluation_id IS NULL
            AND e.evaluated_at >= ${since}
          GROUP BY 1 ORDER BY 2 DESC`)).rows;
      const calibration = (await client.query(
        `SELECT v.id AS scorecard_version_id, s.code, v.version_number,
                (SELECT r.status FROM qa.qa_calibration_runs r WHERE r.tenant_id = v.tenant_id AND r.scorecard_version_id = v.id
                  ORDER BY r.created_at DESC LIMIT 1) AS last_run_status,
                (SELECT r.agreement_rate FROM qa.qa_calibration_runs r WHERE r.tenant_id = v.tenant_id AND r.scorecard_version_id = v.id
                  ORDER BY r.created_at DESC LIMIT 1) AS last_agreement_rate,
                (SELECT count(*) FROM qa.qa_evaluations e WHERE e.tenant_id = v.tenant_id AND e.scorecard_version_id = v.id
                   AND e.data_origin = 'OPERATIONAL' AND e.calibration_state = 'UNCALIBRATED')::int AS uncalibrated_evaluations
           FROM qa.qa_scorecard_versions v JOIN qa.qa_scorecards s ON s.tenant_id = v.tenant_id AND s.id = v.scorecard_id
          WHERE v.data_origin = 'OPERATIONAL' AND v.status = 'PUBLISHED'`)).rows;
      const appeals = (await client.query(
        `SELECT status, count(*)::int AS total,
                round(avg(extract(epoch FROM (resolved_at - raised_at)) / 86400.0)::numeric, 2) AS avg_days_to_resolve
           FROM qa.qa_disputes WHERE data_origin = 'OPERATIONAL' AND raised_at >= ${since} GROUP BY status`)).rows;
      const trend = (await client.query(
        `SELECT date_trunc('day', cov.interaction_ended_at) AS day,
                count(*) FILTER (WHERE cov.auto_status = 'EVALUATED')::int AS evaluated,
                count(*) FILTER (WHERE cov.auto_status = 'EXCEPTION')::int AS exceptions,
                count(*) FILTER (WHERE cov.eligibility = 'ELIGIBLE')::int AS eligible,
                round(avg(e.total_score), 2) AS avg_score
           FROM qa.qa_interaction_coverage cov
           LEFT JOIN qa.qa_evaluations e ON e.tenant_id = cov.tenant_id AND e.conversation_id = cov.conversation_id
                AND e.data_origin = 'OPERATIONAL' AND e.superseded_by_evaluation_id IS NULL
          WHERE cov.interaction_ended_at >= ${since} GROUP BY 1 ORDER BY 1`)).rows;
      const seed = (await client.query(
        `SELECT (SELECT count(*) FROM qa.qa_evaluations WHERE data_origin <> 'OPERATIONAL')::int AS evaluations,
                (SELECT count(*) FROM qa.qa_calibrations WHERE data_origin <> 'OPERATIONAL')::int AS calibrations,
                (SELECT count(*) FROM qa.qa_disputes WHERE data_origin <> 'OPERATIONAL')::int AS disputes`)).rows[0];
      const settings = (await client.query(`SELECT semantic_engine_code FROM qa.qa_program_settings`)).rows[0];
      const accounted = coverage.auto_evaluated + coverage.exceptions;
      return {
        periodDays: span,
        engine: { rules: 'QA_RULES@1.0.0', semantic: settings?.semantic_engine_code ?? 'NONE' },
        coverage: {
          ...coverage,
          accountedRate: coverage.eligible ? Number((accounted / coverage.eligible).toFixed(4)) : null,
          autoEvaluatedRate: coverage.eligible ? Number((coverage.auto_evaluated / coverage.eligible).toFixed(4)) : null,
          fullyAccounted: coverage.eligible > 0 && accounted === coverage.eligible,
        },
        exceptions,
        ineligible,
        distribution,
        byStatus,
        criticalByCriterion: critical,
        calibration,
        appeals,
        trend,
        excludedDemoData: seed,
      };
    });
  }

  async listCoverage(user: AuthUser, q: { autoStatus?: string; exceptionCode?: string; humanReview?: string; limit: number }) {
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      const params: unknown[] = [];
      const where: string[] = [];
      if (q.autoStatus) where.push(`auto_status = $${params.push(q.autoStatus)}`);
      if (q.exceptionCode) where.push(`exception_code = $${params.push(q.exceptionCode)}`);
      if (q.humanReview) where.push(`human_review_status = $${params.push(q.humanReview)}`);
      params.push(Math.min(Math.max(q.limit, 1), 200));
      const r = await client.query(
        `SELECT conversation_id, channel_type, conversation_status, interaction_ended_at, eligibility, ineligibility_reason, capture_status,
                capture_gaps, auto_status, exception_code, exception_detail, exception_retryable, evaluation_id, attempts,
                human_review_status, human_review_reasons, last_attempt_at
           FROM qa.qa_interaction_coverage ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
          ORDER BY interaction_ended_at DESC LIMIT $${params.length}`, params);
      return { items: r.rows };
    });
  }

  // ------------------------------------------------------------------ alertas (sin cambios de la fase)
  async listAlerts(user: AuthUser, status?: string, limit = 25) {
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      const params: unknown[] = [];
      const whereSql = status ? (params.push(status), `WHERE a.status = $1`) : '';
      params.push(Math.min(Math.max(limit, 1), 100));
      const res = await client.query(
        `SELECT a.*, q.name AS queue_name, u.full_name AS supervisor_name
         FROM qa.alerts a
         LEFT JOIN workforce.queues q ON q.tenant_id = a.tenant_id AND q.id = a.queue_id
         LEFT JOIN iam.users u ON u.id = a.assigned_supervisor_id
         ${whereSql}
         ORDER BY a.raised_at DESC
         LIMIT $${params.length}`,
        params,
      );
      return { items: res.rows };
    });
  }

  async acknowledgeAlert(user: AuthUser, alertId: string, body: z.infer<typeof ackAlertSchema>) {
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      const ack = await client.query(
        `INSERT INTO qa.alert_acknowledgements (tenant_id, alert_id, user_id, action_taken, notes)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [user.tenantId, alertId, user.userId, body.actionTaken, body.notes ?? null],
      );
      const nextStatus = body.actionTaken === 'RESOLVED' ? 'RESOLVED' : 'ACKNOWLEDGED';
      await client.query(
        `UPDATE qa.alerts SET status = $2, resolved_at = CASE WHEN $2 = 'RESOLVED' THEN now() ELSE resolved_at END WHERE id = $1`,
        [alertId, nextStatus],
      );
      return ack.rows[0];
    });
  }
}

@ApiTags('QA 100%, Sentiment & Alerts')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1/qa')
export class QaController {
  constructor(@Inject(QaService) private readonly service: QaService) {}

  @Get('evaluations')
  @RequirePermissions(PERMISSIONS.QA_MANAGE, PERMISSIONS.CONVERSATION_MONITOR, PERMISSIONS.QA_DISPUTE)
  @ApiOperation({ summary: 'Evaluaciones QA (origin=ALL|OPERATIONAL|SEED_DEMO; cada fila indica si es demostración)' })
  listEvaluations(
    @CurrentUser() user: AuthUser,
    @Query('subjectType') subjectType?: string,
    @Query('origin') origin?: string,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.service.listEvaluations(user, { subjectType, origin, status, limit: limit ? Number(limit) : 25, offset: offset ? Number(offset) : 0 });
  }

  @Get('evaluations/:id')
  @RequirePermissions(PERMISSIONS.QA_MANAGE, PERMISSIONS.CONVERSATION_MONITOR, PERMISSIONS.QA_DISPUTE)
  @ApiOperation({ summary: 'Detalle: resultado por criterio, evidencia (localizadores), limitaciones e historial original → final' })
  getEvaluation(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.getEvaluation(user, id);
  }

  @Post('evaluations/:id/reviews')
  @RequirePermissions(PERMISSIONS.QA_MANAGE)
  @ApiOperation({ summary: 'Revisión humana: crea una evaluación nueva que reemplaza y conserva la anterior' })
  review(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.service.review(user, id, parse(reviewSchema, body));
  }

  @Post('evaluations/:id/calibrate')
  @RequirePermissions(PERMISSIONS.QA_MANAGE)
  @ApiOperation({ summary: 'Calibración puntual independiente de una evaluación (segregación en PostgreSQL)' })
  calibrate(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.service.calibrate(user, id, parse(calibrateSchema, body));
  }

  @Post('evaluations/:id/disputes')
  @RequirePermissions(PERMISSIONS.QA_DISPUTE, PERMISSIONS.QA_MANAGE)
  @ApiOperation({ summary: 'Apelación iniciada por la persona evaluada' })
  dispute(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.service.createDispute(user, id, parse(disputeSchema, body));
  }

  @Get('disputes')
  @RequirePermissions(PERMISSIONS.QA_MANAGE, PERMISSIONS.QA_DISPUTE)
  listDisputes(@CurrentUser() user: AuthUser, @Query('status') status?: string) {
    return this.service.listDisputes(user, status);
  }

  @Post('disputes/:id/resolve')
  @RequirePermissions(PERMISSIONS.QA_MANAGE)
  @ApiOperation({ summary: 'Revisión independiente de una apelación; conserva la evaluación original y la final' })
  resolveDispute(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.service.resolveDispute(user, id, parse(resolveDisputeSchema, body));
  }

  @Get('dashboard')
  @RequirePermissions(PERMISSIONS.QA_MANAGE, PERMISSIONS.CONVERSATION_MONITOR, PERMISSIONS.METRICS_READ)
  @ApiOperation({ summary: 'Cobertura (captura, evaluación automática, excepciones, revisión humana), distribución, calibración y apelaciones' })
  dashboard(@CurrentUser() user: AuthUser, @Query('days') days?: string) {
    return this.service.dashboard(user, days ? Number(days) : 30);
  }

  @Get('coverage')
  @RequirePermissions(PERMISSIONS.QA_MANAGE, PERMISSIONS.CONVERSATION_MONITOR)
  @ApiOperation({ summary: 'Registro de cobertura por interacción (excepciones con motivo y revisión humana)' })
  coverage(
    @CurrentUser() user: AuthUser,
    @Query('autoStatus') autoStatus?: string,
    @Query('exceptionCode') exceptionCode?: string,
    @Query('humanReview') humanReview?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.listCoverage(user, { autoStatus, exceptionCode, humanReview, limit: limit ? Number(limit) : 50 });
  }

  @Get('scorecards')
  @RequirePermissions(PERMISSIONS.QA_MANAGE, PERMISSIONS.CONVERSATION_MONITOR)
  listScorecards(@CurrentUser() user: AuthUser) {
    return this.service.listScorecards(user);
  }

  @Post('scorecards')
  @RequirePermissions(PERMISSIONS.QA_MANAGE)
  @RequireMfa()
  @ApiOperation({ summary: 'Propone una versión de scorecard en borrador (scorecard nuevo o versión siguiente)' })
  createScorecard(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.service.createScorecardVersion(user, parse(scorecardSchema, body));
  }

  @Post('scorecard-versions/:id/publish')
  @RequirePermissions(PERMISSIONS.QA_MANAGE)
  @RequireMfa()
  @ApiOperation({ summary: 'Publica una versión (cuatro ojos: no la aprueba quien la diseñó); retira la anterior' })
  publish(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.service.publishScorecardVersion(user, id, parse(approveSchema, body));
  }

  @Post('scorecard-versions/:id/retire')
  @RequirePermissions(PERMISSIONS.QA_MANAGE)
  @RequireMfa()
  retire(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.service.retireScorecardVersion(user, id, parse(reasonOnly, body));
  }

  @Get('settings')
  @RequirePermissions(PERMISSIONS.QA_MANAGE)
  getSettings(@CurrentUser() user: AuthUser) {
    return this.service.getSettings(user);
  }

  @Put('settings')
  @RequirePermissions(PERMISSIONS.QA_MANAGE)
  @RequireMfa()
  @ApiOperation({ summary: 'Elegibilidad y política de apelación (plazo e instancias) del programa de QA' })
  putSettings(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.service.putSettings(user, parse(settingsSchema, body));
  }

  @Get('reference-sets')
  @RequirePermissions(PERMISSIONS.QA_MANAGE)
  listReferenceSets(@CurrentUser() user: AuthUser) {
    return this.service.listReferenceSets(user);
  }

  @Post('reference-sets')
  @RequirePermissions(PERMISSIONS.QA_MANAGE)
  createReferenceSet(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.service.createReferenceSet(user, parse(referenceSetSchema, body));
  }

  @Post('reference-sets/:id/labels')
  @RequirePermissions(PERMISSIONS.QA_MANAGE)
  @ApiOperation({ summary: 'Etiquetas de especialistas (una corrección desactiva la anterior y queda en el historial)' })
  addLabels(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.service.addLabels(user, id, parse(labelsSchema, body));
  }

  @Get('calibration-runs')
  @RequirePermissions(PERMISSIONS.QA_MANAGE)
  listRuns(@CurrentUser() user: AuthUser, @Query('scorecardVersionId') versionId?: string) {
    return this.service.listCalibrationRuns(user, versionId);
  }

  @Post('calibration-runs')
  @RequirePermissions(PERMISSIONS.QA_MANAGE)
  @ApiOperation({ summary: 'Ejecuta el evaluador sobre el dataset de referencia y registra desacuerdos por criterio y severidad' })
  run(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.service.runCalibration(user, parse(runSchema, body));
  }

  @Post('calibration-runs/:id/disagreements/:did/resolve')
  @RequirePermissions(PERMISSIONS.QA_MANAGE)
  resolveDisagreement(@CurrentUser() user: AuthUser, @Param('id') id: string, @Param('did') did: string, @Body() body: unknown) {
    return this.service.resolveDisagreement(user, id, did, parse(resolveDisagreementSchema, body));
  }

  @Post('calibration-runs/:id/decide')
  @RequirePermissions(PERMISSIONS.QA_MANAGE)
  @RequireMfa()
  @ApiOperation({ summary: 'Acepta o rechaza una calibración (no puede decidirla quien diseñó la rúbrica)' })
  decide(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.service.decideCalibrationRun(user, id, parse(decideRunSchema, body));
  }

  @Get('alerts')
  @RequirePermissions(PERMISSIONS.CONVERSATION_MONITOR)
  @ApiOperation({ summary: 'Alertas operativas de sentimiento, SLA y QA para Supervisor Console' })
  listAlerts(@CurrentUser() user: AuthUser, @Query('status') status?: string, @Query('limit') limit?: string) {
    return this.service.listAlerts(user, status, limit ? Number(limit) : 25);
  }

  @Post('alerts/:id/acknowledge')
  @RequirePermissions(PERMISSIONS.CONVERSATION_MONITOR)
  acknowledge(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.service.acknowledgeAlert(user, id, parse(ackAlertSchema, body));
  }
}

@Module({
  controllers: [QaController],
  providers: [QaService],
  exports: [QaService],
})
export class QaModule {}
