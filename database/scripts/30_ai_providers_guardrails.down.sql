-- ============================================================================
-- Reversión del script 30 (Fase 7). Restaura esquema, vista y valores del seed.
-- Se NIEGA si ya existen datos operativos de la Fase 7 (proveedores, despliegues, versiones,
-- controles de tenant, evaluaciones o interacciones creadas después del script 30): en ese caso
-- restaure el respaldo previo con pg_restore.
-- Ejecutar con: psql -v ON_ERROR_STOP=1 -f 30_ai_providers_guardrails.down.sql
-- ============================================================================

BEGIN;

DO $$
DECLARE
    v_new_interactions BIGINT;
    v_new_providers BIGINT;
    v_new_deployments BIGINT;
    v_new_versions BIGINT;
    v_controls BIGINT;
    v_runs BIGINT;
BEGIN
    IF to_regclass('ai.phase7_relabel_backup') IS NULL THEN
        RAISE EXCEPTION 'El script 30 no está aplicado (falta ai.phase7_relabel_backup)';
    END IF;
    SELECT count(*) INTO v_new_interactions FROM ai.ai_interactions i
     WHERE NOT EXISTS (SELECT 1 FROM ai.phase7_relabel_backup b WHERE b.table_name = 'ai_interactions' AND b.row_id = i.id);
    SELECT count(*) INTO v_new_providers FROM ai.ai_model_providers p
     WHERE NOT EXISTS (SELECT 1 FROM ai.phase7_relabel_backup b WHERE b.table_name = 'ai_model_providers' AND b.row_id = p.id);
    SELECT count(*) INTO v_new_deployments FROM ai.ai_model_deployments d
     WHERE NOT EXISTS (SELECT 1 FROM ai.phase7_relabel_backup b WHERE b.table_name = 'ai_model_deployments' AND b.row_id = d.id);
    SELECT (SELECT count(*) FROM ai.ai_agent_versions WHERE data_origin <> 'SEED_DEMO')
         + (SELECT count(*) FROM ai.ai_prompt_versions WHERE data_origin <> 'SEED_DEMO') INTO v_new_versions;
    SELECT count(*) INTO v_controls FROM ai.ai_tenant_controls;
    SELECT count(*) INTO v_runs FROM ai.ai_evaluation_runs WHERE data_origin <> 'SEED_DEMO';
    IF v_new_interactions + v_new_providers + v_new_deployments + v_new_versions + v_controls + v_runs > 0 THEN
        RAISE EXCEPTION 'Reversión rechazada: hay datos de la Fase 7 (interacciones=%, proveedores=%, despliegues=%, versiones=%, controles=%, evaluaciones=%). Restaure el respaldo previo con pg_restore.',
            v_new_interactions, v_new_providers, v_new_deployments, v_new_versions, v_controls, v_runs;
    END IF;
END
$$;

-- Vista de KPIs original
DO $$
DECLARE v_def TEXT;
BEGIN
    SELECT definition INTO v_def FROM ai.phase7_view_backup WHERE view_name = 'analytics.v_ai_performance_kpis';
    IF v_def IS NOT NULL THEN
        EXECUTE 'CREATE OR REPLACE VIEW analytics.v_ai_performance_kpis WITH (security_invoker = true) AS ' || rtrim(v_def, '; ');
    END IF;
END
$$;

-- Disparadores y funciones nuevas
DROP TRIGGER IF EXISTS trg_ai_00_autosend_tenant_policy ON ai.ai_interactions;
DROP TRIGGER IF EXISTS trg_ai_guard_blocked_approval ON ai.ai_interactions;
DROP TRIGGER IF EXISTS trg_ai_agent_version_approval ON ai.ai_agent_versions;
DROP TRIGGER IF EXISTS trg_ai_prompt_version_approval ON ai.ai_prompt_versions;
DROP FUNCTION IF EXISTS ai.enforce_autosend_tenant_policy();
DROP FUNCTION IF EXISTS ai.guard_blocked_interaction_approval();
DROP FUNCTION IF EXISTS ai.enforce_version_approval();
DROP INDEX IF EXISTS ai.ux_ai_agent_versions_one_active;


