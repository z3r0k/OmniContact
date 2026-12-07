/**
 * Política de MFA para cuentas privilegiadas (Fase 1, decisión del 2026-12-02).
 *
 * Una sesión exige segundo factor si el usuario:
 *  1. tiene un rol de sistema privilegiado (TENANT_ADMIN, SECURITY_OFFICER, AUDITOR);
 *  2. tiene, por un rol personalizado, algún permiso sensible asignado en la BD; o
 *  3. tiene una asignación de emergencia (break-glass) vigente.
 * Además, cualquier usuario que haya enrolado un factor activo debe usarlo.
 *
 * No existe bypass permanente: la recuperación se hace con códigos de un solo uso
 * o con el restablecimiento auditado por otro administrador (ver runbook).
 */
import { PERMISSIONS } from './permissions';

export const MFA_PRIVILEGED_ROLES = ['TENANT_ADMIN', 'SECURITY_OFFICER', 'AUDITOR'] as const;

export const MFA_SENSITIVE_PERMISSIONS = [
  'iam.users.manage',
  'iam.roles.manage',
  'iam.break_glass.approve',
  'iam.mfa.reset',
  'tenant.settings.write',
  'audit.events.read',
  'audit.retention.manage',
  'channel.accounts.manage',
  'ai.policies.manage',
  'analytics.metrics.export',
  'crm.dsr.manage',
  'integration.messaging.manage',
] as const;

export interface PrivilegeInput {
  roles: string[];
  /** Permisos asignados explícitamente en la BD (iam.role_permissions), no los de la política base. */
  explicitPermissions: string[];
  hasBreakGlass: boolean;
}

export function requiresMfa(input: PrivilegeInput): boolean {
  if (input.hasBreakGlass) return true;
  if (input.roles.some((r) => (MFA_PRIVILEGED_ROLES as readonly string[]).includes(r))) return true;
  return input.explicitPermissions.some((p) => (MFA_SENSITIVE_PERMISSIONS as readonly string[]).includes(p));
}

/**
 * Pares de roles incompatibles en una misma persona (Blueprint §3.3).
 * La segregación por documento (autor ≠ aprobador) sigue aplicándose en la BD;
 * aquí se impide además acumular los roles que la vuelven trivial.
 */
export const SOD_CONFLICTING_ROLES: Array<[string, string, string]> = [
  ['KB_EDITOR', 'KB_APPROVER', 'Quien redacta conocimiento no puede ser también su aprobador/publicador'],
  ['TENANT_ADMIN', 'AUDITOR', 'Quien administra usuarios no puede auditar su propia gestión'],
  ['TENANT_ADMIN', 'SECURITY_OFFICER', 'Administración y oficial de seguridad deben ser personas distintas'],
];

export function findSodConflict(roleCodes: string[]): string | null {
  const set = new Set(roleCodes);
  for (const [a, b, why] of SOD_CONFLICTING_ROLES) {
    if (set.has(a) && set.has(b)) return `${a} + ${b}: ${why}`;
  }
  return null;
}

/**
 * D-4: con un solo rol por persona, la segregación depende del CONTENIDO del rol.
 * Estos pares de permisos no pueden convivir en un mismo rol (ni en el rol base
 * más el rol temporal de un acceso de emergencia).
 */
export const SOD_CONFLICTING_PERMISSIONS: Array<[string, string, string]> = [
  [PERMISSIONS.KNOWLEDGE_EDIT, PERMISSIONS.KNOWLEDGE_PUBLISH, 'Quien redacta conocimiento no puede también aprobarlo y publicarlo'],
  [PERMISSIONS.IAM_USERS_MANAGE, PERMISSIONS.AUDIT_RETENTION, 'Quien administra usuarios no puede gestionar la retención de la evidencia'],
  [PERMISSIONS.IAM_ROLES_MANAGE, PERMISSIONS.AUDIT_RETENTION, 'Quien administra roles no puede gestionar la retención de la evidencia'],
];

export function findPermissionConflict(permissionCodes: string[]): string | null {
  const set = new Set(permissionCodes);
  for (const [a, b, why] of SOD_CONFLICTING_PERMISSIONS) {
    if (set.has(a) && set.has(b)) return `${a} + ${b}: ${why}`;
  }
  return null;
}
