import {
  BadRequestException,
  ConflictException,
  Body,
  Controller,
  Get,
  Inject,
  Injectable,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { createHash } from 'crypto';
import { DatabaseError } from 'pg';
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { recordSensitiveRead } from '../../common/access-audit';
import { AuthUser, CurrentUser } from '../../auth/auth.types';
import { PoolClient } from 'pg';
import { PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { DatabaseService } from '../../database/database.service';
import { caseScopeSql, contactScopeSql, isRestrictedToAssigned, workItemScopeSql } from '../../auth/record-scope';
import { agentScopeSql } from '../conversations/conversations.module';
import { enqueueDomainEvent } from '../../messaging/domain-events';
import {
  approveResponseSchema, CaseResponsesService, proposeResponseSchema, retryResponseSchema, returnResponseSchema,
} from './case-responses.service';

const createCaseSchema = z.object({
  contactId: z.string().uuid(),
  originConversationId: z.string().uuid().optional(),
  pqrsType: z.enum(['PETITION', 'COMPLAINT', 'CLAIM', 'SUGGESTION', 'CONGRATULATION', 'OTHER']),
  categoryId: z.string().uuid().optional(),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT', 'CRITICAL']).default('MEDIUM'),
  subject: z.string().min(4),
  description: z.string().min(10),
  responsibleProcess: z.string().optional(),
  /** Fase 4: jurisdicción del caso (por defecto, el país de la organización). Determina política y calendario. */
  jurisdiction: z.string().trim().regex(/^[A-Z]{2}(-[A-Z0-9]{1,3})?$|^DEFAULT$/, 'Jurisdicción ISO 3166 (p. ej. CO) o DEFAULT').optional(),
  productCode: z.string().trim().min(1).max(60).optional(),
  /** Canal por el que se radicó (evidencia de radicación). */
  channelType: z.enum(['WHATSAPP', 'TELEPHONY', 'EMAIL', 'VOICEBOT', 'WEB_CHAT', 'SOCIAL_FACEBOOK', 'SOCIAL_INSTAGRAM', 'SOCIAL_X', 'OTHER']).optional(),
});

const CHANNELS = ['WHATSAPP', 'TELEPHONY', 'EMAIL', 'VOICEBOT', 'WEB_CHAT', 'SOCIAL_FACEBOOK', 'SOCIAL_INSTAGRAM', 'SOCIAL_X', 'OTHER'] as const;

/** Fase 4: cambio de estado operativo. Resolver/cerrar va por /resolve (bloqueo por tareas); nada se cierra solo. */
const statusChangeSchema = z.object({
  status: z.enum(['TRIAGED', 'IN_PROGRESS', 'WAITING_CUSTOMER', 'ESCALATED']),
  reason: z.string().trim().min(5).max(500),
});

/** Fase 4: comunicación del caso con evidencia (hash del contenido). No se envía por proveedores externos. */
const communicationSchema = z.object({
  kind: z.enum(['RESPONSE', 'INFO_REQUEST', 'CUSTOMER_MESSAGE', 'NOTE']),
  direction: z.enum(['INBOUND', 'OUTBOUND', 'INTERNAL']),
  channelType: z.enum(CHANNELS),
  subject: z.string().trim().max(300).optional(),
  body: z.string().trim().min(2).max(20_000),
  conversationId: z.string().uuid().optional(),
  contentRef: z.string().trim().max(500).optional(),
}).refine((b) => !['RESPONSE', 'INFO_REQUEST'].includes(b.kind) || b.direction === 'OUTBOUND', 'Una respuesta o solicitud de información es saliente (OUTBOUND)')
  .refine((b) => b.kind !== 'CUSTOMER_MESSAGE' || b.direction === 'INBOUND', 'Un mensaje del cliente es entrante (INBOUND)');

/** Fase 4: evento de entrega registrado manualmente (p. ej. acuse del proveedor de correo). */
const deliveryEventSchema = z.object({
  status: z.enum(['QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED']),
  providerName: z.string().trim().max(100).optional(),
  providerMessageId: z.string().trim().max(300).optional(),
  providerStatusCode: z.string().trim().max(100).optional(),
  evidenceRef: z.string().trim().max(500).optional(),
  evidenceSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  occurredAt: z.string().datetime({ offset: true }).optional(),
});

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** Las reglas de la base (triggers de la Fase 4) se traducen a 409. */
function asConflict(err: unknown): never {
  if (err instanceof DatabaseError && ['42501', '23514', '23505', '23503', 'P0001', '22023'].includes(err.code ?? '')) {
    throw new ConflictException({ message: err.message, code: 'CASE_RULE' });
  }
  throw err;
}

const resolveCaseSchema = z.object({
  resolutionSummary: z.string().min(5),
});

const assignSchema = z.object({
  assignedUserId: z.string().uuid(),
  reason: z.string().min(3).default('Asignación por coordinación'),
});

const createWorkItemSchema = z.object({
  sourceType: z.enum(['CONVERSATION', 'PQRS_CASE', 'QA_ALERT', 'SENTIMENT_ALERT', 'RULE', 'MANUAL']),
  conversationId: z.string().uuid().optional(),
  caseId: z.string().uuid().optional(),
  title: z.string().min(4),
  description: z.string().optional(),
  processArea: z.string().min(2),
  rootCauseCluster: z.string().optional(),
  productCode: z.string().optional(),
  regionCode: z.string().optional(),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT', 'CRITICAL']).default('MEDIUM'),
  isBlockingClosure: z.boolean().default(false),
  dueAt: z.string().datetime().optional(),
});

const escalateSchema = z.object({
  reason: z.string().min(5, 'El motivo del escalamiento es obligatorio'),
});

const commentSchema = z.object({
  bodyText: z.string().min(2).max(4000),
});

const workItemDecisionSchema = z.object({
  decisionType: z.enum(['APPROVED', 'REJECTED', 'ESCALATED', 'ACTION_PLAN', 'POLICY_EXCEPTION', 'CLOSED']),
  decisionSummary: z.string().min(5),
  newStatus: z.enum(['IN_PROGRESS', 'ESCALATED', 'RESOLVED', 'CLOSED']).default('RESOLVED'),
});

@Injectable()
export class CasesService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  private ctx(user: AuthUser) {
    return { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId };
  }

  private audit(client: PoolClient, user: AuthUser, action: string, resourceType: string, resourceId: string, after: Record<string, unknown>, reason?: string) {
    return client.query(
      `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, correlation_id)
       VALUES ($1, 'USER', $2, $3, $4, $5, $6::jsonb, $7, $8)`,
      [user.tenantId, user.userId, action, resourceType, resourceId, JSON.stringify(after), reason ?? null, user.correlationId],
    );
  }

  // --- D-2: alcance por registro (404 si no existe o no está asignado a quien no supervisa) ---

  private async assertCaseInScope(client: PoolClient, user: AuthUser, id: string): Promise<void> {
    const restricted = isRestrictedToAssigned(user);
    const res = await client.query(
      `SELECT 1 FROM cases.pqrs_cases pc WHERE pc.id = $1 ${restricted ? `AND ${caseScopeSql('pc', 2)}` : ''}`,
      restricted ? [id, user.userId] : [id],
    );
    if (!res.rows[0]) throw new NotFoundException(`Caso PQRS ${id} no encontrado o fuera de tu alcance`);
  }

  /** `forAction`: asignar, escalar o decidir exige la asignación; ver o comentar admite también las que creó. */
  private async assertWorkItemInScope(client: PoolClient, user: AuthUser, id: string, forAction: boolean): Promise<void> {
    const restricted = isRestrictedToAssigned(user);
    const res = await client.query(
      `SELECT 1 FROM cases.work_items wi WHERE wi.id = $1 ${restricted ? `AND ${workItemScopeSql('wi', 2, !forAction)}` : ''}`,
      restricted ? [id, user.userId] : [id],
    );
    if (!res.rows[0]) throw new NotFoundException(`Tarea ${id} no encontrada o fuera de tu alcance`);
  }

  private async assertContactInScope(client: PoolClient, user: AuthUser, contactId: string): Promise<void> {
    if (!isRestrictedToAssigned(user)) return;
    const res = await client.query(`SELECT 1 FROM crm.contacts c WHERE c.id = $1 AND ${contactScopeSql('c.id', 2)}`, [contactId, user.userId]);
    if (!res.rows[0]) throw new NotFoundException(`Contacto ${contactId} no encontrado o fuera de tu alcance`);
  }

  private async assertConversationInScope(client: PoolClient, user: AuthUser, conversationId: string): Promise<void> {
    const scope = agentScopeSql(user, 'cv', 2);
    if (!scope) return;
    const res = await client.query(`SELECT 1 FROM conversation.conversations cv WHERE cv.id = $1 AND ${scope}`, [conversationId, user.userId]);
    if (!res.rows[0]) throw new NotFoundException(`Conversación ${conversationId} no encontrada o fuera de tu alcance`);
  }

  private async assertActiveMember(client: PoolClient, userId: string) {
    const m = await client.query(
      `SELECT 1 FROM iam.user_tenant_memberships WHERE user_id = $1 AND membership_status = 'ACTIVE'`,
      [userId],
    );
    if (!m.rows[0]) throw new BadRequestException('La persona indicada no pertenece a esta organización o no está activa');
  }

  async assignCase(user: AuthUser, id: string, body: z.infer<typeof assignSchema>) {
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      await this.assertCaseInScope(client, user, id);
      await this.assertActiveMember(client, body.assignedUserId);
      const res = await client.query(
        `UPDATE cases.pqrs_cases SET assigned_user_id = $2,
                status = CASE WHEN status::text IN ('OPEN','TRIAGED') THEN 'IN_PROGRESS' ELSE status END
         WHERE id = $1 RETURNING *`,
        [id, body.assignedUserId],
      );
      if (!res.rows[0]) throw new NotFoundException(`Caso PQRS ${id} no encontrado`);
      await this.audit(client, user, 'PQRS_CASE_ASSIGNED', 'cases.pqrs_cases', id, { assignedUserId: body.assignedUserId }, body.reason);
      await enqueueDomainEvent(client, user.tenantId, 'CaseUpdated', id, {
        caseId: id, caseNumber: res.rows[0].case_number, change: 'ASSIGNED', assignedUserId: body.assignedUserId,
        createdByUserId: res.rows[0].created_by_user_id ?? null, actorId: user.userId,
      });
      return res.rows[0];
    });
  }

  async createWorkItem(user: AuthUser, body: z.infer<typeof createWorkItemSchema>) {
    if (body.sourceType === 'CONVERSATION' && !body.conversationId) {
      throw new BadRequestException('Una tarea creada desde una conversación debe indicar la conversación de origen');
    }
    if (body.sourceType === 'PQRS_CASE' && !body.caseId) {
      throw new BadRequestException('Una tarea creada desde un caso PQRS debe indicar el caso de origen');
    }
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      if (body.conversationId) await this.assertConversationInScope(client, user, body.conversationId);
      if (body.caseId && isRestrictedToAssigned(user)) await this.assertCaseInScope(client, user, body.caseId);
      const res = await client.query(
        `INSERT INTO cases.work_items (
           tenant_id, source_type, conversation_id, case_id, title, description, process_area,
           root_cause_cluster, product_code, region_code, priority, is_blocking_closure, status, due_at, created_by_user_id
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::cases.priority_level, $12, 'OPEN', $13, $14)
         RETURNING *`,
        [
          user.tenantId, body.sourceType, body.conversationId ?? null, body.caseId ?? null, body.title,
          body.description ?? null, body.processArea, body.rootCauseCluster ?? null, body.productCode ?? null,
          body.regionCode ?? null, body.priority, body.isBlockingClosure, body.dueAt ?? null, user.userId,
        ],
      );
      await this.audit(client, user, 'WORK_ITEM_CREATED', 'cases.work_items', res.rows[0].id, {
        sourceType: body.sourceType, conversationId: body.conversationId ?? null, caseId: body.caseId ?? null,
      });
      return res.rows[0];
    });
  }

  async assignWorkItem(user: AuthUser, id: string, body: z.infer<typeof assignSchema>) {
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      await this.assertWorkItemInScope(client, user, id, true);
      await this.assertActiveMember(client, body.assignedUserId);
      const res = await client.query(
        `UPDATE cases.work_items SET assigned_coordinator_id = $2,
                status = CASE WHEN status = 'OPEN' THEN 'ASSIGNED' ELSE status END
         WHERE id = $1 RETURNING *`,
        [id, body.assignedUserId],
      );
      if (!res.rows[0]) throw new NotFoundException(`Tarea ${id} no encontrada`);
      await client.query(
        `UPDATE cases.work_item_assignments SET unassigned_at = now() WHERE work_item_id = $1 AND unassigned_at IS NULL`,
        [id],
      );
      await client.query(
        `INSERT INTO cases.work_item_assignments (tenant_id, work_item_id, assigned_to_user_id, assigned_by_user_id, reason)
         VALUES ($1, $2, $3, $4, $5)`,
        [user.tenantId, id, body.assignedUserId, user.userId, body.reason],
      );
      await this.audit(client, user, 'WORK_ITEM_ASSIGNED', 'cases.work_items', id, { assignedUserId: body.assignedUserId }, body.reason);
      await enqueueDomainEvent(client, user.tenantId, 'WorkItemAssigned', id, { workItemId: id, assignedUserId: body.assignedUserId, actorId: user.userId });
      return res.rows[0];
    });
  }

  async escalateWorkItem(user: AuthUser, id: string, body: z.infer<typeof escalateSchema>) {
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      await this.assertWorkItemInScope(client, user, id, true);
      const res = await client.query(
        `UPDATE cases.work_items SET status = 'ESCALATED', escalation_level = COALESCE(escalation_level, 0) + 1
         WHERE id = $1 AND status NOT IN ('RESOLVED','CLOSED','CANCELLED') RETURNING *`,
        [id],
      );
      if (!res.rows[0]) throw new NotFoundException(`Tarea ${id} no encontrada o ya cerrada`);
      await client.query(
        `INSERT INTO cases.work_item_decisions (tenant_id, work_item_id, decision_type, decision_summary, decided_by_user_id)
         VALUES ($1, $2, 'ESCALATED', $3, $4)`,
        [user.tenantId, id, body.reason, user.userId],
      );
      await this.audit(client, user, 'WORK_ITEM_ESCALATED', 'cases.work_items', id, { escalationLevel: res.rows[0].escalation_level }, body.reason);
      await enqueueDomainEvent(client, user.tenantId, 'WorkItemEscalated', id, {
        workItemId: id, escalationLevel: Number(res.rows[0].escalation_level ?? 0),
        assignedUserId: res.rows[0].assigned_coordinator_id ?? null, actorId: user.userId,
      });
      return res.rows[0];
    });
  }

  async listWorkItemComments(user: AuthUser, id: string) {
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      // IDOR: un identificador ajeno (otra organización, inexistente o fuera de alcance) responde 404, no una lista vacía
      await this.assertWorkItemInScope(client, user, id, false);
      const comments = await client.query(
        `SELECT c.id, c.body_text, c.is_internal, c.created_at, u.full_name AS author_name
         FROM cases.work_item_comments c JOIN iam.users u ON u.id = c.author_user_id
         WHERE c.work_item_id = $1 ORDER BY c.created_at ASC`,
        [id],
      );
      const decisions = await client.query(
        `SELECT d.id, d.decision_type, d.decision_summary, d.decided_at, u.full_name AS decided_by_name
         FROM cases.work_item_decisions d JOIN iam.users u ON u.id = d.decided_by_user_id
         WHERE d.work_item_id = $1 ORDER BY d.decided_at ASC`,
        [id],
      );
      return { comments: comments.rows, decisions: decisions.rows };
    });
  }

  async addWorkItemComment(user: AuthUser, id: string, body: z.infer<typeof commentSchema>) {
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      await this.assertWorkItemInScope(client, user, id, false);
      const res = await client.query(
        `INSERT INTO cases.work_item_comments (tenant_id, work_item_id, author_user_id, is_internal, body_text)
         VALUES ($1, $2, $3, true, $4) RETURNING *`,
        [user.tenantId, id, user.userId, body.bodyText],
      );
      return res.rows[0];
    });
  }

  async listCases(
    user: AuthUser,
    filters: { pqrsType?: string; status?: string; slaHealth?: string; limit?: number; offset?: number },
  ) {
    const limit = Math.min(Math.max(Number(filters.limit ?? 25), 1), 100);
    const offset = Math.max(Number(filters.offset ?? 0), 0);

    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const params: unknown[] = [];
        const where: string[] = [];
        if (filters.pqrsType) {
          params.push(filters.pqrsType);
          where.push(`b.pqrs_type::text = $${params.length}`);
        }
        if (filters.status) {
          params.push(filters.status);
          where.push(`b.status::text = $${params.length}`);
        }
        if (filters.slaHealth) {
          params.push(filters.slaHealth);
          where.push(`b.sla_health_status = $${params.length}`);
        }
        if (isRestrictedToAssigned(user)) {
          params.push(user.userId);
          where.push(caseScopeSql('b', params.length));
        }
        const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
        const countRes = await client.query<{ total: string }>(
          `SELECT count(*) AS total FROM analytics.v_pqrs_coordination_backlog b ${whereSql}`,
          params,
        );
        params.push(limit, offset);
        const rowsRes = await client.query(
          `SELECT b.*, pc.subject, c.full_name AS contact_name, u.full_name AS assigned_agent_name,
                  (SELECT CASE WHEN r.status = 'APPROVED' THEN
                            (SELECT cc.delivery_status FROM cases.case_communications cc WHERE cc.case_response_id = r.id ORDER BY cc.created_at DESC LIMIT 1)
                          ELSE r.status END
                     FROM cases.case_responses r WHERE r.case_id = b.case_id ORDER BY r.created_at DESC LIMIT 1) AS response_state
           FROM analytics.v_pqrs_coordination_backlog b
           JOIN cases.pqrs_cases pc ON pc.tenant_id = b.tenant_id AND pc.id = b.case_id
           JOIN crm.contacts c ON c.tenant_id = pc.tenant_id AND c.id = pc.contact_id
           LEFT JOIN iam.users u ON u.id = b.assigned_user_id
           ${whereSql}
           ORDER BY b.received_at DESC
           LIMIT $${params.length - 1} OFFSET $${params.length}`,
          params,
        );
        return {
          items: rowsRes.rows,
          total: Number(countRes.rows[0]?.total ?? 0),
          limit,
          offset,
        };
      },
    );
  }

  async createCase(user: AuthUser, body: z.infer<typeof createCaseSchema>) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        await this.assertContactInScope(client, user, body.contactId);
        if (body.originConversationId) await this.assertConversationInScope(client, user, body.originConversationId);
        let categoryId = body.categoryId;
        if (!categoryId) {
          const cat = await client.query<{ id: string }>(
            `SELECT id FROM cases.case_categories WHERE is_active = true ORDER BY (pqrs_type = $1::cases.pqrs_type) DESC, created_at ASC LIMIT 1`,
            [body.pqrsType],
          );
          if (!cat.rows[0]) throw new BadRequestException('No existe categoría PQRS configurada en el tenant');
          categoryId = cat.rows[0].id;
        }

        // Fase 4: la política SLA la resuelve la base (cases.resolve_sla_policy: tipo, categoría, prioridad,
        // producto, proceso y jurisdicción) y el vencimiento se calcula con el calendario hábil vigente.
        let jurisdiction = body.jurisdiction;
        if (!jurisdiction) {
          const t = await client.query<{ country_code: string | null }>(`SELECT country_code FROM platform.tenants WHERE id = $1`, [user.tenantId]);
          jurisdiction = t.rows[0]?.country_code?.trim() || 'DEFAULT';
        }

        const inserted = await client.query(
          `INSERT INTO cases.pqrs_cases (
             tenant_id, case_number, contact_id, origin_conversation_id, pqrs_type,
             category_id, sla_policy_id, priority, status, subject, description,
             responsible_process, assigned_user_id, created_by_user_id, jurisdiction, product_code
           ) VALUES ($1, '', $2, $3, $4::cases.pqrs_type, $5, NULL, $6::cases.priority_level, 'OPEN', $7, $8, $9, $10, $10, $11, $12)
           RETURNING *`,
          [
            user.tenantId,
            body.contactId,
            body.originConversationId ?? null,
            body.pqrsType,
            categoryId,
            body.priority,
            body.subject,
            body.description,
            body.responsibleProcess ?? 'Operaciones Clientes',
            user.userId,
            jurisdiction,
            body.productCode ?? null,
          ],
        );
        // Evidencia de radicación: número, fecha, canal, actor y hash del contenido radicado (sin copiarlo).
        await client.query(
          `INSERT INTO cases.case_communications (tenant_id, case_id, conversation_id, channel_type, direction, subject, body_text,
             sent_by_user_id, communicated_at, kind, content_sha256, delivery_status, evidence_status, correlation_id)
           VALUES ($1, $2, $3, $4::channel.channel_type, 'INBOUND', $5, $6, $7, $8, 'FILING_RECEIPT', $9, 'NOT_APPLICABLE', 'RECORDED', $10)`,
          [user.tenantId, inserted.rows[0].id, body.originConversationId ?? null, body.channelType ?? 'OTHER',
            `Radicación ${inserted.rows[0].case_number}`, `Radicado ${inserted.rows[0].case_number} recibido.`, user.userId,
            inserted.rows[0].received_at, sha256(`${body.subject}\n${body.description}`), user.correlationId],
        );
        const snap = await client.query(`SELECT * FROM cases.sla_snapshot($1)`, [inserted.rows[0].id]);
        await this.audit(client, user, 'PQRS_CASE_CREATED', 'cases.pqrs_cases', inserted.rows[0].id, {
          caseNumber: inserted.rows[0].case_number, pqrsType: body.pqrsType, priority: body.priority, jurisdiction,
          slaPolicyId: inserted.rows[0].sla_policy_id ?? null, slaPolicyVersion: snap.rows[0]?.policy_version ?? null,
          slaCalcMode: snap.rows[0]?.calc_mode ?? null, dueAt: inserted.rows[0].due_at ?? null,
        });
        await enqueueDomainEvent(client, user.tenantId, 'CaseCreated', inserted.rows[0].id, {
          caseId: inserted.rows[0].id, caseNumber: inserted.rows[0].case_number, pqrsType: body.pqrsType, priority: body.priority,
          assignedUserId: inserted.rows[0].assigned_user_id ?? null, actorId: user.userId,
        });
        return { ...inserted.rows[0], sla: snap.rows[0] ?? null };
      },
    );
  }

  async getCaseById(user: AuthUser, id: string) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        await this.assertCaseInScope(client, user, id);
        const res = await client.query(`SELECT * FROM cases.pqrs_cases WHERE id = $1`, [id]);
        if (!res.rows[0]) throw new NotFoundException(`Caso PQRS ${id} no encontrado`);
        await recordSensitiveRead(client, user, 'PQRS_CASE_VIEWED', 'cases.pqrs_cases', id);
        const history = await client.query(`SELECT * FROM cases.case_status_history WHERE case_id = $1 ORDER BY changed_at DESC`, [id]);
        const sla = await client.query(`SELECT * FROM cases.sla_instances WHERE case_id = $1 LIMIT 1`, [id]);
        const snapshot = await client.query(`SELECT * FROM cases.sla_snapshot($1)`, [id]);
        const pauses = await client.query(`SELECT * FROM cases.sla_pause_events WHERE case_id = $1 ORDER BY paused_at`, [id]);
        const alerts = await client.query(
          `SELECT id, alert_type, escalation_level, reference_due_at, evaluated_at, consumed_pct, policy_version, outbox_event_id, created_at
             FROM cases.sla_alerts WHERE case_id = $1 ORDER BY created_at`, [id]);
        const comms = await client.query(
          `SELECT id, kind, direction, channel_type, subject, sent_by_user_id, communicated_at, content_sha256, content_ref,
                  provider_name, provider_message_id, delivery_status, delivery_status_at, notification_result, evidence_status
             FROM cases.case_communications WHERE case_id = $1 ORDER BY communicated_at`, [id]);
        const workItems = await client.query(`SELECT * FROM cases.work_items WHERE case_id = $1 ORDER BY created_at DESC`, [id]);
        return {
          pqrsCase: res.rows[0],
          statusHistory: history.rows,
          slaInstance: sla.rows[0] ?? null,
          sla: snapshot.rows[0] ?? null,
          slaPauses: pauses.rows,
          slaAlerts: alerts.rows,
          communications: comms.rows,
          workItems: workItems.rows,
        };
      },
    );
  }

  async resolveCase(user: AuthUser, id: string, body: z.infer<typeof resolveCaseSchema>) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        await this.assertCaseInScope(client, user, id);
        const pending = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM cases.work_items
           WHERE case_id = $1 AND status NOT IN ('RESOLVED','CLOSED','CANCELLED')
             AND (is_blocking_closure = true OR priority = 'CRITICAL')`,
          [id],
        );
        if ((pending.rows[0]?.n ?? 0) > 0) {
          throw new ConflictException(
            `No se puede resolver el caso: tiene ${pending.rows[0].n} tarea(s) obligatoria(s) pendiente(s)`,
          );
        }
        const res = await client.query(
          `UPDATE cases.pqrs_cases
           SET status = 'RESOLVED', resolved_at = now(), resolution_summary = $2
           WHERE id = $1
           RETURNING *`,
          [id, body.resolutionSummary],
        );
        if (!res.rows[0]) throw new NotFoundException(`Caso PQRS ${id} no encontrado`);
        await this.audit(client, user, 'PQRS_CASE_RESOLVED', 'cases.pqrs_cases', id, { status: 'RESOLVED' });
        await enqueueDomainEvent(client, user.tenantId, 'CaseUpdated', id, {
          caseId: id, caseNumber: res.rows[0].case_number, change: 'RESOLVED', assignedUserId: res.rows[0].assigned_user_id ?? null,
          createdByUserId: res.rows[0].created_by_user_id ?? null, actorId: user.userId,
        });
        return res.rows[0];
      },
    );
  }

  /** Fase 4: cambio de estado operativo (activa la pausa del SLA si la política la define). */
  async changeCaseStatus(user: AuthUser, id: string, body: z.infer<typeof statusChangeSchema>) {
    try {
      return await this.db.withTenantTx(this.ctx(user), async (client) => {
        await this.assertCaseInScope(client, user, id);
        const cur = await client.query<{ status: string }>(`SELECT status::text FROM cases.pqrs_cases WHERE id = $1 FOR UPDATE`, [id]);
        if (!cur.rows[0]) throw new NotFoundException(`Caso PQRS ${id} no encontrado`);
        if (['RESOLVED', 'CLOSED', 'CANCELLED'].includes(cur.rows[0].status)) {
          throw new ConflictException(`El caso está ${cur.rows[0].status}: no admite cambios de estado operativo`);
        }
        if (cur.rows[0].status === body.status) throw new ConflictException(`El caso ya está ${body.status}`);
        const res = await client.query(`UPDATE cases.pqrs_cases SET status = $2::cases.case_status WHERE id = $1 RETURNING *`, [id, body.status]);
        const snap = await client.query(`SELECT * FROM cases.sla_snapshot($1)`, [id]);
        await this.audit(client, user, 'PQRS_CASE_STATUS_CHANGED', 'cases.pqrs_cases', id, {
          from: cur.rows[0].status, to: body.status, slaState: snap.rows[0]?.state ?? null, slaPaused: snap.rows[0]?.is_paused ?? null,
          dueAt: res.rows[0].due_at ?? null,
        }, body.reason);
        return { ...res.rows[0], sla: snap.rows[0] ?? null };
      });
    } catch (err) {
      return asConflict(err);
    }
  }

  async listCommunications(user: AuthUser, id: string) {
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      await this.assertCaseInScope(client, user, id);
      const rows = await client.query(
        `SELECT c.id, c.kind, c.direction, c.channel_type, c.subject, c.body_text, c.sent_by_user_id, c.communicated_at,
                c.content_sha256, c.content_ref, c.provider_name, c.provider_message_id, c.delivery_status, c.delivery_status_at,
                c.notification_result, c.evidence_status,
                COALESCE((SELECT json_agg(json_build_object('status', e.delivery_status, 'source', e.source,
                          'providerMessageId', e.provider_message_id, 'providerStatusCode', e.provider_status_code,
                          'evidenceSha256', e.evidence_sha256, 'recordedBy', e.recorded_by_user_id, 'occurredAt', e.occurred_at)
                          ORDER BY e.occurred_at)
                            FROM cases.case_communication_delivery_events e WHERE e.communication_id = c.id), '[]'::json) AS delivery_events
           FROM cases.case_communications c WHERE c.case_id = $1 ORDER BY c.communicated_at`, [id]);
      await recordSensitiveRead(client, user, 'PQRS_COMMUNICATIONS_VIEWED', 'cases.pqrs_cases', id, { count: rows.rowCount });
      return { items: rows.rows };
    });
  }

  /**
   * Registra con evidencia una comunicación hecha fuera de OmniContact (p. ej. una carta). NO la envía: para
   * enviar, use las respuestas del caso. La primera respuesta cuenta cuando se registre su evento de envío.
   */
  async recordCommunication(user: AuthUser, id: string, body: z.infer<typeof communicationSchema>) {
    try {
      return await this.db.withTenantTx(this.ctx(user), async (client) => {
        await this.assertCaseInScope(client, user, id);
        if (body.conversationId) await this.assertConversationInScope(client, user, body.conversationId);
        const res = await client.query(
          `INSERT INTO cases.case_communications (tenant_id, case_id, conversation_id, channel_type, direction, subject, body_text,
             sent_by_user_id, kind, content_sha256, content_ref, delivery_status, evidence_status, correlation_id)
           VALUES ($1, $2, $3, $4::channel.channel_type, $5::channel.message_direction, $6, $7, $8, $9, $10, $11, $12, 'RECORDED', $13)
           RETURNING id, kind, direction, channel_type, communicated_at, content_sha256, delivery_status, evidence_status`,
          [user.tenantId, id, body.conversationId ?? null, body.channelType, body.direction, body.subject ?? null, body.body, user.userId,
            body.kind, sha256(`${body.subject ?? ''}\n${body.body}`), body.contentRef ?? null,
            body.direction === 'OUTBOUND' ? 'RECORDED_NOT_SENT' : 'NOT_APPLICABLE', user.correlationId],
        );
        const snap = await client.query(`SELECT * FROM cases.sla_snapshot($1)`, [id]);
        return { communication: res.rows[0], sla: snap.rows[0] ?? null };
      });
    } catch (err) {
      return asConflict(err);
    }
  }

  async recordDeliveryEvent(user: AuthUser, caseId: string, commId: string, body: z.infer<typeof deliveryEventSchema>) {
    try {
      return await this.db.withTenantTx(this.ctx(user), async (client) => {
        await this.assertCaseInScope(client, user, caseId);
        const res = await client.query(
          `INSERT INTO cases.case_communication_delivery_events (tenant_id, communication_id, case_id, delivery_status, source,
             provider_name, provider_message_id, provider_status_code, evidence_ref, evidence_sha256, recorded_by_user_id, occurred_at, correlation_id)
           VALUES ($1, $2, $3, $4, 'MANUAL', $5, $6, $7, $8, $9, $10, COALESCE($11::timestamptz, now()), $12)
           RETURNING id, delivery_status, occurred_at`,
          [user.tenantId, commId, caseId, body.status, body.providerName ?? null, body.providerMessageId ?? null,
            body.providerStatusCode ?? null, body.evidenceRef ?? null, body.evidenceSha256 ?? null, user.userId,
            body.occurredAt ?? null, user.correlationId],
        );
        const comm = await client.query(
          `SELECT id, delivery_status, delivery_status_at, provider_message_id, notification_result FROM cases.case_communications WHERE id = $1`, [commId]);
        return { event: res.rows[0], communication: comm.rows[0] };
      });
    } catch (err) {
      return asConflict(err);
    }
  }

  async listWorkItems(user: AuthUser, status?: string, limit = 30, offset = 0) {
    const safeLimit = Math.min(Math.max(limit, 1), 100);
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const params: unknown[] = [];
        const where: string[] = [];
        if (status) {
          params.push(status);
          where.push(`wi.status::text = $${params.length}`);
        }
        if (isRestrictedToAssigned(user)) {
          params.push(user.userId);
          where.push(workItemScopeSql('wi', params.length, true));
        }
        const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
        const totalRes = await client.query<{ total: string }>(
          `SELECT count(*) AS total FROM cases.work_items wi ${whereSql}`,
          params,
        );
        params.push(safeLimit, Math.max(offset, 0));
        const res = await client.query(
          `SELECT wi.*, pc.case_number, u.full_name AS coordinator_name,
                  snap.state AS case_sla_state, snap.calc_mode AS case_sla_calc_mode, snap.consumed_pct AS case_sla_consumed_pct,
                  snap.resolution_due_at AS case_sla_due_at, snap.policy_version AS case_sla_policy_version,
                  dec.decision_type AS last_decision_type, dec.decided_at AS last_decision_at
           FROM cases.work_items wi
           LEFT JOIN cases.pqrs_cases pc ON pc.tenant_id = wi.tenant_id AND pc.id = wi.case_id
           LEFT JOIN iam.users u ON u.id = wi.assigned_coordinator_id
           LEFT JOIN LATERAL cases.sla_snapshot(pc.id) snap ON pc.id IS NOT NULL
           LEFT JOIN LATERAL (SELECT d.decision_type, d.decided_at FROM cases.work_item_decisions d
                               WHERE d.tenant_id = wi.tenant_id AND d.work_item_id = wi.id
                               ORDER BY d.decided_at DESC LIMIT 1) dec ON true
           ${whereSql}
           ORDER BY wi.is_blocking_closure DESC, wi.created_at DESC
           LIMIT $${params.length - 1} OFFSET $${params.length}`,
          params,
        );
        return {
          items: res.rows,
          total: Number(totalRes.rows[0]?.total ?? 0),
          limit: safeLimit,
          offset: Math.max(offset, 0),
        };
      },
    );
  }

  async decideWorkItem(user: AuthUser, id: string, body: z.infer<typeof workItemDecisionSchema>) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        await this.assertWorkItemInScope(client, user, id, true);
        const updated = await client.query(
          `UPDATE cases.work_items
           SET status = $2::cases.work_item_status,
               resolved_at = CASE WHEN $2 IN ('RESOLVED','CLOSED') THEN now() ELSE resolved_at END,
               closed_at = CASE WHEN $2 = 'CLOSED' THEN now() ELSE closed_at END
           WHERE id = $1
           RETURNING *`,
          [id, body.newStatus],
        );
        if (!updated.rows[0]) throw new NotFoundException(`Work item ${id} no encontrado`);

        await client.query(
          `INSERT INTO cases.work_item_decisions (tenant_id, work_item_id, decision_type, decision_summary, decided_by_user_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [user.tenantId, id, body.decisionType, body.decisionSummary, user.userId],
        );
        await this.audit(client, user, 'WORK_ITEM_DECISION', 'cases.work_items', id, { decisionType: body.decisionType, newStatus: body.newStatus }, body.decisionSummary);
        if (body.newStatus === 'RESOLVED' || body.newStatus === 'CLOSED') {
          await enqueueDomainEvent(client, user.tenantId, 'WorkItemClosed', id, {
            workItemId: id, newStatus: body.newStatus, createdByUserId: updated.rows[0].created_by_user_id ?? null, actorId: user.userId,
          });
        } else if (body.newStatus === 'ESCALATED') {
          await enqueueDomainEvent(client, user.tenantId, 'WorkItemEscalated', id, {
            workItemId: id, escalationLevel: Number(updated.rows[0].escalation_level ?? 0),
            assignedUserId: updated.rows[0].assigned_coordinator_id ?? null, actorId: user.userId,
          });
        }
        return updated.rows[0];
      },
    );
  }
}

