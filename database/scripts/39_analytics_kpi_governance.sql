-- ============================================================================
-- 39_analytics_kpi_governance.sql — Fase 11: BI, diccionario KPI y conciliación
-- ----------------------------------------------------------------------------
-- 1. Origen del dato en conversaciones, casos PQRS y tablas analíticas heredadas.
--    Las filas existentes provienen del seed y quedan SEED_DEMO: no se borran, se
--    excluyen de los indicadores operativos (mismo criterio que la migración 36).
--    Se usa ADD COLUMN ... DEFAULT 'SEED_DEMO' y luego DEFAULT 'OPERATIONAL': no hay
--    UPDATE, así que no se disparan triggers ni cambia updated_at.
-- 2. Corrige analytics.metric_definition_versions (sin tenant_id ni RLS: cualquier
--    tenant leía y modificaba versiones ajenas). Queda de solo lectura y filtrada por
--    la RLS de analytics.metric_definitions.
-- 3. Diccionario KPI gobernado por tenant: versiones inmutables, BORRADOR → APROBADA
--    con separación de funciones (quien propone no aprueba), parámetros de negocio
--    declarados (sin valores por defecto) y fecha efectiva.
-- 4. Corridas de conciliación (solo inserción): valor del motor frente a consulta
--    directa de origen, con tolerancia y diferencias.
-- 5. Permiso analytics.kpi.govern.
-- Reversión: 39_analytics_kpi_governance.down.sql (se niega si hay datos nuevos).
-- ============================================================================
BEGIN;

-- ---------------------------------------------------------------------------
-- 1. data_origin
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    t TEXT;
    cname TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['conversation.conversations', 'cases.pqrs_cases', 'analytics.metric_definitions',
                             'analytics.metric_facts', 'analytics.metric_snapshots'] LOOP
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                        WHERE table_schema = split_part(t, '.', 1) AND table_name = split_part(t, '.', 2)
                          AND column_name = 'data_origin') THEN
            EXECUTE format('ALTER TABLE %s ADD COLUMN data_origin TEXT NOT NULL DEFAULT ''SEED_DEMO''', t);
        END IF;
        EXECUTE format('ALTER TABLE %s ALTER COLUMN data_origin SET DEFAULT ''OPERATIONAL''', t);
        cname := 'ck_' || replace(split_part(t, '.', 2), '_', '') || '_origin';
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = cname) THEN
            EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I CHECK (data_origin IN (''OPERATIONAL'', ''SEED_DEMO'', ''SYNTHETIC_DEV''))', t, cname);
        END IF;
    END LOOP;
END
$$;

CREATE INDEX IF NOT EXISTS ix_conv_origin_started ON conversation.conversations (tenant_id, data_origin, started_at);
CREATE INDEX IF NOT EXISTS ix_pqrs_origin_received ON cases.pqrs_cases (tenant_id, data_origin, received_at);

-- ---------------------------------------------------------------------------
-- 2. Catálogo heredado: versiones filtradas por la definición visible y sin escritura de la app
-- ---------------------------------------------------------------------------
ALTER TABLE analytics.metric_definition_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE analytics.metric_definition_versions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS mdv_visible_definition ON analytics.metric_definition_versions;
CREATE POLICY mdv_visible_definition ON analytics.metric_definition_versions FOR SELECT
    USING (EXISTS (SELECT 1 FROM analytics.metric_definitions md WHERE md.id = metric_definition_id));
REVOKE INSERT, UPDATE, DELETE ON analytics.metric_definition_versions FROM omnicontact_app, omnicontact_worker;

-- ---------------------------------------------------------------------------
-- 3. Diccionario KPI gobernado
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS analytics.kpi_definition_versions (
    tenant_id            UUID NOT NULL REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    id                   UUID NOT NULL DEFAULT gen_random_uuid(),
    kpi_code             TEXT NOT NULL CHECK (kpi_code ~ '^[A-Z][A-Z0-9_]{2,63}$'),
    version_number       INTEGER NOT NULL CHECK (version_number > 0),
    status               TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'APPROVED', 'SUPERSEDED', 'REJECTED')),
    domain               TEXT NOT NULL CHECK (domain IN ('OPERATIONAL', 'HUMAN', 'AI', 'PROCESS')),
    name                 TEXT NOT NULL,
    objective            TEXT NOT NULL,
    owner_role           TEXT NOT NULL CHECK (length(btrim(owner_role)) >= 2),
    unit                 TEXT NOT NULL,
    formula              TEXT NOT NULL,
    numerator            TEXT NOT NULL,
    denominator          TEXT NOT NULL,
    inclusions           TEXT NOT NULL,
    exclusions           TEXT NOT NULL,
    observation_window   TEXT NOT NULL,
    timezone_policy      TEXT NOT NULL,
    granularity          TEXT NOT NULL,
    source               TEXT NOT NULL,
    latency              TEXT NOT NULL,
    dimensions           TEXT[] NOT NULL,
    missing_data_policy  TEXT NOT NULL,
    parameters           JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(parameters) = 'object'),
    engine_version       TEXT NOT NULL,
    definition_hash      TEXT NOT NULL CHECK (definition_hash ~ '^[0-9a-f]{64}$'),
    proposal_reason      TEXT NOT NULL CHECK (length(btrim(proposal_reason)) >= 10),
    proposed_by          UUID NOT NULL,
    proposed_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    decided_by           UUID,
    decided_at           TIMESTAMPTZ,
    decision_reason      TEXT,
    effective_from       TIMESTAMPTZ,
    effective_to         TIMESTAMPTZ,
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, kpi_code, version_number),
    CONSTRAINT ck_kdv_sod CHECK (decided_by IS NULL OR decided_by <> proposed_by),
    CONSTRAINT ck_kdv_decision CHECK (
        (status = 'DRAFT' AND decided_by IS NULL AND decided_at IS NULL AND effective_from IS NULL AND effective_to IS NULL)
     OR (status = 'REJECTED' AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND decision_reason IS NOT NULL AND effective_from IS NULL)
     OR (status = 'APPROVED' AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND effective_from IS NOT NULL AND effective_to IS NULL)
     OR (status = 'SUPERSEDED' AND decided_by IS NOT NULL AND effective_from IS NOT NULL AND effective_to IS NOT NULL AND effective_to >= effective_from))
);

