-- =====================================================================================================
-- 38 · Corrección de iam.auth_authenticate (defecto del script 20).
--
-- Problema: con el plan genérico de PL/pgSQL, PostgreSQL evaluaba `password_hash = crypt($2, password_hash)`
-- ANTES que `lower(email) = lower($1)`, calculando un bcrypt por cada membresía recorrida. El coste del
-- ingreso crecía con el número de usuarios (medido: media 1,98 s y máximo 14,9 s con 442 usuarios) y un
-- correo inexistente obligaba a calcular bcrypt para todas las cuentas (riesgo de denegación de servicio).
--
-- Corrección:
--  1. Se localiza la cuenta por correo + organización SIN calcular hashes.
--  2. Se verifica la contraseña UNA sola vez contra ese hash.
--  3. Si no hay cuenta, se calcula un hash de relleno de coste equivalente (bf 10, el de las altas) para que
--     el tiempo de respuesta no revele si el correo existe. Respuesta idéntica: cero filas.
-- Mismo contrato (firma, columnas, SECURITY DEFINER, search_path y permisos). Reversible con el .down.sql.
-- =====================================================================================================
BEGIN;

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
    v_hash TEXT;
BEGIN
    -- 1. Candidato por correo y organización (sin hashes)
    SELECT u.id, t.id, u.password_hash
      INTO v_user_id, v_tenant_id, v_hash
    FROM iam.users u
    JOIN iam.user_tenant_memberships m ON m.user_id = u.id AND m.membership_status = 'ACTIVE'
    JOIN platform.tenants t ON t.id = m.tenant_id AND t.status IN ('ACTIVE', 'TRIAL')
    WHERE lower(u.email::text) = lower(p_email)
      AND lower(t.slug::text) = lower(p_tenant_slug)
      AND u.is_active = true
      AND u.password_hash IS NOT NULL
    LIMIT 1;

    IF v_user_id IS NULL THEN
        -- Hash de relleno de coste equivalente: no revelar por tiempo si la cuenta existe
        PERFORM crypt(p_password, gen_salt('bf', 10));
        RETURN;  -- credenciales inválidas: cero filas, sin distinguir causa
    END IF;

    -- 2. Una sola verificación
    IF v_hash IS DISTINCT FROM crypt(p_password, v_hash) THEN
        RETURN;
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

REVOKE ALL ON FUNCTION iam.auth_authenticate(TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam.auth_authenticate(TEXT, TEXT, TEXT) TO omnicontact_app;

COMMIT;
