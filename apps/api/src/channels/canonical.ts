import { z } from 'zod';

/**
 * Fase 8 — Contrato canónico de canal v1 (Blueprint §4.7). La lógica de negocio solo ve este contrato:
 * nunca el payload de Meta, del servidor de correo ni del widget. Cada adaptador lo produce al normalizar.
 *
 * Campos mínimos: tenantId, channelAccountId, channelType, provider, providerEventId, externalConversationId,
 * externalMessageId, contactIdentifiers, direction, senderType, eventType, content, attachments, timestamps,
 * locale, consentContext, providerMetadata, correlationId y rawPayloadRef (referencia protegida, no contenido).
 */
export const CANONICAL_CONTRACT_VERSION = 'channel-canonical-v1';

const identifier = z.object({
  type: z.enum(['WHATSAPP_ID', 'PHONE_E164', 'EMAIL', 'WEB_SESSION_ID', 'USERNAME']),
  value: z.string().min(1).max(320),
});

const attachment = z.object({
  fileName: z.string().max(255).nullable(),
  mimeType: z.string().max(120),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().length(64).nullable(),
  /** Resultado del antivirus cuando el adaptador recibe el contenido (correo). Sin contenido: NOT_RECEIVED. */
  scanStatus: z.enum(['CLEAN', 'INFECTED', 'SCAN_ERROR', 'NOT_SCANNED', 'NOT_RECEIVED']),
  providerRef: z.string().max(300).nullable(),
});

const base = {
  contractVersion: z.literal(CANONICAL_CONTRACT_VERSION),
  tenantId: z.string().uuid(),
  channelAccountId: z.string().uuid(),
  channelType: z.enum(['WHATSAPP', 'EMAIL', 'WEB_CHAT', 'TELEPHONY', 'VOICEBOT', 'SOCIAL_FACEBOOK', 'SOCIAL_INSTAGRAM', 'SOCIAL_X', 'OTHER']),
  provider: z.string().min(2).max(60),
  providerEventId: z.string().min(1).max(300),
  correlationId: z.string().min(1).max(120),
  rawPayloadRef: z.string().min(1).max(400),
  providerMetadata: z.record(z.unknown()).default({}),
};

export const canonicalMessageSchema = z.object({
  ...base,
  kind: z.literal('MESSAGE'),
  eventType: z.literal('message.received'),
  direction: z.literal('INBOUND'),
  senderType: z.literal('CONTACT'),
  externalConversationId: z.string().max(300).nullable(),
  externalMessageId: z.string().min(1).max(300),
  contactIdentifiers: z.array(identifier).min(1),
  contactDisplayName: z.string().max(200).nullable(),
  content: z.object({
    type: z.enum(['TEXT', 'HTML', 'IMAGE', 'AUDIO', 'DOCUMENT', 'EVENT', 'UNSUPPORTED']),
    text: z.string().max(16000),
    subject: z.string().max(500).nullable().default(null),
  }),
  attachments: z.array(attachment).max(20).default([]),
  timestamps: z.object({ occurredAt: z.string().datetime(), receivedAt: z.string().datetime() }),
  locale: z.string().max(10).nullable(),
  consentContext: z.object({
    /** El texto es una palabra clave de baja (STOP/BAJA/…): se registra la revocación del canal. */
    optOutKeyword: z.boolean(),
    /** El texto es una palabra clave de alta (START/ALTA/…). */
    optInKeyword: z.boolean(),
  }),
});

export const canonicalStatusSchema = z.object({
  ...base,
  kind: z.literal('STATUS'),
  eventType: z.literal('message.status'),
  providerMessageId: z.string().min(1).max(300),
  status: z.enum(['SENT', 'DELIVERED', 'READ', 'FAILED']),
  occurredAt: z.string().datetime(),
  error: z.object({ code: z.string().max(40), title: z.string().max(300) }).nullable(),
});

export type CanonicalMessage = z.infer<typeof canonicalMessageSchema>;
export type CanonicalStatus = z.infer<typeof canonicalStatusSchema>;
export type CanonicalEvent = CanonicalMessage | CanonicalStatus;
export type ContactIdentifier = z.infer<typeof identifier>;
export type CanonicalAttachment = z.infer<typeof attachment>;

/** Datos que el adaptador conoce; el pipeline completa tenant, cuenta y correlación. */
export type AdapterMessage = Omit<CanonicalMessage, 'tenantId' | 'channelAccountId' | 'channelType' | 'provider' | 'correlationId' | 'contractVersion' | 'rawPayloadRef'>;
export type AdapterStatus = Omit<CanonicalStatus, 'tenantId' | 'channelAccountId' | 'channelType' | 'provider' | 'correlationId' | 'contractVersion' | 'rawPayloadRef'>;

const OPT_OUT = new Set(['stop', 'baja', 'cancelar', 'unsubscribe', 'darme de baja', 'no mas mensajes', 'no más mensajes']);
const OPT_IN = new Set(['start', 'alta', 'suscribir', 'subscribe']);
const norm = (t: string) => t.trim().toLowerCase().replace(/[.!¡¿?]+/g, '').replace(/\s+/g, ' ');

/** Solo un mensaje que ES la palabra clave cuenta (no «¿cómo cancelo mi plan?»). */
export function consentKeywords(text: string): { optOutKeyword: boolean; optInKeyword: boolean } {
  const n = norm(text);
  return { optOutKeyword: OPT_OUT.has(n), optInKeyword: OPT_IN.has(n) };
}

export function normalizeIdentifier(type: ContactIdentifier['type'], raw: string): string {
  const v = raw.trim();
  if (type === 'EMAIL') return v.toLowerCase();
  if (type === 'PHONE_E164' || type === 'WHATSAPP_ID') {
    const digits = v.replace(/[^\d]/g, '');
    return digits ? `+${digits}` : v;
  }
  return v;
}

export function completeEvent<T extends AdapterMessage | AdapterStatus>(
  ev: T,
  ctx: { tenantId: string; channelAccountId: string; channelType: string; provider: string; correlationId: string },
): T & { contractVersion: typeof CANONICAL_CONTRACT_VERSION; rawPayloadRef: string } & typeof ctx {
  return {
    ...ev,
    ...ctx,
    contractVersion: CANONICAL_CONTRACT_VERSION as typeof CANONICAL_CONTRACT_VERSION,
    // Referencia protegida: el payload crudo no se guarda abierto (Blueprint §4.7)
    rawPayloadRef: `vault://raw-payloads/${ctx.tenantId}/${ctx.channelAccountId}/${encodeURIComponent(ev.providerEventId)}`,
  } as unknown as T & { contractVersion: typeof CANONICAL_CONTRACT_VERSION; rawPayloadRef: string } & typeof ctx;
}
