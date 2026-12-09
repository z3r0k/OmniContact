import { FetchLike } from '../../ai/llm-provider';
import { ChannelSecretPurpose } from '../channel-secrets';

/** Fase 8 — Interfaz común de adaptadores de envío. La recepción la normaliza cada adaptador al contrato canónico. */
export interface OutboundAccount {
  id: string;
  tenantId: string;
  channelType: string;
  provider: string;
  adapterKind: string;
  config: Record<string, unknown>;
  secrets: Partial<Record<ChannelSecretPurpose, string>>;
}

export interface SendRequest {
  deliveryId: string;
  idempotencyKey: string;
  to: string;
  text: string;
  template?: { name: string; language: string; parameters: string[] } | null;
  email?: { subject: string; inReplyTo: string | null; references: string[]; messageId: string } | null;
}

export type SendResult =
  | { ok: true; providerMessageId: string; latencyMs: number; httpStatus: number | null }
  | { ok: false; retryable: boolean; code: string; message: string; httpStatus: number | null; retryAfterMs: number | null; latencyMs: number };

export interface OutboundAdapter {
  readonly kind: string;
  /** Secretos que necesita para enviar (sin ellos la entrega queda bloqueada con motivo). */
  readonly sendSecrets: ChannelSecretPurpose[];
  send(account: OutboundAccount, req: SendRequest, deps: { fetchImpl?: FetchLike }): Promise<SendResult>;
}

/** Mensaje de error seguro: sin cuerpos de proveedor completos ni secretos. */
export const safeText = (s: unknown, max = 200): string =>
  String(s ?? '').replace(/(Bearer\s+)[\w.-]+/gi, '$1***').replace(/[\r\n]+/g, ' ').slice(0, max);
