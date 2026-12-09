import { PoolClient } from 'pg';
import { DEFAULT_ROLE_PERMISSIONS, PERMISSIONS, PermissionCode } from '../auth/permissions';
import { EventEnvelope } from './contracts';
import { enqueueDomainEvent } from './domain-events';
import { EventHandler } from './event-consumer';
import { NOTIFICATIONS_CONSUMER } from './topology';

type Priority = 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT' | 'CRITICAL';

interface Notice {
  recipients: string[];
  templateCode: string;
  priority: Priority;
  data: Record<string, unknown>;
}

/** Permisos que reciben alertas de seguridad (mismo criterio que el WebSocket). */
export const SECURITY_ALERT_PERMISSIONS: PermissionCode[] = [
  PERMISSIONS.AUDIT_READ,
  PERMISSIONS.IAM_USERS_MANAGE,
  PERMISSIONS.BREAK_GLASS_APPROVE,
];

/**
 * Personas activas de la organización que tienen alguno de los permisos: por la política
 * base de su rol de sistema o por permisos explícitos del rol (asignaciones vigentes).
 */
export async function usersWithAnyPermission(client: PoolClient, perms: PermissionCode[]): Promise<string[]> {
  const systemRoles = Object.entries(DEFAULT_ROLE_PERMISSIONS)
    .filter(([, list]) => list.some((p) => perms.includes(p)))
    .map(([role]) => role);
  const res = await client.query<{ user_id: string }>(
    `SELECT DISTINCT ura.user_id
       FROM iam.user_role_assignments ura
       JOIN iam.roles r ON r.tenant_id = ura.tenant_id AND r.id = ura.role_id
       JOIN iam.user_tenant_memberships m ON m.tenant_id = ura.tenant_id AND m.user_id = ura.user_id
      WHERE m.membership_status = 'ACTIVE'
        AND ura.valid_from <= now() AND (ura.valid_to IS NULL OR ura.valid_to > now())
        AND ((r.is_system_role AND r.code = ANY($1::text[]))
             OR EXISTS (SELECT 1 FROM iam.role_permissions rp JOIN iam.permissions p ON p.id = rp.permission_id
                         WHERE rp.tenant_id = r.tenant_id AND rp.role_id = r.id AND p.code = ANY($2::text[])))
      ORDER BY ura.user_id`,
    [systemRoles, perms],
  );
  return res.rows.map((r) => r.user_id);
}

async function isActiveMember(client: PoolClient, userId: string | null | undefined): Promise<boolean> {
  if (!userId) return false;
  const r = await client.query(`SELECT 1 FROM iam.user_tenant_memberships WHERE user_id = $1 AND membership_status = 'ACTIVE'`, [userId]);
  return Boolean(r.rows[0]);
}

const without = (ids: string[], actor: unknown) => ids.filter((id) => id !== actor);
const unique = (ids: (string | null | undefined)[]) => [...new Set(ids.filter((x): x is string => Boolean(x)))];

/**
 * M25 — Notificaciones internas (Fase 2). Convierte eventos de dominio en avisos IN_APP
 * persistidos en integration.notification_jobs (quien no estaba conectado los ve después) y
 * publica NotificationCreated para que la API los empuje por WebSocket.
 *
 * Tolerancia a desorden y reentrega: antes de avisar se verifica el ESTADO ACTUAL del
 * registro (p. ej. que la conversación siga asignada a esa persona). Un evento viejo que
 * llega tarde no genera un aviso que ya no es cierto. La Inbox y el índice único
 * (evento, destinatario, plantilla) impiden avisos duplicados.
 * No se envía correo, SMS ni push: no hay proveedor aprobado.
 */
export class NotificationDispatcher implements EventHandler {
  readonly topology = NOTIFICATIONS_CONSUMER;

