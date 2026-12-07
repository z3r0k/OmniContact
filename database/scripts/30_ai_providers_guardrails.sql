-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x
-- Script 30: IA real configurable, guardrails y telemetría observada (Fase 7, GAP-M07)
--
--  * Registro de proveedores neutral: protocolo HTTP (adaptador), URL base, referencia de secreto
--    (nunca el secreto), entorno y estado de aprobación. Un proveedor "aprobado" exige contrato y
--    revisión de privacidad registrados; un proveedor de prueba solo procesa datos SINTÉTICOS.
--  * Controles por tenant: kill switch general, proveedores de prueba solo con declaración de datos
--    sintéticos y AUTOENVÍO INHABILITADO hasta que exista política aprobada y calibración etiquetada.
--    El bloqueo del autoenvío lo impone la base (no solo la API).
--  * Versionado con segregación de funciones: una versión de agente o de prompt no se aprueba ni se
--    activa por quien la creó; una sola versión ACTIVA por agente; rollback trazable.
--  * Telemetría: tokens y costo pueden quedar NULL (no disponibles) en lugar de 0 inventado; estado
--    de telemetría y origen del costo explícitos.
--  * Citas técnicas completas (documento, versión, dueño, localizador real, vigencia, clasificación,
--    ACL y verificación del fragmento de apoyo).
--  * Datos del seed (proveedores Vertex "aprobados", consumo y evaluaciones) se re-etiquetan como
--    demostración SIN borrar nada. Los valores originales se guardan para la reversión.
--
-- Idempotente y atómico. Reversión: 30_ai_providers_guardrails.down.sql
-- ============================================================================

BEGIN;

DO $$
BEGIN
    IF to_regclass('knowledge.embedding_models') IS NULL THEN
        RAISE EXCEPTION 'El script 30 requiere el script 29 (knowledge.embedding_models)';
    END IF;
    IF to_regclass('ai.ai_model_providers') IS NULL THEN
        RAISE EXCEPTION 'El script 30 requiere el esquema ai';
    END IF;
END
$$;

-- 0. Respaldo de valores originales re-etiquetados (para la reversión) ----------------------------
CREATE TABLE IF NOT EXISTS ai.phase7_relabel_backup (
    table_name  TEXT NOT NULL,
    row_id      UUID NOT NULL,
    tenant_id   UUID,
    original    JSONB NOT NULL,
    saved_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (table_name, row_id)
);
CREATE TABLE IF NOT EXISTS ai.phase7_view_backup (
    view_name   TEXT PRIMARY KEY,
    definition  TEXT NOT NULL,
    saved_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
REVOKE ALL ON ai.phase7_relabel_backup, ai.phase7_view_backup FROM PUBLIC;
-- Respaldo con tenant_id: RLS forzado como toda tabla por organización (sin permisos para roles de la
-- aplicación; solo la migración de reversión, ejecutada por el propietario/superusuario, lo lee).
ALTER TABLE ai.phase7_relabel_backup ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai.phase7_relabel_backup FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_ai_phase7_relabel_backup ON ai.phase7_relabel_backup;
CREATE POLICY tenant_isolation_ai_phase7_relabel_backup ON ai.phase7_relabel_backup FOR ALL
    USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());

-- 1. Proveedores --------------------------------------------------------------------------------
ALTER TABLE ai.ai_model_providers
    ADD COLUMN IF NOT EXISTS adapter_kind TEXT NOT NULL DEFAULT 'NONE',
    ADD COLUMN IF NOT EXISTS base_url TEXT,
    ADD COLUMN IF NOT EXISTS approval_status TEXT NOT NULL DEFAULT 'BLOCKED_BY_DECISION',
    ADD COLUMN IF NOT EXISTS environment TEXT NOT NULL DEFAULT 'development',
    ADD COLUMN IF NOT EXISTS contract_reference TEXT,
    ADD COLUMN IF NOT EXISTS privacy_review_reference TEXT,
    ADD COLUMN IF NOT EXISTS contract_terms_verified BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS data_origin TEXT NOT NULL DEFAULT 'OPERATIONAL',
    ADD COLUMN IF NOT EXISTS notes TEXT,
    ADD COLUMN IF NOT EXISTS created_by UUID,
    ADD COLUMN IF NOT EXISTS approved_by UUID,
    ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;

