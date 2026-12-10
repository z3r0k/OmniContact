-- ============================================================================
-- 41_case_responses_and_routing_admin.sql — correcciones F13-07 y F13-08 del dictamen Go-Live
-- ----------------------------------------------------------------------------
-- F13-07 (respuesta PQRS al cliente):
--  1. cases.case_responses: la respuesta se redacta, OTRA persona la revisa y solo entonces se envía.
--     El contenido es inmutable desde que se propone; quien la redacta no puede aprobarla.
--  2. La comunicación del caso queda enlazada con su entrega real (channel.outbound_deliveries).
--     Un trigger copia el estado de la entrega a la comunicación, sea cual sea su origen: worker,
--     callback del proveedor o rebote. Estados nuevos: BLOCKED y UNCONFIRMED, con motivo.
--  3. El plazo de primera respuesta se cumple cuando el proveedor ACEPTA el envío (SENT), no al
--     registrar el texto. Decisión del responsable del producto (2026-12-10), PENDIENTE de confirmar por
--     Legal. Los casos que ya tenían primera respuesta no se recalculan.
--  4. La conversación que se abre para enviar una respuesta lleva data_origin = CASE_OUTBOUND: los KPI
--     miden solo OPERATIONAL, así que ese envío no cuenta como contacto recibido ni como recontacto.
-- F13-08 (colas, skills y políticas de enrutamiento):
--  5. Permisos routing.queues.manage (administrador y supervisor) y routing.policies.approve.
--  6. Versión de política: configuración inmutable fuera de borrador y quien la crea no la publica.
-- Reversión: 41_case_responses_and_routing_admin.down.sql (se niega si hay datos que se perderían).
-- ============================================================================
BEGIN;

-- 1. Respuestas con revisión de otra persona ------------------------------------------------------
CREATE TABLE IF NOT EXISTS cases.case_responses (
    tenant_id            UUID NOT NULL,
    id                   UUID NOT NULL DEFAULT gen_random_uuid(),
    case_id              UUID NOT NULL,
    kind                 TEXT NOT NULL CHECK (kind IN ('RESPONSE', 'INFO_REQUEST')),
    subject              TEXT NOT NULL CHECK (length(btrim(subject)) BETWEEN 3 AND 300),
    body_text            TEXT NOT NULL CHECK (length(btrim(body_text)) BETWEEN 2 AND 20000),
    content_sha256       TEXT NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
    route_preference     TEXT NOT NULL DEFAULT 'CASE_CHANNEL' CHECK (route_preference IN ('CASE_CHANNEL', 'VERIFIED_EMAIL')),
    status               TEXT NOT NULL DEFAULT 'PENDING_REVIEW'
                         CHECK (status IN ('PENDING_REVIEW', 'APPROVED', 'RETURNED', 'WITHDRAWN')),
    created_by_user_id   UUID NOT NULL,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    reviewed_by_user_id  UUID,
    reviewed_at          TIMESTAMPTZ,
    review_note          TEXT,
    correlation_id       TEXT,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, case_id) REFERENCES cases.pqrs_cases (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, created_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, reviewed_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    CONSTRAINT ck_case_responses_four_eyes CHECK (reviewed_by_user_id IS NULL OR reviewed_by_user_id <> created_by_user_id),
    CONSTRAINT ck_case_responses_review CHECK (
        (status IN ('APPROVED', 'RETURNED')) = (reviewed_by_user_id IS NOT NULL AND reviewed_at IS NOT NULL)),
    CONSTRAINT ck_case_responses_note CHECK (status <> 'RETURNED' OR length(btrim(COALESCE(review_note, ''))) >= 5)
);
CREATE INDEX IF NOT EXISTS ix_case_responses_case ON cases.case_responses (tenant_id, case_id, created_at DESC);
-- Una sola respuesta en revisión por caso: un doble clic no crea dos
CREATE UNIQUE INDEX IF NOT EXISTS ux_case_responses_pending ON cases.case_responses (tenant_id, case_id) WHERE status = 'PENDING_REVIEW';
COMMENT ON TABLE cases.case_responses IS
    'F13-07: respuesta al cliente propuesta por una persona y revisada por otra. El envío real se sigue en case_communications y outbound_deliveries.';

