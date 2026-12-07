import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Injectable,
  Logger,
  Module,
  NotFoundException,
  Param,
  Post,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { Request } from 'express';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { AuthUser, CurrentUser } from '../../auth/auth.types';
import { PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { RateLimit } from '../../common/rate-limit';
import { DatabaseService } from '../../database/database.service';
import { enqueueDomainEvent } from '../../messaging/domain-events';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { AiModule, AiService } from '../ai/ai.module';

/**
 * M03 Canales y conectores + M04 Ingreso omnicanal (Blueprint §4.7, §4.8, §5.1 pasos 1–9, §15.5).
 *
 * Contrato canónico genérico (adaptador "OMNICONTACT_GENERIC"). Los adaptadores
 * específicos de Meta/WhatsApp, PBX, correo y redes sociales dependen del
 * proveedor elegido (decisiones pendientes §26) y NO se simulan aquí.
 */

const SIGNATURE_TOLERANCE_SEC = 300;

const inboundSchema = z.object({
  eventId: z.string().min(3).max(200),
  from: z.string().min(3).max(200),
  fromName: z.string().max(200).optional(),
  text: z.string().min(1).max(8000),
  externalConversationId: z.string().max(200).optional(),
  externalMessageId: z.string().max(200).optional(),
  locale: z.string().max(10).optional(),
  occurredAt: z.string().datetime().optional(),
});

const simulateSchema = z.object({
  channelAccountId: z.string().uuid(),
  providerEventId: z.string().min(3),
  senderName: z.string().min(2).default('Cliente de prueba'),
  senderAddress: z.string().min(3).optional(),
  bodyText: z.string().min(2),
});

type InboundPayload = z.infer<typeof inboundSchema>;

const IDENTITY_BY_CHANNEL: Record<string, string> = {
  WHATSAPP: 'WHATSAPP_ID',
  TELEPHONY: 'PHONE_E164',
  VOICEBOT: 'PHONE_E164',
  EMAIL: 'EMAIL',
  WEB_CHAT: 'WEB_SESSION_ID',
  SOCIAL: 'USERNAME',
  OTHER: 'USERNAME',
};

function normalizeIdentity(identityType: string, raw: string): string {
  const v = raw.trim();
  if (identityType === 'EMAIL') return v.toLowerCase();
  if (identityType === 'PHONE_E164' || identityType === 'WHATSAPP_ID') {
    const digits = v.replace(/[^\d]/g, '');
    return digits ? `+${digits}` : v;
  }
  return v;
}

/** Referencia de secreto (kms://secrets/acme/wa_webhook) → variable de entorno WEBHOOK_SECRET__ACME_WA_WEBHOOK. */
export function secretEnvName(ref: string): string {
  const path = ref.replace(/^[a-z]+:\/\//i, '').replace(/^secrets\//i, '');
  return `WEBHOOK_SECRET__${path.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
}

export function computeWebhookSignature(secret: string, timestamp: string, rawBody: string): string {
  return 'sha256=' + createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

@Injectable()
export class ChannelsService {
  private readonly logger = new Logger(ChannelsService.name);

  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(RealtimeGateway) private readonly realtime: RealtimeGateway,
    @Inject(AiService) private readonly ai: AiService,
  ) {}

  /** Verifica firma HMAC-SHA256 + ventana anti-replay. Nunca acepta eventos sin secreto configurado. */
  verifySignature(secretRef: string | null, timestamp: string | undefined, signature: string | undefined, rawBody: string) {
    if (!secretRef) throw new ServiceUnavailableException('La cuenta de canal no tiene secreto de webhook configurado');
    const secret = process.env[secretEnvName(secretRef)];
    if (!secret) {
      throw new ServiceUnavailableException(
        `Secreto de webhook no disponible en el gestor de secretos (${secretEnvName(secretRef)}); el evento no se acepta`,
      );
    }
    if (!timestamp || !signature) throw new UnauthorizedException('Faltan las cabeceras de firma del webhook');
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > SIGNATURE_TOLERANCE_SEC) {
      throw new UnauthorizedException('Firma expirada o marca de tiempo inválida (protección anti-replay)');
    }
    const expected = Buffer.from(computeWebhookSignature(secret, timestamp, rawBody));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
      throw new UnauthorizedException('Firma de webhook inválida');
    }
  }

  /** Webhook público: resuelve la cuenta sin confiar en datos del cliente, valida firma y procesa. */
  async receivePublicWebhook(
    channelAccountId: string,
    rawBody: string,
    headers: { timestamp?: string; signature?: string },
    correlationId: string,
  ) {
    const acc = await this.db.authQuery<{
      tenant_id: string; channel_type: string; provider: string; webhook_secret_ref: string | null; status: string;
    }>('SELECT * FROM channel.resolve_webhook_account($1::uuid)', [channelAccountId]);
    const account = acc.rows[0];
    // Respuesta idéntica para cuenta inexistente y firma inválida: no revela qué cuentas existen.
    if (!account) throw new UnauthorizedException('Firma de webhook inválida');
    this.verifySignature(account.webhook_secret_ref, headers.timestamp, headers.signature, rawBody);
    if (account.status !== 'ACTIVE') throw new ServiceUnavailableException('La cuenta de canal no está activa');

    let json: unknown;
    try {
      json = JSON.parse(rawBody);
    } catch {
      throw new BadRequestException('El cuerpo del webhook no es JSON válido');
    }
    const parsed = inboundSchema.safeParse(json);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));

    return this.processInbound(
      { tenantId: account.tenant_id, actorId: null, correlationId },
      { channelAccountId, channelType: account.channel_type, provider: account.provider, signatureVerified: true },
      parsed.data,
    );
  }

  /** Simulación autorizada desde la consola (sandbox): mismo pipeline, firma marcada como NO verificada. */
  async simulate(user: AuthUser, body: z.infer<typeof simulateSchema>) {
    const acc = await this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      (client) =>
        client.query<{ channel_type: string; provider: string }>(
          `SELECT channel_type::text, provider FROM channel.channel_accounts WHERE id = $1`,
          [body.channelAccountId],
        ),
    );
    if (!acc.rows[0]) throw new BadRequestException('Cuenta de canal no encontrada en esta organización');
    return this.processInbound(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      {
        channelAccountId: body.channelAccountId,
        channelType: acc.rows[0].channel_type,
        provider: acc.rows[0].provider,
        signatureVerified: false,
      },
      {
        eventId: body.providerEventId,
        from: body.senderAddress ?? `sim-${body.providerEventId}`,
        fromName: body.senderName,
        text: body.bodyText,
      },
    );
  }

  /**
   * Pipeline P01 en UNA transacción (persistencia durable antes de responder al proveedor):
   * dedupe → evento canónico → identidad determinista → conversación → mensaje → clasificación → outbox → auditoría.
   */
  async processInbound(
    ctx: { tenantId: string; actorId: string | null; correlationId: string },
    channel: { channelAccountId: string; channelType: string; provider: string; signatureVerified: boolean },
    payload: InboundPayload,
  ) {
    const correlationId = ctx.correlationId || randomUUID();
    try {
      const result = await this.db.withTenantTx({ ...ctx, correlationId }, async (client) => {
        // Serializa entregas concurrentes del mismo evento (at-least-once → efecto único)
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
          `${channel.channelAccountId}:${payload.eventId}`,
        ]);
        const dup = await client.query<{ id: string; normalized_envelope: { conversationId?: string } | null }>(
          `SELECT id, normalized_envelope FROM channel.provider_webhook_events
           WHERE channel_account_id = $1 AND provider_event_id = $2 AND processing_status <> 'FAILED' LIMIT 1`,
          [channel.channelAccountId, payload.eventId],
        );
        if (dup.rows[0]) {
          return {
            duplicate: true,
            webhookEventId: dup.rows[0].id,
            conversationId: dup.rows[0].normalized_envelope?.conversationId ?? null,
            status: 'DUPLICATE',
          };
        }

        const identityType = IDENTITY_BY_CHANNEL[channel.channelType] ?? 'USERNAME';
        const normalized = normalizeIdentity(identityType, payload.from);
        const contactId = await this.resolveContact(client, ctx.tenantId, identityType, payload.from, normalized, payload.fromName, channel.channelType);
        const { conversationId, created } = await this.resolveConversation(client, ctx.tenantId, contactId, channel, payload);

        const msg = await client.query<{ id: string }>(
          `INSERT INTO conversation.messages (
             tenant_id, conversation_id, channel_account_id, channel_type, external_message_id, direction,
             sender_type, sender_contact_id, content_type, body_text, locale, correlation_id, sent_at
           ) VALUES ($1, $2, $3, $4::channel.channel_type, $5, 'INBOUND', 'CONTACT', $6, 'TEXT', $7, $8, $9, COALESCE($10::timestamptz, now()))
           RETURNING id`,
          [
            ctx.tenantId, conversationId, channel.channelAccountId, channel.channelType,
            payload.externalMessageId ?? payload.eventId, contactId, payload.text, payload.locale ?? null,
            correlationId, payload.occurredAt ?? null,
          ],
        );

        const classification = this.ai.classifyText(payload.text);
        await client.query(
          `UPDATE conversation.conversations
           SET last_message_at = now(),
               detected_intent = COALESCE(detected_intent, $2),
               pqrs_type_detected = COALESCE(pqrs_type_detected, $3::cases.pqrs_type),
               priority = CASE WHEN $5 THEN $4::cases.priority_level ELSE priority END
           WHERE id = $1`,
          [conversationId, classification.intent, classification.pqrsType, classification.priority, created],
        );
        if (created) {
          // Política (§6.3): A → bot; B/C/D → requiere persona
          const next = classification.automationLevel === 'LEVEL_A_AUTO_SEND' ? 'BOT_ACTIVE' : 'WAITING_HUMAN';
          await client.query(`UPDATE conversation.conversations SET status = 'CLASSIFYING' WHERE id = $1`, [conversationId]);
          await client.query(`UPDATE conversation.conversations SET status = $2::conversation.conversation_status WHERE id = $1`, [conversationId, next]);
        }

        const envelope = {
          schemaVersion: '1.0.0',
          tenantId: ctx.tenantId,
          channelAccountId: channel.channelAccountId,
          channelType: channel.channelType,
          provider: channel.provider,
          providerEventId: payload.eventId,
          externalConversationId: payload.externalConversationId ?? null,
          externalMessageId: payload.externalMessageId ?? payload.eventId,
          contactIdentifiers: [{ type: identityType, value: normalized }],
          direction: 'INBOUND',
          senderType: 'CONTACT',
          eventType: 'message.received',
          locale: payload.locale ?? null,
          correlationId,
          conversationId,
          messageId: msg.rows[0].id,
          classification: {
            intent: classification.intent,
            automationLevel: classification.automationLevel,
            riskLevel: classification.riskLevel,
          },
        };
        const wh = await client.query<{ id: string }>(
          `INSERT INTO channel.provider_webhook_events (
             tenant_id, channel_account_id, channel_type, provider, provider_event_id, event_type,
             signature_verified, processing_status, raw_payload_ref, normalized_envelope, correlation_id, processed_at
           ) VALUES ($1, $2, $3::channel.channel_type, $4, $5, 'message.received', $6, 'PROCESSED', $7, $8::jsonb, $9, now())
           RETURNING id`,
          [
            ctx.tenantId, channel.channelAccountId, channel.channelType, channel.provider, payload.eventId,
            channel.signatureVerified,
            // Referencia protegida: el payload crudo no se expone (Blueprint §4.7 rawPayloadRef)
            `vault://raw-payloads/${ctx.tenantId}/${channel.channelAccountId}/${encodeURIComponent(payload.eventId)}`,
            JSON.stringify(envelope),
            correlationId,
          ],
        );

        // Mismo contrato que antes (routing key channel.inbound.normalize), ahora con versión por aggregate
        await enqueueDomainEvent(client, ctx.tenantId, 'ChannelMessageReceived', conversationId,
          { webhookEventId: wh.rows[0].id, messageId: msg.rows[0].id, correlationId: correlationId ?? null },
          { dedupeKey: `channel-message:${wh.rows[0].id}` });
        await client.query(
          `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
           VALUES ($1, $2, $3, 'CHANNEL_MESSAGE_RECEIVED', 'conversation.messages', $4, $5::jsonb, $6)`,
          [
            ctx.tenantId, ctx.actorId ? 'USER' : 'SYSTEM', ctx.actorId, msg.rows[0].id,
            JSON.stringify({ conversationId, channelType: channel.channelType, signatureVerified: channel.signatureVerified, newConversation: created }),
            correlationId,
          ],
        );

        return {
          duplicate: false,
          webhookEventId: wh.rows[0].id,
          contactId,
          conversationId,
          messageId: msg.rows[0].id,
          newConversation: created,
          classification,
          correlationId,
          status: 'PROCESSED',
        };
      });

      if (!result.duplicate && result.conversationId) {
        await this.realtime.emitConversationEvent(ctx.tenantId, result.conversationId, 'message.created', {
          inbound: true,
        });
      }
      return result;
    } catch (err) {
      // El evento fallido queda registrado (estado FAILED) para reproceso auditado: no se pierde.
      this.logger.error(`[${correlationId}] Falló el ingreso del evento ${payload.eventId}: ${(err as Error).message}`);
      await this.db
        .withTenantTx({ ...ctx, correlationId }, (client) =>
          client.query(
            `INSERT INTO channel.provider_webhook_events (
               tenant_id, channel_account_id, channel_type, provider, provider_event_id, event_type,
               signature_verified, processing_status, raw_payload_ref, correlation_id, error_detail
             ) VALUES ($1, $2, $3::channel.channel_type, $4, $5, 'message.received', $6, 'FAILED', $7, $8, $9)`,
            [
              ctx.tenantId, channel.channelAccountId, channel.channelType, channel.provider, payload.eventId,
              channel.signatureVerified,
              `vault://raw-payloads/${ctx.tenantId}/${channel.channelAccountId}/${encodeURIComponent(payload.eventId)}`,
              correlationId, String((err as Error).message).slice(0, 500),
            ],
          ),
        )
        .catch(() => undefined);
      throw err;
    }
  }

  /** Matching determinista por identificador de canal; nunca por nombre (Blueprint §5.5). */
  private async resolveContact(
    client: PoolClient, tenantId: string, identityType: string, raw: string, normalized: string,
    displayName: string | undefined, channelType: string,
  ): Promise<string> {
    const found = await client.query<{ contact_id: string }>(
      `SELECT ci.contact_id FROM crm.contact_identities ci
       JOIN crm.contacts c ON c.tenant_id = ci.tenant_id AND c.id = ci.contact_id AND c.status = 'ACTIVE'
       WHERE ci.identity_type = $1 AND ci.normalized_value = $2
       ORDER BY ci.is_verified DESC, ci.is_primary DESC, ci.created_at ASC LIMIT 1`,
      [identityType, normalized],
    );
    if (found.rows[0]) return found.rows[0].contact_id;

    const contact = await client.query<{ id: string }>(
      `INSERT INTO crm.contacts (tenant_id, full_name, preferred_channel) VALUES ($1, $2, $3::channel.channel_type) RETURNING id`,
      [tenantId, displayName?.trim() || 'Contacto sin nombre', channelType === 'SOCIAL' ? 'OTHER' : channelType],
    );
    await client.query(
      `INSERT INTO crm.contact_identities (
         tenant_id, contact_id, identity_type, raw_value, normalized_value, source_channel,
         is_primary, is_verified, match_method, confidence_score
       ) VALUES ($1, $2, $3, $4, $5, $6::channel.channel_type, true, false, 'DETERMINISTIC', 1)`,
      [tenantId, contact.rows[0].id, identityType, raw, normalized, channelType === 'SOCIAL' ? 'OTHER' : channelType],
    );
    return contact.rows[0].id;
  }

  private async resolveConversation(
    client: PoolClient, tenantId: string, contactId: string,
    channel: { channelAccountId: string; channelType: string }, payload: InboundPayload,
  ): Promise<{ conversationId: string; created: boolean }> {
    const open = await client.query<{ id: string }>(
      `SELECT id FROM conversation.conversations
       WHERE contact_id = $1 AND channel_account_id = $2
         AND status NOT IN ('RESOLVED','CLOSED','ABANDONED','FAILED')
         AND ($3::text IS NULL OR external_conversation_id IS NULL OR external_conversation_id = $3)
       ORDER BY started_at DESC LIMIT 1`,
      [contactId, channel.channelAccountId, payload.externalConversationId ?? null],
    );
    if (open.rows[0]) return { conversationId: open.rows[0].id, created: false };
    const conv = await client.query<{ id: string }>(
      `INSERT INTO conversation.conversations (
         tenant_id, contact_id, channel_account_id, channel_type, external_conversation_id, status, detected_language
       ) VALUES ($1, $2, $3, $4::channel.channel_type, $5, 'NEW', COALESCE($6::text, 'es')) RETURNING id`,
      [tenantId, contactId, channel.channelAccountId, channel.channelType, payload.externalConversationId ?? null, payload.locale ?? null],
    );
    return { conversationId: conv.rows[0].id, created: true };
  }

  async listAccounts(user: AuthUser) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const res = await client.query<{ webhook_secret_ref: string | null }>(
          `SELECT ca.id, ca.channel_type, ca.provider, ca.account_name, ca.address_identifier, ca.status, ca.webhook_secret_ref, ca.updated_at,
                  (SELECT max(e.received_at) FROM channel.provider_webhook_events e
                   WHERE e.tenant_id = ca.tenant_id AND e.channel_account_id = ca.id) AS last_event_at,
                  (SELECT count(*) FROM channel.provider_webhook_events e
                   WHERE e.tenant_id = ca.tenant_id AND e.channel_account_id = ca.id AND e.processing_status IN ('FAILED','DLQ'))::int AS failed_events
           FROM channel.channel_accounts ca ORDER BY ca.channel_type, ca.account_name LIMIT 100`,
        );
        // El secreto nunca se devuelve: solo si está configurado (Blueprint §4.8, M03)
        return {
          items: res.rows.map(({ webhook_secret_ref, ...r }) => ({
            ...r,
            webhookSecretConfigured: Boolean(webhook_secret_ref && process.env[secretEnvName(webhook_secret_ref)]),
          })),
        };
      },
    );
  }

  /** Prueba de conectividad honesta: valida configuración local; no inventa salud del proveedor. */
  async testAccount(user: AuthUser, id: string) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const res = await client.query<{ status: string; webhook_secret_ref: string | null; provider: string; channel_type: string }>(
          `SELECT status, webhook_secret_ref, provider, channel_type::text FROM channel.channel_accounts WHERE id = $1`,
          [id],
        );
        const acc = res.rows[0];
        if (!acc) throw new NotFoundException('Cuenta de canal no encontrada');
        const checks = [
          { check: 'Cuenta activa', ok: acc.status === 'ACTIVE' },
          { check: 'Referencia de secreto registrada', ok: Boolean(acc.webhook_secret_ref) },
          {
            check: 'Secreto disponible en el gestor de secretos',
            ok: Boolean(acc.webhook_secret_ref && process.env[secretEnvName(acc.webhook_secret_ref)]),
          },
        ];
        const result = {
          channelAccountId: id,
          provider: acc.provider,
          channelType: acc.channel_type,
          checks,
          configurationOk: checks.every((c) => c.ok),
          providerConnectivity: 'NO_VERIFICADO',
          providerConnectivityNote:
            'La conexión real con el proveedor requiere el adaptador oficial y credenciales de sandbox (decisión pendiente del negocio).',
          checkedAt: new Date().toISOString(),
        };
        await client.query(
          `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
           VALUES ($1, 'USER', $2, 'CHANNEL_ACCOUNT_TESTED', 'channel.channel_accounts', $3, $4::jsonb, $5)`,
          [user.tenantId, user.userId, id, JSON.stringify({ configurationOk: result.configurationOk }), user.correlationId],
        );
        return result;
      },
    );
  }
}

