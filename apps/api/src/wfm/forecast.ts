/**
 * Fase 10 — Motor de pronóstico de demanda con BASELINES (Blueprint §11.1–11.2).
 *
 * Alcance aprobado: solo baselines (ingenuo, estacional diario, estacional semanal y media estacional
 * de 4 semanas). Sin modelos avanzados hasta que exista histórico real que los justifique.
 *
 *  - La serie está en HORA LOCAL del tenant (reloj de pared): las claves son 'YYYY-MM-DD HH:MM'.
 *    Así un rezago de 1 o 7 días compara la misma franja local aunque cambie el horario de verano.
 *  - Festivos y días con hueco sospechoso (0 en un día que normalmente tiene volumen) no se usan como
 *    fuente de un rezago estacional y se EXCLUYEN de las métricas (se informan aparte).
 *  - Backtesting de origen móvil: cada pliegue entrena con todo lo anterior a su día de prueba.
 *  - Métricas: WAPE, MASE (escala: estacional semanal en muestra), bias, MAE, cobertura del intervalo.
 *  - Intervalos empíricos P10–P90 a partir de residuos dentro de la muestra (nominal 80 %).
 *  - No promete precisión: los umbrales de aceptación los declara WFM/Operaciones.
 */
export const ENGINE_VERSION = 'WFM_BASELINES@1.0.0';

export type WorkType = 'VOICE_INBOUND' | 'CHAT_CONCURRENT' | 'EMAIL_BACKLOG' | 'ASYNC_MESSAGING';
export type ModelCode = 'NAIVE' | 'SEASONAL_NAIVE_DAILY' | 'SEASONAL_NAIVE_WEEKLY' | 'SEASONAL_MEAN_4W';
export const MODELS: ModelCode[] = ['NAIVE', 'SEASONAL_NAIVE_DAILY', 'SEASONAL_NAIVE_WEEKLY', 'SEASONAL_MEAN_4W'];
export const REFERENCE_MODEL: ModelCode = 'SEASONAL_NAIVE_WEEKLY';
export const MODEL_FAMILY: Record<ModelCode, 'NAIVE' | 'SEASONAL_NAIVE' | 'SEASONAL_MEAN'> = {
  NAIVE: 'NAIVE', SEASONAL_NAIVE_DAILY: 'SEASONAL_NAIVE', SEASONAL_NAIVE_WEEKLY: 'SEASONAL_NAIVE', SEASONAL_MEAN_4W: 'SEASONAL_MEAN',
};

/** Separación del Blueprint §11.1: llamadas, chats concurrentes, correo/backlog y mensajería asíncrona. */
export function workTypeOf(channel: string): WorkType {
  if (channel === 'TELEPHONY' || channel === 'VOICEBOT') return 'VOICE_INBOUND';
  if (channel === 'WEB_CHAT') return 'CHAT_CONCURRENT';
  if (channel === 'EMAIL') return 'EMAIL_BACKLOG';
  return 'ASYNC_MESSAGING';
}

