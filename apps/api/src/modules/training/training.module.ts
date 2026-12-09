import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Inject, Injectable, Module, NotFoundException, Param,
  ParseUUIDPipe, Post, Query, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { AuthUser, CurrentUser } from '../../auth/auth.types';
import { hasPermission, PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { DatabaseService } from '../../database/database.service';
import {
  AgentMetric, compareOutcome, detectGaps, GapMetric, GapThresholds, GENERATOR_VERSION, rateOf, rationale, TRIGGER_SOURCE,
} from '../../training/gaps';

/**
 * Fase 10 — Capacitación personalizada (M21/P11; Blueprint §11.3).
 *
 *  - Catálogo: competencias, módulos y el mapa competencia ↔ señal (criterio QA, FCR, reaperturas).
 *  - Generación: brechas medidas en evaluaciones QA OPERATIVAS finales y conversaciones reales, con
 *    umbrales y muestra mínima explícitos en la petición (se guardan en la evidencia).
 *  - Flujo humano: RECOMMENDED → (formador, no la propia persona) APPROVED_BY_TRAINER → ASSIGNED →
 *    progreso del asesor → COMPLETED. Si la evidencia viene de evaluaciones automáticas, aprobar exige
 *    declarar que se revisó.
 *  - Resultado: misma métrica, misma definición y ventana de igual duración tras completar; sin muestra
 *    suficiente → INSUFFICIENT_SAMPLE. Comparación antes/después, no atribución causal.
 *  - Acceso: el asesor ve y opera solo lo suyo; formación ve la organización.
 *  - No hay decisiones laborales ni disciplinarias: nada de esto cambia roles, skills, turnos ni enrutamiento.
 */
const code = z.string().trim().min(2).max(60).regex(/^[A-Z0-9_.-]+$/, 'Código en mayúsculas, números, punto, guion o guion bajo');
const competencySchema = z.object({ code, name: z.string().trim().min(3).max(120), category: z.string().trim().min(2).max(60),
  description: z.string().trim().max(1000).optional() }).strict();
const moduleSchema = z.object({
  competencyId: z.string().uuid(), code, title: z.string().trim().min(3).max(200),
  moduleType: z.enum(['MICROLEARNING', 'READING', 'SIMULATION', 'QUIZ', 'PRACTICE_LAB', 'COACHING_GUIDE']),
  estimatedDurationMin: z.number().int().min(1).max(600), contentUri: z.string().url().max(500).optional(),
  linkedDocumentId: z.string().uuid().optional(), passingScore: z.number().min(0).max(100).nullable().optional(),
}).strict();
const mapSchema = z.object({
  competencyId: z.string().uuid(), signalType: z.enum(['QA_CRITERION', 'FCR', 'REOPEN']), criterionCode: z.string().trim().min(1).max(80).optional(),
}).strict().refine((b) => (b.signalType === 'QA_CRITERION') === Boolean(b.criterionCode), 'criterionCode solo y siempre para QA_CRITERION');
const generateSchema = z.object({
  windowDays: z.number().int().min(7).max(180),
  minSample: z.number().int().min(3).max(1000),
  qaPassRateMin: z.number().min(0).max(1),
  fcrRateMin: z.number().min(0).max(1),
  reopenRateMax: z.number().min(0).max(1),
  userIds: z.array(z.string().uuid()).max(500).optional(),
}).strict();
const notesSchema = z.object({ notes: z.string().trim().min(5).max(1000) }).strict();
const approveSchema = z.object({ notes: z.string().trim().min(5).max(1000), evidenceReviewed: z.boolean() }).strict();
const assignSchema = z.object({ dueAt: z.string().datetime().optional() }).strict();
const progressSchema = z.object({
  progressPct: z.number().min(0).max(100), timeSpentSec: z.number().int().min(0).max(86_400).optional(),
  assessmentScore: z.number().min(0).max(100).optional(),
}).strict();
const listQuery = z.object({
  origin: z.enum(['OPERATIONAL', 'SEED_DEMO']).default('OPERATIONAL'),
  status: z.enum(['RECOMMENDED', 'APPROVED_BY_TRAINER', 'ASSIGNED', 'COMPLETED', 'DISMISSED']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

const bad = (e: z.ZodError) => new BadRequestException(e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', '));
const MAX_EVIDENCE_IDS = 50;

@Injectable()
export class TrainingService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  private ctx(user: AuthUser) {
    return { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId };
  }
  private manager = (user: AuthUser) => hasPermission(user, PERMISSIONS.TRAINING_MANAGE);

  private audit(c: PoolClient, user: AuthUser, action: string, table: string, id: string, after: Record<string, unknown>) {
    return c.query(
      `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
       VALUES ($1, 'USER', $2, $3, $4, $5, $6::jsonb, $7)`,
      [user.tenantId, user.userId, action, table, id, JSON.stringify(after), user.correlationId]);
  }

  // ---------------------------------------------------------------- catálogo
  catalog(user: AuthUser) {
    return this.db.withTenantTx(this.ctx(user), async (c) => ({
      competencies: (await c.query(
        `SELECT id, code, name, category, description, is_active, data_origin FROM training.competencies ORDER BY data_origin, code`)).rows,
      modules: (await c.query(
        `SELECT m.id, m.competency_id, m.code, m.title, m.module_type, m.estimated_duration_min, m.content_uri, m.passing_score, m.is_active, m.data_origin
           FROM training.training_modules m ORDER BY m.data_origin, m.code`)).rows,
      signalMap: (await c.query(
        `SELECT s.id, s.competency_id, c.code AS competency_code, s.signal_type, s.criterion_code, s.is_active
           FROM training.competency_signal_map s JOIN training.competencies c ON c.tenant_id = s.tenant_id AND c.id = s.competency_id
          WHERE s.is_active ORDER BY s.signal_type, s.criterion_code`)).rows,
    }));
  }

  createCompetency(user: AuthUser, b: z.infer<typeof competencySchema>) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const r = await c.query<{ id: string }>(
        `INSERT INTO training.competencies (tenant_id, code, name, category, description) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, code) DO NOTHING RETURNING id`, [user.tenantId, b.code, b.name, b.category, b.description ?? null]);
      if (!r.rows[0]) throw new ConflictException('Ya existe una competencia con ese código');
      await this.audit(c, user, 'TRAINING_COMPETENCY_CREATED', 'training.competencies', r.rows[0].id, b);
      return { id: r.rows[0].id };
    });
  }

  createModule(user: AuthUser, b: z.infer<typeof moduleSchema>) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const comp = await c.query(`SELECT 1 FROM training.competencies WHERE id = $1 AND data_origin = 'OPERATIONAL'`, [b.competencyId]);
      if (!comp.rows[0]) throw new NotFoundException('Competencia operativa no encontrada');
      const r = await c.query<{ id: string }>(
        `INSERT INTO training.training_modules (tenant_id, competency_id, code, title, module_type, estimated_duration_min, content_uri,
           linked_document_id, passing_score, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (tenant_id, code) DO NOTHING RETURNING id`,
        [user.tenantId, b.competencyId, b.code, b.title, b.moduleType, b.estimatedDurationMin, b.contentUri ?? null, b.linkedDocumentId ?? null,
          b.passingScore === undefined ? null : b.passingScore, user.userId]);
      if (!r.rows[0]) throw new ConflictException('Ya existe un módulo con ese código');
      await this.audit(c, user, 'TRAINING_MODULE_CREATED', 'training.training_modules', r.rows[0].id, b);
      return { id: r.rows[0].id };
    });
  }

  mapSignal(user: AuthUser, b: z.infer<typeof mapSchema>) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const comp = await c.query(`SELECT 1 FROM training.competencies WHERE id = $1 AND data_origin = 'OPERATIONAL'`, [b.competencyId]);
      if (!comp.rows[0]) throw new NotFoundException('Competencia operativa no encontrada');
      try {
        const r = await c.query<{ id: string }>(
          `INSERT INTO training.competency_signal_map (tenant_id, competency_id, signal_type, criterion_code, created_by)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`, [user.tenantId, b.competencyId, b.signalType, b.criterionCode ?? null, user.userId]);
        await this.audit(c, user, 'TRAINING_SIGNAL_MAPPED', 'training.competency_signal_map', r.rows[0].id, b);
        return { id: r.rows[0].id };
      } catch (err) {
        if ((err as { code?: string }).code === '23505') throw new ConflictException('Esa señal ya está asociada a una competencia');
        throw err;
      }
    });
  }

  // ---------------------------------------------------------------- señales medidas
  /** Métricas por persona en [from, to): criterios QA mapeados, FCR y reaperturas (solo datos operativos). */
  private async measure(c: PoolClient, from: Date, to: Date, userIds: string[] | null): Promise<AgentMetric[]> {
    const qa = await c.query<{ user_id: string; key: string; n: number; hits: number; ids: string[]; types: string[]; channels: string[] }>(
      `SELECT e.evaluated_user_id AS user_id, cr.criterion_code AS key, count(*)::int AS n, count(*) FILTER (WHERE i.passed)::int AS hits,
              array_agg(DISTINCT e.id::text) AS ids, array_agg(DISTINCT e.evaluator_type) AS types, array_agg(cv.channel_type::text) AS channels
         FROM qa.qa_evaluations e
         JOIN qa.qa_evaluation_items i ON i.tenant_id = e.tenant_id AND i.evaluation_id = e.id
         JOIN qa.qa_criteria cr ON cr.tenant_id = i.tenant_id AND cr.id = i.criterion_id
         JOIN conversation.conversations cv ON cv.tenant_id = e.tenant_id AND cv.id = e.conversation_id
        WHERE e.data_origin = 'OPERATIONAL' AND e.evaluation_status IN ('COMPLETED', 'CALIBRATED')
          AND e.evaluated_subject_type = 'HUMAN_AGENT' AND e.evaluated_user_id IS NOT NULL
          AND e.evaluated_at >= $1 AND e.evaluated_at < $2 AND ($3::uuid[] IS NULL OR e.evaluated_user_id = ANY ($3::uuid[]))
          AND EXISTS (SELECT 1 FROM training.competency_signal_map m WHERE m.is_active AND m.signal_type = 'QA_CRITERION' AND m.criterion_code = cr.criterion_code)
        GROUP BY 1, 2`, [from, to, userIds]);
    const conv = await c.query<{ user_id: string; metric: string; n: number; hits: number; ids: string[]; channels: string[] }>(
      `SELECT cv.assigned_user_id AS user_id, 'FCR_RATE' AS metric, count(*)::int AS n, count(*) FILTER (WHERE cv.is_resolved_first_contact)::int AS hits,
              array_agg(cv.id::text) AS ids, array_agg(cv.channel_type::text) AS channels
         FROM conversation.conversations cv
        WHERE cv.assigned_user_id IS NOT NULL AND cv.is_fcr_eligible AND cv.status IN ('RESOLVED', 'CLOSED')
          AND COALESCE(cv.resolved_at, cv.closed_at) >= $1 AND COALESCE(cv.resolved_at, cv.closed_at) < $2
          AND ($3::uuid[] IS NULL OR cv.assigned_user_id = ANY ($3::uuid[]))
          AND EXISTS (SELECT 1 FROM training.competency_signal_map m WHERE m.is_active AND m.signal_type = 'FCR')
        GROUP BY 1
       UNION ALL
       SELECT cv.assigned_user_id, 'REOPEN_RATE', count(*)::int, count(*) FILTER (WHERE cv.reopened_count > 0)::int,
              array_agg(cv.id::text), array_agg(cv.channel_type::text)
         FROM conversation.conversations cv
        WHERE cv.assigned_user_id IS NOT NULL AND cv.status IN ('RESOLVED', 'CLOSED')
          AND COALESCE(cv.resolved_at, cv.closed_at) >= $1 AND COALESCE(cv.resolved_at, cv.closed_at) < $2
          AND ($3::uuid[] IS NULL OR cv.assigned_user_id = ANY ($3::uuid[]))
          AND EXISTS (SELECT 1 FROM training.competency_signal_map m WHERE m.is_active AND m.signal_type = 'REOPEN')
        GROUP BY 1`, [from, to, userIds]);
    const mix = (chs: string[]) => chs.reduce<Record<string, number>>((acc, ch) => ({ ...acc, [ch]: (acc[ch] ?? 0) + 1 }), {});
    return [
      ...qa.rows.map((r) => ({ userId: r.user_id, metric: 'QA_CRITERION_PASS_RATE' as GapMetric, key: r.key, n: r.n, hits: r.hits,
        evidenceIds: r.ids, evaluatorTypes: r.types, channelMix: mix(r.channels) })),
      ...conv.rows.map((r) => ({ userId: r.user_id, metric: r.metric as GapMetric, key: r.metric === 'FCR_RATE' ? 'FCR' : 'REOPEN', n: r.n, hits: r.hits,
        evidenceIds: r.ids, evaluatorTypes: [], channelMix: mix(r.channels) })),
    ];
  }

  generate(user: AuthUser, t: z.infer<typeof generateSchema>) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const to = new Date();
      const from = new Date(to.getTime() - t.windowDays * 86_400_000);
      const metrics = await this.measure(c, from, to, t.userIds ?? null);
      const { gaps, insufficient } = detectGaps(metrics, t as GapThresholds);
      const created: string[] = [];
      const deduplicated: string[] = [];
      const noModule: Array<{ competencyCode: string }> = [];
      for (const g of gaps) {
        const signalType = g.metric === 'QA_CRITERION_PASS_RATE' ? 'QA_CRITERION' : g.metric === 'FCR_RATE' ? 'FCR' : 'REOPEN';
        const map = (await c.query<{ competency_id: string; code: string; name: string }>(
          `SELECT m.competency_id, c.code, c.name FROM training.competency_signal_map m
             JOIN training.competencies c ON c.tenant_id = m.tenant_id AND c.id = m.competency_id
            WHERE m.is_active AND m.signal_type = $1 AND COALESCE(m.criterion_code, '') = $2`,
          [signalType, signalType === 'QA_CRITERION' ? g.key : ''])).rows[0];
        if (!map) continue;
        const mod = (await c.query<{ id: string; title: string }>(
          `SELECT id, title FROM training.training_modules WHERE competency_id = $1 AND is_active AND data_origin = 'OPERATIONAL'
            ORDER BY created_at LIMIT 1`, [map.competency_id])).rows[0];
        if (!mod) { noModule.push({ competencyCode: map.code }); continue; }
        const dedupeKey = `${g.userId}:${g.metric}:${g.key}`;
        const evidence = {
          metric: g.metric, key: g.key, value: g.value, n: g.n, hits: g.hits, threshold: g.threshold, tenantRate: g.tenantRate,
          window: { from: from.toISOString(), to: to.toISOString(), days: t.windowDays }, thresholds: t,
          evidenceIds: g.evidenceIds.slice(0, MAX_EVIDENCE_IDS), evidenceIdsTotal: g.evidenceIds.length,
          evidenceKind: g.metric === 'QA_CRITERION_PASS_RATE' ? 'qa.qa_evaluations' : 'conversation.conversations',
          evaluatorTypes: g.evaluatorTypes, channelMix: g.channelMix, requiresHumanValidation: g.requiresHumanValidation,
          generator: GENERATOR_VERSION,
        };
        const ins = await c.query<{ id: string }>(
          `INSERT INTO training.training_recommendations (tenant_id, user_id, competency_id, training_module_id, trigger_source,
             evidence_evaluation_ids, rationale, baseline_metric_value, status, evidence, gap_metric, gap_key, generator_version, dedupe_key,
             window_from, window_to)
           VALUES ($1, $2, $3, $4, $5, $6::uuid[], $7, $8, 'RECOMMENDED', $9::jsonb, $10, $11, $12, $13, $14, $15)
           ON CONFLICT (tenant_id, dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('RECOMMENDED', 'APPROVED_BY_TRAINER', 'ASSIGNED')
           DO NOTHING RETURNING id`,
          [user.tenantId, g.userId, map.competency_id, mod.id, TRIGGER_SOURCE[g.metric],
            g.metric === 'QA_CRITERION_PASS_RATE' ? g.evidenceIds.slice(0, MAX_EVIDENCE_IDS) : [],
            rationale(g, map.name, mod.title, t.windowDays), g.value, JSON.stringify(evidence), g.metric, g.key, GENERATOR_VERSION, dedupeKey, from, to]);
        if (ins.rows[0]) created.push(ins.rows[0].id); else deduplicated.push(dedupeKey);
      }
      const generationId = randomUUID();
      await this.audit(c, user, 'TRAINING_RECOMMENDATIONS_GENERATED', 'training.generation_run', generationId,
        { thresholds: t, measured: metrics.length, gaps: gaps.length, created: created.length, deduplicated: deduplicated.length,
          insufficient: insufficient.length, noModule: noModule.length });
      return {
        generationId, generator: GENERATOR_VERSION, window: { from, to }, measured: metrics.length, gaps: gaps.length,
        created, deduplicated, insufficientSample: insufficient, noOperationalModule: noModule,
        note: 'Sugerencias de formación para revisión de un formador; no son evaluaciones de desempeño ni decisiones laborales.',
      };
    });
  }

  // ---------------------------------------------------------------- recomendaciones
  list(user: AuthUser, q: z.infer<typeof listQuery>) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const res = await c.query(
        `SELECT tr.id, tr.user_id, u.full_name AS agent_name, tr.trigger_source, tr.gap_metric, tr.gap_key, tr.rationale, tr.status,
                tr.baseline_metric_value, tr.post_training_metric_value, tr.evidence, tr.window_from, tr.window_to, tr.created_at,
                tr.reviewed_by_user_id, tr.decided_at, tr.data_origin,
                c.code AS competency_code, c.name AS competency_name, tm.title AS module_title, tm.module_type, tm.estimated_duration_min,
                ta.id AS assignment_id, ta.status AS assignment_status, ta.due_at, tp.progress_pct, tp.assessment_score
           FROM training.training_recommendations tr
           JOIN iam.users u ON u.id = tr.user_id
           JOIN training.competencies c ON c.tenant_id = tr.tenant_id AND c.id = tr.competency_id
           JOIN training.training_modules tm ON tm.tenant_id = tr.tenant_id AND tm.id = tr.training_module_id
           LEFT JOIN LATERAL (SELECT * FROM training.training_assignments a WHERE a.tenant_id = tr.tenant_id AND a.recommendation_id = tr.id
                               ORDER BY a.assigned_at DESC LIMIT 1) ta ON true
           LEFT JOIN training.training_progress tp ON tp.tenant_id = ta.tenant_id AND tp.assignment_id = ta.id
          WHERE tr.data_origin = $1 AND ($2::boolean OR tr.user_id = $3) AND ($4::text IS NULL OR tr.status = $4)
          ORDER BY tr.created_at DESC LIMIT $5`,
        [q.origin, this.manager(user), user.userId, q.status ?? null, q.limit]);
      return { origin: q.origin, items: res.rows };
    });
  }

  detail(user: AuthUser, id: string) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const rec = (await c.query(`SELECT * FROM training.training_recommendations WHERE id = $1`, [id])).rows[0];
      if (!rec || (!this.manager(user) && rec.user_id !== user.userId)) throw new NotFoundException('Recomendación no encontrada');
      const assignments = await c.query(
        `SELECT a.*, p.progress_pct, p.assessment_score, p.attempts_count, p.time_spent_sec, p.last_activity_at
           FROM training.training_assignments a LEFT JOIN training.training_progress p ON p.tenant_id = a.tenant_id AND p.assignment_id = a.id
          WHERE a.recommendation_id = $1 ORDER BY a.assigned_at`, [id]);
      const outcomes = await c.query(`SELECT * FROM training.training_outcomes WHERE recommendation_id = $1 ORDER BY measured_at`, [id]);
      return { recommendation: rec, assignments: assignments.rows, outcomes: outcomes.rows };
    });
  }

  private async lockRec(c: PoolClient, id: string) {
    const rec = (await c.query<{ id: string; user_id: string; status: string; data_origin: string; evidence: Record<string, any> | null; training_module_id: string; gap_metric: string | null; gap_key: string | null; baseline_metric_value: string | null }>(
      `SELECT id, user_id, status, data_origin, evidence, training_module_id, gap_metric, gap_key, baseline_metric_value
         FROM training.training_recommendations WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!rec) throw new NotFoundException('Recomendación no encontrada');
    if (rec.data_origin === 'SEED_DEMO') throw new ConflictException('Las recomendaciones de demostración no se operan');
    return rec;
  }

  decide(user: AuthUser, id: string, decision: 'APPROVED_BY_TRAINER' | 'DISMISSED', notes: string, evidenceReviewed?: boolean) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const rec = await this.lockRec(c, id);
      if (rec.user_id === user.userId) throw new ForbiddenException('Nadie aprueba ni descarta su propia recomendación');
      if (rec.status !== 'RECOMMENDED') throw new ConflictException(`La recomendación está ${rec.status}`);
      if (decision === 'APPROVED_BY_TRAINER' && rec.evidence?.requiresHumanValidation && !evidenceReviewed) {
        throw new ConflictException('La evidencia incluye evaluaciones automáticas: confirme que la revisó (evidenceReviewed)');
      }
      await c.query(
        `UPDATE training.training_recommendations SET status = $2, reviewed_by_user_id = $3, decided_at = now(), decision_notes = $4, updated_at = now()
          WHERE id = $1`, [id, decision, user.userId, notes]);
      await this.audit(c, user, decision === 'DISMISSED' ? 'TRAINING_RECOMMENDATION_DISMISSED' : 'TRAINING_RECOMMENDATION_APPROVED',
        'training.training_recommendations', id, { notes, evidenceReviewed: evidenceReviewed ?? null });
      return { id, status: decision };
    });
  }

  assign(user: AuthUser, id: string, dueAt?: string) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const rec = await this.lockRec(c, id);
      if (rec.status !== 'APPROVED_BY_TRAINER') throw new ConflictException('Solo se asigna una recomendación aprobada por formación');
      const a = await c.query<{ id: string }>(
        `INSERT INTO training.training_assignments (tenant_id, recommendation_id, user_id, training_module_id, assigned_by_user_id, due_at)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, [user.tenantId, id, rec.user_id, rec.training_module_id, user.userId, dueAt ?? null]);
      await c.query(`INSERT INTO training.training_progress (tenant_id, assignment_id, user_id) VALUES ($1, $2, $3)`, [user.tenantId, a.rows[0].id, rec.user_id]);
      await c.query(`UPDATE training.training_recommendations SET status = 'ASSIGNED', updated_at = now() WHERE id = $1`, [id]);
      await this.audit(c, user, 'TRAINING_ASSIGNED', 'training.training_assignments', a.rows[0].id, { recommendationId: id, dueAt: dueAt ?? null });
      return { assignmentId: a.rows[0].id, status: 'ASSIGNED' };
    });
  }

  // ---------------------------------------------------------------- asignaciones (la persona asignada)
  assignments(user: AuthUser) {
    return this.db.withTenantTx(this.ctx(user), async (c) => ({
      items: (await c.query(
        `SELECT a.id, a.recommendation_id, a.user_id, u.full_name AS agent_name, a.status, a.due_at, a.assigned_at, a.completed_at,
                tm.title AS module_title, tm.module_type, tm.estimated_duration_min, tm.passing_score, tm.content_uri,
                p.progress_pct, p.assessment_score, p.attempts_count, p.time_spent_sec
           FROM training.training_assignments a
           JOIN iam.users u ON u.id = a.user_id
           JOIN training.training_modules tm ON tm.tenant_id = a.tenant_id AND tm.id = a.training_module_id
           LEFT JOIN training.training_progress p ON p.tenant_id = a.tenant_id AND p.assignment_id = a.id
          WHERE a.data_origin = 'OPERATIONAL' AND ($1::boolean OR a.user_id = $2)
          ORDER BY a.assigned_at DESC LIMIT 100`, [this.manager(user), user.userId])).rows,
    }));
  }

  private async ownAssignment(c: PoolClient, user: AuthUser, id: string) {
    const a = (await c.query<{ id: string; user_id: string; status: string; recommendation_id: string | null; passing_score: string | null }>(
      `SELECT a.id, a.user_id, a.status, a.recommendation_id, tm.passing_score
         FROM training.training_assignments a JOIN training.training_modules tm ON tm.tenant_id = a.tenant_id AND tm.id = a.training_module_id
        WHERE a.id = $1 AND a.data_origin = 'OPERATIONAL' FOR UPDATE OF a`, [id])).rows[0];
    if (!a || a.user_id !== user.userId) throw new NotFoundException('Asignación no encontrada');
    if (!['ASSIGNED', 'IN_PROGRESS'].includes(a.status)) throw new ConflictException(`La asignación está ${a.status}`);
    return a;
  }

  progress(user: AuthUser, id: string, b: z.infer<typeof progressSchema>) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      await this.ownAssignment(c, user, id);
      await c.query(
        `UPDATE training.training_progress SET progress_pct = GREATEST(progress_pct, $2), time_spent_sec = time_spent_sec + COALESCE($3, 0),
                assessment_score = COALESCE($4, assessment_score), attempts_count = attempts_count + CASE WHEN $4::numeric IS NULL THEN 0 ELSE 1 END,
                last_activity_at = now(), updated_at = now()
          WHERE assignment_id = $1`, [id, b.progressPct, b.timeSpentSec ?? null, b.assessmentScore ?? null]);
      await c.query(`UPDATE training.training_assignments SET status = 'IN_PROGRESS' WHERE id = $1 AND status = 'ASSIGNED'`, [id]);
      return (await c.query(`SELECT progress_pct, assessment_score, attempts_count, time_spent_sec FROM training.training_progress WHERE assignment_id = $1`, [id])).rows[0];
    });
  }

  complete(user: AuthUser, id: string) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const a = await this.ownAssignment(c, user, id);
      const p = (await c.query<{ progress_pct: string; assessment_score: string | null }>(
        `SELECT progress_pct, assessment_score FROM training.training_progress WHERE assignment_id = $1`, [id])).rows[0];
      if (!p || Number(p.progress_pct) < 100) throw new ConflictException('El módulo no está recorrido al 100 %');
      if (a.passing_score !== null && (p.assessment_score === null || Number(p.assessment_score) < Number(a.passing_score))) {
        throw new ConflictException(`El módulo exige una evaluación con al menos ${a.passing_score}`);
      }
      await c.query(`UPDATE training.training_assignments SET status = 'COMPLETED', completed_at = now() WHERE id = $1`, [id]);
      if (a.recommendation_id) {
        await c.query(`UPDATE training.training_recommendations SET status = 'COMPLETED', updated_at = now() WHERE id = $1 AND status = 'ASSIGNED'`, [a.recommendation_id]);
      }
      await this.audit(c, user, 'TRAINING_COMPLETED', 'training.training_assignments', id, { recommendationId: a.recommendation_id });
      return { id, status: 'COMPLETED' };
    });
  }

  /** Ruta heredada: completa la asignación vigente de la recomendación (solo la persona asignada). */
  completeByRecommendation(user: AuthUser, recommendationId: string) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const a = (await c.query<{ id: string }>(
        `SELECT a.id FROM training.training_assignments a
           JOIN training.training_recommendations tr ON tr.tenant_id = a.tenant_id AND tr.id = a.recommendation_id
          WHERE tr.id = $1 AND a.user_id = $2 AND a.status IN ('ASSIGNED', 'IN_PROGRESS') ORDER BY a.assigned_at DESC LIMIT 1`,
        [recommendationId, user.userId])).rows[0];
      if (!a) throw new NotFoundException('No tienes una asignación abierta para esta recomendación');
      return a.id;
    }).then((assignmentId) => this.complete(user, assignmentId));
  }

  // ---------------------------------------------------------------- resultado posterior
  measureOutcome(user: AuthUser, id: string) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const rec = await this.lockRec(c, id);
      if (rec.status !== 'COMPLETED') throw new ConflictException('Se mide después de completar la formación');
      const a = (await c.query<{ id: string; completed_at: Date }>(
        `SELECT id, completed_at FROM training.training_assignments WHERE recommendation_id = $1 AND status = 'COMPLETED'
          ORDER BY completed_at DESC LIMIT 1`, [id])).rows[0];
      if (!a) throw new ConflictException('Sin asignación completada');
      const ev = rec.evidence ?? {};
      const windowDays: number = ev.window?.days ?? 30;
      const minSample: number = ev.thresholds?.minSample ?? 5;
      const from = new Date(a.completed_at);
      const to = new Date(from.getTime() + windowDays * 86_400_000);
      const now = new Date();
      const metrics = now >= to ? await this.measure(c, from, to, [rec.user_id]) : [];
      const post = metrics.find((m) => m.metric === rec.gap_metric && m.key === rec.gap_key) ?? null;
      const baseline = { value: Number(rec.baseline_metric_value), n: Number(ev.n ?? 0), from: ev.window?.from, to: ev.window?.to };
      const out = compareOutcome({ metric: rec.gap_metric as GapMetric, baseline, post: post ? { n: post.n, hits: post.hits } : null, minSample, windowClosed: now >= to });
      const postJson = out.post ? { ...out.post, from: from.toISOString(), to: to.toISOString() } : null;
      const ins = await c.query<{ id: string }>(
        `INSERT INTO training.training_outcomes (tenant_id, recommendation_id, assignment_id, metric, baseline, post, delta, status, measured_by)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9) RETURNING id`,
        [user.tenantId, id, a.id, rec.gap_metric, JSON.stringify(baseline), JSON.stringify(postJson), out.delta, out.status, user.userId]);
      if (out.status === 'MEASURED') {
        await c.query(`UPDATE training.training_recommendations SET post_training_metric_value = $2, updated_at = now() WHERE id = $1`, [id, out.post!.value]);
      }
      await this.audit(c, user, 'TRAINING_OUTCOME_MEASURED', 'training.training_outcomes', ins.rows[0].id, { status: out.status, delta: out.delta });
      return { id: ins.rows[0].id, ...out, baseline, postWindow: { from, to },
        note: 'Comparación antes/después con la misma métrica y ventana de igual duración; no prueba causalidad.' };
    });
  }
}

