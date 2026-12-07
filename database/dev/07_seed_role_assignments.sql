-- ============================================================================
-- OMNICONTACT — Semilla reproducible de roles de demostración (solo desarrollo)
-- Antes, el rol TENANT_ADMIN de NovaHealth no existía en los scripts y se
-- creaba a mano; en una instalación limpia nadie de Nova tenía rol.
-- Idempotente.
-- ============================================================================
DO $$
DECLARE
    v_tenant UUID := '22222222-2222-2222-2222-222222222222';
    v_role_admin UUID;
    v_role_agent UUID;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM platform.tenants WHERE id = v_tenant) THEN
        RAISE NOTICE 'Tenant NovaHealth no existe; se omite la semilla de roles';
        RETURN;
    END IF;

    PERFORM platform.set_tenant_context(v_tenant, NULL, 'seed-07-roles');

    INSERT INTO iam.roles (tenant_id, code, name, description, is_system_role)
    VALUES (v_tenant, 'TENANT_ADMIN', 'Administrador', 'Administra usuarios, canales y políticas de la organización', true),
           (v_tenant, 'AGENT', 'Asesor', 'Atiende conversaciones asignadas', true)
    ON CONFLICT (tenant_id, code) DO NOTHING;

    SELECT id INTO v_role_admin FROM iam.roles WHERE tenant_id = v_tenant AND code = 'TENANT_ADMIN';
    SELECT id INTO v_role_agent FROM iam.roles WHERE tenant_id = v_tenant AND code = 'AGENT';

    INSERT INTO iam.user_role_assignments (tenant_id, user_id, role_id)
    SELECT v_tenant, u.id, v_role_admin
    FROM iam.users u
    JOIN iam.user_tenant_memberships m ON m.user_id = u.id AND m.tenant_id = v_tenant
    WHERE u.email = 'admin@novahealth.mx'
      AND NOT EXISTS (SELECT 1 FROM iam.user_role_assignments a WHERE a.tenant_id = v_tenant AND a.user_id = u.id AND a.role_id = v_role_admin);

    INSERT INTO iam.user_role_assignments (tenant_id, user_id, role_id)
    SELECT v_tenant, u.id, v_role_agent
    FROM iam.users u
    JOIN iam.user_tenant_memberships m ON m.user_id = u.id AND m.tenant_id = v_tenant
    WHERE u.email <> 'admin@novahealth.mx'
      AND NOT EXISTS (SELECT 1 FROM iam.user_role_assignments a WHERE a.tenant_id = v_tenant AND a.user_id = u.id);

    PERFORM platform.clear_tenant_context();
END
$$;
