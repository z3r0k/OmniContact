-- ============================================================================
-- 44_password_lifecycle.sql — corrección F13-21 del dictamen Go-Live
-- ----------------------------------------------------------------------------
-- Antes: el administrador elegía la contraseña de la otra persona (la pantalla traía la de las cuentas demo)
-- y nadie podía cambiarla después. Desde esta versión:
--  * Alta: la cuenta nace sin contraseña y con un enlace de un solo uso para que la persona elija la suya.
--  * Restablecer: un administrador anula la contraseña, cierra las sesiones y emite un enlace nuevo.
--  * Olvidé mi contraseña: la propia persona pide un enlace a su correo (la contraseña actual sigue valiendo
--    hasta que use el enlace).
--  * Cambiar la propia contraseña con la actual.
-- Los enlaces se guardan solo como huella SHA-256. La API no lee ni escribe contraseñas ni enlaces: lo hacen
-- estas funciones (la migración 42 ya le quitó la lectura de password_hash, y eso se mantiene).
-- Las cuentas existentes no cambian.
-- Reversión: 44_password_lifecycle.down.sql.
-- ============================================================================
BEGIN;

ALTER TABLE iam.users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS iam.password_tokens (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id             UUID NOT NULL REFERENCES iam.users (id) ON DELETE CASCADE,
    token_hash          TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    purpose             TEXT NOT NULL CHECK (purpose IN ('ACTIVATION', 'ADMIN_RESET', 'SELF_RESET')),
    issued_by           UUID REFERENCES iam.users (id),
    issued_in_tenant    UUID REFERENCES platform.tenants (id),
    delivery            TEXT NOT NULL CHECK (delivery IN ('EMAIL', 'SHOWN_ONCE')),
    delivery_status     TEXT NOT NULL DEFAULT 'PENDING' CHECK (delivery_status IN ('PENDING', 'SENT', 'FAILED', 'NOT_APPLICABLE')),
    delivery_error      TEXT CHECK (delivery_error IS NULL OR delivery_error ~ '^[A-Z0-9_]{1,60}$'),
    provider_message_id TEXT CHECK (provider_message_id IS NULL OR length(provider_message_id) <= 200),
    expires_at          TIMESTAMPTZ NOT NULL,
    used_at             TIMESTAMPTZ,
    revoked_at          TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (expires_at > created_at),
    CHECK (purpose = 'SELF_RESET' OR (issued_by IS NOT NULL AND issued_in_tenant IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS ix_password_tokens_user ON iam.password_tokens (user_id, created_at DESC);
-- Nadie de la aplicación toca la tabla directamente
REVOKE ALL ON iam.password_tokens FROM PUBLIC, omnicontact_app, omnicontact_worker, omnicontact_analytics_ro, omnicontact_auditor_ro;

-- Auditoría en cada organización activa de la persona (la identidad es global; la bitácora es por organización)
CREATE OR REPLACE FUNCTION iam.auth_password_audit(p_user_id UUID, p_actor_id UUID, p_action TEXT, p_after JSONB, p_reason TEXT, p_only_tenant UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
    INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, data_classification)
    SELECT m.tenant_id, 'USER', p_actor_id, p_action, 'iam.users', p_user_id::text, p_after, p_reason, 'RESTRICTED'
      FROM iam.user_tenant_memberships m
     WHERE m.user_id = p_user_id AND m.membership_status = 'ACTIVE'
       AND (p_only_tenant IS NULL OR m.tenant_id = p_only_tenant);
END;
$$;

-- 1. Emitir un enlace. Devuelve cero filas si se superó el límite de pedidos propios.
CREATE OR REPLACE FUNCTION iam.auth_issue_password_token(
    p_user_id UUID, p_purpose TEXT, p_token_hash TEXT, p_ttl_seconds INT,
    p_issued_by UUID, p_tenant_id UUID, p_delivery TEXT, p_reason TEXT DEFAULT NULL
)
RETURNS TABLE (token_id UUID, expires_at TIMESTAMPTZ, revoked_sessions INT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_id UUID;
    v_exp TIMESTAMPTZ;
    v_sessions INT := 0;
    v_orgs INT;
BEGIN
    IF p_ttl_seconds IS NULL OR p_ttl_seconds < 300 OR p_ttl_seconds > 259200 THEN
        RAISE EXCEPTION 'PASSWORD_TOKEN_TTL_INVALID' USING ERRCODE = '22023';
    END IF;
    PERFORM 1 FROM iam.users u WHERE u.id = p_user_id AND u.is_active FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'PASSWORD_USER_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;

    IF p_purpose IN ('ACTIVATION', 'ADMIN_RESET') THEN
        -- Quien emite y la persona deben pertenecer a la organización desde la que se emite
        PERFORM 1 FROM iam.user_tenant_memberships m WHERE m.tenant_id = p_tenant_id AND m.user_id = p_user_id;
        IF NOT FOUND THEN RAISE EXCEPTION 'PASSWORD_USER_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
        PERFORM 1 FROM iam.user_tenant_memberships m
          WHERE m.tenant_id = p_tenant_id AND m.user_id = p_issued_by AND m.membership_status = 'ACTIVE';
        IF NOT FOUND THEN RAISE EXCEPTION 'PASSWORD_ISSUER_NOT_MEMBER' USING ERRCODE = '42501'; END IF;
        IF p_issued_by = p_user_id THEN RAISE EXCEPTION 'PASSWORD_SELF_RESET_BY_ADMIN' USING ERRCODE = '42501'; END IF;
        -- Una organización no puede tomar el control de una identidad que comparte con otra
        SELECT count(*) INTO v_orgs FROM iam.user_tenant_memberships m WHERE m.user_id = p_user_id;
        IF v_orgs > 1 THEN RAISE EXCEPTION 'PASSWORD_SHARED_IDENTITY' USING ERRCODE = '42501'; END IF;
    ELSIF p_purpose = 'SELF_RESET' THEN
        IF p_issued_by IS NOT NULL OR p_tenant_id IS NOT NULL OR p_delivery <> 'EMAIL' THEN
            RAISE EXCEPTION 'PASSWORD_TOKEN_INVALID_REQUEST' USING ERRCODE = '22023';
        END IF;
        -- Como mucho 3 pedidos por hora y persona
        IF (SELECT count(*) FROM iam.password_tokens t
             WHERE t.user_id = p_user_id AND t.purpose = 'SELF_RESET' AND t.created_at > now() - interval '1 hour') >= 3 THEN
            RETURN;
        END IF;
    ELSE
        RAISE EXCEPTION 'PASSWORD_TOKEN_INVALID_REQUEST' USING ERRCODE = '22023';
    END IF;

    IF p_purpose = 'ACTIVATION' AND EXISTS (SELECT 1 FROM iam.users u WHERE u.id = p_user_id AND u.password_hash IS NOT NULL) THEN
        RAISE EXCEPTION 'PASSWORD_ALREADY_SET' USING ERRCODE = '55000';
    END IF;

    -- Un solo enlace vivo por persona
    UPDATE iam.password_tokens t SET revoked_at = now()
     WHERE t.user_id = p_user_id AND t.used_at IS NULL AND t.revoked_at IS NULL;

    IF p_purpose = 'ADMIN_RESET' THEN
        -- Restablecer anula la contraseña actual y cierra las sesiones
        UPDATE iam.users SET password_hash = NULL, updated_at = now() WHERE id = p_user_id;
        UPDATE iam.sessions SET revoked_at = now(), revoke_reason = 'PASSWORD_RESET_BY_ADMIN'
         WHERE user_id = p_user_id AND revoked_at IS NULL;
        GET DIAGNOSTICS v_sessions = ROW_COUNT;
    END IF;

    INSERT INTO iam.password_tokens (user_id, token_hash, purpose, issued_by, issued_in_tenant, delivery, delivery_status, expires_at)
    VALUES (p_user_id, p_token_hash, p_purpose, p_issued_by, p_tenant_id, p_delivery,
            CASE WHEN p_delivery = 'SHOWN_ONCE' THEN 'NOT_APPLICABLE' ELSE 'PENDING' END,
            now() + make_interval(secs => p_ttl_seconds))
    RETURNING id, password_tokens.expires_at INTO v_id, v_exp;

    PERFORM iam.auth_password_audit(p_user_id, COALESCE(p_issued_by, p_user_id),
        CASE p_purpose WHEN 'ACTIVATION' THEN 'AUTH_PASSWORD_ACTIVATION_ISSUED'
                       WHEN 'ADMIN_RESET' THEN 'AUTH_PASSWORD_RESET_BY_ADMIN'
                       ELSE 'AUTH_PASSWORD_RESET_REQUESTED' END,
        jsonb_build_object('tokenId', v_id, 'delivery', p_delivery, 'expiresAt', v_exp, 'revokedSessions', v_sessions),
        p_reason, p_tenant_id);

    RETURN QUERY SELECT v_id, v_exp, v_sessions;
END;
$$;

-- 2. Persona a la que se le puede enviar un enlace por "olvidé mi contraseña"
CREATE OR REPLACE FUNCTION iam.auth_user_for_password_reset(p_email TEXT)
RETURNS TABLE (user_id UUID, email TEXT, full_name TEXT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT u.id, u.email::text, u.full_name
      FROM iam.users u
     WHERE lower(u.email::text) = lower(p_email) AND u.is_active
       AND EXISTS (SELECT 1 FROM iam.user_tenant_memberships m
                     JOIN platform.tenants t ON t.id = m.tenant_id AND t.status IN ('ACTIVE', 'TRIAL')
                    WHERE m.user_id = u.id AND m.membership_status = 'ACTIVE')
     LIMIT 1;
$$;

-- 3a. Dueño de un enlace válido (para aplicar las reglas de la contraseña antes de usarlo)
CREATE OR REPLACE FUNCTION iam.auth_password_token_owner(p_token_hash TEXT)
RETURNS TABLE (email TEXT, full_name TEXT, purpose TEXT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT u.email::text, u.full_name, t.purpose
      FROM iam.password_tokens t JOIN iam.users u ON u.id = t.user_id AND u.is_active
     WHERE t.token_hash = p_token_hash AND t.used_at IS NULL AND t.revoked_at IS NULL AND t.expires_at > now();
$$;

-- 3. Usar un enlace para fijar la contraseña. Cierra todas las sesiones.
CREATE OR REPLACE FUNCTION iam.auth_consume_password_token(p_token_hash TEXT, p_new_password TEXT)
RETURNS TABLE (user_id UUID, purpose TEXT, revoked_sessions INT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_tok iam.password_tokens%ROWTYPE;
    v_hash TEXT;
    v_email TEXT;
    v_sessions INT;
BEGIN
    SELECT * INTO v_tok FROM iam.password_tokens t WHERE t.token_hash = p_token_hash FOR UPDATE;
    IF NOT FOUND OR v_tok.used_at IS NOT NULL OR v_tok.revoked_at IS NOT NULL OR v_tok.expires_at <= now() THEN
        RAISE EXCEPTION 'PASSWORD_TOKEN_INVALID' USING ERRCODE = '22023';
    END IF;
    SELECT u.password_hash, u.email::text INTO v_hash, v_email FROM iam.users u WHERE u.id = v_tok.user_id AND u.is_active FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'PASSWORD_TOKEN_INVALID' USING ERRCODE = '22023'; END IF;
    IF v_hash IS NOT NULL AND v_hash = crypt(p_new_password, v_hash) THEN
        RAISE EXCEPTION 'PASSWORD_REUSED' USING ERRCODE = '22023';
    END IF;

    UPDATE iam.users SET password_hash = crypt(p_new_password, gen_salt('bf', 10)), password_changed_at = now(), updated_at = now()
     WHERE id = v_tok.user_id;
    UPDATE iam.password_tokens t SET used_at = now() WHERE t.id = v_tok.id;
    UPDATE iam.password_tokens t SET revoked_at = now()
     WHERE t.user_id = v_tok.user_id AND t.id <> v_tok.id AND t.used_at IS NULL AND t.revoked_at IS NULL;
    UPDATE iam.sessions SET revoked_at = now(), revoke_reason = 'PASSWORD_CHANGED'
     WHERE iam.sessions.user_id = v_tok.user_id AND revoked_at IS NULL;
    GET DIAGNOSTICS v_sessions = ROW_COUNT;
    PERFORM iam.auth_clear_login_failures(v_email);

    PERFORM iam.auth_password_audit(v_tok.user_id, v_tok.user_id, 'AUTH_PASSWORD_SET',
        jsonb_build_object('tokenId', v_tok.id, 'purpose', v_tok.purpose, 'revokedSessions', v_sessions), NULL, NULL);
    RETURN QUERY SELECT v_tok.user_id, v_tok.purpose, v_sessions;
END;
$$;

-- 4. Cambiar la propia contraseña con la actual. Cierra todas las sesiones.
CREATE OR REPLACE FUNCTION iam.auth_change_password(p_user_id UUID, p_current TEXT, p_new TEXT)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_hash TEXT;
    v_sessions INT;
BEGIN
    SELECT u.password_hash INTO v_hash FROM iam.users u WHERE u.id = p_user_id AND u.is_active FOR UPDATE;
    IF v_hash IS NULL OR v_hash IS DISTINCT FROM crypt(p_current, v_hash) THEN
        RAISE EXCEPTION 'PASSWORD_CURRENT_INVALID' USING ERRCODE = '28P01';
    END IF;
    IF v_hash = crypt(p_new, v_hash) THEN
        RAISE EXCEPTION 'PASSWORD_REUSED' USING ERRCODE = '22023';
    END IF;
    UPDATE iam.users SET password_hash = crypt(p_new, gen_salt('bf', 10)), password_changed_at = now(), updated_at = now()
     WHERE id = p_user_id;
    UPDATE iam.password_tokens t SET revoked_at = now() WHERE t.user_id = p_user_id AND t.used_at IS NULL AND t.revoked_at IS NULL;
    UPDATE iam.sessions SET revoked_at = now(), revoke_reason = 'PASSWORD_CHANGED' WHERE user_id = p_user_id AND revoked_at IS NULL;
    GET DIAGNOSTICS v_sessions = ROW_COUNT;
    PERFORM iam.auth_password_audit(p_user_id, p_user_id, 'AUTH_PASSWORD_CHANGED', jsonb_build_object('revokedSessions', v_sessions), NULL, NULL);
    RETURN v_sessions;
END;
$$;

-- 5. Resultado del envío del correo (sin contenido ni destinatario)
CREATE OR REPLACE FUNCTION iam.auth_record_password_token_delivery(p_token_id UUID, p_status TEXT, p_provider_message_id TEXT, p_error TEXT)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    UPDATE iam.password_tokens
       SET delivery_status = p_status, provider_message_id = left(p_provider_message_id, 200), delivery_error = p_error
     WHERE id = p_token_id AND delivery = 'EMAIL' AND p_status IN ('SENT', 'FAILED');
$$;

-- 6. Estado visible para el administrador (sin huellas)
CREATE OR REPLACE FUNCTION iam.auth_password_status(p_tenant_id UUID)
RETURNS TABLE (user_id UUID, has_password BOOLEAN, password_changed_at TIMESTAMPTZ, pending_purpose TEXT,
               pending_expires_at TIMESTAMPTZ, pending_delivery TEXT, pending_delivery_status TEXT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT u.id, u.password_hash IS NOT NULL, u.password_changed_at, t.purpose, t.expires_at, t.delivery, t.delivery_status
      FROM iam.user_tenant_memberships m
      JOIN iam.users u ON u.id = m.user_id
      LEFT JOIN LATERAL (
          SELECT x.purpose, x.expires_at, x.delivery, x.delivery_status FROM iam.password_tokens x
           WHERE x.user_id = u.id AND x.used_at IS NULL AND x.revoked_at IS NULL AND x.expires_at > now()
             AND x.purpose <> 'SELF_RESET'
           ORDER BY x.created_at DESC LIMIT 1) t ON true
     WHERE m.tenant_id = p_tenant_id;
$$;

REVOKE ALL ON FUNCTION
    iam.auth_password_audit(UUID, UUID, TEXT, JSONB, TEXT, UUID),
    iam.auth_issue_password_token(UUID, TEXT, TEXT, INT, UUID, UUID, TEXT, TEXT),
    iam.auth_user_for_password_reset(TEXT),
    iam.auth_password_token_owner(TEXT),
    iam.auth_consume_password_token(TEXT, TEXT),
    iam.auth_change_password(UUID, TEXT, TEXT),
    iam.auth_record_password_token_delivery(UUID, TEXT, TEXT, TEXT),
    iam.auth_password_status(UUID)
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
    iam.auth_issue_password_token(UUID, TEXT, TEXT, INT, UUID, UUID, TEXT, TEXT),
    iam.auth_user_for_password_reset(TEXT),
    iam.auth_password_token_owner(TEXT),
    iam.auth_consume_password_token(TEXT, TEXT),
    iam.auth_change_password(UUID, TEXT, TEXT),
    iam.auth_record_password_token_delivery(UUID, TEXT, TEXT, TEXT),
    iam.auth_password_status(UUID)
TO omnicontact_app;

COMMIT;