@ApiTags('Capacitación')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1/training')
export class TrainingController {
  constructor(@Inject(TrainingService) private readonly service: TrainingService) {}

  @Get('catalog')
  @RequirePermissions(PERMISSIONS.TRAINING_MANAGE, PERMISSIONS.INBOX_HANDLE)
  catalog(@CurrentUser() user: AuthUser) {
    return this.service.catalog(user);
  }

  @Post('competencies')
  @RequirePermissions(PERMISSIONS.TRAINING_MANAGE)
  createCompetency(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const p = competencySchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.createCompetency(user, p.data);
  }

  @Post('modules')
  @RequirePermissions(PERMISSIONS.TRAINING_MANAGE)
  createModule(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const p = moduleSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.createModule(user, p.data);
  }

  @Post('signal-map')
  @RequirePermissions(PERMISSIONS.TRAINING_MANAGE)
  @ApiOperation({ summary: 'Asocia una señal (criterio QA, FCR, reaperturas) a una competencia' })
  mapSignal(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const p = mapSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.mapSignal(user, p.data);
  }

  @Post('recommendations/generate')
  @RequirePermissions(PERMISSIONS.TRAINING_MANAGE)
  @ApiOperation({ summary: 'Genera recomendaciones desde brechas medidas (umbrales y muestra mínima explícitos)' })
  generate(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const p = generateSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.generate(user, p.data);
  }

