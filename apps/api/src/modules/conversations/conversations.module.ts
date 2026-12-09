import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { recordSensitiveRead } from '../../common/access-audit';
import { AuthUser, CurrentUser } from '../../auth/auth.types';
import { hasPermission, PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { PoolClient } from 'pg';
import { DatabaseService } from '../../database/database.service';
import { enqueueDomainEvent } from '../../messaging/domain-events';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { WebchatGateway } from '../../realtime/webchat.gateway';
import { enqueueOutboundDelivery } from '../../channels/outbound-queue';

const messageSchema = z.object({
  bodyText: z.string().min(1).max(4000),
  contentType: z.enum(['TEXT', 'MARKDOWN', 'INTERNAL_NOTE']).default('TEXT'),
  /** Fase 8: plantilla aprobada por el proveedor (WhatsApp fuera de la ventana de 24 h). */
  template: z.object({
    name: z.string().min(1).max(200),
    language: z.string().min(2).max(20),
    parameters: z.array(z.string().max(1000)).max(20).default([]),
  }).optional(),
});

const assignSchema = z.object({
  assignedUserId: z.string().uuid(),
  queueId: z.string().uuid().optional(),
});

const transferSchema = z.object({
  toQueueId: z.string().uuid().optional(),
  toUserId: z.string().uuid().optional(),
  reasonCode: z.string().min(2).default('SPECIALIST_ESCALATION'),
  handoffContextSummary: z.string().min(5),
});

/**
 * ABAC (Blueprint §3.2): quien solo atiende (sin permiso de monitoreo) ve únicamente
 * conversaciones asignadas a sí mismo o pendientes en las colas de las que es miembro.
 * Devuelve un fragmento SQL que usa el parámetro posicional indicado para el userId.
 */
export function agentScopeSql(user: AuthUser, alias: string, paramIndex: number): string | null {
  if (hasPermission(user, PERMISSIONS.CONVERSATION_MONITOR)) return null;
  return `(${alias}.assigned_user_id = $${paramIndex}
           OR (${alias}.assigned_user_id IS NULL AND ${alias}.queue_id IN (
                 SELECT qm.queue_id FROM workforce.queue_members qm
                 WHERE qm.user_id = $${paramIndex} AND qm.is_active = true)))`;
}

@Injectable()
export class ConversationsService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(RealtimeGateway) private readonly realtime: RealtimeGateway,
    @Inject(WebchatGateway) private readonly webchat: WebchatGateway,
  ) {}

  /** Verifica alcance ABAC sobre la conversación; responde 404 para no revelar existencia (BOLA/IDOR). */
  async assertCanHandle(client: PoolClient, user: AuthUser, conversationId: string): Promise<void> {
    const scope = agentScopeSql(user, 'cv', 2);
    const res = await client.query(
      `SELECT 1 FROM conversation.conversations cv WHERE cv.id = $1 ${scope ? `AND ${scope}` : ''}`,
      scope ? [conversationId, user.userId] : [conversationId],
    );
    if (!res.rows[0]) throw new NotFoundException(`Conversación ${conversationId} no encontrada o fuera de tu alcance`);
  }

  private audit(
    client: PoolClient,
    user: AuthUser,
    action: string,
    resourceId: string,
    after: Record<string, unknown>,
    reason?: string,
  ) {
    return client.query(
      `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, correlation_id)
       VALUES ($1, 'USER', $2, $3, 'conversation.conversations', $4, $5::jsonb, $6, $7)`,
      [user.tenantId, user.userId, action, resourceId, JSON.stringify(after), reason ?? null, user.correlationId],
    );
  }

  async list(
    user: AuthUser,
    filters: { status?: string; channelType?: string; priority?: string; search?: string; limit?: number; offset?: number },
  ) {
    const limit = Math.min(Math.max(Number(filters.limit ?? 25), 1), 100);
    const offset = Math.max(Number(filters.offset ?? 0), 0);

    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const params: unknown[] = [];
        const where: string[] = [];

        if (filters.status) {
          params.push(filters.status);
          where.push(`cv.status::text = $${params.length}`);
        }
        if (filters.channelType) {
          params.push(filters.channelType);
          where.push(`cv.channel_type::text = $${params.length}`);
        }
        if (filters.priority) {
          params.push(filters.priority);
          where.push(`cv.priority::text = $${params.length}`);
        }
        if (filters.search) {
          params.push(`%${filters.search}%`);
          where.push(`(c.full_name ILIKE $${params.length} OR cv.detected_intent ILIKE $${params.length})`);
        }
        const scope = agentScopeSql(user, 'cv', params.length + 1);
        if (scope) {
          params.push(user.userId);
          where.push(scope);
        }

        const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
        const countRes = await client.query<{ total: string }>(
          `SELECT count(*) AS total
           FROM conversation.conversations cv
           JOIN crm.contacts c ON c.tenant_id = cv.tenant_id AND c.id = cv.contact_id
           ${whereSql}`,
          params,
        );

        params.push(limit, offset);
        const listRes = await client.query(
          `SELECT
             cv.id, cv.tenant_id, cv.contact_id, c.full_name AS contact_name, c.external_customer_id,
             cv.channel_type, cv.status, cv.priority, cv.queue_id, q.name AS queue_name,
             cv.assigned_user_id, u.full_name AS assigned_agent_name,
             cv.detected_intent, cv.intent_complexity, cv.is_bot_handled, cv.had_human_handoff,
             cv.sla_target_sec, cv.sla_met, cv.wait_duration_sec, cv.talk_duration_sec, cv.acw_duration_sec,
             cv.started_at, cv.last_message_at,
             (SELECT count(*) FROM cases.work_items wi
              WHERE wi.tenant_id = cv.tenant_id AND wi.conversation_id = cv.id
                AND wi.status NOT IN ('RESOLVED','CLOSED','CANCELLED')
                AND (wi.is_blocking_closure = true OR wi.priority = 'CRITICAL'))::int AS blocking_work_items
           FROM conversation.conversations cv
           JOIN crm.contacts c ON c.tenant_id = cv.tenant_id AND c.id = cv.contact_id
           LEFT JOIN workforce.queues q ON q.tenant_id = cv.tenant_id AND q.id = cv.queue_id
           LEFT JOIN iam.users u ON u.id = cv.assigned_user_id
           ${whereSql}
           ORDER BY cv.started_at DESC
           LIMIT $${params.length - 1} OFFSET $${params.length}`,
          params,
        );

        return {
          items: listRes.rows,
          total: Number(countRes.rows[0]?.total ?? 0),
          limit,
          offset,
        };
      },
    );
  }

  async getById(user: AuthUser, id: string) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const convRes = await client.query(
          `SELECT
             cv.*, c.full_name AS contact_name, c.organization_name, c.preferred_channel,
             q.name AS queue_name, u.full_name AS assigned_agent_name
           FROM conversation.conversations cv
           JOIN crm.contacts c ON c.tenant_id = cv.tenant_id AND c.id = cv.contact_id
           LEFT JOIN workforce.queues q ON q.tenant_id = cv.tenant_id AND q.id = cv.queue_id
           LEFT JOIN iam.users u ON u.id = cv.assigned_user_id
           WHERE cv.id = $1 ${agentScopeSql(user, 'cv', 2) ? `AND ${agentScopeSql(user, 'cv', 2)}` : ''}`,
          agentScopeSql(user, 'cv', 2) ? [id, user.userId] : [id],
        );
        if (!convRes.rows[0]) {
          throw new NotFoundException(`Conversación ${id} no encontrada en este tenant`);
        }
        await recordSensitiveRead(client, user, 'CONVERSATION_VIEWED', 'conversation.conversations', id);

        const messages = await client.query(
          `SELECT id, direction, sender_type, content_type, body_text, sent_at, ai_interaction_id
           FROM conversation.messages WHERE conversation_id = $1 ORDER BY sent_at ASC LIMIT 100`,
          [id],
        );
        const aiInteractions = await client.query(
          `SELECT ai.id, ai.intent, ai.risk_level, ai.automation_level, ai.proposed_action,
                  ai.answer_draft, ai.final_sent_text, ai.groundedness_score, ai.auto_sent,
                  ai.abstained, ai.human_approval_required, ai.approved_by_user_id, ai.created_at,
                  ai.block_reasons, ai.engine_mode, ai.telemetry_status, ai.data_origin, ai.prompt_injection_detected,
                  COALESCE(json_agg(json_build_object(
                    'id', sc.id, 'documentId', sc.document_id, 'documentVersionId', sc.document_version_id,
                    'sectionLocator', sc.section_locator, 'pageLocator', sc.page_or_sheet_locator,
                    'snippet', sc.supporting_snippet, 'retrievalScore', sc.retrieval_score,
                    'groundingVerified', sc.grounding_verified,
                    'documentTitle', sc.document_title, 'versionNumber', sc.version_number,
                    'locatorText', sc.locator->>'text', 'snippetVerification', sc.snippet_verification
                  ) ORDER BY sc.citation_rank) FILTER (WHERE sc.id IS NOT NULL), '[]'::json) AS citations
           FROM ai.ai_interactions ai
           LEFT JOIN ai.ai_source_citations sc ON sc.tenant_id = ai.tenant_id AND sc.ai_interaction_id = ai.id
           WHERE ai.conversation_id = $1
           GROUP BY ai.tenant_id, ai.id
           ORDER BY ai.created_at DESC`,
          [id],
        );
        const workItems = await client.query(
          `SELECT id, title, process_area, priority, is_blocking_closure, status, due_at
           FROM cases.work_items WHERE conversation_id = $1 ORDER BY created_at DESC`,
          [id],
        );
        const acw = await client.query(
          `SELECT id, ai_draft_summary, human_final_summary, suggested_disposition, final_disposition, approval_status, acw_duration_sec
           FROM ai.acw_records WHERE conversation_id = $1 LIMIT 1`,
          [id],
        );
        const sentiment = await client.query(
          `SELECT id, modality, sentiment_label, sentiment_score, frustration_score, urgency_score, escalation_risk_score, evidence_excerpt, detected_at
           FROM qa.sentiment_events WHERE conversation_id = $1 ORDER BY detected_at DESC LIMIT 10`,
          [id],
        );
        const transcripts = await client.query(
          `SELECT id, asr_provider, full_text, avg_confidence, created_at
           FROM conversation.call_transcripts WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 5`,
          [id],
        );

        return {
          conversation: convRes.rows[0],
          messages: messages.rows,
          aiInteractions: aiInteractions.rows,
          workItems: workItems.rows,
          acw: acw.rows[0] ?? null,
          sentimentEvents: sentiment.rows,
          transcripts: transcripts.rows,
        };
      },
    );
  }

  async sendMessage(user: AuthUser, conversationId: string, body: z.infer<typeof messageSchema>) {
    const result = await this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        await this.assertCanHandle(client, user, conversationId);
        const conv = await client.query<{ channel_account_id: string; channel_type: string }>(
          `SELECT channel_account_id, channel_type::text FROM conversation.conversations WHERE id = $1`,
          [conversationId],
        );
        if (!conv.rows[0]) {
          throw new NotFoundException(`Conversación ${conversationId} no encontrada`);
        }

        const direction = body.contentType === 'INTERNAL_NOTE' ? 'INTERNAL' : 'OUTBOUND';
        if (body.template && direction !== 'OUTBOUND') throw new BadRequestException('Una nota interna no lleva plantilla');
        const inserted = await client.query(
          `INSERT INTO conversation.messages (
             tenant_id, conversation_id, channel_account_id, channel_type, direction,
             sender_type, sender_user_id, content_type, body_text, body_structured, correlation_id
           ) VALUES ($1, $2, $3, $4::channel.channel_type, $5::channel.message_direction, 'HUMAN_AGENT', $6, $7, $8, $9::jsonb, $10)
           RETURNING id, direction, sender_type, content_type, body_text, sent_at, created_at, created_at::text AS created_at_exact`,
          [
            user.tenantId,
            conversationId,
            conv.rows[0].channel_account_id,
            conv.rows[0].channel_type,
            direction,
            user.userId,
            body.template ? 'TEMPLATE' : body.contentType,
            body.bodyText,
            body.template ? JSON.stringify({ template: body.template }) : null,
            user.correlationId,
          ],
        );
        // Fase 8: la entrega al cliente es un registro aparte con estado y motivo (nunca se envía si la política bloquea)
        const delivery = direction === 'OUTBOUND'
          ? await enqueueOutboundDelivery(client, { tenantId: user.tenantId, correlationId: user.correlationId }, {
              messageId: inserted.rows[0].id, messageCreatedAt: inserted.rows[0].created_at_exact, conversationId, template: body.template ?? null,
            })
          : null;

        await client.query(
          `UPDATE conversation.conversations SET last_message_at = now(), first_response_at = COALESCE(first_response_at, now()) WHERE id = $1`,
          [conversationId],
        );

        await client.query(
          `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
           VALUES ($1, 'USER', $2, 'MESSAGE_SENT', 'conversation.messages', $3, $4::jsonb, $5)`,
          [
            user.tenantId,
            user.userId,
            inserted.rows[0].id,
            JSON.stringify({ conversationId, contentType: body.contentType, direction, deliveryStatus: delivery?.status ?? null, blockReason: delivery?.blockReason ?? null }),
            user.correlationId,
          ],
        );

        // created_at_exact: marca con microsegundos para la FK compuesta; no se expone
        const { created_at_exact: _exact, ...row } = inserted.rows[0];
        return {
          ...row,
          delivery: delivery ? { id: delivery.deliveryId, status: delivery.status, blockReason: delivery.blockReason, adapterKind: delivery.adapterKind } : null,
          webchatSessionId: delivery?.status === 'SENT' ? delivery.webchatSessionId : null,
        };
      },
    );

    const { webchatSessionId, ...message } = result;
    await this.realtime.emitConversationEvent(user.tenantId, conversationId, 'message.created', {
      message,
    });
    // Chat web: el widget conectado lo recibe al instante; si no, lo obtiene por sondeo
    if (webchatSessionId) {
      this.webchat.emitToSession(webchatSessionId, 'message', { id: message.id, text: message.body_text, sentAt: message.sent_at, direction: 'OUTBOUND' });
    }
    return message;
  }

  async assign(user: AuthUser, conversationId: string, body: z.infer<typeof assignSchema>) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const member = await client.query(
          `SELECT 1 FROM iam.user_tenant_memberships WHERE user_id = $1 AND membership_status = 'ACTIVE'`,
          [body.assignedUserId],
        );
        if (!member.rows[0]) throw new BadRequestException('El asesor destino no pertenece a esta organización o no está activo');
        const res = await client.query(
          `UPDATE conversation.conversations
           SET assigned_user_id = $2,
               queue_id = COALESCE($3, queue_id),
               status = CASE WHEN status IN ('NEW','CLASSIFYING','WAITING_HUMAN','QUEUED','TRANSFERRED','REOPENED') THEN 'ASSIGNED' ELSE status END
           WHERE id = $1
           RETURNING id, status, assigned_user_id, queue_id, assigned_at`,
          [conversationId, body.assignedUserId, body.queueId ?? null],
        );
        if (!res.rows[0]) throw new NotFoundException(`Conversación ${conversationId} no encontrada`);
        await this.audit(client, user, 'CONVERSATION_MANUAL_ASSIGNMENT', conversationId, { ...body });
        await enqueueDomainEvent(client, user.tenantId, 'ConversationAssigned', conversationId, {
          conversationId, assignedUserId: body.assignedUserId, queueId: res.rows[0].queue_id ?? null, source: 'MANUAL', actorId: user.userId,
        });
        return res.rows[0];
      },
    );
  }

  async transfer(user: AuthUser, conversationId: string, body: z.infer<typeof transferSchema>) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        await this.assertCanHandle(client, user, conversationId);
        if (!body.toQueueId && !body.toUserId) {
          throw new BadRequestException('Indica la cola o el asesor que recibirá la conversación');
        }
        if (body.toUserId) {
          const member = await client.query(
            `SELECT 1 FROM iam.user_tenant_memberships WHERE user_id = $1 AND membership_status = 'ACTIVE'`,
            [body.toUserId],
          );
          if (!member.rows[0]) throw new BadRequestException('El asesor destino no pertenece a esta organización');
        }
        const updated = await client.query(
          `UPDATE conversation.conversations
           SET status = 'TRANSFERRED',
               context_summary = $4,
               queue_id = COALESCE($2, queue_id),
               assigned_user_id = COALESCE($3, assigned_user_id),
               had_human_handoff = true
           WHERE id = $1
           RETURNING id, status, queue_id, assigned_user_id, transfer_count, context_summary`,
          [conversationId, body.toQueueId ?? null, body.toUserId ?? null, body.handoffContextSummary],
        );
        if (!updated.rows[0]) throw new NotFoundException(`Conversación ${conversationId} no encontrada`);

        await client.query(
          `INSERT INTO conversation.conversation_transfers (
             tenant_id, conversation_id, from_user_id, to_user_id, to_queue_id,
             transfer_type, reason_code, handoff_context_summary
           ) VALUES ($1, $2, $3, $4, $5, 'WARM_TRANSFER', $6, $7)`,
          [
            user.tenantId,
            conversationId,
            user.userId,
            body.toUserId ?? null,
            body.toQueueId ?? null,
            body.reasonCode,
            body.handoffContextSummary,
          ],
        );
        await this.audit(client, user, 'CONVERSATION_TRANSFERRED', conversationId, {
          toQueueId: body.toQueueId ?? null,
          toUserId: body.toUserId ?? null,
          reasonCode: body.reasonCode,
        });
        await enqueueDomainEvent(client, user.tenantId, 'ConversationTransferred', conversationId, {
          conversationId, toUserId: body.toUserId ?? null, toQueueId: body.toQueueId ?? null, reasonCode: body.reasonCode, actorId: user.userId,
        });
        return updated.rows[0];
      },
    );
  }

  async updateStatus(user: AuthUser, conversationId: string, targetStatus: 'CLOSED' | 'REOPENED' | 'RESOLVED') {
    const res = await this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        await this.assertCanHandle(client, user, conversationId);
        const updated = await client.query(
          `UPDATE conversation.conversations
           SET status = $2::conversation.conversation_status
           WHERE id = $1
           RETURNING id, status, resolved_at, closed_at, reopened_count`,
          [conversationId, targetStatus],
        );
        if (!updated.rows[0]) throw new NotFoundException(`Conversación ${conversationId} no encontrada`);
        await this.audit(client, user, `CONVERSATION_${targetStatus}`, conversationId, { status: targetStatus });
        return updated.rows[0];
      },
    );

    await this.realtime.emitConversationEvent(user.tenantId, conversationId, 'conversation.updated', {
      status: res.status,
    });
    return res;
  }
}

