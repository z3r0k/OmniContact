-- ============================================================================
-- Reversión del script 27 (Fase 4: calendarios hábiles, SLA versionado, alertas y evidencia).
--
-- SE NIEGA a revertir si ya existe información creada con la Fase 4 (calendarios, SLA hábiles,
-- alertas, pausas, evidencias de comunicación o políticas creadas por la API): revertir la
-- borraría. En ese caso, conserve el esquema y desactive el monitor SLA del worker.
-- Restaura la cita legal original del seed en legal_reference.
-- ============================================================================

BEGIN;

DO $$
DECLARE
    n_cal   BIGINT; n_bus BIGINT; n_alert BIGINT; n_pause BIGINT; n_comm BIGINT; n_deliv BIGINT; n_pol BIGINT;
BEGIN
    SELECT count(*) INTO n_cal   FROM cases.business_calendars;
    SELECT count(*) INTO n_bus   FROM cases.sla_instances WHERE calc_mode <> 'LEGACY_RUNNING_MINUTES';
    SELECT count(*) INTO n_alert FROM cases.sla_alerts;
    SELECT count(*) INTO n_pause FROM cases.sla_pause_events;
    SELECT count(*) INTO n_comm  FROM cases.case_communications WHERE evidence_status <> 'LEGACY_UNVERIFIED';
    SELECT count(*) INTO n_deliv FROM cases.case_communication_delivery_events;
    SELECT count(*) INTO n_pol   FROM cases.sla_policies WHERE status <> 'SYNTHETIC_PENDING_LEGAL' OR version > 1;
    IF n_cal + n_bus + n_alert + n_pause + n_comm + n_deliv + n_pol > 0 THEN
        RAISE EXCEPTION 'Reversión bloqueada: hay información de la Fase 4 (% calendario(s), % SLA hábil(es), % alerta(s), % pausa(s), % comunicación(es) con evidencia, % evento(s) de entrega, % política(s) nuevas). Revertir la destruiría.',
            n_cal, n_bus, n_alert, n_pause, n_comm, n_deliv, n_pol;
    END IF;
END
$$;

-- Vista original (script 18)
DROP VIEW IF EXISTS analytics.v_pqrs_coordination_backlog;
CREATE VIEW analytics.v_pqrs_coordination_backlog
WITH (security_invoker = true) AS
SELECT
    pc.tenant_id,
    pc.id AS case_id,
    pc.case_number,
    pc.pqrs_type,
    cc.name AS category_name,
    pc.responsible_process,
    pc.root_cause_code,
    pc.product_code,
    pc.priority,
    pc.status,
    pc.assigned_team_id,
    pc.assigned_user_id,
    pc.received_at,
    pc.due_at,
    ROUND(EXTRACT(EPOCH FROM (now() - pc.received_at)) / 3600.0, 2) AS aging_hours,
    ROUND(EXTRACT(EPOCH FROM (pc.due_at - now())) / 3600.0, 2) AS sla_hours_remaining,
    CASE
        WHEN pc.status IN ('RESOLVED', 'CLOSED', 'CANCELLED') THEN 'CLOSED_OR_RESOLVED'
        WHEN pc.due_at IS NULL THEN 'NO_SLA'
        WHEN now() > pc.due_at THEN 'BREACHED'
        WHEN now() >= pc.due_at - interval '4 hours' THEN 'AT_RISK'
        ELSE 'ON_TRACK'
    END AS sla_health_status,
    COALESCE(si.current_escalation_level, 0) AS escalation_level,
    COALESCE(wi_agg.open_work_items, 0) AS open_work_items
FROM cases.pqrs_cases pc
JOIN cases.case_categories cc
  ON cc.tenant_id = pc.tenant_id AND cc.id = pc.category_id
LEFT JOIN cases.sla_instances si
  ON si.tenant_id = pc.tenant_id AND si.case_id = pc.id
LEFT JOIN LATERAL (
    SELECT COUNT(*) AS open_work_items
    FROM cases.work_items wi
    WHERE wi.tenant_id = pc.tenant_id
      AND wi.case_id = pc.id
      AND wi.status NOT IN ('RESOLVED', 'CLOSED', 'CANCELLED')
) wi_agg ON true;
GRANT SELECT ON analytics.v_pqrs_coordination_backlog TO omnicontact_app, omnicontact_worker, omnicontact_analytics_ro;

