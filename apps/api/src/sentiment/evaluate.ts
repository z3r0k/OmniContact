import { detect, SIGNALS, SignalCode, ThresholdSet, thresholdFor } from './detector';
import type { LabeledSample } from './eval-set';

export interface Confusion { tp: number; fp: number; fn: number; tn: number }
export interface SegmentMetrics extends Confusion {
  language: string;
  channel: string;
  signal: SignalCode;
  n: number;
  positives: number;
  /** null cuando no hay predicciones positivas (no se inventa 0 ni 1). */
  precision: number | null;
  /** null cuando el segmento no tiene positivos etiquetados. */
  recall: number | null;
  f1: number | null;
}

const ratio = (a: number, b: number) => (b === 0 ? null : Math.round((a / b) * 10_000) / 10_000);

export function summarize(c: Confusion): { precision: number | null; recall: number | null; f1: number | null } {
  const precision = ratio(c.tp, c.tp + c.fp);
  const recall = ratio(c.tp, c.tp + c.fn);
  const f1 = precision === null || recall === null || precision + recall === 0 ? null
    : Math.round(((2 * precision * recall) / (precision + recall)) * 10_000) / 10_000;
  return { precision, recall, f1 };
}

/**
 * Evalúa el detector sobre un set etiquetado con los umbrales dados: matriz de confusión, precisión,
 * recall y F1 por idioma × canal × señal, más los totales por señal (language = channel = '*').
 * También devuelve los ids de errores para revisión humana (sin texto).
 */
export function evaluateDetector(samples: LabeledSample[], thresholds: ThresholdSet) {
  const cells = new Map<string, Confusion & { language: string; channel: string; signal: SignalCode }>();
  const errors: Array<{ id: string; signal: SignalCode; kind: 'FP' | 'FN'; score: number }> = [];
  const bump = (language: string, channel: string, signal: SignalCode, k: keyof Confusion) => {
    const key = `${language}|${channel}|${signal}`;
    const c = cells.get(key) ?? { language, channel, signal, tp: 0, fp: 0, fn: 0, tn: 0 };
    c[k] += 1;
    cells.set(key, c);
  };
  for (const sample of samples) {
    const res = detect(sample.text, sample.language);
    for (const signal of SIGNALS) {
      const thr = thresholdFor(thresholds, signal, sample.language, sample.channel);
      const score = res.signals.find((x) => x.signal === signal)?.score ?? 0;
      const predicted = thr !== null && score >= thr;
      const actual = sample.labels.includes(signal);
      const k: keyof Confusion = predicted ? (actual ? 'tp' : 'fp') : actual ? 'fn' : 'tn';
      bump(sample.language, sample.channel, signal, k);
      bump('*', '*', signal, k);
      if (k === 'fp' || k === 'fn') errors.push({ id: sample.id, signal, kind: k === 'fp' ? 'FP' : 'FN', score });
    }
  }
  const segments: SegmentMetrics[] = [...cells.values()].map((c) => ({
    ...c, n: c.tp + c.fp + c.fn + c.tn, positives: c.tp + c.fn, ...summarize(c),
  })).sort((a, b) => `${a.language}${a.channel}${a.signal}`.localeCompare(`${b.language}${b.channel}${b.signal}`));
  return { segments, errors };
}
