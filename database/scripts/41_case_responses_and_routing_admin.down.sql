-- ============================================================================
-- 41_case_responses_and_routing_admin.down.sql — reversión de F13-07 y F13-08
-- Se niega si hay respuestas, entregas o eventos que perderían su enlace o su estado real, o políticas
-- puestas en vigor con cuatro ojos. En ese caso: restaurar el respaldo previo.
-- ============================================================================
BEGIN;

DO $$
DECLARE
    n BIGINT;
BEGIN
    SELECT (SELECT count(*) FROM cases.case_responses)
         + (SELECT count(*) FROM channel.outbound_deliveries WHERE case_communication_id IS NOT NULL)
         + (SELECT count(*) FROM cases.case_communications WHERE delivery_status IN ('BLOCKED', 'UNCONFIRMED'))
         + (SELECT count(*) FROM cases.case_communication_delivery_events
             WHERE source = 'DELIVERY_SYSTEM' OR delivery_status IN ('BLOCKED', 'UNCONFIRMED'))
         + (SELECT count(*) FROM conversation.conversations WHERE data_origin = 'CASE_OUTBOUND')
         + (SELECT count(*) FROM routing.routing_policy_versions
             WHERE activated_by IS NOT NULL OR retired_at IS NOT NULL OR simulated_at IS NOT NULL OR change_reason IS NOT NULL)
      INTO n;
    IF n > 0 THEN
        RAISE EXCEPTION 'Reversión rechazada: hay % registros creados después de la migración 41. Restaure el respaldo previo.', n;
    END IF;
END
$$;

-- Políticas
DROP TRIGGER IF EXISTS trg_policy_version_guard ON routing.routing_policy_versions;
DROP FUNCTION IF EXISTS routing.guard_policy_version();
ALTER TABLE routing.routing_policy_versions
    DROP COLUMN IF EXISTS change_reason, DROP COLUMN IF EXISTS retired_at, DROP COLUMN IF EXISTS activated_by,
    DROP COLUMN IF EXISTS simulation_summary, DROP COLUMN IF EXISTS simulated_at;
DELETE FROM iam.role_permissions WHERE permission_id IN
    (SELECT id FROM iam.permissions WHERE code IN ('routing.queues.manage', 'routing.policies.approve'));
DELETE FROM iam.permissions WHERE code IN ('routing.queues.manage', 'routing.policies.approve');

-- Conversaciones
ALTER TABLE conversation.conversations DROP CONSTRAINT IF EXISTS ck_conversations_origin;
ALTER TABLE conversation.conversations ADD CONSTRAINT ck_conversations_origin
    CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV'));

-- Entregas
DROP TRIGGER IF EXISTS trg_outdel_case_sync ON channel.outbound_deliveries;
DROP FUNCTION IF EXISTS channel.sync_case_communication();
DROP INDEX IF EXISTS channel.ux_outdel_case_communication;
ALTER TABLE channel.outbound_deliveries DROP CONSTRAINT IF EXISTS fk_outdel_case_communication;
ALTER TABLE channel.outbound_deliveries DROP COLUMN IF EXISTS case_communication_id;

-- Funciones de la migración 27 (texto original): la primera respuesta vuelve a contarse al registrar
CREATE OR REPLACE FUNCTION cases.guard_case_communication()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'La evidencia de comunicación de un caso no se borra' USING ERRCODE = '42501';
    END IF;
    IF ROW(NEW.tenant_id, NEW.id, NEW.case_id, NEW.conversation_id, NEW.channel_type, NEW.direction, NEW.subject, NEW.body_text,
           NEW.sent_by_user_id, NEW.communicated_at, NEW.created_at, NEW.kind, NEW.content_sha256, NEW.content_ref,
           NEW.evidence_status, NEW.correlation_id, NEW.delivery_evidence_ref)
       IS DISTINCT FROM
       ROW(OLD.tenant_id, OLD.id, OLD.case_id, OLD.conversation_id, OLD.channel_type, OLD.direction, OLD.subject, OLD.body_text,
           OLD.sent_by_user_id, OLD.communicated_at, OLD.created_at, OLD.kind, OLD.content_sha256, OLD.content_ref,
           OLD.evidence_status, OLD.correlation_id, OLD.delivery_evidence_ref) THEN
        RAISE EXCEPTION 'La evidencia de comunicación es inmutable (solo cambia su estado de entrega)' USING ERRCODE = '42501';
    END IF;
    IF current_setting('cases.delivery_event', true) IS DISTINCT FROM 'on' THEN
        RAISE EXCEPTION 'El estado de entrega solo cambia registrando un evento de entrega' USING ERRCODE = '42501';
    END IF;
    IF OLD.provider_message_id IS NOT NULL AND NEW.provider_message_id IS DISTINCT FROM OLD.provider_message_id THEN
        RAISE EXCEPTION 'El ID del proveedor no se reemplaza' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$$;
