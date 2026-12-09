-- =====================================================================================================
-- Reversión del script 38: restaura iam.auth_authenticate tal como la dejó el script 20.
-- No hay datos que perder: solo cambia la función.
-- =====================================================================================================
BEGIN;
CREATE OR REPLACE FUNCTION iam.auth_authenticate(p_email text, p_password text, p_tenant_slug text)
 RETURNS TABLE(user_id uuid, email text, full_name text, timezone text, mfa_enabled boolean, tenant_id uuid, tenant_slug text, tenant_name text, roles text[], permissions text[])
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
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
$function$

;
REVOKE ALL ON FUNCTION iam.auth_authenticate(TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam.auth_authenticate(TEXT, TEXT, TEXT) TO omnicontact_app;
COMMIT;
