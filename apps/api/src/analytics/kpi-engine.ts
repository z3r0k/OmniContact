/**
 * Motor de KPI (Fase 11). Calcula los indicadores del catálogo sobre fuentes
 * transaccionales OPERATIONAL, con ventana en la zona horaria del tenant y
 * numerador/denominador explícitos.
 *
 * Reglas:
 *  - Sin definición registrada, sin parámetros aprobados, sin fuente o sin población
 *    → NO_DISPONIBLE con el motivo. Nunca se devuelve un 0 ficticio.
 *  - Las uniones con asignaciones, ACW, citas o feedback se agregan por conversación
 *    o interacción antes de contar (no hay duplicados por fan-out).
 *  - Humanos e IA se calculan por separado; por agente se estratifica por canal y
 *    complejidad y no se ordena ni compara entre estratos.
 */
import { PoolClient } from 'pg';
import { KPI_BY_CODE, KPI_CATALOG, KpiCatalogEntry, definitionHash } from './kpi-catalog';

export type KpiStatus = 'CALCULADO' | 'NO_DISPONIBLE';
export type KpiReason =
  | 'SIN_DEFINICION_REGISTRADA' | 'SIN_PARAMETROS_APROBADOS' | 'SIN_POBLACION' | 'SIN_OBJETIVO_DECLARADO' | 'SIN_FUENTE' | 'SIN_AUTOENVIO';
export type OpsDim = 'total' | 'day' | 'channel' | 'queue' | 'agent_stratum';
export type AiDim = 'total' | 'day' | 'channel' | 'ai_agent';

export interface KpiWindow { from: string; to: string; timezone: string; fromUtc: string; toUtc: string }
export interface KpiFilters { channelType: string | null; queueId: string | null }

export interface KpiDefinitionRef {
  id: string; kpi_code: string; version_number: number; status: 'APPROVED' | 'DRAFT'; owner_role: string;
  parameters: Record<string, number>; definition_hash: string; effective_from: string | null;
}

export interface KpiResult {
  code: string; name: string; domain: string; unit: string; status: KpiStatus; reason: KpiReason | null; detail: string | null;
  value: number | null; numerator: number | null; denominator: number | null;
  definition: { id: string; version: number; status: 'APPROVED' | 'DRAFT'; ownerRole: string; outdated: boolean; parameters: Record<string, number> } | null;
  quality?: Record<string, number | string[] | null>;
}

const n = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));
const nn = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const r6 = (v: number) => Math.round(v * 1e6) / 1e6;

/** Convierte las fechas locales a un rango UTC [desde 00:00, hasta+1 00:00) en la zona indicada. */
export async function resolveWindow(c: PoolClient, from: string, to: string, timezone: string): Promise<KpiWindow> {
  const tz = await c.query(`SELECT 1 FROM pg_timezone_names WHERE name = $1`, [timezone]);
  if (!tz.rowCount) throw new Error(`ZONA_HORARIA_INVALIDA:${timezone}`);
  const w = await c.query<{ f: Date; t: Date }>(
    `SELECT ($1::date)::timestamp AT TIME ZONE $3 AS f, (($2::date) + 1)::timestamp AT TIME ZONE $3 AS t`, [from, to, timezone]);
  return { from, to, timezone, fromUtc: w.rows[0].f.toISOString(), toUtc: w.rows[0].t.toISOString() };
}

export async function loadDefinitions(c: PoolClient): Promise<Map<string, KpiDefinitionRef>> {
  const r = await c.query<KpiDefinitionRef>(
    `SELECT id, kpi_code, version_number, status, owner_role, parameters, definition_hash, effective_from
       FROM analytics.kpi_definition_versions WHERE status IN ('APPROVED', 'DRAFT')
      ORDER BY kpi_code, (status = 'APPROVED') DESC`);
  const map = new Map<string, KpiDefinitionRef>();
  for (const d of r.rows) if (!map.has(d.kpi_code)) map.set(d.kpi_code, d);
  return map;
}

