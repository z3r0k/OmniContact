-- ============================================================================
-- Reversión del script 28 (QA automática, Fase 5).
--
-- Se NIEGA a ejecutarse si ya existe información operativa de la Fase 5 (evaluaciones,
-- apelaciones, calibraciones, datasets de referencia, scorecards operativos o configuración),
-- porque revertir la borraría. El registro de cobertura (qa_interaction_coverage) lo genera el
-- worker; para descartarlo hay que confirmarlo explícitamente:
--     SET qa.rollback_discard_coverage = 'on';
-- (las excepciones registradas quedan igualmente en audit.audit_events).
-- Restaura las vistas del script 18, la función de segregación del 15 y los privilegios previos.
-- Los datos SEED_DEMO se conservan (se quita solo la marca).
-- ============================================================================
BEGIN;

DO $$
DECLARE
    v_ops TEXT := '';
    n     BIGINT;
BEGIN
    IF to_regclass('qa.qa_interaction_coverage') IS NULL THEN
        RAISE EXCEPTION 'El script 28 no está aplicado: nada que revertir';
    END IF;
    SELECT count(*) INTO n FROM qa.qa_evaluations WHERE data_origin = 'OPERATIONAL';
    IF n > 0 THEN v_ops := v_ops || n || ' evaluación(es) operativa(s); '; END IF;
    SELECT count(*) INTO n FROM qa.qa_disputes WHERE data_origin = 'OPERATIONAL';
    IF n > 0 THEN v_ops := v_ops || n || ' apelación(es); '; END IF;
    SELECT count(*) INTO n FROM qa.qa_calibrations WHERE data_origin = 'OPERATIONAL';
    IF n > 0 THEN v_ops := v_ops || n || ' calibración(es) puntual(es); '; END IF;
    SELECT count(*) INTO n FROM qa.qa_calibration_runs;
    IF n > 0 THEN v_ops := v_ops || n || ' ejecución(es) de calibración; '; END IF;
    SELECT count(*) INTO n FROM qa.qa_reference_sets;
    IF n > 0 THEN v_ops := v_ops || n || ' dataset(s) de referencia; '; END IF;
    SELECT count(*) INTO n FROM qa.qa_scorecard_versions WHERE data_origin = 'OPERATIONAL';
    IF n > 0 THEN v_ops := v_ops || n || ' versión(es) de scorecard operativa(s); '; END IF;
    SELECT count(*) INTO n FROM qa.qa_program_settings;
    IF n > 0 THEN v_ops := v_ops || n || ' configuración(es) de programa; '; END IF;
    IF v_ops <> '' THEN
        RAISE EXCEPTION 'Reversión bloqueada: hay información de la Fase 5 (%). Respáldela y decida antes de revertir.', v_ops;
    END IF;
    SELECT count(*) INTO n FROM qa.qa_interaction_coverage;
    IF n > 0 AND current_setting('qa.rollback_discard_coverage', true) IS DISTINCT FROM 'on' THEN
        RAISE EXCEPTION 'Reversión bloqueada: % fila(s) de cobertura QA. Confirme con SET qa.rollback_discard_coverage = ''on''.', n;
    END IF;
END
$$;

-- Vistas originales (script 18)
DROP VIEW IF EXISTS analytics.v_qa_100_coverage;
CREATE VIEW analytics.v_qa_100_coverage
WITH (security_invoker = true) AS
SELECT
    cv.tenant_id,
    date_trunc('day', cv.started_at) AS day_bucket_utc,
    cv.channel_type,
    COUNT(DISTINCT cv.id) AS eligible_closed_conversations,
    COUNT(DISTINCT qe.conversation_id) FILTER (
        WHERE qe.evaluator_type = 'AI_AUTOMATED' AND qe.evaluation_status IN ('COMPLETED', 'CALIBRATED', 'DISPUTED')
    ) AS auto_evaluated_count,
    COUNT(DISTINCT qe.conversation_id) FILTER (
        WHERE qe.evaluation_status = 'EXCEPTION_SKIPPED'
    ) AS documented_exceptions_count,
    COUNT(DISTINCT qc.evaluation_id) AS human_calibrated_count,
    COUNT(DISTINCT qd.evaluation_id) AS disputed_count,
    ROUND(
        (
            COUNT(DISTINCT qe.conversation_id) FILTER (
                WHERE qe.evaluator_type = 'AI_AUTOMATED' AND qe.evaluation_status IN ('COMPLETED', 'CALIBRATED', 'DISPUTED')
            )
            + COUNT(DISTINCT qe.conversation_id) FILTER (WHERE qe.evaluation_status = 'EXCEPTION_SKIPPED')
        )::numeric
        / NULLIF(COUNT(DISTINCT cv.id), 0), 4
    ) AS qa_100_accounted_coverage_rate,
    ROUND(
        COUNT(DISTINCT qc.evaluation_id)::numeric
        / NULLIF(COUNT(DISTINCT qe.id), 0), 4
    ) AS human_calibration_rate
