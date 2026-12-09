import { createHmac, timingSafeEqual } from 'node:crypto';
import { FetchLike } from '../../ai/llm-provider';
import { AdapterMessage, AdapterStatus, consentKeywords, normalizeIdentifier } from '../canonical';
import { OutboundAccount, OutboundAdapter, safeText, SendRequest, SendResult } from './types';

/**
 * Fase 8 — Adaptador WhatsApp Business Platform (Cloud API de Meta).
 *  Recepción: GET de verificación (hub.mode / hub.verify_token / hub.challenge) y POST firmado con
 *    X-Hub-Signature-256 = "sha256=" + HMAC-SHA256(App Secret, cuerpo crudo). Meta no firma una marca de
 *    tiempo: el anti-replay es la deduplicación por ID de mensaje/estado (el cuerpo firmado no se altera).
 *  Envío: POST {graphBaseUrl}/{graphApiVersion}/{phoneNumberId}/messages con Bearer. La versión de Graph
 *    y el phoneNumberId vienen de la configuración de la cuenta (los da la app de Meta del cliente).
 *  Estados: sent / delivered / read / failed desde el webhook (statuses[]).
 */
export const META_PROVIDER = 'META_WHATSAPP_CLOUD';
export const META_GRAPH_BASE = 'https://graph.facebook.com';

export interface MetaWhatsappConfig {
  graphApiVersion: string;
  phoneNumberId: string;
  wabaId?: string;
  graphBaseUrl?: string;
}

export function readMetaConfig(config: Record<string, unknown>): MetaWhatsappConfig | null {
  const v = config.graphApiVersion;
  const p = config.phoneNumberId;
  if (typeof v !== 'string' || !/^v\d+\.\d+$/.test(v) || typeof p !== 'string' || !/^\d{5,30}$/.test(p)) return null;
  const base = typeof config.graphBaseUrl === 'string' ? config.graphBaseUrl.replace(/\/+$/, '') : META_GRAPH_BASE;
  // Anti-SSRF: solo el host oficial; fuera de producción, además, un stub local identificado como simulado
  const localStub = process.env.NODE_ENV !== 'production' && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base);
  if (base !== META_GRAPH_BASE && !localStub) return null;
  return { graphApiVersion: v, phoneNumberId: p, wabaId: typeof config.wabaId === 'string' ? config.wabaId : undefined, graphBaseUrl: base };
}

