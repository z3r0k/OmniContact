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
import { evaluateCandidates, loadConversationForRouting, loadPublishedPolicy, loadQueue } from '../../routing/candidates';
import { DEFAULT_HARD_RULES, overrideBlockers } from '../../routing/hard-rules';
import { setAssignmentSource } from '../../routing/assignment-source';

const messageSchema = z.object({
  bodyText: z.string().min(1).max(4000),
  contentType: z.enum(['TEXT', 'MARKDOWN', 'INTERNAL_NOTE']).default('TEXT'),
  /** Fase 8: plantilla aprobada por el proveedor (WhatsApp fuera de la ventana de 24 h). */
  template: z.object({
    name: z.string().min(1).max(200),
    language: z.string().min(2).max(20),
    parameters: z.array(z.string().max(1000)).max(20).default([]),
  }).optional(),
  /** F13-14: sugerencia de IA en la que se basó la persona. Quien envía sigue siendo la persona. */
  aiInteractionId: z.string().uuid().optional(),
});

const MESSAGE_PAGE = 100;
const messageCursorSchema = z.tuple([z.string().regex(/^\d{1,16}$/), z.string().uuid()]);
type MessageCursor = z.infer<typeof messageCursorSchema>;

function parseMessageCursor(raw: unknown): MessageCursor {
  try {
    return messageCursorSchema.parse(JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8')));
  } catch {
    throw new BadRequestException('El cursor de mensajes no es válido');
  }
}

/**
 * Selecciona los mensajes MÁS RECIENTES y los devuelve en orden cronológico (F13-03).
 * Si hay anteriores, `before` permite pedirlos. El cursor lleva la marca en microsegundos (un Date de JS
 * los pierde) y desempata por id, para no saltar ni repetir mensajes con la misma marca.
 */
async function loadMessagePage(client: PoolClient, conversationId: string, before: MessageCursor | null) {
  const r = await client.query<{ id: string; sent_at_us: string }>(
    `SELECT m.id, m.direction, m.sender_type, m.content_type, m.body_text, m.sent_at, m.ai_interaction_id,
            od.status AS delivery_status, CASE WHEN od.status = 'BLOCKED' THEN od.block_reason ELSE od.last_error_code END AS delivery_reason,
            (extract(epoch FROM m.sent_at) * 1000000)::bigint::text AS sent_at_us
       FROM conversation.messages m
       LEFT JOIN channel.outbound_deliveries od ON od.tenant_id = m.tenant_id AND od.message_id = m.id
      WHERE m.conversation_id = $1 ${before ? `AND (m.sent_at, m.id) < (timestamptz 'epoch' + $3::bigint * interval '1 microsecond', $4::uuid)` : ''}
      ORDER BY m.sent_at DESC, m.id DESC LIMIT $2`,
    [conversationId, MESSAGE_PAGE + 1, ...(before ?? [])],
  );
  const hasMore = r.rows.length > MESSAGE_PAGE;
  const rows = r.rows.slice(0, MESSAGE_PAGE).reverse();
  const items = rows.map(({ sent_at_us: _us, ...m }) => m);
  return {
    items,
    page: { hasMore, before: hasMore ? Buffer.from(JSON.stringify([rows[0].sent_at_us, rows[0].id])).toString('base64url') : null },
  };
}

const assignSchema = z.object({
  assignedUserId: z.string().uuid(),
  queueId: z.string().uuid().optional(),
  /** Fase 9: la asignación manual es un override del enrutamiento → motivo obligatorio y auditado. */
  reason: z.string().trim().min(5).max(500),
});

const transferSchema = z.object({
  toQueueId: z.string().uuid().optional(),
  toUserId: z.string().uuid().optional(),
  reasonCode: z.string().min(2).default('SPECIALIST_ESCALATION'),
  handoffContextSummary: z.string().min(5),
  /** Fase 9: notas del asesor para quien recibe (opcionales, máx. 1000). */
  handoffNotes: z.string().max(1000).optional(),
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
    filters: { status?: string; channelType?: string; priority?: string; search?: string; queueId?: string; sla?: string; limit?: number; offset?: number },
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
        if (filters.queueId) {
          if (!/^[0-9a-f-]{36}$/i.test(filters.queueId)) throw new BadRequestException('queueId inválido');
          params.push(filters.queueId);
          where.push(`cv.queue_id = $${params.length}`);
        }
        if (filters.sla) {
          // Fase 9: SLA de espera = segundos desde que entró a cola (o inició) frente a sla_target_sec
          const waited = `extract(epoch FROM now() - COALESCE(cv.queued_at, cv.started_at))`;
          const open = `cv.status IN ('NEW','CLASSIFYING','BOT_ACTIVE','WAITING_HUMAN','QUEUED','TRANSFERRED','REOPENED')`;
          const cond: Record<string, string> = {
            BREACHED: `(cv.sla_met = false OR (${open} AND cv.sla_target_sec IS NOT NULL AND ${waited} > cv.sla_target_sec))`,
            AT_RISK: `(${open} AND cv.sla_target_sec IS NOT NULL AND ${waited} BETWEEN cv.sla_target_sec * 0.8 AND cv.sla_target_sec)`,
            OK: `(cv.sla_met IS DISTINCT FROM false AND NOT (${open} AND cv.sla_target_sec IS NOT NULL AND ${waited} >= cv.sla_target_sec * 0.8))`,
          };
          if (!cond[filters.sla]) throw new BadRequestException('sla debe ser BREACHED, AT_RISK u OK');
          where.push(cond[filters.sla]);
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
             cv.started_at, cv.last_message_at, cv.queued_at, cv.detected_language, cv.data_classification,
             GREATEST(0, extract(epoch FROM now() - COALESCE(cv.queued_at, cv.started_at)))::int AS waited_sec,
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

        const messages = await loadMessagePage(client, id, null);
        const aiInteractions = await client.query(
          `SELECT ai.id, ai.intent, ai.risk_level, ai.automation_level, ai.proposed_action,
                  ai.answer_draft, ai.final_sent_text, ai.groundedness_score, ai.auto_sent,
                  ai.abstained, ai.human_approval_required, ai.approved_by_user_id, ai.rejected_by_user_id, ai.created_at,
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
          `SELECT id, ai_draft_summary, human_final_summary, suggested_disposition, final_disposition, approval_status, acw_duration_sec,
                  acw_duration_source, reason_code, sub_reason_code, product_code, outcome_code
           FROM ai.acw_records WHERE conversation_id = $1 LIMIT 1`,
          [id],
        );
        const sentiment = await client.query(
          // Fase 10: solo señales en modo ACTIVO (política aprobada); ni sombra ni datos de demostración
          `SELECT id, modality, sentiment_label, sentiment_score, frustration_score, urgency_score, escalation_risk_score, detected_at,
                  message_id, detector_version, signals, alert_id
           FROM qa.sentiment_events WHERE conversation_id = $1 AND mode = 'ACTIVE' AND data_origin = 'OPERATIONAL'
           ORDER BY detected_at DESC LIMIT 10`,
          [id],
        );
        const transcripts = await client.query(
          `SELECT id, asr_provider, full_text, avg_confidence, created_at
           FROM conversation.call_transcripts WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 5`,
          [id],
        );

        const handoffs = await client.query(
          `SELECT id, from_user_id, to_user_id, to_queue_id, transfer_type, reason_code, handoff_context_summary, handoff_context, transferred_at
           FROM conversation.conversation_transfers WHERE conversation_id = $1 ORDER BY transferred_at DESC LIMIT 10`,
          [id],
        );

        return {
          conversation: convRes.rows[0],
          handoffs: handoffs.rows,
          messages: messages.items,
          messagesPage: messages.page,
          aiInteractions: aiInteractions.rows,
          workItems: workItems.rows,
          acw: acw.rows[0] ?? null,
          sentimentEvents: sentiment.rows,
          transcripts: transcripts.rows,
        };
      },
    );
  }

  /** Mensajes anteriores a un cursor. Mismo alcance que el detalle y la misma auditoría de lectura. */
  async olderMessages(user: AuthUser, id: string, before: string) {
    const cursor = parseMessageCursor(before);
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const scope = agentScopeSql(user, 'cv', 2);
        const visible = await client.query(
          `SELECT 1 FROM conversation.conversations cv WHERE cv.id = $1 ${scope ? `AND ${scope}` : ''}`, scope ? [id, user.userId] : [id]);
        if (!visible.rows[0]) throw new NotFoundException(`Conversación ${id} no encontrada en este tenant`);
        await recordSensitiveRead(client, user, 'CONVERSATION_VIEWED', 'conversation.conversations', id);
        const r = await loadMessagePage(client, id, cursor);
        return { messages: r.items, messagesPage: r.page };
      },
    );
  }

  /** F13-14: la sugerencia debe ser de esta conversación y no estar bloqueada, sin evidencia ni descartada. */
  private async assertUsableSuggestion(client: PoolClient, conversationId: string, interactionId: string): Promise<void> {
    const r = await client.query<{ blocked: boolean; rejected: boolean }>(
      `SELECT (abstained OR prompt_injection_detected OR automation_level::text = 'LEVEL_D_BLOCKED') AS blocked,
              rejected_by_user_id IS NOT NULL AS rejected
         FROM ai.ai_interactions WHERE id = $1 AND conversation_id = $2`,
      [interactionId, conversationId],
    );
    if (!r.rows[0]) throw new NotFoundException('La sugerencia no existe en esta conversación');
    if (r.rows[0].blocked) throw new ConflictException('Esta sugerencia fue bloqueada; redacta una respuesta propia.');
    if (r.rows[0].rejected) throw new ConflictException('Esta sugerencia fue descartada; redacta una respuesta propia.');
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
        if (body.aiInteractionId) {
          if (direction !== 'OUTBOUND') throw new BadRequestException('Una nota interna no se enlaza con una sugerencia');
          await this.assertUsableSuggestion(client, conversationId, body.aiInteractionId);
        }
        const inserted = await client.query(
          `INSERT INTO conversation.messages (
             tenant_id, conversation_id, channel_account_id, channel_type, direction,
             sender_type, sender_user_id, content_type, body_text, body_structured, correlation_id, ai_interaction_id
           ) VALUES ($1, $2, $3, $4::channel.channel_type, $5::channel.message_direction, 'HUMAN_AGENT', $6, $7, $8, $9::jsonb, $10, $11)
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
            body.aiInteractionId ?? null,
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
            JSON.stringify({ conversationId, contentType: body.contentType, direction, deliveryStatus: delivery?.status ?? null, blockReason: delivery?.blockReason ?? null, aiInteractionId: body.aiInteractionId ?? null }),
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

  /**
   * Fase 9: la asignación manual pasa por las mismas reglas duras del motor. Disponibilidad y capacidad
   * pueden saltarse (con motivo auditado); permiso, idioma, habilitación, jurisdicción, canal, skills y
   * turno NO. Se serializa con el mismo candado por organización que el motor de enrutamiento.
   */
  async assign(user: AuthUser, conversationId: string, body: z.infer<typeof assignSchema>) {
    const res = await this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('routing:' || $1, 0))`, [user.tenantId]);
        const conv = await loadConversationForRouting(client, conversationId, true);
        if (['RESOLVED', 'CLOSED', 'ABANDONED'].includes(conv.status)) throw new ConflictException(`La conversación está ${conv.status}`);
        const queueId = body.queueId ?? conv.queue_id;
        const policy = await loadPublishedPolicy(client);
        const [target] = await evaluateCandidates(client, conv, queueId, policy?.config ?? DEFAULT_HARD_RULES, [body.assignedUserId]);
        if (!target || target.ruleResults.find((r) => r.rule === 'TENANT_MEMBERSHIP')?.outcome === 'FAIL') {
          throw new BadRequestException('El asesor destino no pertenece a esta organización o no está activo');
        }
        const blockers = overrideBlockers(target.ruleResults);
        if (blockers.length) {
          throw new BadRequestException(`No se puede asignar: el asesor no cumple reglas duras (${blockers.map((b) => b.detail).join(', ')})`);
        }
        const bypassed = target.ruleResults.filter((r) => r.outcome === 'FAIL').map((r) => r.detail);
        const previousAgentId = conv.assigned_user_id;
        await setAssignmentSource(client, body.assignedUserId === user.userId ? 'MANUAL_CLAIM' : 'SUPERVISOR_ASSIGN');
        const upd = await client.query(
          `UPDATE conversation.conversations
           SET assigned_user_id = $2,
               queue_id = COALESCE($3, queue_id),
               status = CASE WHEN status IN ('NEW','CLASSIFYING','WAITING_HUMAN','QUEUED','TRANSFERRED','REOPENED') THEN 'ASSIGNED' ELSE status END
           WHERE id = $1
           RETURNING id, status, assigned_user_id, queue_id, assigned_at`,
          [conversationId, body.assignedUserId, body.queueId ?? null],
        );
        await this.audit(client, user, 'CONVERSATION_MANUAL_ASSIGNMENT', conversationId, {
          assignedUserId: body.assignedUserId, queueId: upd.rows[0].queue_id ?? null, previousAgentId,
          policyVersionId: policy?.id ?? null, bypassedRules: bypassed,
        }, body.reason);
        await enqueueDomainEvent(client, user.tenantId, 'ConversationAssigned', conversationId, {
          conversationId, assignedUserId: body.assignedUserId, queueId: upd.rows[0].queue_id ?? null, source: 'MANUAL', actorId: user.userId,
        });
        return { ...upd.rows[0], previousAgentId, bypassedRules: bypassed };
      },
    );
    await this.emitReassignment(user.tenantId, conversationId, res.previousAgentId, res.assigned_user_id, 'MANUAL');
    return res;
  }

  /** Fase 9: el asesor nuevo y los supervisores lo ven; el anterior recibe `conversation.unassigned`. */
  private async emitReassignment(tenantId: string, conversationId: string, previous: string | null, next: string | null, source: string) {
    await this.realtime.emitConversationEvent(tenantId, conversationId, next ? 'conversation.assigned' : 'conversation.updated', {
      assignedUserId: next, source,
    });
    if (previous && previous !== next) {
      await this.realtime.emitToUser(tenantId, previous, 'conversation.unassigned', { conversationId, reason: source });
    }
  }

  /**
   * Fase 9: traspaso con contexto estructurado (referencias, no copias: quien recibe abre las fuentes
   * con sus propios permisos). Si se transfiere a un asesor, se validan las reglas duras no saltables.
   */
  async transfer(user: AuthUser, conversationId: string, body: z.infer<typeof transferSchema>) {
    const res = await this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        await this.assertCanHandle(client, user, conversationId);
        if (!body.toQueueId && !body.toUserId) {
          throw new BadRequestException('Indica la cola o el asesor que recibirá la conversación');
        }
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('routing:' || $1, 0))`, [user.tenantId]);
        const conv = await loadConversationForRouting(client, conversationId, true);
        if (['RESOLVED', 'CLOSED', 'ABANDONED'].includes(conv.status)) throw new ConflictException(`La conversación está ${conv.status}`);
        const targetQueue = body.toQueueId ?? conv.queue_id;
        // F13-08: con el candado de enrutamiento tomado, nadie deja conversaciones en una cola que se está desactivando
        if (body.toQueueId) await loadQueue(client, body.toQueueId, conv.channel_type);
        let targetWarnings: string[] = [];
        if (body.toUserId) {
          const policy = await loadPublishedPolicy(client);
          const [target] = await evaluateCandidates(client, conv, targetQueue, policy?.config ?? DEFAULT_HARD_RULES, [body.toUserId]);
          if (!target || target.ruleResults.find((r) => r.rule === 'TENANT_MEMBERSHIP')?.outcome === 'FAIL') {
            throw new BadRequestException('El asesor destino no pertenece a esta organización');
          }
          const blockers = overrideBlockers(target.ruleResults);
          if (blockers.length) {
            throw new BadRequestException(`No se puede transferir: el asesor no cumple reglas duras (${blockers.map((b) => b.detail).join(', ')})`);
          }
          // Disponibilidad/capacidad no bloquean un traspaso dirigido, pero quedan visibles para quien lo recibe
          targetWarnings = target.ruleResults.filter((r) => r.outcome === 'FAIL').map((r) => r.detail);
        }
        const handoff = await this.buildHandoffContext(client, conversationId, user, body, targetWarnings);

        const updated = await client.query(
          `UPDATE conversation.conversations
           SET status = 'TRANSFERRED',
               context_summary = $4,
               queue_id = COALESCE($2, queue_id),
               assigned_user_id = $3,
               had_human_handoff = true
           WHERE id = $1
           RETURNING id, status, queue_id, assigned_user_id, transfer_count, context_summary`,
          // A una cola: queda sin asignar para que el motor (o un supervisor) la tome; a un asesor: directo
          [conversationId, body.toQueueId ?? null, body.toUserId ?? null, body.handoffContextSummary],
        );

        const tr = await client.query<{ id: string }>(
          `INSERT INTO conversation.conversation_transfers (
             tenant_id, conversation_id, from_user_id, from_queue_id, to_user_id, to_queue_id,
             transfer_type, reason_code, handoff_context_summary, handoff_context
           ) VALUES ($1, $2, $3, $9, $4, $5, 'WARM_TRANSFER', $6, $7, $8::jsonb) RETURNING id`,
          [
            user.tenantId, conversationId, user.userId, body.toUserId ?? null, body.toQueueId ?? null,
            body.reasonCode, body.handoffContextSummary, JSON.stringify(handoff), conv.queue_id,
          ],
        );
        await this.audit(client, user, 'CONVERSATION_TRANSFERRED', conversationId, {
          transferId: tr.rows[0].id,
          toQueueId: body.toQueueId ?? null,
          toUserId: body.toUserId ?? null,
          previousAgentId: conv.assigned_user_id,
          reasonCode: body.reasonCode,
          targetWarnings,
        });
        await enqueueDomainEvent(client, user.tenantId, 'ConversationTransferred', conversationId, {
          conversationId, toUserId: body.toUserId ?? null, toQueueId: body.toQueueId ?? null, reasonCode: body.reasonCode, actorId: user.userId,
        });
        return { ...updated.rows[0], transferId: tr.rows[0].id, previousAgentId: conv.assigned_user_id, targetWarnings, handoffContext: handoff };
      },
    );
    await this.emitReassignment(user.tenantId, conversationId, res.previousAgentId, res.assigned_user_id, 'TRANSFER');
    return res;
  }

  /** Instantánea del traspaso: solo identificadores, códigos y conteos; sin texto del cliente ni PII. */
  private async buildHandoffContext(
    client: PoolClient,
    conversationId: string,
    user: AuthUser,
    body: z.infer<typeof transferSchema>,
    targetWarnings: string[],
  ) {
    const r = await client.query(
      `SELECT cv.detected_intent, cv.detected_language, cv.data_classification::text AS data_classification,
              cv.priority::text AS priority, cv.channel_type::text AS channel_type, cv.contact_id,
              (SELECT json_agg(x) FROM (
                 SELECT cr.consent_purpose, cr.channel_type::text AS channel_type, cr.status::text AS status
                   FROM crm.consent_records cr WHERE cr.contact_id = cv.contact_id
                  ORDER BY cr.created_at DESC LIMIT 10) x) AS consents,
              (SELECT json_agg(x) FROM (
                 SELECT ai.id AS "aiInteractionId", ai.intent, ai.risk_level::text AS "riskLevel", ai.abstained,
                        (SELECT array_agg(sc.document_version_id) FROM ai.ai_source_citations sc
                          WHERE sc.tenant_id = ai.tenant_id AND sc.ai_interaction_id = ai.id) AS "documentVersionIds"
                   FROM ai.ai_interactions ai WHERE ai.conversation_id = cv.id
                  ORDER BY ai.created_at DESC LIMIT 3) x) AS ai_refs,
              (SELECT json_agg(x) FROM (
                 SELECT wi.id, wi.status::text AS status, wi.priority::text AS priority, wi.is_blocking_closure AS "isBlocking"
                   FROM cases.work_items wi WHERE wi.conversation_id = cv.id
                    AND wi.status NOT IN ('RESOLVED','CLOSED','CANCELLED')) x) AS open_work_items,
              (SELECT se.sentiment_label::text FROM qa.sentiment_events se WHERE se.conversation_id = cv.id
                  AND se.mode = 'ACTIVE' AND se.data_origin = 'OPERATIONAL'
                ORDER BY se.detected_at DESC LIMIT 1) AS last_sentiment,
              (SELECT count(*) FROM conversation.call_transcripts t WHERE t.conversation_id = cv.id)::int AS transcripts,
              (SELECT count(*) FROM conversation.messages m WHERE m.conversation_id = cv.id)::int AS messages,
              (SELECT rd.id FROM routing.routing_decisions rd WHERE rd.conversation_id = cv.id AND rd.is_shadow_evaluation = false
                ORDER BY rd.decided_at DESC LIMIT 1) AS last_routing_decision_id
         FROM conversation.conversations cv WHERE cv.id = $1`,
      [conversationId],
    );
    const x = r.rows[0];
    return {
      schemaVersion: 1,
      capturedAt: new Date().toISOString(),
      fromUserId: user.userId,
      reasonCode: body.reasonCode,
      summary: body.handoffContextSummary,
      notes: body.handoffNotes ?? null,
      intent: x.detected_intent ?? null,
      language: x.detected_language ?? null,
      dataClassification: x.data_classification ?? null,
      priority: x.priority,
      channelType: x.channel_type,
      lastSentiment: x.last_sentiment ?? null,
      consents: x.consents ?? [],
      aiInteractionRefs: x.ai_refs ?? [],
      openWorkItems: x.open_work_items ?? [],
      transcriptAvailable: x.transcripts > 0,
      messageCount: x.messages,
      lastRoutingDecisionId: x.last_routing_decision_id ?? null,
      targetWarnings,
    };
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
    @Query('queueId') queueId?: string,
    @Query('sla') sla?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.service.list(user, {
      status,
      channelType,
      priority,
      search,
      queueId,
      sla,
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

  @Get(':id/messages')
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE, PERMISSIONS.CONVERSATION_MONITOR)
  @ApiOperation({ summary: 'Página de mensajes anteriores a un cursor (messagesPage.before)' })
  olderMessages(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query('before') before: string) {
    return this.service.olderMessages(user, id, before);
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
