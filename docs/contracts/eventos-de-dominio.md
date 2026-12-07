# Contrato de eventos de dominio (Fase 2)

Código fuente de la verdad: `apps/api/src/messaging/contracts.ts` (validación con zod en el productor **y** en el consumidor).

## 1. Garantía de entrega

- **Al menos una vez.** No hay *exactly-once*: un evento puede llegar repetido (reintento del publicador tras perder la confirmación, reentrega del broker tras una caída antes del ack).
- El **productor** escribe el evento en `integration.outbox_events` **dentro de la misma transacción** que el cambio de negocio (`integration.enqueue_domain_event`). Si la transacción falla, el evento no existe.
- El **publicador** (worker) marca `PUBLISHED` solo después de la confirmación del broker (*publisher confirms*, mensajes persistentes).
- El **consumidor** reclama el evento en `integration.inbox_events` (`claim_inbox_event`, clave tenant + consumidor + `eventId`) **en la misma transacción que su efecto** y hace ack solo después del COMMIT. Un duplicado se reconoce y se descarta sin efecto.
- **Orden:** no se garantiza entre agregados ni ante reintentos. Cada consumidor verifica el estado actual del registro en la base antes de actuar (p. ej., no avisa «caso asignado» si ya cambió el responsable). `aggregateVersion` crece por agregado y sirve para detectar eventos viejos.

## 2. Sobre (envelope)

| Campo | Obligatorio | Notas |
|---|---|---|
| `eventId` | sí | UUID; también es `messageId` en AMQP. Clave de idempotencia. |
| `eventType` | sí | `PascalCase`, en pasado (`CaseCreated`). |
| `schemaVersion` | sí | semver `MAJOR.MINOR.PATCH`. |
| `tenantId` | sí | Sale del contexto de la transacción, nunca del cliente. La función SQL rechaza un tenant distinto al de la sesión. |
| `aggregateType` / `aggregateId` / `aggregateVersion` | sí | La versión se calcula en la base (máx + 1 por agregado, con bloqueo). |
| `occurredAt` / `publishedAt` | sí / no | ISO-8601 UTC. |
| `correlationId` / `causationId` / `traceparent` | no | `correlationId` de la petición; `causationId` = `eventId` que originó este evento. |
| `producer` | sí | `api`, `worker`, `postgres-core`. |
| `dataClassification` | sí | `PUBLIC` · `INTERNAL` · `CONFIDENTIAL` · `RESTRICTED`. |
| `payload` | sí | **Solo identificadores y códigos. Nunca PII** (nombres, textos del cliente, correos, teléfonos). El detalle se consulta en la base con RLS. |

## 3. Versionado y compatibilidad

- **PATCH / MINOR:** solo cambios compatibles (campos nuevos **opcionales**). Los consumidores ignoran campos desconocidos. No requieren coordinación.
- **MAJOR:** cambio incompatible (quitar o renombrar un campo, cambiar su tipo o su significado). Reglas:
  1. Se publica con otro `schemaVersion` MAJOR; el tipo de evento se conserva.
  2. Primero se despliegan los consumidores que entienden ambas versiones; después, el productor nuevo.
  3. Un consumidor que recibe un MAJOR que no declara soportar lo trata como **venenoso** (DLQ inmediata, sin efecto).
  4. El productor viejo se retira cuando la cola y la DLQ no tienen mensajes de la versión anterior.
- **Deduplicación del productor:** los eventos derivados de un hecho externo o de un vencimiento llevan `dedupe_key` (único por tenant), p. ej. `channel-message:<id>` o `CaseSlaWarning:<caseId>:<dueEpoch>`. Desde la Fase 4, las alertas del SLA hábil usan `sla-alert:<caseId>:<tipo>:<nivel>:<vencimientoEpoch>` y quedan además en `cases.sla_alerts` (índice único).

## 4. Exchanges (topic, durables)

`omnichannel.events`, `conversation.events`, `ai.events`, `routing.events`, `knowledge.events`, `qa.events`, `wfm.events`, `audit.events` (Blueprint §16.3) y `notification.events` (M25, adición).
Todos tienen como exchange alterno `omnicontact.unrouted` → cola `unrouted.events` (TTL 7 días, tope 100 000): un evento sin consumidor enlazado **no se pierde en silencio**.

Adaptación: los casos PQRS y los work items se publican en `conversation.events` (no existe exchange `cases.*` en §16.3).

## 5. Catálogo v1.0.0

