import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  Inject,
  Injectable,
  NotFoundException,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { randomBytes, randomUUID } from 'crypto';
import { Request } from 'express';
import { z } from 'zod';
import { RateLimit } from '../../common/rate-limit';
import { DatabaseService } from '../../database/database.service';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { webchatTokenHash, WebchatGateway } from '../../realtime/webchat.gateway';
import { consentKeywords } from '../../channels/canonical';
import { ingestMessage, ingestStatus } from '../../channels/inbound-pipeline';

/**
 * Fase 8 — Chat web propio (adaptador OMNICONTACT_WEBCHAT). Endpoints PÚBLICOS para el widget:
 *  - El visitante crea una sesión aceptando el aviso de IA y el tratamiento de datos (consentimientos
 *    registrados con la versión del aviso configurada en la cuenta). Origen verificado contra la lista
 *    de la cuenta. El token es opaco y de un solo uso por sesión; se guarda solo su hash.
 *  - El tenant SIEMPRE se deriva de la cuenta/sesión en el servidor, nunca de datos del cliente.
 *  - Envío de mensajes, historial por sondeo, acuses DELIVERED/READ y cierre de sesión.
 */
const sessionSchema = z.object({
  channelAccountId: z.string().uuid(),
  visitorName: z.string().trim().min(1).max(80).optional(),
  aiNoticeAccepted: z.literal(true),
  dataProcessingConsent: z.literal(true),
  locale: z.string().max(10).optional(),
});
const messageSchema = z.object({ clientMessageId: z.string().uuid(), text: z.string().trim().min(1).max(4000) });
const ackSchema = z.object({ messageId: z.string().uuid(), status: z.enum(['DELIVERED', 'READ']) });

interface WebchatSession {
  tenant_id: string;
  session_id: string;
  channel_account_id: string;
  conversation_id: string | null;
  contact_id: string | null;
  visitor_ref: string;
  origin: string;
  ai_notice_accepted_at: Date | null;
  active: boolean;
}

