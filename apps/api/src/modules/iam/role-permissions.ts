import { ConflictException, NotFoundException } from '@nestjs/common';
import { PoolClient } from 'pg';
import { findPermissionConflict } from '../../auth/mfa-policy';
import { DEFAULT_ROLE_PERMISSIONS } from '../../auth/permissions';

export interface RoleSummary {
  id: string;
  code: string;
  isSystemRole: boolean;
  permissionCodes: string[];
}

/** Política base del código para un rol de sistema (los roles personalizados no la heredan). */
export function defaultPermissionsFor(code: string, isSystemRole: boolean): string[] {
  return isSystemRole ? [...(DEFAULT_ROLE_PERMISSIONS[code] ?? [])] : [];
}

/** Carga roles de la organización actual (RLS) con sus permisos efectivos: política base + filas explícitas. */
export async function loadRoles(client: PoolClient, roleIds: string[]): Promise<RoleSummary[]> {
  if (roleIds.length === 0) return [];
  const res = await client.query<{ id: string; code: string; is_system_role: boolean; perms: string[] }>(
    `SELECT r.id, r.code, r.is_system_role,
            COALESCE(array_agg(p.code) FILTER (WHERE p.code IS NOT NULL), ARRAY[]::text[]) AS perms
       FROM iam.roles r
       LEFT JOIN iam.role_permissions rp ON rp.tenant_id = r.tenant_id AND rp.role_id = r.id
       LEFT JOIN iam.permissions p ON p.id = rp.permission_id
      WHERE r.id = ANY($1::uuid[])
      GROUP BY r.id, r.code, r.is_system_role`,
    [roleIds],
  );
  return res.rows.map((r) => ({
    id: r.id,
    code: r.code,
    isSystemRole: r.is_system_role,
    permissionCodes: Array.from(new Set([...defaultPermissionsFor(r.code, r.is_system_role), ...r.perms])),
  }));
}

/** Rechaza (409 SOD_CONFLICT) un conjunto de permisos que reúne funciones incompatibles. */
export function assertNoPermissionConflict(permissionCodes: string[], context: string): void {
  const conflict = findPermissionConflict(permissionCodes);
  if (conflict) {
    throw new ConflictException({
      message: `${context}: combinación de permisos no permitida por segregación de funciones — ${conflict}`,
      code: 'SOD_CONFLICT',
    });
  }
}

/** Valida que los permisos existan en el catálogo y devuelve sus códigos. */
export async function permissionCodesFor(client: PoolClient, permissionIds: string[]): Promise<string[]> {
  const unique = Array.from(new Set(permissionIds));
  if (unique.length === 0) return [];
  const res = await client.query<{ code: string }>(`SELECT code FROM iam.permissions WHERE id = ANY($1::uuid[])`, [unique]);
  if (res.rows.length !== unique.length) throw new NotFoundException('Alguno de los permisos no existe en el catálogo');
  return res.rows.map((r) => r.code);
}
