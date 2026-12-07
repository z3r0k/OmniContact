-- ============================================================================
-- Reversión del script 23: retira el permiso iam.mfa.reset.
-- Si algún rol personalizado lo tiene asignado, se detiene: quitarlo es una
-- decisión humana. Tras revertir, el endpoint vuelve a exigir iam.users.manage
-- solo si también se revierte el código de la API.
-- ============================================================================

BEGIN;

DO $$
DECLARE v_custom INT;
BEGIN
    SELECT count(*) INTO v_custom
    FROM iam.role_permissions rp
    JOIN iam.permissions p ON p.id = rp.permission_id
    JOIN iam.roles r ON r.tenant_id = rp.tenant_id AND r.id = rp.role_id
    WHERE p.code = 'iam.mfa.reset' AND r.is_system_role = false;
    IF v_custom > 0 THEN
        RAISE EXCEPTION 'Reversión 23: % rol(es) personalizado(s) usan iam.mfa.reset. Retírelo antes de revertir.', v_custom;
    END IF;
END
$$;

DELETE FROM iam.role_permissions rp
USING iam.permissions p
WHERE rp.permission_id = p.id AND p.code = 'iam.mfa.reset';

DELETE FROM iam.permissions WHERE code = 'iam.mfa.reset';

COMMIT;
