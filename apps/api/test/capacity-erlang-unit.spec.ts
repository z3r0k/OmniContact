import { describe, expect, it } from 'vitest';
import {
  averageSpeedOfAnswer, erlangC, MIN_BUSY_HOURS, MIN_HANDLED, MIN_LOGGED_HOURS, measureConcurrency, measureHandleTime, measureShrinkage,
  requiredAgents, serviceLevel, unionLength,
} from '../src/wfm/capacity';

/**
 * Fase 10 (ampliación) — unitarias de capacidad y Erlang C.
 * Los valores de referencia se calcularon con una implementación INDEPENDIENTE (fórmula factorial directa con
 * aritmética decimal de 50 dígitos en Python), no con el código bajo prueba. A = 10 erlangs, AHT 180 s y
 * 80/20 es el ejemplo clásico de la literatura: 14 agentes.
 */
const H = 3_600_000;

describe('Fase 10 (ampliación) — Erlang C y capacidad medida', () => {
  it('E-01 Erlang C: probabilidad de espera contra referencia independiente', () => {
    const ref: Array<[number, number]> = [[11, 0.682118], [12, 0.449388], [13, 0.28527], [14, 0.174132], [15, 0.102042]];
    for (const [n, c] of ref) expect(erlangC(10, n)).toBeCloseTo(c, 6);
    expect(erlangC(10, 10)).toBe(1); // N ≤ A: cola inestable, todos esperan
    expect(erlangC(0, 3)).toBe(0);
  });

  it('E-02 nivel de servicio y agentes requeridos contra referencia independiente', () => {
    const sl: Array<[number, number]> = [[11, 0.389614], [12, 0.640158], [13, 0.795595], [14, 0.88835], [15, 0.941453]];
    for (const [n, v] of sl) expect(serviceLevel(10, n, 180, 20)).toBeCloseTo(v, 6);
    // 100 contactos en 30 min con AHT 180 s → A = 10; 80/20 → 14 agentes (13 dan 79,56 %)
    const r = requiredAgents({ volume: 100, intervalSec: 1800, ahtSec: 180, targetPct: 0.8, thresholdSec: 20 });
    expect(r).toMatchObject({ agents: 14, trafficErlangs: 10 });
    expect(r.serviceLevel).toBeCloseTo(0.88835, 4);
    expect(r.occupancy).toBeCloseTo(10 / 14, 4);
    expect(r.asaSec).toBeCloseTo(0.174132 * 180 / 4, 1);
    expect(requiredAgents({ volume: 15, intervalSec: 1800, ahtSec: 300, targetPct: 0.9, thresholdSec: 30 }).agents).toBe(6); // A = 2,5
    expect(requiredAgents({ volume: 281.25, intervalSec: 1800, ahtSec: 240, targetPct: 0.85, thresholdSec: 15 }).agents).toBe(44); // A = 37,5
    expect(requiredAgents({ volume: 0, intervalSec: 1800, ahtSec: 180, targetPct: 0.8, thresholdSec: 20 }).agents).toBe(0);
  });

  it('E-03 propiedades: más agentes → más nivel de servicio, menos espera y menos ocupación', () => {
    let prevSl = -1;
    let prevAsa = Infinity;
    for (let n = 11; n <= 20; n += 1) {
      const s = serviceLevel(10, n, 180, 20);
      const a = averageSpeedOfAnswer(10, n, 180)!;
      expect(s).toBeGreaterThan(prevSl);
      expect(a).toBeLessThan(prevAsa);
      prevSl = s;
      prevAsa = a;
    }
    expect(averageSpeedOfAnswer(10, 10, 180)).toBeNull();
    expect(serviceLevel(10, 9, 180, 20)).toBe(0);
  });

  it('E-04 concurrencia: unión de intervalos, paralelas vs secuenciales y muestra mínima', () => {
    expect(unionLength([{ start: 0, end: 10 }, { start: 5, end: 15 }, { start: 20, end: 30 }])).toBe(25);
    expect(unionLength([{ start: 0, end: 10 }, { start: 2, end: 3 }])).toBe(10);
    // Dos conversaciones a la vez durante 25 h → concurrencia 2, confiable (≥ 20 h atendiendo)
    const paired = Array.from({ length: 25 }, (_, k) => [0, 1].map(() => ({ userId: 'u1', start: k * 2 * H, end: k * 2 * H + H }))).flat();
    expect(measureConcurrency(paired)).toMatchObject({ value: 2, busyHours: 25, agents: 1, reliable: true });
    // Secuenciales → 1; con 10 h no alcanza la muestra mínima
    const seq = Array.from({ length: 10 }, (_, k) => ({ userId: 'u2', start: k * H, end: (k + 1) * H }));
    expect(measureConcurrency(seq)).toMatchObject({ value: 1, busyHours: 10, reliable: false, minBusyHours: MIN_BUSY_HOURS });
    expect(measureConcurrency([])).toMatchObject({ value: null, reliable: false });
  });

  it('E-05 shrinkage interno: estados no productivos / tiempo conectado; OFFLINE no cuenta', () => {
    const iv = [
      { userId: 'u1', state: 'AVAILABLE', start: 0, end: 20 * H },
      { userId: 'u1', state: 'BREAK', start: 20 * H, end: 23 * H },
      { userId: 'u1', state: 'TRAINING', start: 23 * H, end: 25 * H },
      { userId: 'u1', state: 'OFFLINE', start: 25 * H, end: 90 * H },
    ];
    const s = measureShrinkage(iv);
    expect(s.loggedHours).toBe(25);
    expect(s.pct).toBe(20); // 5 h de 25 h
    expect(s.hoursByState).toEqual({ AVAILABLE: 20, BREAK: 3, TRAINING: 2 });
    expect(s.reliable).toBe(true);
    expect(measureShrinkage(iv.slice(0, 1).map((x) => ({ ...x, end: 10 * H })))).toMatchObject({ pct: 0, reliable: false, minLoggedHours: MIN_LOGGED_HOURS });
  });

  it('E-06 tiempo de atención: media de asignaciones cerradas y muestra mínima', () => {
    const a = Array.from({ length: MIN_HANDLED }, (_, k) => ({ userId: 'u', start: k * H, end: k * H + 600_000 }));
    expect(measureHandleTime(a)).toMatchObject({ valueSec: 600, sample: MIN_HANDLED, reliable: true });
    expect(measureHandleTime(a.slice(0, MIN_HANDLED - 1))).toMatchObject({ reliable: false });
    expect(measureHandleTime([])).toMatchObject({ valueSec: null, sample: 0, reliable: false });
  });
});
