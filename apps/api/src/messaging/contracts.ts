import { z } from 'zod';

/**
 * Contratos de eventos de dominio (Blueprint §16.1–16.3) — Fase 2.
 *
 * Versionado (semver en schemaVersion):
 *  - MINOR/PATCH: solo cambios compatibles (campos nuevos opcionales). Los consumidores
 *    ignoran campos desconocidos.
 *  - MAJOR: cambio incompatible. Se publica con otro schemaVersion y el consumidor debe
 *    declarar explícitamente que lo soporta; si no, el mensaje se trata como "poison" y va a DLQ.
 * Los payloads llevan identificadores y códigos, NUNCA datos personales (nombres, textos de
 * clientes, correos, teléfonos): el detalle se consulta en la base con RLS.
 */

export const EXCHANGES = {
  OMNICHANNEL: 'omnichannel.events',
  CONVERSATION: 'conversation.events',
  AI: 'ai.events',
  ROUTING: 'routing.events',
  KNOWLEDGE: 'knowledge.events',
  QA: 'qa.events',
  WFM: 'wfm.events',
  AUDIT: 'audit.events',
  /** M25 (no figura en §16.3): avisos ya persistidos que la API reenvía por WebSocket. */
  NOTIFICATION: 'notification.events',
} as const;

/** Exchange alterno: lo que ningún consumidor tiene enlazado no se pierde en silencio. */
export const UNROUTED_EXCHANGE = 'omnicontact.unrouted';
export const UNROUTED_QUEUE = 'unrouted.events';

const uuid = z.string().uuid();

export const envelopeSchema = z.object({
  eventId: uuid,
  eventType: z.string().min(1),
  schemaVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  tenantId: uuid,
  aggregateType: z.string().min(1),
  aggregateId: uuid,
  aggregateVersion: z.number().int().min(1),
  occurredAt: z.string(),
  publishedAt: z.string().nullable().optional(),
  correlationId: z.string().nullable().optional(),
  causationId: z.string().nullable().optional(),
  traceparent: z.string().nullable().optional(),
  producer: z.string(),
  dataClassification: z.string(),
  payload: z.record(z.unknown()),
});
export type EventEnvelope = z.infer<typeof envelopeSchema>;

interface EventContract {
  exchange: string;
  routingKey: string;
  schemaVersion: string;
  aggregateType: string;
  classification: 'PUBLIC' | 'INTERNAL' | 'CONFIDENTIAL' | 'RESTRICTED';
  payload: z.ZodTypeAny;
}

const actor = { actorId: uuid.nullable() };