/** Parámetros aprobados (null si el KPI no tiene versión APROBADA). */
function approvedParam(defs: Map<string, KpiDefinitionRef>, code: string, key: string): number | null {
  const d = defs.get(code);
  if (!d || d.status !== 'APPROVED') return null;
  const v = d.parameters?.[key];
  return typeof v === 'number' ? v : null;
}

const OPS_DIM_EXPR: Record<OpsDim, string> = {
  total: `'TOTAL'`,
  day: `to_char(cv.started_at AT TIME ZONE $5::text, 'YYYY-MM-DD')`,
  channel: `cv.channel_type::text`,
  queue: `COALESCE(cv.queue_id::text, 'SIN_COLA')`,
  agent_stratum: `cv.assigned_user_id::text || '|' || cv.channel_type::text || '|' || COALESCE(cv.intent_complexity, 'SIN_CLASIFICAR')`,
};

/** Agregados operativos por dimensión: conteos, sumas y poblaciones (sin calcular tasas). */
export async function opsAggregates(c: PoolClient, w: KpiWindow, f: KpiFilters, dim: OpsDim, defs: Map<string, KpiDefinitionRef>) {
  const params = [
    w.fromUtc, w.toUtc, f.channelType, f.queueId, w.timezone,
    approvedParam(defs, 'OPS_ABANDON_RATE', 'minQueueWaitSec'),
    approvedParam(defs, 'OPS_FCR_RATE', 'recontactWindowHours'),
    approvedParam(defs, 'OPS_RECONTACT_RATE', 'recontactWindowHours'),
    approvedParam(defs, 'AI_CONTAINMENT_RATE', 'recontactWindowHours'),
  ];
  const r = await c.query(
    `WITH pop AS (
       SELECT cv.id, cv.contact_id, cv.channel_type, cv.queue_id, cv.status::text AS status, cv.queued_at, cv.assigned_at,
              cv.resolved_at, cv.closed_at, cv.transfer_count, cv.reopened_count, ${OPS_DIM_EXPR[dim]} AS k,
              COALESCE(cv.resolved_at, cv.closed_at) AS ended_at,
              cv.status::text IN ('RESOLVED', 'CLOSED', 'ABANDONED', 'FAILED') AS terminal
         FROM conversation.conversations cv
        WHERE cv.data_origin = 'OPERATIONAL' AND cv.started_at >= $1::timestamptz AND cv.started_at < $2::timestamptz
          AND ($3::text IS NULL OR cv.channel_type::text = $3::text) AND ($4::uuid IS NULL OR cv.queue_id = $4::uuid)
          AND $5::text IS NOT NULL
          ${dim === 'agent_stratum' ? 'AND cv.assigned_user_id IS NOT NULL' : ''}
     ),
     asg AS (
       SELECT a.conversation_id,
              count(*) FILTER (WHERE NOT a.lifecycle_tracked) AS untracked,
              count(*) FILTER (WHERE a.released_at IS NULL) AS open_n,
              sum(extract(epoch FROM a.released_at - a.assigned_at)) FILTER (WHERE a.lifecycle_tracked AND a.released_at IS NOT NULL) AS dur
         FROM conversation.conversation_assignments a JOIN pop ON pop.id = a.conversation_id
        GROUP BY a.conversation_id
     ),
     acw AS (
       SELECT r.conversation_id, sum(r.acw_duration_sec)::numeric AS sec
         FROM ai.acw_records r JOIN pop ON pop.id = r.conversation_id
        WHERE r.acw_duration_source = 'SERVER_MEASURED' AND r.acw_duration_sec IS NOT NULL
        GROUP BY r.conversation_id
     ),
     enriched AS (
       SELECT pop.*,
              slt.threshold_sec,
              asg.untracked, asg.open_n, asg.dur, acw.sec AS acw_sec,
              (pop.assigned_at IS NOT NULL OR (pop.terminal AND pop.ended_at IS NOT NULL)) AS q_outcome,
              GREATEST(0, extract(epoch FROM pop.assigned_at - pop.queued_at)) AS wait_sec,
              (SELECT min(o.started_at) FROM conversation.conversations o
                WHERE pop.contact_id IS NOT NULL AND o.contact_id = pop.contact_id AND o.id <> pop.id
                  AND o.data_origin = 'OPERATIONAL' AND pop.resolved_at IS NOT NULL AND o.started_at > pop.resolved_at) AS next_contact_at,
              EXISTS (SELECT 1 FROM ai.ai_interactions i
                       WHERE i.conversation_id = pop.id AND i.auto_sent AND i.data_origin = 'OPERATIONAL') AS ai_autosent
         FROM pop
         LEFT JOIN asg ON asg.conversation_id = pop.id
         LEFT JOIN acw ON acw.conversation_id = pop.id
         LEFT JOIN LATERAL (
           SELECT t.threshold_sec FROM wfm.service_level_targets t
            WHERE pop.queued_at IS NOT NULL AND t.channel_type = pop.channel_type
              AND (t.queue_id = pop.queue_id OR t.queue_id IS NULL) AND t.created_at <= pop.queued_at
            ORDER BY (t.queue_id IS NULL), t.created_at DESC LIMIT 1) slt ON true
     )
     SELECT k,
       count(*)::int AS received,
       count(*) FILTER (WHERE queued_at IS NOT NULL OR assigned_at IS NOT NULL)::int AS offered,
       count(*) FILTER (WHERE assigned_at IS NOT NULL)::int AS handled,
       count(*) FILTER (WHERE resolved_at IS NOT NULL)::int AS resolved,
       -- Nivel de servicio y ASA
       count(*) FILTER (WHERE queued_at IS NOT NULL AND NOT q_outcome)::int AS queue_pending,
       count(*) FILTER (WHERE queued_at IS NOT NULL AND assigned_at IS NULL AND terminal AND ended_at IS NULL)::int AS queue_missing_end,
       count(*) FILTER (WHERE queued_at IS NOT NULL AND q_outcome AND threshold_sec IS NULL)::int AS sl_no_target,
       count(*) FILTER (WHERE queued_at IS NOT NULL AND q_outcome AND threshold_sec IS NOT NULL)::int AS sl_den,
       count(*) FILTER (WHERE queued_at IS NOT NULL AND q_outcome AND threshold_sec IS NOT NULL
                          AND assigned_at IS NOT NULL AND wait_sec <= threshold_sec)::int AS sl_num,
       count(*) FILTER (WHERE queued_at IS NOT NULL AND assigned_at IS NOT NULL AND assigned_at >= queued_at)::int AS asa_n,
       sum(wait_sec) FILTER (WHERE queued_at IS NOT NULL AND assigned_at IS NOT NULL AND assigned_at >= queued_at) AS asa_sum,
       -- AHT y ACW
       count(*) FILTER (WHERE assigned_at IS NOT NULL AND dur IS NOT NULL AND untracked = 0 AND open_n = 0)::int AS aht_n,
       sum(dur + COALESCE(acw_sec, 0)) FILTER (WHERE assigned_at IS NOT NULL AND dur IS NOT NULL AND untracked = 0 AND open_n = 0) AS aht_sum,
       count(*) FILTER (WHERE assigned_at IS NOT NULL AND dur IS NOT NULL AND untracked = 0 AND open_n = 0 AND acw_sec IS NOT NULL)::int AS aht_with_acw,
       count(*) FILTER (WHERE assigned_at IS NOT NULL AND NOT (dur IS NOT NULL AND untracked = 0 AND open_n = 0))::int AS aht_excluded,
       count(*) FILTER (WHERE acw_sec IS NOT NULL)::int AS acw_n,
       sum(acw_sec) AS acw_sum,
       percentile_cont(0.90) WITHIN GROUP (ORDER BY acw_sec) FILTER (WHERE acw_sec IS NOT NULL) AS acw_p90,
       -- Transferencias y reaperturas
       count(*) FILTER (WHERE assigned_at IS NOT NULL AND transfer_count > 0)::int AS transfer_num,
       count(*) FILTER (WHERE resolved_at IS NOT NULL AND reopened_count > 0)::int AS reopen_num,
       -- Abandono (parámetro aprobado $6)
       count(*) FILTER (WHERE $6::int IS NOT NULL AND queued_at IS NOT NULL AND q_outcome
                          AND NOT (assigned_at IS NULL AND extract(epoch FROM ended_at - queued_at) < $6::int))::int AS ab_den,
       count(*) FILTER (WHERE $6::int IS NOT NULL AND queued_at IS NOT NULL AND assigned_at IS NULL AND terminal AND ended_at IS NOT NULL
                          AND extract(epoch FROM ended_at - queued_at) >= $6::int)::int AS ab_num,
       -- FCR / recontacto (ventanas aprobadas $7 / $8)
       count(*) FILTER (WHERE resolved_at IS NOT NULL AND contact_id IS NULL)::int AS resolved_no_contact,
       count(*) FILTER (WHERE $7::int IS NOT NULL AND resolved_at IS NOT NULL AND contact_id IS NOT NULL
                          AND resolved_at + make_interval(hours => $7::int) <= now())::int AS fcr_den,
       count(*) FILTER (WHERE $7::int IS NOT NULL AND resolved_at IS NOT NULL AND contact_id IS NOT NULL
                          AND resolved_at + make_interval(hours => $7::int) > now())::int AS fcr_pending,
       count(*) FILTER (WHERE $7::int IS NOT NULL AND resolved_at IS NOT NULL AND contact_id IS NOT NULL
                          AND resolved_at + make_interval(hours => $7::int) <= now() AND reopened_count = 0
                          AND (next_contact_at IS NULL OR next_contact_at > resolved_at + make_interval(hours => $7::int)))::int AS fcr_num,
       count(*) FILTER (WHERE $8::int IS NOT NULL AND resolved_at IS NOT NULL AND contact_id IS NOT NULL
                          AND resolved_at + make_interval(hours => $8::int) <= now())::int AS rc_den,
       count(*) FILTER (WHERE $8::int IS NOT NULL AND resolved_at IS NOT NULL AND contact_id IS NOT NULL
                          AND resolved_at + make_interval(hours => $8::int) > now())::int AS rc_pending,
       count(*) FILTER (WHERE $8::int IS NOT NULL AND resolved_at IS NOT NULL AND contact_id IS NOT NULL
                          AND resolved_at + make_interval(hours => $8::int) <= now()
                          AND next_contact_at <= resolved_at + make_interval(hours => $8::int))::int AS rc_num,
       -- Contención (ventana aprobada $9)
       count(*) FILTER (WHERE ai_autosent)::int AS autosent_conversations,
       count(*) FILTER (WHERE $9::int IS NOT NULL AND ai_autosent
                          AND (assigned_at IS NOT NULL OR ended_at + make_interval(hours => $9::int) <= now()))::int AS cont_den,
       count(*) FILTER (WHERE $9::int IS NOT NULL AND ai_autosent AND assigned_at IS NULL AND resolved_at IS NOT NULL
                          AND resolved_at + make_interval(hours => $9::int) <= now()
                          AND (next_contact_at IS NULL OR next_contact_at > resolved_at + make_interval(hours => $9::int)))::int AS cont_num
     FROM enriched GROUP BY k ORDER BY k`,
    params,
  );
  return r.rows as Record<string, unknown>[];
}

