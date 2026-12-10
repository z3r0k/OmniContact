import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Inject, Injectable, Module, NotFoundException,
  Param, ParseUUIDPipe, Post, Query, Res, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { createHash, randomUUID } from 'node:crypto';
import type { Response } from 'express';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { KPI_BY_CODE, KPI_ENGINE_VERSION, definitionHash } from '../../analytics/kpi-catalog';
import {
  AGENT_CODES, AI_CODES, KpiDefinitionRef, KpiFilters, KpiResult, KpiWindow, OPS_CODES, aiAggregates, backlogSnapshot, buildAiKpis,
  buildOpsKpis, buildProcessKpis, catalogWithDefinitions, loadDefinitions, opsAggregates, resolveWindow,
} from '../../analytics/kpi-engine';
import { compare, directValues } from '../../analytics/kpi-reconcile';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { AuthUser, CurrentUser } from '../../auth/auth.types';
import { PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { DatabaseService } from '../../database/database.service';

/**
 * Fase 11 — BI, diccionario KPI y conciliación.
 * Todos los tableros salen del motor de KPI (fuentes OPERATIONAL, ventana en zona horaria
 * del tenant, numerador/denominador, definición versionada). La semilla se muestra aparte
 * como demostración. Las lecturas usan el rol de solo lectura omnicontact_analytics_ro.
 */

const channel = z.enum(['WHATSAPP', 'TELEPHONY', 'EMAIL', 'VOICEBOT', 'WEB_CHAT', 'SOCIAL_FACEBOOK', 'SOCIAL_INSTAGRAM', 'SOCIAL_X', 'OTHER']);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'formato AAAA-MM-DD');
const windowQuery = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
  timezone: z.string().min(1).max(64).optional(),
  channelType: channel.optional(),
  queueId: z.string().uuid().optional(),
});
const dashboardQuery = windowQuery.extend({ view: z.enum(['executive', 'operational', 'channel', 'agent', 'ai']).default('executive') });
const exportQuery = windowQuery.extend({
  domain: z.enum(['operational', 'ai']).default('operational'),
  dimension: z.enum(['total', 'day', 'channel', 'queue']).default('day'),
});
const proposalSchema = z.object({
  kpiCode: z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/),
  ownerRole: z.string().trim().min(2).max(80),
  parameters: z.record(z.number()).default({}),
  reason: z.string().trim().min(10).max(1000),
}).strict();
const decisionSchema = z.object({ reason: z.string().trim().min(10).max(1000) }).strict();

const MAX_WINDOW_DAYS = 366;
const MAX_EXPORT_ROWS = 5000;
const bad = (e: z.ZodError) => new BadRequestException(e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', '));

type WindowQuery = z.infer<typeof windowQuery>;

/** Escapa celdas CSV y neutraliza fórmulas (=, +, -, @) en texto. */
export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