FROM conversation.conversations cv
LEFT JOIN qa.qa_evaluations qe
  ON qe.tenant_id = cv.tenant_id AND qe.conversation_id = cv.id
LEFT JOIN qa.qa_calibrations qc
  ON qc.tenant_id = qe.tenant_id AND qc.evaluation_id = qe.id
LEFT JOIN qa.qa_disputes qd
  ON qd.tenant_id = qe.tenant_id AND qd.evaluation_id = qe.id
WHERE cv.status IN ('RESOLVED', 'CLOSED')
GROUP BY cv.tenant_id, date_trunc('day', cv.started_at), cv.channel_type;
GRANT SELECT ON analytics.v_qa_100_coverage TO omnicontact_app, omnicontact_analytics_ro;

CREATE OR REPLACE VIEW analytics.v_human_agent_kpis
WITH (security_invoker = true) AS
SELECT
    cv.tenant_id,
    date_trunc('day', cv.started_at) AS day_bucket_utc,
    cv.assigned_user_id AS agent_user_id,
    cv.channel_type,
    cv.intent_complexity,
    COUNT(*) AS handled_conversations,
    COUNT(*) FILTER (WHERE cv.status IN ('RESOLVED', 'CLOSED')) AS resolved_conversations,
    ROUND(
        COUNT(*) FILTER (WHERE cv.is_fcr_eligible AND cv.is_resolved_first_contact = true)::numeric
        / NULLIF(COUNT(*) FILTER (WHERE cv.is_fcr_eligible AND cv.status IN ('RESOLVED', 'CLOSED')), 0), 4
    ) AS fcr_rate,
    ROUND(
        AVG(cv.talk_duration_sec + cv.hold_duration_sec + cv.acw_duration_sec)
        FILTER (WHERE cv.status IN ('RESOLVED', 'CLOSED')), 2
    ) AS aht_avg_sec,
    ROUND(AVG(cv.acw_duration_sec) FILTER (WHERE cv.acw_duration_sec > 0), 2) AS acw_avg_sec,
    ROUND(AVG(qe.total_score), 2) AS qa_avg_score,
    COUNT(qe.id) FILTER (WHERE qe.critical_fail_triggered = true) AS qa_critical_fails
FROM conversation.conversations cv
LEFT JOIN qa.qa_evaluations qe
  ON qe.tenant_id = cv.tenant_id
 AND qe.conversation_id = cv.id
 AND qe.evaluated_subject_type = 'HUMAN_AGENT'
 AND qe.evaluation_status IN ('COMPLETED', 'CALIBRATED')
WHERE cv.assigned_user_id IS NOT NULL
GROUP BY cv.tenant_id, date_trunc('day', cv.started_at), cv.assigned_user_id, cv.channel_type, cv.intent_complexity;

-- Triggers y funciones de la Fase 5
DO $$
DECLARE
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['qa_scorecard_versions', 'qa_evaluations', 'qa_disputes', 'qa_calibrations',
                             'qa_calibration_runs', 'qa_calibration_disagreements', 'qa_reference_labels', 'qa_program_settings']
    LOOP
        IF to_regclass('qa.' || t) IS NOT NULL THEN
            EXECUTE format('DROP TRIGGER IF EXISTS trg_%s_audit ON qa.%I', t, t);
        END IF;
    END LOOP;
