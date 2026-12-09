import { timingSafeEqual } from 'node:crypto';
import { FetchLike } from '../../ai/llm-provider';
import { AdapterStatus } from '../canonical';
import { ImapReadConfig } from './smtp-imap';
import { OutboundAccount, OutboundAdapter, safeText, SendRequest, SendResult } from './types';

/**
 * Fase 8 (ampliación) — Correo saliente por la API transaccional de Brevo (BREVO_API).
 * Fuente: documentación oficial developers.brevo.com (consultada 2026-12-07):
 *  - Envío: POST {apiBaseUrl}/v3/smtp/email, cabecera `api-key`. 201 → { messageId: "<…>" }.
 *    Errores: 400 con { code, message }; 429 con cabeceras x-sib-ratelimit-{limit,remaining,reset} (segundos).
 *  - Prueba de conexión: GET {apiBaseUrl}/v3/account (no envía correo).
 *  - Estados: webhook transaccional (JSON con event, message-id, ts_event/ts_epoch, reason…).
 *    Brevo no documenta firma de webhooks; documenta lista blanca de IP y cabeceras personalizadas por
 *    webhook (`headers: [{key, value}]`). Aquí se exige un token compartido en la cabecera
 *    X-Omnicontact-Webhook-Token (secreto VERIFY_TOKEN), comparado en tiempo constante; la lista blanca de
 *    IP corresponde al proxy/cortafuegos. Sin firma del cuerpo no hay anti-replay criptográfico: la
 *    deduplicación por (message-id, evento) y los estados monótonos acotan el efecto de un reenvío.
 *  - Recepción: Brevo no aloja buzones; la entrada es OPCIONAL por IMAP (`imap` + IMAP_AUTH) con el
 *    mismo sondeo que SMTP_IMAP. Sin `imap`, la cuenta solo envía y recibe estados.
 */
export const BREVO_PROVIDER = 'BREVO';
export const BREVO_API_BASE = 'https://api.brevo.com';
export const BREVO_WEBHOOK_TOKEN_HEADER = 'x-omnicontact-webhook-token';

export interface BrevoConfig {
  apiBaseUrl: string;
  fromAddress: string;
  fromName: string | null;
  replyTo: string | null;
  /** Entrada opcional por IMAP (respuestas de los clientes). */
  inbound: ImapReadConfig | null;
}

const EMAIL = /^[^\s@<>]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,63}$/i;
const LOCAL = new Set(['127.0.0.1', 'localhost', '::1']);
const o = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export function readBrevoConfig(config: Record<string, unknown>, production: boolean): { ok: true; cfg: BrevoConfig } | { ok: false; reason: string } {
  const base = typeof config.apiBaseUrl === 'string' ? config.apiBaseUrl.replace(/\/+$/, '') : BREVO_API_BASE;
  // Anti-SSRF: solo el host oficial; fuera de producción, además, un stub local identificado como SIMULADO
  const localStub = !production && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base);
  if (base !== BREVO_API_BASE && !localStub) return { ok: false, reason: 'BREVO_API_BASE_NOT_ALLOWED' };
  const from = typeof config.fromAddress === 'string' && EMAIL.test(config.fromAddress) ? config.fromAddress : null;
  if (!from) return { ok: false, reason: 'CHANNEL_CONFIG_INVALID' };
  const replyTo = typeof config.replyTo === 'string' && EMAIL.test(config.replyTo) ? config.replyTo : null;
  if (config.replyTo !== undefined && !replyTo) return { ok: false, reason: 'CHANNEL_CONFIG_INVALID' };

  let inbound: ImapReadConfig | null = null;
  if (config.imap !== undefined) {
    const imap = o(config.imap);
    const host = typeof imap.host === 'string' && /^[a-z0-9.-]{1,253}$/i.test(imap.host) ? imap.host : null;
    const port = Number.isInteger(imap.port) && Number(imap.port) > 0 && Number(imap.port) < 65536 ? Number(imap.port) : null;
    const user = typeof config.username === 'string' && config.username.length > 0 ? config.username : null;
    if (!host || !port || !user) return { ok: false, reason: 'CHANNEL_CONFIG_INVALID' };
    const secure = imap.secure === true;
    if ((!secure && !LOCAL.has(host)) || (production && (!secure || config.allowSelfSignedTls === true))) return { ok: false, reason: 'EMAIL_TLS_REQUIRED' };
    inbound = {
      imap: { host, port, secure },
      username: user,
      mailbox: typeof config.mailbox === 'string' ? config.mailbox : 'INBOX',
      allowSelfSignedTls: !production && config.allowSelfSignedTls === true,
      // Lo que llega desde la propia dirección remitente no se reingresa
      fromAddress: replyTo ?? from,
    };
  }
  return {
    ok: true,
    cfg: { apiBaseUrl: base, fromAddress: from, fromName: typeof config.fromName === 'string' ? config.fromName.slice(0, 70) : null, replyTo, inbound },
  };
}

