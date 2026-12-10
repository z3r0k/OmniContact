import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { AuthUser } from '../../auth/auth.types';
import { caseScopeSql, isRestrictedToAssigned } from '../../auth/record-scope';
import {
  CaseForRoute, CaseRoute, composeCaseMessage, ensureCaseEmailConversation, maskRecipient, resolveCaseRoute, RoutePreference,
} from '../../channels/case-route';
import { ADAPTERS } from '../../channels/delivery-worker';
import { enqueueOutboundDelivery, loadSendFacts } from '../../channels/outbound-queue';
import { recordSensitiveRead } from '../../common/access-audit';
import { DatabaseService } from '../../database/database.service';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { WebchatGateway } from '../../realtime/webchat.gateway';

/**
 * F13-07 — Respuesta al cliente de un caso PQRS: una persona la propone, OTRA la revisa y solo entonces se
 * envía, por el mismo sistema de entregas que los canales (reintentos, sin duplicados, callbacks). Nunca hay
 * envío automático. El estado que muestra el caso es el de la entrega real: lo copia la base
 * (channel.sync_case_communication), no esta clase.
 */
export const proposeResponseSchema = z.object({
  kind: z.enum(['RESPONSE', 'INFO_REQUEST']).default('RESPONSE'),
  subject: z.string().trim().min(3).max(300).regex(/^[^\r\n]*$/, 'El asunto va en una sola línea'),
  body: z.string().trim().min(2).max(20_000),
  route: z.enum(['CASE_CHANNEL', 'VERIFIED_EMAIL']).default('CASE_CHANNEL'),
});
export const approveResponseSchema = z.object({
  /** Huella de lo que la persona tiene delante: no se aprueba un texto distinto del leído. */
  contentSha256: z.string().regex(/^[0-9a-f]{64}$/),
  note: z.string().trim().max(500).optional(),
});
export const returnResponseSchema = z.object({ note: z.string().trim().min(5, 'Indique qué debe corregirse (mínimo 5 caracteres)').max(500) });
export const retryResponseSchema = z.object({
  acceptDuplicateRisk: z.boolean().default(false),
  route: z.enum(['CASE_CHANNEL', 'VERIFIED_EMAIL']).optional(),
});

interface ResponseRow {
  id: string; case_id: string; kind: string; subject: string; body_text: string; content_sha256: string;
  route_preference: RoutePreference; status: string; created_by_user_id: string;
}
interface Dispatched { communicationId: string; status: string; reason: string | null; liveMessage: { conversationId: string; message: Record<string, unknown>; webchatSessionId: string | null } | null }

const sha256 = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');
const RETRYABLE = ['FAILED', 'BLOCKED', 'UNCONFIRMED'];