/** Instantáneas de backlog (no dependen de la ventana). */
export async function backlogSnapshot(c: PoolClient, f: KpiFilters) {
  const conv = await c.query<{ open_n: number }>(
    `SELECT count(*)::int AS open_n FROM conversation.conversations cv
      WHERE cv.data_origin = 'OPERATIONAL' AND cv.status::text NOT IN ('RESOLVED', 'CLOSED', 'ABANDONED', 'FAILED')
        AND ($1::text IS NULL OR cv.channel_type::text = $1::text) AND ($2::uuid IS NULL OR cv.queue_id = $2::uuid)`,
    [f.channelType, f.queueId]);
  const pqrs = await c.query<{ open_n: number; with_due: number; overdue: number }>(
    `SELECT count(*)::int AS open_n, count(*) FILTER (WHERE due_at IS NOT NULL)::int AS with_due,
            count(*) FILTER (WHERE due_at IS NOT NULL AND due_at < now())::int AS overdue
       FROM cases.pqrs_cases WHERE data_origin = 'OPERATIONAL' AND status::text NOT IN ('RESOLVED', 'CLOSED', 'CANCELLED')`);
  return { conversationsOpen: conv.rows[0].open_n, pqrsOpen: pqrs.rows[0].open_n, pqrsWithDue: pqrs.rows[0].with_due, pqrsOverdue: pqrs.rows[0].overdue };
}