-- Columnas y restricciones
ALTER TABLE ai.ai_model_providers
    DROP CONSTRAINT IF EXISTS ck_aiprov_adapter_kind,
    DROP CONSTRAINT IF EXISTS ck_aiprov_approval_status,
    DROP CONSTRAINT IF EXISTS ck_aiprov_environment,
    DROP CONSTRAINT IF EXISTS ck_aiprov_data_origin,
    DROP CONSTRAINT IF EXISTS ck_aiprov_base_url,
    DROP CONSTRAINT IF EXISTS ck_aiprov_secret_ref,
    DROP CONSTRAINT IF EXISTS ck_aiprov_usable_has_adapter,
    DROP CONSTRAINT IF EXISTS ck_aiprov_approved_requires_contract,
    DROP CONSTRAINT IF EXISTS ck_aiprov_is_approved_coherent,
    DROP CONSTRAINT IF EXISTS ck_aiprov_claims_verified,
    DROP CONSTRAINT IF EXISTS ck_aiprov_production_approved,
    DROP CONSTRAINT IF EXISTS ck_aiprov_sod,
    DROP COLUMN IF EXISTS adapter_kind,
    DROP COLUMN IF EXISTS base_url,
    DROP COLUMN IF EXISTS approval_status,
    DROP COLUMN IF EXISTS environment,
    DROP COLUMN IF EXISTS contract_reference,
    DROP COLUMN IF EXISTS privacy_review_reference,
    DROP COLUMN IF EXISTS contract_terms_verified,
    DROP COLUMN IF EXISTS data_origin,
    DROP COLUMN IF EXISTS notes,
    DROP COLUMN IF EXISTS created_by,
    DROP COLUMN IF EXISTS approved_by,
    DROP COLUMN IF EXISTS approved_at;

ALTER TABLE ai.ai_model_deployments
    DROP CONSTRAINT IF EXISTS ck_aidep_data_origin,
    DROP CONSTRAINT IF EXISTS ck_aidep_pricing_source,
    DROP CONSTRAINT IF EXISTS ck_aidep_timeout,
    DROP CONSTRAINT IF EXISTS ck_aidep_cost_cap,
    DROP CONSTRAINT IF EXISTS ck_aidep_model_name,
    DROP COLUMN IF EXISTS data_origin,
    DROP COLUMN IF EXISTS pricing_source,
    DROP COLUMN IF EXISTS timeout_ms,
    DROP COLUMN IF EXISTS max_cost_usd_per_request,
    DROP COLUMN IF EXISTS created_by;

ALTER TABLE ai.ai_interactions
    DROP CONSTRAINT IF EXISTS ck_aiint_data_origin,
    DROP CONSTRAINT IF EXISTS ck_aiint_telemetry_status,
    DROP CONSTRAINT IF EXISTS ck_aiint_cost_source,
    DROP CONSTRAINT IF EXISTS ck_aiint_observed_has_tokens,
    DROP CONSTRAINT IF EXISTS ck_aiint_unavailable_no_numbers,
    DROP CONSTRAINT IF EXISTS ck_aiint_cost_has_source,
    DROP COLUMN IF EXISTS data_origin,
    DROP COLUMN IF EXISTS engine_mode,
    DROP COLUMN IF EXISTS provider_id,
    DROP COLUMN IF EXISTS observed_model,
    DROP COLUMN IF EXISTS telemetry_status,
    DROP COLUMN IF EXISTS cost_source,
    DROP COLUMN IF EXISTS provider_telemetry,
    DROP COLUMN IF EXISTS output_contract;
-- Valores originales (después de quitar las restricciones de la Fase 7)
SET LOCAL session_replication_role = replica;

-- Valores originales del seed
UPDATE ai.ai_model_providers p
   SET is_approved = (b.original ->> 'is_approved')::boolean,
       no_training_contract = (b.original ->> 'no_training_contract')::boolean,
       zero_data_retention = (b.original ->> 'zero_data_retention')::boolean
  FROM ai.phase7_relabel_backup b
 WHERE b.table_name = 'ai_model_providers' AND b.row_id = p.id;