@Injectable()
export class AnalyticsService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  private ctx(user: AuthUser, repeatableRead = false) {
    return { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId, repeatableRead };
  }

  /** Ventana por defecto: últimos 30 días (incluye hoy) en la zona horaria del tenant. */
  private async window(c: PoolClient, q: WindowQuery): Promise<KpiWindow> {
    const tzRow = await c.query<{ tz: string | null }>(`SELECT default_timezone AS tz FROM platform.tenants WHERE id = platform.current_tenant_id()`);
    const timezone = q.timezone ?? tzRow.rows[0]?.tz ?? 'UTC';
    const valid = await c.query(`SELECT 1 FROM pg_timezone_names WHERE name = $1`, [timezone]);
    if (!valid.rowCount) throw new BadRequestException(`Zona horaria desconocida: ${timezone}`);
    const today = (await c.query<{ d: string }>(`SELECT to_char((now() AT TIME ZONE $1)::date, 'YYYY-MM-DD') AS d`, [timezone])).rows[0].d;
    const to = q.to ?? today;
    const from = q.from ?? (await c.query<{ d: string }>(`SELECT to_char($1::date - 29, 'YYYY-MM-DD') AS d`, [to])).rows[0].d;
    const span = (await c.query<{ n: number }>(`SELECT ($2::date - $1::date)::int AS n`, [from, to])).rows[0].n;
    if (span < 0) throw new BadRequestException('La fecha inicial es posterior a la final');
    if (span >= MAX_WINDOW_DAYS) throw new BadRequestException(`La ventana máxima es de ${MAX_WINDOW_DAYS} días`);
    return resolveWindow(c, from, to, timezone);
  }

  private filters(q: WindowQuery): KpiFilters {
    return { channelType: q.channelType ?? null, queueId: q.queueId ?? null };
  }

  private summary(defs: Map<string, KpiDefinitionRef>) {
    let approved = 0;
    let draft = 0;
    for (const d of defs.values()) (d.status === 'APPROVED' ? approved++ : draft++);
    return { approved, draft, unregistered: KPI_BY_CODE.size - approved - draft };
  }

  private async demoSummary(c: PoolClient) {
    const r = await c.query(
      `SELECT count(*)::int AS conversations, count(*) FILTER (WHERE status::text IN ('RESOLVED','CLOSED'))::int AS resolved,
              (SELECT count(*)::int FROM ai.ai_interactions WHERE data_origin = 'SEED_DEMO') AS ai_interactions
         FROM conversation.conversations WHERE data_origin = 'SEED_DEMO'`);
    return {
      notice: 'Datos de demostración del seed: no son operación real y no entran en ningún indicador.',
      totalConversations: r.rows[0].conversations, resolvedConversations: r.rows[0].resolved, aiInteractions: r.rows[0].ai_interactions,
    };
  }

  private async names(user: AuthUser, kind: 'users' | 'queues' | 'ai_agents', ids: string[]) {
    if (!ids.length) return new Map<string, string>();
    const sql = {
      users: `SELECT id::text, full_name AS name FROM iam.users WHERE id = ANY($1::uuid[])`,
      queues: `SELECT id::text, name FROM workforce.queues WHERE id = ANY($1::uuid[])`,
      ai_agents: `SELECT id::text, name FROM ai.ai_agents WHERE id = ANY($1::uuid[])`,
    }[kind];
    return this.db.withTenantTx(this.ctx(user), async (c) =>
      new Map((await c.query<{ id: string; name: string }>(sql, [ids])).rows.map((r) => [r.id, r.name])));
  }

  async dashboard(user: AuthUser, q: z.infer<typeof dashboardQuery>) {
    const data = await this.db.withAnalyticsTx(this.ctx(user), async (c) => {
      const w = await this.window(c, q);
      const f = this.filters(q);
      const defs = await loadDefinitions(c);
      const head = { engine: KPI_ENGINE_VERSION, view: q.view, window: w, filters: f, definitions: this.summary(defs), generatedAt: new Date().toISOString() };
      const opsTotal = (await opsAggregates(c, w, f, 'total', defs))[0];
      switch (q.view) {
        case 'executive': {
          const aiTotal = (await aiAggregates(c, w, f, 'total'))[0];
          const daily = await opsAggregates(c, w, f, 'day', defs);
          return {
            ...head,
            human: buildOpsKpis(opsTotal, defs, ['OPS_RECEIVED', 'OPS_HANDLED', 'OPS_RESOLVED', 'OPS_SERVICE_LEVEL', 'OPS_ASA_SEC', 'OPS_AHT_SEC', 'OPS_ABANDON_RATE', 'OPS_FCR_RATE']),
            process: buildProcessKpis(await backlogSnapshot(c, f), defs),
            ai: buildAiKpis(aiTotal, opsTotal, defs, ['AI_INTERACTIONS', 'AI_HANDOFF_RATE', 'AI_ABSTENTION_RATE', 'AI_CITATION_COVERAGE', 'AI_COST_PER_INTERACTION_USD', 'AI_CONTAINMENT_RATE']),
            daily: daily.map((d) => ({ day: d.k, kpis: buildOpsKpis(d, defs, ['OPS_RECEIVED', 'OPS_HANDLED', 'OPS_RESOLVED']) })),
            demo: await this.demoSummary(c),
          };
        }
        case 'operational': {
          const byQueue = await opsAggregates(c, w, f, 'queue', defs);
          return { ...head, total: buildOpsKpis(opsTotal, defs), process: buildProcessKpis(await backlogSnapshot(c, f), defs),
            byQueue: byQueue.map((r) => ({ key: r.k as string, kpis: buildOpsKpis(r, defs) })) };
        }
        case 'channel': {
          const byChannel = await opsAggregates(c, w, f, 'channel', defs);
          return { ...head, byChannel: byChannel.map((r) => ({ key: r.k as string, kpis: buildOpsKpis(r, defs) })) };
        }
        case 'agent': {
          const rows = await opsAggregates(c, w, f, 'agent_stratum', defs);
          return {
            ...head,
            note: 'Indicadores por asesor estratificados por canal y complejidad. No se ordenan ni se comparan entre estratos, '
              + 'y no se comparan con la IA: son poblaciones distintas. No sirven para decisiones disciplinarias automáticas. '
              + 'Limitación: la complejidad aún no se clasifica en operación; las conversaciones nuevas quedan con el valor por defecto STANDARD.',
            strata: rows.map((r) => {
              const [userId, channelType, complexity] = String(r.k).split('|');
              return { userId, channelType, complexity, kpis: buildOpsKpis(r, defs, AGENT_CODES) };
            }),
          };
        }
        case 'ai': {
          const aiTotal = (await aiAggregates(c, w, f, 'total'))[0];
          const byAgent = await aiAggregates(c, w, f, 'ai_agent');
          const byChannel = await aiAggregates(c, w, f, 'channel');
          return {
            ...head,
            note: 'Indicadores de IA separados de los humanos. Las interacciones del Golden Set (SYNTHETIC_DEV) y del seed no se incluyen.',
            total: buildAiKpis(aiTotal, opsTotal, defs),
            byAiAgent: byAgent.map((r) => ({ key: r.k as string, kpis: buildAiKpis(r, undefined, defs, AI_CODES.filter((x) => x !== 'AI_CONTAINMENT_RATE')) })),
            byChannel: byChannel.map((r) => ({ key: r.k as string, kpis: buildAiKpis(r, undefined, defs, AI_CODES.filter((x) => x !== 'AI_CONTAINMENT_RATE')) })),
          };
        }
      }
    });
    return this.withNames(user, data as Record<string, unknown>);
  }

  /** Resuelve nombres de asesores, colas y agentes IA con el rol de aplicación (el rol BI no lee iam). */
  private async withNames(user: AuthUser, data: Record<string, unknown>) {
    if (Array.isArray(data.strata)) {
      const m = await this.names(user, 'users', [...new Set((data.strata as Array<{ userId: string }>).map((s) => s.userId))]);
      data.strata = (data.strata as Array<{ userId: string }>).map((s) => ({ ...s, agentName: m.get(s.userId) ?? null }));
    }
    if (Array.isArray(data.byQueue)) {
      const m = await this.names(user, 'queues', (data.byQueue as Array<{ key: string }>).map((s) => s.key).filter((k) => k !== 'SIN_COLA'));
      data.byQueue = (data.byQueue as Array<{ key: string }>).map((s) => ({ ...s, label: s.key === 'SIN_COLA' ? 'Sin cola' : m.get(s.key) ?? s.key }));
    }
    if (Array.isArray(data.byAiAgent)) {
      const m = await this.names(user, 'ai_agents', (data.byAiAgent as Array<{ key: string }>).map((s) => s.key));
      data.byAiAgent = (data.byAiAgent as Array<{ key: string }>).map((s) => ({ ...s, label: m.get(s.key) ?? s.key }));
    }
    return data;
  }

  // ------------------------------ Diccionario -------------------------------

  definitions(user: AuthUser) {
    return this.db.withAnalyticsTx(this.ctx(user), async (c) => {
      const rows = await c.query(
        `SELECT id, kpi_code, version_number, status, owner_role, parameters, proposal_reason, proposed_by, proposed_at,
                decided_by, decided_at, decision_reason, effective_from, effective_to, engine_version, definition_hash
           FROM analytics.kpi_definition_versions ORDER BY kpi_code, version_number DESC`);
      return { engine: KPI_ENGINE_VERSION, items: catalogWithDefinitions(rows.rows) };
    });
  }

  propose(user: AuthUser, b: z.infer<typeof proposalSchema>) {
    const entry = KPI_BY_CODE.get(b.kpiCode);
    if (!entry) throw new NotFoundException('KPI no incluido en el catálogo del motor');
    if (entry.unavailableSource) throw new ConflictException('El KPI no tiene fuente operativa; no se puede registrar');
    let parameters: Record<string, number> = {};
    if (entry.parameters) {
      const p = entry.parameters.safeParse(b.parameters);
      if (!p.success) throw new BadRequestException(`Parámetros de negocio requeridos: ${p.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', ')}`);
      parameters = p.data as Record<string, number>;
    } else if (Object.keys(b.parameters).length) {
      throw new BadRequestException('Este KPI no admite parámetros');
    }
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const next = await c.query<{ v: number }>(
        `SELECT COALESCE(max(version_number), 0) + 1 AS v FROM analytics.kpi_definition_versions WHERE kpi_code = $1`, [b.kpiCode]);
      const id = randomUUID();
      try {
        await c.query(
          `INSERT INTO analytics.kpi_definition_versions (tenant_id, id, kpi_code, version_number, domain, name, objective, owner_role, unit,
             formula, numerator, denominator, inclusions, exclusions, observation_window, timezone_policy, granularity, source, latency,
             dimensions, missing_data_policy, parameters, engine_version, definition_hash, proposal_reason, proposed_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22::jsonb,$23,$24,$25,$26)`,
          [user.tenantId, id, entry.code, next.rows[0].v, entry.domain, entry.name, entry.objective, b.ownerRole, entry.unit,
            entry.formula, entry.numerator, entry.denominator, entry.inclusions, entry.exclusions, entry.observationWindow,
            entry.timezonePolicy, entry.granularity, entry.source, entry.latency, entry.dimensions, entry.missingDataPolicy,
            JSON.stringify(parameters), KPI_ENGINE_VERSION, definitionHash(entry, parameters), b.reason, user.userId]);
      } catch (e) {
        if ((e as { code?: string }).code === '23505') throw new ConflictException('Ya hay un borrador abierto para este KPI');
        throw e;
      }
      await this.audit(c, user, 'KPI_DEFINITION_PROPOSED', id, { kpiCode: entry.code, version: next.rows[0].v, ownerRole: b.ownerRole, parameters });
      return { id, kpiCode: entry.code, version: next.rows[0].v, status: 'DRAFT' };
    });
  }

  decide(user: AuthUser, id: string, decision: 'APPROVED' | 'REJECTED', reason: string) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const cur = await c.query<{ kpi_code: string; status: string; proposed_by: string; version_number: number }>(
        `SELECT kpi_code, status, proposed_by, version_number FROM analytics.kpi_definition_versions WHERE id = $1 FOR UPDATE`, [id]);
      if (!cur.rowCount) throw new NotFoundException('Versión de KPI no encontrada');
      const v = cur.rows[0];
      if (v.status !== 'DRAFT') throw new ConflictException(`La versión está ${v.status}; solo se decide un borrador`);
      if (v.proposed_by === user.userId) throw new ForbiddenException('Separación de funciones: quien propone no puede decidir');
      if (decision === 'APPROVED') {
        await c.query(
          `UPDATE analytics.kpi_definition_versions SET status = 'SUPERSEDED', effective_to = now()
            WHERE kpi_code = $1 AND status = 'APPROVED'`, [v.kpi_code]);
        await c.query(
          `UPDATE analytics.kpi_definition_versions SET status = 'APPROVED', decided_by = $2, decided_at = now(), decision_reason = $3, effective_from = now()
            WHERE id = $1`, [id, user.userId, reason]);
      } else {
        await c.query(
          `UPDATE analytics.kpi_definition_versions SET status = 'REJECTED', decided_by = $2, decided_at = now(), decision_reason = $3 WHERE id = $1`,
          [id, user.userId, reason]);
      }
      await this.audit(c, user, decision === 'APPROVED' ? 'KPI_DEFINITION_APPROVED' : 'KPI_DEFINITION_REJECTED', id,
        { kpiCode: v.kpi_code, version: v.version_number, reason });
      return { id, kpiCode: v.kpi_code, version: v.version_number, status: decision };
    });
  }

  // ------------------------------ Conciliación ------------------------------

  /** Calcula todos los KPI del motor y los compara con consultas directas, en una misma instantánea. */
  async computeReconciliation(c: PoolClient, w: KpiWindow, f: KpiFilters) {
    const defs = await loadDefinitions(c);
    const ops = (await opsAggregates(c, w, f, 'total', defs))[0];
    const ai = (await aiAggregates(c, w, f, 'total'))[0];
    const engine: KpiResult[] = [
      ...buildOpsKpis(ops, defs), ...buildProcessKpis(await backlogSnapshot(c, f), defs), ...buildAiKpis(ai, ops, defs),
    ];
    return compare(engine, await directValues(c, w, f, defs));
  }

  reconcile(user: AuthUser, q: WindowQuery) {
    return this.db.withTenantTx(this.ctx(user, true), async (c) => {
      const w = await this.window(c, q);
      const f = this.filters(q);
      const items = await this.computeReconciliation(c, w, f);
      const discrepancies = items.filter((i) => !i.match).length;
      const id = randomUUID();
      const status = discrepancies === 0 ? 'RECONCILED' : 'DISCREPANCY';
      await c.query(
        `INSERT INTO analytics.kpi_reconciliation_runs (tenant_id, id, window_from, window_to, timezone, filters, engine_version, status,
           checked_count, discrepancy_count, results, executed_by, correlation_id)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11::jsonb, $12, $13)`,
        [user.tenantId, id, w.fromUtc, w.toUtc, w.timezone, JSON.stringify(f), KPI_ENGINE_VERSION, status, items.length, discrepancies,
          JSON.stringify(items), user.userId, user.correlationId ?? null]);
      await this.audit(c, user, 'KPI_RECONCILIATION_RUN', id, { window: { from: w.from, to: w.to, timezone: w.timezone }, filters: f, status, discrepancies });
      return { id, status, window: w, filters: f, checked: items.length, discrepancies, items };
    });
  }

  reconciliations(user: AuthUser) {
    return this.db.withAnalyticsTx(this.ctx(user), async (c) => {
      const r = await c.query(
        `SELECT id, window_from, window_to, timezone, filters, engine_version, status, checked_count, discrepancy_count, executed_at
           FROM analytics.kpi_reconciliation_runs ORDER BY executed_at DESC LIMIT 20`);
      return { items: r.rows };
    });
  }

  // ------------------------------- Exportación ------------------------------

  async export(user: AuthUser, q: z.infer<typeof exportQuery>) {
    const out = await this.db.withAnalyticsTx(this.ctx(user), async (c) => {
      const w = await this.window(c, q);
      const f = this.filters(q);
      const defs = await loadDefinitions(c);
      const rows: Array<{ key: string; kpis: KpiResult[] }> = [];
      if (q.domain === 'operational') {
        for (const r of await opsAggregates(c, w, f, q.dimension, defs)) rows.push({ key: String(r.k), kpis: buildOpsKpis(r, defs, OPS_CODES) });
      } else {
        if (q.dimension === 'queue') throw new BadRequestException('La IA no se desglosa por cola');
        for (const r of await aiAggregates(c, w, f, q.dimension)) {
          rows.push({ key: String(r.k), kpis: buildAiKpis(r, undefined, defs, AI_CODES.filter((x) => x !== 'AI_CONTAINMENT_RATE')) });
        }
      }
      return { w, f, rows };
    });
    const header = ['dimension', 'clave', 'kpi', 'unidad', 'estado', 'motivo', 'numerador', 'denominador', 'valor',
      'definicion_version', 'definicion_estado', 'ventana_desde', 'ventana_hasta', 'zona_horaria', 'motor'];
    const lines = [header.join(',')];
    for (const r of out.rows) {
      for (const k of r.kpis) {
        lines.push([q.dimension, r.key, k.code, k.unit, k.status, k.reason, k.numerator, k.denominator, k.value,
          k.definition?.version ?? null, k.definition?.status ?? null, out.w.from, out.w.to, out.w.timezone, KPI_ENGINE_VERSION].map(csvCell).join(','));
      }
    }
    if (lines.length - 1 > MAX_EXPORT_ROWS) throw new BadRequestException(`La exportación supera ${MAX_EXPORT_ROWS} filas: reduzca la ventana o la dimensión`);
    const body = lines.join('\n') + '\n';
    const sha256 = createHash('sha256').update(body).digest('hex');
    const exportId = randomUUID();
    await this.db.withTenantTx(this.ctx(user), (c) => this.audit(c, user, 'ANALYTICS_EXPORT', exportId, {
      domain: q.domain, dimension: q.dimension, window: { from: out.w.from, to: out.w.to, timezone: out.w.timezone }, filters: out.f,
      rows: lines.length - 1, sha256, content: 'Solo agregados; sin datos de contactos ni de asesores',
    }));
    return { body, sha256, exportId, fileName: `kpi_${q.domain}_${q.dimension}_${out.w.from}_${out.w.to}.csv` };
  }

  // ------------------------- Endpoints heredados ---------------------------

  async overview(user: AuthUser) {
    const d = await this.dashboard(user, { view: 'executive' }) as Record<string, unknown>;
    return { ...d, kpis: d.human };
  }

  private async audit(c: PoolClient, user: AuthUser, action: string, resourceId: string, after: Record<string, unknown>) {
    await c.query(
      `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
       VALUES ($1, 'USER', $2, $3, 'analytics.kpi', $4, $5::jsonb, $6)`,
      [user.tenantId, user.userId, action, resourceId, JSON.stringify(after), user.correlationId]);
  }

  async getWorkforceOverview(user: AuthUser) {
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      const queues = await client.query(
        `SELECT q.id, q.code, q.name, q.channel_types, q.sla_target_sec, q.max_wait_sec,
                (SELECT count(*) FROM conversation.conversations cv
                 WHERE cv.tenant_id = q.tenant_id AND cv.queue_id = q.id
                   AND cv.status NOT IN ('CLOSED','RESOLVED','ABANDONED','FAILED'))::int AS active_conversations,
                (SELECT count(*) FROM workforce.queue_members qm
                 WHERE qm.tenant_id = q.tenant_id AND qm.queue_id = q.id AND qm.is_active = true)::int AS assigned_agents
         FROM workforce.queues q
         WHERE q.is_active = true
         ORDER BY active_conversations DESC, q.name ASC
         LIMIT 30`,
      );
      const agents = await client.query(
        `SELECT DISTINCT ON (s.user_id)
                s.user_id, u.full_name, s.presence_state, s.active_voice_count,
                s.active_chat_count, s.active_email_count, s.used_capacity_score,
                s.max_capacity_score, s.is_routable, s.captured_at
         FROM workforce.agent_capacity_snapshots s
         JOIN iam.users u ON u.id = s.user_id
         ORDER BY s.user_id, s.captured_at DESC
         LIMIT 30`,
      );
      return { queues: queues.rows, agents: agents.rows };
    });
  }
}