-- Re-etiquetado del seed: ningún proveedor del seed tiene contrato, credencial ni adaptador reales
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_aiprov_approval_status') THEN
        INSERT INTO ai.phase7_relabel_backup (table_name, row_id, tenant_id, original)
        SELECT 'ai_model_providers', id, tenant_id,
               jsonb_build_object('is_approved', is_approved, 'no_training_contract', no_training_contract,
                                  'zero_data_retention', zero_data_retention)
        FROM ai.ai_model_providers
        ON CONFLICT DO NOTHING;

        UPDATE ai.ai_model_providers
           SET data_origin = 'SEED_DEMO', approval_status = 'DEMO_NOT_CONTRACTED', is_approved = false,
               no_training_contract = false, zero_data_retention = false, contract_terms_verified = false,
               notes = 'Seed de demostración: sin contrato, credencial ni adaptador verificables (Fase 7). '
                       || 'Valores declarados originalmente guardados en ai.phase7_relabel_backup.';

        ALTER TABLE ai.ai_model_providers
            ADD CONSTRAINT ck_aiprov_adapter_kind CHECK (adapter_kind IN
                ('NONE', 'GEMINI_GENERATE_CONTENT', 'OPENAI_CHAT_COMPLETIONS', 'ANTHROPIC_MESSAGES')),
            ADD CONSTRAINT ck_aiprov_approval_status CHECK (approval_status IN
                ('BLOCKED_BY_DECISION', 'DEMO_NOT_CONTRACTED', 'SANDBOX_SYNTHETIC_ONLY', 'APPROVED_PRODUCTION')),
            ADD CONSTRAINT ck_aiprov_environment CHECK (environment IN ('development', 'test', 'production')),
            ADD CONSTRAINT ck_aiprov_data_origin CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV')),
            -- HTTPS; HTTP solo hacia la propia máquina (servidor local u objeto de prueba) y nunca en producción.
            -- Nunca credenciales ni parámetros en la URL.
            ADD CONSTRAINT ck_aiprov_base_url CHECK (base_url IS NULL
                OR base_url ~ '^https://[^/@\s?#]+(/[^\s?#@]*)?$'
                OR (environment <> 'production' AND base_url ~ '^http://(127\.0\.0\.1|localhost)(:[0-9]{2,5})?(/[^\s?#@]*)?$')),
            -- Referencia de secreto, nunca el secreto
            ADD CONSTRAINT ck_aiprov_secret_ref CHECK (credentials_secret_ref ~ '^(env|file|sm)://[A-Za-z0-9_./-]{1,200}$'),
            -- Un proveedor utilizable necesita protocolo y URL
            ADD CONSTRAINT ck_aiprov_usable_has_adapter CHECK (
                approval_status NOT IN ('SANDBOX_SYNTHETIC_ONLY', 'APPROVED_PRODUCTION')
                OR (adapter_kind <> 'NONE' AND base_url IS NOT NULL)),
            -- "Aprobado" = contrato + revisión de privacidad + términos verificados + aprobador
            ADD CONSTRAINT ck_aiprov_approved_requires_contract CHECK (
                approval_status <> 'APPROVED_PRODUCTION'
                OR (contract_reference IS NOT NULL AND privacy_review_reference IS NOT NULL
                    AND contract_terms_verified AND approved_by IS NOT NULL AND approved_at IS NOT NULL)),
            ADD CONSTRAINT ck_aiprov_is_approved_coherent CHECK (NOT is_approved OR approval_status = 'APPROVED_PRODUCTION'),
            -- No-training / ZDR solo se declaran con términos verificados
            ADD CONSTRAINT ck_aiprov_claims_verified CHECK (
                contract_terms_verified OR (NOT no_training_contract AND NOT zero_data_retention)),
            -- En producción solo proveedores aprobados
            ADD CONSTRAINT ck_aiprov_production_approved CHECK (
                environment <> 'production' OR approval_status IN ('APPROVED_PRODUCTION', 'BLOCKED_BY_DECISION')),
            -- Aprobación con segregación de funciones
            ADD CONSTRAINT ck_aiprov_sod CHECK (approved_by IS NULL OR approved_by IS DISTINCT FROM created_by);
    END IF;
END
$$;