| eventType | Exchange | Routing key | Aggregate | Payload |
|---|---|---|---|---|
| ChannelMessageReceived | omnichannel | `channel.inbound.normalize` | Conversation | `webhookEventId`, `messageId`, `correlationId?` |
| ContactIdentityResolved | omnichannel | `contact.merged` | Contact | `sourceContactId`, `targetContactId`, `actorId?` (lo encola `crm.merge_contacts`; el motivo queda solo en auditoría) |
| ConversationAssigned | conversation | `conversation.assigned` | Conversation | `conversationId`, `assignedUserId`, `queueId`, `source` (MANUAL/ROUTING/OVERRIDE/TRANSFER), `actorId` |
| ConversationTransferred | conversation | `conversation.transferred` | Conversation | `conversationId`, `toUserId`, `toQueueId`, `reasonCode`, `actorId` |
| RoutingDecisionMade | routing | `routing.decision.made` | Conversation | `decisionId`, `conversationId`, `selectedAgentId`, `selectedQueueId`, `fallbackUsed`, `actorId` |
| CaseCreated | conversation | `case.created` | PqrsCase | `caseId`, `caseNumber`, `pqrsType`, `priority`, `assignedUserId`, `actorId` |
| CaseUpdated | conversation | `case.updated` | PqrsCase | `caseId`, `caseNumber`, `change` (ASSIGNED/RESOLVED), `assignedUserId`, `createdByUserId`, `actorId` |
| CaseSlaWarning / CaseSlaBreached | conversation | `case.sla.warning` / `case.sla.breached` | PqrsCase | `caseId`, `caseNumber`, `dueAt`, `assignedUserId` |
| CaseFirstResponseOverdue (Fase 4) | conversation | `case.sla.first_response_overdue` | PqrsCase | `caseId`, `caseNumber`, `dueAt`, `assignedUserId` |
| CaseUnassigned (Fase 4) | conversation | `case.sla.unassigned` | PqrsCase | `caseId`, `caseNumber`, `businessMinutesUnassigned` |
| CaseSlaEscalated (Fase 4) | conversation | `case.sla.escalated` | PqrsCase | `caseId`, `caseNumber`, `escalationLevel`, `consumedPct`, `targetUserId`, `targetTeamId`, `assignedUserId`, `dueAt` |
| WorkItemAssigned | conversation | `workitem.assigned` | WorkItem | `workItemId`, `assignedUserId`, `actorId` |
| WorkItemEscalated | conversation | `workitem.escalated` | WorkItem | `workItemId`, `escalationLevel`, `assignedUserId`, `actorId` |
| WorkItemClosed | conversation | `workitem.closed` | WorkItem | `workItemId`, `newStatus`, `createdByUserId`, `actorId` |
| WorkItemDueSoon / WorkItemOverdue | conversation | `workitem.due.warning` / `workitem.due.breached` | WorkItem | `workItemId`, `dueAt`, `assignedUserId` |
| QaEvaluationReviewRequired (Fase 5) | qa | `qa.evaluation.review_required` | QaEvaluation | `evaluationId`, `conversationId`, `reasons` (códigos), `criticalFail` — sin puntaje ni contenido; lo encola el worker una vez por evaluación |
| QaAppealRaised (Fase 5) | qa | `qa.appeal.raised` | QaDispute | `disputeId`, `evaluationId`, `raisedByUserId` |
| QaAppealResolved (Fase 5) | qa | `qa.appeal.resolved` | QaDispute | `disputeId`, `evaluationId`, `decision`, `raisedByUserId`, `actorId` |
| SecurityAlertRaised | audit | `security.alert.raised` | SecurityAlert | `alertType`, `requestId?`, `targetUserId?`, `requesterUserId?`, `roleCode?`, `actorId` |
| NotificationCreated | notification | `notification.created` | Notification | `notificationId`, `recipientUserId`, `templateCode` |

El esquema exacto de cada payload está en `contracts.ts`; esta tabla es un resumen.

## 6. Eventos legado (anteriores al corte)

Los eventos creados antes de `integration.messaging_settings.publisher_cutover_at` (tipos `AiInteractionLogged`, `ConversationClosed`, `PqrsCaseCreated`, `QaEvaluationCompleted` y `ChannelMessageReceived` antiguos) **no cumplen este contrato** y el publicador no los toma. Su tratamiento sigue el plan aprobado (ver `docs/remediation/02-mensajeria-outbox-inbox-dlq.md` §6).