@ApiTags('Analytics & BI')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1')
export class AnalyticsController {
  constructor(@Inject(AnalyticsService) private readonly service: AnalyticsService) {}

  @Get('analytics/dashboard')
  @RequirePermissions(PERMISSIONS.METRICS_READ)
  @ApiOperation({ summary: 'Tableros ejecutivo, operativo, por canal, por asesor e IA (motor de KPI, solo lectura)' })
  dashboard(@CurrentUser() user: AuthUser, @Query() query: unknown) {
    const p = dashboardQuery.safeParse(query);
    if (!p.success) throw bad(p.error);
    return this.service.dashboard(user, p.data);
  }

  @Get('analytics/kpi-definitions')
  @RequirePermissions(PERMISSIONS.METRICS_READ)
  @ApiOperation({ summary: 'Diccionario KPI: catálogo del motor y versiones registradas en el tenant' })
  definitions(@CurrentUser() user: AuthUser) {
    return this.service.definitions(user);
  }

  @Post('analytics/kpi-definitions/proposals')
  @RequirePermissions(PERMISSIONS.KPI_GOVERN)
  @ApiOperation({ summary: 'Propone una versión de definición KPI (borrador) con owner y parámetros de negocio' })
  propose(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const p = proposalSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.propose(user, p.data);
  }