-- 2. Despliegues de modelo ----------------------------------------------------------------------
ALTER TABLE ai.ai_model_deployments
    ADD COLUMN IF NOT EXISTS data_origin TEXT NOT NULL DEFAULT 'OPERATIONAL',
    ADD COLUMN IF NOT EXISTS pricing_source TEXT NOT NULL DEFAULT 'UNVERIFIED',
    ADD COLUMN IF NOT EXISTS timeout_ms INTEGER NOT NULL DEFAULT 30000,
    ADD COLUMN IF NOT EXISTS max_cost_usd_per_request NUMERIC(10,6),
    ADD COLUMN IF NOT EXISTS created_by UUID;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_aidep_pricing_source') THEN
        INSERT INTO ai.phase7_relabel_backup (table_name, row_id, tenant_id, original)
        SELECT 'ai_model_deployments', id, tenant_id, jsonb_build_object('is_active', is_active)
        FROM ai.ai_model_deployments
        ON CONFLICT DO NOTHING;

        UPDATE ai.ai_model_deployments SET data_origin = 'SEED_DEMO', is_active = false;

        ALTER TABLE ai.ai_model_deployments
            ADD CONSTRAINT ck_aidep_data_origin CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV')),
            -- UNVERIFIED: tarifa sin respaldo; el costo calculado se marca como estimación no verificada
            ADD CONSTRAINT ck_aidep_pricing_source CHECK (pricing_source IN ('UNVERIFIED', 'PUBLIC_LIST_PRICE', 'CONTRACT')),
            ADD CONSTRAINT ck_aidep_timeout CHECK (timeout_ms BETWEEN 1000 AND 120000),
            ADD CONSTRAINT ck_aidep_cost_cap CHECK (max_cost_usd_per_request IS NULL OR max_cost_usd_per_request > 0),
            ADD CONSTRAINT ck_aidep_model_name CHECK (model_name ~ '^[A-Za-z0-9_.:@/-]{1,120}$');
    END IF;
END
$$;

-- 3. Controles por tenant -----------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ai.ai_tenant_controls (
    tenant_id                   UUID PRIMARY KEY REFERENCES platform.tenants(id),
    kill_switch_engaged         BOOLEAN NOT NULL DEFAULT false,
    kill_switch_reason          TEXT,
    -- Proveedores de prueba (SANDBOX_SYNTHETIC_ONLY): solo si alguien declara que el tenant usa datos sintéticos
    sandbox_providers_allowed   BOOLEAN NOT NULL DEFAULT false,
    synthetic_data_attested_by  UUID,
    synthetic_data_attested_at  TIMESTAMPTZ,
    -- Autoenvío: inhabilitado hasta política aprobada y calibración con dataset etiquetado
    autosend_enabled            BOOLEAN NOT NULL DEFAULT false,
    autosend_policy_ref         TEXT,
    autosend_calibration_run_id UUID,
    autosend_approved_by        UUID,
    autosend_approved_at        TIMESTAMPTZ,
    updated_by                  UUID,
    updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (NOT kill_switch_engaged OR kill_switch_reason IS NOT NULL),
    CHECK (NOT sandbox_providers_allowed OR (synthetic_data_attested_by IS NOT NULL AND synthetic_data_attested_at IS NOT NULL)),
    CHECK (NOT autosend_enabled OR (autosend_policy_ref IS NOT NULL AND autosend_calibration_run_id IS NOT NULL
                                    AND autosend_approved_by IS NOT NULL AND autosend_approved_at IS NOT NULL))
);
ALTER TABLE ai.ai_tenant_controls ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai.ai_tenant_controls FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_ai_ai_tenant_controls ON ai.ai_tenant_controls;
CREATE POLICY tenant_isolation_ai_ai_tenant_controls ON ai.ai_tenant_controls FOR ALL
    USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
GRANT SELECT ON ai.ai_tenant_controls TO omnicontact_app, omnicontact_worker, omnicontact_analytics_ro;
GRANT INSERT, UPDATE ON ai.ai_tenant_controls TO omnicontact_app;

