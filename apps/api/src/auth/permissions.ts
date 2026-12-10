import { SetMetadata } from '@nestjs/common';

/**
 * Catálogo de capacidades (RBAC) usado por el backend.
 * Los códigos coinciden con iam.permissions. Un usuario obtiene una capacidad
 * si su rol la tiene asignada en la base de datos (iam.role_permissions) o si
 * la otorga la política base de su rol de sistema (DEFAULT_ROLE_PERMISSIONS).
 *
 * Blueprint §3.2: los permisos se verifican en backend; ocultar botones en
 * React no es seguridad.
 */
export const PERMISSIONS = {
  TENANT_SETTINGS_READ: 'tenant.settings.read',
  TENANT_SETTINGS_WRITE: 'tenant.settings.write',
  IAM_USERS_MANAGE: 'iam.users.manage',
  IAM_ROLES_MANAGE: 'iam.roles.manage',
  BREAK_GLASS_APPROVE: 'iam.break_glass.approve',
  /** Restablecer el segundo factor de otra persona (cierre Fase 1, 2026-12-05). */
  IAM_MFA_RESET: 'iam.mfa.reset',
  CHANNEL_ACCOUNTS_MANAGE: 'channel.accounts.manage',
  CONTACTS_READ: 'crm.contacts.read',
  CONTACTS_MERGE: 'crm.contacts.merge',
  CONTACTS_DSR: 'crm.dsr.manage',
  INBOX_HANDLE: 'conversation.inbox.handle',
  CONVERSATION_MONITOR: 'conversation.monitor',
  CASES_MANAGE: 'cases.pqrs.manage',
  WORK_ITEMS_DECIDE: 'cases.work_items.decide',
  /** Proponer y aprobar (cuatro ojos) calendarios laborales y políticas SLA versionadas (Fase 4). */
  SLA_MANAGE: 'cases.sla.manage',
  KNOWLEDGE_EDIT: 'knowledge.documents.edit',
  KNOWLEDGE_PUBLISH: 'knowledge.documents.publish',
  AI_POLICIES_MANAGE: 'ai.policies.manage',
  AI_ANSWERS_APPROVE: 'ai.answers.approve',
  ROUTING_POLICIES_MANAGE: 'routing.policies.manage',
  /** Aprobar o restituir versiones de política creadas por otra persona (F13-08). */
  ROUTING_POLICIES_APPROVE: 'routing.policies.approve',
  /** Administrar colas, miembros, capacidad y skills (F13-08). */
  ROUTING_QUEUES_MANAGE: 'routing.queues.manage',
  ROUTING_OVERRIDE: 'routing.decisions.override',
  QA_MANAGE: 'qa.evaluations.manage',
  QA_DISPUTE: 'qa.disputes.raise',
  METRICS_READ: 'analytics.metrics.read',
  METRICS_EXPORT: 'analytics.metrics.export',
  /** Proponer y aprobar (cuatro ojos) definiciones versionadas de KPI y ejecutar conciliaciones (Fase 11). */
  KPI_GOVERN: 'analytics.kpi.govern',
  WFM_MANAGE: 'wfm.forecast.manage',
  TRAINING_MANAGE: 'training.plans.manage',
  AUDIT_READ: 'audit.events.read',
  AUDIT_RETENTION: 'audit.retention.manage',
  /** Métricas de mensajería y reprocesamiento/descarte de la DLQ (Fase 2). */
  MESSAGING_MANAGE: 'integration.messaging.manage',
} as const;

export type PermissionCode = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

const P = PERMISSIONS;

/**
 * Política base por rol de sistema. Respeta la segregación de funciones:
 * - El administrador de usuarios no publica conocimiento ni calibra QA.
 * - El administrador de usuarios no gestiona la retención de la evidencia (D-5, Blueprint §3.3):
 *   eso corresponde al Oficial de Seguridad.
 * - Quien edita conocimiento no lo publica.
 * - El auditor solo lee evidencia.
 * - Quien crea una versión de política de enrutamiento no la pone en vigor (además lo impide la base).
 * - El Oficial de Seguridad puede restablecer el MFA de otra persona (incluido un administrador)
 *   sin poder administrar usuarios ni roles.
 */
