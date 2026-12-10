import { PoolClient } from 'pg';
import { classifyInboundText } from '../ai/policy';
import { enqueueDomainEvent } from '../messaging/domain-events';
import {
  AdapterMessage,
  AdapterStatus,
  canonicalMessageSchema,
  canonicalStatusSchema,
  completeEvent,
} from './canonical';
import { consentPurposeFor, nextDeliveryStatus } from './send-policy';

/**
 * Fase 8 — Pipeline común de entrada (Blueprint §5.1 pasos 1–9). Lo usan la API (webhooks firmados,
 * chat web) y el worker (sondeo IMAP). Todo ocurre en la transacción del llamador, con contexto de
 * tenant (RLS): dedupe → contrato canónico validado → contacto determinista → conversación →
 * mensaje → consentimiento por palabra clave → clasificación → evento de proveedor → outbox → auditoría.
 * La emisión en tiempo real la hace el llamador DESPUÉS del COMMIT.
 */
export interface InboundCtx {
  tenantId: string;
  actorId: string | null;
  correlationId: string;
}

export interface InboundAccount {
  id: string;
  channelType: string;
  provider: string;
}

export interface IngestOptions {
  signatureVerified: boolean;
  /** Chat web: la sesión ya fija contacto y conversación (no se deducen del identificador). */
  contactId?: string | null;
  conversationId?: string | null;
  /** Adjuntos con contenido recibido y analizado (correo). Índice alineado con ev.attachments. */
  attachmentStorage?: Array<{ storageUri: string; avStatus: 'CLEAN' | 'INFECTED' | 'ERROR' | 'PENDING' } | null>;
}

export type IngestResult =
  | { duplicate: true; status: 'DUPLICATE'; webhookEventId: string; conversationId: string | null; messageId: null }
  | {
      duplicate: false;
      status: 'PROCESSED';
      webhookEventId: string;
      contactId: string;
      conversationId: string;
      messageId: string;
      messageCreatedAt: string;
      newConversation: boolean;
      consentChange: 'REVOKED' | 'GRANTED' | null;
      classification: ReturnType<typeof classifyInboundText>;
      correlationId: string;
    };

const CONTENT_TYPE: Record<string, string> = {
  TEXT: 'TEXT', HTML: 'HTML', IMAGE: 'IMAGE', AUDIO: 'AUDIO', DOCUMENT: 'DOCUMENT', EVENT: 'EVENT', UNSUPPORTED: 'TEXT',
};