-- 4. Interacciones: telemetría observada y contrato de salida ------------------------------------
ALTER TABLE ai.ai_interactions
    ALTER COLUMN input_tokens DROP NOT NULL,
    ALTER COLUMN output_tokens DROP NOT NULL,
    ALTER COLUMN cost_estimate_usd DROP NOT NULL,
    ALTER COLUMN input_tokens DROP DEFAULT,
    ALTER COLUMN output_tokens DROP DEFAULT,
    ALTER COLUMN cost_estimate_usd DROP DEFAULT,
    ADD COLUMN IF NOT EXISTS data_origin TEXT NOT NULL DEFAULT 'OPERATIONAL',
    ADD COLUMN IF NOT EXISTS engine_mode TEXT,
    ADD COLUMN IF NOT EXISTS provider_id UUID,
    ADD COLUMN IF NOT EXISTS observed_model TEXT,
    ADD COLUMN IF NOT EXISTS telemetry_status TEXT NOT NULL DEFAULT 'UNAVAILABLE',
    ADD COLUMN IF NOT EXISTS cost_source TEXT NOT NULL DEFAULT 'UNAVAILABLE',
    ADD COLUMN IF NOT EXISTS provider_telemetry JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS output_contract JSONB;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_aiint_telemetry_status') THEN
        INSERT INTO ai.phase7_relabel_backup (table_name, row_id, tenant_id, original)
        SELECT 'ai_interactions', id, tenant_id,
               jsonb_build_object('input_tokens', input_tokens, 'output_tokens', output_tokens, 'cost_estimate_usd', cost_estimate_usd)
        FROM ai.ai_interactions
        ON CONFLICT DO NOTHING;

        -- El re-etiquetado no debe re-evaluar los guardrails de autoenvío sobre filas históricas
        SET LOCAL session_replication_role = replica;
        -- Filas del motor por reglas (antes de la Fase 7): 0 tokens/0 USD eran valores fijos → no disponibles
        UPDATE ai.ai_interactions
           SET engine_mode = confidence_signals ->> 'engineMode', telemetry_status = 'UNAVAILABLE', cost_source = 'UNAVAILABLE',
               input_tokens = NULL, output_tokens = NULL, cost_estimate_usd = NULL
         WHERE confidence_signals ? 'engineMode';
        -- Filas del seed: tokens y costos inventados
        UPDATE ai.ai_interactions
           SET data_origin = 'SEED_DEMO', telemetry_status = 'SEED_DEMO', cost_source = 'SEED_DEMO', engine_mode = 'SEED_DEMO'
         WHERE NOT (confidence_signals ? 'engineMode');
        SET LOCAL session_replication_role = origin;

        ALTER TABLE ai.ai_interactions
            ADD CONSTRAINT ck_aiint_data_origin CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV')),
            ADD CONSTRAINT ck_aiint_telemetry_status CHECK (telemetry_status IN ('OBSERVED', 'PARTIAL', 'UNAVAILABLE', 'SEED_DEMO')),
            ADD CONSTRAINT ck_aiint_cost_source CHECK (cost_source IN
                ('CONTRACT_RATE_X_OBSERVED_TOKENS', 'LIST_RATE_X_OBSERVED_TOKENS', 'UNVERIFIED_RATE_X_OBSERVED_TOKENS', 'UNAVAILABLE', 'SEED_DEMO')),
            -- OBSERVED exige los conteos del proveedor; UNAVAILABLE no admite números
            ADD CONSTRAINT ck_aiint_observed_has_tokens CHECK (
                telemetry_status <> 'OBSERVED' OR (input_tokens IS NOT NULL AND output_tokens IS NOT NULL)),
            ADD CONSTRAINT ck_aiint_unavailable_no_numbers CHECK (
                telemetry_status <> 'UNAVAILABLE' OR (input_tokens IS NULL AND output_tokens IS NULL)),
            ADD CONSTRAINT ck_aiint_cost_has_source CHECK (
                (cost_estimate_usd IS NULL) = (cost_source = 'UNAVAILABLE') OR cost_source = 'SEED_DEMO');
    END IF;
END
$$;

-- Autoenvío: la base lo rechaza mientras el tenant no tenga política aprobada y calibrada
CREATE OR REPLACE FUNCTION ai.enforce_autosend_tenant_policy()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, ai, platform
AS $$
BEGIN
    IF TG_OP = 'UPDATE'
       AND NEW.auto_sent IS NOT DISTINCT FROM OLD.auto_sent
       AND NEW.auto_send_allowed IS NOT DISTINCT FROM OLD.auto_send_allowed THEN
        RETURN NEW;
    END IF;
    IF NEW.auto_sent OR NEW.auto_send_allowed OR NEW.automation_level = 'LEVEL_A_AUTO_SEND' THEN
        IF NOT EXISTS (SELECT 1 FROM ai.ai_tenant_controls tc
                       WHERE tc.tenant_id = NEW.tenant_id AND tc.autosend_enabled AND NOT tc.kill_switch_engaged) THEN
            RAISE EXCEPTION 'Guardrail IA (Fase 7): autoenvío y Nivel A inhabilitados para el tenant hasta contar con política aprobada y calibración etiquetada'
                USING ERRCODE = 'P0001';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
