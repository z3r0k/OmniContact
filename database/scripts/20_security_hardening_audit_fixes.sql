-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x
-- Script 20: Endurecimiento de seguridad derivado de la auditoría 2026-11-28
--
-- Corrige:
--   GAP-M02-001  Toma de cuenta entre tenants: el rol de aplicación podía
--                actualizar iam.users (tabla global sin RLS).
--   GAP-M02-002  El login usaba el superusuario "postgres" desde la API.
--                Se reemplaza por funciones SECURITY DEFINER acotadas.
--   GAP-M02-003  Cierre de sesión sin revocación real del token.
--   GAP-M04-001  Los webhooks públicos necesitan resolver tenant/canal sin
--                contexto de tenant previo (función acotada).
--
-- Idempotente: puede ejecutarse varias veces.
-- ============================================================================

-- 0. Columna de contraseña local (antes solo existía en dev/06)
ALTER TABLE iam.users ADD COLUMN IF NOT EXISTS password_hash TEXT;

-- 1. La aplicación no puede modificar identidades globales -------------------
--    (las altas siguen permitidas; los cambios de contraseña/nombre de una
--    identidad compartida entre tenants se hacen solo por funciones acotadas)
REVOKE UPDATE, DELETE, TRUNCATE ON iam.users FROM omnicontact_app, omnicontact_worker;

-- 2. Funciones de autenticación (SECURITY DEFINER, search_path fijo) ---------
CREATE OR REPLACE FUNCTION iam.auth_list_login_tenants(p_email TEXT)
RETURNS TABLE (id UUID, slug TEXT, display_name TEXT, legal_name TEXT, country_code TEXT, industry TEXT)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
    RETURN QUERY
    SELECT t.id, t.slug::text, t.display_name, t.legal_name, t.country_code::text, t.industry::text
    FROM platform.tenants t
    WHERE t.status IN ('ACTIVE', 'TRIAL')
      AND (
          p_email IS NULL
          OR EXISTS (
              SELECT 1
              FROM iam.user_tenant_memberships m
              JOIN iam.users u ON u.id = m.user_id
              WHERE m.tenant_id = t.id
                AND m.membership_status = 'ACTIVE'
                AND lower(u.email::text) = lower(p_email)
          )
      )
    ORDER BY CASE WHEN t.slug = 'acme-fin-co' THEN 0 WHEN t.slug = 'nova-health-mx' THEN 1 ELSE 2 END,
             t.display_name
    LIMIT 100;
END;
$$;