-- Triggers y funciones
DROP TRIGGER IF EXISTS trg_pqrs_sla_apply ON cases.pqrs_cases;
DROP TRIGGER IF EXISTS trg_pqrs_sla_instance ON cases.pqrs_cases;
DROP TRIGGER IF EXISTS trg_pqrs_sla_pause ON cases.pqrs_cases;
DROP TRIGGER IF EXISTS trg_sla_policies_guard ON cases.sla_policies;
DROP TRIGGER IF EXISTS trg_sla_policies_audit ON cases.sla_policies;
DROP TRIGGER IF EXISTS trg_case_communications_guard ON cases.case_communications;
DROP TRIGGER IF EXISTS trg_case_communications_insert ON cases.case_communications;
DROP FUNCTION IF EXISTS cases.sla_due_tenants();
DROP FUNCTION IF EXISTS cases.sla_snapshot(UUID, TIMESTAMPTZ);
DROP FUNCTION IF EXISTS cases.sla_pause_resume();
DROP FUNCTION IF EXISTS cases.create_sla_instance();
DROP FUNCTION IF EXISTS cases.apply_sla_on_case_insert();
DROP FUNCTION IF EXISTS cases.compute_sla_plan(UUID, TEXT, TIMESTAMPTZ);
DROP FUNCTION IF EXISTS cases.resolve_sla_policy(cases.pqrs_type, UUID, cases.priority_level, TEXT, TEXT, TEXT, TIMESTAMPTZ);
DROP FUNCTION IF EXISTS cases.guard_sla_policy();
DROP FUNCTION IF EXISTS cases.guard_case_communication();
DROP FUNCTION IF EXISTS cases.on_case_communication_insert();

-- Tablas nuevas (vacías, comprobado arriba)
DROP TABLE IF EXISTS cases.case_communication_delivery_events;
DROP FUNCTION IF EXISTS cases.on_delivery_event_insert();
DROP TABLE IF EXISTS cases.sla_alerts;
DROP TABLE IF EXISTS cases.sla_pause_events;

-- Instancias: columnas nuevas
ALTER TABLE cases.sla_instances DROP CONSTRAINT IF EXISTS sla_instances_business_check;
ALTER TABLE cases.sla_instances DROP CONSTRAINT IF EXISTS sla_instances_calendar_fk;
ALTER TABLE cases.sla_instances DROP CONSTRAINT IF EXISTS sla_instances_calc_mode_check;
ALTER TABLE cases.sla_instances
    DROP COLUMN IF EXISTS calc_mode, DROP COLUMN IF EXISTS policy_version, DROP COLUMN IF EXISTS policy_status,
    DROP COLUMN IF EXISTS calendar_id, DROP COLUMN IF EXISTS calendar_version, DROP COLUMN IF EXISTS calendar_status,
    DROP COLUMN IF EXISTS timezone, DROP COLUMN IF EXISTS started_at, DROP COLUMN IF EXISTS first_response_target_minutes,
    DROP COLUMN IF EXISTS resolution_target_minutes, DROP COLUMN IF EXISTS warning_threshold_pct,
    DROP COLUMN IF EXISTS first_response_at, DROP COLUMN IF EXISTS first_response_breached_at,
    DROP COLUMN IF EXISTS pause_remaining_first_minutes, DROP COLUMN IF EXISTS pause_remaining_resolution_minutes,
    DROP COLUMN IF EXISTS paused_business_minutes;
ALTER TABLE cases.sla_instances ALTER COLUMN first_response_due_at SET NOT NULL;
ALTER TABLE cases.sla_instances ALTER COLUMN resolution_due_at SET NOT NULL;