-- Prefijo 00: PostgreSQL dispara los triggers BEFORE en orden alfabético; esta compuerta (la más externa) va primero.
DROP TRIGGER IF EXISTS trg_ai_00_autosend_tenant_policy ON ai.ai_interactions;
CREATE TRIGGER trg_ai_00_autosend_tenant_policy
    BEFORE INSERT OR UPDATE ON ai.ai_interactions
    FOR EACH ROW EXECUTE FUNCTION ai.enforce_autosend_tenant_policy();

-- Una respuesta bloqueada o abstenida nunca se aprueba ni se envía (además del 409 de la API)
CREATE OR REPLACE FUNCTION ai.guard_blocked_interaction_approval()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, ai
AS $$
BEGIN
    IF NEW.approved_by_user_id IS NOT NULL AND OLD.approved_by_user_id IS NULL
       AND (NEW.abstained OR NEW.prompt_injection_detected OR NEW.automation_level IN ('LEVEL_D_BLOCKED', 'LEVEL_C_HUMAN_ONLY')) THEN
        RAISE EXCEPTION 'Guardrail IA (Fase 7): una respuesta bloqueada, abstenida o de atención exclusivamente humana no puede aprobarse'
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_ai_guard_blocked_approval ON ai.ai_interactions;
CREATE TRIGGER trg_ai_guard_blocked_approval
    BEFORE UPDATE OF approved_by_user_id ON ai.ai_interactions
    FOR EACH ROW EXECUTE FUNCTION ai.guard_blocked_interaction_approval();

-- 5. Citas técnicas completas -------------------------------------------------------------------
ALTER TABLE ai.ai_source_citations
    ADD COLUMN IF NOT EXISTS data_origin TEXT NOT NULL DEFAULT 'OPERATIONAL',
    ADD COLUMN IF NOT EXISTS source_label TEXT,
    ADD COLUMN IF NOT EXISTS document_title TEXT,
    ADD COLUMN IF NOT EXISTS document_code TEXT,
    ADD COLUMN IF NOT EXISTS version_number INTEGER,
    ADD COLUMN IF NOT EXISTS document_owner_id UUID,
    ADD COLUMN IF NOT EXISTS classification platform.data_classification,
    ADD COLUMN IF NOT EXISTS valid_from TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS valid_to TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS acl_roles TEXT[],
    ADD COLUMN IF NOT EXISTS locator JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS snippet_verification TEXT NOT NULL DEFAULT 'NOT_VERIFIED';

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_aicit_snippet_verification') THEN
        UPDATE ai.ai_source_citations sc
           SET data_origin = 'SEED_DEMO', snippet_verification = 'SEED_DEMO'
          FROM ai.ai_interactions i
         WHERE i.tenant_id = sc.tenant_id AND i.id = sc.ai_interaction_id AND i.data_origin = 'SEED_DEMO';
        -- Citas del motor por reglas: el fragmento era el inicio literal del chunk recuperado
        UPDATE ai.ai_source_citations SET snippet_verification = 'EXTRACTIVE_CHUNK_PREFIX'
         WHERE data_origin = 'OPERATIONAL';
        ALTER TABLE ai.ai_source_citations
            ADD CONSTRAINT ck_aicit_data_origin CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV')),
            -- VERBATIM_MATCH: la cita del modelo aparece literalmente en el fragmento autorizado
            ADD CONSTRAINT ck_aicit_snippet_verification CHECK (snippet_verification IN
                ('VERBATIM_MATCH', 'EXTRACTIVE_CHUNK_PREFIX', 'NOT_VERIFIED', 'SEED_DEMO')),
            ADD CONSTRAINT ck_aicit_grounding_requires_verification CHECK (
                NOT grounding_verified OR snippet_verification IN ('VERBATIM_MATCH', 'EXTRACTIVE_CHUNK_PREFIX', 'SEED_DEMO'));
    END IF;