export async function ingestMessage(
  client: PoolClient,
  ctx: InboundCtx,
  account: InboundAccount,
  ev: AdapterMessage,
  opts: IngestOptions,
): Promise<IngestResult> {
  const canonical = canonicalMessageSchema.parse(
    completeEvent(ev, { tenantId: ctx.tenantId, channelAccountId: account.id, channelType: account.channelType, provider: account.provider, correlationId: ctx.correlationId }),
  );

  // Serializa entregas concurrentes del mismo evento (at-least-once → efecto único)
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${account.id}:${canonical.providerEventId}`]);
  const dup = await client.query<{ id: string; normalized_envelope: { conversationId?: string } | null }>(
    `SELECT id, normalized_envelope FROM channel.provider_webhook_events
     WHERE channel_account_id = $1 AND provider_event_id = $2 AND processing_status <> 'FAILED' LIMIT 1`,
    [account.id, canonical.providerEventId],
  );
  if (dup.rows[0]) {
    return { duplicate: true, status: 'DUPLICATE', webhookEventId: dup.rows[0].id, conversationId: dup.rows[0].normalized_envelope?.conversationId ?? null, messageId: null };
  }

  const identity = canonical.contactIdentifiers[0];
  const contactId = opts.contactId ?? (await resolveContact(client, ctx.tenantId, identity.type, identity.value, canonical.contactDisplayName, account.channelType));
  const { conversationId, created } = await resolveConversation(client, ctx.tenantId, contactId, account, canonical.externalConversationId, canonical.locale, opts.conversationId ?? null);

  const msg = await client.query<{ id: string; created_at: string }>(
    `INSERT INTO conversation.messages (
       tenant_id, conversation_id, channel_account_id, channel_type, external_message_id, direction,
       sender_type, sender_contact_id, content_type, body_text, body_structured, locale, provider_metadata, correlation_id, sent_at
     ) VALUES ($1, $2, $3, $4::channel.channel_type, $5, 'INBOUND', 'CONTACT', $6, $7, $8, $9::jsonb, $10, $11::jsonb, $12, $13::timestamptz)
     RETURNING id, created_at::text AS created_at`,
    [
      ctx.tenantId, conversationId, account.id, account.channelType, canonical.externalMessageId, contactId,
      CONTENT_TYPE[canonical.content.type] ?? 'TEXT', canonical.content.text,
      canonical.content.subject ? JSON.stringify({ subject: canonical.content.subject }) : null,
      canonical.locale, JSON.stringify({ contractVersion: canonical.contractVersion, ...canonical.providerMetadata }),
      ctx.correlationId, canonical.timestamps.occurredAt,
    ],
  );
  const messageId = msg.rows[0].id;
  const messageCreatedAt = msg.rows[0].created_at;

  // Adjuntos: solo metadatos + referencia; el contenido se analizó antes (correo) o no se descargó (WhatsApp)
  for (const [i, a] of canonical.attachments.entries()) {
    const st = opts.attachmentStorage?.[i];
    if (!st || !a.sha256) continue;
    await client.query(
      `INSERT INTO conversation.message_attachments (tenant_id, message_id, message_created_at, file_name, mime_type, file_size_bytes, sha256_hash, storage_uri, av_scan_status, av_scanned_at)
       VALUES ($1, $2, $3::timestamptz, $4, $5, $6, $7, $8, $9::text, CASE WHEN $9::text = 'PENDING' THEN NULL ELSE now() END)`,
      [ctx.tenantId, messageId, messageCreatedAt, a.fileName ?? 'adjunto', a.mimeType, a.sizeBytes, a.sha256, st.storageUri, st.avStatus],
    );
  }

  // Consentimiento por palabra clave: el mensaje ES la palabra (STOP/BAJA/ALTA). Sin respuesta automática.
  let consentChange: 'REVOKED' | 'GRANTED' | null = null;
  const purpose = consentPurposeFor(account.channelType);
  if (purpose && (canonical.consentContext.optOutKeyword || canonical.consentContext.optInKeyword)) {
    consentChange = canonical.consentContext.optOutKeyword ? 'REVOKED' : 'GRANTED';
    await client.query(
      `INSERT INTO crm.consent_records (tenant_id, contact_id, consent_purpose, channel_type, status, legal_basis, policy_version, capture_source, evidence_ref, granted_at, revoked_at)
       VALUES ($1, $2, $3, $4::channel.channel_type, $5, $6, 'channel-keyword-v1', 'CHANNEL_KEYWORD', $7,
               CASE WHEN $5 = 'GRANTED' THEN now() END, CASE WHEN $5 = 'REVOKED' THEN now() END)`,
      [ctx.tenantId, contactId, purpose, account.channelType, consentChange, consentChange === 'REVOKED' ? 'CONTACT_REQUEST' : 'CONSENT', `conversation.messages:${messageId}`],
    );
  }

  const classification = classifyInboundText(canonical.content.text);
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
    // Política (§6.3): A → bot; B/C/D → requiere persona (hoy nada es nivel A: autoenvío deshabilitado)
    const next = classification.automationLevel === 'LEVEL_A_AUTO_SEND' ? 'BOT_ACTIVE' : 'WAITING_HUMAN';
    await client.query(`UPDATE conversation.conversations SET status = 'CLASSIFYING' WHERE id = $1`, [conversationId]);
    await client.query(`UPDATE conversation.conversations SET status = $2::conversation.conversation_status WHERE id = $1`, [conversationId, next]);
  }

  const envelope = {
    ...canonical,
    schemaVersion: '1.1.0',
    conversationId,
    messageId,
    classification: { intent: classification.intent, automationLevel: classification.automationLevel, riskLevel: classification.riskLevel },
  };
  const wh = await client.query<{ id: string }>(
    `INSERT INTO channel.provider_webhook_events (
       tenant_id, channel_account_id, channel_type, provider, provider_event_id, event_type,
       signature_verified, processing_status, raw_payload_ref, normalized_envelope, correlation_id, processed_at
     ) VALUES ($1, $2, $3::channel.channel_type, $4, $5, 'message.received', $6, 'PROCESSED', $7, $8::jsonb, $9, now())
     RETURNING id`,
    [ctx.tenantId, account.id, account.channelType, account.provider, canonical.providerEventId, opts.signatureVerified, canonical.rawPayloadRef, JSON.stringify(envelope), ctx.correlationId],
  );

  await enqueueDomainEvent(client, ctx.tenantId, 'ChannelMessageReceived', conversationId,
    { webhookEventId: wh.rows[0].id, messageId, correlationId: ctx.correlationId },
    { dedupeKey: `channel-message:${wh.rows[0].id}` });
  await client.query(
    `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
     VALUES ($1, $2, $3, 'CHANNEL_MESSAGE_RECEIVED', 'conversation.messages', $4, $5::jsonb, $6)`,
    [
      ctx.tenantId, ctx.actorId ? 'USER' : 'SYSTEM', ctx.actorId, messageId,
      JSON.stringify({ conversationId, channelType: account.channelType, signatureVerified: opts.signatureVerified, newConversation: created, consentChange, attachments: canonical.attachments.length }),
      ctx.correlationId,
    ],
  );

  return {
    duplicate: false, status: 'PROCESSED', webhookEventId: wh.rows[0].id, contactId, conversationId, messageId,
    messageCreatedAt, newConversation: created, consentChange, classification, correlationId: ctx.correlationId,
  };
}

/** Registra un evento fallido (estado FAILED) para reproceso auditado. Transacción propia del llamador. */
export async function recordFailedInbound(client: PoolClient, ctx: InboundCtx, account: InboundAccount, providerEventId: string, signatureVerified: boolean, error: string) {
  await client.query(
    `INSERT INTO channel.provider_webhook_events (
       tenant_id, channel_account_id, channel_type, provider, provider_event_id, event_type,
       signature_verified, processing_status, raw_payload_ref, correlation_id, error_detail
     ) VALUES ($1, $2, $3::channel.channel_type, $4, $5, 'message.received', $6, 'FAILED', $7, $8, $9)`,
    [
      ctx.tenantId, account.id, account.channelType, account.provider, providerEventId, signatureVerified,
      `vault://raw-payloads/${ctx.tenantId}/${account.id}/${encodeURIComponent(providerEventId)}`,
      ctx.correlationId, error.slice(0, 500),
    ],
  );
}

