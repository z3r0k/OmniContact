/**
 * Fase 8 — Reglas de envío por canal (tarea 7). Funciones puras: el pipeline carga los hechos y la
 * política decide. Se evalúa al encolar (para avisar al asesor) y otra vez justo antes de enviar.
 *
 * WhatsApp (Cloud API): dentro de las 24 h desde el último mensaje del cliente se admite texto libre;
 *   fuera de la ventana solo plantilla APROBADA por el proveedor y con opt-in vigente. Opt-out bloquea todo.
 * Correo (SMTP_IMAP y BREVO_API): responder un hilo del cliente se admite salvo opt-out (EMAIL_MESSAGING
 *   revocado por palabra clave, queja de spam o desuscripción notificada por el proveedor).
 * Chat web: solo con la sesión del widget activa y el aviso de IA aceptado.
 * Canales sin adaptador aprobado: bloqueados por decisión.
 */
export type ConsentState = 'GRANTED' | 'DENIED' | 'REVOKED' | 'EXPIRED' | 'NONE';

export interface SendFacts {
  adapterKind: string;
  integrationMode: string;
  accountActive: boolean;
  dataOrigin: string;
  channelConsent: ConsentState;
  lastInboundAt: Date | null;
  isTemplate: boolean;
  templateApproved: boolean;
  webchatSessionActive: boolean;
  webchatAiNoticeAccepted: boolean;
  now: Date;
}

export type SendDecision = { allowed: true; reason: null } | { allowed: false; reason: string };

export const WHATSAPP_SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
const ok: SendDecision = { allowed: true, reason: null };
const no = (reason: string): SendDecision => ({ allowed: false, reason });

export function evaluateSendPolicy(f: SendFacts): SendDecision {
  if (f.dataOrigin === 'SEED_DEMO') return no('CHANNEL_SEED_DEMO_NOT_CONNECTED');
  if (f.integrationMode === 'BLOCKED_BY_DECISION' || f.adapterKind === 'NONE') return no('CHANNEL_BLOCKED_BY_DECISION');
  if (f.integrationMode === 'PRODUCTION') return no('CHANNEL_PRODUCTION_NOT_AUTHORIZED');
  if (!f.accountActive) return no('CHANNEL_ACCOUNT_INACTIVE');
  if (f.channelConsent === 'REVOKED' || f.channelConsent === 'DENIED') return no('CONTACT_OPTED_OUT');

  switch (f.adapterKind) {
    case 'META_WHATSAPP_CLOUD': {
      const inWindow = f.lastInboundAt !== null && f.now.getTime() - f.lastInboundAt.getTime() < WHATSAPP_SERVICE_WINDOW_MS;
      if (inWindow) return f.isTemplate && !f.templateApproved ? no('TEMPLATE_NOT_APPROVED') : ok;
      if (!f.isTemplate) return no('WHATSAPP_OUTSIDE_SERVICE_WINDOW_TEMPLATE_REQUIRED');
      if (!f.templateApproved) return no('TEMPLATE_NOT_APPROVED');
      if (f.channelConsent !== 'GRANTED') return no('WHATSAPP_OPT_IN_REQUIRED');
      return ok;
    }
    case 'SMTP_IMAP':
    case 'BREVO_API':
      return ok;
    case 'OMNICONTACT_WEBCHAT':
      if (!f.webchatSessionActive) return no('WEBCHAT_SESSION_NOT_ACTIVE');
      if (!f.webchatAiNoticeAccepted) return no('WEBCHAT_NOTICE_NOT_ACCEPTED');
      return ok;
    case 'GENERIC_HMAC':
      // El adaptador genérico solo RECIBE (contrato de prueba firmado); no tiene envío
      return no('GENERIC_ADAPTER_INBOUND_ONLY');
    default:
      return no('CHANNEL_ADAPTER_UNSUPPORTED');
  }
}

/** Propósito de consentimiento de crm.consent_records por canal. */
export function consentPurposeFor(channelType: string): string | null {
  if (channelType === 'WHATSAPP') return 'WHATSAPP_MESSAGING';
  if (channelType === 'EMAIL') return 'EMAIL_MESSAGING';
  return null;
}

/** Orden de estados para aplicar callbacks fuera de orden: nunca se retrocede (READ no vuelve a SENT). */
const RANK: Record<string, number> = { QUEUED: 0, SENDING: 1, UNCONFIRMED: 1, SENT: 2, DELIVERED: 3, READ: 4 };

export function nextDeliveryStatus(current: string, reported: 'SENT' | 'DELIVERED' | 'READ' | 'FAILED'): { status: string; applied: boolean; reason: string | null } {
  if (current === 'BLOCKED' || current === 'DLQ') return { status: current, applied: false, reason: 'DELIVERY_TERMINAL' };
  if (reported === 'FAILED') {
    // Un FAILED tardío tras DELIVERED/READ no deshace la entrega confirmada
    if ((RANK[current] ?? 0) >= 3) return { status: current, applied: false, reason: 'FAILED_AFTER_DELIVERED_IGNORED' };
    return { status: 'FAILED', applied: current !== 'FAILED', reason: current === 'FAILED' ? 'ALREADY_FAILED' : null };
  }
  if (current === 'FAILED') {
    // El proveedor confirmó la entrega después de un fallo intermedio: se acepta el estado más avanzado
    return { status: reported, applied: true, reason: null };
  }
  if ((RANK[reported] ?? 0) <= (RANK[current] ?? 0)) return { status: current, applied: false, reason: 'OUT_OF_ORDER_OR_DUPLICATE' };
  return { status: reported, applied: true, reason: null };
}

/** Reintento con backoff exponencial y jitter (Blueprint §4.8). */
export function retryDelayMs(attempt: number, rand: () => number = Math.random, retryAfterMs?: number | null): number {
  const base = Math.min(1000 * 2 ** Math.max(0, attempt - 1), 300_000);
  const jittered = Math.round(base * (0.5 + rand()));
  return Math.max(jittered, retryAfterMs ?? 0);
}