END
$$;

-- 6. Versionado con aprobación y rollback -------------------------------------------------------
ALTER TABLE ai.ai_agent_versions
    ADD COLUMN IF NOT EXISTS data_origin TEXT NOT NULL DEFAULT 'OPERATIONAL',
    ADD COLUMN IF NOT EXISTS runtime_limits JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS allowed_tool_names TEXT[] NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS change_summary TEXT,
    ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS published_by UUID,
    ADD COLUMN IF NOT EXISTS retired_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS rollback_of_version_id UUID;
ALTER TABLE ai.ai_prompt_versions
    ADD COLUMN IF NOT EXISTS data_origin TEXT NOT NULL DEFAULT 'OPERATIONAL',
    ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_aiav_data_origin') THEN
        UPDATE ai.ai_agent_versions SET data_origin = 'SEED_DEMO';
        UPDATE ai.ai_prompt_versions SET data_origin = 'SEED_DEMO';
        ALTER TABLE ai.ai_agent_versions
            ADD CONSTRAINT ck_aiav_data_origin CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV'));
        ALTER TABLE ai.ai_prompt_versions
            ADD CONSTRAINT ck_aipv_data_origin CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV'));
    END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS ux_ai_agent_versions_one_active
    ON ai.ai_agent_versions (tenant_id, ai_agent_id) WHERE status = 'ACTIVE';

CREATE OR REPLACE FUNCTION ai.enforce_version_approval()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, ai
AS $$
BEGIN
    IF NEW.data_origin = 'SEED_DEMO' THEN
        IF TG_OP = 'INSERT' THEN
            RAISE EXCEPTION 'No se crean versiones con origen SEED_DEMO después de la Fase 7' USING ERRCODE = '22023';
        END IF;
        -- Las versiones del seed solo pueden retirarse
        IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status NOT IN ('RETIRED') THEN
            RAISE EXCEPTION 'Una versión de demostración solo puede retirarse' USING ERRCODE = '55000';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.status IN ('APPROVED', 'ACTIVE')
       AND (TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status) THEN
        IF NEW.approved_by IS NULL THEN
            RAISE EXCEPTION 'La versión requiere aprobación registrada antes de %', NEW.status USING ERRCODE = '55000';
        END IF;
        IF NEW.approved_by IS NOT DISTINCT FROM NEW.created_by THEN
            RAISE EXCEPTION 'Segregación de funciones: quien crea una versión no puede aprobarla' USING ERRCODE = '42501';
        END IF;
    END IF;
    -- Contenido inmutable fuera de borrador
    IF TG_OP = 'UPDATE' AND OLD.status NOT IN ('DRAFT') THEN
        IF TG_TABLE_NAME = 'ai_agent_versions' THEN
            IF NEW.model_deployment_id IS DISTINCT FROM OLD.model_deployment_id
               OR NEW.prompt_version_id IS DISTINCT FROM OLD.prompt_version_id
               OR NEW.policy_version IS DISTINCT FROM OLD.policy_version
               OR NEW.confidence_thresholds IS DISTINCT FROM OLD.confidence_thresholds
               OR to_jsonb(NEW) -> 'runtime_limits' IS DISTINCT FROM to_jsonb(OLD) -> 'runtime_limits'
               OR to_jsonb(NEW) -> 'allowed_tool_names' IS DISTINCT FROM to_jsonb(OLD) -> 'allowed_tool_names' THEN
                RAISE EXCEPTION 'Una versión aprobada es inmutable; cree una nueva versión' USING ERRCODE = '55000';
            END IF;
        ELSE
            IF to_jsonb(NEW) -> 'system_instructions' IS DISTINCT FROM to_jsonb(OLD) -> 'system_instructions'
               OR to_jsonb(NEW) -> 'guardrail_policy' IS DISTINCT FROM to_jsonb(OLD) -> 'guardrail_policy'
               OR to_jsonb(NEW) -> 'output_schema' IS DISTINCT FROM to_jsonb(OLD) -> 'output_schema'
               OR to_jsonb(NEW) -> 'temperature' IS DISTINCT FROM to_jsonb(OLD) -> 'temperature' THEN
                RAISE EXCEPTION 'Una versión de prompt aprobada es inmutable; cree una nueva versión' USING ERRCODE = '55000';
            END IF;
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_ai_agent_version_approval ON ai.ai_agent_versions;
CREATE TRIGGER trg_ai_agent_version_approval
    BEFORE INSERT OR UPDATE ON ai.ai_agent_versions
    FOR EACH ROW EXECUTE FUNCTION ai.enforce_version_approval();
