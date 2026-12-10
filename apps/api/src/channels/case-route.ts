import { PoolClient } from 'pg';
import { loadChannelConsent, loadSendFacts } from './outbound-queue';
import { evaluateSendPolicy } from './send-policy';

/**
 * F13-07 — Por dónde se envía la respuesta de un caso PQRS.
 *  1. El canal del propio caso (la conversación de origen), si la política de envío lo permite.
 *  2. Si no se puede usar, el correo VERIFICADO del cliente.
 *  3. Si el cliente se dio de baja del canal del caso, NO se cambia de canal solo: queda bloqueada y se
 *     avisa, para que una persona elija el otro medio.
 * La política se evalúa otra vez justo antes de enviar (worker de entregas).
 */
export type RoutePreference = 'CASE_CHANNEL' | 'VERIFIED_EMAIL';

export interface RouteOption {
  route: RoutePreference;
  channelType: string | null;
  channelAccountId: string | null;
  conversationId: string | null;
  usable: boolean;
  reason: string | null;
  /** Destino enmascarado, para que quien revisa sepa a dónde va sin exponer el dato completo. */
  recipientMasked: string | null;
}

export interface CaseRoute {
  chosen: RouteOption | null;
  /** Motivo del bloqueo cuando no hay ruta. */
  blockReason: string | null;
  /** La ruta elegida no es la pedida: se cambió porque el canal del caso no se puede usar. */
  fallbackFrom: string | null;
  caseChannel: RouteOption;
  verifiedEmail: RouteOption;
}

export interface CaseForRoute {
  id: string;
  contact_id: string;
  case_number: string;
  origin_conversation_id: string | null;
}

/** Límite de texto de WhatsApp Cloud API. */
const WHATSAPP_MAX_TEXT = 4096;
const EMAIL_ADAPTERS = ['SMTP_IMAP', 'BREVO_API'];

export function maskRecipient(value: string | null): string | null {
  if (!value) return null;
  const at = value.indexOf('@');
  if (at > 0) return `${value[0]}***${value.slice(at)}`;
  return value.length > 4 ? `***${value.slice(-4)}` : '***';
}

/** Texto exacto que recibe el cliente: en correo el radicado va en el asunto; en mensajería, al inicio. */
export function composeCaseMessage(channelType: string | null, caseNumber: string, subject: string, body: string): { subject: string; text: string } {
  const full = `[Radicado ${caseNumber}] ${subject}`;
  return channelType === null || channelType === 'EMAIL' ? { subject: full, text: body } : { subject: full, text: `Radicado ${caseNumber} — ${subject}\n\n${body}` };
}

export async function resolveCaseRoute(
  client: PoolClient, c: CaseForRoute, preference: RoutePreference, subject: string, body: string,
): Promise<CaseRoute> {
  const caseChannel = await caseChannelOption(client, c, subject, body);
  const verifiedEmail = await verifiedEmailOption(client, c);
  const out = (chosen: RouteOption | null, blockReason: string | null, fallbackFrom: string | null = null): CaseRoute =>
    ({ chosen, blockReason, fallbackFrom, caseChannel, verifiedEmail });

  if (preference === 'VERIFIED_EMAIL') return verifiedEmail.usable ? out(verifiedEmail, null) : out(null, verifiedEmail.reason);
  if (caseChannel.usable) return out(caseChannel, null);
  if (caseChannel.reason === 'CONTACT_OPTED_OUT') return out(null, 'CONTACT_OPTED_OUT');
  if (verifiedEmail.usable) return out(verifiedEmail, null, caseChannel.reason);
  return out(null, caseChannel.reason === 'CASE_WITHOUT_CONVERSATION' ? verifiedEmail.reason : caseChannel.reason);
}

