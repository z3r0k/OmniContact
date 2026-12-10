/**
 * Conciliación de KPI (Fase 11): cada indicador del motor se recalcula con consultas
 * directas e independientes sobre las tablas de origen (subconsultas por KPI, sin el
 * CTE agregado del motor) y se compara numerador, denominador y valor.
 *
 * Tolerancias:
 *  - Conteos (numerador/denominador): exactos.
 *  - Promedios y percentiles: 0,001 (redondeo a 6 decimales del motor y conversión epoch).
 *  - Razones: 1e-6 (redondeo a 6 decimales).
 * Los KPI NO_DISPONIBLE se concilian verificando que la consulta directa confirme el motivo
 * (p. ej. denominador 0), no se omiten.
 */
import { PoolClient } from 'pg';
import { KpiDefinitionRef, KpiFilters, KpiResult, KpiWindow } from './kpi-engine';

export interface ReconciliationItem {
  code: string; engineStatus: string; engineValue: number | null; engineNumerator: number | null; engineDenominator: number | null;
  directValue: number | null; directNumerator: number | null; directDenominator: number | null;
  tolerance: number; match: boolean; note: string | null; definitionVersion: number | null; definitionStatus: string | null;
}

type Direct = { num: number | null; den: number | null; value: number | null; note?: string };

const TERMINAL = `('RESOLVED', 'CLOSED', 'ABANDONED', 'FAILED')`;