const AI_DIM_EXPR: Record<AiDim, string> = {
  total: `'TOTAL'`,
  day: `to_char(i.created_at AT TIME ZONE $5::text, 'YYYY-MM-DD')`,
  channel: `cv.channel_type::text`,
  ai_agent: `i.ai_agent_id::text`,
};

export async function aiAggregates(c: PoolClient, w: KpiWindow, f: KpiFilters, dim: AiDim) {
  const r = await c.query(
    `WITH ai AS (
       SELECT i.id, i.abstained, i.is_factual_response, i.groundedness_passed, i.proposed_action, i.approved_by_user_id,
              i.rejected_by_user_id, i.auto_sent, i.latency_ms, i.cost_estimate_usd, i.cost_source, ${AI_DIM_EXPR[dim]} AS k,
              EXISTS (SELECT 1 FROM ai.ai_source_citations sc WHERE sc.ai_interaction_id = i.id AND sc.acl_verified AND sc.data_origin = 'OPERATIONAL') AS cited,
              (SELECT bool_or(fb.verdict IN ('ACCURATE', 'EDITED_MINOR')) FROM ai.ai_feedback fb WHERE fb.ai_interaction_id = i.id) AS fb_ok
         FROM ai.ai_interactions i
         JOIN conversation.conversations cv ON cv.id = i.conversation_id
        WHERE i.data_origin = 'OPERATIONAL' AND i.created_at >= $1::timestamptz AND i.created_at < $2::timestamptz
          AND ($3::text IS NULL OR cv.channel_type::text = $3::text) AND ($4::uuid IS NULL OR cv.queue_id = $4::uuid)
          AND $5::text IS NOT NULL
     )
     SELECT k,
       count(*)::int AS interactions,
       count(*) FILTER (WHERE proposed_action = 'HANDOFF_HUMAN')::int AS handoff,
       count(*) FILTER (WHERE abstained)::int AS abstained,
       count(*) FILTER (WHERE is_factual_response AND NOT abstained)::int AS factual,
       count(*) FILTER (WHERE is_factual_response AND NOT abstained AND cited)::int AS cited,
       count(*) FILTER (WHERE groundedness_passed IS NOT NULL AND NOT abstained)::int AS gr_den,
       count(*) FILTER (WHERE groundedness_passed AND NOT abstained)::int AS gr_num,
       count(*) FILTER (WHERE proposed_action = 'SUGGEST_DRAFT' AND (approved_by_user_id IS NOT NULL OR rejected_by_user_id IS NOT NULL))::int AS draft_decided,
       count(*) FILTER (WHERE proposed_action = 'SUGGEST_DRAFT' AND rejected_by_user_id IS NOT NULL)::int AS draft_rejected,
       count(*) FILTER (WHERE proposed_action = 'SUGGEST_DRAFT' AND approved_by_user_id IS NULL AND rejected_by_user_id IS NULL)::int AS draft_pending,
       count(*) FILTER (WHERE auto_sent)::int AS autosent,
       count(*) FILTER (WHERE auto_sent AND fb_ok IS NOT NULL)::int AS autosent_evaluated,
       count(*) FILTER (WHERE auto_sent AND fb_ok)::int AS autosent_ok,
       percentile_cont(0.50) WITHIN GROUP (ORDER BY latency_ms) AS lat_p50,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) AS lat_p95,
       count(*) FILTER (WHERE cost_source <> 'UNAVAILABLE' AND cost_estimate_usd IS NOT NULL)::int AS cost_n,
       sum(cost_estimate_usd) FILTER (WHERE cost_source <> 'UNAVAILABLE' AND cost_estimate_usd IS NOT NULL) AS cost_sum,
       array_remove(array_agg(DISTINCT cost_source) FILTER (WHERE cost_source <> 'UNAVAILABLE'), NULL) AS cost_sources
     FROM ai GROUP BY k ORDER BY k`,
    [w.fromUtc, w.toUtc, f.channelType, f.queueId, w.timezone],
  );
  return r.rows as Record<string, unknown>[];
}

