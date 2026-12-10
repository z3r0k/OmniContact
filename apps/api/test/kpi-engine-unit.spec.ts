import { describe, expect, it } from 'vitest';
import { KPI_BY_CODE, KPI_CATALOG, definitionHash } from '../src/analytics/kpi-catalog';
import { KpiDefinitionRef, buildAiKpis, buildOpsKpis, buildProcessKpis } from '../src/analytics/kpi-engine';
import { compare } from '../src/analytics/kpi-reconcile';
import { csvCell } from '../src/modules/analytics/analytics.module';

/** Fase 11 — reglas del motor de KPI sin base de datos (entradas sintéticas). */
const def = (code: string, status: 'APPROVED' | 'DRAFT', parameters: Record<string, number> = {}, hash?: string): [string, KpiDefinitionRef] => [code, {
  id: `00000000-0000-0000-0000-${String(code.length).padStart(12, '0')}`, kpi_code: code, version_number: 1, status, owner_role: 'Operaciones',
  parameters, definition_hash: hash ?? definitionHash(KPI_BY_CODE.get(code)!, parameters), effective_from: status === 'APPROVED' ? '2026-01-01' : null,
}];
const find = (list: { code: string }[], code: string) => list.find((k) => k.code === code) as any;

describe('Fase 11 — motor de KPI (unitario)', () => {
  it('U-01 el catálogo declara fórmula, numerador, denominador, ventana, zona, fuente, latencia y dimensiones para cada KPI', () => {
    expect(KPI_CATALOG.length).toBe(29);
    for (const k of KPI_CATALOG) {
      for (const f of ['name', 'objective', 'formula', 'numerator', 'denominator', 'inclusions', 'exclusions', 'observationWindow', 'timezonePolicy',
        'granularity', 'source', 'latency', 'missingDataPolicy'] as const) expect(k[f], `${k.code}.${f}`).toBeTruthy();
      expect(k.dimensions.length, k.code).toBeGreaterThan(0);
      expect(JSON.stringify(k)).not.toMatch(/meta|objetivo de negocio: \d/i); // sin metas fijadas
    }
    expect(new Set(KPI_CATALOG.map((k) => k.code)).size).toBe(KPI_CATALOG.length);
  });

  it('U-02 compuertas: sin definición, borrador con parámetros y sin fuente → NO_DISPONIBLE; nunca 0', () => {
    const row = { received: 10, handled: 4, transfer_num: 1, ab_num: 0, ab_den: 0 };
    let k = buildOpsKpis(row, new Map());
    expect(find(k, 'OPS_RECEIVED')).toMatchObject({ status: 'NO_DISPONIBLE', reason: 'SIN_DEFINICION_REGISTRADA', value: null });
    k = buildOpsKpis(row, new Map([def('OPS_ABANDON_RATE', 'DRAFT', { minQueueWaitSec: 30 }), def('OPS_TRANSFER_RATE', 'DRAFT')]));
    expect(find(k, 'OPS_ABANDON_RATE')).toMatchObject({ status: 'NO_DISPONIBLE', reason: 'SIN_PARAMETROS_APROBADOS' });
    // Sin parámetros: el borrador se calcula y se etiqueta como propuesta
    expect(find(k, 'OPS_TRANSFER_RATE')).toMatchObject({ status: 'CALCULADO', value: 0.25, definition: { status: 'DRAFT' } });
    const ai = buildAiKpis({ interactions: 3 }, undefined, new Map([def('AI_RETRIEVAL_HIT_RATE', 'APPROVED')]), ['AI_RETRIEVAL_HIT_RATE']);
    expect(ai[0]).toMatchObject({ status: 'NO_DISPONIBLE', reason: 'SIN_FUENTE' });
  });

  it('U-03 denominador 0 → SIN_POBLACION (no 0); un conteo 0 sí es real', () => {
    const defs = new Map([def('OPS_RECEIVED', 'APPROVED'), def('OPS_TRANSFER_RATE', 'APPROVED'), def('OPS_AHT_SEC', 'APPROVED'), def('OPS_ACW_P90_SEC', 'APPROVED')]);
    const k = buildOpsKpis(undefined, defs);
    expect(find(k, 'OPS_RECEIVED')).toMatchObject({ status: 'CALCULADO', value: 0 });
    expect(find(k, 'OPS_TRANSFER_RATE')).toMatchObject({ status: 'NO_DISPONIBLE', reason: 'SIN_POBLACION', value: null, denominator: 0 });
    expect(find(k, 'OPS_AHT_SEC')).toMatchObject({ status: 'NO_DISPONIBLE', reason: 'SIN_POBLACION', value: null });
    expect(find(k, 'OPS_ACW_P90_SEC')).toMatchObject({ status: 'NO_DISPONIBLE', value: null });
    const p = buildProcessKpis({ conversationsOpen: 0, pqrsOpen: 2, pqrsWithDue: 0, pqrsOverdue: 0 }, new Map([def('PROC_PQRS_OVERDUE_RATE', 'APPROVED')]));
    expect(find(p, 'PROC_PQRS_OVERDUE_RATE')).toMatchObject({ status: 'NO_DISPONIBLE', reason: 'SIN_POBLACION', quality: { sinVencimiento: 2 } });
  });

  it('U-04 nivel de servicio sin objetivo declarado → SIN_OBJETIVO_DECLARADO', () => {
    const k = buildOpsKpis({ sl_den: 0, sl_num: 0, sl_no_target: 7 }, new Map([def('OPS_SERVICE_LEVEL', 'APPROVED')]), ['OPS_SERVICE_LEVEL']);
    expect(k[0]).toMatchObject({ status: 'NO_DISPONIBLE', reason: 'SIN_OBJETIVO_DECLARADO', quality: { sinObjetivo: 7 } });
  });

  it('U-05 definición desactualizada: si el motor cambia la fórmula, la versión aprobada se marca', () => {
    const fresh = buildOpsKpis({ received: 1 }, new Map([def('OPS_RECEIVED', 'APPROVED')]), ['OPS_RECEIVED']);
    expect(fresh[0].definition!.outdated).toBe(false);
    const stale = buildOpsKpis({ received: 1 }, new Map([def('OPS_RECEIVED', 'APPROVED', {}, 'a'.repeat(64))]), ['OPS_RECEIVED']);
    expect(stale[0].definition!.outdated).toBe(true);
    // Los parámetros forman parte de la huella
    const e = KPI_BY_CODE.get('OPS_FCR_RATE')!;
    expect(definitionHash(e, { recontactWindowHours: 24 })).not.toBe(definitionHash(e, { recontactWindowHours: 48 }));
  });

  it('U-06 la conciliación detecta diferencias de valor, de denominador y de población', () => {
    const defs = new Map([def('OPS_TRANSFER_RATE', 'APPROVED'), def('OPS_RECEIVED', 'APPROVED')]);
    const engine = buildOpsKpis({ received: 10, handled: 4, transfer_num: 1 }, defs, ['OPS_RECEIVED', 'OPS_TRANSFER_RATE']);
    expect(compare(engine, new Map([['OPS_RECEIVED', { num: 10, den: null, value: 10 }], ['OPS_TRANSFER_RATE', { num: 1, den: 4, value: 0.25 }]])).every((i) => i.match)).toBe(true);
    const bad = compare(engine, new Map([['OPS_RECEIVED', { num: 11, den: null, value: 11 }], ['OPS_TRANSFER_RATE', { num: 2, den: 8, value: 0.25 }]]));
    expect(bad.map((i) => i.match)).toEqual([false, false]); // conteo distinto; misma tasa con otra población
    const empty = buildOpsKpis({ handled: 0 }, defs, ['OPS_TRANSFER_RATE']);
    expect(compare(empty, new Map([['OPS_TRANSFER_RATE', { num: 1, den: 3, value: 0.333 }]]))[0].match).toBe(false);
  });

  it('U-07 CSV: celdas con fórmulas se neutralizan y los separadores se escapan', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('+1')).toBe("'+1");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell(-0.5)).toBe('-0.5'); // números negativos no se alteran
    expect(csvCell(null)).toBe('');
  });
});
