-- ============================================================================
-- 42_least_privilege_identity_and_catalogs.sql — correcciones F13-09 y F13-10 del dictamen Go-Live
-- ----------------------------------------------------------------------------
-- La migración 16 concedió SELECT, INSERT, UPDATE y DELETE sobre todas las tablas de cada esquema.
-- Estas cuatro no pertenecen a una organización y la aplicación no necesita tanto:
--  1. iam.users (sin RLS): nadie de la aplicación lee password_hash; el ingreso usa
--     iam.auth_authenticate, que se ejecuta como propietario. La API solo inserta las columnas del alta
--     de usuarios, así que tampoco puede crear una cuenta con is_platform_super_admin. El worker no inserta.
--  2. platform.tenants, iam.permissions y channel.channels: solo lectura. Las organizaciones y los
--     catálogos comunes los administra el propietario de la base (migraciones).
-- Una columna nueva en iam.users NO será legible por la aplicación hasta concederla aquí de forma explícita.
-- Límite conocido: iam.users sigue sin RLS; nombre y correo son legibles entre organizaciones.
-- Reversión: 42_least_privilege_identity_and_catalogs.down.sql (no hay datos que perder).
-- ============================================================================
BEGIN;

REVOKE ALL ON iam.users FROM omnicontact_app, omnicontact_worker;
GRANT SELECT (id, email, external_idp_sub, full_name, avatar_uri, locale, timezone, mfa_enabled,
              is_platform_super_admin, is_active, last_login_at, created_at, updated_at)
    ON iam.users TO omnicontact_app, omnicontact_worker;
GRANT INSERT (email, full_name, password_hash, locale, timezone, mfa_enabled, is_active)
    ON iam.users TO omnicontact_app;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON platform.tenants, iam.permissions, channel.channels
    FROM omnicontact_app, omnicontact_worker;

COMMIT;
