-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x
-- Script 25: productores SQL heredados de la Outbox pasan por el contrato
--            — Fase 2, riesgo R-6 (aprobado el 2026-12-05)
--
-- * crm.merge_contacts encola ContactIdentityResolved con
--   integration.enqueue_domain_event: verificación del tenant del contexto, versión
--   por agregado y payload solo con IDs. Antes incluía el motivo (texto libre,
--   posible dato personal); el motivo sigue en audit.audit_events.
-- * integration.enqueue_outbox_event (sin uso en la API) delega en la misma función.
--
-- Idempotente y atómico. Reversión: 25_legacy_outbox_producers.down.sql
-- Requiere el script 24.
-- ============================================================================

BEGIN;

DO $$
BEGIN
    IF to_regprocedure('integration.enqueue_domain_event(uuid,text,text,text,text,text,uuid,jsonb,text,platform.data_classification,text,text)') IS NULL THEN
        RAISE EXCEPTION 'Script 25: falta el script 24 (integration.enqueue_domain_event)';
    END IF;
END $$;

CREATE OR REPLACE FUNCTION crm.merge_contacts(
    p_tenant_id         UUID,
    p_source_contact_id UUID,
    p_target_contact_id UUID,
    p_actor_user_id     UUID,
    p_reason            TEXT
)
RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
    IF p_source_contact_id = p_target_contact_id THEN
        RAISE EXCEPTION 'No se puede fusionar un contacto consigo mismo (%)' , p_source_contact_id
            USING ERRCODE = '22023';
    END IF;

    IF p_reason IS NULL OR btrim(p_reason) = '' THEN
        RAISE EXCEPTION 'La fusión de contactos requiere una razón documentada'
            USING ERRCODE = '22023';
    END IF;

    -- Bloqueo determinista por UUID para prevenir deadlocks
    PERFORM 1
    FROM crm.contacts
    WHERE tenant_id = p_tenant_id
      AND id IN (p_source_contact_id, p_target_contact_id)
    ORDER BY id
    FOR UPDATE;

    -- Reasignar identidades no duplicadas
    UPDATE crm.contact_identities ci_src
    SET contact_id = p_target_contact_id,
        is_primary = false,
        updated_at = now()
    WHERE ci_src.tenant_id = p_tenant_id
      AND ci_src.contact_id = p_source_contact_id
      AND NOT EXISTS (
          SELECT 1 FROM crm.contact_identities ci_tgt
          WHERE ci_tgt.tenant_id = p_tenant_id
            AND ci_tgt.contact_id = p_target_contact_id
            AND ci_tgt.identity_type = ci_src.identity_type
            AND ci_tgt.normalized_value = ci_src.normalized_value
      );

    -- Reasignar conversaciones, casos y consentimientos al contacto destino
    UPDATE conversation.conversations
    SET contact_id = p_target_contact_id, updated_at = now()
    WHERE tenant_id = p_tenant_id AND contact_id = p_source_contact_id;

    UPDATE cases.pqrs_cases
    SET contact_id = p_target_contact_id, updated_at = now()
    WHERE tenant_id = p_tenant_id AND contact_id = p_source_contact_id;

    UPDATE crm.consent_records
    SET contact_id = p_target_contact_id
    WHERE tenant_id = p_tenant_id AND contact_id = p_source_contact_id;

    -- Marcar origen como MERGED conservando trazabilidad
    UPDATE crm.contacts
    SET status = 'MERGED',
        merged_into_contact_id = p_target_contact_id,
        updated_at = now()
    WHERE tenant_id = p_tenant_id
      AND id = p_source_contact_id;

    -- Registrar evento de auditoría inmutable
    INSERT INTO audit.audit_events (
        tenant_id, actor_type, actor_id, action, resource_type, resource_id,
        before_redacted, after_redacted, reason, correlation_id
    ) VALUES (
        p_tenant_id, 'USER', p_actor_user_id, 'CONTACT_MERGED', 'crm.contacts', p_target_contact_id::text,
        jsonb_build_object('source_contact_id', p_source_contact_id),
        jsonb_build_object('target_contact_id', p_target_contact_id, 'status', 'MERGED'),
        p_reason, platform.current_correlation_id()
    );

    -- Encolar evento con contrato (Fase 2): verifica el tenant del contexto, versión por
    -- agregado y payload SOLO con IDs. El motivo (texto libre) queda en la auditoría.
    PERFORM integration.enqueue_domain_event(
        p_tenant_id, 'omnichannel.events', 'contact.merged', 'ContactIdentityResolved', '1.0.0',
        'Contact', p_target_contact_id,
        jsonb_build_object('sourceContactId', p_source_contact_id, 'targetContactId', p_target_contact_id,
                           'actorId', p_actor_user_id),
        NULL, 'INTERNAL'::platform.data_classification, NULL, 'postgres-core'
    );
END;
$$;

CREATE OR REPLACE FUNCTION integration.enqueue_outbox_event(
    p_tenant_id         UUID,
    p_exchange_name     TEXT,
    p_routing_key       TEXT,
    p_event_type        TEXT,
    p_aggregate_type    TEXT,
    p_aggregate_id      UUID,
    p_payload           JSONB,
    p_schema_version    TEXT DEFAULT '1.0.0'
)
RETURNS UUID
LANGUAGE plpgsql
AS $$
BEGIN
    -- OBSOLETA (Fase 2): se conserva por compatibilidad y delega en enqueue_domain_event,
    -- que rechaza un tenant distinto al del contexto y asigna la versión del agregado.
    RETURN integration.enqueue_domain_event(
        p_tenant_id, p_exchange_name, p_routing_key, p_event_type, p_schema_version,
        p_aggregate_type, p_aggregate_id, p_payload, NULL,
        'INTERNAL'::platform.data_classification, NULL, 'postgres-core');
END;
$$;

COMMIT;
