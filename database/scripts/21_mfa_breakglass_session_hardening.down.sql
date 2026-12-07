-- ============================================================================
-- Reversión del script 21 (MFA, break-glass y endurecimiento de sesiones)
--
-- ADVERTENCIA: elimina factores MFA, códigos de recuperación, desafíos y el
-- registro de solicitudes de break-glass. Antes de ejecutarlo:
--   1) pg_dump -Fc de la base (ver docs/remediation/00-baseline.md §6);
--   2) exportar iam.break_glass_requests como evidencia;
--   3) desplegar la versión de la API anterior a la Fase 1 (no usa estos objetos).
-- Las asignaciones de rol creadas por break-glass (is_break_glass = true) se
-- conservan: ya tienen valid_to y quedan vencidas por sí solas.
-- ============================================================================

BEGIN;

DELETE FROM iam.role_permissions rp
USING iam.permissions p
WHERE rp.permission_id = p.id AND p.code = 'iam.break_glass.approve';
DELETE FROM iam.permissions WHERE code = 'iam.break_glass.approve';

DROP FUNCTION IF EXISTS iam.auth_session_state(UUID);
DROP FUNCTION IF EXISTS iam.auth_open_session_v2(UUID, UUID, UUID, TIMESTAMPTZ, TEXT, BOOLEAN, TEXT, TEXT);
DROP FUNCTION IF EXISTS iam.auth_clear_login_failures(TEXT);
DROP FUNCTION IF EXISTS iam.auth_register_login_failure(TEXT);
DROP FUNCTION IF EXISTS iam.auth_login_locked_until(TEXT);

DROP TABLE IF EXISTS iam.login_throttle;
DROP TABLE IF EXISTS iam.break_glass_requests;
DROP TABLE IF EXISTS iam.mfa_challenges;
DROP TABLE IF EXISTS iam.mfa_recovery_codes;
DROP TABLE IF EXISTS iam.mfa_factors;

-- Las sesiones de alcance restringido no deben sobrevivir a la reversión
UPDATE iam.sessions
   SET revoked_at = COALESCE(revoked_at, now()), revoke_reason = COALESCE(revoke_reason, 'ROLLBACK_SCRIPT_21')
 WHERE session_scope <> 'FULL';
ALTER TABLE iam.sessions DROP CONSTRAINT IF EXISTS sessions_session_scope_check;
ALTER TABLE iam.sessions DROP COLUMN IF EXISTS session_scope;

COMMIT;