/**
 * Candado hasta el final de la transacción. Con READ COMMITTED, la consulta posterior ya ve lo que
 * confirmó quien lo tenía, de modo que «buscar y, si no existe, crear» produce un solo registro (F13-02).
 * Orden fijo para no bloquearse entre sí: evento → identidad → contacto.
 */
const lockInbound = (client: PoolClient, ...key: string[]) =>
  client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(key)]);

/** Matching determinista por identificador de canal; nunca por nombre (Blueprint §5.5). */
async function resolveContact(client: PoolClient, tenantId: string, identityType: string, normalized: string, displayName: string | null, channelType: string): Promise<string> {
  await lockInbound(client, 'inbound-identity', tenantId, identityType, normalized);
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
    [tenantId, displayName?.trim() || 'Contacto sin nombre', channelType],
  );
  await client.query(
    `INSERT INTO crm.contact_identities (
       tenant_id, contact_id, identity_type, raw_value, normalized_value, source_channel,
       is_primary, is_verified, match_method, confidence_score
     ) VALUES ($1, $2, $3, $4, $4, $5::channel.channel_type, true, false, 'DETERMINISTIC', 1)`,
    [tenantId, contact.rows[0].id, identityType, normalized, channelType],
  );
  return contact.rows[0].id;
}

async function resolveConversation(
  client: PoolClient, tenantId: string, contactId: string, account: InboundAccount,
  externalConversationId: string | null, locale: string | null, forced: string | null,
): Promise<{ conversationId: string; created: boolean }> {
  // Por contacto y no por identidad: un contacto fusionado puede escribir desde dos identidades a la vez
  await lockInbound(client, 'inbound-conversation', tenantId, contactId, account.id);
  if (forced) {
    const ok = await client.query(
      `SELECT 1 FROM conversation.conversations WHERE id = $1 AND channel_account_id = $2 AND status NOT IN ('RESOLVED','CLOSED','ABANDONED','FAILED')`,
      [forced, account.id],
    );
    if (ok.rows[0]) return { conversationId: forced, created: false };
  }
  const open = await client.query<{ id: string }>(
    `SELECT id FROM conversation.conversations
     WHERE contact_id = $1 AND channel_account_id = $2
       AND status NOT IN ('RESOLVED','CLOSED','ABANDONED','FAILED')
       AND ($3::text IS NULL OR external_conversation_id IS NULL OR external_conversation_id = $3)
     ORDER BY started_at DESC LIMIT 1`,
    [contactId, account.id, externalConversationId],
  );
  if (open.rows[0]) return { conversationId: open.rows[0].id, created: false };
  const conv = await client.query<{ id: string }>(
    `INSERT INTO conversation.conversations (
       tenant_id, contact_id, channel_account_id, channel_type, external_conversation_id, status, detected_language
     ) VALUES ($1, $2, $3, $4::channel.channel_type, $5, 'NEW', COALESCE($6::text, 'es')) RETURNING id`,
    [tenantId, contactId, account.id, account.channelType, externalConversationId, locale],
  );
  return { conversationId: conv.rows[0].id, created: true };
}

