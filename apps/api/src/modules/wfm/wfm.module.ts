import {
  BadRequestException, Body, Controller, Get, Inject, Injectable, Module, NotFoundException, Param, ParseUUIDPipe, Post, Query, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { AuthUser, CurrentUser } from '../../auth/auth.types';
import { PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { DatabaseService } from '../../database/database.service';
import {
  addDays, backtest, buildSeries, checkThresholds, DEFAULT_BACKTEST, ENGINE_VERSION, forecast, key, MODEL_FAMILY, ModelCode,
  MODELS, REFERENCE_MODEL, Series, volumeDrift, workTypeOf,
} from '../../wfm/forecast';
import {
  CAPACITY_ENGINE_VERSION, measureConcurrency, measureHandleTime, measureShrinkage, requiredAgents,
} from '../../wfm/capacity';
import { isOperationalConversation } from '../../common/data-origin';

/**
 * Fase 10 — Forecasting y WFM sobre históricos reales (M20/P10; Blueprint §11).
 *
 *  1. Dataset: agrega conversaciones reales por intervalo local (zona horaria del tenant), tipo de
 *     trabajo, canal y cola → wfm.forecast_actuals (OPERATIONAL, derivado y regenerable).
 *  2. Backtesting fuera de muestra de los baselines, con puntos registrados (real, predicho, P10–P90).
 *  3. Pronóstico con el mejor baseline validado, intervalos y versión del modelo; si no hay historia
 *     suficiente queda INSUFFICIENT_HISTORY (no se inventa una cifra).
 *  4. Capacidad (ampliación): tiempo de atención, concurrencia y shrinkage MEDIDOS (asignaciones con ciclo de
 *     vida e intervalos de presencia), cada uno con muestra mínima; Erlang C solo con objetivo de nivel de
 *     servicio declarado. Sin datos suficientes: NO_DISPONIBLE (el shrinkage declarado sigue siendo opción).
 *  5. Umbrales de aceptación: los declara WFM/Operaciones; sin ellos el estado es SIN_UMBRAL_APROBADO.
 * Los datos SEED_DEMO del seed se muestran aparte como demostración.
 */
const interval = z.coerce.number().int().refine((x) => [15, 30, 60].includes(x), 'Intervalo 15, 30 o 60').default(30);
const channel = z.enum(['WHATSAPP', 'TELEPHONY', 'EMAIL', 'VOICEBOT', 'WEB_CHAT', 'SOCIAL_FACEBOOK', 'SOCIAL_INSTAGRAM', 'SOCIAL_X', 'OTHER']);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const rebuildSchema = z.object({ intervalMinutes: interval, fromDate: isoDate.optional(), toDate: isoDate.optional(), queueId: z.string().uuid().optional() }).strict();
const segmentSchema = z.object({
  channelType: channel,
  queueId: z.string().uuid().nullable().default(null),
  intervalMinutes: interval,
  folds: z.number().int().min(2).max(12).default(DEFAULT_BACKTEST.folds),
  horizonDays: z.number().int().min(1).max(7).default(DEFAULT_BACKTEST.horizonDays),
  minTrainingDays: z.number().int().min(7).max(90).default(DEFAULT_BACKTEST.minTrainingDays),
}).strict();
const forecastSchema = z.object({
  channelType: channel,
  queueId: z.string().uuid().nullable().default(null),
  intervalMinutes: interval,
  horizonDays: z.number().int().min(1).max(14).default(7),
  shrinkagePct: z.number().min(0).max(95).optional(),
  shrinkageSource: z.string().trim().min(5).max(300).optional(),
}).strict().refine((b) => (b.shrinkagePct === undefined) === (b.shrinkageSource === undefined), 'El shrinkage declarado exige su fuente');
const thresholdSchema = z.object({
  metric: z.enum(['WAPE_MAX', 'MASE_MAX', 'ABS_BIAS_MAX', 'INTERVAL_COVERAGE_MIN']),
  value: z.number().min(0).max(10),
  workType: z.enum(['VOICE_INBOUND', 'CHAT_CONCURRENT', 'EMAIL_BACKLOG', 'ASYNC_MESSAGING']).optional(),
  rationale: z.string().trim().min(10).max(1000),
  approvedRole: z.enum(['WFM', 'OPERATIONS']),
}).strict();
const serviceLevelSchema = z.object({
  channelType: channel,
  queueId: z.string().uuid().nullable().default(null),
  targetPct: z.number().gt(0).lt(1),
  thresholdSec: z.number().int().min(1).max(86_400),
  rationale: z.string().trim().min(10).max(1000),
  approvedRole: z.enum(['WFM', 'OPERATIONS']),
}).strict();
const capacityQuery = z.object({
  channelType: channel,
  queueId: z.string().uuid().optional(),
  days: z.coerce.number().int().min(7).max(90).default(28),
});
/** Ventana de medición de capacidad usada por el pronóstico. */
const CAPACITY_WINDOW_DAYS = 28;

const bad = (e: z.ZodError) => new BadRequestException(e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', '));
const ZERO = '00000000-0000-0000-0000-000000000000';

@Injectable()
export class WfmService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  private ctx(user: AuthUser) {
    return { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId };
  }

  private async tz(c: PoolClient): Promise<string> {
    return (await c.query<{ tz: string }>(`SELECT default_timezone AS tz FROM platform.tenants WHERE id = platform.current_tenant_id()`)).rows[0]?.tz ?? 'UTC';
  }

  /** Último día local completo (ayer en la zona del tenant). */
  private async lastCompleteDate(c: PoolClient, tz: string): Promise<string> {
    return (await c.query<{ d: string }>(`SELECT ((now() AT TIME ZONE $1)::date - 1)::text AS d`, [tz])).rows[0].d;
  }

  /** Festivos de calendarios APROBADOS (no sintéticos) del tenant: días completos. */
  private async holidays(c: PoolClient): Promise<Set<string>> {
    const r = await c.query<{ d: string }>(
      `SELECT DISTINCT e.exception_date::text AS d FROM cases.business_calendar_exceptions e
         JOIN cases.business_calendars bc ON bc.tenant_id = e.tenant_id AND bc.id = e.calendar_id
        WHERE bc.status = 'APPROVED' AND (e.kind = 'HOLIDAY' OR (e.kind = 'CLOSURE' AND e.start_time IS NULL))`);
    return new Set(r.rows.map((x) => x.d));
  }

  rebuild(user: AuthUser, b: z.infer<typeof rebuildSchema>) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const tz = await this.tz(c);
      const last = await this.lastCompleteDate(c, tz);
      const toDate = b.toDate && b.toDate < last ? b.toDate : last;
      const first = b.fromDate ?? (await c.query<{ d: string | null }>(
        `SELECT min((started_at AT TIME ZONE $1)::date)::text AS d FROM conversation.conversations`, [tz])).rows[0].d;
      if (!first || first > toDate) {
        return { timezone: tz, intervalMinutes: b.intervalMinutes, fromDate: first, toDate, rows: 0, note: 'Sin días locales completos con conversaciones' };
      }
      const rebuildId = randomUUID();
      // Derivado regenerable: se reemplaza el rango (no son datos de origen)
      const del = await c.query(
        `DELETE FROM wfm.forecast_actuals WHERE data_origin = 'OPERATIONAL' AND source = 'CONVERSATIONS_AGG' AND interval_minutes = $1
            AND local_start >= $2::date AND local_start < ($3::date + 1) AND ($4::uuid IS NULL OR queue_id = $4)`,
        [b.intervalMinutes, first, toDate, b.queueId ?? null]);
      const ins = await c.query(
        `WITH base AS (
           SELECT cv.channel_type, cv.queue_id, cv.status, cv.talk_duration_sec, cv.hold_duration_sec,
                  date_bin(make_interval(mins => $1), cv.started_at AT TIME ZONE $2, TIMESTAMP '2000-01-01') AS local_start
             FROM conversation.conversations cv
            WHERE (cv.started_at AT TIME ZONE $2)::date BETWEEN $3::date AND $4::date
              AND ${isOperationalConversation('cv')}
              AND ($5::uuid IS NULL OR cv.queue_id = $5)),
         -- Por cola (solo conversaciones con cola) y, en la reconstrucción completa, el total del canal (queue_id NULL,
         -- incluye las conversaciones sin cola). Así un pronóstico sin cola tiene su propio segmento.
         seg AS (
           SELECT channel_type, queue_id, local_start, status, talk_duration_sec, hold_duration_sec FROM base WHERE queue_id IS NOT NULL
           UNION ALL
           SELECT channel_type, NULL::uuid, local_start, status, talk_duration_sec, hold_duration_sec FROM base WHERE $5::uuid IS NULL),
         agg AS (
           SELECT channel_type, queue_id, local_start,
                  count(*) AS volume,
                  count(*) FILTER (WHERE status IN ('RESOLVED', 'CLOSED')) AS handled,
                  count(*) FILTER (WHERE status = 'ABANDONED') AS abandoned,
                  avg(talk_duration_sec + COALESCE(hold_duration_sec, 0)) FILTER (WHERE talk_duration_sec > 0) AS aht,
                  count(*) FILTER (WHERE talk_duration_sec > 0) AS aht_n
             FROM seg
            GROUP BY 1, 2, 3)
         INSERT INTO wfm.forecast_actuals (tenant_id, channel_type, queue_id, language, interval_start, interval_end, actual_volume,
           actual_handled, actual_abandoned, actual_aht_sec, work_type, interval_minutes, timezone, local_start, is_holiday,
           aht_sample_size, source, aggregated_at, data_origin)
         SELECT platform.current_tenant_id(), a.channel_type, a.queue_id, 'ALL', a.local_start AT TIME ZONE $2,
                (a.local_start + make_interval(mins => $1)) AT TIME ZONE $2, a.volume, a.handled, a.abandoned, round(a.aht, 2),
                CASE WHEN a.channel_type IN ('TELEPHONY', 'VOICEBOT') THEN 'VOICE_INBOUND' WHEN a.channel_type = 'WEB_CHAT' THEN 'CHAT_CONCURRENT'
                     WHEN a.channel_type = 'EMAIL' THEN 'EMAIL_BACKLOG' ELSE 'ASYNC_MESSAGING' END,
                $1, $2, a.local_start, a.local_start::date = ANY ($6::date[]), a.aht_n, 'CONVERSATIONS_AGG', now(), 'OPERATIONAL'
           FROM agg a`,
        [b.intervalMinutes, tz, first, toDate, b.queueId ?? null, [...(await this.holidays(c))]]);
      await c.query(
        `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
         VALUES ($1, 'USER', $2, 'WFM_DATASET_REBUILT', 'wfm.dataset_rebuild', $3, $4::jsonb, $5)`,
        [user.tenantId, user.userId, rebuildId, JSON.stringify({ intervalMinutes: b.intervalMinutes, fromDate: first, toDate, queueId: b.queueId ?? null,
          replaced: del.rowCount, rows: ins.rowCount }), user.correlationId]);
      return { rebuildId, timezone: tz, intervalMinutes: b.intervalMinutes, fromDate: first, toDate, replacedRows: del.rowCount, rows: ins.rowCount,
        channelTotals: !b.queueId,
        note: b.queueId ? 'Reconstrucción de una cola: el total por canal (sin cola) se recalcula solo en la reconstrucción completa.' : undefined };
    });
  }

  /** Serie del segmento desde el dataset (grilla completa en hora local, ceros donde no hubo llegadas). */
  private async loadSeries(c: PoolClient, seg: { channelType: string; queueId: string | null; intervalMinutes: number }, tz: string) {
    const rows = await c.query<{ local_start: string; v: number; aht: string | null; aht_n: number | null; abandoned: number }>(
      `SELECT to_char(local_start, 'YYYY-MM-DD HH24:MI') AS local_start, actual_volume AS v, actual_aht_sec AS aht, aht_sample_size AS aht_n,
              actual_abandoned AS abandoned
         FROM wfm.forecast_actuals
        WHERE data_origin = 'OPERATIONAL' AND channel_type = $1 AND COALESCE(queue_id, $2::uuid) = COALESCE($3::uuid, $2::uuid)
          AND interval_minutes = $4 ORDER BY local_start`,
      [seg.channelType, ZERO, seg.queueId, seg.intervalMinutes]);
    const last = await this.lastCompleteDate(c, tz);
    const holidays = await this.holidays(c);
    if (!rows.rows.length) return { series: null as Series | null, holidays, rows: rows.rows, last };
    const volumes = new Map<string, number>(rows.rows.map((r) => [r.local_start, Number(r.v)]));
    const firstDate = rows.rows[0].local_start.slice(0, 10);
    const series = buildSeries({ intervalMinutes: seg.intervalMinutes, firstDate, lastDate: last, volumes, holidays });
    return { series, holidays, rows: rows.rows, last };
  }

  private async ensureModelVersion(c: PoolClient, model: ModelCode, intervalMinutes: number, userId: string): Promise<string> {
    const code = `${model}_${intervalMinutes}M`;
    const m = await c.query<{ id: string }>(
      `INSERT INTO wfm.forecast_models (tenant_id, code, name, algorithm_family, target_metric, interval_minutes, is_baseline, is_active, created_by, data_origin)
       VALUES (platform.current_tenant_id(), $1, $2, $3, 'VOLUME', $4, true, true, $5, 'OPERATIONAL')
       ON CONFLICT (tenant_id, code) DO UPDATE SET updated_at = now() RETURNING id`,
      [code, `Baseline ${model} (${intervalMinutes} min)`, MODEL_FAMILY[model], intervalMinutes, userId]);
    const v = await c.query<{ id: string }>(
      `INSERT INTO wfm.forecast_model_versions (tenant_id, forecast_model_id, version_number, hyperparameters, feature_set, status, data_origin)
       VALUES (platform.current_tenant_id(), $1, 1, $2::jsonb, '{}', 'VALIDATED', 'OPERATIONAL')
       ON CONFLICT (tenant_id, forecast_model_id, version_number) DO UPDATE SET hyperparameters = wfm.forecast_model_versions.hyperparameters
       RETURNING id`,
      [m.rows[0].id, JSON.stringify({ engine: ENGINE_VERSION, model })]);
    return v.rows[0].id;
  }

  private async thresholdsFor(c: PoolClient, workType: string) {
    // El último declarado por métrica; uno específico del tipo de trabajo prevalece sobre el general
    const r = await c.query<{ metric: string; value: string; work_type: string | null; id: string; created_at: string }>(
      `SELECT DISTINCT ON (metric) id, metric, value, work_type, created_at FROM wfm.forecast_acceptance_thresholds
        WHERE work_type IS NULL OR work_type = $1
        ORDER BY metric, (work_type IS NOT NULL) DESC, created_at DESC`, [workType]);
    return r.rows.map((x) => ({ id: x.id, metric: x.metric, value: Number(x.value), workType: x.work_type }));
  }

  runBacktest(user: AuthUser, b: z.infer<typeof segmentSchema>) {
    return this.db.withTenantTx(this.ctx(user), (c) => this.backtestTx(c, user, b));
  }

  private async backtestTx(c: PoolClient, user: AuthUser, b: z.infer<typeof segmentSchema>) {
    const tz = await this.tz(c);
    const workType = workTypeOf(b.channelType);
    const { series } = await this.loadSeries(c, b, tz);
    const opts = { folds: b.folds, horizonDays: b.horizonDays, minTrainingDays: b.minTrainingDays };
    const result = series ? backtest(series, opts)
      : { status: 'INSUFFICIENT_HISTORY' as const, insufficiency: { availableDays: 0, requiredDays: opts.minTrainingDays + opts.folds * opts.horizonDays, usableDays: 0 },
          results: [], points: [], reference: REFERENCE_MODEL, best: null, bestBeatsReference: null, excluded: { holidayDays: [], suspectedGapDays: [] }, maseBasis: REFERENCE_MODEL };
    const thresholds = await this.thresholdsFor(c, workType);
    const bestMetrics = result.results.find((x) => x.model === result.best)?.metrics ?? null;
    const thresholdCheck = result.status === 'COMPLETED' ? { ...checkThresholds(bestMetrics, thresholds), thresholdIds: thresholds.map((t) => t.id) } : null;
    const drift = series ? volumeDrift(series) : null;
    const quality = {
      historyDays: series?.dates.length ?? 0, holidayDays: result.excluded.holidayDays, suspectedGapDays: result.excluded.suspectedGapDays,
      maseBasis: result.maseBasis, drift, timezone: tz,
    };
    const ins = await c.query<{ id: string; created_at: string }>(
      `INSERT INTO wfm.backtest_runs (tenant_id, work_type, channel_type, queue_id, interval_minutes, timezone, history_from, history_to, folds,
         horizon_intervals, engine_version, status, insufficiency, results, reference_model, best_model, best_beats_reference, data_quality,
         threshold_check, created_by)
       VALUES (platform.current_tenant_id(), $1, $2::channel.channel_type, $3, $4, $5,
               ($6::date)::timestamp AT TIME ZONE $5, ($7::date + 1)::timestamp AT TIME ZONE $5, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14, $15, $16,
               $17::jsonb, $18::jsonb, $19)
       RETURNING id, created_at`,
      [workType, b.channelType, b.queueId, b.intervalMinutes, tz, series?.dates[0] ?? null, series?.dates[series.dates.length - 1] ?? null,
        b.folds, b.horizonDays * (1440 / b.intervalMinutes), ENGINE_VERSION, result.status, JSON.stringify(result.insufficiency),
        JSON.stringify(result.results), result.reference, result.best, result.bestBeatsReference, JSON.stringify(quality),
        JSON.stringify(thresholdCheck), user.userId]);
    const id = ins.rows[0].id;
    // Puntos del backtest (real, predicho, intervalo) por modelo e intervalo
    const pts = result.points;
    for (let i = 0; i < pts.length; i += 500) {
      const chunk = pts.slice(i, i + 500);
      await c.query(
        `INSERT INTO wfm.backtest_points (tenant_id, backtest_run_id, model_code, fold, interval_start, actual, predicted, lower_p10, upper_p90, excluded_reason)
         SELECT platform.current_tenant_id(), $1, x.model, x.fold, (x.local::timestamp AT TIME ZONE $2), x.actual, x.predicted, x.lower, x.upper, x.excluded
           FROM jsonb_to_recordset($3::jsonb) AS x(model text, fold smallint, local text, actual numeric, predicted numeric, lower numeric, upper numeric, excluded text)`,
        [id, tz, JSON.stringify(chunk.map((p) => ({ model: p.model, fold: p.fold, local: key(p.date, p.slot), actual: p.actual,
          predicted: p.predicted === null ? null : Math.round(p.predicted * 100) / 100,
          lower: p.lower === null ? null : Math.round(p.lower * 100) / 100, upper: p.upper === null ? null : Math.round(p.upper * 100) / 100,
          excluded: p.excluded })))]);
    }
    if (result.status === 'COMPLETED') for (const m of MODELS) await this.ensureModelVersion(c, m, b.intervalMinutes, user.userId);
    return {
      id, createdAt: ins.rows[0].created_at, status: result.status, insufficiency: result.insufficiency, engineVersion: ENGINE_VERSION,
      segment: { workType, channelType: b.channelType, queueId: b.queueId, intervalMinutes: b.intervalMinutes, timezone: tz },
      reference: result.reference, best: result.best, bestBeatsReference: result.bestBeatsReference,
      results: result.results, dataQuality: quality, thresholdCheck, points: pts.length,
    };
  }

  createForecast(user: AuthUser, b: z.infer<typeof forecastSchema>) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const tz = await this.tz(c);
      const workType = workTypeOf(b.channelType);
      const bt = await this.backtestTx(c, user, { ...b, folds: DEFAULT_BACKTEST.folds, horizonDays: DEFAULT_BACKTEST.horizonDays, minTrainingDays: DEFAULT_BACKTEST.minTrainingDays });
      const { series, rows, holidays, last } = await this.loadSeries(c, b, tz);
      const horizonStart = `${addDays(last, 1)} 00:00`;
      const horizonEnd = `${addDays(last, 1 + b.horizonDays)} 00:00`;
      const baseInsert = async (status: string, modelVersionId: string | null, extra: Record<string, unknown>) => (await c.query<{ id: string }>(
        `INSERT INTO wfm.forecast_runs (tenant_id, model_version_id, channel_type, queue_id, language, horizon_start, horizon_end, status,
           shrinkage_assumption_pct, triggered_by_user_id, completed_at, work_type, interval_minutes, timezone, history_from, history_to,
           backtest_run_id, selection, insufficiency, capacity, data_origin)
         VALUES (platform.current_tenant_id(), $1, $2::channel.channel_type, $3, 'ALL', $4::timestamp AT TIME ZONE $11, $5::timestamp AT TIME ZONE $11, $6, $7, $8, now(),
                 $9, $10, $11, ($12::date)::timestamp AT TIME ZONE $11, ($13::date)::timestamp AT TIME ZONE $11, $14, $15::jsonb, $16::jsonb,
                 $17::jsonb, 'OPERATIONAL') RETURNING id`,
        [modelVersionId, b.channelType, b.queueId, horizonStart, horizonEnd, status, b.shrinkagePct ?? null, user.userId, workType,
          b.intervalMinutes, tz, series?.dates[0] ?? null,
          series && series.dates.length ? addDays(series.dates[series.dates.length - 1], 1) : null, bt.id,
          JSON.stringify(extra.selection ?? null), JSON.stringify(extra.insufficiency ?? null), JSON.stringify(extra.capacity ?? null)])).rows[0].id;

      if (bt.status !== 'COMPLETED' || !series || !bt.best) {
        const id = await baseInsert('INSUFFICIENT_HISTORY', null, { insufficiency: bt.insufficiency ?? { reason: 'NO_VALID_MODEL' } });
        return { id, status: 'INSUFFICIENT_HISTORY', backtestRunId: bt.id, insufficiency: bt.insufficiency ?? { reason: 'NO_VALID_MODEL' }, points: [] };
      }
      const model = bt.best as ModelCode;
      const points = forecast(series, model, b.horizonDays, holidays);
      if (!points) {
        const id = await baseInsert('INSUFFICIENT_HISTORY', null, { insufficiency: { reason: 'MODEL_CANNOT_PREDICT_HORIZON', model } });
        return { id, status: 'INSUFFICIENT_HISTORY', backtestRunId: bt.id, insufficiency: { reason: 'MODEL_CANNOT_PREDICT_HORIZON', model }, points: [] };
      }
      // Capacidad: solo con mediciones suficientes (o shrinkage declarado con su fuente); Erlang solo con objetivo declarado
      const totalV = rows.reduce((a, r) => a + Number(r.v), 0);
      const abandoned = rows.reduce((a, r) => a + Number(r.abandoned), 0);
      const to = new Date();
      const meas = await this.measureCapacity(c, b.channelType, b.queueId, new Date(to.getTime() - CAPACITY_WINDOW_DAYS * 86_400_000), to);
      const target = await this.serviceLevelTarget(c, b.channelType, b.queueId);
      const ht = meas.handleTime;
      const conc = meas.concurrency;
      const shrinkage = meas.shrinkage.reliable
        ? { status: 'MEDIDO', pct: meas.shrinkage.pct, measured: meas.shrinkage }
        : b.shrinkagePct !== undefined
          ? { status: 'DECLARADO', pct: b.shrinkagePct, source: b.shrinkageSource, measured: meas.shrinkage }
          : { status: 'NO_DECLARADO', measured: meas.shrinkage };
      const shrinkPct = shrinkage.status === 'NO_DECLARADO' ? null : Number(shrinkage.pct);
      let staffing: { status: string; method: string | null; reason?: string; ahtEffectiveSec?: number };
      if (!ht.reliable) staffing = { status: 'NO_DISPONIBLE', method: null, reason: `Tiempo de atención medido con ${ht.sample} de ${ht.minSample} atenciones mínimas` };
      else if (workType === 'EMAIL_BACKLOG') staffing = { status: 'NO_DISPONIBLE', method: null, reason: 'Correo: se gestiona como backlog; no se dimensiona por intervalo' };
      else if ((workType === 'CHAT_CONCURRENT' || workType === 'ASYNC_MESSAGING') && !conc.reliable) {
        staffing = { status: 'NO_DISPONIBLE', method: null, reason: `Concurrencia medida en ${conc.busyHours} h de ${conc.minBusyHours} h mínimas` };
      } else if ((workType === 'VOICE_INBOUND' || workType === 'CHAT_CONCURRENT') && !target) {
        staffing = { status: 'SIN_OBJETIVO_DECLARADO', method: null, reason: 'Erlang C requiere un objetivo de nivel de servicio declarado por WFM/Operaciones' };
      } else if (workType === 'VOICE_INBOUND') staffing = { status: 'CALCULADO', method: 'ERLANG_C', ahtEffectiveSec: ht.valueSec! };
      else if (workType === 'CHAT_CONCURRENT') staffing = { status: 'CALCULADO', method: 'ERLANG_C_CONCURRENCY_ADJUSTED', ahtEffectiveSec: Math.round((ht.valueSec! / conc.value!) * 100) / 100 };
      else staffing = { status: 'CALCULADO', method: 'WORKLOAD', ahtEffectiveSec: Math.round((ht.valueSec! / conc.value!) * 100) / 100 };
      const capacity = {
        engine: CAPACITY_ENGINE_VERSION,
        window: meas.window,
        aht: ht,
        concurrency: conc,
        shrinkage,
        serviceLevelTarget: target,
        abandonRate: totalV ? Math.round((abandoned / totalV) * 10_000) / 10_000 : null,
        staffing,
        method: 'Voz: Erlang C con el tiempo de atención medido. Chat: Erlang C con tiempo efectivo = atención / concurrencia medida (aproximación). '
          + 'Mensajería asíncrona: carga de trabajo = volumen × tiempo efectivo / intervalo. Correo: no se dimensiona por intervalo. '
          + 'Bruto = neto / (1 − shrinkage). Sin datos o sin objetivo: no se calcula.',
      };
      const modelVersionId = await this.ensureModelVersion(c, model, b.intervalMinutes, user.userId);
      const selection = { model, reason: 'Menor WAPE en backtesting fuera de muestra', reference: bt.reference, bestBeatsReference: bt.bestBeatsReference,
        metrics: bt.results.find((x) => x.model === model)?.metrics, thresholdCheck: bt.thresholdCheck };
      const id = await baseInsert('COMPLETED', modelVersionId, { selection, capacity });
      const secs = b.intervalMinutes * 60;
      const out = points.map((p) => {
        let net: number | null = null;
        let erlang: { serviceLevel: number; occupancy: number | null; asaSec: number | null; trafficErlangs: number } | null = null;
        if (staffing.status === 'CALCULADO' && staffing.ahtEffectiveSec) {
          if (staffing.method === 'WORKLOAD') net = Math.round(((p.predicted * staffing.ahtEffectiveSec) / secs) * 100) / 100;
          else {
            const r = requiredAgents({ volume: p.predicted, intervalSec: secs, ahtSec: staffing.ahtEffectiveSec, targetPct: Number(target!.target_pct),
              thresholdSec: Number(target!.threshold_sec) });
            net = r.agents;
            erlang = { serviceLevel: r.serviceLevel, occupancy: r.occupancy, asaSec: r.asaSec, trafficErlangs: r.trafficErlangs };
          }
        }
        const gross = net !== null && shrinkPct !== null && shrinkPct < 95 ? Math.round((net / (1 - shrinkPct / 100)) * 100) / 100 : null;
        return { ...p, local: key(p.date, p.slot), net, gross, erlang };
      });
      await c.query(
        `INSERT INTO wfm.forecast_points (tenant_id, forecast_run_id, interval_start, interval_end, predicted_volume, lower_bound_p10, upper_bound_p90,
           predicted_aht_sec, required_agents_net, required_agents_gross, confidence_level_pct, data_origin)
         SELECT platform.current_tenant_id(), $1, x.local::timestamp AT TIME ZONE $2, (x.local::timestamp + make_interval(mins => $3)) AT TIME ZONE $2,
                x.predicted, x.lower, x.upper, $4, x.net, x.gross, 80, 'OPERATIONAL'
           FROM jsonb_to_recordset($5::jsonb) AS x(local text, predicted numeric, lower numeric, upper numeric, net numeric, gross numeric)`,
        [id, tz, b.intervalMinutes, ht.reliable ? ht.valueSec : null, JSON.stringify(out)]);
      await c.query(
        `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
         VALUES ($1, 'USER', $2, 'WFM_FORECAST_CREATED', 'wfm.forecast_runs', $3, $4::jsonb, $5)`,
        [user.tenantId, user.userId, id, JSON.stringify({ model, channelType: b.channelType, queueId: b.queueId, horizonDays: b.horizonDays, backtestRunId: bt.id }), user.correlationId]);
      return { id, status: 'COMPLETED', backtestRunId: bt.id, model, selection, capacity, points: out };
    });
  }

  overview(user: AuthUser) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const tz = await this.tz(c);
      const dataset = await c.query(
        `SELECT work_type, channel_type::text AS channel_type, queue_id, q.name AS queue_name, interval_minutes,
                min(local_start)::date::text AS first_date, max(local_start)::date::text AS last_date,
                count(DISTINCT local_start::date)::int AS days_with_volume, sum(actual_volume)::int AS total_volume,
                max(aggregated_at) AS aggregated_at
           FROM wfm.forecast_actuals fa LEFT JOIN workforce.queues q ON q.tenant_id = fa.tenant_id AND q.id = fa.queue_id
          WHERE fa.data_origin = 'OPERATIONAL'
          GROUP BY 1, 2, 3, 4, 5 ORDER BY 1, 2, 4`);
      const backtests = await c.query(
        `SELECT DISTINCT ON (work_type, channel_type, queue_id, interval_minutes)
                id, work_type, channel_type::text AS channel_type, queue_id, interval_minutes, status, insufficiency, results, reference_model,
                best_model, best_beats_reference, data_quality, threshold_check, engine_version, created_at
           FROM wfm.backtest_runs WHERE data_origin = 'OPERATIONAL'
          ORDER BY work_type, channel_type, queue_id, interval_minutes, created_at DESC`);
      const forecasts = await c.query(
        `SELECT DISTINCT ON (fr.work_type, fr.channel_type, fr.queue_id, fr.interval_minutes)
                fr.id, fr.work_type, fr.channel_type::text AS channel_type, fr.queue_id, fr.interval_minutes, fr.status, fr.horizon_start,
                fr.horizon_end, fr.selection, fr.insufficiency, fr.capacity, fr.shrinkage_assumption_pct, fr.backtest_run_id, fr.started_at
           FROM wfm.forecast_runs fr WHERE fr.data_origin = 'OPERATIONAL'
          ORDER BY fr.work_type, fr.channel_type, fr.queue_id, fr.interval_minutes, fr.started_at DESC`);
      const exPost = await c.query(`SELECT * FROM analytics.v_wfm_forecast_accuracy WHERE data_origin = 'OPERATIONAL' ORDER BY forecast_run_id`);
      const thresholds = await c.query(
        `SELECT t.id, t.metric, t.value, t.work_type, t.rationale, t.approved_role, t.declared_by, u.full_name AS declared_by_name, t.created_at
           FROM wfm.forecast_acceptance_thresholds t LEFT JOIN iam.users u ON u.id = t.declared_by ORDER BY t.created_at DESC LIMIT 50`);
      const serviceLevels = await c.query(
        `SELECT t.id, t.channel_type::text AS channel_type, t.queue_id, q.name AS queue_name, t.target_pct, t.threshold_sec, t.rationale, t.approved_role,
                u.full_name AS declared_by_name, t.created_at
           FROM wfm.service_level_targets t LEFT JOIN workforce.queues q ON q.tenant_id = t.tenant_id AND q.id = t.queue_id
           LEFT JOIN iam.users u ON u.id = t.declared_by ORDER BY t.created_at DESC LIMIT 50`);
      const demoAccuracy = await c.query(`SELECT * FROM analytics.v_wfm_forecast_accuracy WHERE data_origin = 'SEED_DEMO' ORDER BY wape ASC NULLS LAST LIMIT 20`);
      const demoScenarios = await c.query(
        `SELECT id, scenario_name, target_sla_pct, shrinkage_pct, simulated_headcount, simulated_cost_usd
           FROM wfm.staffing_scenarios WHERE data_origin = 'SEED_DEMO' ORDER BY created_at DESC LIMIT 10`);
      return {
        timezone: tz, engineVersion: ENGINE_VERSION, dataset: dataset.rows, backtests: backtests.rows, forecasts: forecasts.rows,
        exPostAccuracy: exPost.rows, thresholds: thresholds.rows, serviceLevelTargets: serviceLevels.rows,
        demo: { notice: 'Datos de demostración del seed: no provienen de históricos ni de un modelo ejecutado.', accuracy: demoAccuracy.rows, scenarios: demoScenarios.rows },
      };
    });
  }

  getBacktest(user: AuthUser, id: string, model?: string) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const run = (await c.query(`SELECT * FROM wfm.backtest_runs WHERE id = $1`, [id])).rows[0];
      if (!run) throw new NotFoundException('Backtest no encontrado');
      const points = await c.query(
        `SELECT model_code, fold, interval_start, actual, predicted, lower_p10, upper_p90, excluded_reason
           FROM wfm.backtest_points WHERE backtest_run_id = $1 AND ($2::text IS NULL OR model_code = $2)
          ORDER BY model_code, interval_start`, [id, model ?? run.best_model ?? null]);
      return { run, points: points.rows };
    });
  }

  getForecast(user: AuthUser, id: string) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const run = (await c.query(`SELECT * FROM wfm.forecast_runs WHERE id = $1 AND data_origin = 'OPERATIONAL'`, [id])).rows[0];
      if (!run) throw new NotFoundException('Pronóstico no encontrado');
      const points = await c.query(
        `SELECT interval_start, interval_end, predicted_volume, lower_bound_p10, upper_bound_p90, predicted_aht_sec, required_agents_net,
                required_agents_gross, confidence_level_pct
           FROM wfm.forecast_points WHERE forecast_run_id = $1 ORDER BY interval_start`, [id]);
      return { run, points: points.rows };
    });
  }

  /** Objetivo vigente: el de la cola si existe; si no, el del canal (sin cola). */
  private async serviceLevelTarget(c: PoolClient, channelType: string, queueId: string | null) {
    return (await c.query<{ id: string; target_pct: string; threshold_sec: number; queue_id: string | null; created_at: string }>(
      `SELECT id, target_pct, threshold_sec, queue_id, created_at FROM wfm.service_level_targets
        WHERE channel_type = $1::channel.channel_type AND (queue_id IS NULL OR queue_id = $2::uuid)
        ORDER BY (queue_id IS NOT NULL) DESC, created_at DESC LIMIT 1`, [channelType, queueId])).rows[0] ?? null;
  }

  /** Mediciones del segmento en la ventana: atención y concurrencia (asignaciones), shrinkage (presencia). */
  private async measureCapacity(c: PoolClient, channelType: string, queueId: string | null, from: Date, to: Date) {
    const asg = await c.query<{ user_id: string; s: string; e: string }>(
      `SELECT a.assigned_user_id AS user_id, (extract(epoch FROM a.assigned_at) * 1000)::bigint AS s, (extract(epoch FROM a.released_at) * 1000)::bigint AS e
         FROM conversation.conversation_assignments a
         JOIN conversation.conversations cv ON cv.tenant_id = a.tenant_id AND cv.id = a.conversation_id
        WHERE a.lifecycle_tracked AND a.released_at IS NOT NULL AND a.assigned_user_id IS NOT NULL
          AND cv.channel_type = $1::channel.channel_type AND ($2::uuid IS NULL OR a.queue_id = $2::uuid)
          AND a.assigned_at >= $3 AND a.released_at <= $4`, [channelType, queueId, from, to]);
    const assignments = asg.rows.map((r) => ({ userId: r.user_id, start: Number(r.s), end: Number(r.e) }));
    // Población del shrinkage: miembros de la cola; sin cola, quienes atendieron el canal en la ventana
    const users = queueId
      ? (await c.query<{ user_id: string }>(`SELECT user_id FROM workforce.queue_members WHERE queue_id = $1`, [queueId])).rows.map((r) => r.user_id)
      : [...new Set(assignments.map((a) => a.userId))];
    const pres = users.length ? await c.query<{ user_id: string; presence_state: string; s: string; e: string }>(
      `SELECT user_id, presence_state, (extract(epoch FROM greatest(started_at, $2)) * 1000)::bigint AS s,
              (extract(epoch FROM least(ended_at, $3)) * 1000)::bigint AS e
         FROM workforce.agent_presence_events
        WHERE data_origin = 'OPERATIONAL' AND user_id = ANY ($1::uuid[]) AND ended_at > $2 AND started_at < $3`, [users, from, to]) : { rows: [] };
    return {
      window: { from: from.toISOString(), to: to.toISOString() },
      handleTime: measureHandleTime(assignments),
      concurrency: measureConcurrency(assignments),
      shrinkage: measureShrinkage(pres.rows.map((r) => ({ userId: r.user_id, state: r.presence_state, start: Number(r.s), end: Number(r.e) }))),
    };
  }

  capacity(user: AuthUser, q: z.infer<typeof capacityQuery>) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const to = new Date();
      const m = await this.measureCapacity(c, q.channelType, q.queueId ?? null, new Date(to.getTime() - q.days * 86_400_000), to);
      return {
        engine: CAPACITY_ENGINE_VERSION, segment: { channelType: q.channelType, workType: workTypeOf(q.channelType), queueId: q.queueId ?? null },
        ...m, serviceLevelTarget: await this.serviceLevelTarget(c, q.channelType, q.queueId ?? null),
        note: 'Mediciones del servidor (asignaciones con ciclo de vida e intervalos de presencia cerrados). No son evaluaciones individuales.',
      };
    });
  }

  declareServiceLevel(user: AuthUser, b: z.infer<typeof serviceLevelSchema>) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      if (b.queueId && !(await c.query(`SELECT 1 FROM workforce.queues WHERE id = $1`, [b.queueId])).rowCount) throw new NotFoundException('Cola no encontrada');
      const ins = await c.query<{ id: string }>(
        `INSERT INTO wfm.service_level_targets (tenant_id, channel_type, queue_id, target_pct, threshold_sec, rationale, approved_role, declared_by)
         VALUES ($1, $2::channel.channel_type, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [user.tenantId, b.channelType, b.queueId, b.targetPct, b.thresholdSec, b.rationale, b.approvedRole, user.userId]);
      await c.query(
        `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
         VALUES ($1, 'USER', $2, 'WFM_SERVICE_LEVEL_DECLARED', 'wfm.service_level_targets', $3, $4::jsonb, $5)`,
        [user.tenantId, user.userId, ins.rows[0].id, JSON.stringify(b), user.correlationId]);
      return { id: ins.rows[0].id };
    });
  }

  declareThreshold(user: AuthUser, b: z.infer<typeof thresholdSchema>) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const ins = await c.query<{ id: string }>(
        `INSERT INTO wfm.forecast_acceptance_thresholds (tenant_id, metric, value, work_type, rationale, approved_role, declared_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [user.tenantId, b.metric, b.value, b.workType ?? null, b.rationale, b.approvedRole, user.userId]);
      await c.query(
        `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
         VALUES ($1, 'USER', $2, 'WFM_THRESHOLD_DECLARED', 'wfm.forecast_acceptance_thresholds', $3, $4::jsonb, $5)`,
        [user.tenantId, user.userId, ins.rows[0].id, JSON.stringify(b), user.correlationId]);
      return { id: ins.rows[0].id };
    });
  }
}