/** Brevo devuelve "<id@relay>" al enviar y "id@relay" en el webhook: se guarda sin ángulos. */
export const normalizeBrevoMessageId = (v: unknown): string => String(v ?? '').trim().replace(/^<|>$/g, '');

export function mapBrevoError(httpStatus: number, body: unknown, latencyMs: number, resetHeader: string | null): SendResult {
  const b = o(body);
  const code = String(b.code ?? '');
  const reset = resetHeader !== null && /^\d{1,6}$/.test(resetHeader.trim()) ? Number(resetHeader) * 1000 : null;
  const base = { ok: false as const, httpStatus, latencyMs, retryAfterMs: reset, message: safeText(b.message ?? `HTTP ${httpStatus}`) };
  if (httpStatus === 429) return { ...base, retryable: true, code: 'RATE_LIMITED' };
  if (httpStatus === 401 || httpStatus === 403 || code === 'unauthorized' || code === 'Authentication failed') return { ...base, retryable: false, code: 'AUTH_TOKEN_INVALID_OR_EXPIRED' };
  if (code === 'not_enough_credits' || code === 'Insufficient credits') return { ...base, retryable: false, code: 'BREVO_INSUFFICIENT_CREDITS' };
  if (code === 'permission_denied') return { ...base, retryable: false, code: 'BREVO_PERMISSION_DENIED' };
  if (httpStatus >= 500) return { ...base, retryable: true, code: 'PROVIDER_UNAVAILABLE' };
  return { ...base, retryable: false, code: code ? `BREVO_${code.toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 30)}` : `HTTP_${httpStatus}` };
}

const defaultFetch: FetchLike = (u, init) => fetch(u, init) as unknown as ReturnType<FetchLike>;