export interface StatusResult {
  duplicate: boolean;
  applied: boolean;
  deliveryId: string | null;
  conversationId: string | null;
  status: string | null;
  reason: string | null;
}

/**
 * Aplica un estado reportado (callback de WhatsApp, rebote de correo, acuse del widget). Monótono:
 * nunca retrocede (READ no vuelve a SENT) y un FAILED tardío tras DELIVERED se registra pero no se aplica.
 * Todos los estados, aplicados o no, quedan en delivery_status_events (evidencia de fuera de orden).
 */
export async function ingestStatus(
  client: PoolClient,
  ctx: InboundCtx,
  account: InboundAccount,
  st: AdapterStatus,
  match: { deliveryId?: string } = {},
): Promise<StatusResult> {
  const canonical = canonicalStatusSchema.parse(
    completeEvent(st, { tenantId: ctx.tenantId, channelAccountId: account.id, channelType: account.channelType, provider: account.provider, correlationId: ctx.correlationId }),
  );
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${account.id}:status:${canonical.providerEventId}`]);
  const seen = await client.query(`SELECT 1 FROM channel.delivery_status_events WHERE channel_account_id = $1 AND provider_event_id = $2`, [account.id, canonical.providerEventId]);
  if (seen.rows[0]) return { duplicate: true, applied: false, deliveryId: null, conversationId: null, status: null, reason: 'DUPLICATE' };

  const d = await client.query<{ id: string; status: string; message_id: string; message_created_at: string; conversation_id: string }>(
    match.deliveryId
      ? `SELECT id, status, message_id, message_created_at::text AS message_created_at, conversation_id FROM channel.outbound_deliveries WHERE id = $2 AND channel_account_id = $1 FOR UPDATE`
      : `SELECT id, status, message_id, message_created_at::text AS message_created_at, conversation_id FROM channel.outbound_deliveries WHERE channel_account_id = $1 AND provider_message_id = $2 FOR UPDATE`,
    [account.id, match.deliveryId ?? canonical.providerMessageId],
  );
  const delivery = d.rows[0];
  let applied = false;
  let reason: string | null = null;
  let newStatus: string | null = null;
  if (!delivery) {
    reason = 'DELIVERY_NOT_FOUND';
  } else {
    const n = nextDeliveryStatus(delivery.status, canonical.status);
    applied = n.applied;
    reason = n.reason;
    newStatus = n.status;
    if (n.applied) {
      await client.query(
        `UPDATE channel.outbound_deliveries
            SET status = $2, status_at = now(), updated_at = now(), locked_until = NULL,
                last_error_code = CASE WHEN $2 = 'FAILED' THEN $3 ELSE last_error_code END,
                last_error_message = CASE WHEN $2 = 'FAILED' THEN $4 ELSE last_error_message END
          WHERE id = $1`,
        [delivery.id, n.status, canonical.error?.code ?? null, canonical.error?.title ?? null],
      );
      await client.query(
        `INSERT INTO conversation.message_delivery_statuses (tenant_id, message_id, message_created_at, provider_message_id, status, provider_error_code, provider_error_message, status_at)
         VALUES ($1, $2, $3::timestamptz, $4, $5, $6, $7, $8::timestamptz)`,
        [ctx.tenantId, delivery.message_id, delivery.message_created_at, canonical.providerMessageId,
          canonical.status === 'FAILED' && canonical.error?.code === 'BOUNCED' ? 'BOUNCED' : canonical.status,
          canonical.error?.code ?? null, canonical.error?.title ?? null, canonical.occurredAt],
      );
    }
  }
  await client.query(
    `INSERT INTO channel.delivery_status_events (tenant_id, delivery_id, channel_account_id, provider_message_id, provider_event_id, status, provider_timestamp, error_code, error_title, applied, ignored_reason, correlation_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8, $9, $10, $11, $12)`,
    [ctx.tenantId, delivery?.id ?? null, account.id, canonical.providerMessageId, canonical.providerEventId, canonical.status,
      canonical.occurredAt, canonical.error?.code ?? null, canonical.error?.title ?? null, applied, applied ? null : reason, ctx.correlationId],
  );
  return { duplicate: false, applied, deliveryId: delivery?.id ?? null, conversationId: delivery?.conversation_id ?? null, status: newStatus, reason };
}

/**
 * Baja notificada por el proveedor (queja de spam o desuscripción en Brevo). Revoca EMAIL_MESSAGING del
 * contacto de la conversación de la entrega: protege al contacto (bloquea envíos posteriores) y nunca
 * concede nada. Idempotente por evento del proveedor (evidence_ref).
 */
export async function ingestProviderOptOut(
  client: PoolClient,
  ctx: InboundCtx,
  account: InboundAccount,
  ev: { providerEventId: string; providerMessageId: string; reason: string },
): Promise<{ applied: boolean; reason: string | null; conversationId: string | null }> {
  const evidence = `provider-event:${account.id}:${ev.providerEventId}`.slice(0, 500);
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [evidence]);
  const seen = await client.query(`SELECT 1 FROM crm.consent_records WHERE evidence_ref = $1 LIMIT 1`, [evidence]);
  if (seen.rows[0]) return { applied: false, reason: 'DUPLICATE', conversationId: null };
  const d = await client.query<{ conversation_id: string; contact_id: string | null }>(
    `SELECT d.conversation_id, c.contact_id FROM channel.outbound_deliveries d
       JOIN conversation.conversations c ON c.id = d.conversation_id
      WHERE d.channel_account_id = $1 AND d.provider_message_id = $2 LIMIT 1`,
    [account.id, ev.providerMessageId],
  );
  const row = d.rows[0];
  const purpose = consentPurposeFor(account.channelType);
  if (!row?.contact_id || !purpose) return { applied: false, reason: row ? 'NO_CONTACT' : 'DELIVERY_NOT_FOUND', conversationId: row?.conversation_id ?? null };
  await client.query(
    `INSERT INTO crm.consent_records (tenant_id, contact_id, consent_purpose, channel_type, status, legal_basis, policy_version, capture_source, evidence_ref, revoked_at)
     VALUES ($1, $2, $3, $4::channel.channel_type, 'REVOKED', 'CONTACT_REQUEST', 'provider-optout-v1', $5, $6, now())`,
    [ctx.tenantId, row.contact_id, purpose, account.channelType, `PROVIDER_${ev.reason}`.slice(0, 60), evidence],
  );
  await client.query(
    `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
     VALUES ($1, 'SYSTEM', NULL, 'CHANNEL_PROVIDER_OPT_OUT', 'channel.channel_accounts', $2, $3::jsonb, $4)`,
    [ctx.tenantId, account.id, JSON.stringify({ reason: ev.reason, conversationId: row.conversation_id }), ctx.correlationId],
  );
  return { applied: true, reason: null, conversationId: row.conversation_id };
}
