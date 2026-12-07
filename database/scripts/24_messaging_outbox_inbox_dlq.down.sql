-- ============================================================================
-- Reversión del script 24 (mensajería confiable).
-- Se detiene si hay datos que se perderían y requieren decisión humana:
--   * mensajes en cuarentena (integration.dead_letter_messages) con filas;
--   * eventos ARCHIVED (estado que no existe antes del script 24);
--   * el permiso integration.messaging.manage asignado a roles personalizados.
-- Las columnas agregadas se eliminan (sus datos son operativos de la Fase 2).
-- ============================================================================

BEGIN;

DO $$
DECLARE
    v_dlq INT := 0;
    v_archived INT;
    v_custom INT;
BEGIN
    IF to_regclass('integration.dead_letter_messages') IS NOT NULL THEN
        EXECUTE 'SELECT count(*) FROM integration.dead_letter_messages' INTO v_dlq;
    END IF;
    SELECT count(*) INTO v_archived FROM integration.outbox_events WHERE publish_status = 'ARCHIVED';
    SELECT count(*) INTO v_custom
    FROM iam.role_permissions rp
    JOIN iam.permissions p ON p.id = rp.permission_id
    JOIN iam.roles r ON r.tenant_id = rp.tenant_id AND r.id = rp.role_id
    WHERE p.code = 'integration.messaging.manage' AND r.is_system_role = false;
    IF v_dlq > 0 OR v_archived > 0 OR v_custom > 0 THEN
        RAISE EXCEPTION 'Reversión 24: % mensaje(s) en cuarentena, % evento(s) ARCHIVED, % rol(es) personalizado(s) con integration.messaging.manage. Resuélvalos antes de revertir.',
            v_dlq, v_archived, v_custom;
    END IF;
END
$$;

DELETE FROM iam.role_permissions rp USING iam.permissions p
WHERE rp.permission_id = p.id AND p.code = 'integration.messaging.manage';
DELETE FROM iam.permissions WHERE code = 'integration.messaging.manage';

DROP INDEX IF EXISTS integration.ix_notification_jobs_inbox;
DROP INDEX IF EXISTS integration.ux_notification_jobs_event_recipient;
ALTER TABLE integration.notification_jobs DROP COLUMN IF EXISTS correlation_id;
ALTER TABLE integration.notification_jobs DROP COLUMN IF EXISTS source_event_id;
ALTER TABLE integration.notification_jobs DROP COLUMN IF EXISTS read_at;

DROP FUNCTION IF EXISTS integration.dead_letter_due_tenants();
DROP TABLE IF EXISTS integration.dead_letter_messages;

ALTER TABLE integration.inbox_deduplication DROP COLUMN IF EXISTS correlation_id;
ALTER TABLE integration.inbox_deduplication DROP COLUMN IF EXISTS aggregate_version;
ALTER TABLE integration.inbox_deduplication DROP COLUMN IF EXISTS aggregate_id;
ALTER TABLE integration.inbox_deduplication DROP COLUMN IF EXISTS aggregate_type;

DROP FUNCTION IF EXISTS integration.active_tenant_ids();
DROP FUNCTION IF EXISTS integration.outbox_global_backlog();
DROP FUNCTION IF EXISTS integration.outbox_due_tenants(INTEGER);
DROP FUNCTION IF EXISTS integration.enqueue_domain_event(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, UUID, JSONB, TEXT, platform.data_classification, TEXT, TEXT);

DROP INDEX IF EXISTS integration.ix_outbox_events_due;
DROP INDEX IF EXISTS integration.ix_outbox_events_aggregate;
DROP INDEX IF EXISTS integration.ux_outbox_events_dedupe;
ALTER TABLE integration.outbox_events DROP CONSTRAINT IF EXISTS outbox_events_publish_status_check;
ALTER TABLE integration.outbox_events ADD CONSTRAINT outbox_events_publish_status_check
    CHECK (publish_status IN ('PENDING', 'PUBLISHING', 'PUBLISHED', 'FAILED', 'DLQ'));
ALTER TABLE integration.outbox_events DROP COLUMN IF EXISTS dedupe_key;
ALTER TABLE integration.outbox_events DROP COLUMN IF EXISTS locked_until;

DROP TABLE IF EXISTS integration.messaging_settings;

COMMIT;