// ----------------------------------------------------------------------------
// Construcción de resultados
// ----------------------------------------------------------------------------

function base(entry: KpiCatalogEntry, def: KpiDefinitionRef | undefined): KpiResult {
  return {
    code: entry.code, name: entry.name, domain: entry.domain, unit: entry.unit, status: 'NO_DISPONIBLE', reason: null, detail: null,
    value: null, numerator: null, denominator: null,
    definition: def ? {
      id: def.id, version: def.version_number, status: def.status, ownerRole: def.owner_role, parameters: def.parameters ?? {},
      outdated: def.definition_hash !== definitionHash(entry, def.parameters ?? {}),
    } : null,
  };
}

function unavailable(r: KpiResult, reason: KpiReason, detail: string): KpiResult {
  return { ...r, status: 'NO_DISPONIBLE', reason, detail, value: null };
}

/** Aplica las compuertas de gobierno: fuente, definición registrada y parámetros aprobados. */
function gate(code: string, defs: Map<string, KpiDefinitionRef>): { r: KpiResult; ok: boolean } {
  const entry = KPI_BY_CODE.get(code);
  if (!entry) throw new Error(`KPI desconocido: ${code}`);
  const def = defs.get(code);
  const r = base(entry, def);
  if (entry.unavailableSource) return { r: unavailable(r, 'SIN_FUENTE', entry.unavailableSource), ok: false };
  if (!def) return { r: unavailable(r, 'SIN_DEFINICION_REGISTRADA', 'Nadie ha propuesto todavía esta definición en el diccionario del tenant.'), ok: false };
  if (entry.parameters && def.status !== 'APPROVED') {
    return { r: unavailable(r, 'SIN_PARAMETROS_APROBADOS', 'Requiere parámetros de negocio en una versión APROBADA.'), ok: false };
  }
  return { r, ok: true };
}