UPDATE ai.ai_model_deployments d
   SET is_active = (b.original ->> 'is_active')::boolean
  FROM ai.phase7_relabel_backup b
 WHERE b.table_name = 'ai_model_deployments' AND b.row_id = d.id;
UPDATE ai.ai_interactions i
   SET input_tokens = COALESCE((b.original ->> 'input_tokens')::integer, 0),
       output_tokens = COALESCE((b.original ->> 'output_tokens')::integer, 0),
       cost_estimate_usd = COALESCE((b.original ->> 'cost_estimate_usd')::numeric, 0)
  FROM ai.phase7_relabel_backup b
 WHERE b.table_name = 'ai_interactions' AND b.row_id = i.id;

SET LOCAL session_replication_role = origin;

ALTER TABLE ai.ai_interactions
    ALTER COLUMN input_tokens SET DEFAULT 0,
    ALTER COLUMN output_tokens SET DEFAULT 0,
    ALTER COLUMN cost_estimate_usd SET DEFAULT 0,
    ALTER COLUMN input_tokens SET NOT NULL,
    ALTER COLUMN output_tokens SET NOT NULL,
    ALTER COLUMN cost_estimate_usd SET NOT NULL;

ALTER TABLE ai.ai_source_citations
    DROP CONSTRAINT IF EXISTS ck_aicit_data_origin,
    DROP CONSTRAINT IF EXISTS ck_aicit_snippet_verification,
    DROP CONSTRAINT IF EXISTS ck_aicit_grounding_requires_verification,
    DROP COLUMN IF EXISTS data_origin,
    DROP COLUMN IF EXISTS source_label,
    DROP COLUMN IF EXISTS document_title,
    DROP COLUMN IF EXISTS document_code,
    DROP COLUMN IF EXISTS version_number,
    DROP COLUMN IF EXISTS document_owner_id,
    DROP COLUMN IF EXISTS classification,
    DROP COLUMN IF EXISTS valid_from,
    DROP COLUMN IF EXISTS valid_to,
    DROP COLUMN IF EXISTS acl_roles,
    DROP COLUMN IF EXISTS locator,
    DROP COLUMN IF EXISTS snippet_verification;

ALTER TABLE ai.ai_agent_versions
    DROP CONSTRAINT IF EXISTS ck_aiav_data_origin,
    DROP COLUMN IF EXISTS data_origin,
    DROP COLUMN IF EXISTS runtime_limits,
    DROP COLUMN IF EXISTS allowed_tool_names,
    DROP COLUMN IF EXISTS change_summary,
    DROP COLUMN IF EXISTS approved_at,
    DROP COLUMN IF EXISTS published_by,
    DROP COLUMN IF EXISTS retired_at,
    DROP COLUMN IF EXISTS rollback_of_version_id;
ALTER TABLE ai.ai_prompt_versions
    DROP CONSTRAINT IF EXISTS ck_aipv_data_origin,
    DROP COLUMN IF EXISTS data_origin,
    DROP COLUMN IF EXISTS approved_at;

ALTER TABLE ai.ai_evaluation_runs
    DROP CONSTRAINT IF EXISTS ck_aievr_data_origin,
    DROP CONSTRAINT IF EXISTS ck_aievr_dataset_sha,
    DROP COLUMN IF EXISTS data_origin,
    DROP COLUMN IF EXISTS engine_mode,
    DROP COLUMN IF EXISTS dataset_sha256,
    DROP COLUMN IF EXISTS metrics;
ALTER TABLE ai.ai_cost_records
    DROP CONSTRAINT IF EXISTS ck_aicost_data_origin,
    DROP COLUMN IF EXISTS data_origin;

DROP TABLE IF EXISTS ai.ai_tenant_controls;

-- Permisos previos
GRANT DELETE ON ai.ai_model_providers, ai.ai_model_deployments, ai.ai_agent_versions, ai.ai_prompt_versions,
    ai.ai_interactions, ai.ai_source_citations, ai.ai_policy_decisions TO omnicontact_app, omnicontact_worker;

DROP TABLE IF EXISTS ai.phase7_view_backup;
DROP TABLE IF EXISTS ai.phase7_relabel_backup;

COMMIT;
