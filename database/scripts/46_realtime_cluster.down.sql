-- Reversión de 46_realtime_cluster.sql. Solo hay eventos en tránsito: no se pierde nada que deba conservarse.
-- Antes de revertir, arrancar la API con REALTIME_ADAPTER=memory (una sola instancia): sin la tabla, los eventos
-- de más de 8 000 bytes no se repartirían.
BEGIN;
-- contract-approved: F13-11, tabla de eventos en tránsito sin valor de negocio; aprobado con el plan del 2026-12-15
DROP TABLE IF EXISTS realtime.socket_io_attachments;
-- contract-approved: F13-11, esquema creado solo para el adaptador de tiempo real
DROP SCHEMA IF EXISTS realtime;
COMMIT;
