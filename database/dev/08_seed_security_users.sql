-- ============================================================================
-- OMNICONTACT — Cuentas demo de Seguridad y Auditoría (SOLO DESARROLLO)
-- Requiere el script 22 (roles de sistema SECURITY_OFFICER y AUDITOR).
-- Da a cada organización demo un segundo aprobador real de break-glass
-- (distinto del administrador) y un auditor de solo lectura.
-- Contraseña demo: la misma de las demás cuentas de desarrollo. Ambos roles
-- exigen MFA: el primer ingreso pide enrolar TOTP (o usar `npm run dev:seed-mfa`).
-- Idempotente. Nombres ficticios.
-- ============================================================================
DO $$
DECLARE
    r RECORD;
    v_user UUID;
    v_role UUID;
BEGIN
    FOR r IN
        SELECT * FROM (VALUES
            ('11111111-1111-1111-1111-111111111111'::uuid, 'seguridad@acmefin.co',    'Ricardo Salcedo',  'SECURITY_OFFICER', 'Oficial de Seguridad de la Información', 'ACME-006', 'es-CO', 'America/Bogota'),
            ('11111111-1111-1111-1111-111111111111'::uuid, 'auditor@acmefin.co',      'Marcela Quiroga',  'AUDITOR',          'Auditora Interna',                       'ACME-007', 'es-CO', 'America/Bogota'),
            ('22222222-2222-2222-2222-222222222222'::uuid, 'seguridad@novahealth.mx', 'Arturo Villaseñor', 'SECURITY_OFFICER', 'Oficial de Seguridad de la Información', 'NOVA-003', 'es-MX', 'America/Mexico_City'),
            ('22222222-2222-2222-2222-222222222222'::uuid, 'auditor@novahealth.mx',   'Lorena Treviño',   'AUDITOR',          'Auditora Interna',                       'NOVA-004', 'es-MX', 'America/Mexico_City'),
            -- Organizaciones por vertical (database/dev/11_seed_vertical_tenants.sql)
            ('33333333-1111-1111-1111-111111111111'::uuid, 'seguridad@bancoandino.test',      'Gustavo Lozano',   'SECURITY_OFFICER', 'Oficial de Seguridad de la Información', 'BAND-006', 'es-CO', 'America/Bogota'),
            ('33333333-1111-1111-1111-111111111111'::uuid, 'auditor@bancoandino.test',        'Viviana Ríos',     'AUDITOR',          'Auditora Interna',                       'BAND-007', 'es-CO', 'America/Bogota'),
            ('44444444-1111-1111-1111-111111111111'::uuid, 'seguridad@bancosabana.test',      'Rodrigo Peña',     'SECURITY_OFFICER', 'Oficial de Seguridad de la Información', 'BSAB-006', 'es-CO', 'America/Bogota'),
            ('44444444-1111-1111-1111-111111111111'::uuid, 'auditor@bancosabana.test',        'Sandra Uribe',     'AUDITOR',          'Auditora Interna',                       'BSAB-007', 'es-CO', 'America/Bogota'),
            ('55555555-1111-1111-1111-111111111111'::uuid, 'seguridad@recaudospacifico.test', 'Álvaro Caicedo',   'SECURITY_OFFICER', 'Oficial de Seguridad de la Información', 'RPAC-006', 'es-CO', 'America/Bogota'),
            ('55555555-1111-1111-1111-111111111111'::uuid, 'auditor@recaudospacifico.test',   'Yolanda Mosquera', 'AUDITOR',          'Auditora Interna',                       'RPAC-007', 'es-CO', 'America/Bogota')
        ) AS v(tenant_id, email, full_name, role_code, job_title, employee_code, locale, tz)
    LOOP
        IF NOT EXISTS (SELECT 1 FROM platform.tenants WHERE id = r.tenant_id) THEN
            CONTINUE;
        END IF;
        PERFORM platform.set_tenant_context(r.tenant_id, NULL, 'seed-08-security-users');

        SELECT id INTO v_role FROM iam.roles WHERE tenant_id = r.tenant_id AND code = r.role_code AND is_system_role = true;
        IF v_role IS NULL THEN
            RAISE NOTICE 'Rol % no existe en %: aplique antes el script 22', r.role_code, r.tenant_id;
            CONTINUE;
        END IF;

        INSERT INTO iam.users (email, full_name, password_hash, locale, timezone, mfa_enabled, is_active)
        VALUES (r.email, r.full_name, crypt('OmniContact2026!', gen_salt('bf', 8)), r.locale, r.tz, false, true)
        ON CONFLICT (email) DO NOTHING;
        SELECT id INTO v_user FROM iam.users WHERE email = r.email;

        INSERT INTO iam.user_tenant_memberships (tenant_id, user_id, membership_status, employee_code, job_title)
        VALUES (r.tenant_id, v_user, 'ACTIVE', r.employee_code, r.job_title)
        ON CONFLICT (tenant_id, user_id) DO NOTHING;

        -- Un solo rol por persona (D-4): solo se asigna si la persona aún no tiene rol permanente
        INSERT INTO iam.user_role_assignments (tenant_id, user_id, role_id)
        SELECT r.tenant_id, v_user, v_role
        WHERE NOT EXISTS (
            SELECT 1 FROM iam.user_role_assignments a
            WHERE a.tenant_id = r.tenant_id AND a.user_id = v_user AND a.is_break_glass = false
        );
    END LOOP;
    PERFORM platform.clear_tenant_context();
END
$$;
