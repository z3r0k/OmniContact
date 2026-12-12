-- Reversión de 44_password_lifecycle.sql. Borra los enlaces pendientes y la fecha del último cambio.
-- Las cuentas creadas con esta versión que aún no eligieron contraseña quedan sin poder entrar
-- hasta que alguien les fije una: revisar antes con
--   SELECT count(*) FROM iam.users WHERE password_hash IS NULL;
-- Con esta versión del código y sin la migración, crear usuarios y gestionar contraseñas falla (función inexistente).
BEGIN;
DROP FUNCTION IF EXISTS iam.auth_password_status(UUID);
DROP FUNCTION IF EXISTS iam.auth_record_password_token_delivery(UUID, TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS iam.auth_change_password(UUID, TEXT, TEXT);
DROP FUNCTION IF EXISTS iam.auth_consume_password_token(TEXT, TEXT);
DROP FUNCTION IF EXISTS iam.auth_user_for_password_reset(TEXT);
DROP FUNCTION IF EXISTS iam.auth_password_token_owner(TEXT);
DROP FUNCTION IF EXISTS iam.auth_issue_password_token(UUID, TEXT, TEXT, INT, UUID, UUID, TEXT, TEXT);
DROP FUNCTION IF EXISTS iam.auth_password_audit(UUID, UUID, TEXT, JSONB, TEXT, UUID);
DROP TABLE IF EXISTS iam.password_tokens;
ALTER TABLE iam.users DROP COLUMN IF EXISTS password_changed_at;
COMMIT;
