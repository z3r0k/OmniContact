-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x
-- Script 23: permiso iam.mfa.reset para TENANT_ADMIN y SECURITY_OFFICER
--            — cierre Fase 1 (decisión aprobada el 2026-12-05)
--
-- El Oficial de Seguridad puede restablecer el segundo factor de otra persona
-- (incluido el único administrador) sin recibir iam.users.manage: no crea
-- usuarios ni cambia roles. Nadie restablece su propio factor (lo impide la API).
--
-- Idempotente y atómico. Reversión: 23_security_officer_mfa_reset.down.sql
-- Requiere el script 22 (roles SECURITY_OFFICER).
-- ============================================================================

BEGIN;

INSERT INTO iam.permissions (code, domain, action, description, is_sensitive)
VALUES ('iam.mfa.reset', 'iam', 'reset',
        'Restablecer el segundo factor (MFA) de otra persona de la organización', true)
ON CONFLICT (code) DO NOTHING;

-- Espejo en la BD de DEFAULT_ROLE_PERMISSIONS (apps/api/src/auth/permissions.ts)
INSERT INTO iam.role_permissions (tenant_id, role_id, permission_id)
SELECT r.tenant_id, r.id, p.id
FROM iam.roles r
CROSS JOIN iam.permissions p
WHERE r.code IN ('TENANT_ADMIN', 'SECURITY_OFFICER')
  AND r.is_system_role = true
  AND p.code = 'iam.mfa.reset'
ON CONFLICT (tenant_id, role_id, permission_id) DO NOTHING;

COMMIT;
