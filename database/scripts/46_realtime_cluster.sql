-- ============================================================================
-- 46_realtime_cluster.sql — corrección F13-11 (tiempo real con varias instancias)
-- ----------------------------------------------------------------------------
-- La API reparte los eventos de tiempo real entre instancias con el adaptador oficial de Socket.IO para
-- PostgreSQL (LISTEN/NOTIFY). NOTIFY admite hasta 8 000 bytes; los eventos más grandes se dejan un momento en
-- esta tabla y cada instancia los lee por su identificador. El adaptador borra las filas de más de 30 s.
--  * Contenido transitorio: el mismo evento que ya va a los escritorios autorizados (las salas y la
--    comprobación por organización y permisos siguen en la API). Sin RLS porque cada fila se lee solo por id y
--    vive segundos; el rol de la aplicación puede insertar, leer por id y borrar, nada más.
--  * UNLOGGED: no genera WAL ni se replica; tras una caída se pierden solo eventos en tránsito, que el escritorio
--    recupera al recargar (la fuente de verdad sigue en las tablas de conversación).
-- Reversión: 46_realtime_cluster.down.sql (con la API en REALTIME_ADAPTER=memory).
-- ============================================================================
BEGIN;

CREATE SCHEMA IF NOT EXISTS realtime;
REVOKE ALL ON SCHEMA realtime FROM PUBLIC;
GRANT USAGE ON SCHEMA realtime TO omnicontact_app;

CREATE UNLOGGED TABLE IF NOT EXISTS realtime.socket_io_attachments (
    id          BIGSERIAL UNIQUE,
    created_at  TIMESTAMPTZ DEFAULT now(),
    payload     BYTEA
);
CREATE INDEX IF NOT EXISTS ix_socket_io_attachments_created ON realtime.socket_io_attachments (created_at);

REVOKE ALL ON realtime.socket_io_attachments FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON realtime.socket_io_attachments TO omnicontact_app;
GRANT USAGE ON SEQUENCE realtime.socket_io_attachments_id_seq TO omnicontact_app;

COMMIT;