-- Calendarios (vacíos)
DROP TABLE IF EXISTS cases.business_calendar_exceptions;
DROP TABLE IF EXISTS cases.business_calendar_hours;
DROP TABLE IF EXISTS cases.business_calendars;
DROP FUNCTION IF EXISTS cases.log_sla_config_change();
DROP FUNCTION IF EXISTS cases.check_calendar_overlap();
DROP FUNCTION IF EXISTS cases.guard_business_calendar();
DROP FUNCTION IF EXISTS cases.guard_calendar_detail();
DROP FUNCTION IF EXISTS cases.resolve_business_calendar(TEXT, TEXT, TIMESTAMPTZ);
DROP FUNCTION IF EXISTS cases.business_add_minutes(UUID, TIMESTAMPTZ, NUMERIC);
DROP FUNCTION IF EXISTS cases.business_minutes_between(UUID, TIMESTAMPTZ, TIMESTAMPTZ);
DROP FUNCTION IF EXISTS cases.calendar_working_time(UUID, TIMESTAMPTZ, TIMESTAMPTZ);
DROP FUNCTION IF EXISTS cases.session_is_superuser();

-- Políticas: cita legal original restaurada, columnas nuevas fuera
UPDATE cases.sla_policies SET legal_reference = legacy_legal_reference_unverified
 WHERE legal_reference IS NULL AND legacy_legal_reference_unverified IS NOT NULL;
DROP INDEX IF EXISTS cases.ux_sla_policies_key_version;
ALTER TABLE cases.sla_policies DROP CONSTRAINT IF EXISTS sla_policies_status_check;
ALTER TABLE cases.sla_policies DROP CONSTRAINT IF EXISTS sla_policies_effective_check;
ALTER TABLE cases.sla_policies
    DROP COLUMN IF EXISTS policy_key, DROP COLUMN IF EXISTS version, DROP COLUMN IF EXISTS status,
    DROP COLUMN IF EXISTS calendar_code, DROP COLUMN IF EXISTS product_code, DROP COLUMN IF EXISTS responsible_process,
    DROP COLUMN IF EXISTS pause_on_statuses, DROP COLUMN IF EXISTS unassigned_alert_minutes, DROP COLUMN IF EXISTS effective_from,
    DROP COLUMN IF EXISTS effective_to, DROP COLUMN IF EXISTS contract_ref, DROP COLUMN IF EXISTS created_by_user_id,
    DROP COLUMN IF EXISTS approved_by_user_id, DROP COLUMN IF EXISTS approval_reference, DROP COLUMN IF EXISTS approved_at,
    DROP COLUMN IF EXISTS retired_at, DROP COLUMN IF EXISTS legacy_legal_reference_unverified;
COMMENT ON COLUMN cases.sla_policies.first_response_minutes IS NULL;
COMMENT ON COLUMN cases.sla_policies.resolution_minutes IS NULL;

-- Comunicaciones: columnas nuevas fuera (las filas legado no cambiaron de contenido)
ALTER TABLE cases.case_communications DROP CONSTRAINT IF EXISTS case_communications_kind_check;
ALTER TABLE cases.case_communications DROP CONSTRAINT IF EXISTS case_communications_delivery_check;
ALTER TABLE cases.case_communications DROP CONSTRAINT IF EXISTS case_communications_evidence_check;
ALTER TABLE cases.case_communications
    DROP COLUMN IF EXISTS kind, DROP COLUMN IF EXISTS content_sha256, DROP COLUMN IF EXISTS content_ref,
    DROP COLUMN IF EXISTS provider_name, DROP COLUMN IF EXISTS provider_message_id, DROP COLUMN IF EXISTS delivery_status,
    DROP COLUMN IF EXISTS delivery_status_at, DROP COLUMN IF EXISTS notification_result, DROP COLUMN IF EXISTS evidence_status,
    DROP COLUMN IF EXISTS correlation_id;
GRANT UPDATE, DELETE ON cases.case_communications TO omnicontact_app, omnicontact_worker;
GRANT DELETE ON cases.sla_instances TO omnicontact_app, omnicontact_worker;
GRANT INSERT, UPDATE, DELETE ON cases.sla_policies TO omnicontact_worker;

-- Permiso
DELETE FROM iam.role_permissions rp USING iam.permissions p
 WHERE rp.permission_id = p.id AND p.code = 'cases.sla.manage';
DELETE FROM iam.permissions WHERE code = 'cases.sla.manage';

COMMIT;
