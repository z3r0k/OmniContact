-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER — AUTENTICACIÓN LOCAL CON BCRYPT (pgcrypto)
-- Agrega password_hash a iam.users y asigna contraseña de desarrollo
-- hasheada con bcrypt (OmniContact2026!) a usuarios sin hash previo.
-- ============================================================================

ALTER TABLE iam.users
    ADD COLUMN IF NOT EXISTS password_hash TEXT;

-- Hashear contraseña inicial de desarrollo ('OmniContact2026!') usando pgcrypto bcrypt
UPDATE iam.users
SET password_hash = crypt('OmniContact2026!', gen_salt('bf', 8)),
    updated_at = now()
WHERE password_hash IS NULL;
