/**
 * Fase 10 — Brechas de desempeño → recomendaciones de capacitación explicables (Blueprint §11.3).
 *
 *  - Señales: tasa de aprobación por criterio QA, FCR y reaperturas, en una ventana declarada.
 *  - Umbrales y muestra mínima los fija quien genera (formación/QA); se guardan en la evidencia.
 *  - Por debajo de la muestra mínima no hay recomendación: se informa INSUFFICIENT_SAMPLE.
 *  - Cada recomendación lleva la evidencia (ids, n, valor, umbral, tasa de la organización, canales).
 *  - Si la evidencia viene de evaluaciones automáticas (IA/reglas), se marca para validación humana.
 *  - NUNCA produce decisiones laborales ni disciplinarias: solo propone formación, que un formador
 *    aprueba o descarta.
 */
export const GENERATOR_VERSION = 'TRAINING_GAPS@1.0.0';

export type GapMetric = 'QA_CRITERION_PASS_RATE' | 'FCR_RATE' | 'REOPEN_RATE';
export const TRIGGER_SOURCE: Record<GapMetric, 'QA_GAP' | 'FCR_GAP' | 'REOPEN_PATTERN'> = {
  QA_CRITERION_PASS_RATE: 'QA_GAP', FCR_RATE: 'FCR_GAP', REOPEN_RATE: 'REOPEN_PATTERN',
};
/** En reaperturas, más es peor. */
export const LOWER_IS_BETTER: Record<GapMetric, boolean> = { QA_CRITERION_PASS_RATE: false, FCR_RATE: false, REOPEN_RATE: true };

export interface GapThresholds {
  qaPassRateMin: number;
  fcrRateMin: number;
  reopenRateMax: number;
  minSample: number;
  windowDays: number;
}

export interface AgentMetric {
  userId: string;
  metric: GapMetric;
  /** Código de criterio QA, o 'FCR' / 'REOPEN'. */
  key: string;
  n: number;
  hits: number;
  evidenceIds: string[];
  evaluatorTypes: string[];
  channelMix: Record<string, number>;
}

export interface Gap extends AgentMetric {
  value: number;
  threshold: number;
  tenantRate: number | null;
  requiresHumanValidation: boolean;
}

const r4 = (x: number) => Math.round(x * 10_000) / 10_000;
export const rateOf = (m: { n: number; hits: number }) => (m.n > 0 ? r4(m.hits / m.n) : null);

export function thresholdFor(metric: GapMetric, t: GapThresholds): number {
  return metric === 'QA_CRITERION_PASS_RATE' ? t.qaPassRateMin : metric === 'FCR_RATE' ? t.fcrRateMin : t.reopenRateMax;
}

export function detectGaps(metrics: AgentMetric[], t: GapThresholds) {
  // Tasa de la organización por métrica/clave: contexto para no juzgar a una persona en aislado
  const pooled = new Map<string, { n: number; hits: number }>();
  for (const m of metrics) {
    const k = `${m.metric}|${m.key}`;
    const p = pooled.get(k) ?? { n: 0, hits: 0 };
    pooled.set(k, { n: p.n + m.n, hits: p.hits + m.hits });
  }
  const gaps: Gap[] = [];
  const insufficient: Array<{ userId: string; metric: GapMetric; key: string; n: number }> = [];
  for (const m of metrics) {
    if (m.n < t.minSample) { insufficient.push({ userId: m.userId, metric: m.metric, key: m.key, n: m.n }); continue; }
    const value = rateOf(m)!;
    const threshold = thresholdFor(m.metric, t);
    const isGap = LOWER_IS_BETTER[m.metric] ? value > threshold : value < threshold;
    if (!isGap) continue;
    gaps.push({
      ...m, value, threshold, tenantRate: rateOf(pooled.get(`${m.metric}|${m.key}`)!),
      requiresHumanValidation: m.evaluatorTypes.some((x) => x !== 'HUMAN_QA' && x !== 'CALIBRATION_PANEL'),
    });
  }
  return { gaps, insufficient };
}

const pct = (x: number | null) => (x === null ? 'sin dato' : `${(x * 100).toFixed(1)} %`);

/** Explicación legible y verificable (solo cifras de la evidencia, sin juicios sobre la persona). */
export function rationale(g: Gap, competencyName: string, moduleTitle: string, windowDays: number): string {
  const what = g.metric === 'QA_CRITERION_PASS_RATE' ? `cumplimiento del criterio QA ${g.key}`
    : g.metric === 'FCR_RATE' ? 'resolución en el primer contacto (FCR)' : 'tasa de reapertura';
  const cmp = LOWER_IS_BETTER[g.metric] ? 'por encima del máximo' : 'por debajo del mínimo';
  return `En los últimos ${windowDays} días, ${what}: ${pct(g.value)} sobre ${g.n} casos, ${cmp} declarado (${pct(g.threshold)}). `
    + `Referencia de la organización: ${pct(g.tenantRate)}. Se sugiere «${moduleTitle}» (competencia ${competencyName}). `
    + (g.requiresHumanValidation ? 'La evidencia incluye evaluaciones automáticas: requiere validación humana antes de asignar. ' : '')
    + 'Es una sugerencia de formación, no una evaluación de desempeño ni base de decisiones laborales.';
}

export interface OutcomeInput {
  metric: GapMetric;
  baseline: { value: number; n: number };
  post: { n: number; hits: number } | null;
  minSample: number;
  windowClosed: boolean;
}

/** Medición posterior comparable: misma métrica, misma definición y misma duración de ventana. */
export function compareOutcome(o: OutcomeInput) {
  if (!o.windowClosed) return { status: 'WINDOW_OPEN' as const, post: null, delta: null, improved: null };
  if (!o.post || o.post.n < o.minSample) {
    return { status: 'INSUFFICIENT_SAMPLE' as const, post: o.post ? { value: rateOf(o.post), n: o.post.n } : null, delta: null, improved: null };
  }
  const value = rateOf(o.post)!;
  const delta = r4(value - o.baseline.value);
  return { status: 'MEASURED' as const, post: { value, n: o.post.n }, delta,
    improved: delta === 0 ? null : LOWER_IS_BETTER[o.metric] ? delta < 0 : delta > 0 };
}