  async handle(client: PoolClient, env: EventEnvelope): Promise<void> {
    const notice = await this.resolve(client, env);
    if (!notice || notice.recipients.length === 0) return;
    for (const recipientUserId of notice.recipients) {
      if (!(await isActiveMember(client, recipientUserId))) continue;
      const ins = await client.query<{ id: string }>(
        `INSERT INTO integration.notification_jobs (
           tenant_id, recipient_user_id, notification_channel, template_code, payload, priority,
           status, sent_at, source_event_id, correlation_id
         ) VALUES ($1, $2, 'IN_APP', $3, $4::jsonb, $5::cases.priority_level, 'SENT', now(), $6, $7)
         ON CONFLICT (tenant_id, source_event_id, recipient_user_id, template_code) WHERE source_event_id IS NOT NULL DO NOTHING
         RETURNING id`,
        [env.tenantId, recipientUserId, notice.templateCode, JSON.stringify(notice.data), notice.priority, env.eventId, env.correlationId ?? null],
      );
      const id = ins.rows[0]?.id;
      if (!id) continue;
      await enqueueDomainEvent(client, env.tenantId, 'NotificationCreated', id,
        { notificationId: id, recipientUserId, templateCode: notice.templateCode },
        { causationId: env.eventId, producer: 'omnicontact-worker', dedupeKey: `notification-created:${id}` },
      );
    }
  }