@ApiTags('WFM y pronóstico')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1/wfm')
export class WfmController {
  constructor(@Inject(WfmService) private readonly service: WfmService) {}

  @Get('forecast')
  @RequirePermissions(PERMISSIONS.WFM_MANAGE, PERMISSIONS.METRICS_READ)
  @ApiOperation({ summary: 'Dataset, backtests, pronósticos, precisión ex post y umbrales (demostración aparte)' })
  overview(@CurrentUser() user: AuthUser) {
    return this.service.overview(user);
  }

  @Post('datasets/rebuild')
  @RequirePermissions(PERMISSIONS.WFM_MANAGE)
  @ApiOperation({ summary: 'Regenera el dataset temporal desde conversaciones reales (hora local del tenant, festivos aprobados)' })
  rebuild(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const p = rebuildSchema.safeParse(body ?? {});
    if (!p.success) throw bad(p.error);
    return this.service.rebuild(user, p.data);
  }

  @Post('backtests')
  @RequirePermissions(PERMISSIONS.WFM_MANAGE)
  @ApiOperation({ summary: 'Backtesting fuera de muestra de los baselines para un segmento' })
  backtest(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const p = segmentSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.runBacktest(user, p.data);
  }

  @Get('backtests/:id')
  @RequirePermissions(PERMISSIONS.WFM_MANAGE, PERMISSIONS.METRICS_READ)
  getBacktest(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query('model') model?: string) {
    if (model && !(MODELS as string[]).includes(model)) throw new BadRequestException('Modelo desconocido');
    return this.service.getBacktest(user, id, model);
  }