function ratio(r: KpiResult, num: number, den: number, quality?: KpiResult['quality']): KpiResult {
  const out = { ...r, numerator: num, denominator: den, quality };
  if (den <= 0) return unavailable(out, 'SIN_POBLACION', 'No hay casos en el denominador para la ventana y filtros.');
  return { ...out, status: 'CALCULADO', value: r6(num / den) };
}

function average(r: KpiResult, sum: number | null, count: number, quality?: KpiResult['quality']): KpiResult {
  const out = { ...r, numerator: sum === null ? null : r6(sum), denominator: count, quality };
  if (count <= 0 || sum === null) return unavailable(out, 'SIN_POBLACION', 'No hay mediciones en la ventana y filtros.');
  return { ...out, status: 'CALCULADO', value: r6(sum / count) };
}

function count(r: KpiResult, value: number): KpiResult {
  return { ...r, status: 'CALCULADO', value, numerator: value, denominator: null };
}

function stat(r: KpiResult, value: number | null, population: number, quality?: KpiResult['quality']): KpiResult {
  const out = { ...r, numerator: null, denominator: population, quality };
  if (population <= 0 || value === null) return unavailable(out, 'SIN_POBLACION', 'No hay mediciones en la ventana y filtros.');
  return { ...out, status: 'CALCULADO', value: r6(value) };
}

