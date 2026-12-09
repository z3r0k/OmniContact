-- =====================================================================================================
-- Reversión del script 36 (Fase 10). Se niega si existe cualquier dato creado con la fase
-- (señales, políticas, evaluaciones, alertas operativas, dataset WFM, backtests, recomendaciones
-- generadas, resultados): en ese caso restaurar el pg_dump previo.
-- =====================================================================================================
BEGIN;

DO $$
DECLARE
    n BIGINT;
BEGIN
    SELECT (SELECT count(*) FROM qa.sentiment_evaluation_runs)
         + (SELECT count(*) FROM qa.sentiment_policies)
         + (SELECT count(*) FROM qa.sentiment_skips)
         + (SELECT count(*) FROM qa.alert_events)
         + (SELECT count(*) FROM wfm.backtest_runs)
         + (SELECT count(*) FROM wfm.forecast_acceptance_thresholds)
         + (SELECT count(*) FROM training.competency_signal_map)
         + (SELECT count(*) FROM training.training_outcomes)
         + (SELECT count(*) FROM qa.sentiment_events WHERE data_origin <> 'SEED_DEMO')
         + (SELECT count(*) FROM qa.alerts WHERE data_origin <> 'SEED_DEMO')
         + (SELECT count(*) FROM wfm.forecast_actuals WHERE data_origin <> 'SEED_DEMO')
         + (SELECT count(*) FROM wfm.forecast_runs WHERE data_origin <> 'SEED_DEMO')
         + (SELECT count(*) FROM training.training_recommendations WHERE data_origin <> 'SEED_DEMO')
         + (SELECT count(*) FROM training.competencies WHERE data_origin <> 'SEED_DEMO')
         + (SELECT count(*) FROM training.training_modules WHERE data_origin <> 'SEED_DEMO')
         + (SELECT count(*) FROM training.training_assignments WHERE data_origin <> 'SEED_DEMO')
      INTO n;
    IF n > 0 THEN
        RAISE EXCEPTION 'Reversión rechazada: hay % registros creados con la Fase 10. Restaure el respaldo.', n;
    END IF;
END
$$;

-- Privilegios previos
GRANT UPDATE, DELETE ON qa.sentiment_events TO omnicontact_app, omnicontact_worker;
GRANT DELETE ON qa.alerts, qa.alert_acknowledgements TO omnicontact_app, omnicontact_worker;

-- Vista original (sin data_origin)
-- La columna data_origin de la vista desaparece con la de la tabla: se recrea sin ella
DROP VIEW analytics.v_wfm_forecast_accuracy;
CREATE VIEW analytics.v_wfm_forecast_accuracy WITH (security_invoker = true) AS
SELECT fr.tenant_id, fr.id AS forecast_run_id, fm.code AS forecast_model_code, fm.algorithm_family, fm.is_baseline,
    fr.channel_type, fr.queue_id, count(*) AS evaluated_intervals, sum(fa.actual_volume) AS total_actual_volume,
    round(sum(fp.predicted_volume), 2) AS total_predicted_volume,
    round(sum(abs(fa.actual_volume::numeric - fp.predicted_volume)) / NULLIF(sum(fa.actual_volume), 0)::numeric, 4) AS wape,
    round(sum(fp.predicted_volume - fa.actual_volume::numeric) / NULLIF(sum(fa.actual_volume), 0)::numeric, 4) AS bias,
    round(avg(abs(fa.actual_volume::numeric - fp.predicted_volume)), 2) AS mae,
    round(count(*) FILTER (WHERE fp.lower_bound_p10 IS NOT NULL AND fp.upper_bound_p90 IS NOT NULL
                             AND fa.actual_volume::numeric >= fp.lower_bound_p10 AND fa.actual_volume::numeric <= fp.upper_bound_p90)::numeric
          / NULLIF(count(*) FILTER (WHERE fp.lower_bound_p10 IS NOT NULL AND fp.upper_bound_p90 IS NOT NULL), 0)::numeric, 4)
        AS p10_p90_interval_coverage_rate
   FROM wfm.forecast_runs fr
     JOIN wfm.forecast_model_versions fmv ON fmv.tenant_id = fr.tenant_id AND fmv.id = fr.model_version_id
     JOIN wfm.forecast_models fm ON fm.tenant_id = fmv.tenant_id AND fm.id = fmv.forecast_model_id
     JOIN wfm.forecast_points fp ON fp.tenant_id = fr.tenant_id AND fp.forecast_run_id = fr.id
     JOIN wfm.forecast_actuals fa ON fa.tenant_id = fr.tenant_id AND fa.channel_type = fr.channel_type
          AND NOT (fa.queue_id IS DISTINCT FROM fr.queue_id) AND fa.interval_start = fp.interval_start
  GROUP BY fr.tenant_id, fr.id, fm.code, fm.algorithm_family, fm.is_baseline, fr.channel_type, fr.queue_id;
