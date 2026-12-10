-- Reversión de 40_outbox_traceparent.sql. No borra datos: los traceparent ya guardados se conservan.
BEGIN;
DROP TRIGGER IF EXISTS trg_outbox_fill_traceparent ON integration.outbox_events;
DROP FUNCTION IF EXISTS integration.trg_outbox_fill_traceparent();
COMMIT;
