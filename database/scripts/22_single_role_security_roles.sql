-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x
-- Script 22: roles SECURITY_OFFICER y AUDITOR, un solo rol por persona y
--            retención de auditoría fuera de TENANT_ADMIN — cierre Fase 1 (2026-12-05)
--
-- Decisiones aprobadas:
--   D-3  Crear los roles de sistema SECURITY_OFFICER y AUDITOR en cada organización.
--   D-4  Una persona tiene un solo rol permanente por organización. Única excepción:
--        el acceso de emergencia (break-glass), temporal, con MFA, auditado y que vence solo.
--   D-5  audit.retention.manage deja de pertenecer a TENANT_ADMIN (Blueprint §3.3).
--
-- Principios:
--   * Idempotente. No borra datos sin respaldo: toda fila retirada se copia en
--     platform.migration_backups y el .down.sql la restaura.
--   * Se detiene (RAISE EXCEPTION) ante casos que requieren decisión humana:
--       - un rol personalizado que ya usa el código SECURITY_OFFICER o AUDITOR;
--       - personas con varios roles distintos del caso aprobado (KB_EDITOR + SUPERVISOR).
--   * Atómico (BEGIN/COMMIT): si algo falla no queda ningún cambio parcial.
--   * Reversión: 22_single_role_security_roles.down.sql
-- ============================================================================

BEGIN;

-- 0. Tabla de respaldo de migraciones (sin tenant_id: solo la usa el migrador) --
CREATE TABLE IF NOT EXISTS platform.migration_backups (
    id            BIGSERIAL PRIMARY KEY,
    migration_id  TEXT NOT NULL,
    object_name   TEXT NOT NULL,
    row_data      JSONB NOT NULL,
    backed_up_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
REVOKE ALL ON platform.migration_backups FROM PUBLIC;
DO $$
DECLARE r TEXT;
BEGIN
    FOREACH r IN ARRAY ARRAY['omnicontact_app', 'omnicontact_worker', 'omnicontact_analytics', 'omnicontact_auditor'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
            EXECUTE format('REVOKE ALL ON platform.migration_backups FROM %I', r);
            EXECUTE format('REVOKE ALL ON SEQUENCE platform.migration_backups_id_seq FROM %I', r);
        END IF;
    END LOOP;
END
$$;

-- 1. Controles previos ---------------------------------------------------------
DO $$
DECLARE
    v_conflicts INT;
BEGIN
    SELECT count(*) INTO v_conflicts
    FROM iam.roles
    WHERE code IN ('SECURITY_OFFICER', 'AUDITOR') AND is_system_role = false;
    IF v_conflicts > 0 THEN
        RAISE EXCEPTION 'Script 22: % rol(es) personalizado(s) ya usan el código SECURITY_OFFICER o AUDITOR. '
                        'Renómbrelos antes de continuar: convertirlos en rol de sistema otorgaría permisos sin aprobación.', v_conflicts;
    END IF;
END
$$;

-- 2. D-3: roles de sistema SECURITY_OFFICER y AUDITOR por organización ---------
WITH created AS (
    INSERT INTO iam.roles (tenant_id, code, name, description, is_system_role)
    SELECT t.id, v.code, v.name, v.descr, true
    FROM platform.tenants t
    CROSS JOIN (VALUES
        ('SECURITY_OFFICER', 'Oficial de Seguridad',
         'Aprueba accesos de emergencia, gestiona retención y solicitudes de datos personales; lee auditoría'),
        ('AUDITOR', 'Auditor',
         'Solo lectura de la evidencia de auditoría')
    ) AS v(code, name, descr)
    ON CONFLICT (tenant_id, code) DO NOTHING
    RETURNING tenant_id, id, code
)
INSERT INTO platform.migration_backups (migration_id, object_name, row_data)
SELECT '22', 'created_role', jsonb_build_object('tenant_id', tenant_id, 'id', id, 'code', code)
FROM created;

-- Espejo en la BD de la política base del código (DEFAULT_ROLE_PERMISSIONS)
INSERT INTO iam.role_permissions (tenant_id, role_id, permission_id)
SELECT r.tenant_id, r.id, p.id
FROM iam.roles r
JOIN (VALUES
    ('SECURITY_OFFICER', 'audit.events.read'),
    ('SECURITY_OFFICER', 'audit.retention.manage'),
    ('SECURITY_OFFICER', 'crm.dsr.manage'),
    ('SECURITY_OFFICER', 'iam.break_glass.approve'),
    ('AUDITOR',          'audit.events.read')
) AS m(role_code, perm_code) ON m.role_code = r.code
JOIN iam.permissions p ON p.code = m.perm_code
WHERE r.is_system_role = true
ON CONFLICT (tenant_id, role_id, permission_id) DO NOTHING;

-- 3. D-5: la retención de auditoría no pertenece a quien administra usuarios ----
WITH removed AS (
    DELETE FROM iam.role_permissions rp
    USING iam.roles r, iam.permissions p
    WHERE r.tenant_id = rp.tenant_id AND r.id = rp.role_id
      AND p.id = rp.permission_id
      AND r.code = 'TENANT_ADMIN' AND r.is_system_role = true
      AND p.code = 'audit.retention.manage'
    RETURNING rp.*
)
INSERT INTO platform.migration_backups (migration_id, object_name, row_data)
SELECT '22', 'iam.role_permissions', to_jsonb(removed) FROM removed;

-- 4. D-4: un solo rol permanente por persona ----------------------------------
--    Caso aprobado: personas sintéticas con KB_EDITOR + SUPERVISOR conservan SUPERVISOR.
WITH dual AS (
    SELECT a.tenant_id, a.user_id
    FROM iam.user_role_assignments a
    JOIN iam.roles r ON r.tenant_id = a.tenant_id AND r.id = a.role_id
    WHERE a.is_break_glass = false
    GROUP BY a.tenant_id, a.user_id
    HAVING count(*) = 2
       AND bool_or(r.code = 'KB_EDITOR') AND bool_or(r.code = 'SUPERVISOR')
),
removed AS (
    DELETE FROM iam.user_role_assignments a
    USING dual d, iam.roles r
    WHERE a.tenant_id = d.tenant_id AND a.user_id = d.user_id
      AND r.tenant_id = a.tenant_id AND r.id = a.role_id
      AND r.code = 'KB_EDITOR' AND a.is_break_glass = false
    RETURNING a.*
)
INSERT INTO platform.migration_backups (migration_id, object_name, row_data)
SELECT '22', 'iam.user_role_assignments', to_jsonb(removed) FROM removed;

DO $$
DECLARE
    v_multi INT;
BEGIN
    SELECT count(*) INTO v_multi FROM (
        SELECT tenant_id, user_id
        FROM iam.user_role_assignments
        WHERE is_break_glass = false
        GROUP BY tenant_id, user_id
        HAVING count(*) > 1
    ) x;
    IF v_multi > 0 THEN
        RAISE EXCEPTION 'Script 22: % persona(s) tienen más de un rol permanente fuera del caso aprobado. '
                        'Defina cuál conservan antes de aplicar la regla de rol único.', v_multi;
    END IF;
END
$$;

-- Garantía en la base: la API también lo valida (409 SINGLE_ROLE_ONLY)
CREATE UNIQUE INDEX IF NOT EXISTS ux_user_role_assignments_single_role
    ON iam.user_role_assignments (tenant_id, user_id)
    WHERE is_break_glass = false;

COMMENT ON INDEX iam.ux_user_role_assignments_single_role IS
    'D-4 (Fase 1): un solo rol permanente por persona y organización. El acceso de emergencia (is_break_glass) es la única excepción.';

COMMIT;
