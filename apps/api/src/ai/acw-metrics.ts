/**
 * Fase 9 — utilidades puras del ACW (sin E/S).
 *
 * Percentiles: método "nearest-rank" (el valor observado en la posición ⌈p·n⌉ de la lista ordenada).
 * Se eligió porque siempre devuelve una duración realmente medida y es fácil de reproducir a mano;
 * con n pequeño no interpola valores que nadie observó.
 */
export function nearestRank(sortedAsc: number[], p: number): number | null {
  if (!sortedAsc.length) return null;
  const rank = Math.max(1, Math.ceil(p * sortedAsc.length));
  return sortedAsc[Math.min(rank, sortedAsc.length) - 1];
}

export interface AcwBaseline {
  kpiCode: 'ACW_MEDIAN_SEC' | 'ACW_P90_SEC';
  value: number;
  method: string;
  source: string;
  validFrom: string;
}

export interface AcwComparison {
  kpiCode: AcwBaseline['kpiCode'];
  status: 'SIN_BASELINE' | 'SIN_MEDICIONES' | 'COMPARADO';
  observed: number | null;
  baseline: number | null;
  deltaSec: number | null;
  deltaPct: number | null;
  baselineMethod: string | null;
  baselineSource: string | null;
}

/**
 * Compara lo medido con la línea base declarada. Sin línea base no se afirma ninguna mejora
 * ("SIN_BASELINE"): no se inventa un punto de partida.
 */
export function compareWithBaseline(kpiCode: AcwBaseline['kpiCode'], observed: number | null, baseline: AcwBaseline | null): AcwComparison {
  if (!baseline) {
    return { kpiCode, status: 'SIN_BASELINE', observed, baseline: null, deltaSec: null, deltaPct: null, baselineMethod: null, baselineSource: null };
  }
  if (observed === null) {
    return { kpiCode, status: 'SIN_MEDICIONES', observed, baseline: baseline.value, deltaSec: null, deltaPct: null, baselineMethod: baseline.method, baselineSource: baseline.source };
  }
  const deltaSec = observed - baseline.value;
  const deltaPct = baseline.value > 0 ? Math.round((deltaSec / baseline.value) * 10_000) / 100 : null;
  return { kpiCode, status: 'COMPARADO', observed, baseline: baseline.value, deltaSec, deltaPct, baselineMethod: baseline.method, baselineSource: baseline.source };
}

/**
 * Porcentaje de edición humana sobre el borrador (distancia de Levenshtein / longitud mayor).
 * Textos de hasta 4000 caracteres: memoria O(min(n,m)).
 */
export function editDistancePct(a: string, b: string): number {
  if (a === b) return 0;
  const longest = Math.max(a.length, b.length);
  if (longest === 0) return 0;
  const [s, t] = a.length < b.length ? [a, b] : [b, a];
  let prev = Array.from({ length: s.length + 1 }, (_, i) => i);
  for (let j = 1; j <= t.length; j++) {
    const cur = [j];
    for (let i = 1; i <= s.length; i++) {
      cur[i] = Math.min(prev[i] + 1, cur[i - 1] + 1, prev[i - 1] + (s[i - 1] === t[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return Math.round((prev[prev.length - 1] / longest) * 10_000) / 100;
}