@ApiTags('Cases / PQRS & Coordination')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1')
export class CasesController {
  constructor(
    @Inject(CasesService) private readonly service: CasesService,
    @Inject(CaseResponsesService) private readonly responses: CaseResponsesService,
  ) {}

  private parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
    const r = schema.safeParse(body ?? {});
    if (!r.success) throw new BadRequestException(r.error.issues.map((i) => i.message).join(', '));
    return r.data;
  }

  @Get('cases')
  @RequirePermissions(PERMISSIONS.CASES_MANAGE, PERMISSIONS.WORK_ITEMS_DECIDE)
  @ApiOperation({ summary: 'Backlog PQRS con semáforo SLA y conteo de work items' })
  listCases(
    @CurrentUser() user: AuthUser,
    @Query('pqrsType') pqrsType?: string,
    @Query('status') status?: string,
    @Query('slaHealth') slaHealth?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.service.listCases(user, {
      pqrsType,
      status,
      slaHealth,
      limit: limit ? Number(limit) : undefined,
      offset: offset ? Number(offset) : undefined,
    });
  }

  @Post('cases')
  @RequirePermissions(PERMISSIONS.CASES_MANAGE)
  @ApiOperation({ summary: 'Radica caso PQRS con numeración secuencial y cálculo SLA automático' })
  createCase(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const parsed = createCaseSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.createCase(user, parsed.data);
  }

  @Get('cases/:id')
  @RequirePermissions(PERMISSIONS.CASES_MANAGE, PERMISSIONS.WORK_ITEMS_DECIDE)
  getCase(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.getCaseById(user, id);
  }

  @Post('cases/:id/assign')
  @RequirePermissions(PERMISSIONS.WORK_ITEMS_DECIDE, PERMISSIONS.CASES_MANAGE)
  @ApiOperation({ summary: 'Asigna responsable a un caso PQRS (queda en historial y auditoría)' })
  assignCase(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    const parsed = assignSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.assignCase(user, id, parsed.data);
  }

  @Post('cases/:id/resolve')
  @RequirePermissions(PERMISSIONS.CASES_MANAGE)
  resolveCase(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    const parsed = resolveCaseSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.resolveCase(user, id, parsed.data);
  }

  @Post('cases/:id/status')
  @RequirePermissions(PERMISSIONS.CASES_MANAGE, PERMISSIONS.WORK_ITEMS_DECIDE)
  @ApiOperation({ summary: 'Cambio de estado operativo con motivo (pausa/reanuda el SLA si la política lo define)' })
  changeStatus(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    const parsed = statusChangeSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.changeCaseStatus(user, id, parsed.data);
  }

  // --- F13-07: respuesta al cliente (proponer → revisar otra persona → enviar) ---

  @Get('cases/:id/responses')
  @RequirePermissions(PERMISSIONS.CASES_MANAGE, PERMISSIONS.WORK_ITEMS_DECIDE)
  @ApiOperation({ summary: 'Respuestas del caso con su revisión y el estado real de cada envío' })
  listResponses(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.responses.list(user, id);
  }

  @Post('cases/:id/responses/preview')
  @RequirePermissions(PERMISSIONS.CASES_MANAGE)
  @ApiOperation({ summary: 'Vista previa: texto exacto que recibiría el cliente y canal que se usaría (no guarda ni envía)' })
  previewResponse(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    return this.responses.preview(user, id, this.parse(proposeResponseSchema, body));
  }

  @Post('cases/:id/responses')
  @RequirePermissions(PERMISSIONS.CASES_MANAGE)
  @ApiOperation({ summary: 'Propone una respuesta al cliente; queda pendiente de que otra persona la revise' })
  proposeResponse(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    return this.responses.propose(user, id, this.parse(proposeResponseSchema, body));
  }

  @Post('cases/:id/responses/:responseId/approve')
  @RequirePermissions(PERMISSIONS.WORK_ITEMS_DECIDE)
  @ApiOperation({ summary: 'Aprueba y envía la respuesta (persona distinta de quien la redactó)' })
  approveResponse(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('responseId', ParseUUIDPipe) rid: string, @Body() body: unknown) {
    return this.responses.approve(user, id, rid, this.parse(approveResponseSchema, body));
  }

  @Post('cases/:id/responses/:responseId/return')
  @RequirePermissions(PERMISSIONS.WORK_ITEMS_DECIDE)
  @ApiOperation({ summary: 'Devuelve la respuesta a quien la redactó, con motivo; no se envía' })
  returnResponse(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('responseId', ParseUUIDPipe) rid: string, @Body() body: unknown) {
    return this.responses.giveBack(user, id, rid, this.parse(returnResponseSchema, body));
  }

  @Post('cases/:id/responses/:responseId/withdraw')
  @RequirePermissions(PERMISSIONS.CASES_MANAGE)
  @ApiOperation({ summary: 'Quien la redactó retira la respuesta antes de que se revise' })
  withdrawResponse(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('responseId', ParseUUIDPipe) rid: string) {
    return this.responses.withdraw(user, id, rid);
  }

  @Post('cases/:id/responses/:responseId/retry')
  @RequirePermissions(PERMISSIONS.CASES_MANAGE, PERMISSIONS.WORK_ITEMS_DECIDE)
  @ApiOperation({ summary: 'Reintenta el envío de una respuesta aprobada que falló, quedó bloqueada o sin confirmar' })
  retryResponse(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('responseId', ParseUUIDPipe) rid: string, @Body() body: unknown) {
    return this.responses.retry(user, id, rid, this.parse(retryResponseSchema, body));
  }

  @Get('cases/:id/communications')
  @RequirePermissions(PERMISSIONS.CASES_MANAGE, PERMISSIONS.WORK_ITEMS_DECIDE)
  @ApiOperation({ summary: 'Comunicaciones del caso con evidencia (hash, entrega, ID del proveedor)' })
  listCommunications(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.listCommunications(user, id);
  }

  @Post('cases/:id/communications')
  @RequirePermissions(PERMISSIONS.CASES_MANAGE)
  @ApiOperation({ summary: 'Registra con evidencia una comunicación hecha por fuera (no la envía; para enviar use /responses)' })
  recordCommunication(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    const parsed = communicationSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.recordCommunication(user, id, parsed.data);
  }

  @Post('cases/:id/communications/:commId/delivery-events')
  @RequirePermissions(PERMISSIONS.CASES_MANAGE)
  @ApiOperation({ summary: 'Registra un evento de entrega (acuse) de una comunicación; el historial no se modifica' })
  recordDelivery(@CurrentUser() user: AuthUser, @Param('id') id: string, @Param('commId') commId: string, @Body() body: unknown) {
    const parsed = deliveryEventSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    if (!z.string().uuid().safeParse(commId).success) throw new NotFoundException('Comunicación no encontrada');
    return this.service.recordDeliveryEvent(user, id, commId, parsed.data);
  }

  @Get('work-items')
  @RequirePermissions(PERMISSIONS.CASES_MANAGE, PERMISSIONS.WORK_ITEMS_DECIDE)
  @ApiOperation({ summary: 'Panel de coordinación: bandeja de work items y tareas bloqueantes' })
  listWorkItems(
    @CurrentUser() user: AuthUser,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.service.listWorkItems(user, status, limit ? Number(limit) : 30, offset ? Number(offset) : 0);
  }

  @Post('work-items')
  @RequirePermissions(PERMISSIONS.CASES_MANAGE, PERMISSIONS.WORK_ITEMS_DECIDE)
  @ApiOperation({ summary: 'Crea una tarea de coordinación vinculada a su origen (conversación, caso, alerta o regla)' })
  createWorkItem(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const parsed = createWorkItemSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.createWorkItem(user, parsed.data);
  }

  @Post('work-items/:id/assign')
  @RequirePermissions(PERMISSIONS.WORK_ITEMS_DECIDE)
  assignWorkItem(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    const parsed = assignSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.assignWorkItem(user, id, parsed.data);
  }

  @Post('work-items/:id/escalate')
  @RequirePermissions(PERMISSIONS.WORK_ITEMS_DECIDE)
  escalateWorkItem(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    const parsed = escalateSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.escalateWorkItem(user, id, parsed.data);
  }

  @Get('work-items/:id/comments')
  @RequirePermissions(PERMISSIONS.CASES_MANAGE, PERMISSIONS.WORK_ITEMS_DECIDE)
  listComments(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.listWorkItemComments(user, id);
  }

  @Post('work-items/:id/comments')
  @RequirePermissions(PERMISSIONS.CASES_MANAGE, PERMISSIONS.WORK_ITEMS_DECIDE)
  addComment(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    const parsed = commentSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.addWorkItemComment(user, id, parsed.data);
  }

  @Post('work-items/:id/decision')
  @RequirePermissions(PERMISSIONS.WORK_ITEMS_DECIDE)
  @ApiOperation({ summary: 'Registra decisión formal de coordinador y actualiza estado del work item' })
  decideWorkItem(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    const parsed = workItemDecisionSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.decideWorkItem(user, id, parsed.data);
  }
}

@Module({
  controllers: [CasesController],
  providers: [CasesService, CaseResponsesService],
  exports: [CasesService],
})
export class CasesModule {}
