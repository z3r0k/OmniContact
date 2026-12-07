-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x
-- Script 21: MFA (TOTP), acceso de emergencia (break-glass) y endurecimiento
--            de sesiones — Fase 1 de remediación (2026-12-02)
--
-- Cubre:
--   GAP-M02-006  Sin MFA ni break-glass para privilegiados.
--   F1-04        La vigencia (valid_to) de los roles no limitaba la sesión.
--   F1-07        Sin bloqueo por cuenta ante fuerza bruta en el ingreso.
--
-- Principios:
--   * Aditivo e idempotente: no modifica objetos de los scripts 01–20.
--   * Tablas por organización con ENABLE + FORCE RLS y FK compuestas.
--   * Los secretos TOTP se guardan cifrados (AES-256-GCM) por la API; la base
--     nunca recibe la clave de cifrado.
--   * Reversión: 21_mfa_breakglass_session_hardening.down.sql
-- ============================================================================

-- 1. Permiso nuevo del catálogo ----------------------------------------------
INSERT INTO iam.permissions (code, domain, action, description, is_sensitive)
VALUES ('iam.break_glass.approve', 'iam', 'approve',
        'Aprobar, rechazar o revocar accesos de emergencia (break-glass)', true)
ON CONFLICT (code) DO NOTHING;

-- 2. Alcance de la sesión ------------------------------------------------------
--    FULL: sesión normal. MFA_ENROLLMENT: solo permite enrolar el segundo factor.
ALTER TABLE iam.sessions
    ADD COLUMN IF NOT EXISTS session_scope TEXT NOT NULL DEFAULT 'FULL';
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sessions_session_scope_check') THEN
        ALTER TABLE iam.sessions
            ADD CONSTRAINT sessions_session_scope_check CHECK (session_scope IN ('FULL', 'MFA_ENROLLMENT'));
    END IF;
END
$$;