CREATE OR REPLACE FUNCTION cases.on_case_communication_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
    IF NEW.evidence_status <> 'RECORDED' THEN
        RAISE EXCEPTION 'Una comunicación nueva debe registrarse con evidencia (hash del contenido)' USING ERRCODE = '23514';
    END IF;
    IF NEW.direction = 'OUTBOUND' AND NEW.kind IN ('RESPONSE', 'INFO_REQUEST') THEN
        UPDATE cases.pqrs_cases SET first_responded_at = NEW.communicated_at
         WHERE tenant_id = NEW.tenant_id AND id = NEW.case_id AND first_responded_at IS NULL;
        UPDATE cases.sla_instances
           SET first_response_at = NEW.communicated_at,
               first_response_met = CASE WHEN first_response_due_at IS NULL THEN NULL
                                         ELSE NEW.communicated_at <= first_response_due_at END
         WHERE tenant_id = NEW.tenant_id AND case_id = NEW.case_id AND first_response_at IS NULL;
    END IF;
    INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
    VALUES (NEW.tenant_id, CASE WHEN platform.current_actor_id() IS NULL THEN 'SYSTEM' ELSE 'USER' END, platform.current_actor_id(),
            'PQRS_COMMUNICATION_RECORDED', 'cases.case_communications', NEW.id::text,
            jsonb_build_object('caseId', NEW.case_id, 'kind', NEW.kind, 'direction', NEW.direction, 'channel', NEW.channel_type,
                               'contentSha256', NEW.content_sha256, 'deliveryStatus', NEW.delivery_status),
            platform.current_correlation_id());
    RETURN NULL;
END;
$$;
CREATE OR REPLACE FUNCTION cases.on_delivery_event_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
    v_rank_new INTEGER := array_position(ARRAY['QUEUED', 'SENT', 'DELIVERED', 'READ'], NEW.delivery_status);
    v_cur TEXT;
BEGIN
    SELECT delivery_status INTO v_cur FROM cases.case_communications
     WHERE tenant_id = NEW.tenant_id AND id = NEW.communication_id AND case_id = NEW.case_id FOR UPDATE;
    IF v_cur IS NULL THEN
        RAISE EXCEPTION 'La comunicación no pertenece al caso' USING ERRCODE = '23503';
    END IF;
    IF v_cur IN ('NOT_APPLICABLE', 'LEGACY_UNVERIFIED') THEN
        RAISE EXCEPTION 'La comunicación (%) no admite eventos de entrega', v_cur USING ERRCODE = '23514';
    END IF;
    PERFORM set_config('cases.delivery_event', 'on', true);
    UPDATE cases.case_communications
       SET delivery_status = CASE
               WHEN NEW.delivery_status = 'FAILED' THEN 'FAILED'
               WHEN COALESCE(array_position(ARRAY['QUEUED', 'SENT', 'DELIVERED', 'READ'], delivery_status), 0) < v_rank_new
                    THEN NEW.delivery_status
               ELSE delivery_status END,
           delivery_status_at = NEW.occurred_at,
           provider_name = COALESCE(provider_name, NEW.provider_name),
           provider_message_id = COALESCE(provider_message_id, NEW.provider_message_id),
           notification_result = NEW.delivery_status || COALESCE(' ' || NEW.provider_status_code, '')
     WHERE tenant_id = NEW.tenant_id AND id = NEW.communication_id;
    PERFORM set_config('cases.delivery_event', 'off', true);
    INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
    VALUES (NEW.tenant_id, CASE WHEN NEW.recorded_by_user_id IS NULL THEN 'SYSTEM' ELSE 'USER' END, NEW.recorded_by_user_id,
            'PQRS_COMMUNICATION_DELIVERY_RECORDED', 'cases.case_communications', NEW.communication_id::text,
            jsonb_build_object('caseId', NEW.case_id, 'status', NEW.delivery_status, 'source', NEW.source,
                               'providerMessageId', NEW.provider_message_id, 'evidenceSha256', NEW.evidence_sha256),
            platform.current_correlation_id());
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION cases.on_delivery_event_insert() FROM PUBLIC;

ALTER TABLE cases.case_communication_delivery_events DROP CONSTRAINT IF EXISTS case_communication_delivery_events_delivery_status_check;
ALTER TABLE cases.case_communication_delivery_events ADD CONSTRAINT case_communication_delivery_events_delivery_status_check
    CHECK (delivery_status IN ('QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED'));
ALTER TABLE cases.case_communication_delivery_events DROP CONSTRAINT IF EXISTS case_communication_delivery_events_source_check;
ALTER TABLE cases.case_communication_delivery_events ADD CONSTRAINT case_communication_delivery_events_source_check
    CHECK (source IN ('MANUAL', 'PROVIDER_CALLBACK'));
ALTER TABLE cases.case_communications DROP CONSTRAINT IF EXISTS case_communications_delivery_check;
ALTER TABLE cases.case_communications ADD CONSTRAINT case_communications_delivery_check
    CHECK (delivery_status IN ('RECORDED_NOT_SENT', 'NOT_APPLICABLE', 'QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'LEGACY_UNVERIFIED'));
COMMENT ON COLUMN cases.case_communications.delivery_status IS
    'RECORDED_NOT_SENT = registrada en OmniContact, sin envío por proveedor (no hay proveedor aprobado). LEGACY_UNVERIFIED = fila anterior a la Fase 4.';
DROP INDEX IF EXISTS cases.ix_case_communications_response;
ALTER TABLE cases.case_communications DROP CONSTRAINT IF EXISTS fk_case_communications_response;
ALTER TABLE cases.case_communications DROP COLUMN IF EXISTS case_response_id;

DROP TABLE IF EXISTS cases.case_responses;
DROP FUNCTION IF EXISTS cases.guard_case_response();

COMMIT;