  @Post('analytics/kpi-definitions/:id/approve')
  @RequirePermissions(PERMISSIONS.KPI_GOVERN)
  @ApiOperation({ summary: 'Aprueba un borrador (cuatro ojos); reemplaza la versión vigente' })
  approve(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const p = decisionSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.decide(user, id, 'APPROVED', p.data.reason);
  }

  @Post('analytics/kpi-definitions/:id/reject')
  @RequirePermissions(PERMISSIONS.KPI_GOVERN)
  reject(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const p = decisionSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.decide(user, id, 'REJECTED', p.data.reason);
  }

  @Post('analytics/reconciliations')
  @RequirePermissions(PERMISSIONS.KPI_GOVERN)
  @ApiOperation({ summary: 'Concilia cada KPI del motor contra consultas directas de origen y guarda la evidencia' })
  reconcile(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const p = windowQuery.strict().safeParse(body ?? {});
    if (!p.success) throw bad(p.error);
    return this.service.reconcile(user, p.data);
  }

  @Get('analytics/reconciliations')
  @RequirePermissions(PERMISSIONS.METRICS_READ)
  reconciliations(@CurrentUser() user: AuthUser) {
    return this.service.reconciliations(user);
  }

  @Get('analytics/export')
  @RequirePermissions(PERMISSIONS.METRICS_EXPORT)
  @ApiOperation({ summary: 'Exportación CSV de KPI agregados (sin datos personales), auditada' })
  async export(@CurrentUser() user: AuthUser, @Query() query: unknown, @Res({ passthrough: true }) res: Response) {
    const p = exportQuery.safeParse(query);
    if (!p.success) throw bad(p.error);
    const out = await this.service.export(user, p.data);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${out.fileName}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-SHA256', out.sha256);
    res.setHeader('X-Export-Id', out.exportId);
    return out.body;
  }