  private async resolve(client: PoolClient, env: EventEnvelope): Promise<Notice | null> {
    const p = env.payload as Record<string, any>;
    const base = { eventType: env.eventType, aggregateId: env.aggregateId };
    switch (env.eventType) {
      case 'ConversationAssigned':
      case 'ConversationTransferred': {
        const target = env.eventType === 'ConversationAssigned' ? p.assignedUserId : p.toUserId;
        if (!target) return null;
        const cur = await client.query<{ assigned_user_id: string | null }>(
          `SELECT assigned_user_id FROM conversation.conversations WHERE id = $1`, [p.conversationId]);
        if (cur.rows[0]?.assigned_user_id !== target) return null; // ya no es cierto (evento tardío)
        return {
          recipients: without([target], p.actorId),
          templateCode: env.eventType === 'ConversationAssigned' ? 'CONVERSATION_ASSIGNED' : 'CONVERSATION_TRANSFERRED',
          priority: 'MEDIUM',
          data: { ...base, conversationId: p.conversationId, source: p.source ?? 'TRANSFER' },
        };
      }
      case 'CaseCreated':
      case 'CaseUpdated': {
        const cur = await client.query<{ assigned_user_id: string | null; status: string; created_by_user_id: string | null; case_number: string }>(
          `SELECT assigned_user_id, status::text, created_by_user_id, case_number FROM cases.pqrs_cases WHERE id = $1`, [p.caseId]);
        const c = cur.rows[0];
        if (!c) return null;
        if (env.eventType === 'CaseUpdated' && p.change === 'RESOLVED') {
          if (!['RESOLVED', 'CLOSED'].includes(c.status)) return null;
          return { recipients: without(unique([c.created_by_user_id]), p.actorId), templateCode: 'CASE_RESOLVED', priority: 'LOW',
            data: { ...base, caseId: p.caseId, caseNumber: c.case_number } };
        }
        if (!p.assignedUserId || c.assigned_user_id !== p.assignedUserId) return null;
        return { recipients: without([p.assignedUserId], p.actorId), templateCode: 'CASE_ASSIGNED', priority: 'MEDIUM',
          data: { ...base, caseId: p.caseId, caseNumber: c.case_number } };
      }
      case 'CaseSlaWarning':
      case 'CaseSlaBreached': {
        const cur = await client.query<{ assigned_user_id: string | null; status: string; case_number: string }>(
          `SELECT assigned_user_id, status::text, case_number FROM cases.pqrs_cases WHERE id = $1`, [p.caseId]);
        const c = cur.rows[0];
        if (!c || ['RESOLVED', 'CLOSED', 'CANCELLED'].includes(c.status)) return null;
        const breached = env.eventType === 'CaseSlaBreached';
        const supervisors = breached ? await usersWithAnyPermission(client, [PERMISSIONS.WORK_ITEMS_DECIDE]) : [];
        return { recipients: unique([c.assigned_user_id, ...supervisors]), templateCode: breached ? 'CASE_SLA_BREACHED' : 'CASE_SLA_WARNING',
          priority: breached ? 'HIGH' : 'MEDIUM', data: { ...base, caseId: p.caseId, caseNumber: c.case_number, dueAt: p.dueAt } };
      }
      case 'CaseFirstResponseOverdue': {
        const cur = await client.query<{ assigned_user_id: string | null; status: string; case_number: string; first_responded_at: Date | null }>(
          `SELECT assigned_user_id, status::text, case_number, first_responded_at FROM cases.pqrs_cases WHERE id = $1`, [p.caseId]);
        const c = cur.rows[0];
        if (!c || c.first_responded_at || ['RESOLVED', 'CLOSED', 'CANCELLED'].includes(c.status)) return null;
        const supervisors = await usersWithAnyPermission(client, [PERMISSIONS.WORK_ITEMS_DECIDE]);
        return { recipients: unique([c.assigned_user_id, ...supervisors]), templateCode: 'CASE_FIRST_RESPONSE_OVERDUE', priority: 'HIGH',
          data: { ...base, caseId: p.caseId, caseNumber: c.case_number, dueAt: p.dueAt } };
      }
      case 'CaseUnassigned': {
        const cur = await client.query<{ assigned_user_id: string | null; status: string; case_number: string }>(
          `SELECT assigned_user_id, status::text, case_number FROM cases.pqrs_cases WHERE id = $1`, [p.caseId]);
        const c = cur.rows[0];
        if (!c || c.assigned_user_id || ['RESOLVED', 'CLOSED', 'CANCELLED'].includes(c.status)) return null;
        const supervisors = await usersWithAnyPermission(client, [PERMISSIONS.WORK_ITEMS_DECIDE]);
        return { recipients: supervisors, templateCode: 'CASE_UNASSIGNED', priority: 'HIGH',
          data: { ...base, caseId: p.caseId, caseNumber: c.case_number, businessMinutesUnassigned: p.businessMinutesUnassigned } };
      }
      case 'CaseSlaEscalated': {
        const cur = await client.query<{ assigned_user_id: string | null; status: string; case_number: string }>(
          `SELECT assigned_user_id, status::text, case_number FROM cases.pqrs_cases WHERE id = $1`, [p.caseId]);
        const c = cur.rows[0];
        if (!c || ['RESOLVED', 'CLOSED', 'CANCELLED'].includes(c.status)) return null;
        const supervisors = await usersWithAnyPermission(client, [PERMISSIONS.WORK_ITEMS_DECIDE]);
        return { recipients: unique([p.targetUserId, c.assigned_user_id, ...supervisors]), templateCode: 'CASE_SLA_ESCALATED',
          priority: 'URGENT',
          data: { ...base, caseId: p.caseId, caseNumber: c.case_number, escalationLevel: p.escalationLevel, consumedPct: p.consumedPct,
            targetTeamId: p.targetTeamId, dueAt: p.dueAt } };
      }
      case 'WorkItemAssigned': {
        const cur = await client.query<{ assigned_coordinator_id: string | null }>(
          `SELECT assigned_coordinator_id FROM cases.work_items WHERE id = $1`, [p.workItemId]);
        if (cur.rows[0]?.assigned_coordinator_id !== p.assignedUserId) return null;
        return { recipients: without([p.assignedUserId], p.actorId), templateCode: 'WORK_ITEM_ASSIGNED', priority: 'MEDIUM',
          data: { ...base, workItemId: p.workItemId } };
      }
      case 'WorkItemEscalated': {
        const cur = await client.query<{ status: string }>(`SELECT status::text FROM cases.work_items WHERE id = $1`, [p.workItemId]);
        if (cur.rows[0]?.status !== 'ESCALATED') return null;
        const deciders = await usersWithAnyPermission(client, [PERMISSIONS.WORK_ITEMS_DECIDE]);
        return { recipients: without(deciders, p.actorId), templateCode: 'WORK_ITEM_ESCALATED', priority: 'HIGH',
          data: { ...base, workItemId: p.workItemId, escalationLevel: p.escalationLevel } };
      }
      case 'WorkItemClosed': {
        return { recipients: without(unique([p.createdByUserId]), p.actorId), templateCode: 'WORK_ITEM_CLOSED', priority: 'LOW',
          data: { ...base, workItemId: p.workItemId, newStatus: p.newStatus } };
      }
      case 'WorkItemDueSoon':
      case 'WorkItemOverdue': {
        const cur = await client.query<{ assigned_coordinator_id: string | null; status: string }>(
          `SELECT assigned_coordinator_id, status::text FROM cases.work_items WHERE id = $1`, [p.workItemId]);
        const w = cur.rows[0];
        if (!w || ['RESOLVED', 'CLOSED', 'CANCELLED'].includes(w.status)) return null;
        const overdue = env.eventType === 'WorkItemOverdue';
        const deciders = overdue ? await usersWithAnyPermission(client, [PERMISSIONS.WORK_ITEMS_DECIDE]) : [];
        return { recipients: unique([w.assigned_coordinator_id, ...deciders]), templateCode: overdue ? 'WORK_ITEM_OVERDUE' : 'WORK_ITEM_DUE_SOON',
          priority: overdue ? 'HIGH' : 'MEDIUM', data: { ...base, workItemId: p.workItemId, dueAt: p.dueAt } };
      }
      // QA (Fase 5): avisos a QA para revisión humana y apelaciones. Nunca a terceros ni con puntuaciones:
      // una puntuación no dispara sanciones ni decisiones laborales.
      case 'QaEvaluationReviewRequired': {
        const cur = await client.query<{ evaluation_status: string }>(
          `SELECT evaluation_status FROM qa.qa_evaluations WHERE id = $1`, [p.evaluationId]);
        if (cur.rows[0]?.evaluation_status !== 'NEEDS_HUMAN_REVIEW') return null; // ya revisada
        const qa = await usersWithAnyPermission(client, [PERMISSIONS.QA_MANAGE]);
        return { recipients: qa, templateCode: 'QA_REVIEW_REQUIRED', priority: p.criticalFail ? 'HIGH' : 'MEDIUM',
          data: { ...base, evaluationId: p.evaluationId, reasons: p.reasons } };
      }
      case 'QaAppealRaised': {
        const cur = await client.query<{ status: string }>(`SELECT status FROM qa.qa_disputes WHERE id = $1`, [p.disputeId]);
        if (!['OPEN', 'UNDER_REVIEW'].includes(cur.rows[0]?.status ?? '')) return null;
        const qa = await usersWithAnyPermission(client, [PERMISSIONS.QA_MANAGE]);
        return { recipients: without(qa, p.raisedByUserId), templateCode: 'QA_APPEAL_RAISED', priority: 'MEDIUM',
          data: { ...base, disputeId: p.disputeId, evaluationId: p.evaluationId } };
      }
      case 'QaAppealResolved': {
        return { recipients: without([p.raisedByUserId], p.actorId), templateCode: 'QA_APPEAL_RESOLVED', priority: 'MEDIUM',
          data: { ...base, disputeId: p.disputeId, evaluationId: p.evaluationId, decision: p.decision } };
      }
      // Alertas operativas (Fase 10): a quienes supervisan; solo si la alerta sigue abierta
      case 'OperationalAlertRaised':
      case 'OperationalAlertEscalated': {
        const cur = await client.query<{ status: string; assigned_supervisor_id: string | null }>(
          `SELECT status, assigned_supervisor_id FROM qa.alerts WHERE id = $1`, [p.alertId]);
        const a = cur.rows[0];
        if (!a || a.status !== 'OPEN') return null;
        const supervisors = await usersWithAnyPermission(client, [PERMISSIONS.CONVERSATION_MONITOR]);
        const escalated = env.eventType === 'OperationalAlertEscalated';
        return { recipients: unique([a.assigned_supervisor_id, ...supervisors]),
          templateCode: escalated ? 'ALERT_ESCALATED' : 'ALERT_RAISED',
          priority: escalated ? 'URGENT' : p.priority <= 2 ? 'HIGH' : 'MEDIUM',
          data: { ...base, alertId: p.alertId, alertType: p.alertType, escalationLevel: p.escalationLevel ?? 0 } };
      }
      case 'SecurityAlertRaised': {
        const recipients = await usersWithAnyPermission(client, SECURITY_ALERT_PERMISSIONS);
        return {
          recipients: without(recipients, p.actorId),
          templateCode: 'SECURITY_ALERT',
          priority: 'CRITICAL',
          data: { ...base, alertType: p.alertType, requestId: p.requestId ?? null, targetUserId: p.targetUserId ?? null,
            requesterUserId: p.requesterUserId ?? null, roleCode: p.roleCode ?? null, actorId: p.actorId ?? null },
        };
      }
      default:
        return null; // evento enlazado sin aviso asociado (p. ej. RoutingDecisionMade)
    }
  }
}