CREATE OR REPLACE FUNCTION cases.guard_case_response()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'La respuesta de un caso no se borra' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'PENDING_REVIEW' THEN
            RAISE EXCEPTION 'Una respuesta nueva nace pendiente de revisión' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;
    IF ROW(NEW.tenant_id, NEW.id, NEW.case_id, NEW.kind, NEW.subject, NEW.body_text, NEW.content_sha256, NEW.route_preference,
           NEW.created_by_user_id, NEW.created_at, NEW.correlation_id)
       IS DISTINCT FROM
       ROW(OLD.tenant_id, OLD.id, OLD.case_id, OLD.kind, OLD.subject, OLD.body_text, OLD.content_sha256, OLD.route_preference,
           OLD.created_by_user_id, OLD.created_at, OLD.correlation_id) THEN
        RAISE EXCEPTION 'El contenido de la respuesta es inmutable: proponga una nueva' USING ERRCODE = '42501';
    END IF;
    IF OLD.status <> 'PENDING_REVIEW' THEN
        RAISE EXCEPTION 'La respuesta ya está %', OLD.status USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_case_responses_guard ON cases.case_responses;
CREATE TRIGGER trg_case_responses_guard BEFORE INSERT OR UPDATE OR DELETE ON cases.case_responses
    FOR EACH ROW EXECUTE FUNCTION cases.guard_case_response();

ALTER TABLE cases.case_responses ENABLE ROW LEVEL SECURITY;
ALTER TABLE cases.case_responses FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_case_responses ON cases.case_responses;
CREATE POLICY tenant_isolation_case_responses ON cases.case_responses FOR ALL
    USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
REVOKE ALL ON cases.case_responses FROM omnicontact_app, omnicontact_worker, omnicontact_analytics_ro;
GRANT SELECT, INSERT ON cases.case_responses TO omnicontact_app;
GRANT UPDATE (status, reviewed_by_user_id, reviewed_at, review_note) ON cases.case_responses TO omnicontact_app;

-- 2. Enlace comunicación ↔ entrega y estados nuevos -----------------------------------------------
ALTER TABLE cases.case_communications ADD COLUMN IF NOT EXISTS case_response_id UUID;
ALTER TABLE cases.case_communications DROP CONSTRAINT IF EXISTS fk_case_communications_response;
ALTER TABLE cases.case_communications ADD CONSTRAINT fk_case_communications_response
    FOREIGN KEY (tenant_id, case_response_id) REFERENCES cases.case_responses (tenant_id, id) ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS ix_case_communications_response ON cases.case_communications (tenant_id, case_response_id)
    WHERE case_response_id IS NOT NULL;
ALTER TABLE cases.case_communications DROP CONSTRAINT IF EXISTS case_communications_delivery_check;
ALTER TABLE cases.case_communications ADD CONSTRAINT case_communications_delivery_check
    CHECK (delivery_status IN ('RECORDED_NOT_SENT', 'NOT_APPLICABLE', 'QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'BLOCKED',
                               'UNCONFIRMED', 'LEGACY_UNVERIFIED'));
COMMENT ON COLUMN cases.case_communications.delivery_status IS
    'RECORDED_NOT_SENT = registrada sin envío por OmniContact. Si nace de una respuesta aprobada, refleja el estado real de la entrega (BLOCKED y UNCONFIRMED llevan el motivo en notification_result).';