  // Endpoints heredados: ahora salen del motor de KPI (antes leían vistas que mezclaban la semilla).
  @Get('metrics/overview')
  @RequirePermissions(PERMISSIONS.METRICS_READ)
  overview(@CurrentUser() user: AuthUser) {
    return this.service.overview(user);
  }

  @Get('metrics/ai')
  @RequirePermissions(PERMISSIONS.METRICS_READ)
  async ai(@CurrentUser() user: AuthUser) {
    const d = await this.service.dashboard(user, { view: 'ai' }) as Record<string, unknown>;
    return { ...d, items: d.byAiAgent };
  }

  @Get('metrics/agents')
  @RequirePermissions(PERMISSIONS.METRICS_READ)
  async agents(@CurrentUser() user: AuthUser) {
    const d = await this.service.dashboard(user, { view: 'agent' }) as Record<string, unknown>;
    return { ...d, items: d.strata };
  }

  @Get('metrics/channels')
  @RequirePermissions(PERMISSIONS.METRICS_READ)
  async channels(@CurrentUser() user: AuthUser) {
    const d = await this.service.dashboard(user, { view: 'channel' }) as Record<string, unknown>;
    return { ...d, items: d.byChannel };
  }

  @Get('workforce/overview')
  @RequirePermissions(PERMISSIONS.CONVERSATION_MONITOR, PERMISSIONS.WFM_MANAGE)
  @ApiOperation({ summary: 'Colas activas y capacidad de agentes para Supervisor Console' })
  workforce(@CurrentUser() user: AuthUser) {
    return this.service.getWorkforceOverview(user);
  }
}

@Module({
  controllers: [AnalyticsController],
  providers: [AnalyticsService],
  exports: [AnalyticsService],
})
export class AnalyticsModule {}
