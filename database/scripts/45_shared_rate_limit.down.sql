-- Reversión de 45_shared_rate_limit.sql. Los contadores son temporales: no se pierde nada que deba conservarse.
-- Con esta versión del código y sin la migración, la API registra el aviso rate_limit.shared_unavailable y
-- cuenta en la memoria de cada instancia, como antes.
BEGIN;
DROP FUNCTION IF EXISTS platform.rate_limit_hit(TEXT, INT);
-- contract-approved: M26-004, contadores temporales sin valor de negocio; aprobado con el plan del 2026-12-15
DROP TABLE IF EXISTS platform.rate_limit_counters;
COMMIT;