-- 3. Factores MFA (uno vivo por usuario y organización) ------------------------
CREATE TABLE IF NOT EXISTS iam.mfa_factors (
    tenant_id           UUID NOT NULL,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    user_id             UUID NOT NULL,
    factor_type         TEXT NOT NULL DEFAULT 'TOTP' CHECK (factor_type IN ('TOTP')),
    status              TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ACTIVE', 'REVOKED')),
    secret_ciphertext   TEXT NOT NULL,
    key_version         SMALLINT NOT NULL DEFAULT 1,
    last_used_step      BIGINT,
    failed_attempts     INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
    locked_until        TIMESTAMPTZ,
    activated_at        TIMESTAMPTZ,
    revoked_at          TIMESTAMPTZ,
    revoked_by          UUID,
    revoke_reason       TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    CHECK (status <> 'ACTIVE' OR activated_at IS NOT NULL),
    CHECK (status <> 'REVOKED' OR (revoked_at IS NOT NULL AND revoke_reason IS NOT NULL)),
    FOREIGN KEY (tenant_id, user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_mfa_factors_one_live
    ON iam.mfa_factors (tenant_id, user_id) WHERE status IN ('PENDING', 'ACTIVE');

-- 4. Códigos de recuperación (solo hash HMAC; un uso) --------------------------
CREATE TABLE IF NOT EXISTS iam.mfa_recovery_codes (
    tenant_id           UUID NOT NULL,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    user_id             UUID NOT NULL,
    factor_id           UUID NOT NULL,
    code_hash           TEXT NOT NULL,
    used_at             TIMESTAMPTZ,
    invalidated_at      TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, factor_id, code_hash),
    FOREIGN KEY (tenant_id, factor_id) REFERENCES iam.mfa_factors (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE CASCADE
);

-- 5. Desafíos de ingreso (segundo paso tras la contraseña) ---------------------
CREATE TABLE IF NOT EXISTS iam.mfa_challenges (
    tenant_id           UUID NOT NULL,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    user_id             UUID NOT NULL,
    purpose             TEXT NOT NULL DEFAULT 'LOGIN' CHECK (purpose IN ('LOGIN')),
    attempts            INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    max_attempts        INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
    expires_at          TIMESTAMPTZ NOT NULL,
    consumed_at         TIMESTAMPTZ,
    ip_address          INET,
    user_agent          TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (id),
    FOREIGN KEY (tenant_id, user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE CASCADE
);

-- 6. Solicitudes de acceso de emergencia (break-glass) -------------------------
CREATE TABLE IF NOT EXISTS iam.break_glass_requests (
    tenant_id           UUID NOT NULL,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    requester_user_id   UUID NOT NULL,
    role_id             UUID NOT NULL,
    reason              TEXT NOT NULL CHECK (char_length(btrim(reason)) >= 20),
    duration_minutes    INTEGER NOT NULL CHECK (duration_minutes BETWEEN 5 AND 240),
    status              TEXT NOT NULL DEFAULT 'PENDING'
                        CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'REVOKED', 'EXPIRED')),
    request_expires_at  TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '60 minutes'),
    approver_user_id    UUID,
    decision_reason     TEXT,
    decided_at          TIMESTAMPTZ,
    assignment_id       UUID,
    access_expires_at   TIMESTAMPTZ,
    revoked_at          TIMESTAMPTZ,
    revoked_by          UUID,
    revoke_reason       TEXT,
    correlation_id      TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    -- Segregación: nadie aprueba su propio acceso de emergencia
    CHECK (approver_user_id IS NULL OR approver_user_id <> requester_user_id),
    CHECK (status NOT IN ('APPROVED', 'REJECTED') OR (approver_user_id IS NOT NULL AND decided_at IS NOT NULL AND decision_reason IS NOT NULL)),
    CHECK (status <> 'APPROVED' OR (assignment_id IS NOT NULL AND access_expires_at IS NOT NULL)),
    CHECK (status <> 'REVOKED' OR (revoked_at IS NOT NULL AND revoke_reason IS NOT NULL)),
    FOREIGN KEY (tenant_id, requester_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, approver_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, role_id) REFERENCES iam.roles (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, assignment_id) REFERENCES iam.user_role_assignments (tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS ix_break_glass_requests_status
    ON iam.break_glass_requests (tenant_id, status, created_at DESC);

-- 7. RLS por organización en las tablas nuevas ---------------------------------
DO $$
DECLARE
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['mfa_factors', 'mfa_recovery_codes', 'mfa_challenges', 'break_glass_requests'] LOOP
        EXECUTE format('ALTER TABLE iam.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE iam.%I FORCE ROW LEVEL SECURITY', t);
        EXECUTE format('DROP POLICY IF EXISTS %I ON iam.%I', 'tenant_isolation_iam_' || t, t);
        EXECUTE format(
            'CREATE POLICY %I ON iam.%I FOR ALL USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id())',
            'tenant_isolation_iam_' || t, t);
        EXECUTE format('REVOKE ALL ON iam.%I FROM PUBLIC', t);
        -- Sin DELETE: los factores, códigos y solicitudes se revocan, no se borran (evidencia)
        EXECUTE format('GRANT SELECT, INSERT, UPDATE ON iam.%I TO omnicontact_app', t);
    END LOOP;
END
$$;

-- 8. Bloqueo por cuenta ante intentos fallidos de ingreso ----------------------
--    Tabla global (sin tenant): solo accesible mediante funciones SECURITY DEFINER.
--    Se guarda el hash del correo, no el correo.
CREATE TABLE IF NOT EXISTS iam.login_throttle (
    email_hash          TEXT PRIMARY KEY,
    failed_count        INTEGER NOT NULL DEFAULT 0,
    window_started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    locked_until        TIMESTAMPTZ,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
REVOKE ALL ON iam.login_throttle FROM PUBLIC, omnicontact_app, omnicontact_worker;

CREATE OR REPLACE FUNCTION iam.auth_login_locked_until(p_email TEXT)
RETURNS TIMESTAMPTZ
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT lt.locked_until
    FROM iam.login_throttle lt
    WHERE lt.email_hash = encode(digest(lower(btrim(p_email)), 'sha256'), 'hex')
      AND lt.locked_until > now();
$$;

-- Política: 5 fallos dentro de 15 minutos bloquean la cuenta 15 minutos.
CREATE OR REPLACE FUNCTION iam.auth_register_login_failure(p_email TEXT)
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_hash TEXT := encode(digest(lower(btrim(p_email)), 'sha256'), 'hex');
    v_row  iam.login_throttle;
BEGIN
    INSERT INTO iam.login_throttle AS lt (email_hash, failed_count, window_started_at)
    VALUES (v_hash, 1, now())
    ON CONFLICT (email_hash) DO UPDATE SET
        failed_count = CASE WHEN lt.window_started_at < now() - interval '15 minutes' THEN 1 ELSE lt.failed_count + 1 END,
        window_started_at = CASE WHEN lt.window_started_at < now() - interval '15 minutes' THEN now() ELSE lt.window_started_at END,
        updated_at = now()
    RETURNING * INTO v_row;

    IF v_row.failed_count >= 5 THEN
        UPDATE iam.login_throttle
           SET locked_until = now() + interval '15 minutes', failed_count = 0, window_started_at = now()
         WHERE email_hash = v_hash
        RETURNING locked_until INTO v_row.locked_until;
    END IF;
    RETURN v_row.locked_until;
END;
$$;

CREATE OR REPLACE FUNCTION iam.auth_clear_login_failures(p_email TEXT)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    DELETE FROM iam.login_throttle
    WHERE email_hash = encode(digest(lower(btrim(p_email)), 'sha256'), 'hex')
      AND (locked_until IS NULL OR locked_until <= now());
$$;

-- 9. Apertura y estado de sesión con alcance y MFA -----------------------------
CREATE OR REPLACE FUNCTION iam.auth_open_session_v2(
    p_tenant_id UUID, p_user_id UUID, p_session_id UUID, p_expires_at TIMESTAMPTZ,
    p_scope TEXT, p_mfa_verified BOOLEAN,
    p_ip TEXT DEFAULT NULL, p_user_agent TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_ip INET;
BEGIN
    BEGIN
        v_ip := NULLIF(p_ip, '')::inet;
    EXCEPTION WHEN invalid_text_representation THEN
        v_ip := NULL;
    END;
    INSERT INTO iam.sessions (tenant_id, id, user_id, refresh_token_hash, ip_address, user_agent,
                              expires_at, session_scope, mfa_verified_at)
    VALUES (p_tenant_id, p_session_id, p_user_id, encode(digest(p_session_id::text, 'sha256'), 'hex'),
            v_ip, left(p_user_agent, 300), p_expires_at, p_scope,
            CASE WHEN p_mfa_verified THEN now() END);
END;
$$;

CREATE OR REPLACE FUNCTION iam.auth_session_state(p_session_id UUID)
RETURNS TABLE (active BOOLEAN, session_scope TEXT, mfa_verified BOOLEAN)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT (s.revoked_at IS NULL AND s.expires_at > now()
            AND m.membership_status = 'ACTIVE' AND u.is_active) AS active,
           s.session_scope,
           s.mfa_verified_at IS NOT NULL AS mfa_verified
    FROM iam.sessions s
    JOIN iam.user_tenant_memberships m ON m.tenant_id = s.tenant_id AND m.user_id = s.user_id
    JOIN iam.users u ON u.id = s.user_id
    WHERE s.id = p_session_id;
$$;

-- 10. Privilegios de las funciones --------------------------------------------
REVOKE ALL ON FUNCTION
    iam.auth_login_locked_until(TEXT),
    iam.auth_register_login_failure(TEXT),
    iam.auth_clear_login_failures(TEXT),
    iam.auth_open_session_v2(UUID, UUID, UUID, TIMESTAMPTZ, TEXT, BOOLEAN, TEXT, TEXT),
    iam.auth_session_state(UUID)
FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
    iam.auth_login_locked_until(TEXT),
    iam.auth_register_login_failure(TEXT),
    iam.auth_clear_login_failures(TEXT),
    iam.auth_open_session_v2(UUID, UUID, UUID, TIMESTAMPTZ, TEXT, BOOLEAN, TEXT, TEXT),
    iam.auth_session_state(UUID)
TO omnicontact_app;

-- 11. Asignar el permiso nuevo a los roles TENANT_ADMIN y SECURITY_OFFICER existentes
INSERT INTO iam.role_permissions (tenant_id, role_id, permission_id)
SELECT r.tenant_id, r.id, p.id
FROM iam.roles r
CROSS JOIN iam.permissions p
WHERE r.code IN ('TENANT_ADMIN', 'SECURITY_OFFICER')
  AND r.is_system_role = true
  AND p.code = 'iam.break_glass.approve'
ON CONFLICT (tenant_id, role_id, permission_id) DO NOTHING;