export const OPS_CODES = ['OPS_RECEIVED', 'OPS_OFFERED', 'OPS_HANDLED', 'OPS_RESOLVED', 'OPS_SERVICE_LEVEL', 'OPS_ASA_SEC', 'OPS_AHT_SEC',
  'OPS_ACW_AVG_SEC', 'OPS_ACW_P90_SEC', 'OPS_TRANSFER_RATE', 'OPS_REOPEN_RATE', 'OPS_ABANDON_RATE', 'OPS_FCR_RATE', 'OPS_RECONTACT_RATE'];
export const AGENT_CODES = ['OPS_HANDLED', 'OPS_RESOLVED', 'OPS_AHT_SEC', 'OPS_ACW_AVG_SEC', 'OPS_TRANSFER_RATE', 'OPS_REOPEN_RATE', 'OPS_FCR_RATE'];
export const AI_CODES = ['AI_INTERACTIONS', 'AI_HANDOFF_RATE', 'AI_ABSTENTION_RATE', 'AI_CITATION_COVERAGE', 'AI_GROUNDEDNESS_PASS_RATE',
  'AI_DRAFT_REJECTION_RATE', 'AI_AUTOSEND_PRECISION', 'AI_LATENCY_P50_MS', 'AI_LATENCY_P95_MS', 'AI_COST_PER_INTERACTION_USD',
  'AI_CONTAINMENT_RATE', 'AI_RETRIEVAL_HIT_RATE'];
export const PROCESS_CODES = ['PROC_BACKLOG_OPEN', 'PROC_PQRS_OPEN', 'PROC_PQRS_OVERDUE_RATE'];

export function buildOpsKpis(row: Record<string, unknown> | undefined, defs: Map<string, KpiDefinitionRef>, codes = OPS_CODES): KpiResult[] {
  const g = (k: string) => n(row?.[k]);
  return codes.map((code) => {
    const { r, ok } = gate(code, defs);
    if (!ok) return r;
    switch (code) {
      case 'OPS_RECEIVED': return count(r, g('received'));
      case 'OPS_OFFERED': return count(r, g('offered'));
      case 'OPS_HANDLED': return count(r, g('handled'));
      case 'OPS_RESOLVED': return count(r, g('resolved'));
      case 'OPS_SERVICE_LEVEL': {
        const quality = { enCola: g('queue_pending'), sinObjetivo: g('sl_no_target'), finSinMarca: g('queue_missing_end') };
        if (g('sl_den') === 0 && g('sl_no_target') > 0) {
          return unavailable({ ...r, quality }, 'SIN_OBJETIVO_DECLARADO', 'Hay conversaciones en cola, pero ningún objetivo de nivel de servicio declarado para su canal o cola.');
        }
        return ratio(r, g('sl_num'), g('sl_den'), quality);
      }
      case 'OPS_ASA_SEC': return average(r, nn(row?.asa_sum), g('asa_n'), { enCola: g('queue_pending') });
      case 'OPS_AHT_SEC': return average(r, nn(row?.aht_sum), g('aht_n'), { excluidas: g('aht_excluded'), conAcwMedido: g('aht_with_acw') });
      case 'OPS_ACW_AVG_SEC': return average(r, nn(row?.acw_sum), g('acw_n'));
      case 'OPS_ACW_P90_SEC': return stat(r, nn(row?.acw_p90), g('acw_n'));
      case 'OPS_TRANSFER_RATE': return ratio(r, g('transfer_num'), g('handled'));
      case 'OPS_REOPEN_RATE': return ratio(r, g('reopen_num'), g('resolved'));
      case 'OPS_ABANDON_RATE': return ratio(r, g('ab_num'), g('ab_den'), { enCola: g('queue_pending'), finSinMarca: g('queue_missing_end') });
      case 'OPS_FCR_RATE': return ratio(r, g('fcr_num'), g('fcr_den'), { ventanaAbierta: g('fcr_pending'), sinContacto: g('resolved_no_contact') });
      case 'OPS_RECONTACT_RATE': return ratio(r, g('rc_num'), g('rc_den'), { ventanaAbierta: g('rc_pending'), sinContacto: g('resolved_no_contact') });
      default: throw new Error(code);
    }
  });
}