export async function directValues(c: PoolClient, w: KpiWindow, f: KpiFilters, defs: Map<string, KpiDefinitionRef>): Promise<Map<string, Direct>> {
  const P = [w.fromUtc, w.toUtc, f.channelType, f.queueId];
  const POP = `FROM conversation.conversations cv WHERE cv.data_origin = 'OPERATIONAL' AND cv.started_at >= $1::timestamptz AND cv.started_at < $2::timestamptz
               AND ($3::text IS NULL OR cv.channel_type::text = $3::text) AND ($4::uuid IS NULL OR cv.queue_id = $4::uuid)`;
  const one = async (sql: string, extra: unknown[] = []) => Number((await c.query(sql, [...P, ...extra])).rows[0]?.v ?? 0);
  const val = async (sql: string, extra: unknown[] = []) => {
    const v = (await c.query(sql, [...P, ...extra])).rows[0]?.v;
    return v === null || v === undefined ? null : Number(v);
  };
  const m = new Map<string, Direct>();
  const cnt = (v: number): Direct => ({ num: v, den: null, value: v });
  const rat = (num: number, den: number): Direct => ({ num, den, value: den > 0 ? num / den : null });

  const received = await one(`SELECT count(*) AS v ${POP}`);
  const offered = await one(`SELECT count(*) AS v ${POP} AND (cv.queued_at IS NOT NULL OR cv.assigned_at IS NOT NULL)`);
  const handled = await one(`SELECT count(*) AS v ${POP} AND cv.assigned_at IS NOT NULL`);
  const resolved = await one(`SELECT count(*) AS v ${POP} AND cv.resolved_at IS NOT NULL`);
  m.set('OPS_RECEIVED', cnt(received));
  m.set('OPS_OFFERED', cnt(offered));
  m.set('OPS_HANDLED', cnt(handled));
  m.set('OPS_RESOLVED', cnt(resolved));

  // Nivel de servicio: umbral vigente por conversación (cola primero, luego canal)
  const slRows = (await c.query<{ wait: string | null; thr: number | null; assigned: boolean }>(
    `SELECT extract(epoch FROM cv.assigned_at - cv.queued_at) AS wait, cv.assigned_at IS NOT NULL AS assigned,
            (SELECT t.threshold_sec FROM wfm.service_level_targets t
              WHERE t.channel_type = cv.channel_type AND (t.queue_id = cv.queue_id OR t.queue_id IS NULL) AND t.created_at <= cv.queued_at
              ORDER BY (t.queue_id IS NULL), t.created_at DESC LIMIT 1) AS thr
       ${POP} AND cv.queued_at IS NOT NULL
        AND (cv.assigned_at IS NOT NULL OR (cv.status::text IN ${TERMINAL} AND COALESCE(cv.resolved_at, cv.closed_at) IS NOT NULL))`, P)).rows;
  const slPop = slRows.filter((r) => r.thr !== null);
  m.set('OPS_SERVICE_LEVEL', rat(slPop.filter((r) => r.assigned && Math.max(0, Number(r.wait)) <= Number(r.thr)).length, slPop.length));

  const asaN = await one(`SELECT count(*) AS v ${POP} AND cv.queued_at IS NOT NULL AND cv.assigned_at >= cv.queued_at`);
  const asaSum = await val(`SELECT sum(extract(epoch FROM cv.assigned_at - cv.queued_at)) AS v ${POP} AND cv.queued_at IS NOT NULL AND cv.assigned_at >= cv.queued_at`);
  m.set('OPS_ASA_SEC', { num: asaSum, den: asaN, value: asaN > 0 && asaSum !== null ? asaSum / asaN : null });

  // AHT: por conversación atendida con todas sus asignaciones con ciclo de vida y cerradas
  const aht = (await c.query<{ s: string | null; n: string }>(
    `SELECT sum(x.d + COALESCE(x.acw, 0)) AS s, count(*) AS n FROM (
       SELECT cv.id,
              (SELECT sum(extract(epoch FROM a.released_at - a.assigned_at)) FROM conversation.conversation_assignments a WHERE a.conversation_id = cv.id) AS d,
              (SELECT sum(r.acw_duration_sec) FROM ai.acw_records r WHERE r.conversation_id = cv.id AND r.acw_duration_source = 'SERVER_MEASURED') AS acw
         ${POP} AND cv.assigned_at IS NOT NULL
          AND EXISTS (SELECT 1 FROM conversation.conversation_assignments a WHERE a.conversation_id = cv.id)
          AND NOT EXISTS (SELECT 1 FROM conversation.conversation_assignments a WHERE a.conversation_id = cv.id
                           AND (NOT a.lifecycle_tracked OR a.released_at IS NULL))) x`, P)).rows[0];
  const ahtN = Number(aht.n);
  m.set('OPS_AHT_SEC', { num: aht.s === null ? null : Number(aht.s), den: ahtN, value: ahtN > 0 && aht.s !== null ? Number(aht.s) / ahtN : null });

  const acw = (await c.query<{ s: string | null; n: string; p90: string | null }>(
    `SELECT sum(x.sec) AS s, count(*) AS n, percentile_cont(0.90) WITHIN GROUP (ORDER BY x.sec) AS p90 FROM (
       SELECT sum(r.acw_duration_sec)::numeric AS sec FROM ai.acw_records r
        WHERE r.acw_duration_source = 'SERVER_MEASURED' AND r.acw_duration_sec IS NOT NULL
          AND r.conversation_id IN (SELECT cv.id ${POP})
        GROUP BY r.conversation_id) x`, P)).rows[0];
  const acwN = Number(acw.n);
  m.set('OPS_ACW_AVG_SEC', { num: acw.s === null ? null : Number(acw.s), den: acwN, value: acwN > 0 && acw.s !== null ? Number(acw.s) / acwN : null });
  m.set('OPS_ACW_P90_SEC', { num: null, den: acwN, value: acw.p90 === null ? null : Number(acw.p90) });

  m.set('OPS_TRANSFER_RATE', rat(await one(`SELECT count(*) AS v ${POP} AND cv.assigned_at IS NOT NULL AND cv.transfer_count > 0`), handled));
  m.set('OPS_REOPEN_RATE', rat(await one(`SELECT count(*) AS v ${POP} AND cv.resolved_at IS NOT NULL AND cv.reopened_count > 0`), resolved));

  const pv = (code: string, key: string) => {
    const d = defs.get(code);
    return d?.status === 'APPROVED' && typeof d.parameters?.[key] === 'number' ? d.parameters[key] : null;
  };
  const minWait = pv('OPS_ABANDON_RATE', 'minQueueWaitSec');
  if (minWait !== null) {
    const ab = (await c.query<{ ended: string | null; assigned: boolean }>(
      `SELECT extract(epoch FROM COALESCE(cv.resolved_at, cv.closed_at) - cv.queued_at) AS ended, cv.assigned_at IS NOT NULL AS assigned
         ${POP} AND cv.queued_at IS NOT NULL
          AND (cv.assigned_at IS NOT NULL OR (cv.status::text IN ${TERMINAL} AND COALESCE(cv.resolved_at, cv.closed_at) IS NOT NULL))`, P)).rows;
    const kept = ab.filter((r) => r.assigned || Number(r.ended) >= minWait);
    m.set('OPS_ABANDON_RATE', rat(kept.filter((r) => !r.assigned).length, kept.length));
  }

  const recontact = async (hours: number) => (await c.query<{ reopened: number; next_at: Date | null; resolved_at: Date }>(
    `SELECT cv.reopened_count AS reopened, cv.resolved_at,
            (SELECT min(o.started_at) FROM conversation.conversations o WHERE o.contact_id = cv.contact_id AND o.id <> cv.id
               AND o.data_origin = 'OPERATIONAL' AND o.started_at > cv.resolved_at) AS next_at
       ${POP} AND cv.resolved_at IS NOT NULL AND cv.contact_id IS NOT NULL
        AND cv.resolved_at + make_interval(hours => $5::int) <= now()`, [...P, hours])).rows;
  const fcrH = pv('OPS_FCR_RATE', 'recontactWindowHours');
  if (fcrH !== null) {
    const rows = await recontact(fcrH);
    const ok = rows.filter((r) => Number(r.reopened) === 0 && (!r.next_at || r.next_at.getTime() > r.resolved_at.getTime() + fcrH * 3_600_000));
    m.set('OPS_FCR_RATE', rat(ok.length, rows.length));
  }
  const rcH = pv('OPS_RECONTACT_RATE', 'recontactWindowHours');
  if (rcH !== null) {
    const rows = await recontact(rcH);
    m.set('OPS_RECONTACT_RATE', rat(rows.filter((r) => r.next_at && r.next_at.getTime() <= r.resolved_at.getTime() + rcH * 3_600_000).length, rows.length));
  }

  // Proceso (instantáneas)
  const open = Number((await c.query(`SELECT count(*) AS v FROM conversation.conversations cv WHERE cv.data_origin = 'OPERATIONAL'
      AND cv.status::text NOT IN ${TERMINAL} AND ($1::text IS NULL OR cv.channel_type::text = $1::text) AND ($2::uuid IS NULL OR cv.queue_id = $2::uuid)`,
    [f.channelType, f.queueId])).rows[0].v);
  m.set('PROC_BACKLOG_OPEN', cnt(open));
  const pq = (await c.query<{ o: string; d: string; v: string }>(
    `SELECT (SELECT count(*) FROM cases.pqrs_cases WHERE data_origin = 'OPERATIONAL' AND status::text NOT IN ('RESOLVED','CLOSED','CANCELLED')) AS o,
            (SELECT count(*) FROM cases.pqrs_cases WHERE data_origin = 'OPERATIONAL' AND status::text NOT IN ('RESOLVED','CLOSED','CANCELLED') AND due_at IS NOT NULL) AS d,
            (SELECT count(*) FROM cases.pqrs_cases WHERE data_origin = 'OPERATIONAL' AND status::text NOT IN ('RESOLVED','CLOSED','CANCELLED') AND due_at < now()) AS v`)).rows[0];
  m.set('PROC_PQRS_OPEN', cnt(Number(pq.o)));
  m.set('PROC_PQRS_OVERDUE_RATE', rat(Number(pq.v), Number(pq.d)));

  // IA: consultas por indicador
  const AI = `FROM ai.ai_interactions i WHERE i.data_origin = 'OPERATIONAL' AND i.created_at >= $1::timestamptz AND i.created_at < $2::timestamptz
              AND i.conversation_id IN (SELECT cv.id FROM conversation.conversations cv
                                         WHERE ($3::text IS NULL OR cv.channel_type::text = $3::text) AND ($4::uuid IS NULL OR cv.queue_id = $4::uuid))`;
  const total = await one(`SELECT count(*) AS v ${AI}`);
  m.set('AI_INTERACTIONS', cnt(total));
  m.set('AI_HANDOFF_RATE', rat(await one(`SELECT count(*) AS v ${AI} AND i.proposed_action = 'HANDOFF_HUMAN'`), total));
  m.set('AI_ABSTENTION_RATE', rat(await one(`SELECT count(*) AS v ${AI} AND i.abstained`), total));
  m.set('AI_CITATION_COVERAGE', rat(
    await one(`SELECT count(*) AS v ${AI} AND i.is_factual_response AND NOT i.abstained
               AND i.id IN (SELECT sc.ai_interaction_id FROM ai.ai_source_citations sc WHERE sc.acl_verified AND sc.data_origin = 'OPERATIONAL')`),
    await one(`SELECT count(*) AS v ${AI} AND i.is_factual_response AND NOT i.abstained`)));
  m.set('AI_GROUNDEDNESS_PASS_RATE', rat(await one(`SELECT count(*) AS v ${AI} AND i.groundedness_passed AND NOT i.abstained`),
    await one(`SELECT count(*) AS v ${AI} AND i.groundedness_passed IS NOT NULL AND NOT i.abstained`)));
  m.set('AI_DRAFT_REJECTION_RATE', rat(await one(`SELECT count(*) AS v ${AI} AND i.proposed_action = 'SUGGEST_DRAFT' AND i.rejected_by_user_id IS NOT NULL`),
    await one(`SELECT count(*) AS v ${AI} AND i.proposed_action = 'SUGGEST_DRAFT' AND (i.approved_by_user_id IS NOT NULL OR i.rejected_by_user_id IS NOT NULL)`)));
  const autosent = await one(`SELECT count(*) AS v ${AI} AND i.auto_sent`);
  m.set('AI_AUTOSEND_PRECISION', autosent === 0 ? { num: null, den: 0, value: null, note: 'sin autoenvíos' }
    : rat(await one(`SELECT count(*) AS v ${AI} AND i.auto_sent AND EXISTS (SELECT 1 FROM ai.ai_feedback fb WHERE fb.ai_interaction_id = i.id AND fb.verdict IN ('ACCURATE','EDITED_MINOR'))`),
          await one(`SELECT count(*) AS v ${AI} AND i.auto_sent AND EXISTS (SELECT 1 FROM ai.ai_feedback fb WHERE fb.ai_interaction_id = i.id)`)));
  m.set('AI_LATENCY_P50_MS', { num: null, den: total, value: await val(`SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY i.latency_ms) AS v ${AI}`) });
  m.set('AI_LATENCY_P95_MS', { num: null, den: total, value: await val(`SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY i.latency_ms) AS v ${AI}`) });
  const costN = await one(`SELECT count(*) AS v ${AI} AND i.cost_source <> 'UNAVAILABLE' AND i.cost_estimate_usd IS NOT NULL`);
  const costSum = await val(`SELECT sum(i.cost_estimate_usd) AS v ${AI} AND i.cost_source <> 'UNAVAILABLE' AND i.cost_estimate_usd IS NOT NULL`);
  m.set('AI_COST_PER_INTERACTION_USD', { num: costSum, den: costN, value: costN > 0 && costSum !== null ? costSum / costN : null });
  return m;
}