END
$$;
DROP TRIGGER IF EXISTS trg_qa_scorecard_version_guard ON qa.qa_scorecard_versions;
DROP TRIGGER IF EXISTS trg_qa_criteria_guard ON qa.qa_criteria;
DROP TRIGGER IF EXISTS trg_qa_evaluation_guard ON qa.qa_evaluations;
DROP TRIGGER IF EXISTS trg_qa_evaluation_item_guard ON qa.qa_evaluation_items;
DROP TRIGGER IF EXISTS trg_qa_dispute_guard ON qa.qa_disputes;

-- Scorecard sintético de desarrollo (seed 10)
DELETE FROM qa.qa_criteria c USING qa.qa_scorecard_versions v
 WHERE c.tenant_id = v.tenant_id AND c.scorecard_version_id = v.id AND v.data_origin = 'SYNTHETIC_DEV';
DELETE FROM qa.qa_scorecard_versions WHERE data_origin = 'SYNTHETIC_DEV';
DELETE FROM qa.qa_scorecards WHERE data_origin = 'SYNTHETIC_DEV';

DROP TABLE IF EXISTS qa.qa_calibration_disagreements;
DROP TABLE IF EXISTS qa.qa_calibration_runs;
DROP TABLE IF EXISTS qa.qa_reference_labels;
DROP TABLE IF EXISTS qa.qa_reference_sets;
DROP TABLE IF EXISTS qa.qa_interaction_coverage;
DROP TABLE IF EXISTS qa.qa_program_settings;

-- Segregación original (script 15)
CREATE OR REPLACE FUNCTION qa.enforce_calibration_independence()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_orig_evaluator UUID;
BEGIN
    IF NEW.is_independent_calibration = true THEN
        SELECT evaluator_user_id
        INTO v_orig_evaluator
        FROM qa.qa_evaluations
        WHERE tenant_id = NEW.tenant_id
          AND id = NEW.evaluation_id;

        IF v_orig_evaluator IS NOT NULL AND v_orig_evaluator = NEW.reviewer_user_id THEN
            RAISE EXCEPTION 'Violación de segregación QA: el revisor de calibración (%) no puede ser el mismo evaluador original',
                NEW.reviewer_user_id
                USING ERRCODE = '42501';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP FUNCTION IF EXISTS qa.log_qa_change();
DROP FUNCTION IF EXISTS qa.guard_scorecard_version();
DROP FUNCTION IF EXISTS qa.guard_criteria();
DROP FUNCTION IF EXISTS qa.guard_evaluation();
DROP FUNCTION IF EXISTS qa.guard_evaluation_item();
DROP FUNCTION IF EXISTS qa.guard_dispute();
DROP FUNCTION IF EXISTS qa.guard_calibration_run();
DROP FUNCTION IF EXISTS qa.guard_calibration_disagreement();
DROP FUNCTION IF EXISTS qa.guard_reference_label();
DROP FUNCTION IF EXISTS qa.calibration_state(UUID, TEXT, TEXT);
DROP FUNCTION IF EXISTS qa.qa_pending_tenants();

-- Columnas y restricciones
ALTER TABLE qa.qa_disputes DROP CONSTRAINT IF EXISTS qa_disputes_final_evaluation_fk,
    DROP CONSTRAINT IF EXISTS qa_disputes_origin_check, DROP CONSTRAINT IF EXISTS qa_disputes_resolution_check,
    DROP COLUMN IF EXISTS data_origin, DROP COLUMN IF EXISTS prior_evaluation_status,
    DROP COLUMN IF EXISTS final_evaluation_id, DROP COLUMN IF EXISTS instance_number;
ALTER TABLE qa.qa_calibrations DROP CONSTRAINT IF EXISTS qa_calibrations_origin_check, DROP COLUMN IF EXISTS data_origin;
ALTER TABLE qa.qa_evaluation_items DROP CONSTRAINT IF EXISTS qa_evaluation_items_result_check,
    DROP CONSTRAINT IF EXISTS qa_evaluation_items_limitation_check,
    DROP COLUMN IF EXISTS result, DROP COLUMN IF EXISTS evaluation_method, DROP COLUMN IF EXISTS evidence_locator,
    DROP COLUMN IF EXISTS confidence, DROP COLUMN IF EXISTS limitation;