// ------------------------------------------------------------------------------- fechas locales
const DAY_MS = 86_400_000;
export const addDays = (date: string, n: number): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
export const dayDiff = (a: string, b: string): number => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY_MS);
export function slotsOfDay(intervalMinutes: number): string[] {
  const out: string[] = [];
  for (let m = 0; m < 1440; m += intervalMinutes) out.push(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
  return out;
}
export const key = (date: string, slot: string) => `${date} ${slot}`;

export interface SeriesInput {
  intervalMinutes: number;
  /** Primer y último día local COMPLETOS del histórico (inclusive). */
  firstDate: string;
  lastDate: string;
  /** Volumen por clave local; lo que falta en la grilla es 0 (no hubo llegadas). */
  volumes: Map<string, number>;
  holidays: Set<string>;
}

export interface Series {
  intervalMinutes: number;
  dates: string[];
  slots: string[];
  value: (date: string, slot: string) => number;
  /** Motivo por el que un día no sirve de fuente ni se evalúa: HOLIDAY o SUSPECTED_GAP. */
  dayFlag: Map<string, 'HOLIDAY' | 'SUSPECTED_GAP'>;
  dailyTotals: Map<string, number>;
}

/**
 * Construye la grilla completa y marca días problemáticos. Un día con 0 llegadas se marca como hueco
 * sospechoso si la mediana diaria del histórico es ≥ `gapMinMedian` (no se puede distinguir una caída
 * de la ingesta de un cierre real: se excluye y se informa).
 */
export function buildSeries(input: SeriesInput, gapMinMedian = 10): Series {
  const slots = slotsOfDay(input.intervalMinutes);
  const dates: string[] = [];
  for (let d = input.firstDate; d <= input.lastDate; d = addDays(d, 1)) dates.push(d);
  const dailyTotals = new Map<string, number>();
  for (const d of dates) dailyTotals.set(d, slots.reduce((acc, s) => acc + (input.volumes.get(key(d, s)) ?? 0), 0));
  const sorted = [...dailyTotals.values()].sort((a, b) => a - b);
  const median = sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : 0;
  const dayFlag = new Map<string, 'HOLIDAY' | 'SUSPECTED_GAP'>();
  for (const d of dates) {
    if (input.holidays.has(d)) dayFlag.set(d, 'HOLIDAY');
    else if (dailyTotals.get(d) === 0 && median >= gapMinMedian) dayFlag.set(d, 'SUSPECTED_GAP');
  }
  return { intervalMinutes: input.intervalMinutes, dates, slots, value: (d, s) => input.volumes.get(key(d, s)) ?? 0, dayFlag, dailyTotals };
}

// ------------------------------------------------------------------------------- modelos
const usable = (s: Series, d: string) => !s.dayFlag.has(d) && s.dailyTotals.has(d);

/**
 * Predicción para (fecha, franja) usando SOLO días anteriores a `originDate` (fuera de muestra).
 * null = el modelo no tiene datos suficientes para esa franja.
 */
export function predict(model: ModelCode, s: Series, originDate: string, date: string, slot: string): number | null {
  switch (model) {
    case 'NAIVE': {
      // Último intervalo observado antes del origen (pronóstico plano)
      for (let d = addDays(originDate, -1); dayDiff(originDate, d) <= 14; d = addDays(d, -1)) {
        if (!usable(s, d)) continue;
        return s.value(d, s.slots[s.slots.length - 1]);
      }
      return null;
    }
    case 'SEASONAL_NAIVE_DAILY': {
      for (let d = addDays(date, -1), tries = 0; tries < 14; d = addDays(d, -1), tries++) {
        if (d >= originDate || !usable(s, d)) continue;
        return s.value(d, slot);
      }
      return null;
    }
    case 'SEASONAL_NAIVE_WEEKLY': {
      for (let d = addDays(date, -7), tries = 0; tries < 4; d = addDays(d, -7), tries++) {
        if (d >= originDate || !usable(s, d)) continue;
        return s.value(d, slot);
      }
      return null;
    }
    case 'SEASONAL_MEAN_4W': {
      const vals: number[] = [];
      for (let d = addDays(date, -7), tries = 0; tries < 8 && vals.length < 4; d = addDays(d, -7), tries++) {
        if (d >= originDate || !usable(s, d)) continue;
        vals.push(s.value(d, slot));
      }
      return vals.length >= 2 ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    }
  }
}

/** Residuos (real − predicho) dentro de la muestra: cada día de entrenamiento con origen en ese día. */
export function inSampleResiduals(model: ModelCode, s: Series, beforeDate: string): number[] {
  const out: number[] = [];
  for (const d of s.dates) {
    if (d >= beforeDate || !usable(s, d)) continue;
    for (const slot of s.slots) {
      const p = predict(model, s, d, d, slot);
      if (p !== null) out.push(s.value(d, slot) - p);
    }
  }
  return out;
}

export function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** Escala del MASE: error absoluto medio del estacional semanal (o diario si no hay 2 semanas) en muestra. */
export function maseScale(s: Series, beforeDate: string): { scale: number | null; basis: ModelCode } {
  for (const basis of ['SEASONAL_NAIVE_WEEKLY', 'SEASONAL_NAIVE_DAILY'] as ModelCode[]) {
    const res = inSampleResiduals(basis, s, beforeDate);
    if (res.length >= s.slots.length) {
      const mae = res.reduce((a, r) => a + Math.abs(r), 0) / res.length;
      return { scale: mae > 0 ? mae : null, basis };
    }
  }
  return { scale: null, basis: 'SEASONAL_NAIVE_WEEKLY' };
}

// ------------------------------------------------------------------------------- métricas
export interface ErrorMetrics {
  n: number;
  totalActual: number;
  totalPredicted: number;
  wape: number | null;
  mase: number | null;
  bias: number | null;
  mae: number | null;
  intervalCoverage: number | null;
}
const r4 = (x: number) => Math.round(x * 10_000) / 10_000;

export function errorMetrics(points: Array<{ actual: number; predicted: number; lower?: number | null; upper?: number | null }>, scale: number | null): ErrorMetrics {
  const n = points.length;
  const totalActual = points.reduce((a, p) => a + p.actual, 0);
  const totalPredicted = points.reduce((a, p) => a + p.predicted, 0);
  const absErr = points.reduce((a, p) => a + Math.abs(p.actual - p.predicted), 0);
  const withInterval = points.filter((p) => p.lower != null && p.upper != null);
  const covered = withInterval.filter((p) => p.actual >= p.lower! && p.actual <= p.upper!).length;
  const mae = n ? absErr / n : null;
  return {
    n, totalActual: r4(totalActual), totalPredicted: r4(totalPredicted),
    wape: totalActual > 0 ? r4(absErr / totalActual) : null,
    mase: mae !== null && scale ? r4(mae / scale) : null,
    bias: totalActual > 0 ? r4((totalPredicted - totalActual) / totalActual) : null,
    mae: mae === null ? null : r4(mae),
    intervalCoverage: withInterval.length ? r4(covered / withInterval.length) : null,
  };
}

// ------------------------------------------------------------------------------- backtesting
export interface BacktestOptions { folds: number; horizonDays: number; minTrainingDays: number }
export const DEFAULT_BACKTEST: BacktestOptions = { folds: 4, horizonDays: 1, minTrainingDays: 14 };

export interface BacktestPoint {
  model: ModelCode; fold: number; date: string; slot: string; actual: number;
  predicted: number | null; lower: number | null; upper: number | null; excluded: string | null;
}
export interface ModelResult {
  model: ModelCode;
  metrics: ErrorMetrics;
  folds: Array<{ fold: number; testFrom: string; testTo: string } & ErrorMetrics>;
  byHourOfDay: Array<{ hour: number } & ErrorMetrics>;
  missingPredictions: number;
}
export interface BacktestResult {
  status: 'COMPLETED' | 'INSUFFICIENT_HISTORY';
  insufficiency: { availableDays: number; requiredDays: number; usableDays: number } | null;
  results: ModelResult[];
  points: BacktestPoint[];
  reference: ModelCode;
  best: ModelCode | null;
  bestBeatsReference: boolean | null;
  excluded: { holidayDays: string[]; suspectedGapDays: string[] };
  maseBasis: ModelCode;
}

export function backtest(s: Series, opts: BacktestOptions = DEFAULT_BACKTEST): BacktestResult {
  const usableDays = s.dates.filter((d) => usable(s, d)).length;
  const requiredDays = opts.minTrainingDays + opts.folds * opts.horizonDays;
  const excluded = {
    holidayDays: [...s.dayFlag].filter(([, f]) => f === 'HOLIDAY').map(([d]) => d),
    suspectedGapDays: [...s.dayFlag].filter(([, f]) => f === 'SUSPECTED_GAP').map(([d]) => d),
  };
  const base = { results: [], points: [], reference: REFERENCE_MODEL, best: null, bestBeatsReference: null, excluded };
  const trainingUsable = s.dates.slice(0, Math.max(0, s.dates.length - opts.folds * opts.horizonDays)).filter((d) => usable(s, d)).length;
  if (s.dates.length < requiredDays || trainingUsable < opts.minTrainingDays) {
    return { ...base, status: 'INSUFFICIENT_HISTORY', insufficiency: { availableDays: s.dates.length, requiredDays, usableDays }, maseBasis: REFERENCE_MODEL };
  }
  const firstTest = s.dates.length - opts.folds * opts.horizonDays;
  const { scale, basis } = maseScale(s, s.dates[firstTest]);
  const points: BacktestPoint[] = [];
  const results: ModelResult[] = [];
  for (const model of MODELS) {
    const scored: Array<{ actual: number; predicted: number; lower: number | null; upper: number | null; fold: number; hour: number }> = [];
    let missing = 0;
    const foldInfo: Array<{ fold: number; testFrom: string; testTo: string }> = [];
    for (let f = 0; f < opts.folds; f++) {
      const origin = s.dates[firstTest + f * opts.horizonDays];
      const testDates = s.dates.slice(firstTest + f * opts.horizonDays, firstTest + (f + 1) * opts.horizonDays);
      foldInfo.push({ fold: f + 1, testFrom: testDates[0], testTo: testDates[testDates.length - 1] });
      const res = inSampleResiduals(model, s, origin).sort((a, b) => a - b);
      const q10 = quantile(res, 0.1);
      const q90 = quantile(res, 0.9);
      for (const d of testDates) {
        for (const slot of s.slots) {
          const actual = s.value(d, slot);
          const p = predict(model, s, origin, d, slot);
          const lower = p === null || !res.length ? null : Math.max(0, p + q10);
          const upper = p === null || !res.length ? null : Math.max(0, p + q90);
          const excl = s.dayFlag.get(d) ?? (p === null ? 'NO_PREDICTION' : null);
          points.push({ model, fold: f + 1, date: d, slot, actual, predicted: p, lower, upper, excluded: excl });
          if (excl) { if (p === null) missing += 1; continue; }
          scored.push({ actual, predicted: p!, lower, upper, fold: f + 1, hour: Number(slot.slice(0, 2)) });
        }
      }
    }
    const byHour = new Map<number, typeof scored>();
    for (const p of scored) byHour.set(p.hour, [...(byHour.get(p.hour) ?? []), p]);
    results.push({
      model,
      metrics: errorMetrics(scored, scale),
      folds: foldInfo.map((fi) => ({ ...fi, ...errorMetrics(scored.filter((p) => p.fold === fi.fold), scale) })),
      byHourOfDay: [...byHour.entries()].sort((a, b) => a[0] - b[0]).map(([hour, pts]) => ({ hour, ...errorMetrics(pts, scale) })),
      missingPredictions: missing,
    });
  }
  const ranked = results.filter((x) => x.metrics.wape !== null && x.missingPredictions === 0)
    .sort((a, b) => a.metrics.wape! - b.metrics.wape!);
  const best = ranked[0]?.model ?? null;
  const ref = results.find((x) => x.model === REFERENCE_MODEL)?.metrics.wape ?? null;
  const bestWape = ranked[0]?.metrics.wape ?? null;
  return {
    status: 'COMPLETED', insufficiency: null, results, points, reference: REFERENCE_MODEL, best,
    bestBeatsReference: best === null || ref === null || bestWape === null ? null : best === REFERENCE_MODEL ? false : bestWape < ref,
    excluded, maseBasis: basis,
  };
}

// ------------------------------------------------------------------------------- pronóstico
export interface ForecastPoint { date: string; slot: string; predicted: number; lower: number | null; upper: number | null; holiday: boolean }

/** Pronóstico de `horizonDays` días locales tras el histórico, con el modelo elegido e intervalos P10–P90. */
export function forecast(s: Series, model: ModelCode, horizonDays: number, holidays: Set<string>): ForecastPoint[] | null {
  const origin = addDays(s.dates[s.dates.length - 1], 1);
  const res = inSampleResiduals(model, s, origin).sort((a, b) => a - b);
  const q10 = quantile(res, 0.1);
  const q90 = quantile(res, 0.9);
  const out: ForecastPoint[] = [];
  for (let k = 0; k < horizonDays; k++) {
    const d = addDays(origin, k);
    for (const slot of s.slots) {
      const p = predict(model, s, origin, d, slot);
      if (p === null) return null;
      out.push({ date: d, slot, predicted: Math.max(0, Math.round(p * 100) / 100),
        lower: res.length ? Math.max(0, Math.round((p + q10) * 100) / 100) : null,
        upper: res.length ? Math.max(0, Math.round((p + q90) * 100) / 100) : null, holiday: holidays.has(d) });
    }
  }
  return out;
}

/** Drift de volumen: media diaria de los últimos 7 días útiles frente a los 28 anteriores. */
export function volumeDrift(s: Series): { recentMean: number | null; priorMean: number | null; ratio: number | null; flag: 'VOLUME_SHIFT' | 'STABLE' | 'INSUFFICIENT' } {
  const days = s.dates.filter((d) => usable(s, d));
  if (days.length < 14) return { recentMean: null, priorMean: null, ratio: null, flag: 'INSUFFICIENT' };
  const mean = (ds: string[]) => ds.reduce((a, d) => a + (s.dailyTotals.get(d) ?? 0), 0) / ds.length;
  const recent = days.slice(-7);
  const prior = days.slice(-35, -7);
  const rm = mean(recent);
  const pm = mean(prior);
  const ratio = pm > 0 ? r4(rm / pm) : null;
  return { recentMean: r4(rm), priorMean: r4(pm), ratio, flag: ratio !== null && Math.abs(ratio - 1) > 0.3 ? 'VOLUME_SHIFT' : 'STABLE' };
}

/** Comparación del mejor modelo contra umbrales declarados (sin umbral → SIN_UMBRAL_APROBADO). */
export function checkThresholds(m: ErrorMetrics | null, thresholds: Array<{ metric: string; value: number }>) {
  if (!thresholds.length) return { status: 'SIN_UMBRAL_APROBADO' as const, checks: [] };
  if (!m) return { status: 'SIN_RESULTADO' as const, checks: [] };
  const checks = thresholds.map((t) => {
    const v = t.metric === 'WAPE_MAX' ? m.wape : t.metric === 'MASE_MAX' ? m.mase
      : t.metric === 'ABS_BIAS_MAX' ? (m.bias === null ? null : Math.abs(m.bias)) : m.intervalCoverage;
    const pass = v === null ? null : t.metric === 'INTERVAL_COVERAGE_MIN' ? v >= t.value : v <= t.value;
    return { metric: t.metric, threshold: t.value, value: v, pass };
  });
  const status = checks.some((c) => c.pass === false) ? 'NO_CUMPLE' as const
    : checks.some((c) => c.pass === null) ? 'INDETERMINADO' as const : 'CUMPLE' as const;
  return { status, checks };
}
