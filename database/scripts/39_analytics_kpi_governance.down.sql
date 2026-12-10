-- ============================================================================
-- 39_analytics_kpi_governance.down.sql — reversión de la Fase 11
-- Se niega si ya hay definiciones KPI, conciliaciones o filas operativas nuevas en
-- conversaciones/casos (perderían su marca de origen). En ese caso: restaurar respaldo.
-- ============================================================================
BEGIN;

DO $$
DECLARE
    n BIGINT;
BEGIN
    SELECT (SELECT count(*) FROM analytics.kpi_definition_versions)
         + (SELECT count(*) FROM analytics.kpi_reconciliation_runs)
         + (SELECT count(*) FROM conversation.conversations WHERE data_origin <> 'SEED_DEMO')
         + (SELECT count(*) FROM cases.pqrs_cases WHERE data_origin <> 'SEED_DEMO')
      INTO n;
    IF n > 0 THEN
        RAISE EXCEPTION 'Reversión rechazada: hay % registros creados después de la migración 39. Restaure el respaldo previo.', n;
    END IF;
END
$$;

DELETE FROM iam.role_permissions WHERE permission_id IN (SELECT id FROM iam.permissions WHERE code = 'analytics.kpi.govern');
DELETE FROM iam.permissions WHERE code = 'analytics.kpi.govern';

DROP TABLE IF EXISTS analytics.kpi_reconciliation_runs;
DROP TRIGGER IF EXISTS trg_kpi_definition_immutable ON analytics.kpi_definition_versions;
DROP TABLE IF EXISTS analytics.kpi_definition_versions;
DROP FUNCTION IF EXISTS analytics.trg_kpi_definition_immutable();

DROP POLICY IF EXISTS mdv_visible_definition ON analytics.metric_definition_versions;
ALTER TABLE analytics.metric_definition_versions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE analytics.metric_definition_versions DISABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON analytics.metric_definition_versions TO omnicontact_app, omnicontact_worker;

DROP INDEX IF EXISTS conversation.ix_conv_origin_started;
DROP INDEX IF EXISTS cases.ix_pqrs_origin_received;

DO $$
DECLARE
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['conversation.conversations', 'cases.pqrs_cases', 'analytics.metric_definitions',
                             'analytics.metric_facts', 'analytics.metric_snapshots'] LOOP
        EXECUTE format('ALTER TABLE %s DROP CONSTRAINT IF EXISTS %I', t, 'ck_' || replace(split_part(t, '.', 2), '_', '') || '_origin');
        EXECUTE format('ALTER TABLE %s DROP COLUMN IF EXISTS data_origin', t);
    END LOOP;
END
$$;

-- Los GRANT SELECT adicionales al rol de analítica (fuentes del motor) se conservan:
-- son de solo lectura, sujetos a RLS y algunos ya existían antes de la migración.

COMMIT;
