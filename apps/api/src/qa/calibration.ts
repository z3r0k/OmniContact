import { PoolClient } from 'pg';
import { RULES_ENGINE, SemanticEngine, evaluateInteraction, precheck } from './evaluator';
import { loadEvidence, loadScorecardVersion } from './evidence';

export interface CalibrationRunSummary {
  id: string;
  engineCode: string;
  engineVersion: string;
  interactionsCompared: number;
  criteriaCompared: number;
  agreements: number;
  notEvaluated: number;
  agreementRate: number | null;
  critical: number;
  major: number;
  minor: number;
}

/**
 * Calibración humano vs evaluador (Blueprint §10.4): ejecuta el evaluador sobre las
 * interacciones del dataset de referencia y compara, criterio por criterio, con las etiquetas
 * activas de los especialistas. Registra cada desacuerdo con su severidad:
 *  - CRITICAL: desacuerdo en un criterio de error crítico;
 *  - MAJOR: el evaluador aprobó lo que el especialista reprobó (falla omitida);
 *  - MINOR: el resto.
 * Lo que el evaluador no pudo evaluar no cuenta como acuerdo ni como desacuerdo (not_evaluated).
 * La ejecución no calibra nada por sí sola: alguien distinto a quien diseñó la rúbrica debe
 * aceptarla (qa.guard_calibration_run).
 */
export async function runCalibration(
  client: PoolClient,
  tenantId: string,
  actorId: string,
  scorecardVersionId: string,
  referenceSetId: string,
  semantic: SemanticEngine | null,
): Promise<CalibrationRunSummary> {
  const sc = await loadScorecardVersion(client, scorecardVersionId);
  if (!sc) throw new CalibrationError('Versión de scorecard no encontrada', 404);
  const set = (await client.query<{ scorecard_id: string }>(
    `SELECT scorecard_id FROM qa.qa_reference_sets WHERE id = $1`, [referenceSetId])).rows[0];
  if (!set) throw new CalibrationError('Dataset de referencia no encontrado', 404);
  if (set.scorecard_id !== sc.scorecardId) throw new CalibrationError('El dataset pertenece a otro scorecard', 409);

  const labels = (await client.query<{ conversation_id: string; criterion_code: string; expected_result: string; labeled_by: string }>(
    `SELECT conversation_id, criterion_code, expected_result, labeled_by
       FROM qa.qa_reference_labels WHERE reference_set_id = $1 AND is_active ORDER BY conversation_id, criterion_code`,
    [referenceSetId],
  )).rows;
  if (labels.length === 0) throw new CalibrationError('El dataset no tiene etiquetas activas', 409);

  const byConversation = new Map<string, typeof labels>();
  for (const l of labels) byConversation.set(l.conversation_id, [...(byConversation.get(l.conversation_id) ?? []), l]);

  const engine = semantic
    ? { code: `${RULES_ENGINE.code}+${semantic.code}`, version: `${RULES_ENGINE.version}+${semantic.version}` }
    : { ...RULES_ENGINE };
  let compared = 0;
  let agreements = 0;
  let notEvaluated = 0;
  const disagreements: Array<{ conversationId: string; code: string; expected: string; actual: string; severity: string }> = [];

  for (const [conversationId, convLabels] of byConversation) {
    const loaded = await loadEvidence(client, conversationId);
    const exception = loaded ? precheck(loaded.evidence, sc) : { code: 'NO_EVIDENCE' };
    const outcome = loaded && !exception ? await evaluateInteraction(loaded.evidence, sc, semantic) : null;
    for (const l of convLabels) {
      const criterion = sc.criteria.find((c) => c.code === l.criterion_code);
      const item = outcome?.items.find((i) => i.code === l.criterion_code);
      if (!criterion || !item || item.result === 'NOT_EVALUATED') {
        notEvaluated += 1;
        continue;
      }
      compared += 1;
      if (item.result === l.expected_result) {
        agreements += 1;
        continue;
      }
      const severity = criterion.isCritical ? 'CRITICAL'
        : l.expected_result === 'FAIL' && item.result === 'PASS' ? 'MAJOR' : 'MINOR';
      disagreements.push({ conversationId, code: l.criterion_code, expected: l.expected_result, actual: item.result, severity });
    }
  }

  const count = (s: string) => disagreements.filter((d) => d.severity === s).length;
  const labelers = [...new Set(labels.map((l) => l.labeled_by))];
  const run = await client.query<{ id: string }>(
    `INSERT INTO qa.qa_calibration_runs (
       tenant_id, scorecard_version_id, reference_set_id, engine_code, engine_version, run_by, interactions_compared,
       criteria_compared, agreements, not_evaluated, agreement_rate, critical_disagreements, major_disagreements,
       minor_disagreements, labelers
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
    [tenantId, scorecardVersionId, referenceSetId, engine.code, engine.version, actorId, byConversation.size, compared,
      agreements, notEvaluated, compared ? Number((agreements / compared).toFixed(4)) : null, count('CRITICAL'), count('MAJOR'),
      count('MINOR'), labelers],
  );
  const runId = run.rows[0].id;
  for (const d of disagreements) {
    await client.query(
      `INSERT INTO qa.qa_calibration_disagreements (tenant_id, calibration_run_id, conversation_id, criterion_code,
         expected_result, actual_result, severity) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [tenantId, runId, d.conversationId, d.code, d.expected, d.actual, d.severity],
    );
  }
  return {
    id: runId, engineCode: engine.code, engineVersion: engine.version, interactionsCompared: byConversation.size,
    criteriaCompared: compared, agreements, notEvaluated, agreementRate: compared ? Number((agreements / compared).toFixed(4)) : null,
    critical: count('CRITICAL'), major: count('MAJOR'), minor: count('MINOR'),
  };
}

export class CalibrationError extends Error {
  constructor(message: string, readonly status: 404 | 409) {
    super(message);
  }
}
