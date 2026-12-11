-- Reversión de 42_least_privilege_identity_and_catalogs.sql: devuelve los permisos anteriores (16 y 20).
-- Reabre F13-09 y F13-10. No toca datos.
BEGIN;
REVOKE ALL ON iam.users FROM omnicontact_app, omnicontact_worker;
GRANT SELECT, INSERT ON iam.users TO omnicontact_app, omnicontact_worker;
GRANT INSERT, UPDATE, DELETE ON platform.tenants, iam.permissions, channel.channels TO omnicontact_app, omnicontact_worker;
COMMIT;