export function verifyMetaSignature(rawBody: string, header: string | undefined, appSecret: string): boolean {
  if (!header || !/^sha256=[0-9a-f]{64}$/i.test(header)) return false;
  const expected = Buffer.from('sha256=' + createHmac('sha256', appSecret).update(rawBody, 'utf8').digest('hex'));
  const given = Buffer.from(header.toLowerCase());
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export function verifyMetaChallenge(query: Record<string, unknown>, verifyToken: string): string | null {
  const token = String(query['hub.verify_token'] ?? '');
  const a = Buffer.from(token);
  const b = Buffer.from(verifyToken);
  if (query['hub.mode'] !== 'subscribe' || a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const challenge = String(query['hub.challenge'] ?? '');
  return /^[\w-]{1,200}$/.test(challenge) ? challenge : null;
}

const iso = (unixSec: unknown, fallback: Date): string => {
  const n = Number(unixSec);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString() : fallback.toISOString();
};
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/**
 * Normaliza el webhook. Solo procesa cambios del phone_number_id de ESTA cuenta (otro número de la misma
 * WABA no se mezcla). Tipos no textuales se registran como UNSUPPORTED sin descargar medios.
 */
export function parseMetaWebhook(json: unknown, phoneNumberId: string, now: Date = new Date()): {
  messages: AdapterMessage[]; statuses: AdapterStatus[]; ignored: number;
} {
  const messages: AdapterMessage[] = [];
  const statuses: AdapterStatus[] = [];
  let ignored = 0;
  const root = obj(json);
  if (root.object !== 'whatsapp_business_account') return { messages, statuses, ignored: 1 };
  for (const entry of arr(root.entry)) {
    for (const change of arr(obj(entry).changes)) {
      const c = obj(change);
      const value = obj(c.value);
      if (c.field !== 'messages' || obj(value.metadata).phone_number_id !== phoneNumberId) { ignored += 1; continue; }
      const names = new Map(arr(value.contacts).map((x) => [String(obj(x).wa_id), String(obj(obj(x).profile).name ?? '')] as const));
      for (const m of arr(value.messages)) {
        const msg = obj(m);
        const id = String(msg.id ?? '');
        const from = String(msg.from ?? '');
        if (!id || !from) { ignored += 1; continue; }
        const type = String(msg.type ?? 'unknown');
        const text = type === 'text' ? String(obj(msg.text).body ?? '')
          : type === 'button' ? String(obj(msg.button).text ?? '')
          : type === 'interactive' ? String(obj(obj(msg.interactive).button_reply).title ?? obj(obj(msg.interactive).list_reply).title ?? '')
          : `[${type}]`;
        const media = ['image', 'audio', 'video', 'document', 'sticker'].includes(type) ? obj(msg[type]) : null;
        messages.push({
          kind: 'MESSAGE',
          eventType: 'message.received',
          direction: 'INBOUND',
          senderType: 'CONTACT',
          providerEventId: id,
          externalMessageId: id,
          externalConversationId: normalizeIdentifier('WHATSAPP_ID', from),
          contactIdentifiers: [{ type: 'WHATSAPP_ID', value: normalizeIdentifier('WHATSAPP_ID', from) }],
          contactDisplayName: names.get(from) || null,
          content: {
            type: type === 'text' || type === 'button' || type === 'interactive' ? 'TEXT'
              : type === 'image' ? 'IMAGE' : type === 'audio' ? 'AUDIO' : type === 'document' ? 'DOCUMENT' : 'UNSUPPORTED',
            text: text.slice(0, 16000),
            subject: null,
          },
          attachments: media ? [{
            fileName: typeof media.filename === 'string' ? media.filename : null,
            mimeType: String(media.mime_type ?? 'application/octet-stream'),
            sizeBytes: 0,
            sha256: typeof media.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(media.sha256) ? media.sha256.toLowerCase() : null,
            // El medio no se descarga en esta fase: queda la referencia del proveedor
            scanStatus: 'NOT_RECEIVED',
            providerRef: typeof media.id === 'string' ? `meta-media:${media.id}` : null,
          }] : [],
          timestamps: { occurredAt: iso(msg.timestamp, now), receivedAt: now.toISOString() },
          locale: null,
          consentContext: consentKeywords(text),
          providerMetadata: { waMessageType: type, contextMessageId: obj(msg.context).id ?? null },
        });
      }
      for (const s of arr(value.statuses)) {
        const st = obj(s);
        const status = String(st.status ?? '').toUpperCase();
        const id = String(st.id ?? '');
        if (!id || !['SENT', 'DELIVERED', 'READ', 'FAILED'].includes(status)) { ignored += 1; continue; }
        const err = obj(arr(st.errors)[0]);
        statuses.push({
          kind: 'STATUS',
          eventType: 'message.status',
          // Un mismo mensaje emite varios estados: el ID del evento combina mensaje + estado
          providerEventId: `${id}:${status}`,
          providerMessageId: id,
          status: status as AdapterStatus['status'],
          occurredAt: iso(st.timestamp, now),
          error: status === 'FAILED' ? { code: String(err.code ?? 'UNKNOWN').slice(0, 40), title: safeText(err.title ?? err.message ?? 'Fallo del proveedor', 300) } : null,
          providerMetadata: { recipient: st.recipient_id ? 'present' : null, conversationCategory: obj(obj(st.pricing)).category ?? null },
        });
      }
    }
  }
  return { messages, statuses, ignored };
}

/** Códigos de error de Graph documentados como transitorios o de límite. */
const RATE_CODES = new Set([4, 80007, 130429, 131056]);
const AUTH_CODES = new Set([190]);
const WINDOW_CODES = new Set([131047]);

export function mapMetaError(httpStatus: number, body: unknown, latencyMs: number, retryAfterHeader: string | null): SendResult {
  const e = obj(obj(body).error);
  const code = Number(e.code ?? 0);
  const retryAfterMs = retryAfterHeader && Number.isFinite(Number(retryAfterHeader)) ? Number(retryAfterHeader) * 1000 : null;
  const base = { ok: false as const, httpStatus, latencyMs, retryAfterMs, message: safeText(e.message ?? `HTTP ${httpStatus}`) };
  if (httpStatus === 429 || RATE_CODES.has(code)) return { ...base, retryable: true, code: 'RATE_LIMITED' };
  if (httpStatus === 401 || AUTH_CODES.has(code)) return { ...base, retryable: false, code: 'AUTH_TOKEN_INVALID_OR_EXPIRED' };
  if (WINDOW_CODES.has(code)) return { ...base, retryable: false, code: 'WHATSAPP_OUTSIDE_SERVICE_WINDOW' };
  if (httpStatus >= 500) return { ...base, retryable: true, code: 'PROVIDER_UNAVAILABLE' };
  return { ...base, retryable: false, code: code ? `META_${code}` : `HTTP_${httpStatus}` };
}

export const metaWhatsappAdapter: OutboundAdapter = {
  kind: 'META_WHATSAPP_CLOUD',
  sendSecrets: ['API_TOKEN'],
  async send(account: OutboundAccount, req: SendRequest, deps: { fetchImpl?: FetchLike }): Promise<SendResult> {
    const started = Date.now();
    const cfg = readMetaConfig(account.config);
    if (!cfg) return { ok: false, retryable: false, code: 'CHANNEL_CONFIG_INVALID', message: 'graphApiVersion/phoneNumberId', httpStatus: null, retryAfterMs: null, latencyMs: 0 };
    const to = req.to.replace(/[^\d]/g, '');
    const body = req.template
      ? { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'template',
          template: { name: req.template.name, language: { code: req.template.language },
            components: req.template.parameters.length ? [{ type: 'body', parameters: req.template.parameters.map((t) => ({ type: 'text', text: t })) }] : [] } }
      : { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { body: req.text, preview_url: false } };
    const url = `${cfg.graphBaseUrl}/${cfg.graphApiVersion}/${encodeURIComponent(cfg.phoneNumberId)}/messages`;
    const fetchImpl: FetchLike = deps.fetchImpl ?? ((u, init) => fetch(u, init) as unknown as ReturnType<FetchLike>);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Number(account.config.timeoutMs ?? 15_000));
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${account.secrets.API_TOKEN}` },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      let json: unknown = null;
      try { json = JSON.parse(text); } catch { /* cuerpo no JSON */ }
      const latencyMs = Date.now() - started;
      if (res.status >= 200 && res.status < 300) {
        const id = String(obj(arr(obj(json).messages)[0]).id ?? '');
        if (!id) return { ok: false, retryable: false, code: 'INVALID_PROVIDER_RESPONSE', message: 'sin messages[0].id', httpStatus: res.status, retryAfterMs: null, latencyMs };
        return { ok: true, providerMessageId: id, latencyMs, httpStatus: res.status };
      }
      return mapMetaError(res.status, json, latencyMs, res.headers.get('retry-after'));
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

/** GET sin cuerpo (fetch rechaza GET con body). Inyectable para pruebas con stub local. */
export type GetLike = (url: string, init: { method: 'GET'; headers: Record<string, string>; signal: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

async function graphGet(cfg: MetaWhatsappConfig, token: string, path: string, fetchImpl?: GetLike, timeoutMs = 15_000): Promise<{ status: number; json: unknown }> {
  const f: GetLike = fetchImpl ?? ((u, init) => fetch(u, init));
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await f(`${cfg.graphBaseUrl}/${cfg.graphApiVersion}/${path}`, { method: 'GET', headers: { Authorization: `Bearer ${token}` }, signal: ctrl.signal });
    const text = await res.text();
    let json: unknown = null;
    try { json = JSON.parse(text); } catch { /* no JSON */ }
    return { status: res.status, json };
  } finally {
    clearTimeout(timer);
  }
}

/** Prueba de conexión real: el token puede leer el número configurado (no envía mensajes). */
export async function checkMetaPhoneNumber(cfg: MetaWhatsappConfig, token: string, fetchImpl?: GetLike): Promise<{ ok: boolean; detail: string; displayPhoneNumber?: string; qualityRating?: string }> {
  try {
    const r = await graphGet(cfg, token, `${encodeURIComponent(cfg.phoneNumberId)}?fields=display_phone_number,verified_name,quality_rating`, fetchImpl);
    if (r.status >= 200 && r.status < 300) {
      const o = obj(r.json);
      return { ok: true, detail: 'Número accesible con el token configurado', displayPhoneNumber: String(o.display_phone_number ?? ''), qualityRating: o.quality_rating ? String(o.quality_rating) : undefined };
    }
    const e = mapMetaError(r.status, r.json, 0, null);
    return { ok: false, detail: e.ok ? 'respuesta inesperada' : `${e.code}: ${e.message}` };
  } catch (err) {
    return { ok: false, detail: `Sin conexión con Graph API: ${safeText((err as Error).message, 120)}` };
  }
}

export interface MetaTemplate {
  name: string;
  language: string;
  status: 'APPROVED' | 'PENDING' | 'REJECTED' | 'PAUSED' | 'DISABLED';
  category: 'UTILITY' | 'MARKETING' | 'AUTHENTICATION';
  bodyPreview: string | null;
  parameterCount: number;
}

export function parseMetaTemplates(json: unknown): MetaTemplate[] {
  const out: MetaTemplate[] = [];
  for (const t of arr(obj(json).data)) {
    const o = obj(t);
    const status = String(o.status ?? '').toUpperCase();
    const category = String(o.category ?? '').toUpperCase();
    if (!o.name || !o.language || !['APPROVED', 'PENDING', 'REJECTED', 'PAUSED', 'DISABLED'].includes(status)) continue;
    if (!['UTILITY', 'MARKETING', 'AUTHENTICATION'].includes(category)) continue;
    const body = arr(o.components).map(obj).find((c) => String(c.type).toUpperCase() === 'BODY');
    const text = body && typeof body.text === 'string' ? body.text : null;
    const params = text ? new Set([...text.matchAll(/\{\{(\d+)\}\}/g)].map((m) => m[1])).size : 0;
    out.push({ name: String(o.name).slice(0, 200), language: String(o.language).slice(0, 20), status: status as MetaTemplate['status'], category: category as MetaTemplate['category'], bodyPreview: text ? text.slice(0, 1000) : null, parameterCount: params });
  }
  return out;
}

/** Plantillas de la WABA (el estado APROBADO lo decide Meta, no la organización). */
export async function fetchMetaTemplates(cfg: MetaWhatsappConfig, token: string, fetchImpl?: GetLike): Promise<{ ok: true; templates: MetaTemplate[] } | { ok: false; detail: string }> {
  if (!cfg.wabaId || !/^\d{5,30}$/.test(cfg.wabaId)) return { ok: false, detail: 'CHANNEL_CONFIG_INVALID: wabaId' };
  const r = await graphGet(cfg, token, `${encodeURIComponent(cfg.wabaId)}/message_templates?fields=name,language,status,category,components&limit=200`, fetchImpl);
  if (r.status < 200 || r.status >= 300) {
    const e = mapMetaError(r.status, r.json, 0, null);
    return { ok: false, detail: e.ok ? 'respuesta inesperada' : `${e.code}: ${e.message}` };
  }
  return { ok: true, templates: parseMetaTemplates(r.json) };
}
