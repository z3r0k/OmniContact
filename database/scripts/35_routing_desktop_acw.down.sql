-- =====================================================================================================
-- Reversión del script 35 (Fase 9). Se niega si hay versiones de ACW, líneas base declaradas,
-- decisiones con resultado por regla o transferencias con contexto estructurado: restaurar el pg_dump.
-- =====================================================================================================
BEGIN;

DO $$
DECLARE
    n BIGINT;
BEGIN
    SELECT (SELECT count(*) FROM ai.acw_record_versions)
         + (SELECT count(*) FROM analytics.kpi_baselines)
         + (SELECT count(*) FROM routing.routing_candidates WHERE rule_results IS NOT NULL)
         + (SELECT count(*) FROM conversation.conversation_transfers WHERE handoff_context IS NOT NULL)
         + (SELECT count(*) FROM ai.acw_records WHERE acw_duration_source = 'SERVER_MEASURED' OR reason_code IS NOT NULL)
      INTO n;
    IF n > 0 THEN
        RAISE EXCEPTION 'Reversión rechazada: hay % registros creados con la Fase 9. Restaure el respaldo.', n;
    END IF;
END
$$;

DROP TABLE IF EXISTS analytics.kpi_baselines;
DROP TABLE IF EXISTS ai.acw_record_versions;
ALTER TABLE ai.acw_records DROP CONSTRAINT IF EXISTS ck_acw_duration_source;
ALTER TABLE ai.acw_records
    DROP COLUMN IF EXISTS reason_code, DROP COLUMN IF EXISTS sub_reason_code, DROP COLUMN IF EXISTS product_code,
    DROP COLUMN IF EXISTS outcome_code, DROP COLUMN IF EXISTS draft_evidence, DROP COLUMN IF EXISTS acw_duration_source;
ALTER TABLE conversation.conversation_transfers DROP COLUMN IF EXISTS handoff_context;
ALTER TABLE routing.routing_decisions
    DROP COLUMN IF EXISTS policy_config, DROP COLUMN IF EXISTS policy_config_sha256, DROP COLUMN IF EXISTS overflow_from_queue_id,
    DROP COLUMN IF EXISTS waited_sec_at_decision, DROP COLUMN IF EXISTS shadow_of_decision_id;
ALTER TABLE routing.routing_candidates DROP COLUMN IF EXISTS rule_results;

COMMIT;
