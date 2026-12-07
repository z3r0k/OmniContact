-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x
-- Script 24: mensajería confiable — Outbox publicable, Inbox, DLQ y
--            notificaciones internas persistentes (Fase 2, GAP-M26-003 / GAP-M25-001)
--
-- Principios:
--   * Entrega AL MENOS UNA VEZ (no exactly-once): el publicador marca PUBLISHED solo
--     tras la confirmación del broker; los consumidores son idempotentes (Inbox).
--   * No toca ni publica eventos existentes: el publicador solo toma eventos creados
--     después del corte (integration.messaging_settings.publisher_cutover_at). Los
--     anteriores quedan como "legado" visibles en métricas hasta que se apruebe su
--     plan de recuperación (Fase 2, tarea 8).
--   * RLS por organización en todas las tablas nuevas. Las únicas funciones que cruzan
--     organizaciones (SECURITY DEFINER) devuelven solo identificadores y conteos.
--   * Idempotente y atómico. Reversión: 24_messaging_outbox_inbox_dlq.down.sql
-- ============================================================================

BEGIN;

-- 1. Corte del publicador -------------------------------------------------------
CREATE TABLE IF NOT EXISTS integration.messaging_settings (
    id                      BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
    publisher_cutover_at    TIMESTAMPTZ NOT NULL,
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO integration.messaging_settings (id, publisher_cutover_at)
VALUES (true, now())
ON CONFLICT (id) DO NOTHING;
COMMENT ON TABLE integration.messaging_settings IS
    'Fase 2: los eventos de la Outbox anteriores a publisher_cutover_at son legado y NO se publican sin un plan de recuperación aprobado.';
REVOKE ALL ON integration.messaging_settings FROM PUBLIC;
GRANT SELECT ON integration.messaging_settings TO omnicontact_app, omnicontact_worker;

-- 2. Outbox: bloqueo de publicación, deduplicación del productor y estado ARCHIVED
ALTER TABLE integration.outbox_events ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ;
ALTER TABLE integration.outbox_events ADD COLUMN IF NOT EXISTS dedupe_key TEXT;
ALTER TABLE integration.outbox_events DROP CONSTRAINT IF EXISTS outbox_events_publish_status_check;
ALTER TABLE integration.outbox_events ADD CONSTRAINT outbox_events_publish_status_check
    CHECK (publish_status IN ('PENDING', 'PUBLISHING', 'PUBLISHED', 'FAILED', 'DLQ', 'ARCHIVED'));

CREATE UNIQUE INDEX IF NOT EXISTS ux_outbox_events_dedupe
    ON integration.outbox_events (tenant_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_outbox_events_aggregate
    ON integration.outbox_events (tenant_id, aggregate_type, aggregate_id, aggregate_version DESC);
CREATE INDEX IF NOT EXISTS ix_outbox_events_due
    ON integration.outbox_events (tenant_id, next_attempt_at, created_at)
    WHERE publish_status IN ('PENDING', 'FAILED', 'PUBLISHING');

-- 3. Escritura transaccional de eventos de dominio (envelope Blueprint §16.1) -----
--    Se invoca DENTRO de la transacción del cambio de negocio. aggregate_version es
--    secuencial por aggregate (bloqueo consultivo de la transacción). Si dedupe_key ya
--    existe, no crea otro evento y devuelve NULL (idempotencia del productor).
CREATE OR REPLACE FUNCTION integration.enqueue_domain_event(
    p_tenant_id           UUID,
    p_exchange_name       TEXT,
    p_routing_key         TEXT,
    p_event_type          TEXT,
    p_schema_version      TEXT,
    p_aggregate_type      TEXT,
    p_aggregate_id        UUID,
    p_payload             JSONB,
    p_causation_id        TEXT DEFAULT NULL,
    p_data_classification platform.data_classification DEFAULT 'INTERNAL',
    p_dedupe_key          TEXT DEFAULT NULL,
    p_producer            TEXT DEFAULT 'omnicontact-api'
)
RETURNS UUID
LANGUAGE plpgsql
AS $$
DECLARE
    v_version  INTEGER;
    v_event_id UUID;
BEGIN
    IF p_tenant_id IS DISTINCT FROM platform.current_tenant_id() THEN
        RAISE EXCEPTION 'enqueue_domain_event: el tenant del evento no coincide con el contexto de la transacción';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_tenant_id::text || ':' || p_aggregate_type || ':' || p_aggregate_id::text, 24));
    SELECT COALESCE(max(aggregate_version), 0) + 1 INTO v_version
    FROM integration.outbox_events
    WHERE tenant_id = p_tenant_id AND aggregate_type = p_aggregate_type AND aggregate_id = p_aggregate_id;

    INSERT INTO integration.outbox_events (
        tenant_id, exchange_name, routing_key, event_type, schema_version,
        aggregate_type, aggregate_id, aggregate_version, correlation_id, causation_id,
        producer, data_classification, payload, dedupe_key
    ) VALUES (
        p_tenant_id, p_exchange_name, p_routing_key, p_event_type, p_schema_version,
        p_aggregate_type, p_aggregate_id, v_version, platform.current_correlation_id(), p_causation_id,
        p_producer, p_data_classification, p_payload, p_dedupe_key
    )
    ON CONFLICT (tenant_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
    RETURNING id INTO v_event_id;
    RETURN v_event_id;
END;
$$;
REVOKE ALL ON FUNCTION integration.enqueue_domain_event(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, UUID, JSONB, TEXT, platform.data_classification, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION integration.enqueue_domain_event(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, UUID, JSONB, TEXT, platform.data_classification, TEXT, TEXT)
    TO omnicontact_app, omnicontact_worker;

-- 4. Funciones del publicador que cruzan organizaciones (solo ids y conteos) ------
CREATE OR REPLACE FUNCTION integration.outbox_due_tenants(p_limit INTEGER DEFAULT 100)
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, integration
AS $$
    SELECT o.tenant_id
    FROM integration.outbox_events o
    CROSS JOIN integration.messaging_settings s
    WHERE o.created_at >= s.publisher_cutover_at
      AND (
            (o.publish_status IN ('PENDING', 'FAILED') AND o.next_attempt_at <= now())
         OR (o.publish_status = 'PUBLISHING' AND o.locked_until < now())
      )
    GROUP BY o.tenant_id
    ORDER BY min(o.next_attempt_at)
    LIMIT LEAST(GREATEST(p_limit, 1), 1000);
$$;

CREATE OR REPLACE FUNCTION integration.outbox_global_backlog()
RETURNS TABLE (tenant_id UUID, pending BIGINT, oldest_pending_at TIMESTAMPTZ, failed BIGINT, dead BIGINT, legacy_pending BIGINT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, integration
AS $$
    SELECT o.tenant_id,
           count(*) FILTER (WHERE o.publish_status IN ('PENDING', 'FAILED', 'PUBLISHING') AND o.created_at >= s.publisher_cutover_at),
           min(o.created_at) FILTER (WHERE o.publish_status IN ('PENDING', 'FAILED', 'PUBLISHING') AND o.created_at >= s.publisher_cutover_at),
           count(*) FILTER (WHERE o.publish_status = 'FAILED' AND o.created_at >= s.publisher_cutover_at),
           count(*) FILTER (WHERE o.publish_status = 'DLQ'),
           count(*) FILTER (WHERE o.publish_status IN ('PENDING', 'FAILED', 'PUBLISHING') AND o.created_at < s.publisher_cutover_at)
    FROM integration.outbox_events o
    CROSS JOIN integration.messaging_settings s
    WHERE o.publish_status IN ('PENDING', 'FAILED', 'PUBLISHING', 'DLQ')
    GROUP BY o.tenant_id;
$$;

-- Organizaciones operativas (para los monitores de vencimientos y de backlog del worker)
CREATE OR REPLACE FUNCTION integration.active_tenant_ids()
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, platform
AS $$
    SELECT t.id FROM platform.tenants t WHERE t.status::text IN ('ACTIVE', 'TRIAL') ORDER BY t.created_at;
$$;

REVOKE ALL ON FUNCTION integration.active_tenant_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION integration.active_tenant_ids() TO omnicontact_worker;

REVOKE ALL ON FUNCTION integration.outbox_due_tenants(INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION integration.outbox_global_backlog() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION integration.outbox_due_tenants(INTEGER) TO omnicontact_worker;
GRANT EXECUTE ON FUNCTION integration.outbox_global_backlog() TO omnicontact_worker;

-- 5. Inbox: trazabilidad mínima del procesamiento -----------------------------------
ALTER TABLE integration.inbox_deduplication ADD COLUMN IF NOT EXISTS aggregate_type TEXT;
ALTER TABLE integration.inbox_deduplication ADD COLUMN IF NOT EXISTS aggregate_id UUID;
ALTER TABLE integration.inbox_deduplication ADD COLUMN IF NOT EXISTS aggregate_version INTEGER;
ALTER TABLE integration.inbox_deduplication ADD COLUMN IF NOT EXISTS correlation_id TEXT;

-- 6. Mensajes en cuarentena (DLQ) con reprocesamiento controlado ---------------------
CREATE TABLE IF NOT EXISTS integration.dead_letter_messages (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    consumer_name           TEXT NOT NULL,
    event_id                UUID NOT NULL,
    event_type              TEXT NOT NULL,
    schema_version          TEXT,
    error_class             TEXT NOT NULL CHECK (error_class IN ('POISON', 'RETRIES_EXHAUSTED')),
    error_code              TEXT NOT NULL,
    last_error              TEXT NOT NULL,
    attempts                INTEGER NOT NULL CHECK (attempts >= 1),
    -- Envelope publicado (los payloads de dominio llevan identificadores, no PII)
    envelope                JSONB NOT NULL,
    status                  TEXT NOT NULL DEFAULT 'QUARANTINED'
                            CHECK (status IN ('QUARANTINED', 'REPROCESS_REQUESTED', 'REPROCESSED', 'DISCARDED')),
    correlation_id          TEXT,
    resolved_by_user_id     UUID,
    resolution_reason       TEXT,
    resolved_at             TIMESTAMPTZ,
    reprocess_count         INTEGER NOT NULL DEFAULT 0,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, consumer_name, event_id),
    CHECK (status NOT IN ('REPROCESS_REQUESTED', 'DISCARDED') OR (resolved_by_user_id IS NOT NULL AND resolution_reason IS NOT NULL)),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, resolved_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS ix_dead_letter_messages_status
    ON integration.dead_letter_messages (tenant_id, status, created_at DESC);

ALTER TABLE integration.dead_letter_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration.dead_letter_messages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_integration_dead_letter_messages ON integration.dead_letter_messages;
CREATE POLICY tenant_isolation_integration_dead_letter_messages ON integration.dead_letter_messages
    FOR ALL USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
REVOKE ALL ON integration.dead_letter_messages FROM PUBLIC;
-- Sin DELETE: la cuarentena se resuelve (reprocesa/descarta) con motivo, no se borra
GRANT SELECT, UPDATE ON integration.dead_letter_messages TO omnicontact_app;
GRANT SELECT, INSERT, UPDATE ON integration.dead_letter_messages TO omnicontact_worker;

CREATE OR REPLACE FUNCTION integration.dead_letter_due_tenants()
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, integration
AS $$
    SELECT DISTINCT d.tenant_id FROM integration.dead_letter_messages d WHERE d.status = 'REPROCESS_REQUESTED';
$$;

REVOKE ALL ON FUNCTION integration.dead_letter_due_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION integration.dead_letter_due_tenants() TO omnicontact_worker;

-- 7. Notificaciones internas persistentes ------------------------------------------
ALTER TABLE integration.notification_jobs ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ;
ALTER TABLE integration.notification_jobs ADD COLUMN IF NOT EXISTS source_event_id UUID;
ALTER TABLE integration.notification_jobs ADD COLUMN IF NOT EXISTS correlation_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS ux_notification_jobs_event_recipient
    ON integration.notification_jobs (tenant_id, source_event_id, recipient_user_id, template_code)
    WHERE source_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_notification_jobs_inbox
    ON integration.notification_jobs (tenant_id, recipient_user_id, created_at DESC)
    WHERE notification_channel = 'IN_APP';

-- 8. Permiso para operar la mensajería (métricas, DLQ y reintentos) ------------------
INSERT INTO iam.permissions (code, domain, action, description, is_sensitive)
VALUES ('integration.messaging.manage', 'integration', 'manage',
        'Ver métricas de mensajería y reprocesar o descartar mensajes en cuarentena (DLQ)', true)
ON CONFLICT (code) DO NOTHING;

INSERT INTO iam.role_permissions (tenant_id, role_id, permission_id)
SELECT r.tenant_id, r.id, p.id
FROM iam.roles r
CROSS JOIN iam.permissions p
WHERE r.code = 'TENANT_ADMIN' AND r.is_system_role = true
  AND p.code = 'integration.messaging.manage'
ON CONFLICT (tenant_id, role_id, permission_id) DO NOTHING;

COMMIT;
