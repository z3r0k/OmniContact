/**
 * Fase 10 (ampliación) — capacidad medida y Erlang C.
 *
 * Reglas:
 *  - Solo se calcula con datos medidos por el servidor (intervalos de presencia cerrados y asignaciones con
 *    ciclo de vida). Sin muestra mínima, la variable es NO_DISPONIBLE: no se usa ni se rellena.
 *  - Erlang C solo con un objetivo de nivel de servicio DECLARADO (porcentaje + segundos).
 *  - Voz: Erlang C con el tiempo de atención medido.
 *  - Chat concurrente: Erlang C con tiempo de atención efectivo = tiempo de atención / concurrencia medida
 *    (aproximación documentada: trata la concurrencia como capacidad paralela constante).
 *  - Correo y mensajería asíncrona: carga de trabajo (sin Erlang; su objetivo no es espera en cola).
 */
export const CAPACITY_ENGINE_VERSION = 'WFM_CAPACITY@1.0.0';
export const MIN_HANDLED = 30;
export const MIN_LOGGED_HOURS = 20;
export const MIN_BUSY_HOURS = 20;
export const DEFAULT_HEARTBEAT_TIMEOUT_SEC = 120;

/** Estados con tiempo conectado. OFFLINE no cuenta. */
export const PRODUCTIVE_STATES = ['AVAILABLE', 'BUSY', 'ACW'] as const;
/** Tiempo conectado pero no disponible para atender (shrinkage interno medible). */
export const SHRINKAGE_STATES = ['BREAK', 'LUNCH', 'TRAINING', 'MEETING', 'AWAY'] as const;

// ------------------------------------------------------------------------------------------- Erlang C
/** Probabilidad de espera (Erlang C) con tráfico A (erlangs) y N agentes. Estable numéricamente (vía Erlang B). */
export function erlangC(trafficErlangs: number, agents: number): number {
  if (trafficErlangs <= 0) return 0;
  if (agents <= trafficErlangs) return 1;
  let b = 1;
  for (let k = 1; k <= agents; k += 1) b = (trafficErlangs * b) / (k + trafficErlangs * b);
  return (agents * b) / (agents - trafficErlangs * (1 - b));
}

/** Nivel de servicio: fracción atendida antes de `thresholdSec`. */
export function serviceLevel(trafficErlangs: number, agents: number, ahtSec: number, thresholdSec: number): number {
  if (trafficErlangs <= 0) return 1;
  if (agents <= trafficErlangs) return 0;
  return 1 - erlangC(trafficErlangs, agents) * Math.exp((-(agents - trafficErlangs) * thresholdSec) / ahtSec);
}

/** Espera promedio (ASA) en segundos. */
export function averageSpeedOfAnswer(trafficErlangs: number, agents: number, ahtSec: number): number | null {
  if (trafficErlangs <= 0) return 0;
  if (agents <= trafficErlangs) return null;
  return (erlangC(trafficErlangs, agents) * ahtSec) / (agents - trafficErlangs);
}

export interface ErlangInput { volume: number; intervalSec: number; ahtSec: number; targetPct: number; thresholdSec: number }
export interface ErlangResult { agents: number; trafficErlangs: number; serviceLevel: number; occupancy: number | null; asaSec: number | null }

/** Mínimo de agentes (netos) que cumple el objetivo de nivel de servicio en el intervalo. */
export function requiredAgents(i: ErlangInput, maxAgents = 2000): ErlangResult {
  const a = (i.volume * i.ahtSec) / i.intervalSec;
  const r4 = (x: number) => Math.round(x * 10_000) / 10_000;
  if (a <= 0) return { agents: 0, trafficErlangs: 0, serviceLevel: 1, occupancy: null, asaSec: 0 };
  for (let n = Math.max(1, Math.floor(a) + 1); n <= maxAgents; n += 1) {
    const sl = serviceLevel(a, n, i.ahtSec, i.thresholdSec);
    if (sl >= i.targetPct) {
      const asa = averageSpeedOfAnswer(a, n, i.ahtSec);
      return { agents: n, trafficErlangs: r4(a), serviceLevel: r4(sl), occupancy: r4(a / n), asaSec: asa === null ? null : Math.round(asa * 100) / 100 };
    }
  }
  throw new Error('Tráfico fuera de rango para el cálculo de Erlang');
}

