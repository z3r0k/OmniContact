-- ============================================================================
-- 40_outbox_traceparent.sql — Fase 12: trazabilidad distribuida a través de la Outbox
-- ----------------------------------------------------------------------------
-- La columna integration.outbox_events.traceparent existía, y el publicador la reenvía
-- como cabecera AMQP, pero ningún productor la escribía: la traza se cortaba en la Outbox.
-- La API y el worker fijan ahora app.traceparent (W3C Trace Context) en la misma consulta
-- que el contexto de tenant; este trigger lo copia a cada evento nuevo si el productor
-- no lo indicó. Cubre por igual enqueue_domain_event y los productores SQL heredados.
-- Solo se acepta el formato W3C (versión 00, ids no nulos): cualquier otro valor se ignora.
-- El traceparent no contiene PII (ids aleatorios de traza/span).
-- Reversión: 40_outbox_traceparent.down.sql (no borra datos).
-- ============================================================================
BEGIN;

CREATE OR REPLACE FUNCTION integration.trg_outbox_fill_traceparent()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v TEXT := NULLIF(current_setting('app.traceparent', true), '');
BEGIN
    IF NEW.traceparent IS NULL
       AND v IS NOT NULL
       AND v ~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$'
       AND substr(v, 4, 32) <> repeat('0', 32)
       AND substr(v, 37, 16) <> repeat('0', 16) THEN
        NEW.traceparent := v;
    ELSIF NEW.traceparent IS NOT NULL
       AND NEW.traceparent !~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$' THEN
        -- Valor no conforme aportado por un productor: se descarta para no propagar basura.
        NEW.traceparent := NULL;
    END IF;
    RETURN NEW;
END;
$$;

COMMENT ON FUNCTION integration.trg_outbox_fill_traceparent() IS
    'Fase 12: copia app.traceparent (W3C) al evento de Outbox para continuar la traza al publicar.';

DROP TRIGGER IF EXISTS trg_outbox_fill_traceparent ON integration.outbox_events;
CREATE TRIGGER trg_outbox_fill_traceparent
    BEFORE INSERT ON integration.outbox_events
    FOR EACH ROW EXECUTE FUNCTION integration.trg_outbox_fill_traceparent();

COMMIT;