@Injectable()
export class WebchatService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(RealtimeGateway) private readonly realtime: RealtimeGateway,
    @Inject(WebchatGateway) private readonly webchat: WebchatGateway,
  ) {}

  async createSession(body: z.infer<typeof sessionSchema>, origin: string | undefined, correlationId: string) {
    const r = await this.db.authQuery<{ tenant_id: string; channel_type: string; provider: string; status: string; adapter_kind: string; integration_mode: string; data_origin: string; config: Record<string, unknown> }>(
      'SELECT * FROM channel.resolve_webhook_account($1::uuid)', [body.channelAccountId]);
    const a = r.rows[0];
    // Misma respuesta para cuenta inexistente, inactiva o de otro tipo: no revela cuentas
    if (!a || a.adapter_kind !== 'OMNICONTACT_WEBCHAT' || a.status !== 'ACTIVE' || a.integration_mode === 'BLOCKED_BY_DECISION' || a.data_origin !== 'OPERATIONAL') {
      throw new NotFoundException('Chat no disponible');
    }
    const allowed = Array.isArray(a.config.allowedOrigins) ? (a.config.allowedOrigins as string[]) : [];
    if (!origin || !allowed.includes(origin)) throw new ForbiddenException('Origen no autorizado para este chat');
    const policyVersion = typeof a.config.privacyPolicyVersion === 'string' ? a.config.privacyPolicyVersion : null;
    if (!policyVersion) throw new NotFoundException('Chat no disponible');
    const ttlMin = Math.min(Math.max(Number(a.config.sessionTtlMinutes ?? 120), 5), 24 * 60);
    const token = randomBytes(32).toString('base64url');
    const visitorRef = `wc-${randomUUID()}`;

    const s = await this.db.withTenantTx({ tenantId: a.tenant_id, actorId: null, correlationId }, async (c) => {
      const contact = await c.query<{ id: string }>(
        `INSERT INTO crm.contacts (tenant_id, full_name, preferred_channel) VALUES ($1, $2, 'WEB_CHAT') RETURNING id`,
        [a.tenant_id, body.visitorName ?? 'Visitante web']);
      const contactId = contact.rows[0].id;
      await c.query(
        `INSERT INTO crm.contact_identities (tenant_id, contact_id, identity_type, raw_value, normalized_value, source_channel, is_primary, is_verified, match_method, confidence_score)
         VALUES ($1, $2, 'WEB_SESSION_ID', $3, $3, 'WEB_CHAT', true, false, 'DETERMINISTIC', 1)`, [a.tenant_id, contactId, visitorRef]);
      const ins = await c.query<{ id: string; expires_at: Date }>(
        `INSERT INTO channel.webchat_sessions (tenant_id, channel_account_id, token_hash, visitor_ref, origin, contact_id, ai_notice_accepted_at, data_consent_at, locale, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, now(), now(), $7, now() + ($8::int * interval '1 minute')) RETURNING id, expires_at`,
        [a.tenant_id, body.channelAccountId, webchatTokenHash(token), visitorRef, origin, contactId, body.locale ?? null, ttlMin]);
      const evidence = `channel.webchat_sessions:${ins.rows[0].id}`;
      for (const [purpose, basis] of [['DATA_PROCESSING', 'CONSENT'], ['AI_INTERACTION', 'NOTICE_ACCEPTED']] as const) {
        await c.query(
          `INSERT INTO crm.consent_records (tenant_id, contact_id, consent_purpose, channel_type, status, legal_basis, policy_version, capture_source, evidence_ref, granted_at)
           VALUES ($1, $2, $3, 'WEB_CHAT', 'GRANTED', $4, $5, 'WEBCHAT_WIDGET', $6, now())`,
          [a.tenant_id, contactId, purpose, basis, policyVersion, evidence]);
      }
      await c.query(
        `INSERT INTO audit.audit_events (tenant_id, actor_type, action, resource_type, resource_id, after_redacted, correlation_id)
         VALUES ($1, 'SYSTEM', 'WEBCHAT_SESSION_CREATED', 'channel.webchat_sessions', $2, $3::jsonb, $4)`,
        [a.tenant_id, ins.rows[0].id, JSON.stringify({ channelAccountId: body.channelAccountId, policyVersion, ttlMin }), correlationId]);
      return ins.rows[0];
    });
    // El token se entrega UNA vez; solo su hash queda en la base
    return { sessionToken: token, expiresAt: s.expires_at, aiNotice: 'Este chat puede usar inteligencia artificial para asistir a nuestros asesores. Las respuestas las revisa una persona.' };
  }

  private async session(authorization: string | undefined, origin: string | undefined): Promise<WebchatSession> {
    const token = authorization?.replace(/^Bearer\s+/i, '');
    if (!token || token.length < 20 || token.length > 200) throw new UnauthorizedException('Sesión de chat inválida');
    const r = await this.db.authQuery<WebchatSession>('SELECT * FROM channel.resolve_webchat_session($1)', [webchatTokenHash(token)]);
    const s = r.rows[0];
    if (!s || !s.active) throw new UnauthorizedException('Sesión de chat inválida o vencida');
    if (origin !== s.origin) throw new UnauthorizedException('Sesión de chat inválida');
    return s;
  }

  async postMessage(authorization: string | undefined, origin: string | undefined, body: z.infer<typeof messageSchema>, correlationId: string) {
    const s = await this.session(authorization, origin);
    const ctx = { tenantId: s.tenant_id, actorId: null, correlationId };
    const now = new Date().toISOString();
    const result = await this.db.withTenantTx(ctx, async (c) => {
      const acc = await c.query<{ channel_type: string; provider: string }>(`SELECT channel_type::text, provider FROM channel.channel_accounts WHERE id = $1`, [s.channel_account_id]);
      const r = await ingestMessage(c, ctx, { id: s.channel_account_id, channelType: acc.rows[0].channel_type, provider: acc.rows[0].provider }, {
        kind: 'MESSAGE', eventType: 'message.received', direction: 'INBOUND', senderType: 'CONTACT',
        // El ID lo genera el widget: un reenvío por red inestable se deduplica
        providerEventId: `${s.session_id}:${body.clientMessageId}`, externalMessageId: body.clientMessageId, externalConversationId: s.session_id,
        contactIdentifiers: [{ type: 'WEB_SESSION_ID', value: s.visitor_ref }], contactDisplayName: null,
        content: { type: 'TEXT', text: body.text, subject: null }, attachments: [],
        timestamps: { occurredAt: now, receivedAt: now }, locale: null, consentContext: consentKeywords(body.text), providerMetadata: { adapter: 'OMNICONTACT_WEBCHAT' },
      }, { signatureVerified: true, contactId: s.contact_id, conversationId: s.conversation_id });
      if (!r.duplicate) {
        await c.query(`UPDATE channel.webchat_sessions SET conversation_id = $2, last_seen_at = now() WHERE id = $1`, [s.session_id, r.conversationId]);
      }
      return r;
    });
    if (!result.duplicate) await this.realtime.emitConversationEvent(s.tenant_id, result.conversationId, 'message.created', { inbound: true, channel: 'WEB_CHAT' });
    return { accepted: true, duplicate: result.duplicate, messageId: result.messageId };
  }

  async history(authorization: string | undefined, origin: string | undefined, after: string | undefined, correlationId: string) {
    const s = await this.session(authorization, origin);
    if (!s.conversation_id) return { items: [] };
    if (after && Number.isNaN(Date.parse(after))) throw new BadRequestException('after debe ser una fecha ISO');
    return this.db.withTenantTx({ tenantId: s.tenant_id, actorId: null, correlationId }, async (c) => {
      // Solo lo visible para el cliente: entrantes y salientes cuya entrega no fue bloqueada. Nunca notas internas.
      const r = await c.query(
        `SELECT m.id, m.direction, m.body_text AS text, m.sent_at, d.status AS delivery_status
           FROM conversation.messages m
           LEFT JOIN channel.outbound_deliveries d ON d.message_id = m.id
          WHERE m.conversation_id = $1 AND m.direction IN ('INBOUND', 'OUTBOUND')
            AND (m.direction = 'INBOUND' OR (d.status IS NOT NULL AND d.status <> 'BLOCKED'))
            AND ($2::timestamptz IS NULL OR m.sent_at > $2::timestamptz)
          ORDER BY m.sent_at ASC LIMIT 100`,
        [s.conversation_id, after ?? null]);
      await c.query(`UPDATE channel.webchat_sessions SET last_seen_at = now() WHERE id = $1`, [s.session_id]);
      return { items: r.rows };
    });
  }

  async ack(authorization: string | undefined, origin: string | undefined, body: z.infer<typeof ackSchema>, correlationId: string) {
    const s = await this.session(authorization, origin);
    const ctx = { tenantId: s.tenant_id, actorId: null, correlationId };
    return this.db.withTenantTx(ctx, async (c) => {
      const d = await c.query<{ id: string }>(
        `SELECT id FROM channel.outbound_deliveries WHERE message_id = $1 AND conversation_id = $2 AND adapter_kind = 'OMNICONTACT_WEBCHAT'`,
        [body.messageId, s.conversation_id]);
      if (!d.rows[0]) throw new NotFoundException('Mensaje no encontrado en esta sesión');
      const acc = await c.query<{ channel_type: string; provider: string }>(`SELECT channel_type::text, provider FROM channel.channel_accounts WHERE id = $1`, [s.channel_account_id]);
      const r = await ingestStatus(c, ctx, { id: s.channel_account_id, channelType: acc.rows[0].channel_type, provider: acc.rows[0].provider }, {
        kind: 'STATUS', eventType: 'message.status', providerEventId: `${body.messageId}:${body.status}`, providerMessageId: body.messageId,
        status: body.status, occurredAt: new Date().toISOString(), error: null, providerMetadata: { source: 'WIDGET_ACK' },
      }, { deliveryId: d.rows[0].id });
      return { applied: r.applied, status: r.status ?? null, duplicate: r.duplicate };
    });
  }

  async close(authorization: string | undefined, origin: string | undefined, correlationId: string) {
    const s = await this.session(authorization, origin);
    await this.db.withTenantTx({ tenantId: s.tenant_id, actorId: null, correlationId }, (c) =>
      c.query(`UPDATE channel.webchat_sessions SET revoked_at = now() WHERE id = $1`, [s.session_id]));
    await this.webchat.closeSession(s.session_id, 'CLOSED_BY_VISITOR');
    return { closed: true };
  }
}