@ApiTags('Canales, Conectores e Ingreso Omnicanal')
@Controller()
export class ChannelsController {
  constructor(@Inject(ChannelsService) private readonly service: ChannelsService) {}

  @Post('webhooks/inbound/:channelAccountId')
  @HttpCode(200)
  @UseGuards(RateLimit(300, 60_000))
  @ApiOperation({
    summary: 'Webhook público firmado (HMAC-SHA256 + marca de tiempo anti-replay). Persiste antes de confirmar.',
  })
  inbound(
    @Param('channelAccountId') channelAccountId: string,
    @Req() req: Request & { rawBody?: Buffer; correlationId?: string },
    @Headers('x-omnicontact-timestamp') timestamp?: string,
    @Headers('x-omnicontact-signature') signature?: string,
  ) {
    if (!/^[0-9a-f-]{36}$/i.test(channelAccountId)) throw new UnauthorizedException('Firma de webhook inválida');
    const raw = req.rawBody?.toString('utf8') ?? JSON.stringify(req.body ?? {});
    return this.service.receivePublicWebhook(channelAccountId, raw, { timestamp, signature }, req.correlationId ?? randomUUID());
  }

  @Get('api/v1/channel-accounts')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @RequirePermissions(PERMISSIONS.CHANNEL_ACCOUNTS_MANAGE)
  @ApiOperation({ summary: 'Cuentas de canal con salud de ingreso (sin exponer secretos)' })
  list(@CurrentUser() user: AuthUser) {
    return this.service.listAccounts(user);
  }

  @Post('api/v1/channel-accounts/:id/test')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @RequirePermissions(PERMISSIONS.CHANNEL_ACCOUNTS_MANAGE)
  @ApiOperation({ summary: 'Verifica configuración de la cuenta de canal (no simula salud del proveedor)' })
  test(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.testAccount(user, id);
  }

  @Post('api/v1/webhooks/simulate')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @RequirePermissions(PERMISSIONS.CHANNEL_ACCOUNTS_MANAGE)
  @ApiOperation({ summary: 'Sandbox: inyecta un mensaje entrante por el mismo pipeline (firma marcada como no verificada)' })
  simulate(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const parsed = simulateSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.simulate(user, parsed.data);
  }
}

@Module({
  imports: [AiModule],
  controllers: [ChannelsController],
  providers: [ChannelsService],
})
export class ChannelsModule {}
