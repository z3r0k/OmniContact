-- ============================================================================
-- SOLO DESARROLLO — Fase 4: calendario laboral y política SLA SINTÉTICOS por organización.
--
--  * NO es el calendario de ninguna jurisdicción: lunes a viernes 08:00–17:00 en la zona horaria
--    de cada organización, SIN festivos (los festivos reales los entrega negocio/legal).
--  * La política "comodín" tiene plazos de ejemplo sin valor legal (SYNTHETIC_PENDING_LEGAL) y
--    solo aplica cuando ninguna política más específica coincide.
--  * Requiere el script 27. Lo carga un superusuario (los triggers solo permiten crear filas
--    SYNTHETIC así). Idempotente.
-- ============================================================================

BEGIN;

INSERT INTO cases.business_calendars (tenant_id, id, code, version, name, jurisdiction, timezone, status, effective_from, source_reference)
SELECT t.id, md5('dev-sla-calendar-' || t.id)::uuid, 'DEV-SINTETICO', 1,
       'Calendario SINTÉTICO de desarrollo (sin festivos, sin valor legal)', 'DEFAULT', t.default_timezone, 'SYNTHETIC',
       DATE '2020-01-01', 'Datos sintéticos de desarrollo — pendiente de calendario aprobado por negocio/legal'
  FROM platform.tenants t
 WHERE EXISTS (SELECT 1 FROM pg_timezone_names z WHERE z.name = t.default_timezone)
ON CONFLICT (tenant_id, code, version) DO NOTHING;

INSERT INTO cases.business_calendar_hours (tenant_id, id, calendar_id, iso_dow, start_time, end_time)
SELECT c.tenant_id, md5('dev-sla-hours-' || c.id || '-' || d)::uuid, c.id, d, TIME '08:00', TIME '17:00'
  FROM cases.business_calendars c
 CROSS JOIN generate_series(1, 5) AS d
 WHERE c.code = 'DEV-SINTETICO' AND c.version = 1 AND c.status = 'SYNTHETIC'
ON CONFLICT (tenant_id, id) DO NOTHING;

INSERT INTO cases.sla_policies (tenant_id, id, policy_key, version, status, name, jurisdiction, pqrs_type, category_id, priority,
                                first_response_minutes, resolution_minutes, warning_threshold_pct, effective_from)
SELECT t.id, md5('dev-sla-catchall-' || t.id)::uuid, md5('dev-sla-catchall-' || t.id)::uuid, 1, 'SYNTHETIC_PENDING_LEGAL',
       'SINTÉTICA — política comodín de desarrollo (sin valor legal)', 'DEFAULT', NULL, NULL, NULL,
       480, 7200, 80, '-infinity'::timestamptz
  FROM platform.tenants t
ON CONFLICT (tenant_id, id) DO NOTHING;

COMMIT;