@Injectable()
export class CaseResponsesService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(RealtimeGateway) private readonly realtime: RealtimeGateway,
    @Inject(WebchatGateway) private readonly webchat: WebchatGateway,
  ) {}

  private tx<T>(user: AuthUser, fn: (c: PoolClient) => Promise<T>) {
    return this.db.withTenantTx({ tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId }, fn);
  }

  private audit(client: PoolClient, user: AuthUser, action: string, responseId: string, after: Record<string, unknown>, reason?: string) {
    return client.query(
      `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, correlation_id)
       VALUES ($1, 'USER', $2, $3, 'cases.case_responses', $4, $5::jsonb, $6, $7)`,
      [user.tenantId, user.userId, action, responseId, JSON.stringify(after), reason ?? null, user.correlationId]);
  }

  private async loadCase(client: PoolClient, user: AuthUser, id: string): Promise<CaseForRoute & { status: string }> {
    const restricted = isRestrictedToAssigned(user);
    const r = await client.query<CaseForRoute & { status: string }>(
      `SELECT pc.id, pc.contact_id, pc.case_number, pc.origin_conversation_id, pc.status::text FROM cases.pqrs_cases pc
        WHERE pc.id = $1 ${restricted ? `AND ${caseScopeSql('pc', 2)}` : ''}`,
      restricted ? [id, user.userId] : [id]);
    if (!r.rows[0]) throw new NotFoundException(`Caso PQRS ${id} no encontrado o fuera de tu alcance`);
    return r.rows[0];
  }

  /** Bloquea la respuesta: dos aprobaciones o reintentos a la vez producen un solo envío. */
  private async lockResponse(client: PoolClient, caseId: string, id: string): Promise<ResponseRow> {
    const r = await client.query<ResponseRow>(
      `SELECT id, case_id, kind, subject, body_text, content_sha256, route_preference, status, created_by_user_id
         FROM cases.case_responses WHERE id = $1 AND case_id = $2 FOR UPDATE`, [id, caseId]);
    if (!r.rows[0]) throw new NotFoundException('Respuesta no encontrada');
    return r.rows[0];
  }

  private describe(c: CaseForRoute, route: CaseRoute, subject: string, body: string) {
    const pub = (o: CaseRoute['caseChannel']) => ({ route: o.route, channelType: o.channelType, usable: o.usable, reason: o.reason, recipient: o.recipientMasked });
    return {
      chosen: route.chosen ? pub(route.chosen) : null, blockReason: route.blockReason, fallbackFrom: route.fallbackFrom,
      caseChannel: pub(route.caseChannel), verifiedEmail: pub(route.verifiedEmail),
      message: composeCaseMessage(route.chosen?.channelType ?? null, c.case_number, subject, body),
    };
  }

  /** Vista previa: qué recibirá el cliente y por dónde. No guarda ni envía nada. */
  preview(user: AuthUser, caseId: string, b: z.infer<typeof proposeResponseSchema>) {
    return this.tx(user, async (client) => {
      const c = await this.loadCase(client, user, caseId);
      return this.describe(c, await resolveCaseRoute(client, c, b.route, b.subject, b.body), b.subject, b.body);
    });
  }

  async propose(user: AuthUser, caseId: string, b: z.infer<typeof proposeResponseSchema>) {
    return this.tx(user, async (client) => {
      const c = await this.loadCase(client, user, caseId);
      if (c.status === 'CANCELLED') throw new ConflictException('El caso está cancelado: no admite respuestas');
      const hash = sha256(`${b.subject}\n${b.body}`);
      const r = await client.query<{ id: string }>(
        `INSERT INTO cases.case_responses (tenant_id, case_id, kind, subject, body_text, content_sha256, route_preference, created_by_user_id, correlation_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (tenant_id, case_id) WHERE status = 'PENDING_REVIEW' DO NOTHING RETURNING id`,
        [user.tenantId, caseId, b.kind, b.subject, b.body, hash, b.route, user.userId, user.correlationId]);
      if (!r.rows[0]) throw new ConflictException({ message: 'Este caso ya tiene una respuesta en revisión', code: 'CASE_RESPONSE_PENDING' });
      await this.audit(client, user, 'PQRS_RESPONSE_PROPOSED', r.rows[0].id, { caseId, kind: b.kind, contentSha256: hash, route: b.route });
      return { id: r.rows[0].id, status: 'PENDING_REVIEW', contentSha256: hash };
    });
  }

  async approve(user: AuthUser, caseId: string, id: string, b: z.infer<typeof approveResponseSchema>) {
    const res = await this.tx(user, async (client) => {
      const c = await this.loadCase(client, user, caseId);
      const r = await this.lockResponse(client, caseId, id);
      this.assertPending(r);
      if (r.created_by_user_id === user.userId) {
        throw new ForbiddenException({ message: 'Quien redacta la respuesta no puede aprobarla: la revisa otra persona', code: 'CASE_RESPONSE_SAME_PERSON' });
      }
      if (b.contentSha256 !== r.content_sha256) throw new ConflictException('El texto que revisó no es el de esta respuesta: vuelva a cargarla');
      if (c.status === 'CANCELLED') throw new ConflictException('El caso está cancelado: no admite respuestas');
      await client.query(
        `UPDATE cases.case_responses SET status = 'APPROVED', reviewed_by_user_id = $2, reviewed_at = now(), review_note = $3 WHERE id = $1`,
        [id, user.userId, b.note ?? null]);
      const route = await resolveCaseRoute(client, c, r.route_preference, r.subject, r.body_text);
      const d = await this.dispatch(client, user, c, r, route);
      await this.audit(client, user, 'PQRS_RESPONSE_APPROVED', id, {
        caseId, authorId: r.created_by_user_id, contentSha256: r.content_sha256, communicationId: d.communicationId,
        channelType: route.chosen?.channelType ?? null, fallbackFrom: route.fallbackFrom, deliveryStatus: d.status, reason: d.reason,
      }, b.note);
      return d;
    });
    await this.announce(user, res);
    return { id, status: 'APPROVED', communicationId: res.communicationId, deliveryStatus: res.status, reason: res.reason };
  }

  giveBack(user: AuthUser, caseId: string, id: string, b: z.infer<typeof returnResponseSchema>) {
    return this.tx(user, async (client) => {
      await this.loadCase(client, user, caseId);
      const r = await this.lockResponse(client, caseId, id);
      this.assertPending(r);
      if (r.created_by_user_id === user.userId) throw new ForbiddenException('La revisión la hace otra persona; si la redactó usted, retírela');
      await client.query(
        `UPDATE cases.case_responses SET status = 'RETURNED', reviewed_by_user_id = $2, reviewed_at = now(), review_note = $3 WHERE id = $1`, [id, user.userId, b.note]);
      await this.audit(client, user, 'PQRS_RESPONSE_RETURNED', id, { caseId, authorId: r.created_by_user_id }, b.note);
      return { id, status: 'RETURNED' };
    });
  }

  withdraw(user: AuthUser, caseId: string, id: string) {
    return this.tx(user, async (client) => {
      await this.loadCase(client, user, caseId);
      const r = await this.lockResponse(client, caseId, id);
      this.assertPending(r);
      if (r.created_by_user_id !== user.userId) throw new ForbiddenException('Solo quien la redactó puede retirarla; para rechazarla, devuélvala con un motivo');
      await client.query(`UPDATE cases.case_responses SET status = 'WITHDRAWN' WHERE id = $1`, [id]);
      await this.audit(client, user, 'PQRS_RESPONSE_WITHDRAWN', id, { caseId });
      return { id, status: 'WITHDRAWN' };
    });
  }

  /** Reintento de una respuesta ya aprobada: mismo texto. Si cambia el canal, queda como comunicación nueva. */
  async retry(user: AuthUser, caseId: string, id: string, b: z.infer<typeof retryResponseSchema>) {
    const res = await this.tx(user, async (client) => {
      const c = await this.loadCase(client, user, caseId);
      const r = await this.lockResponse(client, caseId, id);
      if (r.status !== 'APPROVED') throw new ConflictException(`La respuesta está ${r.status}: solo se reintenta una aprobada`);
      const last = (await client.query<{ id: string; delivery_status: string; delivery_id: string | null; conversation_id: string | null; adapter_kind: string | null }>(
        `SELECT cc.id, cc.delivery_status, d.id AS delivery_id, d.conversation_id, d.adapter_kind
           FROM cases.case_communications cc LEFT JOIN channel.outbound_deliveries d ON d.case_communication_id = cc.id
          WHERE cc.case_response_id = $1 ORDER BY cc.created_at DESC LIMIT 1`, [id])).rows[0];
      if (!RETRYABLE.includes(last.delivery_status)) throw new ConflictException(`No se reintenta una respuesta en estado ${last.delivery_status}`);
      if (last.delivery_status === 'UNCONFIRMED' && !b.acceptDuplicateRisk) {
        throw new ConflictException({ message: 'No se sabe si el cliente ya la recibió: reintentar puede duplicarla. Confirme que acepta ese riesgo', code: 'DUPLICATE_RISK' });
      }
      const route = await resolveCaseRoute(client, c, b.route ?? r.route_preference, r.subject, r.body_text);
      if (!route.chosen) {
        throw new ConflictException({ message: `Sigue sin poder enviarse (${route.blockReason})`, code: 'CASE_RESPONSE_STILL_BLOCKED', extensions: { blockReason: route.blockReason } });
      }
      const conversationId = route.chosen.conversationId ?? await ensureCaseEmailConversation(client, user.tenantId, c, route.chosen.channelAccountId!);
      let d: Dispatched;
      if (last.delivery_id && last.conversation_id === conversationId && last.adapter_kind! in ADAPTERS) {
        const facts = await loadSendFacts(client, conversationId, null);
        await client.query(
          `UPDATE channel.outbound_deliveries SET status = 'QUEUED', block_reason = NULL, next_attempt_at = now(), locked_until = NULL,
                  recipient_ref = COALESCE($2, recipient_ref), max_attempts = LEAST(20, attempts + 3), updated_at = now() WHERE id = $1`,
          [last.delivery_id, facts.recipient]);
        d = { communicationId: last.id, status: 'QUEUED', reason: null, liveMessage: null };
      } else {
        d = await this.dispatch(client, user, c, r, route);
      }
      await this.audit(client, user, 'PQRS_RESPONSE_RETRY_REQUESTED', id, {
        caseId, from: last.delivery_status, previousCommunicationId: last.id, communicationId: d.communicationId,
        channelType: route.chosen.channelType, acceptDuplicateRisk: b.acceptDuplicateRisk, deliveryStatus: d.status,
      });
      return d;
    });
    await this.announce(user, res);
    return { id, communicationId: res.communicationId, deliveryStatus: res.status, reason: res.reason };
  }

  list(user: AuthUser, caseId: string) {
    return this.tx(user, async (client) => {
      const c = await this.loadCase(client, user, caseId);
      const rows = await client.query(
        `SELECT r.id, r.kind, r.subject, r.body_text, r.content_sha256, r.route_preference, r.status, r.created_at, r.created_by_user_id,
                a.full_name AS author_name, r.reviewed_at, rv.full_name AS reviewer_name, r.review_note
           FROM cases.case_responses r
           JOIN iam.users a ON a.id = r.created_by_user_id LEFT JOIN iam.users rv ON rv.id = r.reviewed_by_user_id
          WHERE r.case_id = $1 ORDER BY r.created_at DESC`, [caseId]);
      const sends = await client.query<{ case_response_id: string; recipient_ref: string | null; notification_result: string | null; delivery_status: string } & Record<string, unknown>>(
        `SELECT cc.case_response_id, cc.id, cc.channel_type::text, cc.delivery_status, cc.delivery_status_at, cc.notification_result,
                d.status AS raw_status, d.attempts, d.max_attempts, d.next_attempt_at, d.provider_message_id, d.recipient_ref
           FROM cases.case_communications cc LEFT JOIN channel.outbound_deliveries d ON d.case_communication_id = cc.id
          WHERE cc.case_id = $1 AND cc.case_response_id IS NOT NULL ORDER BY cc.created_at`, [caseId]);
      const items = [];
      for (const r of rows.rows) {
        const pending = r.status === 'PENDING_REVIEW'
          ? this.describe(c, await resolveCaseRoute(client, c, r.route_preference, r.subject, r.body_text), r.subject, r.body_text) : null;
        items.push({
          ...r, is_mine: r.created_by_user_id === user.userId, preview: pending,
          sends: sends.rows.filter((s) => s.case_response_id === r.id).map(({ case_response_id: _r, recipient_ref, notification_result, ...s }) => ({
            ...s,
            recipient: s.channel_type === 'WEB_CHAT' ? 'Chat web del cliente' : recipient_ref?.startsWith('(') ? null : maskRecipient(recipient_ref),
            // «ESTADO CÓDIGO»: solo interesa el código del estado vigente
            reason: notification_result?.startsWith(`${s.delivery_status} `) ? notification_result.slice(s.delivery_status.length + 1) : null,
          })),
        });
      }
      await recordSensitiveRead(client, user, 'PQRS_RESPONSES_VIEWED', 'cases.pqrs_cases', caseId, { count: items.length });
      return { items };
    });
  }

  private assertPending(r: ResponseRow) {
    if (r.status !== 'PENDING_REVIEW') throw new ConflictException({ message: `La respuesta ya está ${r.status}`, code: 'CASE_RESPONSE_NOT_PENDING' });
  }

  /** Crea la comunicación del caso y, si hay por dónde enviarla, el mensaje y su entrega, todo en la misma transacción. */
  private async dispatch(client: PoolClient, user: AuthUser, c: CaseForRoute, r: ResponseRow, route: CaseRoute): Promise<Dispatched> {
    const conversationId = route.chosen
      ? route.chosen.conversationId ?? await ensureCaseEmailConversation(client, user.tenantId, c, route.chosen.channelAccountId!)
      : null;
    const channelType = route.chosen?.channelType ?? (r.route_preference === 'VERIFIED_EMAIL' ? 'EMAIL' : route.caseChannel.channelType ?? 'EMAIL');
    const comm = await client.query<{ id: string }>(
      `INSERT INTO cases.case_communications (tenant_id, case_id, conversation_id, channel_type, direction, subject, body_text,
         sent_by_user_id, kind, content_sha256, delivery_status, evidence_status, correlation_id, case_response_id)
       VALUES ($1, $2, $3, $4::channel.channel_type, 'OUTBOUND', $5, $6, $7, $8, $9, 'RECORDED_NOT_SENT', 'RECORDED', $10, $11) RETURNING id`,
      [user.tenantId, c.id, conversationId, channelType, r.subject, r.body_text, r.created_by_user_id, r.kind, r.content_sha256, user.correlationId, r.id]);
    const communicationId = comm.rows[0].id;
    if (!route.chosen || !conversationId) {
      // Sin ruta no se escribe nada en la conversación del cliente: el caso muestra «bloqueada» y el motivo
      await client.query(
        `INSERT INTO cases.case_communication_delivery_events (tenant_id, communication_id, case_id, delivery_status, source, provider_status_code, occurred_at, correlation_id)
         VALUES ($1, $2, $3, 'BLOCKED', 'DELIVERY_SYSTEM', $4, now(), $5)`,
        [user.tenantId, communicationId, c.id, route.blockReason, user.correlationId]);
      return { communicationId, status: 'BLOCKED', reason: route.blockReason, liveMessage: null };
    }
    const msg = composeCaseMessage(channelType, c.case_number, r.subject, r.body_text);
    const ins = await client.query(
      `INSERT INTO conversation.messages (tenant_id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_user_id,
         content_type, body_text, body_structured, correlation_id)
       VALUES ($1, $2, $3, $4::channel.channel_type, 'OUTBOUND', 'HUMAN_AGENT', $5, 'TEXT', $6, $7::jsonb, $8)
       RETURNING id, direction, sender_type, content_type, body_text, sent_at, created_at, created_at::text AS created_at_exact`,
      [user.tenantId, conversationId, route.chosen.channelAccountId, channelType, r.created_by_user_id, msg.text,
        JSON.stringify({ subject: msg.subject, caseId: c.id, caseNumber: c.case_number, caseResponseId: r.id }), user.correlationId]);
    const { created_at_exact: exact, ...message } = ins.rows[0];
    const d = await enqueueOutboundDelivery(client, { tenantId: user.tenantId, correlationId: user.correlationId }, {
      messageId: message.id, messageCreatedAt: exact, conversationId, template: null, caseCommunicationId: communicationId,
    });
    await client.query(`UPDATE conversation.conversations SET last_message_at = now() WHERE id = $1`, [conversationId]);
    return { communicationId, status: d.status, reason: d.blockReason, liveMessage: { conversationId, message, webchatSessionId: d.status === 'SENT' ? d.webchatSessionId : null } };
  }

  /** Aviso en vivo al escritorio y, si es chat web, al cliente conectado (si no, lo recibe al consultar). */
  private async announce(user: AuthUser, d: Dispatched) {
    if (!d.liveMessage) return;
    const { conversationId, message, webchatSessionId } = d.liveMessage;
    await this.realtime.emitConversationEvent(user.tenantId, conversationId, 'message.created', { message });
    if (webchatSessionId) this.webchat.emitToSession(webchatSessionId, 'message', { id: message.id, text: message.body_text, sentAt: message.sent_at, direction: 'OUTBOUND' });
  }
}