export function buildProcessKpis(b: Awaited<ReturnType<typeof backlogSnapshot>>, defs: Map<string, KpiDefinitionRef>): KpiResult[] {
  return PROCESS_CODES.map((code) => {
    const { r, ok } = gate(code, defs);
    if (!ok) return r;
    if (code === 'PROC_BACKLOG_OPEN') return count(r, b.conversationsOpen);
    if (code === 'PROC_PQRS_OPEN') return count(r, b.pqrsOpen);
    return ratio(r, b.pqrsOverdue, b.pqrsWithDue, { sinVencimiento: b.pqrsOpen - b.pqrsWithDue });
  });
}

export function buildAiKpis(row: Record<string, unknown> | undefined, opsRow: Record<string, unknown> | undefined,
  defs: Map<string, KpiDefinitionRef>, codes = AI_CODES): KpiResult[] {
  const g = (k: string) => n(row?.[k]);
  return codes.map((code) => {
    const { r, ok } = gate(code, defs);
    if (!ok) return r;
    switch (code) {
      case 'AI_INTERACTIONS': return count(r, g('interactions'));
      case 'AI_HANDOFF_RATE': return ratio(r, g('handoff'), g('interactions'));
      case 'AI_ABSTENTION_RATE': return ratio(r, g('abstained'), g('interactions'));
      case 'AI_CITATION_COVERAGE': return ratio(r, g('cited'), g('factual'));
      case 'AI_GROUNDEDNESS_PASS_RATE': return ratio(r, g('gr_num'), g('gr_den'));
      case 'AI_DRAFT_REJECTION_RATE': return ratio(r, g('draft_rejected'), g('draft_decided'), { sinDecision: g('draft_pending') });
      case 'AI_AUTOSEND_PRECISION':
        if (g('autosent') === 0) return unavailable(r, 'SIN_AUTOENVIO', 'No hubo autoenvíos en la ventana (el autoenvío requiere aprobación expresa).');
        return ratio(r, g('autosent_ok'), g('autosent_evaluated'), { autoenviosSinFeedback: g('autosent') - g('autosent_evaluated') });
      case 'AI_LATENCY_P50_MS': return stat(r, nn(row?.lat_p50), g('interactions'));
      case 'AI_LATENCY_P95_MS': return stat(r, nn(row?.lat_p95), g('interactions'));
      case 'AI_COST_PER_INTERACTION_USD':
        return average(r, nn(row?.cost_sum), g('cost_n'), { sinCosto: g('interactions') - g('cost_n'), fuentes: (row?.cost_sources as string[]) ?? [] });
      case 'AI_CONTAINMENT_RATE':
        if (n(opsRow?.autosent_conversations) === 0) return unavailable(r, 'SIN_AUTOENVIO', 'Sin conversaciones con autoenvío no existe población que el asistente pueda contener.');
        return ratio(r, n(opsRow?.cont_num), n(opsRow?.cont_den));
      default: throw new Error(code);
    }
  });
}

export function catalogWithDefinitions(defs: Array<Record<string, unknown>>) {
  return KPI_CATALOG.map((e) => {
    const { parameters, ...text } = e;
    const versions = defs.filter((d) => d.kpi_code === e.code);
    return { ...text, requiresParameters: parameters ? Object.keys((parameters as { shape?: object }).shape ?? {}) : [], versions };
  });
}