ALTER TABLE cases.case_communication_delivery_events DROP CONSTRAINT IF EXISTS case_communication_delivery_events_delivery_status_check;
ALTER TABLE cases.case_communication_delivery_events ADD CONSTRAINT case_communication_delivery_events_delivery_status_check
    CHECK (delivery_status IN ('QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'BLOCKED', 'UNCONFIRMED'));
ALTER TABLE cases.case_communication_delivery_events DROP CONSTRAINT IF EXISTS case_communication_delivery_events_source_check;
ALTER TABLE cases.case_communication_delivery_events ADD CONSTRAINT case_communication_delivery_events_source_check
    CHECK (source IN ('MANUAL', 'PROVIDER_CALLBACK', 'DELIVERY_SYSTEM'));

ALTER TABLE channel.outbound_deliveries ADD COLUMN IF NOT EXISTS case_communication_id UUID;
ALTER TABLE channel.outbound_deliveries DROP CONSTRAINT IF EXISTS fk_outdel_case_communication;
ALTER TABLE channel.outbound_deliveries ADD CONSTRAINT fk_outdel_case_communication
    FOREIGN KEY (tenant_id, case_communication_id) REFERENCES cases.case_communications (tenant_id, id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX IF NOT EXISTS ux_outdel_case_communication ON channel.outbound_deliveries (tenant_id, case_communication_id)
    WHERE case_communication_id IS NOT NULL;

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
           NEW.evidence_status, NEW.correlation_id, NEW.delivery_evidence_ref, NEW.case_response_id)
       IS DISTINCT FROM
       ROW(OLD.tenant_id, OLD.id, OLD.case_id, OLD.conversation_id, OLD.channel_type, OLD.direction, OLD.subject, OLD.body_text,
           OLD.sent_by_user_id, OLD.communicated_at, OLD.created_at, OLD.kind, OLD.content_sha256, OLD.content_ref,
           OLD.evidence_status, OLD.correlation_id, OLD.delivery_evidence_ref, OLD.case_response_id) THEN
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

-- Al registrar: solo evidencia y auditoría. La primera respuesta la fija el evento de envío (abajo).
CREATE OR REPLACE FUNCTION cases.on_case_communication_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
    IF NEW.evidence_status <> 'RECORDED' THEN
        RAISE EXCEPTION 'Una comunicación nueva debe registrarse con evidencia (hash del contenido)' USING ERRCODE = '23514';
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

-- Evento de entrega: actualiza el estado sin retroceder, fija la primera respuesta cuando el envío fue
-- aceptado y audita. SECURITY DEFINER: API y worker no tienen UPDATE sobre case_communications.
CREATE OR REPLACE FUNCTION cases.on_delivery_event_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
    v_order  CONSTANT TEXT[] := ARRAY['QUEUED', 'SENT', 'DELIVERED', 'READ'];
    v_system CONSTANT BOOLEAN := NEW.source = 'DELIVERY_SYSTEM';
    v_rank_new INTEGER := array_position(v_order, NEW.delivery_status);
    v_cur  cases.case_communications%ROWTYPE;
    v_next TEXT;
    v_at   TIMESTAMPTZ;
BEGIN
    SELECT * INTO v_cur FROM cases.case_communications
     WHERE tenant_id = NEW.tenant_id AND id = NEW.communication_id AND case_id = NEW.case_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'La comunicación no pertenece al caso' USING ERRCODE = '23503';
    END IF;
    IF v_cur.delivery_status IN ('NOT_APPLICABLE', 'LEGACY_UNVERIFIED') THEN
        RAISE EXCEPTION 'La comunicación (%) no admite eventos de entrega', v_cur.delivery_status USING ERRCODE = '23514';
    END IF;
    IF NOT v_system AND v_cur.case_response_id IS NOT NULL THEN
        RAISE EXCEPTION 'El estado de esta respuesta lo informa el sistema de envío: no se registra a mano' USING ERRCODE = '23514';
    END IF;
    IF NOT v_system AND NEW.delivery_status IN ('BLOCKED', 'UNCONFIRMED') THEN
        RAISE EXCEPTION 'El estado % solo lo informa el sistema de envío', NEW.delivery_status USING ERRCODE = '23514';
    END IF;
    IF NEW.occurred_at > now() + interval '5 minutes' THEN
        RAISE EXCEPTION 'La fecha del evento de entrega está en el futuro' USING ERRCODE = '23514';
    END IF;

    v_next := CASE
        -- La entrega confirmada no se deshace por un aviso tardío del sistema de envío
        WHEN v_system AND v_cur.delivery_status IN ('DELIVERED', 'READ') AND v_rank_new IS NULL THEN v_cur.delivery_status
        WHEN v_rank_new IS NULL THEN NEW.delivery_status
        WHEN COALESCE(array_position(v_order, v_cur.delivery_status), 0) < v_rank_new THEN NEW.delivery_status
        ELSE v_cur.delivery_status END;

    PERFORM set_config('cases.delivery_event', 'on', true);
    UPDATE cases.case_communications
       SET delivery_status = v_next,
           delivery_status_at = NEW.occurred_at,
           provider_name = COALESCE(provider_name, NEW.provider_name),
           provider_message_id = COALESCE(provider_message_id, NEW.provider_message_id),
           notification_result = NEW.delivery_status || COALESCE(' ' || NEW.provider_status_code, '')
     WHERE tenant_id = NEW.tenant_id AND id = NEW.communication_id;
    PERFORM set_config('cases.delivery_event', 'off', true);

    -- Primera respuesta: cuando el proveedor acepta el envío. Nunca antes de haberse registrado la
    -- comunicación (un evento manual no puede adelantar la fecha). Solo si el caso aún no la tenía.
    IF NEW.delivery_status IN ('SENT', 'DELIVERED', 'READ') AND v_cur.direction = 'OUTBOUND' AND v_cur.kind IN ('RESPONSE', 'INFO_REQUEST') THEN
        v_at := GREATEST(NEW.occurred_at, v_cur.communicated_at);
        UPDATE cases.pqrs_cases SET first_responded_at = v_at
         WHERE tenant_id = NEW.tenant_id AND id = NEW.case_id AND first_responded_at IS NULL;
        UPDATE cases.sla_instances
           SET first_response_at = v_at,
               first_response_met = CASE WHEN first_response_due_at IS NULL THEN NULL ELSE v_at <= first_response_due_at END
         WHERE tenant_id = NEW.tenant_id AND case_id = NEW.case_id AND first_response_at IS NULL;
    END IF;

    INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
    VALUES (NEW.tenant_id, CASE WHEN NEW.recorded_by_user_id IS NULL THEN 'SYSTEM' ELSE 'USER' END, NEW.recorded_by_user_id,
            'PQRS_COMMUNICATION_DELIVERY_RECORDED', 'cases.case_communications', NEW.communication_id::text,
            jsonb_build_object('caseId', NEW.case_id, 'status', NEW.delivery_status, 'source', NEW.source, 'code', NEW.provider_status_code,
                               'providerMessageId', NEW.provider_message_id, 'evidenceSha256', NEW.evidence_sha256),
            platform.current_correlation_id());
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION cases.on_delivery_event_insert() FROM PUBLIC;

-- La entrega real informa a la comunicación: un único punto para worker, callbacks, rebotes y reintentos.
-- SECURITY DEFINER: el worker no tiene INSERT sobre los eventos de entrega de casos.
CREATE OR REPLACE FUNCTION channel.sync_case_communication()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
    v_case UUID;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NEW.case_communication_id IS DISTINCT FROM OLD.case_communication_id THEN
            RAISE EXCEPTION 'El enlace de una entrega con su caso no cambia' USING ERRCODE = '42501';
        END IF;
        -- SENDING es interno; volver a la cola desde SENDING es un reintento automático, no un estado nuevo
        IF NEW.status = OLD.status OR (NEW.status = 'QUEUED' AND OLD.status = 'SENDING') THEN RETURN NULL; END IF;
    END IF;
    IF NEW.case_communication_id IS NULL OR NEW.status = 'SENDING' THEN RETURN NULL; END IF;
    SELECT case_id INTO v_case FROM cases.case_communications
     WHERE tenant_id = NEW.tenant_id AND id = NEW.case_communication_id;
    INSERT INTO cases.case_communication_delivery_events (tenant_id, communication_id, case_id, delivery_status, source, provider_name,
                                                          provider_message_id, provider_status_code, occurred_at, correlation_id)
    VALUES (NEW.tenant_id, NEW.case_communication_id, v_case,
            CASE NEW.status WHEN 'DLQ' THEN 'FAILED' ELSE NEW.status END, 'DELIVERY_SYSTEM', NEW.adapter_kind, NEW.provider_message_id,
            CASE NEW.status WHEN 'BLOCKED' THEN NEW.block_reason
                            WHEN 'DLQ' THEN 'RETRIES_EXHAUSTED' || COALESCE(' ' || NEW.last_error_code, '')
                            WHEN 'FAILED' THEN NEW.last_error_code
                            WHEN 'UNCONFIRMED' THEN NEW.last_error_code END,
            now(), NEW.correlation_id);
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION channel.sync_case_communication() FROM PUBLIC;
DROP TRIGGER IF EXISTS trg_outdel_case_sync ON channel.outbound_deliveries;
CREATE TRIGGER trg_outdel_case_sync AFTER INSERT OR UPDATE OF status, case_communication_id ON channel.outbound_deliveries
    FOR EACH ROW EXECUTE FUNCTION channel.sync_case_communication();

-- 3. Conversación abierta por OmniContact para enviar una respuesta: fuera de la población de los KPI
ALTER TABLE conversation.conversations DROP CONSTRAINT IF EXISTS ck_conversations_origin;
ALTER TABLE conversation.conversations ADD CONSTRAINT ck_conversations_origin
    CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV', 'CASE_OUTBOUND'));

-- 4. Permisos de colas, skills y aprobación de políticas ------------------------------------------
INSERT INTO iam.permissions (code, domain, action, description, is_sensitive) VALUES
    ('routing.queues.manage', 'routing', 'manage', 'Administrar colas, miembros, capacidad y skills', true),
    ('routing.policies.approve', 'routing', 'approve', 'Aprobar o restituir versiones de política de enrutamiento creadas por otra persona', true)
ON CONFLICT (code) DO NOTHING;
INSERT INTO iam.role_permissions (tenant_id, role_id, permission_id)
SELECT r.tenant_id, r.id, p.id
  FROM iam.roles r CROSS JOIN iam.permissions p
 WHERE r.code IN ('TENANT_ADMIN', 'SUPERVISOR') AND r.is_system_role = true
   AND p.code IN ('routing.queues.manage', 'routing.policies.approve')
ON CONFLICT (tenant_id, role_id, permission_id) DO NOTHING;

-- 5. Versiones de política: configuración inmutable y cuatro ojos ---------------------------------
ALTER TABLE routing.routing_policy_versions
    ADD COLUMN IF NOT EXISTS change_reason TEXT,
    ADD COLUMN IF NOT EXISTS retired_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS activated_by UUID,
    ADD COLUMN IF NOT EXISTS simulation_summary JSONB,
    ADD COLUMN IF NOT EXISTS simulated_at TIMESTAMPTZ;
COMMENT ON COLUMN routing.routing_policy_versions.activated_by IS
    'F13-08: quien puso en vigor la versión la última vez (aprobación o restitución). Siempre distinto de created_by.';

CREATE OR REPLACE FUNCTION routing.guard_policy_version()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
    -- Los datos de demostración los carga el administrador de la base, no la aplicación
    IF COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), false) THEN
        IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
        RETURN NEW;
    END IF;
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Una versión de política no se borra (se descarta o se retira)' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'DRAFT' THEN
            RAISE EXCEPTION 'Una versión de política nace en borrador' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;
    IF ROW(NEW.tenant_id, NEW.id, NEW.policy_id, NEW.version_number, NEW.created_by, NEW.created_at)
       IS DISTINCT FROM ROW(OLD.tenant_id, OLD.id, OLD.policy_id, OLD.version_number, OLD.created_by, OLD.created_at) THEN
        RAISE EXCEPTION 'La identidad y la autoría de una versión de política no cambian' USING ERRCODE = '42501';
    END IF;
    IF (NEW.hard_rules_config IS DISTINCT FROM OLD.hard_rules_config OR NEW.scoring_weights IS DISTINCT FROM OLD.scoring_weights)
       AND NOT (OLD.status = 'DRAFT' AND NEW.status = 'DRAFT') THEN
        RAISE EXCEPTION 'La configuración solo se edita en borrador: cree una versión nueva' USING ERRCODE = '42501';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
        IF NEW.status = 'PUBLISHED' THEN
            IF NEW.created_by IS NULL OR NEW.activated_by IS NULL OR NEW.approved_by IS NULL
               OR NEW.activated_by = NEW.created_by OR NEW.approved_by = NEW.created_by THEN
                RAISE EXCEPTION 'Quien crea una versión de política no puede ponerla en vigor: la aprueba otra persona' USING ERRCODE = '42501';
            END IF;
            IF OLD.status = 'RETIRED' AND OLD.published_at IS NULL THEN
                RAISE EXCEPTION 'Esta versión nunca estuvo en vigor: no se puede restituir' USING ERRCODE = '23514';
            END IF;
        ELSIF NEW.status <> 'RETIRED' THEN
            RAISE EXCEPTION 'Cambio de estado de política no permitido: % → %', OLD.status, NEW.status USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_policy_version_guard ON routing.routing_policy_versions;
CREATE TRIGGER trg_policy_version_guard BEFORE INSERT OR UPDATE OR DELETE ON routing.routing_policy_versions
    FOR EACH ROW EXECUTE FUNCTION routing.guard_policy_version();

COMMIT;