DROP TRIGGER IF EXISTS trg_ai_prompt_version_approval ON ai.ai_prompt_versions;
CREATE TRIGGER trg_ai_prompt_version_approval
    BEFORE INSERT OR UPDATE ON ai.ai_prompt_versions
    FOR EACH ROW EXECUTE FUNCTION ai.enforce_version_approval();

-- 7. Evaluaciones y costos: separar demostración de lo observado ---------------------------------
ALTER TABLE ai.ai_evaluation_runs
    ADD COLUMN IF NOT EXISTS data_origin TEXT NOT NULL DEFAULT 'OPERATIONAL',
    ADD COLUMN IF NOT EXISTS engine_mode TEXT,
    ADD COLUMN IF NOT EXISTS dataset_sha256 TEXT,
    ADD COLUMN IF NOT EXISTS metrics JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE ai.ai_cost_records
    ADD COLUMN IF NOT EXISTS data_origin TEXT NOT NULL DEFAULT 'OPERATIONAL';

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_aievr_data_origin') THEN
        UPDATE ai.ai_evaluation_runs SET data_origin = 'SEED_DEMO', engine_mode = 'SEED_DEMO';
        UPDATE ai.ai_cost_records SET data_origin = 'SEED_DEMO';
        ALTER TABLE ai.ai_evaluation_runs
            ADD CONSTRAINT ck_aievr_data_origin CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV')),
            ADD CONSTRAINT ck_aievr_dataset_sha CHECK (dataset_sha256 IS NULL OR dataset_sha256 ~ '^[0-9a-f]{64}$');
        ALTER TABLE ai.ai_cost_records
            ADD CONSTRAINT ck_aicost_data_origin CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV'));
    END IF;
END
$$;

-- 8. KPIs de IA sin datos de demostración --------------------------------------------------------
DO $$
DECLARE
    v_def TEXT;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM ai.phase7_view_backup WHERE view_name = 'analytics.v_ai_performance_kpis') THEN
        v_def := pg_get_viewdef('analytics.v_ai_performance_kpis'::regclass, false);
        IF (SELECT count(*) FROM regexp_matches(v_def, 'GROUP BY', 'g')) <> 1 THEN
            RAISE EXCEPTION 'Definición inesperada de analytics.v_ai_performance_kpis (se esperaba un único GROUP BY)';
        END IF;
        INSERT INTO ai.phase7_view_backup (view_name, definition) VALUES ('analytics.v_ai_performance_kpis', v_def);
        EXECUTE 'CREATE OR REPLACE VIEW analytics.v_ai_performance_kpis WITH (security_invoker = true) AS '
             || regexp_replace(rtrim(v_def, '; '), '\s+GROUP BY', E'\n  WHERE i.data_origin = ''OPERATIONAL''\n  GROUP BY');
    END IF;
END
$$;

-- 9. Permisos de la aplicación ------------------------------------------------------------------
GRANT SELECT, INSERT, UPDATE ON ai.ai_model_providers, ai.ai_model_deployments TO omnicontact_app;
GRANT SELECT, INSERT, UPDATE ON ai.ai_agent_versions, ai.ai_prompt_versions TO omnicontact_app;
REVOKE DELETE ON ai.ai_model_providers, ai.ai_model_deployments, ai.ai_agent_versions, ai.ai_prompt_versions,
    ai.ai_interactions, ai.ai_source_citations, ai.ai_policy_decisions FROM omnicontact_app, omnicontact_worker;

COMMENT ON COLUMN ai.ai_model_providers.credentials_secret_ref IS
    'Referencia (env://VAR, file://ruta, sm://...) — nunca el secreto. La API la resuelve en tiempo de ejecución.';
COMMENT ON COLUMN ai.ai_interactions.telemetry_status IS
    'OBSERVED: tokens reportados por el proveedor. UNAVAILABLE: sin proveedor (no se inventan números). SEED_DEMO: datos de demostración.';

COMMIT;