@ApiTags('Conversations & Messages')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1/conversations')
export class ConversationsController {
  constructor(@Inject(ConversationsService) private readonly service: ConversationsService) {}

  @Get()
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE, PERMISSIONS.CONVERSATION_MONITOR)
  @ApiOperation({ summary: 'Bandeja omnicanal paginada y filtrada por tenant (RLS)' })
  list(
    @CurrentUser() user: AuthUser,
    @Query('status') status?: string,
    @Query('channelType') channelType?: string,
    @Query('priority') priority?: string,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.service.list(user, {
      status,
      channelType,
      priority,
      search,
      limit: limit ? Number(limit) : undefined,
      offset: offset ? Number(offset) : undefined,
    });
  }

  @Get(':id')
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE, PERMISSIONS.CONVERSATION_MONITOR)
  @ApiOperation({ summary: 'Detalle completo de conversación, timeline, citas IA, ACW y bloqueos' })
  getById(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.getById(user, id);
  }

  @Get(':id/timeline')
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE, PERMISSIONS.CONVERSATION_MONITOR)
  getTimeline(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.getById(user, id).then((r) => ({ messages: r.messages, transcripts: r.transcripts }));
  }

  @Post(':id/messages')
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE)
  @ApiOperation({ summary: 'Envía mensaje o nota interna en la conversación (tabla particionada + auditoría)' })
  sendMessage(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    const parsed = messageSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.sendMessage(user, id, parsed.data);
  }

  @Post(':id/assign')
  @RequirePermissions(PERMISSIONS.ROUTING_OVERRIDE)
  @ApiOperation({ summary: 'Asignación manual por supervisor (override auditado)' })
  assign(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    const parsed = assignSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.assign(user, id, parsed.data);
  }

  @Post(':id/transfer')
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE)
  transfer(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    const parsed = transferSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.transfer(user, id, parsed.data);
  }

  @Post(':id/resolve')
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE)
  resolve(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.updateStatus(user, id, 'RESOLVED');
  }

  @Post(':id/close')
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE)
  @ApiOperation({ summary: 'Cierra conversación validando máquina de estados y ausencia de work items bloqueantes' })
  close(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.updateStatus(user, id, 'CLOSED');
  }

  @Post(':id/reopen')
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE)
  reopen(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.updateStatus(user, id, 'REOPENED');
  }
}

@Module({
  controllers: [ConversationsController],
  providers: [ConversationsService],
  exports: [ConversationsService],
})
export class ConversationsModule {}
