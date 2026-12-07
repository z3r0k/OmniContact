-- =============================================================================
-- Fase 2 — Plan de recuperación de eventos legado de la Outbox (opción A: ARCHIVAR)
-- =============================================================================
-- NO SE EJECUTA AUTOMÁTICAMENTE. Requiere aprobación explícita y un respaldo previo.
--
-- Qué hace: pasa a ARCHIVED los eventos PENDING/FAILED creados ANTES del corte del
-- publicador (integration.messaging_settings.publisher_cutover_at). No publica nada,
-- no borra filas y no toca el payload: el historial queda consultable.
--
-- Por qué archivar y no publicar (inventario en docs/remediation/02-...md §6):
--   * Ningún consumidor de la Fase 2 está enlazado a sus routing keys: publicarlos
--     solo los llevaría a la cola unrouted.events.
--   * Los eventos sembrados (seq/tenant) no tienen contrato y su agregado no existe.
--   * Los ChannelMessageReceived con agregado WebhookEvent no cumplen el contrato 1.0.0.
--   * Los ChannelMessageReceived con agregado Conversation ya tuvieron su efecto
--     (el mensaje y el webhook están persistidos y PROCESSED).
--
-- Uso (modo simulación por defecto; hace ROLLBACK):
--   psql -v ON_ERROR_STOP=1 -f database/ops/f2_archive_legacy_outbox.sql
-- Para aplicar de verdad (solo con aprobación):
--   psql -v ON_ERROR_STOP=1 -v apply=1 -f database/ops/f2_archive_legacy_outbox.sql
--
-- Opcional (-v include_false_published=1): también archiva los eventos legado marcados
-- PUBLISHED sin que hubiera broker (publicaciones falsas de los seeds; published_at no
-- es confiable). Por defecto NO se tocan.
--
-- Reversión: los eventos archivados por este script llevan
-- last_error = 'LEGACY_ARCHIVED_F2:<estado anterior>'; ver el bloque de reversión al final.
-- =============================================================================
\set ON_ERROR_STOP on
\if :{?apply}
\else
  \set apply 0
\endif
\if :{?include_false_published}
\else
  \set include_false_published 0
\endif

BEGIN;

SELECT publisher_cutover_at AS corte FROM integration.messaging_settings;

-- Inventario previo (sin payload).
SELECT tenant_id, publish_status, event_type, aggregate_type, count(*) AS eventos
  FROM integration.outbox_events o
 WHERE o.created_at < (SELECT publisher_cutover_at FROM integration.messaging_settings)
   AND o.publish_status IN ('PENDING', 'FAILED', 'PUBLISHED')
 GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4;

WITH archivados AS (
  UPDATE integration.outbox_events o
     SET last_error = 'LEGACY_ARCHIVED_F2:' || o.publish_status,
         publish_status = 'ARCHIVED',
         locked_until = NULL
   WHERE o.created_at < (SELECT publisher_cutover_at FROM integration.messaging_settings)
     AND (o.publish_status IN ('PENDING', 'FAILED')
          OR (:include_false_published = 1 AND o.publish_status = 'PUBLISHED'))
  RETURNING o.tenant_id, o.event_type
)
SELECT tenant_id, event_type, count(*) AS archivados FROM archivados GROUP BY 1, 2 ORDER BY 1, 2;

-- Verificación: no debe quedar backlog legado.
SELECT tenant_id, pending, legacy_pending FROM integration.outbox_global_backlog();

\if :apply
  COMMIT;
  \echo 'APLICADO: eventos legado archivados.'
\else
  ROLLBACK;
  \echo 'SIMULACIÓN: ROLLBACK, no se modificó nada. Use -v apply=1 con aprobación.'
\endif

-- -----------------------------------------------------------------------------
-- Reversión (manual, solo con aprobación):
--   UPDATE integration.outbox_events
--      SET publish_status = split_part(last_error, ':', 2), last_error = NULL
--    WHERE publish_status = 'ARCHIVED' AND last_error LIKE 'LEGACY_ARCHIVED_F2:%';
-- -----------------------------------------------------------------------------
