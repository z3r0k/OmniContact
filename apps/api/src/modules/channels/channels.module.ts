import {
  BadRequestException,
  Body,
  ConflictException,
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
  Query,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { Request } from 'express';
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { AuthUser, CurrentUser } from '../../auth/auth.types';
import { PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { RateLimit } from '../../common/rate-limit';
import { DatabaseService } from '../../database/database.service';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { AdapterMessage, consentKeywords, ContactIdentifier, normalizeIdentifier } from '../../channels/canonical';
import {
  checkMetaPhoneNumber,
  fetchMetaTemplates,
  GetLike,
  META_PROVIDER,
  parseMetaWebhook,
  readMetaConfig,
  verifyMetaChallenge,
  verifyMetaSignature,
} from '../../channels/adapters/meta-whatsapp';
import {
  BREVO_API_BASE,
  BREVO_PROVIDER,
  BREVO_WEBHOOK_TOKEN_HEADER,
  BrevoGet,
  checkBrevoAccount,
  parseBrevoWebhook,
  readBrevoConfig,
  verifyBrevoWebhookToken,
} from '../../channels/adapters/brevo-api';
import { readEmailConfig, verifyEmailAccount, verifyImapLogin } from '../../channels/adapters/smtp-imap';
import { ChannelSecretPurpose, loadAccountSecretRefs, resolveChannelSecret, resolveSecrets } from '../../channels/channel-secrets';
import { ingestMessage, ingestProviderOptOut, ingestStatus, InboundAccount, InboundCtx, IngestResult, recordFailedInbound } from '../../channels/inbound-pipeline';
import { WebchatController, WebchatService } from './webchat.service';

/**
 * M03 Canales y conectores + M04 Ingreso omnicanal (Blueprint §4.7, §4.8, §5.1, §15.5) — Fase 8.
 *
 * Adaptadores con prueba real: chat web propio (OMNICONTACT_WEBCHAT), correo por SMTP/IMAP (SMTP_IMAP),
 * WhatsApp Cloud API de Meta en sandbox (META_WHATSAPP_CLOUD), correo saliente por la API transaccional de
 * Brevo (BREVO_API; entrada opcional por IMAP) y el contrato genérico firmado de solo entrada (GENERIC_HMAC). Telefonía, voicebot y redes sociales: BLOQUEADOS POR DECISIÓN (sin adaptador).
 * Todos normalizan al contrato canónico v1 y comparten el pipeline de inbound-pipeline.ts.
 * Una cuenta solo se ACTIVA si su prueba de conexión real pasa; PRODUCCIÓN no se habilita desde la API.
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

const ADAPTER_FOR_CHANNEL: Record<string, string[]> = {
  WEB_CHAT: ['OMNICONTACT_WEBCHAT', 'GENERIC_HMAC'],
  EMAIL: ['SMTP_IMAP', 'BREVO_API', 'GENERIC_HMAC'],
  WHATSAPP: ['META_WHATSAPP_CLOUD', 'GENERIC_HMAC'],
  OTHER: ['GENERIC_HMAC'],
};
const PROVIDER_FOR_ADAPTER: Record<string, string> = {
  GENERIC_HMAC: 'OMNICONTACT_GENERIC',
  OMNICONTACT_WEBCHAT: 'OMNICONTACT_WEBCHAT',
  SMTP_IMAP: 'SMTP_IMAP',
  META_WHATSAPP_CLOUD: META_PROVIDER,
  BREVO_API: BREVO_PROVIDER,
};

const createAccountSchema = z.object({
  channelType: z.enum(['WEB_CHAT', 'EMAIL', 'WHATSAPP', 'OTHER']),
  adapterKind: z.enum(['GENERIC_HMAC', 'OMNICONTACT_WEBCHAT', 'SMTP_IMAP', 'META_WHATSAPP_CLOUD', 'BREVO_API']),
  // PRODUCTION no se acepta: requiere autorización expresa fuera de esta fase
  integrationMode: z.enum(['LOCAL_SANDBOX', 'PROVIDER_SANDBOX']),
  accountName: z.string().min(3).max(120),
  externalAccountId: z.string().min(1).max(200),
  addressIdentifier: z.string().max(320).optional(),
  config: z.record(z.unknown()).default({}),
  rateLimit: z.object({ perSecond: z.number().int().min(1).max(1000), perMinute: z.number().int().min(1).max(60000) }).optional(),
});

const secretRefSchema = z.object({
  purpose: z.enum(['API_TOKEN', 'WEBHOOK_SIGNING', 'APP_SECRET', 'VERIFY_TOKEN', 'SMTP_AUTH', 'IMAP_AUTH']),
  // Solo la REFERENCIA; nunca el valor del secreto
  ref: z.string().regex(/^(env:\/\/[A-Z][A-Z0-9_]{1,120}|file:\/\/\/[\w./-]{1,400})$/, 'Use env://VARIABLE o file:///ruta (nunca el valor)'),
});

const retrySchema = z.object({ acceptDuplicateRisk: z.boolean().default(false) });

const IDENTITY_BY_CHANNEL: Record<string, ContactIdentifier['type']> = {
  WHATSAPP: 'WHATSAPP_ID',
  TELEPHONY: 'PHONE_E164',
  VOICEBOT: 'PHONE_E164',
  EMAIL: 'EMAIL',
  WEB_CHAT: 'WEB_SESSION_ID',
};

/** Referencia legada (kms://secrets/acme/wa_webhook) → variable WEBHOOK_SECRET__ACME_WA_WEBHOOK. */
export function secretEnvName(ref: string): string {
  const path = ref.replace(/^[a-z]+:\/\//i, '').replace(/^secrets\//i, '');
  return `WEBHOOK_SECRET__${path.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
}

export function computeWebhookSignature(secret: string, timestamp: string, rawBody: string): string {
  return 'sha256=' + createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

const tryResolve = (ref: string | null | undefined): boolean => {
  if (!ref) return false;
  try {
    return Boolean(resolveChannelSecret(ref));
  } catch {
    return false;
  }
};

const maskRecipient = (v: string) => (v.length <= 4 ? '****' : `${'*'.repeat(Math.min(8, v.length - 4))}${v.slice(-4)}`);

interface ResolvedAccount {
  tenant_id: string;
  channel_type: string;
  provider: string;
  webhook_secret_ref: string | null;
  status: string;
  adapter_kind: string;
  integration_mode: string;
  data_origin: string;
  config: Record<string, unknown>;
}

@Injectable()
export class ChannelsService {
  private readonly logger = new Logger(ChannelsService.name);
  /** Solo pruebas: GET hacia un stub local identificado como simulado. */
  graphGetImpl?: GetLike;
  /** Solo pruebas: GET hacia un stub local de Brevo identificado como simulado. */
  brevoGetImpl?: BrevoGet;

  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(RealtimeGateway) private readonly realtime: RealtimeGateway,
  ) {}

  private async resolveAccount(channelAccountId: string): Promise<ResolvedAccount | null> {
    if (!/^[0-9a-f-]{36}$/i.test(channelAccountId)) return null;
    const r = await this.db.authQuery<ResolvedAccount>('SELECT * FROM channel.resolve_webhook_account($1::uuid)', [channelAccountId]);
    return r.rows[0] ?? null;
  }

  /** Verifica firma HMAC-SHA256 + ventana anti-replay. Nunca acepta eventos sin secreto configurado. */
  verifySignature(secretRef: string | null, timestamp: string | undefined, signature: string | undefined, rawBody: string) {
    if (!secretRef) throw new ServiceUnavailableException('La cuenta de canal no tiene secreto de webhook configurado');
    let secret: string;
    try {
      secret = resolveChannelSecret(secretRef);
    } catch {
      throw new ServiceUnavailableException('Secreto de webhook no disponible en el gestor de secretos; el evento no se acepta');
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

  /** Webhook genérico firmado (contrato de prueba de solo entrada). */
  async receivePublicWebhook(channelAccountId: string, rawBody: string, headers: { timestamp?: string; signature?: string }, correlationId: string) {
    const account = await this.resolveAccount(channelAccountId);
    // Respuesta idéntica para cuenta inexistente, de otro adaptador y firma inválida: no revela cuentas
    if (!account || account.adapter_kind !== 'GENERIC_HMAC') throw new UnauthorizedException('Firma de webhook inválida');
    this.verifySignature(account.webhook_secret_ref, headers.timestamp, headers.signature, rawBody);
    if (account.status !== 'ACTIVE' || account.integration_mode === 'BLOCKED_BY_DECISION') throw new ServiceUnavailableException('La cuenta de canal no está activa');
    let json: unknown;
    try {
      json = JSON.parse(rawBody);
    } catch {
      throw new BadRequestException('El cuerpo del webhook no es JSON válido');
    }
    const parsed = inboundSchema.safeParse(json);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    const p = parsed.data;
    return this.ingest(
      { tenantId: account.tenant_id, actorId: null, correlationId },
      { id: channelAccountId, channelType: account.channel_type, provider: account.provider },
      this.genericToCanonical(account.channel_type, p),
      true,
    );
  }

  private genericToCanonical(channelType: string, p: z.infer<typeof inboundSchema>): AdapterMessage {
    const idType = IDENTITY_BY_CHANNEL[channelType] ?? 'USERNAME';
    const now = new Date().toISOString();
    return {
      kind: 'MESSAGE', eventType: 'message.received', direction: 'INBOUND', senderType: 'CONTACT',
      providerEventId: p.eventId, externalMessageId: p.externalMessageId ?? p.eventId, externalConversationId: p.externalConversationId ?? null,
      contactIdentifiers: [{ type: idType, value: normalizeIdentifier(idType, p.from) }], contactDisplayName: p.fromName ?? null,
      content: { type: 'TEXT', text: p.text, subject: null }, attachments: [],
      timestamps: { occurredAt: p.occurredAt ?? now, receivedAt: now }, locale: p.locale ?? null,
      consentContext: consentKeywords(p.text), providerMetadata: { adapter: 'GENERIC_HMAC' },
    };
  }

  /** Simulación autorizada desde la consola: solo cuentas sandbox; firma marcada como NO verificada. */
  async simulate(user: AuthUser, body: z.infer<typeof simulateSchema>) {
    const acc = await this.db.withTenantTx({ tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId }, (client) =>
      client.query<{ channel_type: string; provider: string; integration_mode: string; data_origin: string }>(
        `SELECT channel_type::text, provider, integration_mode, data_origin FROM channel.channel_accounts WHERE id = $1`, [body.channelAccountId]));
    const a = acc.rows[0];
    if (!a) throw new BadRequestException('Cuenta de canal no encontrada en esta organización');
    if (a.data_origin === 'SEED_DEMO' || !['LOCAL_SANDBOX', 'PROVIDER_SANDBOX'].includes(a.integration_mode)) {
      throw new BadRequestException('La simulación solo se permite en cuentas sandbox operativas (no en seed ni bloqueadas)');
    }
    return this.ingest(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      { id: body.channelAccountId, channelType: a.channel_type, provider: a.provider },
      this.genericToCanonical(a.channel_type, {
        eventId: body.providerEventId, from: body.senderAddress ?? `sim-${body.providerEventId}`, fromName: body.senderName, text: body.bodyText,
      }),
      false,
    );
  }

  /** Persistencia durable ANTES de responder; el fallo queda FAILED (reprocesable) y se propaga. */
  async ingest(ctx: InboundCtx, account: InboundAccount, ev: AdapterMessage, signatureVerified: boolean): Promise<IngestResult> {
    const correlationId = ctx.correlationId || randomUUID();
    try {
      const result = await this.db.withTenantTx({ ...ctx, correlationId }, (client) => ingestMessage(client, { ...ctx, correlationId }, account, ev, { signatureVerified }));
      if (!result.duplicate) await this.realtime.emitConversationEvent(ctx.tenantId, result.conversationId, 'message.created', { inbound: true });
      return result;
    } catch (err) {
      this.logger.error(`[${correlationId}] Falló el ingreso del evento: ${(err as Error).message}`);
      await this.db.withTenantTx({ ...ctx, correlationId }, (c) =>
        recordFailedInbound(c, { ...ctx, correlationId }, account, ev.providerEventId, signatureVerified, String((err as Error).message))).catch(() => undefined);
      throw err;
    }
  }

  // ---------------------------------------------------------------- WhatsApp Cloud API (Meta) ----

  /** GET de verificación de Meta: devuelve hub.challenge solo si el verify token coincide. */
  async metaVerify(channelAccountId: string, query: Record<string, unknown>): Promise<string> {
    const account = await this.resolveAccount(channelAccountId);
    if (!account || account.adapter_kind !== 'META_WHATSAPP_CLOUD' || account.integration_mode === 'BLOCKED_BY_DECISION') throw new UnauthorizedException('Verificación rechazada');
    const refs = await this.db.withTenantTx({ tenantId: account.tenant_id, actorId: null, correlationId: null }, (c) => loadAccountSecretRefs(c, channelAccountId));
    const s = resolveSecrets(refs, ['VERIFY_TOKEN']);
    if (!s.ok) throw new ServiceUnavailableException('Verify token no disponible');
    const challenge = verifyMetaChallenge(query, s.values.VERIFY_TOKEN!);
    if (!challenge) throw new UnauthorizedException('Verificación rechazada');
    return challenge;
  }

  /** POST firmado de Meta (X-Hub-Signature-256). Mensajes → pipeline; estados → entregas (monótono). */
  async metaReceive(channelAccountId: string, rawBody: string, signature: string | undefined, correlationId: string) {
    const account = await this.resolveAccount(channelAccountId);
    if (!account || account.adapter_kind !== 'META_WHATSAPP_CLOUD') throw new UnauthorizedException('Firma de webhook inválida');
    const tctx = { tenantId: account.tenant_id, actorId: null, correlationId };
    const refs = await this.db.withTenantTx(tctx, (c) => loadAccountSecretRefs(c, channelAccountId));
    const s = resolveSecrets(refs, ['APP_SECRET']);
    if (!s.ok) throw new ServiceUnavailableException('Secreto de la app no disponible; el evento no se acepta');
    if (!verifyMetaSignature(rawBody, signature, s.values.APP_SECRET!)) throw new UnauthorizedException('Firma de webhook inválida');
    if (account.status !== 'ACTIVE' || account.integration_mode === 'BLOCKED_BY_DECISION') throw new ServiceUnavailableException('La cuenta de canal no está activa');
    const cfg = readMetaConfig(account.config);
    if (!cfg) throw new ServiceUnavailableException('Configuración de la cuenta incompleta');
    let json: unknown;
    try {
      json = JSON.parse(rawBody);
    } catch {
      throw new BadRequestException('El cuerpo del webhook no es JSON válido');
    }
    const parsed = parseMetaWebhook(json, cfg.phoneNumberId);
    const acc: InboundAccount = { id: channelAccountId, channelType: account.channel_type, provider: account.provider };
    const results = { messages: 0, duplicates: 0, statusesApplied: 0, statusesIgnored: 0, ignored: parsed.ignored };
    for (const m of parsed.messages) {
      const r = await this.ingest(tctx, acc, m, true);
      if (r.duplicate) results.duplicates += 1; else results.messages += 1;
    }
    for (const st of parsed.statuses) {
      const r = await this.db.withTenantTx(tctx, (c) => ingestStatus(c, tctx, acc, st));
      if (r.applied) {
        results.statusesApplied += 1;
        if (r.conversationId) await this.realtime.emitConversationEvent(account.tenant_id, r.conversationId, 'delivery.updated', { deliveryId: r.deliveryId, status: r.status });
      } else results.statusesIgnored += 1;
    }
    return { received: true, ...results };
  }

  // ---------------------------------------------------------------- Brevo (estados de correo) -----

  /**
   * Webhook transaccional de Brevo. Brevo no firma el cuerpo: se exige el token compartido en la cabecera
   * X-Omnicontact-Webhook-Token (configurada en el webhook de Brevo como cabecera personalizada).
   * Estados → entregas (monótono); spam/unsubscribed → baja EMAIL_MESSAGING del contacto.
   */
  async brevoReceive(channelAccountId: string, rawBody: string, token: string | undefined, correlationId: string) {
    const account = await this.resolveAccount(channelAccountId);
    if (!account || account.adapter_kind !== 'BREVO_API') throw new UnauthorizedException('Token de webhook inválido');
    const tctx = { tenantId: account.tenant_id, actorId: null, correlationId };
    const refs = await this.db.withTenantTx(tctx, (c) => loadAccountSecretRefs(c, channelAccountId));
    const s = resolveSecrets(refs, ['VERIFY_TOKEN']);
    if (!s.ok) throw new ServiceUnavailableException('Token del webhook no disponible; el evento no se acepta');
    if (!verifyBrevoWebhookToken(token, s.values.VERIFY_TOKEN!)) throw new UnauthorizedException('Token de webhook inválido');
    if (account.status !== 'ACTIVE' || account.integration_mode === 'BLOCKED_BY_DECISION') throw new ServiceUnavailableException('La cuenta de canal no está activa');
    let json: unknown;
    try {
      json = JSON.parse(rawBody);
    } catch {
      throw new BadRequestException('El cuerpo del webhook no es JSON válido');
    }
    const parsed = parseBrevoWebhook(json);
    const acc: InboundAccount = { id: channelAccountId, channelType: account.channel_type, provider: account.provider };
    const results = { statusesApplied: 0, statusesIgnored: 0, optOuts: 0, ignored: parsed.ignored };
    for (const st of parsed.statuses) {
      const r = await this.db.withTenantTx(tctx, (c) => ingestStatus(c, tctx, acc, st));
      if (r.applied) {
        results.statusesApplied += 1;
        if (r.conversationId) await this.realtime.emitConversationEvent(account.tenant_id, r.conversationId, 'delivery.updated', { deliveryId: r.deliveryId, status: r.status });
      } else results.statusesIgnored += 1;
    }
    for (const o of parsed.optOuts) {
      const r = await this.db.withTenantTx(tctx, (c) => ingestProviderOptOut(c, tctx, acc, o));
      if (r.applied) results.optOuts += 1; else results.statusesIgnored += 1;
    }
    return { received: true, ...results };
  }

  // ---------------------------------------------------------------- Administración de cuentas ----

  private tx<T>(user: AuthUser, fn: (c: import('pg').PoolClient) => Promise<T>) {
    return this.db.withTenantTx({ tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId }, fn);
  }

  private async auditUser(c: import('pg').PoolClient, user: AuthUser, action: string, resourceId: string, detail: Record<string, unknown>) {
    await c.query(
      `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
       VALUES ($1, 'USER', $2, $3, 'channel.channel_accounts', $4, $5::jsonb, $6)`,
      [user.tenantId, user.userId, action, resourceId, JSON.stringify(detail), user.correlationId]);
  }

  async listAccounts(user: AuthUser) {
    return this.tx(user, async (client) => {
      const res = await client.query<{ id: string; webhook_secret_ref: string | null }>(
        `SELECT ca.id, ca.channel_type, ca.provider, ca.account_name, ca.address_identifier, ca.status, ca.webhook_secret_ref, ca.updated_at,
                ca.data_origin, ca.integration_mode, ca.adapter_kind, ca.environment, ca.notes,
                (SELECT max(e.received_at) FROM channel.provider_webhook_events e WHERE e.tenant_id = ca.tenant_id AND e.channel_account_id = ca.id) AS last_event_at,
                (SELECT count(*) FROM channel.provider_webhook_events e
                  WHERE e.tenant_id = ca.tenant_id AND e.channel_account_id = ca.id AND e.processing_status IN ('FAILED','DLQ'))::int AS failed_events,
                (SELECT array_agg(r.secret_purpose ORDER BY r.secret_purpose) FROM channel.channel_account_secrets_refs r WHERE r.channel_account_id = ca.id) AS secret_purposes
           FROM channel.channel_accounts ca ORDER BY ca.data_origin, ca.channel_type, ca.account_name LIMIT 200`);
      // El secreto nunca se devuelve: solo si está configurado (Blueprint §4.8, M03)
      return { items: res.rows.map(({ webhook_secret_ref, ...r }) => ({ ...r, webhookSecretConfigured: tryResolve(webhook_secret_ref) })) };
    });
  }

  async createAccount(user: AuthUser, body: z.infer<typeof createAccountSchema>) {
    if (!(ADAPTER_FOR_CHANNEL[body.channelType] ?? []).includes(body.adapterKind)) {
      throw new BadRequestException(`El adaptador ${body.adapterKind} no corresponde al canal ${body.channelType}`);
    }
    if (body.adapterKind === 'META_WHATSAPP_CLOUD' && body.integrationMode !== 'PROVIDER_SANDBOX') throw new BadRequestException('WhatsApp Cloud API solo admite PROVIDER_SANDBOX en esta fase');
    if (body.adapterKind === 'META_WHATSAPP_CLOUD' && !readMetaConfig(body.config)) throw new BadRequestException('config requiere graphApiVersion (vNN.N), phoneNumberId y, opcionalmente, wabaId (datos de su app de Meta)');
    if (body.adapterKind === 'SMTP_IMAP') {
      const e = readEmailConfig(body.config, process.env.NODE_ENV === 'production');
      if (!e.ok) throw new BadRequestException(`Configuración de correo inválida: ${e.reason}`);
    }
    if (body.adapterKind === 'BREVO_API') {
      const b = readBrevoConfig(body.config, process.env.NODE_ENV === 'production');
      if (!b.ok) throw new BadRequestException(`Configuración de Brevo inválida: ${b.reason} (fromAddress = remitente verificado en Brevo; imap opcional)`);
      // Honestidad del modo: la API real es la cuenta del proveedor; un stub local es una simulación local
      const official = b.cfg.apiBaseUrl === BREVO_API_BASE;
      if (official && body.integrationMode !== 'PROVIDER_SANDBOX') throw new BadRequestException('Con la API real de Brevo el modo debe ser PROVIDER_SANDBOX');
      if (!official && body.integrationMode !== 'LOCAL_SANDBOX') throw new BadRequestException('Con un stub local de Brevo el modo debe ser LOCAL_SANDBOX');
    }
    if (body.adapterKind === 'OMNICONTACT_WEBCHAT') {
      const origins = body.config.allowedOrigins;
      if (!Array.isArray(origins) || origins.length === 0 || !origins.every((o) => typeof o === 'string' && /^https?:\/\/[\w.-]+(:\d+)?$/.test(o))) {
        throw new BadRequestException('config.allowedOrigins debe listar los orígenes exactos del sitio que aloja el widget');
      }
      if (typeof body.config.privacyPolicyVersion !== 'string') throw new BadRequestException('config.privacyPolicyVersion es obligatorio (versión del aviso de privacidad vigente)');
    }
    return this.tx(user, async (c) => {
      const ch = await c.query<{ id: string }>(`SELECT id FROM channel.channels WHERE channel_type = $1::channel.channel_type`, [body.channelType]);
      if (!ch.rows[0]) throw new BadRequestException('Tipo de canal no registrado en el catálogo');
      const ins = await c.query<{ id: string }>(
        `INSERT INTO channel.channel_accounts (tenant_id, channel_id, channel_type, provider, account_name, external_account_id, address_identifier,
            status, config, rate_limit_config, created_by, data_origin, integration_mode, adapter_kind, environment)
         VALUES ($1, $2, $3::channel.channel_type, $4, $5, $6, $7, 'CONFIGURING', $8::jsonb, $9::jsonb, $10, 'OPERATIONAL', $11, $12, $13)
         ON CONFLICT (tenant_id, channel_type, provider, external_account_id) DO NOTHING RETURNING id`,
        [user.tenantId, ch.rows[0].id, body.channelType, PROVIDER_FOR_ADAPTER[body.adapterKind], body.accountName, body.externalAccountId,
          body.addressIdentifier ?? null, JSON.stringify(body.config), JSON.stringify(body.rateLimit ?? {}), user.userId, body.integrationMode,
          body.adapterKind, process.env.NODE_ENV === 'test' ? 'test' : 'development']);
      if (!ins.rows[0]) throw new ConflictException('Ya existe una cuenta con ese identificador externo');
      await this.auditUser(c, user, 'CHANNEL_ACCOUNT_CREATED', ins.rows[0].id, { adapterKind: body.adapterKind, integrationMode: body.integrationMode, channelType: body.channelType });
      return { id: ins.rows[0].id, status: 'CONFIGURING', note: 'Registre las referencias de secreto y ejecute la prueba de conexión para activar' };
    });
  }

  async setSecretRef(user: AuthUser, id: string, body: z.infer<typeof secretRefSchema>) {
    return this.tx(user, async (c) => {
      const acc = await c.query<{ adapter_kind: string; data_origin: string }>(`SELECT adapter_kind, data_origin FROM channel.channel_accounts WHERE id = $1`, [id]);
      if (!acc.rows[0]) throw new NotFoundException('Cuenta de canal no encontrada');
      if (acc.rows[0].data_origin === 'SEED_DEMO') throw new BadRequestException('Las cuentas seed de demostración no admiten credenciales');
      if (body.purpose === 'WEBHOOK_SIGNING') {
        await c.query(`UPDATE channel.channel_accounts SET webhook_secret_ref = $2, updated_at = now() WHERE id = $1`, [id, body.ref]);
      }
      await c.query(
        `INSERT INTO channel.channel_account_secrets_refs (tenant_id, channel_account_id, secret_purpose, secret_manager_uri)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id, channel_account_id, secret_purpose) DO UPDATE SET secret_manager_uri = EXCLUDED.secret_manager_uri, rotated_at = now(), updated_at = now()`,
        [user.tenantId, id, body.purpose, body.ref]);
      await this.auditUser(c, user, 'CHANNEL_SECRET_REF_SET', id, { purpose: body.purpose, scheme: body.ref.split('://')[0] });
      return { channelAccountId: id, purpose: body.purpose, resolvable: tryResolve(body.ref) };
    });
  }

  /** Prueba de conexión REAL por adaptador. No inventa salud del proveedor: lo no verificable se dice. */
  async testAccount(user: AuthUser, id: string, opts: { audit?: boolean } = {}) {
    const acc = await this.tx(user, async (c) => {
      const r = await c.query<{ status: string; webhook_secret_ref: string | null; provider: string; channel_type: string; adapter_kind: string; integration_mode: string; data_origin: string; config: Record<string, unknown> }>(
        `SELECT status, webhook_secret_ref, provider, channel_type::text, adapter_kind, integration_mode, data_origin, config FROM channel.channel_accounts WHERE id = $1`, [id]);
      if (!r.rows[0]) throw new NotFoundException('Cuenta de canal no encontrada');
      return { ...r.rows[0], refs: await loadAccountSecretRefs(c, id) };
    });
    const checks: Array<{ check: string; ok: boolean; detail?: string }> = [];
    let providerConnectivity = 'NO_VERIFICADO';
    let note: string | null = null;
    const blocked = acc.data_origin === 'SEED_DEMO' || acc.integration_mode === 'BLOCKED_BY_DECISION';
    checks.push({ check: 'Cuenta operativa (no seed, no bloqueada por decisión)', ok: !blocked });
    const secretCheck = (label: string, purpose: ChannelSecretPurpose) => {
      const s = resolveSecrets(acc.refs, [purpose]);
      checks.push({ check: label, ok: s.ok, detail: s.ok ? undefined : s.reason });
      return s.ok ? s.values[purpose]! : null;
    };
    if (blocked) {
      note = 'Cuenta sin adaptador ni credenciales verificables (seed o bloqueada por decisión).';
    } else if (acc.adapter_kind === 'GENERIC_HMAC') {
      checks.push({ check: 'Secreto de firma disponible', ok: tryResolve(acc.webhook_secret_ref) });
      providerConnectivity = 'NO_APLICA';
      note = 'Adaptador genérico de solo entrada: no hay proveedor externo que probar.';
    } else if (acc.adapter_kind === 'OMNICONTACT_WEBCHAT') {
      checks.push({ check: 'Orígenes permitidos configurados', ok: Array.isArray(acc.config.allowedOrigins) && (acc.config.allowedOrigins as unknown[]).length > 0 });
      checks.push({ check: 'Versión del aviso de privacidad configurada', ok: typeof acc.config.privacyPolicyVersion === 'string' });
      providerConnectivity = 'INTERNO';
      note = 'Canal propio: la entrega ocurre en esta plataforma (socket /webchat y sondeo REST).';
    } else if (acc.adapter_kind === 'SMTP_IMAP') {
      const cfg = readEmailConfig(acc.config, process.env.NODE_ENV === 'production');
      checks.push({ check: 'Configuración SMTP/IMAP válida', ok: cfg.ok, detail: cfg.ok ? undefined : cfg.reason });
      const smtp = secretCheck('Credencial SMTP disponible', 'SMTP_AUTH');
      const imap = secretCheck('Credencial IMAP disponible', 'IMAP_AUTH');
      if (cfg.ok && smtp && imap) {
        const v = await verifyEmailAccount(cfg.cfg, smtp, imap);
        checks.push({ check: 'Conexión SMTP autenticada', ok: v.smtp });
        checks.push({ check: 'Conexión IMAP autenticada', ok: v.imap });
        providerConnectivity = v.smtp && v.imap ? 'VERIFICADO' : 'FALLIDO';
        note = v.detail;
      }
    } else if (acc.adapter_kind === 'META_WHATSAPP_CLOUD') {
      const cfg = readMetaConfig(acc.config);
      checks.push({ check: 'graphApiVersion y phoneNumberId configurados', ok: Boolean(cfg) });
      const token = secretCheck('Token de acceso disponible', 'API_TOKEN');
      secretCheck('App Secret disponible (firma de webhooks)', 'APP_SECRET');
      secretCheck('Verify token disponible', 'VERIFY_TOKEN');
      if (cfg && token) {
        const r = await checkMetaPhoneNumber(cfg, token, this.graphGetImpl);
        checks.push({ check: 'Graph API: número accesible con el token', ok: r.ok, detail: r.ok ? undefined : r.detail });
        providerConnectivity = r.ok ? 'VERIFICADO' : 'FALLIDO';
        note = r.ok ? `Número ${r.displayPhoneNumber ?? ''} (calidad: ${r.qualityRating ?? 'n/d'})`.trim() : r.detail;
        if (cfg.graphBaseUrl !== 'https://graph.facebook.com') note = `SIMULADO (stub local ${cfg.graphBaseUrl}): ${note}`;
      }
    } else if (acc.adapter_kind === 'BREVO_API') {
      const cfg = readBrevoConfig(acc.config, process.env.NODE_ENV === 'production');
      checks.push({ check: 'Configuración de Brevo válida (remitente y URL de API permitida)', ok: cfg.ok, detail: cfg.ok ? undefined : cfg.reason });
      const key = secretCheck('Clave de API de Brevo disponible', 'API_TOKEN');
      secretCheck('Token del webhook de estados disponible', 'VERIFY_TOKEN');
      const imapPass = cfg.ok && cfg.cfg.inbound ? secretCheck('Credencial IMAP del buzón de entrada disponible', 'IMAP_AUTH') : null;
      if (cfg.ok && key) {
        const r = await checkBrevoAccount(cfg.cfg, key, this.brevoGetImpl);
        checks.push({ check: 'API de Brevo: GET /v3/account con la clave', ok: r.ok, detail: r.ok ? undefined : r.detail });
        let imapOk = true;
        if (cfg.cfg.inbound && imapPass) {
          const v = await verifyImapLogin(cfg.cfg.inbound, imapPass);
          checks.push({ check: 'Conexión IMAP autenticada (buzón de entrada)', ok: v.ok, detail: v.ok ? undefined : v.detail ?? undefined });
          imapOk = v.ok;
        }
        providerConnectivity = r.ok && imapOk ? 'VERIFICADO' : 'FALLIDO';
        note = r.ok
          ? `${r.detail}${r.planTypes?.length ? ` (plan: ${r.planTypes.join(', ')})` : ''}. El remitente ${cfg.cfg.fromAddress} debe estar verificado en Brevo: esta prueba no lo comprueba.`
            + (cfg.cfg.inbound ? '' : ' Sin buzón de entrada: la cuenta solo envía y recibe estados.')
          : r.detail;
        if (cfg.cfg.apiBaseUrl !== BREVO_API_BASE) note = `SIMULADO (stub local ${cfg.cfg.apiBaseUrl}): ${note}`;
      }
    }
    const configurationOk = checks.every((c) => c.ok);
    const result = {
      channelAccountId: id, provider: acc.provider, channelType: acc.channel_type, adapterKind: acc.adapter_kind, integrationMode: acc.integration_mode,
      checks, configurationOk, providerConnectivity,
      connectionOk: configurationOk && ['VERIFICADO', 'NO_APLICA', 'INTERNO'].includes(providerConnectivity),
      providerConnectivityNote: note, checkedAt: new Date().toISOString(),
    };
    if (opts.audit !== false) {
      await this.tx(user, (c) => this.auditUser(c, user, 'CHANNEL_ACCOUNT_TESTED', id, { configurationOk, providerConnectivity, adapterKind: acc.adapter_kind }));
    }
    return result;
  }

  /** Activa SOLO si la prueba de conexión real pasa en este momento (no se marca integrado sin probar). */
  async activateAccount(user: AuthUser, id: string) {
    const test = await this.testAccount(user, id, { audit: false });
    if (!test.connectionOk) {
      await this.tx(user, (c) => this.auditUser(c, user, 'CHANNEL_ACCOUNT_ACTIVATION_REJECTED', id, { providerConnectivity: test.providerConnectivity }));
      throw new BadRequestException({ message: 'La prueba de conexión no pasó; la cuenta no se activa', test });
    }
    return this.tx(user, async (c) => {
      await c.query(`UPDATE channel.channel_accounts SET status = 'ACTIVE', updated_at = now() WHERE id = $1`, [id]);
      await this.auditUser(c, user, 'CHANNEL_ACCOUNT_ACTIVATED', id, { providerConnectivity: test.providerConnectivity, adapterKind: test.adapterKind });
      return { id, status: 'ACTIVE', test };
    });
  }

  async pauseAccount(user: AuthUser, id: string) {
    return this.tx(user, async (c) => {
      const r = await c.query(`UPDATE channel.channel_accounts SET status = 'PAUSED', updated_at = now() WHERE id = $1 AND data_origin = 'OPERATIONAL' RETURNING id`, [id]);
      if (!r.rows[0]) throw new NotFoundException('Cuenta operativa no encontrada');
      await this.auditUser(c, user, 'CHANNEL_ACCOUNT_PAUSED', id, {});
      return { id, status: 'PAUSED' };
    });
  }

  // ---------------------------------------------------------------- Plantillas ----

  async syncTemplates(user: AuthUser, id: string) {
    const acc = await this.tx(user, async (c) => {
      const r = await c.query<{ adapter_kind: string; config: Record<string, unknown> }>(`SELECT adapter_kind, config FROM channel.channel_accounts WHERE id = $1`, [id]);
      if (!r.rows[0]) throw new NotFoundException('Cuenta de canal no encontrada');
      return { ...r.rows[0], refs: await loadAccountSecretRefs(c, id) };
    });
    if (acc.adapter_kind !== 'META_WHATSAPP_CLOUD') throw new BadRequestException('Solo las cuentas de WhatsApp Cloud API sincronizan plantillas del proveedor');
    const cfg = readMetaConfig(acc.config);
    const s = resolveSecrets(acc.refs, ['API_TOKEN']);
    if (!cfg || !s.ok) throw new BadRequestException('Configuración o token no disponibles');
    const r = await fetchMetaTemplates(cfg, s.values.API_TOKEN!, this.graphGetImpl);
    if (!r.ok) throw new ServiceUnavailableException(`No se pudieron leer las plantillas: ${r.detail}`);
    return this.tx(user, async (c) => {
      for (const t of r.templates) {
        await c.query(
          `INSERT INTO channel.message_templates (tenant_id, channel_account_id, template_name, language_code, category, provider_status, body_preview, parameter_count, source, synced_at, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PROVIDER_SYNC', now(), $9)
           ON CONFLICT (tenant_id, channel_account_id, template_name, language_code) DO UPDATE
             SET category = EXCLUDED.category, provider_status = EXCLUDED.provider_status, body_preview = EXCLUDED.body_preview,
                 parameter_count = EXCLUDED.parameter_count, source = 'PROVIDER_SYNC', synced_at = now(), updated_at = now()`,
          [user.tenantId, id, t.name, t.language, t.category, t.status, t.bodyPreview, t.parameterCount, user.userId]);
      }
      await this.auditUser(c, user, 'CHANNEL_TEMPLATES_SYNCED', id, { count: r.templates.length, simulated: cfg.graphBaseUrl !== 'https://graph.facebook.com' });
      return { channelAccountId: id, synced: r.templates.length, approved: r.templates.filter((t) => t.status === 'APPROVED').length };
    });
  }

  async listTemplates(user: AuthUser, id: string) {
    return this.tx(user, async (c) => ({
      items: (await c.query(
        `SELECT id, template_name, language_code, category, provider_status, body_preview, parameter_count, source, synced_at
           FROM channel.message_templates WHERE channel_account_id = $1 ORDER BY template_name, language_code`, [id])).rows,
    }));
  }

  // ---------------------------------------------------------------- Entregas ----

  async listDeliveries(user: AuthUser, q: { status?: string; channelAccountId?: string }) {
    return this.tx(user, async (c) => {
      const r = await c.query<{ recipient_ref: string }>(
        `SELECT d.id, d.message_id, d.conversation_id, d.channel_account_id, d.adapter_kind, d.recipient_ref, d.status, d.block_reason,
                d.attempts, d.max_attempts, d.next_attempt_at, d.provider_message_id, d.last_error_code, d.status_at, d.created_at
           FROM channel.outbound_deliveries d
          WHERE ($1::text IS NULL OR d.status = $1) AND ($2::uuid IS NULL OR d.channel_account_id = $2)
          ORDER BY d.created_at DESC LIMIT 200`,
        [q.status ?? null, q.channelAccountId ?? null]);
      return { items: r.rows.map((x) => ({ ...x, recipient_ref: maskRecipient(x.recipient_ref) })) };
    });
  }

  /** Reintento manual: DLQ/FAILED/BLOCKED → QUEUED (vuelve a evaluarse la política). UNCONFIRMED exige aceptar el riesgo de duplicado. */
  async retryDelivery(user: AuthUser, id: string, body: z.infer<typeof retrySchema>) {
    return this.tx(user, async (c) => {
      const d = await c.query<{ status: string; adapter_kind: string; attempts: number; case_communication_id: string | null }>(
        `SELECT status, adapter_kind, attempts, case_communication_id FROM channel.outbound_deliveries WHERE id = $1 FOR UPDATE`, [id]);
      const row = d.rows[0];
      if (!row) throw new NotFoundException('Entrega no encontrada');
      // Reintentar desde dos sitios podría duplicar la respuesta al cliente
      if (row.case_communication_id) throw new ConflictException('Es la respuesta de un caso PQRS: reinténtela desde el caso');
      if (!['META_WHATSAPP_CLOUD', 'SMTP_IMAP'].includes(row.adapter_kind)) throw new BadRequestException('Este canal no tiene reintento de envío');
      if (row.status === 'UNCONFIRMED' && !body.acceptDuplicateRisk) {
        throw new BadRequestException('El resultado del envío es desconocido: reintentar puede duplicar el mensaje. Confirme acceptDuplicateRisk=true');
      }
      if (!['DLQ', 'FAILED', 'BLOCKED', 'UNCONFIRMED'].includes(row.status)) throw new ConflictException(`No se reintenta una entrega en estado ${row.status}`);
      await c.query(
        `UPDATE channel.outbound_deliveries SET status = 'QUEUED', block_reason = NULL, next_attempt_at = now(), locked_until = NULL,
                max_attempts = LEAST(20, attempts + 3), updated_at = now() WHERE id = $1`, [id]);
      await c.query(
        `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
         VALUES ($1, 'USER', $2, 'CHANNEL_DELIVERY_RETRY_REQUESTED', 'channel.outbound_deliveries', $3, $4::jsonb, $5)`,
        [user.tenantId, user.userId, id, JSON.stringify({ from: row.status, acceptDuplicateRisk: body.acceptDuplicateRisk }), user.correlationId]);
      return { id, status: 'QUEUED', previousStatus: row.status };
    });
  }

  /**
   * Reconciliación: candados vencidos → UNCONFIRMED (sin reenvío a ciegas) y reporte de entregas sin
   * confirmación. WhatsApp Cloud API no expone consulta de estado por mensaje: lo que no confirmó el
   * webhook se reporta, no se inventa.
   */
  async reconcile(user: AuthUser) {
    return this.tx(user, async (c) => {
      const stale = await c.query(
        `UPDATE channel.outbound_deliveries SET status = 'UNCONFIRMED', status_at = now(), updated_at = now(), locked_until = NULL,
                last_error_code = 'SEND_OUTCOME_UNKNOWN', last_error_message = 'Candado de envío vencido (reconciliación)'
          WHERE status = 'SENDING' AND locked_until < now() RETURNING id`);
      const report = await c.query(
        `SELECT adapter_kind,
                count(*) FILTER (WHERE status = 'SENT' AND adapter_kind = 'META_WHATSAPP_CLOUD' AND status_at < now() - interval '24 hours')::int AS sent_without_delivery_24h,
                count(*) FILTER (WHERE status = 'UNCONFIRMED')::int AS unconfirmed,
                count(*) FILTER (WHERE status = 'DLQ')::int AS dlq,
                count(*) FILTER (WHERE status = 'QUEUED' AND next_attempt_at < now() - interval '5 minutes')::int AS queued_overdue
           FROM channel.outbound_deliveries GROUP BY adapter_kind ORDER BY adapter_kind`);
      await c.query(
        `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
         VALUES ($1, 'USER', $2, 'CHANNEL_DELIVERIES_RECONCILED', 'channel.outbound_deliveries', $5, $3::jsonb, $4)`,
        [user.tenantId, user.userId, JSON.stringify({ markedUnconfirmed: stale.rowCount }), user.correlationId, user.tenantId]);
      return { markedUnconfirmed: stale.rowCount ?? 0, byAdapter: report.rows, reconciledAt: new Date().toISOString() };
    });
  }

  /** Métricas por proveedor y canal (últimas 24 h): entradas, salidas por estado, latencia, rechazos de webhook. */
  async metrics(user: AuthUser) {
    return this.tx(user, async (c) => {
      const r = await c.query(
        `SELECT ca.id AS channel_account_id, ca.account_name, ca.channel_type, ca.provider, ca.adapter_kind, ca.integration_mode, ca.status,
                (SELECT count(*) FROM channel.provider_webhook_events e WHERE e.channel_account_id = ca.id AND e.received_at > now() - interval '24 hours' AND e.processing_status = 'PROCESSED')::int AS inbound_24h,
                (SELECT count(*) FROM channel.provider_webhook_events e WHERE e.channel_account_id = ca.id AND e.received_at > now() - interval '24 hours' AND e.processing_status = 'FAILED')::int AS inbound_failed_24h,
                (SELECT coalesce(jsonb_object_agg(s.status, s.n), '{}'::jsonb) FROM (
                   SELECT status, count(*)::int AS n FROM channel.outbound_deliveries d WHERE d.channel_account_id = ca.id AND d.created_at > now() - interval '24 hours' GROUP BY status) s) AS outbound_by_status_24h,
                (SELECT round(avg(a.latency_ms))::int FROM channel.channel_delivery_attempts a WHERE a.channel_account_id = ca.id AND a.created_at > now() - interval '24 hours') AS avg_send_latency_ms,
                (SELECT count(*) FROM channel.channel_delivery_attempts a WHERE a.channel_account_id = ca.id AND a.created_at > now() - interval '24 hours' AND a.delivery_status = 'RATE_LIMITED')::int AS provider_rate_limited_24h,
                (SELECT extract(epoch FROM now() - min(d.next_attempt_at))::int FROM channel.outbound_deliveries d WHERE d.channel_account_id = ca.id AND d.status = 'QUEUED') AS oldest_queued_age_sec
           FROM channel.channel_accounts ca WHERE ca.data_origin = 'OPERATIONAL' ORDER BY ca.channel_type, ca.account_name`);
      return { windowHours: 24, items: r.rows, generatedAt: new Date().toISOString() };
    });
  }
}

const parseOr400 = <S extends z.ZodTypeAny>(schema: S, body: unknown): z.infer<S> => {
  const p = schema.safeParse(body);
  if (!p.success) throw new BadRequestException(p.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', '));
  return p.data;
};

@ApiTags('Canales, Conectores e Ingreso Omnicanal')
@Controller()
export class ChannelsController {
  constructor(@Inject(ChannelsService) private readonly service: ChannelsService) {}

  @Post('webhooks/inbound/:channelAccountId')
  @HttpCode(200)
  @UseGuards(RateLimit(300, 60_000))
  @ApiOperation({ summary: 'Webhook genérico firmado (HMAC-SHA256 + marca de tiempo anti-replay). Persiste antes de confirmar.' })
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

  @Get('webhooks/whatsapp/:channelAccountId')
  @UseGuards(RateLimit(60, 60_000))
  @ApiOperation({ summary: 'Verificación del webhook de WhatsApp Cloud API (hub.challenge)' })
  async whatsappVerify(@Param('channelAccountId') id: string, @Query() query: Record<string, unknown>) {
    return this.service.metaVerify(id, query);
  }

  @Post('webhooks/whatsapp/:channelAccountId')
  @HttpCode(200)
  @UseGuards(RateLimit(600, 60_000))
  @ApiOperation({ summary: 'Webhook de WhatsApp Cloud API firmado con X-Hub-Signature-256 (mensajes y estados)' })
  whatsappReceive(
    @Param('channelAccountId') id: string,
    @Req() req: Request & { rawBody?: Buffer; correlationId?: string },
    @Headers('x-hub-signature-256') signature?: string,
  ) {
    if (!req.rawBody) throw new UnauthorizedException('Firma de webhook inválida');
    return this.service.metaReceive(id, req.rawBody.toString('utf8'), signature, req.correlationId ?? randomUUID());
  }

  @Post('webhooks/brevo/:channelAccountId')
  @HttpCode(200)
  @UseGuards(RateLimit(600, 60_000))
  @ApiOperation({ summary: 'Webhook transaccional de Brevo (estados de correo) autenticado con token en cabecera personalizada' })
  brevoReceive(
    @Param('channelAccountId') id: string,
    @Req() req: Request & { rawBody?: Buffer; correlationId?: string },
    @Headers(BREVO_WEBHOOK_TOKEN_HEADER) token?: string,
  ) {
    if (!req.rawBody) throw new UnauthorizedException('Token de webhook inválido');
    return this.service.brevoReceive(id, req.rawBody.toString('utf8'), token, req.correlationId ?? randomUUID());
  }

  @Get('api/v1/channel-accounts')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @RequirePermissions(PERMISSIONS.CHANNEL_ACCOUNTS_MANAGE)
  @ApiOperation({ summary: 'Cuentas de canal con origen, modo de integración y salud (sin exponer secretos)' })
  list(@CurrentUser() user: AuthUser) {
    return this.service.listAccounts(user);
  }

  @Post('api/v1/channel-accounts')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @RequirePermissions(PERMISSIONS.CHANNEL_ACCOUNTS_MANAGE)
  @ApiOperation({ summary: 'Crea una cuenta de canal en sandbox (queda CONFIGURING hasta pasar la prueba de conexión)' })
  create(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.service.createAccount(user, parseOr400(createAccountSchema, body));
  }

  @Post('api/v1/channel-accounts/:id/secret-refs')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @RequirePermissions(PERMISSIONS.CHANNEL_ACCOUNTS_MANAGE)
  @ApiOperation({ summary: 'Registra la REFERENCIA de un secreto (env:// o file://); nunca el valor' })
  secretRef(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.service.setSecretRef(user, id, parseOr400(secretRefSchema, body));
  }

  @Post('api/v1/channel-accounts/:id/test')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @RequirePermissions(PERMISSIONS.CHANNEL_ACCOUNTS_MANAGE)
  @ApiOperation({ summary: 'Prueba de conexión real por adaptador (no simula salud del proveedor)' })
  test(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.testAccount(user, id);
  }

  @Post('api/v1/channel-accounts/:id/activate')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @RequirePermissions(PERMISSIONS.CHANNEL_ACCOUNTS_MANAGE)
  @ApiOperation({ summary: 'Activa la cuenta solo si la prueba de conexión pasa en este momento' })
  activate(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.activateAccount(user, id);
  }

  @Post('api/v1/channel-accounts/:id/pause')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @RequirePermissions(PERMISSIONS.CHANNEL_ACCOUNTS_MANAGE)
  pause(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.pauseAccount(user, id);
  }

  @Post('api/v1/channel-accounts/:id/templates/sync')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @RequirePermissions(PERMISSIONS.CHANNEL_ACCOUNTS_MANAGE)
  @ApiOperation({ summary: 'Sincroniza plantillas desde el proveedor (APROBADO lo decide el proveedor)' })
  syncTemplates(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.syncTemplates(user, id);
  }

  @Get('api/v1/channel-accounts/:id/templates')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @RequirePermissions(PERMISSIONS.CHANNEL_ACCOUNTS_MANAGE)
  templates(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.listTemplates(user, id);
  }

  @Get('api/v1/channel-deliveries')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @RequirePermissions(PERMISSIONS.CHANNEL_ACCOUNTS_MANAGE)
  @ApiOperation({ summary: 'Entregas salientes con estado, motivo de bloqueo e intentos (destinatario enmascarado)' })
  deliveries(@CurrentUser() user: AuthUser, @Query('status') status?: string, @Query('channelAccountId') channelAccountId?: string) {
    if (channelAccountId && !/^[0-9a-f-]{36}$/i.test(channelAccountId)) throw new BadRequestException('channelAccountId inválido');
    return this.service.listDeliveries(user, { status, channelAccountId });
  }

  @Post('api/v1/channel-deliveries/:id/retry')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @RequirePermissions(PERMISSIONS.CHANNEL_ACCOUNTS_MANAGE)
  retry(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.service.retryDelivery(user, id, parseOr400(retrySchema, body ?? {}));
  }

  @Post('api/v1/channel-deliveries/reconcile')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @RequirePermissions(PERMISSIONS.CHANNEL_ACCOUNTS_MANAGE)
  reconcile(@CurrentUser() user: AuthUser) {
    return this.service.reconcile(user);
  }

  @Get('api/v1/channel-metrics')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @RequirePermissions(PERMISSIONS.CHANNEL_ACCOUNTS_MANAGE)
  @ApiOperation({ summary: 'Métricas por proveedor y canal (24 h)' })
  metrics(@CurrentUser() user: AuthUser) {
    return this.service.metrics(user);
  }

  @Post('api/v1/webhooks/simulate')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @RequirePermissions(PERMISSIONS.CHANNEL_ACCOUNTS_MANAGE)
  @ApiOperation({ summary: 'Sandbox: inyecta un mensaje entrante por el mismo pipeline (solo cuentas sandbox; firma no verificada)' })
  simulate(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.service.simulate(user, parseOr400(simulateSchema, body));
  }
}

@Module({
  controllers: [ChannelsController, WebchatController],
  providers: [ChannelsService, WebchatService],
  exports: [ChannelsService],
})
export class ChannelsModule {}