CREATE OR REPLACE FUNCTION iam.auth_authenticate(p_email TEXT, p_password TEXT, p_tenant_slug TEXT)
RETURNS TABLE (
    user_id UUID, email TEXT, full_name TEXT, timezone TEXT, mfa_enabled BOOLEAN,
    tenant_id UUID, tenant_slug TEXT, tenant_name TEXT, roles TEXT[], permissions TEXT[]
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_user_id UUID;
    v_tenant_id UUID;
BEGIN
    SELECT u.id, t.id
      INTO v_user_id, v_tenant_id
    FROM iam.users u
    JOIN iam.user_tenant_memberships m ON m.user_id = u.id AND m.membership_status = 'ACTIVE'
    JOIN platform.tenants t ON t.id = m.tenant_id AND t.status IN ('ACTIVE', 'TRIAL')
    WHERE lower(u.email::text) = lower(p_email)
      AND lower(t.slug::text) = lower(p_tenant_slug)
      AND u.is_active = true
      AND u.password_hash IS NOT NULL
      AND u.password_hash = crypt(p_password, u.password_hash)
    LIMIT 1;

    IF v_user_id IS NULL THEN
        RETURN;  -- credenciales inválidas: cero filas, sin distinguir causa
    END IF;

    UPDATE iam.users SET last_login_at = now() WHERE id = v_user_id;

    RETURN QUERY
    SELECT u.id, u.email::text, u.full_name, COALESCE(u.timezone, t.default_timezone, 'UTC')::text, u.mfa_enabled,
           t.id, t.slug::text, t.display_name,
           -- Sin rol asignado no hay privilegios implícitos (mínimo privilegio, Blueprint §3.2)
           COALESCE(array_agg(DISTINCT r.code) FILTER (WHERE r.code IS NOT NULL), ARRAY[]::text[]),
           COALESCE(array_agg(DISTINCT p.code) FILTER (WHERE p.code IS NOT NULL), ARRAY[]::text[])
    FROM iam.users u
    JOIN platform.tenants t ON t.id = v_tenant_id
    LEFT JOIN iam.user_role_assignments ura
           ON ura.tenant_id = t.id AND ura.user_id = u.id
          AND ura.valid_from <= now() AND (ura.valid_to IS NULL OR ura.valid_to > now())  -- solo asignaciones vigentes
    LEFT JOIN iam.roles r ON r.tenant_id = ura.tenant_id AND r.id = ura.role_id
    LEFT JOIN iam.role_permissions rp ON rp.tenant_id = r.tenant_id AND rp.role_id = r.id
    LEFT JOIN iam.permissions p ON p.id = rp.permission_id
    WHERE u.id = v_user_id
    GROUP BY u.id, u.email, u.full_name, u.timezone, u.mfa_enabled, t.id, t.slug, t.display_name, t.default_timezone;
END;
$$;

CREATE OR REPLACE FUNCTION iam.auth_demo_accounts()
RETURNS TABLE (email TEXT, full_name TEXT, tenant_id UUID, tenant_slug TEXT, tenant_name TEXT, job_title TEXT, roles TEXT[])
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
    RETURN QUERY
    SELECT u.email::text, u.full_name, t.id, t.slug::text, t.display_name, COALESCE(m.job_title, 'Operador'),
           COALESCE(array_agg(DISTINCT r.code) FILTER (WHERE r.code IS NOT NULL), ARRAY[]::text[])
    FROM iam.users u
    JOIN iam.user_tenant_memberships m ON m.user_id = u.id AND m.membership_status = 'ACTIVE'
    JOIN platform.tenants t ON t.id = m.tenant_id AND t.status = 'ACTIVE'
    LEFT JOIN iam.user_role_assignments ura ON ura.tenant_id = m.tenant_id AND ura.user_id = m.user_id
    LEFT JOIN iam.roles r ON r.tenant_id = ura.tenant_id AND r.id = ura.role_id
    WHERE u.email IN (
        'admin@acmefin.co', 'supervisor@acmefin.co', 'agente1@acmefin.co',
        'kb.editor@acmefin.co', 'qa.lead@acmefin.co',
        'admin@novahealth.mx', 'agente@novahealth.mx'
    )
    GROUP BY u.email, u.full_name, t.id, t.slug, t.display_name, m.job_title
    ORDER BY t.slug, u.email;
END;
$$;

-- 3. Sesiones revocables (el id de sesión viaja como "sid" dentro del JWT) ---
CREATE OR REPLACE FUNCTION iam.auth_open_session(
    p_tenant_id UUID, p_user_id UUID, p_session_id UUID, p_expires_at TIMESTAMPTZ,
    p_ip TEXT DEFAULT NULL, p_user_agent TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
    INSERT INTO iam.sessions (tenant_id, id, user_id, refresh_token_hash, ip_address, user_agent, expires_at)
    VALUES (
        p_tenant_id, p_session_id, p_user_id,
        encode(digest(p_session_id::text, 'sha256'), 'hex'),
        NULLIF(p_ip, '')::inet, left(p_user_agent, 300), p_expires_at
    );
EXCEPTION WHEN invalid_text_representation THEN
    INSERT INTO iam.sessions (tenant_id, id, user_id, refresh_token_hash, user_agent, expires_at)
    VALUES (p_tenant_id, p_session_id, p_user_id, encode(digest(p_session_id::text, 'sha256'), 'hex'),
            left(p_user_agent, 300), p_expires_at);
END;
$$;

CREATE OR REPLACE FUNCTION iam.auth_session_is_active(p_session_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM iam.sessions s
        JOIN iam.user_tenant_memberships m
          ON m.tenant_id = s.tenant_id AND m.user_id = s.user_id AND m.membership_status = 'ACTIVE'
        JOIN iam.users u ON u.id = s.user_id AND u.is_active = true
        WHERE s.id = p_session_id
          AND s.revoked_at IS NULL
          AND s.expires_at > now()
    );
$$;

CREATE OR REPLACE FUNCTION iam.auth_revoke_session(p_session_id UUID, p_reason TEXT DEFAULT 'LOGOUT')
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    UPDATE iam.sessions
       SET revoked_at = COALESCE(revoked_at, now()), revoke_reason = COALESCE(revoke_reason, p_reason)
     WHERE id = p_session_id;
$$;

-- Al suspender/revocar una membresía, se revocan sus sesiones abiertas
CREATE OR REPLACE FUNCTION iam.revoke_sessions_on_membership_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
    IF NEW.membership_status IN ('SUSPENDED', 'REVOKED') AND OLD.membership_status IS DISTINCT FROM NEW.membership_status THEN
        UPDATE iam.sessions
           SET revoked_at = now(), revoke_reason = 'MEMBERSHIP_' || NEW.membership_status
         WHERE tenant_id = NEW.tenant_id AND user_id = NEW.user_id AND revoked_at IS NULL;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_revoke_sessions_on_membership_change ON iam.user_tenant_memberships;
CREATE TRIGGER trg_revoke_sessions_on_membership_change
    AFTER UPDATE OF membership_status ON iam.user_tenant_memberships
    FOR EACH ROW EXECUTE FUNCTION iam.revoke_sessions_on_membership_change();

-- 4. Resolución de cuenta de canal para webhooks públicos (sin contexto previo)
CREATE OR REPLACE FUNCTION channel.resolve_webhook_account(p_channel_account_id UUID)
RETURNS TABLE (tenant_id UUID, channel_type TEXT, provider TEXT, webhook_secret_ref TEXT, status TEXT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT ca.tenant_id, ca.channel_type::text, ca.provider, ca.webhook_secret_ref, ca.status
    FROM channel.channel_accounts ca
    WHERE ca.id = p_channel_account_id;
$$;

-- 5. Privilegios: solo el rol de aplicación ejecuta estas funciones ----------
REVOKE ALL ON FUNCTION
    iam.auth_list_login_tenants(TEXT),
    iam.auth_authenticate(TEXT, TEXT, TEXT),
    iam.auth_demo_accounts(),
    iam.auth_open_session(UUID, UUID, UUID, TIMESTAMPTZ, TEXT, TEXT),
    iam.auth_session_is_active(UUID),
    iam.auth_revoke_session(UUID, TEXT),
    iam.revoke_sessions_on_membership_change(),
    channel.resolve_webhook_account(UUID)
FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
    iam.auth_list_login_tenants(TEXT),
    iam.auth_authenticate(TEXT, TEXT, TEXT),
    iam.auth_demo_accounts(),
    iam.auth_open_session(UUID, UUID, UUID, TIMESTAMPTZ, TEXT, TEXT),
    iam.auth_session_is_active(UUID),
    iam.auth_revoke_session(UUID, TEXT),
    channel.resolve_webhook_account(UUID)
TO omnicontact_app;