-- Una sola versión vigente y un solo borrador abierto por KPI
CREATE UNIQUE INDEX IF NOT EXISTS ux_kdv_one_approved ON analytics.kpi_definition_versions (tenant_id, kpi_code) WHERE status = 'APPROVED';
CREATE UNIQUE INDEX IF NOT EXISTS ux_kdv_one_draft ON analytics.kpi_definition_versions (tenant_id, kpi_code) WHERE status = 'DRAFT';

-- Inmutabilidad: el contenido de una versión no cambia; solo transiciones de estado válidas
CREATE OR REPLACE FUNCTION analytics.trg_kpi_definition_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF (to_jsonb(NEW) - ARRAY['status', 'decided_by', 'decided_at', 'decision_reason', 'effective_from', 'effective_to'])
       IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'decided_by', 'decided_at', 'decision_reason', 'effective_from', 'effective_to']) THEN
        RAISE EXCEPTION 'Una versión de KPI es inmutable: proponga una versión nueva' USING ERRCODE = '42501';
    END IF;
    IF NOT ((OLD.status = 'DRAFT' AND NEW.status IN ('APPROVED', 'REJECTED'))
         OR (OLD.status = 'APPROVED' AND NEW.status = 'SUPERSEDED'
             AND NEW.decided_by IS NOT DISTINCT FROM OLD.decided_by AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at
             AND NEW.decision_reason IS NOT DISTINCT FROM OLD.decision_reason AND NEW.effective_from IS NOT DISTINCT FROM OLD.effective_from)) THEN
        RAISE EXCEPTION 'Transición de estado no permitida: % → %', OLD.status, NEW.status USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS trg_kpi_definition_immutable ON analytics.kpi_definition_versions;
CREATE TRIGGER trg_kpi_definition_immutable BEFORE UPDATE ON analytics.kpi_definition_versions
    FOR EACH ROW EXECUTE FUNCTION analytics.trg_kpi_definition_immutable();

-- ---------------------------------------------------------------------------
-- 4. Conciliación (solo inserción)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS analytics.kpi_reconciliation_runs (
    tenant_id        UUID NOT NULL REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    id               UUID NOT NULL DEFAULT gen_random_uuid(),
    window_from      TIMESTAMPTZ NOT NULL,
    window_to        TIMESTAMPTZ NOT NULL,
    timezone         TEXT NOT NULL,
    filters          JSONB NOT NULL DEFAULT '{}'::jsonb,
    engine_version   TEXT NOT NULL,
    status           TEXT NOT NULL CHECK (status IN ('RECONCILED', 'DISCREPANCY')),
    checked_count    INTEGER NOT NULL CHECK (checked_count >= 0),
    discrepancy_count INTEGER NOT NULL CHECK (discrepancy_count >= 0),
    results          JSONB NOT NULL CHECK (jsonb_typeof(results) = 'array'),
    executed_by      UUID NOT NULL,
    correlation_id   TEXT,
    executed_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    CHECK (window_to > window_from),
    CHECK ((status = 'RECONCILED') = (discrepancy_count = 0))
);
CREATE INDEX IF NOT EXISTS ix_krr_tenant_executed ON analytics.kpi_reconciliation_runs (tenant_id, executed_at DESC);

DO $$
DECLARE
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['analytics.kpi_definition_versions', 'analytics.kpi_reconciliation_runs'] LOOP
        EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
        EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', t);
        EXECUTE format('CREATE POLICY tenant_isolation ON %s FOR ALL '
                       'USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id())', t);
        EXECUTE format('REVOKE ALL ON %s FROM PUBLIC', t);
        EXECUTE format('GRANT SELECT ON %s TO omnicontact_analytics_ro', t);
    END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE ON analytics.kpi_definition_versions TO omnicontact_app;
GRANT SELECT, INSERT ON analytics.kpi_reconciliation_runs TO omnicontact_app;

-- Fuentes que lee el motor de KPI con el rol de solo lectura
GRANT SELECT ON conversation.conversation_assignments, ai.acw_records, wfm.service_level_targets,
               ai.ai_interactions, ai.ai_source_citations, ai.ai_feedback, cases.pqrs_cases,
               platform.tenants, workforce.queues
    TO omnicontact_analytics_ro;

-- ---------------------------------------------------------------------------
-- 5. Permiso de gobierno de KPI
-- ---------------------------------------------------------------------------
INSERT INTO iam.permissions (code, domain, action, description, is_sensitive)
VALUES ('analytics.kpi.govern', 'analytics', 'govern',
        'Proponer y aprobar (cuatro ojos) definiciones versionadas de KPI y ejecutar conciliaciones', true)
ON CONFLICT (code) DO NOTHING;
INSERT INTO iam.role_permissions (tenant_id, role_id, permission_id)
SELECT r.tenant_id, r.id, p.id
  FROM iam.roles r CROSS JOIN iam.permissions p
 WHERE r.code IN ('SUPERVISOR', 'QA_LEAD') AND r.is_system_role = true AND p.code = 'analytics.kpi.govern'
ON CONFLICT (tenant_id, role_id, permission_id) DO NOTHING;

COMMIT;