  @Get('recommendations')
  @RequirePermissions(PERMISSIONS.TRAINING_MANAGE, PERMISSIONS.INBOX_HANDLE)
  list(@CurrentUser() user: AuthUser, @Query() query: unknown) {
    const p = listQuery.safeParse(query);
    if (!p.success) throw bad(p.error);
    return this.service.list(user, p.data);
  }

  @Get('recommendations/:id')
  @RequirePermissions(PERMISSIONS.TRAINING_MANAGE, PERMISSIONS.INBOX_HANDLE)
  detail(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.detail(user, id);
  }

  @Post('recommendations/:id/approve')
  @RequirePermissions(PERMISSIONS.TRAINING_MANAGE)
  approve(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const p = approveSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.decide(user, id, 'APPROVED_BY_TRAINER', p.data.notes, p.data.evidenceReviewed);
  }

  @Post('recommendations/:id/dismiss')
  @RequirePermissions(PERMISSIONS.TRAINING_MANAGE)
  dismiss(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const p = notesSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.decide(user, id, 'DISMISSED', p.data.notes);
  }

  @Post('recommendations/:id/assign')
  @RequirePermissions(PERMISSIONS.TRAINING_MANAGE)
  assign(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const p = assignSchema.safeParse(body ?? {});
    if (!p.success) throw bad(p.error);
    return this.service.assign(user, id, p.data.dueAt);
  }