export const EVENT_CONTRACTS = {
  // Existentes antes de la Fase 2 (los escribe la base o el webhook)
  ChannelMessageReceived: {
    exchange: EXCHANGES.OMNICHANNEL, routingKey: 'channel.inbound.normalize', schemaVersion: '1.0.0', aggregateType: 'Conversation',
    classification: 'INTERNAL',
    payload: z.object({ webhookEventId: uuid, messageId: uuid, correlationId: z.string().nullable().optional() }),
  },
  ContactIdentityResolved: {
    exchange: EXCHANGES.OMNICHANNEL, routingKey: 'contact.merged', schemaVersion: '1.0.0', aggregateType: 'Contact',
    classification: 'INTERNAL',
    payload: z.object({ sourceContactId: uuid, targetContactId: uuid, actorId: uuid.nullable().optional() }),
  },
  // Conversación y enrutamiento
  ConversationAssigned: {
    exchange: EXCHANGES.CONVERSATION, routingKey: 'conversation.assigned', schemaVersion: '1.0.0', aggregateType: 'Conversation',
    classification: 'INTERNAL',
    payload: z.object({ conversationId: uuid, assignedUserId: uuid, queueId: uuid.nullable(), source: z.enum(['MANUAL', 'ROUTING', 'OVERRIDE', 'TRANSFER']), ...actor }),
  },
  ConversationTransferred: {
    exchange: EXCHANGES.CONVERSATION, routingKey: 'conversation.transferred', schemaVersion: '1.0.0', aggregateType: 'Conversation',
    classification: 'INTERNAL',
    payload: z.object({ conversationId: uuid, toUserId: uuid.nullable(), toQueueId: uuid.nullable(), reasonCode: z.string(), ...actor }),
  },
  RoutingDecisionMade: {
    exchange: EXCHANGES.ROUTING, routingKey: 'routing.decision.made', schemaVersion: '1.0.0', aggregateType: 'Conversation',
    classification: 'INTERNAL',
    payload: z.object({ decisionId: uuid, conversationId: uuid, selectedAgentId: uuid.nullable(), selectedQueueId: uuid.nullable(), fallbackUsed: z.boolean(), ...actor }),
  },
  // PQRS y tareas (se publican en conversation.events: el Blueprint no define un exchange de casos)
  CaseCreated: {
    exchange: EXCHANGES.CONVERSATION, routingKey: 'case.created', schemaVersion: '1.0.0', aggregateType: 'PqrsCase',
    classification: 'INTERNAL',
    payload: z.object({ caseId: uuid, caseNumber: z.string(), pqrsType: z.string(), priority: z.string(), assignedUserId: uuid.nullable(), ...actor }),
  },
  CaseUpdated: {
    exchange: EXCHANGES.CONVERSATION, routingKey: 'case.updated', schemaVersion: '1.0.0', aggregateType: 'PqrsCase',
    classification: 'INTERNAL',
    payload: z.object({ caseId: uuid, caseNumber: z.string(), change: z.enum(['ASSIGNED', 'RESOLVED']), assignedUserId: uuid.nullable(), createdByUserId: uuid.nullable(), ...actor }),
  },
  CaseSlaWarning: {
    exchange: EXCHANGES.CONVERSATION, routingKey: 'case.sla.warning', schemaVersion: '1.0.0', aggregateType: 'PqrsCase',
    classification: 'INTERNAL',
    payload: z.object({ caseId: uuid, caseNumber: z.string(), dueAt: z.string(), assignedUserId: uuid.nullable() }),
  },
  CaseSlaBreached: {
    exchange: EXCHANGES.CONVERSATION, routingKey: 'case.sla.breached', schemaVersion: '1.0.0', aggregateType: 'PqrsCase',
    classification: 'INTERNAL',
    payload: z.object({ caseId: uuid, caseNumber: z.string(), dueAt: z.string(), assignedUserId: uuid.nullable() }),
  },
  // Fase 4: alertas SLA del motor hábil (una por caso, tipo, nivel y vencimiento; ver cases.sla_alerts)
  CaseFirstResponseOverdue: {
    exchange: EXCHANGES.CONVERSATION, routingKey: 'case.sla.first_response_overdue', schemaVersion: '1.0.0', aggregateType: 'PqrsCase',
    classification: 'INTERNAL',
    payload: z.object({ caseId: uuid, caseNumber: z.string(), dueAt: z.string(), assignedUserId: uuid.nullable() }),
  },
  CaseUnassigned: {
    exchange: EXCHANGES.CONVERSATION, routingKey: 'case.sla.unassigned', schemaVersion: '1.0.0', aggregateType: 'PqrsCase',
    classification: 'INTERNAL',
    payload: z.object({ caseId: uuid, caseNumber: z.string(), businessMinutesUnassigned: z.number() }),
  },
  CaseSlaEscalated: {
    exchange: EXCHANGES.CONVERSATION, routingKey: 'case.sla.escalated', schemaVersion: '1.0.0', aggregateType: 'PqrsCase',
    classification: 'INTERNAL',
    payload: z.object({
      caseId: uuid, caseNumber: z.string(), escalationLevel: z.number().int().min(1), consumedPct: z.number(),
      targetUserId: uuid.nullable(), targetTeamId: uuid.nullable(), assignedUserId: uuid.nullable(), dueAt: z.string(),
    }),
  },
  WorkItemAssigned: {
    exchange: EXCHANGES.CONVERSATION, routingKey: 'workitem.assigned', schemaVersion: '1.0.0', aggregateType: 'WorkItem',
    classification: 'INTERNAL',
    payload: z.object({ workItemId: uuid, assignedUserId: uuid, ...actor }),
  },
  WorkItemEscalated: {
    exchange: EXCHANGES.CONVERSATION, routingKey: 'workitem.escalated', schemaVersion: '1.0.0', aggregateType: 'WorkItem',
    classification: 'INTERNAL',
    payload: z.object({ workItemId: uuid, escalationLevel: z.number().int(), assignedUserId: uuid.nullable(), ...actor }),
  },
  WorkItemClosed: {
    exchange: EXCHANGES.CONVERSATION, routingKey: 'workitem.closed', schemaVersion: '1.0.0', aggregateType: 'WorkItem',
    classification: 'INTERNAL',
    payload: z.object({ workItemId: uuid, newStatus: z.string(), createdByUserId: uuid.nullable(), ...actor }),
  },
  WorkItemDueSoon: {
    exchange: EXCHANGES.CONVERSATION, routingKey: 'workitem.due.warning', schemaVersion: '1.0.0', aggregateType: 'WorkItem',
    classification: 'INTERNAL',
    payload: z.object({ workItemId: uuid, dueAt: z.string(), assignedUserId: uuid.nullable() }),
  },
  WorkItemOverdue: {
    exchange: EXCHANGES.CONVERSATION, routingKey: 'workitem.due.breached', schemaVersion: '1.0.0', aggregateType: 'WorkItem',
    classification: 'INTERNAL',
    payload: z.object({ workItemId: uuid, dueAt: z.string(), assignedUserId: uuid.nullable() }),
  },
  // QA (Fase 5): revisión humana requerida y apelaciones. Sin puntuaciones ni contenido en el evento.
  QaEvaluationReviewRequired: {
    exchange: EXCHANGES.QA, routingKey: 'qa.evaluation.review_required', schemaVersion: '1.0.0', aggregateType: 'QaEvaluation',
    classification: 'INTERNAL',
    payload: z.object({ evaluationId: uuid, conversationId: uuid, reasons: z.array(z.string()), criticalFail: z.boolean() }),
  },
  QaAppealRaised: {
    exchange: EXCHANGES.QA, routingKey: 'qa.appeal.raised', schemaVersion: '1.0.0', aggregateType: 'QaDispute',
    classification: 'INTERNAL',
    payload: z.object({ disputeId: uuid, evaluationId: uuid, raisedByUserId: uuid }),
  },
  QaAppealResolved: {
    exchange: EXCHANGES.QA, routingKey: 'qa.appeal.resolved', schemaVersion: '1.0.0', aggregateType: 'QaDispute',
    classification: 'INTERNAL',
    payload: z.object({ disputeId: uuid, evaluationId: uuid, decision: z.string(), raisedByUserId: uuid, ...actor }),
  },
  // Alertas operativas (Fase 10): solo identificadores y clasificación; la evidencia queda en la base
  OperationalAlertRaised: {
    exchange: EXCHANGES.QA, routingKey: 'qa.alert.raised', schemaVersion: '1.0.0', aggregateType: 'Alert',
    classification: 'INTERNAL',
    payload: z.object({ alertId: uuid, alertType: z.string(), severity: z.string(), priority: z.number().int() }),
  },
  OperationalAlertEscalated: {
    exchange: EXCHANGES.QA, routingKey: 'qa.alert.escalated', schemaVersion: '1.0.0', aggregateType: 'Alert',
    classification: 'INTERNAL',
    payload: z.object({ alertId: uuid, alertType: z.string(), escalationLevel: z.number().int() }),
  },
  // Seguridad (M25: la alerta queda persistida aunque nadie esté conectado)
  SecurityAlertRaised: {
    exchange: EXCHANGES.AUDIT, routingKey: 'security.alert.raised', schemaVersion: '1.0.0', aggregateType: 'SecurityAlert',
    classification: 'RESTRICTED',
    payload: z.object({
      alertType: z.string(),
      requestId: uuid.nullable().optional(),
      targetUserId: uuid.nullable().optional(),
      requesterUserId: uuid.nullable().optional(),
      roleCode: z.string().nullable().optional(),
      ...actor,
    }),
  },
  // Notificación ya persistida; la API la empuja por WebSocket a su destinatario
  NotificationCreated: {
    exchange: EXCHANGES.NOTIFICATION, routingKey: 'notification.created', schemaVersion: '1.0.0', aggregateType: 'Notification',
    classification: 'INTERNAL',
    payload: z.object({ notificationId: uuid, recipientUserId: uuid, templateCode: z.string() }),
  },
} satisfies Record<string, EventContract>;

