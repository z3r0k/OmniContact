import { describe, expect, it } from 'vitest';
import { ACK_WINDOW_MIN, PRIORITY_OF } from '../src/alerts/alerts';
import { detect, DETECTOR_VERSION, fold, RULES, SIGNALS, thresholdFor } from '../src/sentiment/detector';
import { EVAL_SET } from '../src/sentiment/eval-set';
import { evaluateDetector } from '../src/sentiment/evaluate';
import { compareOutcome, detectGaps, rationale } from '../src/training/gaps';
import {
  addDays, backtest, buildSeries, checkThresholds, errorMetrics, forecast, key, predict, slotsOfDay, volumeDrift, workTypeOf,
} from '../src/wfm/forecast';

/**
 * Fase 10 — Pruebas unitarias (sin base de datos) del detector de señales, del motor de baselines y del
 * generador de brechas. Series temporales SINTÉTICAS construidas en la prueba.
 */

// Serie sintética: patrón semanal (L–V alto, sábado medio, domingo bajo) e intradía (08:00–18:00)
function synthVolumes(firstDate: string, days: number, o: { scaleFrom?: string; scale?: number; noise?: boolean; zeroDays?: string[] } = {}) {
  const volumes = new Map<string, number>();
  for (let i = 0; i < days; i++) {
    const d = addDays(firstDate, i);
    if (o.zeroDays?.includes(d)) continue;
    const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
    const dayBase = dow === 0 ? 1 : dow === 6 ? 2 : 4;
    const factor = o.scaleFrom && d >= o.scaleFrom ? (o.scale ?? 1) : 1;
    for (const slot of slotsOfDay(30)) {
      const h = Number(slot.slice(0, 2));
      if (h < 8 || h >= 18) continue;
      const noise = o.noise ? ((i * 7 + h) % 3) - 1 : 0;
      volumes.set(key(d, slot), Math.max(0, Math.round((dayBase + noise) * factor)));
    }
  }
  return volumes;
}

