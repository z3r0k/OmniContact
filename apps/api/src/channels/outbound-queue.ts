import { PoolClient } from 'pg';
import { ConsentState, consentPurposeFor, evaluateSendPolicy, SendDecision } from './send-policy';

/**
 * Fase 8 — Encolado de entregas salientes. El mensaje del asesor se guarda siempre (queda en el
 * historial); la ENTREGA es un registro aparte con estado y motivo. Si la política bloquea, la entrega
 * queda BLOCKED con el motivo visible para el asesor; nunca se envía «por si acaso».
 * Chat web: el widget lee de la propia plataforma, así que la entrega nace SENT (el widget confirma
 * DELIVERED/READ). WhatsApp y correo: QUEUED para el worker de entregas.
 */
export interface TemplateRef {
  name: string;
  language: string;
  parameters: string[];
}

export interface SendFactsRow {
  accountId: string;
  adapterKind: string;
  integrationMode: string;
  dataOrigin: string;
  accountStatus: string;
  channelType: string;
  provider: string;
  config: Record<string, unknown>;
  contactId: string | null;
  recipient: string | null;
  webchatSessionId: string | null;
  decision: SendDecision;
}

/** Consentimiento vigente del contacto para el canal. El registro más reciente manda (una baja posterior anula un alta anterior). */
export async function loadChannelConsent(client: PoolClient, contactId: string | null, channelType: string, now: Date = new Date()): Promise<ConsentState> {
  const purpose = consentPurposeFor(channelType);
  if (!purpose || !contactId) return 'NONE';
  const cr = await client.query<{ status: ConsentState; expires_at: Date | null }>(
    `SELECT status, expires_at FROM crm.consent_records WHERE contact_id = $1 AND consent_purpose = $2
      ORDER BY created_at DESC LIMIT 1`,
    [contactId, purpose],
  );
  const row = cr.rows[0];
  return !row ? 'NONE' : row.status === 'GRANTED' && row.expires_at && row.expires_at <= now ? 'EXPIRED' : row.status;
}

export async function loadSendFacts(
  client: PoolClient,
  conversationId: string,
  template: TemplateRef | null,
  now: Date = new Date(),
): Promise<SendFactsRow> {
  const r = await client.query<{
    account_id: string; adapter_kind: string; integration_mode: string; data_origin: string; status: string;
    channel_type: string; provider: string; config: Record<string, unknown> | null; contact_id: string | null;
    verified_only: boolean;
  }>(
    `SELECT ca.id AS account_id, ca.adapter_kind, ca.integration_mode, ca.data_origin, ca.status, c.channel_type::text,
            ca.provider, ca.config, c.contact_id,
            COALESCE(c.metadata->>'requireVerifiedRecipient', 'false') = 'true' AS verified_only
       FROM conversation.conversations c
       JOIN channel.channel_accounts ca ON ca.tenant_id = c.tenant_id AND ca.id = c.channel_account_id
      WHERE c.id = $1`,
    [conversationId],
  );
  const a = r.rows[0];
  if (!a) throw new Error('CONVERSATION_NOT_FOUND');

  const identityType = a.adapter_kind === 'META_WHATSAPP_CLOUD' ? 'WHATSAPP_ID' : a.adapter_kind === 'SMTP_IMAP' || a.adapter_kind === 'BREVO_API' ? 'EMAIL' : null;
  let recipient: string | null = null;
  if (identityType && a.contact_id) {
    const id = await client.query<{ normalized_value: string }>(
      `SELECT normalized_value FROM crm.contact_identities WHERE contact_id = $1 AND identity_type = $2 AND (is_verified OR NOT $3::boolean)
        ORDER BY is_verified DESC, is_primary DESC, created_at ASC LIMIT 1`,
      [a.contact_id, identityType, a.verified_only],
    );
    recipient = id.rows[0]?.normalized_value ?? null;
  }

  const consent = await loadChannelConsent(client, a.contact_id, a.channel_type, now);

  const last = await client.query<{ at: Date | null }>(
    `SELECT max(sent_at) AS at FROM conversation.messages WHERE conversation_id = $1 AND direction = 'INBOUND'`,
    [conversationId],
  );

  let templateApproved = false;
  if (template) {
    const t = await client.query(
      `SELECT 1 FROM channel.message_templates WHERE channel_account_id = $1 AND template_name = $2 AND language_code = $3
          AND provider_status = 'APPROVED' AND source = 'PROVIDER_SYNC' AND parameter_count = $4`,
      [a.account_id, template.name, template.language, template.parameters.length],
    );
    templateApproved = Boolean(t.rows[0]);
  }

  let webchatSessionId: string | null = null;
  let webchatActive = false;
  let webchatNotice = false;
  if (a.adapter_kind === 'OMNICONTACT_WEBCHAT') {
    const s = await client.query<{ id: string; active: boolean; notice: boolean }>(
      `SELECT id, (revoked_at IS NULL AND expires_at > now()) AS active, ai_notice_accepted_at IS NOT NULL AS notice
         FROM channel.webchat_sessions WHERE conversation_id = $1 ORDER BY last_seen_at DESC LIMIT 1`,
      [conversationId],
    );
    webchatSessionId = s.rows[0]?.id ?? null;
    webchatActive = Boolean(s.rows[0]?.active);
    webchatNotice = Boolean(s.rows[0]?.notice);
    recipient = webchatSessionId;
  }

  let decision = evaluateSendPolicy({
    adapterKind: a.adapter_kind,
    integrationMode: a.integration_mode,
    accountActive: a.status === 'ACTIVE',
    dataOrigin: a.data_origin,
    channelConsent: consent,
    lastInboundAt: last.rows[0]?.at ?? null,
    isTemplate: Boolean(template),
    templateApproved,
    webchatSessionActive: webchatActive,
    webchatAiNoticeAccepted: webchatNotice,
    now,
  });
  if (decision.allowed && !recipient) decision = { allowed: false, reason: a.verified_only ? 'RECIPIENT_NOT_VERIFIED' : 'RECIPIENT_IDENTITY_MISSING' };

  return {
    accountId: a.account_id, adapterKind: a.adapter_kind, integrationMode: a.integration_mode, dataOrigin: a.data_origin,
    accountStatus: a.status, channelType: a.channel_type, provider: a.provider, config: a.config ?? {},
    contactId: a.contact_id, recipient, webchatSessionId, decision,
  };
}