export type EventType = keyof typeof EVENT_CONTRACTS;
export type EventPayload<T extends EventType> = z.infer<(typeof EVENT_CONTRACTS)[T]['payload']>;

export function majorOf(version: string): number {
  return Number(version.split('.')[0]);
}

/** Error de contrato: el mensaje nunca podrá procesarse tal cual (poison). */
export class ContractError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = 'ContractError';
  }
}

/** Valida envelope y payload contra el contrato vigente (misma versión MAJOR). */
export function parseEnvelope(raw: unknown): EventEnvelope {
  const env = envelopeSchema.safeParse(raw);
  if (!env.success) throw new ContractError('Envelope inválido', 'INVALID_ENVELOPE');
  const contract = (EVENT_CONTRACTS as Record<string, EventContract>)[env.data.eventType];
  if (!contract) throw new ContractError(`Tipo de evento desconocido: ${env.data.eventType}`, 'UNKNOWN_EVENT_TYPE');
  if (majorOf(env.data.schemaVersion) !== majorOf(contract.schemaVersion)) {
    throw new ContractError(
      `Versión ${env.data.schemaVersion} incompatible con ${contract.schemaVersion} para ${env.data.eventType}`,
      'UNSUPPORTED_SCHEMA_VERSION',
    );
  }
  const payload = contract.payload.safeParse(env.data.payload);
  if (!payload.success) throw new ContractError(`Payload inválido para ${env.data.eventType}`, 'INVALID_PAYLOAD');
  return { ...env.data, payload: payload.data as Record<string, unknown> };
}