  @Post('recommendations/:id/complete')
  @RequirePermissions(PERMISSIONS.TRAINING_MANAGE, PERMISSIONS.INBOX_HANDLE)
  @ApiOperation({ summary: 'Completa la asignación abierta de la recomendación (solo la persona asignada)' })
  completeLegacy(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.completeByRecommendation(user, id);
  }

  @Post('recommendations/:id/outcome')
  @RequirePermissions(PERMISSIONS.TRAINING_MANAGE)
  @ApiOperation({ summary: 'Mide el resultado posterior con la misma métrica y una ventana comparable' })
  outcome(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.measureOutcome(user, id);
  }

  @Get('assignments')
  @RequirePermissions(PERMISSIONS.TRAINING_MANAGE, PERMISSIONS.INBOX_HANDLE)
  assignments(@CurrentUser() user: AuthUser) {
    return this.service.assignments(user);
  }

  @Post('assignments/:id/progress')
  @RequirePermissions(PERMISSIONS.TRAINING_MANAGE, PERMISSIONS.INBOX_HANDLE)
  progress(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const p = progressSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.progress(user, id, p.data);
  }

  @Post('assignments/:id/complete')
  @RequirePermissions(PERMISSIONS.TRAINING_MANAGE, PERMISSIONS.INBOX_HANDLE)
  complete(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.complete(user, id);
  }
}

@Module({ controllers: [TrainingController], providers: [TrainingService] })
export class TrainingModule {}
