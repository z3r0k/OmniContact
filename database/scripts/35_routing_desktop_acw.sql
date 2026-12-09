-- =====================================================================================================
-- Script 35 — Fase 9: Smart Routing con reglas duras completas, handoff estructurado y ACW versionado
-- -----------------------------------------------------------------------------------------------------
--  1. Routing: resultado por regla de cada candidato, configuración efectiva de la política usada
--     (instantánea + hash) y desbordamiento por SLA (cola de origen, espera al decidir).
--  2. Handoff: instantánea estructurada del contexto en cada transferencia (sin copiar el timeline).
--  3. ACW: motivo/submotivo/producto/resultado, origen de la duración (medida por el servidor) e
--     historial inmutable de versiones (borrador del sistema, ediciones humanas, versión final).
--  4. Línea base de KPIs (p. ej. ACW): solo valores declarados con método y fuente; sin valores por defecto.
-- Idempotente. Reversión: 35_routing_desktop_acw.down.sql (se niega si hay datos de la fase).
-- =====================================================================================================
BEGIN;

DO $$
BEGIN
    IF to_regclass('routing.routing_candidates') IS NULL OR to_regclass('ai.acw_records') IS NULL
       OR to_regclass('conversation.conversation_transfers') IS NULL THEN
        RAISE EXCEPTION 'El script 35 requiere los esquemas routing, ai y conversation';
    END IF;
END
$$;

-- 1. Routing ---------------------------------------------------------------------------------------
ALTER TABLE routing.routing_candidates
    ADD COLUMN IF NOT EXISTS rule_results JSONB;
COMMENT ON COLUMN routing.routing_candidates.rule_results IS
    'Fase 9: resultado de cada regla dura para el candidato: [{rule, outcome: PASS|FAIL|NOT_APPLICABLE, detail}]';

ALTER TABLE routing.routing_decisions
    ADD COLUMN IF NOT EXISTS policy_config JSONB,
    ADD COLUMN IF NOT EXISTS policy_config_sha256 TEXT,
    ADD COLUMN IF NOT EXISTS overflow_from_queue_id UUID,
    ADD COLUMN IF NOT EXISTS waited_sec_at_decision INTEGER,
    ADD COLUMN IF NOT EXISTS shadow_of_decision_id UUID;
COMMENT ON COLUMN routing.routing_decisions.policy_config IS
    'Fase 9: configuración efectiva de reglas duras y pesos usada en la decisión (reproducibilidad)';

-- 2. Handoff ---------------------------------------------------------------------------------------
ALTER TABLE conversation.conversation_transfers
    ADD COLUMN IF NOT EXISTS handoff_context JSONB;
COMMENT ON COLUMN conversation.conversation_transfers.handoff_context IS
    'Fase 9: instantánea del contexto al transferir (intención, consentimiento, resumen, fuentes, transcripción disponible, notas). Referencias, no copias del timeline.';

-- 3. ACW -------------------------------------------------------------------------------------------
ALTER TABLE ai.acw_records
    ADD COLUMN IF NOT EXISTS reason_code TEXT,
    ADD COLUMN IF NOT EXISTS sub_reason_code TEXT,
    ADD COLUMN IF NOT EXISTS product_code TEXT,
    ADD COLUMN IF NOT EXISTS outcome_code TEXT,
    ADD COLUMN IF NOT EXISTS draft_evidence JSONB,
    ADD COLUMN IF NOT EXISTS acw_duration_source TEXT;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_acw_duration_source') THEN
        ALTER TABLE ai.acw_records ADD CONSTRAINT ck_acw_duration_source
            CHECK (acw_duration_source IS NULL OR acw_duration_source IN ('SERVER_MEASURED', 'CLIENT_REPORTED_LEGACY'));
    END IF;
END
$$;
-- Las duraciones previas las informaba el navegador: se etiquetan para no mezclarlas con mediciones del servidor
UPDATE ai.acw_records SET acw_duration_source = 'CLIENT_REPORTED_LEGACY'
 WHERE acw_duration_sec IS NOT NULL AND acw_duration_source IS NULL;

CREATE TABLE IF NOT EXISTS ai.acw_record_versions (
    tenant_id       UUID NOT NULL,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    acw_record_id   UUID NOT NULL,
    conversation_id UUID NOT NULL,
    version_number  INTEGER NOT NULL,
    version_kind    TEXT NOT NULL,
    summary_text    TEXT,
    structured      JSONB NOT NULL DEFAULT '{}'::jsonb,
    evidence        JSONB NOT NULL DEFAULT '[]'::jsonb,
    author_type     TEXT NOT NULL,
    author_user_id  UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, acw_record_id, version_number),
    CONSTRAINT ck_acwv_kind CHECK (version_kind IN ('SYSTEM_DRAFT', 'HUMAN_EDIT', 'FINAL_ACCEPTED', 'FINAL_EDITED', 'REJECTED')),
    CONSTRAINT ck_acwv_author CHECK (author_type IN ('SYSTEM', 'USER') AND (author_type = 'SYSTEM' OR author_user_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS ix_acwv_record ON ai.acw_record_versions (tenant_id, acw_record_id, version_number);

-- 4. Línea base de KPIs ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS analytics.kpi_baselines (
    tenant_id       UUID NOT NULL,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    kpi_code        TEXT NOT NULL,
    baseline_value  NUMERIC NOT NULL,
    unit            TEXT NOT NULL,
    method          TEXT NOT NULL,
    source          TEXT NOT NULL,
    valid_from      TIMESTAMPTZ NOT NULL DEFAULT now(),
    declared_by     UUID NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    CONSTRAINT ck_kpib_code CHECK (kpi_code IN ('ACW_MEDIAN_SEC', 'ACW_P90_SEC')),
    CONSTRAINT ck_kpib_value CHECK (baseline_value >= 0),
    CONSTRAINT ck_kpib_method CHECK (length(method) >= 10 AND length(source) >= 3)
);
CREATE INDEX IF NOT EXISTS ix_kpib_code ON analytics.kpi_baselines (tenant_id, kpi_code, valid_from DESC);

-- 5. RLS y privilegios -----------------------------------------------------------------------------
DO $$
DECLARE
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['ai.acw_record_versions', 'analytics.kpi_baselines']
    LOOP
        EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
        EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', t);
        EXECUTE format('CREATE POLICY tenant_isolation ON %s FOR ALL '
                       'USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id())', t);
        EXECUTE format('REVOKE ALL ON %s FROM PUBLIC', t);
    END LOOP;
END
$$;
-- Historiales inmutables: la aplicación solo inserta y lee
GRANT SELECT, INSERT ON ai.acw_record_versions, analytics.kpi_baselines TO omnicontact_app;
GRANT SELECT ON ai.acw_record_versions, analytics.kpi_baselines TO omnicontact_analytics_ro;

COMMIT;