export function compare(engine: KpiResult[], direct: Map<string, Direct>): ReconciliationItem[] {
  return engine.map((e) => {
    const d = direct.get(e.code);
    const tolerance = e.unit === 'RATIO' ? 1e-6 : e.unit === 'COUNT' ? 0 : 1e-3;
    const base = {
      code: e.code, engineStatus: e.status, engineValue: e.value, engineNumerator: e.numerator, engineDenominator: e.denominator,
      directValue: d?.value ?? null, directNumerator: d?.num ?? null, directDenominator: d?.den ?? null, tolerance,
      definitionVersion: e.definition?.version ?? null, definitionStatus: e.definition?.status ?? null,
    };
    if (e.status === 'NO_DISPONIBLE') {
      // Se verifica el motivo: sin población → la consulta directa también debe dar denominador 0 o valor nulo.
      if (e.reason === 'SIN_POBLACION') {
        const ok = !d || d.value === null || (d.den ?? 0) === 0;
        return { ...base, match: ok, note: ok ? 'Sin población confirmada por consulta directa' : 'El motor no encontró población pero la consulta directa sí' };
      }
      return { ...base, match: true, note: `No calculado: ${e.reason} (gobierno, no dato)` };
    }
    if (!d) return { ...base, match: false, note: 'Sin consulta directa para este KPI' };
    const close = (a: number | null, b: number | null, tol: number) => (a === null && b === null) || (a !== null && b !== null && Math.abs(a - b) <= tol);
    const countsOk = e.unit === 'COUNT' || ((e.denominator === null || d.den === null || e.denominator === d.den)
      && (e.unit !== 'RATIO' || e.numerator === d.num));
    const ok = countsOk && close(e.value, d.value, tolerance);
    return { ...base, match: ok, note: ok ? null : 'Diferencia entre motor y consulta directa' };
  });
}