const parse = <S extends z.ZodTypeAny>(schema: S, body: unknown): z.infer<S> => {
  const p = schema.safeParse(body);
  if (!p.success) throw new BadRequestException(p.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', '));
  return p.data;
};

type Req = Request & { correlationId?: string };

@ApiTags('Chat web (widget público)')
@Controller('webchat/v1')
export class WebchatController {
  constructor(@Inject(WebchatService) private readonly service: WebchatService) {}

  @Post('sessions')
  @UseGuards(RateLimit(20, 60_000))
  @ApiOperation({ summary: 'Crea la sesión del visitante (aviso de IA y tratamiento de datos aceptados; origen verificado)' })
  create(@Body() body: unknown, @Headers('origin') origin: string | undefined, @Req() req: Req) {
    return this.service.createSession(parse(sessionSchema, body), origin, req.correlationId ?? randomUUID());
  }

  @Post('messages')
  @UseGuards(RateLimit(60, 60_000))
  send(@Body() body: unknown, @Headers('authorization') auth: string | undefined, @Headers('origin') origin: string | undefined, @Req() req: Req) {
    return this.service.postMessage(auth, origin, parse(messageSchema, body), req.correlationId ?? randomUUID());
  }

  @Get('messages')
  @UseGuards(RateLimit(120, 60_000))
  list(@Query('after') after: string | undefined, @Headers('authorization') auth: string | undefined, @Headers('origin') origin: string | undefined, @Req() req: Req) {
    return this.service.history(auth, origin, after, req.correlationId ?? randomUUID());
  }

  @Post('acks')
  @HttpCode(200)
  @UseGuards(RateLimit(240, 60_000))
  ack(@Body() body: unknown, @Headers('authorization') auth: string | undefined, @Headers('origin') origin: string | undefined, @Req() req: Req) {
    return this.service.ack(auth, origin, parse(ackSchema, body), req.correlationId ?? randomUUID());
  }

  @Post('sessions/close')
  @HttpCode(200)
  close(@Headers('authorization') auth: string | undefined, @Headers('origin') origin: string | undefined, @Req() req: Req) {
    return this.service.close(auth, origin, req.correlationId ?? randomUUID());
  }
}
