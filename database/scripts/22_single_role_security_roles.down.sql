-- ============================================================================
-- Reversión del script 22 (roles de seguridad, rol único y retención).
-- Restaura las filas respaldadas en platform.migration_backups y retira los
-- roles creados por el script 22. Si alguno de esos roles ya tiene personas
-- asignadas, se detiene: quitar ese acceso es una decisión humana.
-- ============================================================================

BEGIN;

DROP INDEX IF EXISTS iam.ux_user_role_assignments_single_role;

-- Asignaciones retiradas (caso KB_EDITOR + SUPERVISOR)
INSERT INTO iam.user_role_assignments
SELECT (jsonb_populate_record(NULL::iam.user_role_assignments, b.row_data)).*
FROM platform.migration_backups b
WHERE b.migration_id = '22' AND b.object_name = 'iam.user_role_assignments'
ON CONFLICT DO NOTHING;

-- Permiso de retención retirado de TENANT_ADMIN (si existía como fila explícita)
INSERT INTO iam.role_permissions
SELECT (jsonb_populate_record(NULL::iam.role_permissions, b.row_data)).*
FROM platform.migration_backups b
WHERE b.migration_id = '22' AND b.object_name = 'iam.role_permissions'
ON CONFLICT DO NOTHING;

-- Roles creados por el script 22
DO $$
DECLARE
    v_assigned INT;
BEGIN
    SELECT count(*) INTO v_assigned
    FROM iam.user_role_assignments a
    JOIN platform.migration_backups b
      ON b.migration_id = '22' AND b.object_name = 'created_role'
     AND (b.row_data->>'tenant_id')::uuid = a.tenant_id AND (b.row_data->>'id')::uuid = a.role_id;
    IF v_assigned > 0 THEN
        RAISE EXCEPTION 'Reversión 22: % asignación(es) usan SECURITY_OFFICER/AUDITOR. Retírelas antes de revertir.', v_assigned;
    END IF;
END
$$;

DELETE FROM iam.role_permissions rp
USING platform.migration_backups b
WHERE b.migration_id = '22' AND b.object_name = 'created_role'
  AND rp.tenant_id = (b.row_data->>'tenant_id')::uuid AND rp.role_id = (b.row_data->>'id')::uuid;

DELETE FROM iam.roles r
USING platform.migration_backups b
WHERE b.migration_id = '22' AND b.object_name = 'created_role'
  AND r.tenant_id = (b.row_data->>'tenant_id')::uuid AND r.id = (b.row_data->>'id')::uuid;

DELETE FROM platform.migration_backups WHERE migration_id = '22';
-- La tabla platform.migration_backups se conserva (puede contener respaldos de otras migraciones).

COMMIT;