async function caseChannelOption(client: PoolClient, c: CaseForRoute, subject: string, body: string): Promise<RouteOption> {
  const base: RouteOption = { route: 'CASE_CHANNEL', channelType: null, channelAccountId: null, conversationId: null, usable: false, reason: null, recipientMasked: null };
  if (!c.origin_conversation_id) return { ...base, reason: 'CASE_WITHOUT_CONVERSATION' };
  const conv = await client.query<{ contact_id: string }>(`SELECT contact_id FROM conversation.conversations WHERE id = $1`, [c.origin_conversation_id]);
  // La respuesta solo puede ir a la persona del caso
  if (conv.rows[0]?.contact_id !== c.contact_id) return { ...base, reason: 'CONVERSATION_OF_ANOTHER_CONTACT' };
  const f = await loadSendFacts(client, c.origin_conversation_id, null);
  const opt = { ...base, channelType: f.channelType, channelAccountId: f.accountId, conversationId: c.origin_conversation_id };
  if (!f.decision.allowed) return { ...opt, reason: f.decision.reason };
  if (f.channelType === 'WHATSAPP' && composeCaseMessage(f.channelType, c.case_number, subject, body).text.length > WHATSAPP_MAX_TEXT) {
    return { ...opt, reason: 'TEXT_TOO_LONG_FOR_CHANNEL' };
  }
  return { ...opt, usable: true, recipientMasked: f.channelType === 'WEB_CHAT' ? 'Chat web del cliente' : maskRecipient(f.recipient) };
}

async function verifiedEmailOption(client: PoolClient, c: CaseForRoute): Promise<RouteOption> {
  const base: RouteOption = { route: 'VERIFIED_EMAIL', channelType: 'EMAIL', channelAccountId: null, conversationId: null, usable: false, reason: null, recipientMasked: null };
  const id = await client.query<{ normalized_value: string }>(
    `SELECT normalized_value FROM crm.contact_identities WHERE contact_id = $1 AND identity_type = 'EMAIL' AND is_verified
      ORDER BY is_primary DESC, created_at ASC LIMIT 1`, [c.contact_id]);
  if (!id.rows[0]) return { ...base, reason: 'NO_VERIFIED_EMAIL' };
  const recipientMasked = maskRecipient(id.rows[0].normalized_value);
  const accounts = await client.query<{ id: string; adapter_kind: string; integration_mode: string; data_origin: string; status: string }>(
    `SELECT id, adapter_kind, integration_mode, data_origin, status FROM channel.channel_accounts
      WHERE channel_type = 'EMAIL' AND adapter_kind = ANY($1::text[]) ORDER BY (status = 'ACTIVE') DESC, created_at ASC, id`, [EMAIL_ADAPTERS]);
  if (!accounts.rows.length) return { ...base, recipientMasked, reason: 'NO_EMAIL_CHANNEL' };
  const consent = await loadChannelConsent(client, c.contact_id, 'EMAIL');
  let reason: string | null = null;
  for (const a of accounts.rows) {
    const d = evaluateSendPolicy({
      adapterKind: a.adapter_kind, integrationMode: a.integration_mode, accountActive: a.status === 'ACTIVE', dataOrigin: a.data_origin,
      channelConsent: consent, lastInboundAt: null, isTemplate: false, templateApproved: false,
      webchatSessionActive: false, webchatAiNoticeAccepted: false, now: new Date(),
    });
    if (d.allowed) return { ...base, recipientMasked, channelAccountId: a.id, usable: true };
    reason ??= d.reason;
  }
  return { ...base, recipientMasked, reason };
}

/**
 * Conversación que lleva la respuesta por correo cuando el caso no tiene una utilizable. Nace cerrada (no
 * ocupa la capacidad de nadie ni entra en colas) y con origen CASE_OUTBOUND (fuera de los KPI). Si el
 * cliente contesta, el correo abre una conversación nueva que sigue el reparto normal.
 */
export async function ensureCaseEmailConversation(client: PoolClient, tenantId: string, c: CaseForRoute, channelAccountId: string): Promise<string> {
  const found = await client.query<{ id: string }>(
    `SELECT id FROM conversation.conversations
      WHERE contact_id = $1 AND channel_account_id = $2 AND data_origin = 'CASE_OUTBOUND' AND metadata->>'caseId' = $3 LIMIT 1`,
    [c.contact_id, channelAccountId, c.id]);
  if (found.rows[0]) return found.rows[0].id;
  const r = await client.query<{ id: string }>(
    `INSERT INTO conversation.conversations (tenant_id, contact_id, channel_account_id, channel_type, status, closed_at, is_fcr_eligible, data_origin, metadata)
     VALUES ($1, $2, $3, 'EMAIL', 'CLOSED', now(), false, 'CASE_OUTBOUND', $4::jsonb) RETURNING id`,
    [tenantId, c.contact_id, channelAccountId, JSON.stringify({ purpose: 'PQRS_RESPONSE', caseId: c.id, requireVerifiedRecipient: true })]);
  return r.rows[0].id;
}