export const brevoApiAdapter: OutboundAdapter = {
  kind: 'BREVO_API',
  sendSecrets: ['API_TOKEN'],
  async send(account: OutboundAccount, req: SendRequest, deps: { fetchImpl?: FetchLike }): Promise<SendResult> {
    const started = Date.now();
    const parsed = readBrevoConfig(account.config, process.env.NODE_ENV === 'production');
    if (!parsed.ok) return { ok: false, retryable: false, code: parsed.reason, message: 'configuración de Brevo inválida', httpStatus: null, retryAfterMs: null, latencyMs: 0 };
    const cfg = parsed.cfg;
    const em = req.email;
    const headers: Record<string, string> = {
      // Clave de idempotencia por entrega (cabecera de ejemplo de la documentación de Brevo); no se asume deduplicación
      IdempotencyKey: req.idempotencyKey,
      'Auto-Submitted': 'no',
    };
    if (em?.inReplyTo) headers['In-Reply-To'] = em.inReplyTo;
    if (em?.references.length) headers.References = em.references.join(' ');
    const body = {
      sender: cfg.fromName ? { email: cfg.fromAddress, name: cfg.fromName } : { email: cfg.fromAddress },
      to: [{ email: req.to }],
      subject: em?.subject ?? 'Respuesta a su solicitud',
      textContent: req.text,
      // htmlContent es obligatorio sin plantilla: texto escapado, sin HTML del usuario
      htmlContent: `<html><body><pre style="font-family:inherit;white-space:pre-wrap">${escapeHtml(req.text)}</pre></body></html>`,
      ...(cfg.replyTo ? { replyTo: { email: cfg.replyTo } } : {}),
      headers,
      tags: ['omnicontact'],
    };
    const fetchImpl = deps.fetchImpl ?? defaultFetch;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Number(account.config.timeoutMs ?? 15_000));
    try {
      const res = await fetchImpl(`${cfg.apiBaseUrl}/v3/smtp/email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'api-key': account.secrets.API_TOKEN! },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      let json: unknown = null;
      try { json = JSON.parse(text); } catch { /* cuerpo no JSON */ }
      const latencyMs = Date.now() - started;
      if (res.status === 201) {
        const id = normalizeBrevoMessageId(o(json).messageId);
        if (!id) return { ok: false, retryable: false, code: 'INVALID_PROVIDER_RESPONSE', message: 'sin messageId', httpStatus: res.status, retryAfterMs: null, latencyMs };
        return { ok: true, providerMessageId: id, latencyMs, httpStatus: res.status };
      }
      if (res.status >= 200 && res.status < 300) {
        // 202 = programado (no se usa scheduledAt): sin messageId no hay forma de reconciliar estados
        return { ok: false, retryable: false, code: 'INVALID_PROVIDER_RESPONSE', message: `HTTP ${res.status} sin messageId`, httpStatus: res.status, retryAfterMs: null, latencyMs };
      }
      return mapBrevoError(res.status, json, latencyMs, res.headers.get('x-sib-ratelimit-reset'));
    } catch (err) {
      const latencyMs = Date.now() - started;
      return ctrl.signal.aborted
        ? { ok: false, retryable: true, code: 'TIMEOUT', message: 'sin respuesta del proveedor', httpStatus: null, retryAfterMs: null, latencyMs }
        : { ok: false, retryable: true, code: 'NETWORK', message: safeText((err as Error).message), httpStatus: null, retryAfterMs: null, latencyMs };
    } finally {
      clearTimeout(timer);
    }
  },
};

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export type BrevoGet = (url: string, init: { method: 'GET'; headers: Record<string, string>; signal: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

/** Prueba de conexión real: la clave puede leer la cuenta (no envía correo). No devuelve datos personales. */
export async function checkBrevoAccount(cfg: BrevoConfig, apiKey: string, getImpl?: BrevoGet): Promise<{ ok: boolean; detail: string; planTypes?: string[] }> {
  const f: BrevoGet = getImpl ?? ((u, init) => fetch(u, init));
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const res = await f(`${cfg.apiBaseUrl}/v3/account`, { method: 'GET', headers: { 'api-key': apiKey, Accept: 'application/json' }, signal: ctrl.signal });
    const text = await res.text();
    let json: unknown = null;
    try { json = JSON.parse(text); } catch { /* no JSON */ }
    if (res.status === 200) {
      const plans = Array.isArray(o(json).plan) ? (o(json).plan as unknown[]).map((p) => String(o(p).type ?? '')).filter(Boolean) : [];
      return { ok: true, detail: 'Clave válida: la API de Brevo respondió a GET /v3/account', planTypes: plans };
    }
    const e = mapBrevoError(res.status, json, 0, null);
    return { ok: false, detail: e.ok ? 'respuesta inesperada' : `${e.code}: ${e.message}` };
  } catch (err) {
    return { ok: false, detail: `Sin conexión con la API de Brevo: ${safeText((err as Error).message, 120)}` };
  } finally {
    clearTimeout(timer);
  }
}

export function verifyBrevoWebhookToken(header: string | undefined, expected: string): boolean {
  if (!header || !expected) return false;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Normaliza el webhook transaccional (objeto o lote). Eventos → estados canónicos:
 *  request → SENT; delivered → DELIVERED; opened/unique_opened/click → READ (píxel/clic: indicio, no prueba);
 *  hard_bounce → FAILED BOUNCED; invalid_email → FAILED INVALID_EMAIL; blocked → FAILED PROVIDER_BLOCKED;
 *  error → FAILED PROVIDER_ERROR. soft_bounce/deferred son transitorios (Brevo reintenta): no cambian el
 *  estado y se cuentan como ignorados. spam/unsubscribed → baja del contacto (EMAIL_MESSAGING revocado).
 *  proxy_open/unique_proxy_open (aperturas automáticas de proxies) se ignoran.
 */
export interface BrevoOptOut {
  providerEventId: string;
  providerMessageId: string;
  reason: 'SPAM_COMPLAINT' | 'UNSUBSCRIBED';
  occurredAt: string;
}

export function parseBrevoWebhook(json: unknown, now: Date = new Date()): { statuses: AdapterStatus[]; optOuts: BrevoOptOut[]; ignored: number } {
  const statuses: AdapterStatus[] = [];
  const optOuts: BrevoOptOut[] = [];
  let ignored = 0;
  const items = Array.isArray(json) ? json : [json];
  for (const raw of items.slice(0, 1000)) {
    const e = o(raw);
    const event = String(e.event ?? '');
    const mid = normalizeBrevoMessageId(e['message-id']);
    if (!event || !mid || mid.length > 300) { ignored += 1; continue; }
    const epochMs = Number(e.ts_epoch);
    const evSec = Number(e.ts_event ?? e.ts);
    const occurredAt = Number.isFinite(epochMs) && epochMs > 0 ? new Date(epochMs).toISOString()
      : Number.isFinite(evSec) && evSec > 0 ? new Date(evSec * 1000).toISOString() : now.toISOString();
    const providerEventId = `${mid}:${event}`;
    const reason = safeText(e.reason ?? '', 300);
    const st = (status: AdapterStatus['status'], error: AdapterStatus['error'] = null, extra: Record<string, unknown> = {}) =>
      statuses.push({ kind: 'STATUS', eventType: 'message.status', providerEventId, providerMessageId: mid, status, occurredAt, error, providerMetadata: { brevoEvent: event, ...extra } });
    switch (event) {
      case 'request': st('SENT'); break;
      case 'delivered': st('DELIVERED'); break;
      case 'opened': case 'unique_opened': case 'click': st('READ', null, { readEvidence: event === 'click' ? 'CLICK' : 'TRACKING_PIXEL' }); break;
      case 'hard_bounce': st('FAILED', { code: 'BOUNCED', title: reason || 'Rebote permanente' }); break;
      case 'invalid_email': st('FAILED', { code: 'INVALID_EMAIL', title: reason || 'Dirección inválida' }); break;
      case 'blocked': st('FAILED', { code: 'PROVIDER_BLOCKED', title: reason || 'Bloqueado por Brevo' }); break;
      case 'error': st('FAILED', { code: 'PROVIDER_ERROR', title: reason || 'Error del proveedor' }); break;
      case 'spam': optOuts.push({ providerEventId, providerMessageId: mid, reason: 'SPAM_COMPLAINT', occurredAt }); break;
      case 'unsubscribed': optOuts.push({ providerEventId, providerMessageId: mid, reason: 'UNSUBSCRIBED', occurredAt }); break;
      default: ignored += 1; // soft_bounce, deferred, proxy_open, unique_proxy_open y desconocidos
    }
  }
  return { statuses, optOuts, ignored };
}