export const DEFAULT_ROLE_PERMISSIONS: Record<string, PermissionCode[]> = {
  TENANT_ADMIN: [
    P.TENANT_SETTINGS_READ, P.TENANT_SETTINGS_WRITE, P.IAM_USERS_MANAGE, P.IAM_ROLES_MANAGE, P.BREAK_GLASS_APPROVE, P.IAM_MFA_RESET,
    P.CHANNEL_ACCOUNTS_MANAGE, P.CONTACTS_READ, P.CONTACTS_DSR, P.CONVERSATION_MONITOR,
    P.AI_POLICIES_MANAGE, P.ROUTING_POLICIES_MANAGE, P.ROUTING_POLICIES_APPROVE, P.ROUTING_QUEUES_MANAGE, P.METRICS_READ, P.METRICS_EXPORT,
    P.AUDIT_READ, P.MESSAGING_MANAGE, P.SLA_MANAGE,
  ],
  SUPERVISOR: [
    P.INBOX_HANDLE, P.CONVERSATION_MONITOR, P.CONTACTS_READ, P.CONTACTS_MERGE, P.CASES_MANAGE,
    P.WORK_ITEMS_DECIDE, P.KNOWLEDGE_PUBLISH, P.ROUTING_OVERRIDE, P.AI_ANSWERS_APPROVE,
    P.METRICS_READ, P.WFM_MANAGE, P.TRAINING_MANAGE, P.SLA_MANAGE, P.KPI_GOVERN,
    P.ROUTING_QUEUES_MANAGE, P.ROUTING_POLICIES_APPROVE,
  ],
  COORDINATOR: [P.CONTACTS_READ, P.CASES_MANAGE, P.WORK_ITEMS_DECIDE, P.CONVERSATION_MONITOR, P.METRICS_READ],
  AGENT: [P.INBOX_HANDLE, P.CONTACTS_READ, P.CASES_MANAGE, P.AI_ANSWERS_APPROVE, P.QA_DISPUTE],
  KB_EDITOR: [P.KNOWLEDGE_EDIT],
  KB_APPROVER: [P.KNOWLEDGE_PUBLISH],
  QA_LEAD: [P.QA_MANAGE, P.CONVERSATION_MONITOR, P.METRICS_READ, P.TRAINING_MANAGE, P.KPI_GOVERN],
  WFM_ANALYST: [P.WFM_MANAGE, P.METRICS_READ, P.KPI_GOVERN],
  TRAINER: [P.TRAINING_MANAGE],
  BI_ANALYST: [P.METRICS_READ, P.METRICS_EXPORT, P.KPI_GOVERN],
  AUDITOR: [P.AUDIT_READ],
  SECURITY_OFFICER: [P.AUDIT_READ, P.AUDIT_RETENTION, P.CONTACTS_DSR, P.BREAK_GLASS_APPROVE, P.IAM_MFA_RESET],
};

export function resolveEffectivePermissions(roles: string[], explicit: string[]): string[] {
  const set = new Set<string>(explicit.filter((p) => !p.includes('.resource_')));
  for (const role of roles) {
    for (const perm of DEFAULT_ROLE_PERMISSIONS[role] ?? []) set.add(perm);
  }
  return Array.from(set).sort();
}

export const PERMISSIONS_KEY = 'omnicontact_permissions';

/** Exige al menos una de las capacidades indicadas. */
export const RequirePermissions = (...permissions: PermissionCode[]) => SetMetadata(PERMISSIONS_KEY, permissions);

export function hasPermission(user: { permissions: string[] }, perm: PermissionCode): boolean {
  return user.permissions.includes(perm);
}