describe('Fase 10 — unidades: sentimiento, WFM y capacitación', () => {
  it('U-01 detector: reglas con posición sobre el texto original, negación, idioma no soportado y texto vacío', () => {
    const text = 'Pésimo servicio, estoy HARTA y es urgente';
    const r = detect(text, 'es-CO');
    expect(r.status).toBe('ANALYZED');
    expect(r.language).toBe('es');
    const fr = r.signals.find((s) => s.signal === 'FRUSTRATION')!;
    const hit = fr.rules.find((x) => x.code === 'ES_FR_CALIFICATIVO')!;
    expect(text.slice(hit.start, hit.end)).toBe('Pésimo'); // las posiciones valen para el texto con tildes
    expect(r.signals.find((s) => s.signal === 'URGENCY')!.score).toBeGreaterThan(0);
    expect(fold('Pésimo ÑANDÚ').length).toBe('Pésimo ÑANDÚ'.length);

    const neg = detect('No es urgente, cuando puedan', 'es');
    const ur = neg.signals.find((s) => s.signal === 'URGENCY')!;
    expect(ur.score).toBe(0);
    expect(ur.rules.every((x) => x.negated)).toBe(true);

    expect(detect('Estou muito chateado', 'pt-BR').status).toBe('UNSUPPORTED_LANGUAGE');
    expect(detect('   ', 'es').status).toBe('EMPTY_TEXT');
    expect(detect('hola', null).status).toBe('UNSUPPORTED_LANGUAGE');
    expect(DETECTOR_VERSION).toMatch(/^SENTIMENT_RULES@1\.0\.0\+[0-9a-f]{12}$/);
  });

  it('U-02 sin inferencias sensibles ni clínicas: solo tres señales operativas y léxico sin términos sensibles', () => {
    expect(SIGNALS).toEqual(['FRUSTRATION', 'URGENCY', 'COMPLAINT_RISK']);
    const forbidden = ['deprim', 'depres', 'ansied', 'anxi', 'suicid', 'enferm', 'diagnos', 'trastorno', 'disorder', 'religi', 'embaraz',
      'pregnan', 'gay', 'lesbi', 'raza', 'race', 'etni', 'ethni', 'politic', 'migrant', 'discapac', 'disab', 'salud mental', 'mental health'];
    for (const rule of RULES) for (const f of forbidden) expect(rule.pattern.source.includes(f), `${rule.code} contiene ${f}`).toBe(false);
    const clinical = detect('Estoy deprimido y con mucha ansiedad por mi diagnóstico', 'es');
    expect(clinical.signals).toEqual([]);
    expect(clinical.label).toBe('NEUTRAL');
  });

  it('U-03 evaluación etiquetada: matriz de confusión exacta, precisión nula sin positivos predichos', () => {
    const mini = [
      { id: 'a', language: 'es' as const, channel: 'WHATSAPP' as const, text: 'Es urgente', labels: ['URGENCY' as const] },
      { id: 'b', language: 'es' as const, channel: 'WHATSAPP' as const, text: 'Hola, buenos días', labels: [] },
      { id: 'c', language: 'es' as const, channel: 'WHATSAPP' as const, text: 'Necesito el certificado ya', labels: ['URGENCY' as const] },
    ];
    const { segments, errors } = evaluateDetector(mini, { default: { URGENCY: 0.4, FRUSTRATION: 0.4, COMPLAINT_RISK: 0.4 } });
    const ur = segments.find((s) => s.language === '*' && s.signal === 'URGENCY')!;
    expect([ur.tp, ur.fp, ur.fn, ur.tn]).toEqual([1, 0, 1, 1]);
    expect(ur.precision).toBe(1);
    expect(ur.recall).toBe(0.5);
    const fr = segments.find((s) => s.language === '*' && s.signal === 'FRUSTRATION')!;
    expect(fr.precision).toBeNull(); // sin predicciones positivas: no se inventa 0 ni 1
    expect(fr.recall).toBeNull(); // sin positivos etiquetados
    expect(errors).toEqual([{ id: 'c', signal: 'URGENCY', kind: 'FN', score: 0 }]);

    // El set sintético completo cubre es/en × 3 canales y produce errores reales (no está ajustado a 100 %)
    const full = evaluateDetector(EVAL_SET, { default: { URGENCY: 0.4, FRUSTRATION: 0.4, COMPLAINT_RISK: 0.4 } });
    expect(new Set(full.segments.filter((s) => s.language !== '*').map((s) => `${s.language}|${s.channel}`)).size).toBe(6);
    expect(full.errors.length).toBeGreaterThan(0);
  });

  it('U-04 umbrales: canal > idioma > defecto; sin umbral para la señal → null (no alerta)', () => {
    const t = { default: { FRUSTRATION: 0.6 }, byLanguage: { en: { FRUSTRATION: 0.7 } }, byChannel: { EMAIL: { FRUSTRATION: 0.8 } } };
    expect(thresholdFor(t, 'FRUSTRATION', 'es', 'WHATSAPP')).toBe(0.6);
    expect(thresholdFor(t, 'FRUSTRATION', 'en', 'WHATSAPP')).toBe(0.7);
    expect(thresholdFor(t, 'FRUSTRATION', 'en', 'EMAIL')).toBe(0.8);
    expect(thresholdFor(t, 'URGENCY', 'es', 'WHATSAPP')).toBeNull();
  });

  it('U-05 series: tipos de trabajo separados, grilla completa con ceros, festivos y huecos sospechosos marcados', () => {
    expect([workTypeOf('TELEPHONY'), workTypeOf('VOICEBOT'), workTypeOf('WEB_CHAT'), workTypeOf('EMAIL'), workTypeOf('WHATSAPP')])
      .toEqual(['VOICE_INBOUND', 'VOICE_INBOUND', 'CHAT_CONCURRENT', 'EMAIL_BACKLOG', 'ASYNC_MESSAGING']);
    expect(slotsOfDay(30)).toHaveLength(48);
    expect(slotsOfDay(15)).toHaveLength(96);
    const s = buildSeries({ intervalMinutes: 30, firstDate: '2026-11-02', lastDate: '2026-11-15',
      volumes: synthVolumes('2026-11-02', 14, { zeroDays: ['2026-11-10'] }), holidays: new Set(['2026-11-09']) });
    expect(s.dates).toHaveLength(14);
    expect(s.value('2026-11-02', '03:00')).toBe(0);
    expect(s.dayFlag.get('2026-11-09')).toBe('HOLIDAY');
    expect(s.dayFlag.get('2026-11-10')).toBe('SUSPECTED_GAP');
  });

  it('U-06 backtesting fuera de muestra: el estacional semanal supera al ingenuo; WAPE, MASE, bias y puntos registrados', () => {
    const s = buildSeries({ intervalMinutes: 30, firstDate: '2026-10-05', lastDate: '2026-11-08',
      volumes: synthVolumes('2026-10-05', 35, { noise: true }), holidays: new Set() });
    const r = backtest(s, { folds: 4, horizonDays: 1, minTrainingDays: 14 });
    expect(r.status).toBe('COMPLETED');
    const by = Object.fromEntries(r.results.map((x) => [x.model, x.metrics]));
    expect(by.NAIVE.wape).toBe(1); // el ingenuo repite el último intervalo (23:30 = 0): no capta la forma del día
    expect(by.SEASONAL_NAIVE_WEEKLY.wape!).toBeLessThan(by.NAIVE.wape!);
    expect(by.SEASONAL_NAIVE_WEEKLY.mase).not.toBeNull();
    expect(by.SEASONAL_NAIVE_WEEKLY.bias).not.toBeNull();
    expect(r.points.filter((p) => p.model === 'NAIVE')).toHaveLength(4 * 48);
    // Ningún punto del backtest usa datos del propio día de prueba o posteriores
    for (const p of r.points.filter((x) => x.model === 'SEASONAL_NAIVE_DAILY' && x.predicted !== null)) {
      const origin = addDays(r.results[0].folds[p.fold - 1].testFrom, 0);
      expect(p.predicted).toBe(s.value(addDays(origin, -1), p.slot));
    }
    expect(r.results.find((x) => x.model === 'SEASONAL_NAIVE_WEEKLY')!.byHourOfDay.length).toBeGreaterThan(0);
    expect(r.best).not.toBeNull();
    expect(r.best).not.toBe('NAIVE');
  });

  it('U-07 historia insuficiente: no hay backtest ni pronóstico inventado', () => {
    const s = buildSeries({ intervalMinutes: 30, firstDate: '2026-11-01', lastDate: '2026-11-10',
      volumes: synthVolumes('2026-11-01', 10), holidays: new Set() });
    const r = backtest(s);
    expect(r.status).toBe('INSUFFICIENT_HISTORY');
    expect(r.insufficiency).toEqual({ availableDays: 10, requiredDays: 18, usableDays: 10 });
    expect(r.results).toEqual([]);
    expect(r.best).toBeNull();
  });

  it('U-08 festivos: se excluyen de las métricas y no sirven de fuente estacional (se usa la semana anterior)', () => {
    const vols = synthVolumes('2026-10-05', 35);
    vols.set(key('2026-11-02', '10:00'), 99); // el lunes festivo tiene un volumen atípico
    const s = buildSeries({ intervalMinutes: 30, firstDate: '2026-10-05', lastDate: '2026-11-08', volumes: vols, holidays: new Set(['2026-11-02']) });
    // Lunes 9-nov: su rezago de 7 días es el festivo → se toma el lunes 26-oct
    expect(predict('SEASONAL_NAIVE_WEEKLY', s, '2026-11-09', '2026-11-09', '10:00')).toBe(s.value('2026-10-26', '10:00'));
    const r = backtest(s, { folds: 7, horizonDays: 1, minTrainingDays: 14 });
    expect(r.excluded.holidayDays).toEqual(['2026-11-02']);
    expect(r.points.filter((p) => p.date === '2026-11-02').every((p) => p.excluded === 'HOLIDAY')).toBe(true);
  });

  it('U-09 cambio de volumen (drift): se detecta y el baseline queda sesgado a la baja', () => {
    const s = buildSeries({ intervalMinutes: 30, firstDate: '2026-10-05', lastDate: '2026-11-15',
      volumes: synthVolumes('2026-10-05', 42, { scaleFrom: '2026-11-09', scale: 2 }), holidays: new Set() });
    const d = volumeDrift(s);
    expect(d.flag).toBe('VOLUME_SHIFT');
    expect(d.ratio).toBe(2);
    const r = backtest(s, { folds: 4, horizonDays: 1, minTrainingDays: 14 });
    expect(r.results.find((x) => x.model === 'SEASONAL_NAIVE_WEEKLY')!.metrics.bias!).toBeLessThan(0);
  });

  it('U-10 datos incompletos: el día sin datos no se evalúa ni se usa como rezago', () => {
    const s = buildSeries({ intervalMinutes: 30, firstDate: '2026-10-05', lastDate: '2026-11-08',
      volumes: synthVolumes('2026-10-05', 35, { zeroDays: ['2026-10-30'] }), holidays: new Set() });
    expect(s.dayFlag.get('2026-10-30')).toBe('SUSPECTED_GAP');
    expect(predict('SEASONAL_NAIVE_WEEKLY', s, '2026-11-06', '2026-11-06', '10:00')).toBe(s.value('2026-10-23', '10:00'));
    const r = backtest(s, { folds: 10, horizonDays: 1, minTrainingDays: 14 });
    expect(r.excluded.suspectedGapDays).toEqual(['2026-10-30']);
    expect(r.points.filter((p) => p.date === '2026-10-30').every((p) => p.excluded === 'SUSPECTED_GAP')).toBe(true);
  });

  it('U-11 métricas exactas e intervalos; pronóstico con P10 ≤ P90 y sin negativos', () => {
    const m = errorMetrics([{ actual: 10, predicted: 12, lower: 9, upper: 13 }, { actual: 20, predicted: 18, lower: 19, upper: 25 }], 4);
    expect(m.wape).toBe(0.1333);
    expect(m.bias).toBe(0);
    expect(m.mae).toBe(2);
    expect(m.mase).toBe(0.5);
    expect(m.intervalCoverage).toBe(1);
    expect(errorMetrics([{ actual: 0, predicted: 1 }], null).wape).toBeNull(); // sin volumen real no hay WAPE
    const s = buildSeries({ intervalMinutes: 30, firstDate: '2026-10-05', lastDate: '2026-11-08',
      volumes: synthVolumes('2026-10-05', 35, { noise: true }), holidays: new Set() });
    const f = forecast(s, 'SEASONAL_NAIVE_WEEKLY', 7, new Set(['2026-11-10']))!;
    expect(f).toHaveLength(7 * 48);
    expect(f.every((p) => p.predicted >= 0 && p.lower !== null && p.upper !== null && p.lower <= p.upper)).toBe(true);
    expect(f.filter((p) => p.holiday)).toHaveLength(48);
  });

  it('U-12 umbrales de aceptación: SIN_UMBRAL_APROBADO, CUMPLE y NO_CUMPLE', () => {
    const m = errorMetrics([{ actual: 10, predicted: 12, lower: 9, upper: 13 }, { actual: 20, predicted: 18, lower: 19, upper: 25 }], 4);
    expect(checkThresholds(m, []).status).toBe('SIN_UMBRAL_APROBADO');
    expect(checkThresholds(m, [{ metric: 'WAPE_MAX', value: 0.2 }, { metric: 'INTERVAL_COVERAGE_MIN', value: 0.8 }]).status).toBe('CUMPLE');
    expect(checkThresholds(m, [{ metric: 'WAPE_MAX', value: 0.1 }]).status).toBe('NO_CUMPLE');
    expect(checkThresholds(m, [{ metric: 'ABS_BIAS_MAX', value: 0.05 }]).checks[0]).toEqual({ metric: 'ABS_BIAS_MAX', threshold: 0.05, value: 0, pass: true });
  });

  it('U-13 brechas: muestra mínima, reaperturas (más es peor), contexto de la organización y validación humana', () => {
    const base = { evidenceIds: ['x'], channelMix: { WHATSAPP: 1 } };
    const { gaps, insufficient } = detectGaps([
      { ...base, userId: 'u1', metric: 'FCR_RATE', key: 'FCR', n: 10, hits: 3, evaluatorTypes: [] },
      { ...base, userId: 'u2', metric: 'FCR_RATE', key: 'FCR', n: 10, hits: 9, evaluatorTypes: [] },
      { ...base, userId: 'u3', metric: 'FCR_RATE', key: 'FCR', n: 2, hits: 0, evaluatorTypes: [] },
      { ...base, userId: 'u1', metric: 'REOPEN_RATE', key: 'REOPEN', n: 10, hits: 4, evaluatorTypes: [] },
      { ...base, userId: 'u1', metric: 'QA_CRITERION_PASS_RATE', key: 'SALUDO', n: 6, hits: 2, evaluatorTypes: ['AI_AUTOMATED'] },
    ], { qaPassRateMin: 0.8, fcrRateMin: 0.6, reopenRateMax: 0.2, minSample: 5, windowDays: 30 });
    expect(gaps.map((g) => `${g.userId}:${g.metric}`).sort()).toEqual(['u1:FCR_RATE', 'u1:QA_CRITERION_PASS_RATE', 'u1:REOPEN_RATE']);
    expect(insufficient).toEqual([{ userId: 'u3', metric: 'FCR_RATE', key: 'FCR', n: 2 }]);
    const fcr = gaps.find((g) => g.metric === 'FCR_RATE')!;
    expect(fcr.value).toBe(0.3);
    expect(fcr.tenantRate).toBe(0.5455); // (3 + 9 + 0) / 22
    expect(gaps.find((g) => g.metric === 'QA_CRITERION_PASS_RATE')!.requiresHumanValidation).toBe(true);
    const text = rationale(fcr, 'Resolución', 'Microcurso FCR', 30);
    expect(text).toContain('30.0 % sobre 10 casos');
    expect(text).toContain('no una evaluación de desempeño');
  });

  it('U-14 resultado posterior comparable: ventana abierta, muestra insuficiente y medición con dirección correcta', () => {
    expect(compareOutcome({ metric: 'FCR_RATE', baseline: { value: 0.3, n: 10 }, post: null, minSample: 5, windowClosed: false }).status).toBe('WINDOW_OPEN');
    expect(compareOutcome({ metric: 'FCR_RATE', baseline: { value: 0.3, n: 10 }, post: { n: 3, hits: 3 }, minSample: 5, windowClosed: true }).status)
      .toBe('INSUFFICIENT_SAMPLE');
    const fcr = compareOutcome({ metric: 'FCR_RATE', baseline: { value: 0.3, n: 10 }, post: { n: 6, hits: 5 }, minSample: 5, windowClosed: true });
    expect(fcr).toEqual({ status: 'MEASURED', post: { value: 0.8333, n: 6 }, delta: 0.5333, improved: true });
    const reopen = compareOutcome({ metric: 'REOPEN_RATE', baseline: { value: 0.4, n: 10 }, post: { n: 10, hits: 1 }, minSample: 5, windowClosed: true });
    expect(reopen.improved).toBe(true); // bajar reaperturas es mejorar
  });

  it('U-15 alertas: plazo de reconocimiento y prioridad crecen con la severidad', () => {
    expect(ACK_WINDOW_MIN.CRITICAL).toBeLessThan(ACK_WINDOW_MIN.HIGH);
    expect(ACK_WINDOW_MIN.HIGH).toBeLessThan(ACK_WINDOW_MIN.MEDIUM);
    expect([PRIORITY_OF.CRITICAL, PRIORITY_OF.HIGH, PRIORITY_OF.MEDIUM, PRIORITY_OF.LOW]).toEqual([1, 2, 3, 4]);
  });
});