// ------------------------------------------------------------------------------------------- medición
export interface Span { start: number; end: number } // epoch ms

/** Longitud de la unión de intervalos (tiempo con al menos uno activo). */
export function unionLength(spans: Span[]): number {
  const s = spans.filter((x) => x.end > x.start).sort((a, b) => a.start - b.start);
  let total = 0;
  let curS = -Infinity;
  let curE = -Infinity;
  for (const x of s) {
    if (x.start > curE) {
      if (curE > curS) total += curE - curS;
      curS = x.start;
      curE = x.end;
    } else if (x.end > curE) curE = x.end;
  }
  if (curE > curS) total += curE - curS;
  return total;
}

export interface Assignment { userId: string; start: number; end: number }

/**
 * Concurrencia medida: conversaciones simultáneas promedio mientras el asesor atiende
 * = Σ duraciones de asignación / tiempo con ≥ 1 asignación activa (por asesor, luego agregado).
 */
export function measureConcurrency(assignments: Assignment[]) {
  const byUser = new Map<string, Span[]>();
  for (const a of assignments) {
    if (a.end <= a.start) continue;
    byUser.set(a.userId, [...(byUser.get(a.userId) ?? []), { start: a.start, end: a.end }]);
  }
  let sum = 0;
  let busy = 0;
  for (const spans of byUser.values()) {
    sum += spans.reduce((acc, x) => acc + (x.end - x.start), 0);
    busy += unionLength(spans);
  }
  const busyHours = busy / 3_600_000;
  return {
    value: busy > 0 ? Math.round((sum / busy) * 10_000) / 10_000 : null,
    busyHours: Math.round(busyHours * 100) / 100,
    agents: byUser.size,
    reliable: busy > 0 && busyHours >= MIN_BUSY_HOURS,
    minBusyHours: MIN_BUSY_HOURS,
  };
}

export interface PresenceInterval { userId: string; state: string; start: number; end: number }

/** Shrinkage interno medido: tiempo conectado en estados no productivos / tiempo conectado total. */
export function measureShrinkage(intervals: PresenceInterval[]) {
  const byState: Record<string, number> = {};
  let logged = 0;
  let shrink = 0;
  for (const i of intervals) {
    const d = Math.max(0, i.end - i.start);
    if (i.state === 'OFFLINE' || d === 0) continue;
    byState[i.state] = (byState[i.state] ?? 0) + d / 3_600_000;
    logged += d;
    if ((SHRINKAGE_STATES as readonly string[]).includes(i.state)) shrink += d;
  }
  const loggedHours = logged / 3_600_000;
  return {
    pct: logged > 0 ? Math.round((shrink / logged) * 10_000) / 100 : null,
    loggedHours: Math.round(loggedHours * 100) / 100,
    hoursByState: Object.fromEntries(Object.entries(byState).map(([k, v]) => [k, Math.round(v * 100) / 100])),
    agents: new Set(intervals.map((i) => i.userId)).size,
    reliable: logged > 0 && loggedHours >= MIN_LOGGED_HOURS,
    minLoggedHours: MIN_LOGGED_HOURS,
    scope: 'Interno: pausas, almuerzo, formación, reuniones y ausencias dentro del tiempo conectado. No incluye ausentismo ni turnos no presentados.',
  };
}

/** Tiempo de atención medido por asignación (asignado → liberado). */
export function measureHandleTime(assignments: Assignment[]) {
  const d = assignments.map((a) => (a.end - a.start) / 1000).filter((x) => x > 0);
  const mean = d.length ? d.reduce((a, b) => a + b, 0) / d.length : null;
  return {
    valueSec: mean === null ? null : Math.round(mean * 100) / 100,
    sample: d.length,
    reliable: d.length >= MIN_HANDLED,
    minSample: MIN_HANDLED,
    source: 'conversation_assignments (asignado → liberado, medido por el servidor)',
  };
}