UPDATE qa.qa_evaluation_items SET passed = false WHERE passed IS NULL;
ALTER TABLE qa.qa_evaluation_items ALTER COLUMN passed SET NOT NULL;
DROP INDEX IF EXISTS qa.ux_qa_auto_evaluation_once;
DROP INDEX IF EXISTS qa.idx_qa_evaluations_origin_status;
ALTER TABLE qa.qa_evaluations DROP CONSTRAINT IF EXISTS qa_evaluations_supersedes_fk,
    DROP CONSTRAINT IF EXISTS qa_evaluations_origin_check, DROP CONSTRAINT IF EXISTS qa_evaluations_calibration_state_check,
    DROP CONSTRAINT IF EXISTS qa_evaluations_traceability_check,
    DROP CONSTRAINT IF EXISTS qa_evaluations_evaluator_type_check, DROP CONSTRAINT IF EXISTS qa_evaluations_evaluation_status_check,
    DROP COLUMN IF EXISTS data_origin, DROP COLUMN IF EXISTS engine_code, DROP COLUMN IF EXISTS engine_version,
    DROP COLUMN IF EXISTS confidence, DROP COLUMN IF EXISTS limitations, DROP COLUMN IF EXISTS evidence_manifest,
    DROP COLUMN IF EXISTS evidence_sha256, DROP COLUMN IF EXISTS scored_weight_pct, DROP COLUMN IF EXISTS calibration_state,
    DROP COLUMN IF EXISTS review_reasons, DROP COLUMN IF EXISTS supersedes_evaluation_id,
    DROP COLUMN IF EXISTS superseded_by_evaluation_id, DROP COLUMN IF EXISTS correlation_id;
ALTER TABLE qa.qa_evaluations ADD CONSTRAINT qa_evaluations_evaluator_type_check
    CHECK (evaluator_type IN ('AI_AUTOMATED', 'HUMAN_QA', 'CALIBRATION_PANEL'));
ALTER TABLE qa.qa_evaluations ADD CONSTRAINT qa_evaluations_evaluation_status_check
    CHECK (evaluation_status IN ('PENDING', 'COMPLETED', 'EXCEPTION_SKIPPED', 'DISPUTED', 'CALIBRATED', 'OVERTURNED'));
ALTER TABLE qa.qa_criteria DROP CONSTRAINT IF EXISTS qa_criteria_method_check, DROP CONSTRAINT IF EXISTS qa_criteria_rule_check,
    DROP CONSTRAINT IF EXISTS qa_criteria_rule_code_check,
    DROP COLUMN IF EXISTS evaluation_method, DROP COLUMN IF EXISTS rule_code, DROP COLUMN IF EXISTS rule_config,
    DROP COLUMN IF EXISTS applicability;
DROP INDEX IF EXISTS qa.ux_qa_scorecard_one_published;
ALTER TABLE qa.qa_scorecard_versions DROP CONSTRAINT IF EXISTS qa_scorecard_versions_approver_fk,
    DROP CONSTRAINT IF EXISTS qa_scorecard_versions_origin_check, DROP CONSTRAINT IF EXISTS qa_scorecard_versions_conf_check,
    DROP CONSTRAINT IF EXISTS qa_scorecard_versions_publish_check,
    DROP COLUMN IF EXISTS data_origin, DROP COLUMN IF EXISTS change_summary, DROP COLUMN IF EXISTS min_evidence_confidence,
    DROP COLUMN IF EXISTS supported_languages, DROP COLUMN IF EXISTS approved_by, DROP COLUMN IF EXISTS approval_reference,
    DROP COLUMN IF EXISTS approved_at, DROP COLUMN IF EXISTS retired_at;
ALTER TABLE qa.qa_scorecards DROP CONSTRAINT IF EXISTS qa_scorecards_origin_check, DROP COLUMN IF EXISTS data_origin;
DROP FUNCTION IF EXISTS qa.session_is_superuser();

-- Privilegios previos (sin restricciones de la Fase 5)
GRANT SELECT, INSERT, UPDATE, DELETE ON qa.qa_scorecards, qa.qa_scorecard_versions, qa.qa_criteria, qa.qa_evaluations,
    qa.qa_evaluation_items, qa.qa_calibrations, qa.qa_disputes TO omnicontact_app, omnicontact_worker;

COMMIT;