  @Post('forecasts')
  @RequirePermissions(PERMISSIONS.WFM_MANAGE)
  @ApiOperation({ summary: 'Pronóstico con el mejor baseline validado (o INSUFFICIENT_HISTORY)' })
  createForecast(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const p = forecastSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.createForecast(user, p.data);
  }

  @Get('forecasts/:id')
  @RequirePermissions(PERMISSIONS.WFM_MANAGE, PERMISSIONS.METRICS_READ)
  getForecast(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.getForecast(user, id);
  }

  @Get('capacity')
  @RequirePermissions(PERMISSIONS.WFM_MANAGE, PERMISSIONS.METRICS_READ)
  @ApiOperation({ summary: 'Capacidad medida del segmento: atención, concurrencia y shrinkage con su muestra' })
  capacity(@CurrentUser() user: AuthUser, @Query() query: unknown) {
    const p = capacityQuery.safeParse(query);
    if (!p.success) throw bad(p.error);
    return this.service.capacity(user, p.data);
  }

  @Post('service-levels')
  @RequirePermissions(PERMISSIONS.WFM_MANAGE)
  @ApiOperation({ summary: 'Declara el objetivo de nivel de servicio (porcentaje y segundos) por canal o cola' })
  declareServiceLevel(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const p = serviceLevelSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.declareServiceLevel(user, p.data);
  }

  @Post('thresholds')
  @RequirePermissions(PERMISSIONS.WFM_MANAGE)
  @ApiOperation({ summary: 'Declara un umbral de aceptación aprobado por WFM/Operaciones (con justificación)' })
  declareThreshold(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const p = thresholdSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.declareThreshold(user, p.data);
  }
}

@Module({ controllers: [WfmController], providers: [WfmService] })
export class WfmModule {}