export interface EnqueuedDelivery {
  deliveryId: string;
  status: 'QUEUED' | 'SENT' | 'BLOCKED';
  blockReason: string | null;
  adapterKind: string;
  webchatSessionId: string | null;
}

export async function enqueueOutboundDelivery(
  client: PoolClient,
  ctx: { tenantId: string; correlationId: string },
  m: { messageId: string; messageCreatedAt: Date | string; conversationId: string; template: TemplateRef | null; caseCommunicationId?: string },
): Promise<EnqueuedDelivery> {
  const f = await loadSendFacts(client, m.conversationId, m.template);
  const status: EnqueuedDelivery['status'] = !f.decision.allowed ? 'BLOCKED' : f.adapterKind === 'OMNICONTACT_WEBCHAT' ? 'SENT' : 'QUEUED';
  const ins = await client.query<{ id: string }>(
    `INSERT INTO channel.outbound_deliveries (
       tenant_id, message_id, message_created_at, conversation_id, channel_account_id, adapter_kind, recipient_ref,
       status, block_reason, idempotency_key, provider_message_id, correlation_id, case_communication_id
     ) VALUES ($1, $2::uuid, $3::timestamptz, $4, $5, $6, $7, $8::text, $9, $10, CASE WHEN $8::text = 'SENT' THEN $12::text END, $11, $13)
     RETURNING id`,
    [
      ctx.tenantId, m.messageId, m.messageCreatedAt, m.conversationId, f.accountId, f.adapterKind, f.recipient ?? '(sin destinatario)',
      status, f.decision.allowed ? null : f.decision.reason, `msg:${m.messageId}`, ctx.correlationId,
      // Chat web: el «ID de proveedor» es el propio mensaje (los acuses del widget lo referencian)
      m.messageId,
      // F13-07: la base copia el estado de esta entrega a la comunicación del caso
      m.caseCommunicationId ?? null,
    ],
  );
  if (status === 'BLOCKED') {
    await client.query(
      `INSERT INTO audit.audit_events (tenant_id, actor_type, action, resource_type, resource_id, after_redacted, correlation_id)
       VALUES ($1, 'SYSTEM', 'CHANNEL_DELIVERY_BLOCKED', 'channel.outbound_deliveries', $2, $3::jsonb, $4)`,
      [ctx.tenantId, ins.rows[0].id, JSON.stringify({ reason: f.decision.reason, adapterKind: f.adapterKind, channelType: f.channelType }), ctx.correlationId],
    );
  }
  return { deliveryId: ins.rows[0].id, status, blockReason: f.decision.allowed ? null : f.decision.reason, adapterKind: f.adapterKind, webchatSessionId: f.webchatSessionId };
}