GRANT SELECT ON analytics.v_wfm_forecast_accuracy TO omnicontact_app, omnicontact_worker, omnicontact_analytics_ro;

-- Capacitación
DROP TABLE IF EXISTS training.training_outcomes;
DROP TABLE IF EXISTS training.competency_signal_map;
DROP INDEX IF EXISTS training.ux_tr_open_dedupe;
ALTER TABLE training.training_recommendations
    DROP CONSTRAINT IF EXISTS ck_tr_operational_shape, DROP CONSTRAINT IF EXISTS ck_tr_not_self_reviewed,
    DROP COLUMN IF EXISTS evidence, DROP COLUMN IF EXISTS gap_metric, DROP COLUMN IF EXISTS gap_key,
    DROP COLUMN IF EXISTS generator_version, DROP COLUMN IF EXISTS dedupe_key, DROP COLUMN IF EXISTS window_from,
    DROP COLUMN IF EXISTS window_to, DROP COLUMN IF EXISTS decided_at, DROP COLUMN IF EXISTS decision_notes;

-- WFM
ALTER TABLE wfm.forecast_runs DROP CONSTRAINT IF EXISTS fk_fr_backtest, DROP CONSTRAINT IF EXISTS ck_fr_model_or_insufficient;
DROP TABLE IF EXISTS wfm.forecast_acceptance_thresholds;
DROP TABLE IF EXISTS wfm.backtest_points;
DROP TABLE IF EXISTS wfm.backtest_runs;
ALTER TABLE wfm.forecast_runs DROP CONSTRAINT IF EXISTS forecast_runs_status_check;
ALTER TABLE wfm.forecast_runs ADD CONSTRAINT forecast_runs_status_check CHECK (status IN ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED'));
UPDATE wfm.forecast_runs SET shrinkage_assumption_pct = 30.00 WHERE shrinkage_assumption_pct IS NULL;
ALTER TABLE wfm.forecast_runs ALTER COLUMN shrinkage_assumption_pct SET DEFAULT 30.00, ALTER COLUMN shrinkage_assumption_pct SET NOT NULL;
ALTER TABLE wfm.forecast_runs ALTER COLUMN model_version_id SET NOT NULL;
ALTER TABLE wfm.forecast_runs
    DROP COLUMN IF EXISTS work_type, DROP COLUMN IF EXISTS interval_minutes, DROP COLUMN IF EXISTS timezone,
    DROP COLUMN IF EXISTS history_from, DROP COLUMN IF EXISTS history_to, DROP COLUMN IF EXISTS backtest_run_id,
    DROP COLUMN IF EXISTS selection, DROP COLUMN IF EXISTS insufficiency, DROP COLUMN IF EXISTS capacity;
ALTER TABLE wfm.forecast_models DROP CONSTRAINT IF EXISTS forecast_models_algorithm_family_check;
ALTER TABLE wfm.forecast_models ADD CONSTRAINT forecast_models_algorithm_family_check CHECK (algorithm_family IN (
    'SEASONAL_NAIVE', 'PROPHET', 'LIGHTGBM', 'ARIMA_ETS', 'ENSEMBLE', 'ERLANG_C_SIM'));
DROP INDEX IF EXISTS wfm.ux_fa_segment_interval;
ALTER TABLE wfm.forecast_actuals
    DROP CONSTRAINT IF EXISTS ck_fa_work_type, DROP CONSTRAINT IF EXISTS ck_fa_operational_shape,
    DROP COLUMN IF EXISTS work_type, DROP COLUMN IF EXISTS interval_minutes, DROP COLUMN IF EXISTS timezone,
    DROP COLUMN IF EXISTS local_start, DROP COLUMN IF EXISTS is_holiday, DROP COLUMN IF EXISTS aht_sample_size,
    DROP COLUMN IF EXISTS source, DROP COLUMN IF EXISTS aggregated_at;

-- Alertas
DROP FUNCTION IF EXISTS qa.alert_escalation_due_tenants(SMALLINT);
DROP TABLE IF EXISTS qa.alert_events;
DROP TRIGGER IF EXISTS trg_alert_lifecycle ON qa.alerts;
DROP FUNCTION IF EXISTS qa.guard_alert_lifecycle();
DROP INDEX IF EXISTS qa.ux_alert_open_dedupe;
DROP INDEX IF EXISTS qa.ix_alert_ack_due;
ALTER TABLE qa.alerts
    DROP CONSTRAINT IF EXISTS ck_alert_operational_shape, DROP CONSTRAINT IF EXISTS ck_alert_review_outcome,
    DROP CONSTRAINT IF EXISTS ck_alert_escalation,
    DROP COLUMN IF EXISTS source, DROP COLUMN IF EXISTS dedupe_key, DROP COLUMN IF EXISTS priority, DROP COLUMN IF EXISTS ack_due_at,
    DROP COLUMN IF EXISTS acknowledged_at, DROP COLUMN IF EXISTS acknowledged_by, DROP COLUMN IF EXISTS escalation_level,
    DROP COLUMN IF EXISTS escalated_at, DROP COLUMN IF EXISTS occurrence_count, DROP COLUMN IF EXISTS last_occurred_at,
    DROP COLUMN IF EXISTS resolved_by, DROP COLUMN IF EXISTS resolution_notes, DROP COLUMN IF EXISTS review_outcome;

-- Sentimiento
DROP FUNCTION IF EXISTS qa.sentiment_pending_tenants(TEXT, TIMESTAMPTZ);
DROP TABLE IF EXISTS qa.sentiment_skips;
DROP INDEX IF EXISTS qa.ux_se_message_detector;
DROP INDEX IF EXISTS qa.ix_se_conv;
ALTER TABLE qa.sentiment_events
    DROP CONSTRAINT IF EXISTS ck_se_mode, DROP CONSTRAINT IF EXISTS ck_se_operational_shape,
    DROP COLUMN IF EXISTS detector_code, DROP COLUMN IF EXISTS detector_version, DROP COLUMN IF EXISTS policy_version_id,
    DROP COLUMN IF EXISTS mode, DROP COLUMN IF EXISTS channel_type, DROP COLUMN IF EXISTS signals, DROP COLUMN IF EXISTS alert_id;
DROP TABLE IF EXISTS qa.sentiment_policies;
DROP FUNCTION IF EXISTS qa.guard_sentiment_policy();
DROP TABLE IF EXISTS qa.sentiment_evaluation_runs;

-- Procedencia
DO $$
DECLARE
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY[
        'qa.sentiment_events', 'qa.alerts', 'qa.alert_acknowledgements',
        'wfm.forecast_models', 'wfm.forecast_model_versions', 'wfm.forecast_runs', 'wfm.forecast_points',
        'wfm.forecast_actuals', 'wfm.staffing_scenarios', 'wfm.workforce_schedules',
        'training.competencies', 'training.training_modules', 'training.training_recommendations',
        'training.training_assignments', 'training.training_progress', 'training.coaching_sessions']
    LOOP
        EXECUTE format('ALTER TABLE %s DROP CONSTRAINT IF EXISTS %I', t, 'ck_' || replace(t, '.', '_') || '_origin');
        EXECUTE format('ALTER TABLE %s DROP COLUMN IF EXISTS data_origin', t);
    END LOOP;
END
$$;

COMMIT;
