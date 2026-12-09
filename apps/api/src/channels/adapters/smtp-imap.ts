import { createHash } from 'node:crypto';
import { ImapFlow } from 'imapflow';
import { simpleParser, ParsedMail, AddressObject } from 'mailparser';
import nodemailer from 'nodemailer';
import { AdapterMessage, CanonicalAttachment, consentKeywords, normalizeIdentifier } from '../canonical';
import { OutboundAccount, OutboundAdapter, safeText, SendRequest, SendResult } from './types';

/**
 * Fase 8 — Correo por protocolo estándar: SMTP (envío) e IMAP (recepción por sondeo con cursor UID).
 * Probado contra un servidor de correo LOCAL desechable (GreenMail); Microsoft Graph y Gmail API no se
 * implementan en esta fase (decisión pendiente). Hilos por Message-ID / In-Reply-To / References.
 * Rebotes: un DSN que contiene el Message-ID de una entrega nuestra la marca FAILED (BOUNCED).
 * SMTP no confirma entrega ni lectura: el estado máximo observable es SENT (aceptado por el servidor).
 */
export interface EmailConfig {
  smtp: { host: string; port: number; secure: boolean };
  imap: { host: string; port: number; secure: boolean };
  username: string;
  fromAddress: string;
  fromName: string | null;
  mailbox: string;
  messageIdDomain: string;
  /** Solo fuera de producción y contra servidores locales de prueba (certificado propio). */
  allowSelfSignedTls: boolean;
}

const LOCAL = new Set(['127.0.0.1', 'localhost', '::1']);

export function readEmailConfig(config: Record<string, unknown>, production: boolean): { ok: true; cfg: EmailConfig } | { ok: false; reason: string } {
  const o = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
  const smtp = o(config.smtp);
  const imap = o(config.imap);
  const host = (v: unknown) => (typeof v === 'string' && /^[a-z0-9.-]{1,253}$/i.test(v) ? v : null);
  const port = (v: unknown) => (Number.isInteger(v) && Number(v) > 0 && Number(v) < 65536 ? Number(v) : null);
  const sh = host(smtp.host); const sp = port(smtp.port); const ih = host(imap.host); const ip = port(imap.port);
  const from = typeof config.fromAddress === 'string' && /^[^\s@]+@[^\s@]+$/.test(config.fromAddress) ? config.fromAddress : null;
  const user = typeof config.username === 'string' && config.username.length > 0 ? config.username : null;
  if (!sh || !sp || !ih || !ip || !from || !user) return { ok: false, reason: 'CHANNEL_CONFIG_INVALID' };
  const smtpSecure = smtp.secure === true;
  const imapSecure = imap.secure === true;
  // Sin TLS solo hacia la propia máquina y fuera de producción (servidor de prueba)
  if ((!smtpSecure && !LOCAL.has(sh)) || (!imapSecure && !LOCAL.has(ih))) return { ok: false, reason: 'EMAIL_TLS_REQUIRED' };
  if (production && (!smtpSecure || !imapSecure || config.allowSelfSignedTls === true)) return { ok: false, reason: 'EMAIL_TLS_REQUIRED' };
  return {
    ok: true,
    cfg: {
      smtp: { host: sh, port: sp, secure: smtpSecure },
      imap: { host: ih, port: ip, secure: imapSecure },
      username: user,
      fromAddress: from,
      fromName: typeof config.fromName === 'string' ? config.fromName.slice(0, 120) : null,
      mailbox: typeof config.mailbox === 'string' ? config.mailbox : 'INBOX',
      messageIdDomain: typeof config.messageIdDomain === 'string' && /^[a-z0-9.-]+$/i.test(config.messageIdDomain) ? config.messageIdDomain : from.split('@')[1],
      allowSelfSignedTls: !production && config.allowSelfSignedTls === true,
    },
  };
}

/** Message-ID estable por entrega: un reintento reutiliza el mismo ID (los receptores lo deduplican). */
export const deliveryMessageId = (deliveryId: string, domain: string) => `<od-${deliveryId}@${domain}>`;
const OUR_ID = /<od-([0-9a-f-]{36})@[^>\s]+>/gi;

const firstAddress = (a: AddressObject | AddressObject[] | undefined): { address: string; name: string } | null => {
  const list = Array.isArray(a) ? a.flatMap((x) => x.value) : a?.value ?? [];
  const v = list.find((x) => x.address);
  return v ? { address: v.address!, name: v.name ?? '' } : null;
};

export type ParsedInbound =
  | { kind: 'MESSAGE'; message: AdapterMessage; attachmentContents: Buffer[] }
  | { kind: 'BOUNCE'; deliveryIds: string[]; providerEventId: string; diagnostic: string }
  | { kind: 'IGNORED'; reason: string };

/** Normaliza un mensaje RFC 5322. `ownAddress` evita reingresar correos que nosotros mismos enviamos. */
export async function parseInboundEmail(source: Buffer, ownAddress: string, receivedAt: Date = new Date()): Promise<ParsedInbound> {
  const mail: ParsedMail = await simpleParser(source, { skipHtmlToText: false, skipTextLinks: true });
  const from = firstAddress(mail.from);
  const ctype = String(mail.headers.get('content-type') && (mail.headers.get('content-type') as { value?: string }).value || '');
  const raw = source.toString('utf8');
  const isDsn = /multipart\/report/i.test(ctype) || /^mailer-daemon@|^postmaster@/i.test(from?.address ?? '');
  if (isDsn) {
    const ids = [...new Set([...raw.matchAll(OUR_ID)].map((m) => m[1].toLowerCase()))];
    if (!ids.length) return { kind: 'IGNORED', reason: 'DSN_WITHOUT_KNOWN_MESSAGE_ID' };
    const diag = /Diagnostic-Code:\s*([^\r\n]+)/i.exec(raw)?.[1] ?? /Status:\s*([0-9.]+)/i.exec(raw)?.[1] ?? 'bounce';
    return { kind: 'BOUNCE', deliveryIds: ids, providerEventId: mail.messageId ?? `dsn:${createHash('sha256').update(source).digest('hex').slice(0, 32)}`, diagnostic: safeText(diag, 200) };
  }
  if (!from) return { kind: 'IGNORED', reason: 'NO_FROM' };
  if (from.address.toLowerCase() === ownAddress.toLowerCase()) return { kind: 'IGNORED', reason: 'OWN_MESSAGE' };
  const messageId = mail.messageId ?? `<sin-id-${createHash('sha256').update(source).digest('hex').slice(0, 32)}@omnicontact.invalid>`;
  const refs = Array.isArray(mail.references) ? mail.references : mail.references ? [mail.references] : [];
  const inReplyTo = typeof mail.inReplyTo === 'string' ? mail.inReplyTo : null;
  // Raíz del hilo: primer References; si no hay, In-Reply-To; si es nuevo, el propio Message-ID
  const threadRoot = refs[0] ?? inReplyTo ?? messageId;
  const text = (mail.text ?? '').trim() || '[correo sin cuerpo de texto]';
  const attachments: CanonicalAttachment[] = (mail.attachments ?? []).slice(0, 20).map((a) => ({
    fileName: a.filename ? a.filename.slice(0, 255) : null,
    mimeType: (a.contentType ?? 'application/octet-stream').slice(0, 120),
    sizeBytes: a.size ?? a.content?.length ?? 0,
    sha256: a.content ? createHash('sha256').update(a.content).digest('hex') : null,
    scanStatus: 'NOT_SCANNED',
    providerRef: null,
  }));
  return {
    kind: 'MESSAGE',
    attachmentContents: (mail.attachments ?? []).slice(0, 20).map((a) => a.content),
    message: {
      kind: 'MESSAGE',
      eventType: 'message.received',
      direction: 'INBOUND',
      senderType: 'CONTACT',
      providerEventId: messageId,
      externalMessageId: messageId,
      externalConversationId: threadRoot.slice(0, 300),
      contactIdentifiers: [{ type: 'EMAIL', value: normalizeIdentifier('EMAIL', from.address) }],
      contactDisplayName: from.name || null,
      content: { type: 'TEXT', text: text.slice(0, 16000), subject: (mail.subject ?? '').slice(0, 500) || null },
      attachments,
      timestamps: { occurredAt: (mail.date ?? receivedAt).toISOString(), receivedAt: receivedAt.toISOString() },
      locale: null,
      consentContext: consentKeywords(text.split(/\r?\n/)[0] ?? ''),
      providerMetadata: { inReplyTo, references: refs.slice(0, 20), hasHtml: Boolean(mail.html) },
    },
  };
}

/** Lee los mensajes nuevos desde el cursor UID. Si cambia UIDVALIDITY, el buzón se reconcilia desde cero. */
/** Lo mínimo para leer un buzón (lo comparten SMTP_IMAP y la entrada opcional de BREVO_API). */
export type ImapReadConfig = Pick<EmailConfig, 'imap' | 'username' | 'mailbox' | 'allowSelfSignedTls' | 'fromAddress'>;

export async function fetchNewEmails(
  cfg: ImapReadConfig,
  password: string,
  cursor: { uidValidity: string | null; lastUid: number },
  maxMessages = 50,
  /** Primera lectura sin cursor: 'NEW_ONLY' marca el punto de partida sin ingerir el histórico del buzón. */
  startFrom: 'NEW_ONLY' | 'ALL' = 'NEW_ONLY',
): Promise<{ items: Array<{ uid: number; source: Buffer }>; uidValidity: string; lastUid: number; resynced: boolean }> {
  const client = new ImapFlow({
    host: cfg.imap.host, port: cfg.imap.port, secure: cfg.imap.secure,
    auth: { user: cfg.username, pass: password },
    tls: cfg.allowSelfSignedTls ? { rejectUnauthorized: false } : undefined,
    logger: false,
  });
  await client.connect();
  try {
    const box = await client.mailboxOpen(cfg.mailbox, { readOnly: true });
    const uidValidity = String(box.uidValidity);
    const resynced = cursor.uidValidity !== null && cursor.uidValidity !== uidValidity;
    if (cursor.uidValidity === null && startFrom === 'NEW_ONLY') {
      return { items: [], uidValidity, lastUid: Math.max(0, Number(box.uidNext ?? 1) - 1), resynced: false };
    }
    const from = resynced ? 1 : cursor.lastUid + 1;
    const items: Array<{ uid: number; source: Buffer }> = [];
    let lastUid = resynced ? 0 : cursor.lastUid;
    if (box.exists > 0) {
      for await (const m of client.fetch(`${from}:*`, { uid: true, source: true }, { uid: true })) {
        // IMAP devuelve el último mensaje aunque su UID sea menor que el pedido: se filtra
        if (m.uid < from || !m.source) continue;
        items.push({ uid: m.uid, source: m.source });
        lastUid = Math.max(lastUid, m.uid);
        if (items.length >= maxMessages) break;
      }
    }
    return { items, uidValidity, lastUid, resynced };
  } finally {
    await client.logout().catch(() => undefined);
  }
}

export async function verifyEmailAccount(cfg: EmailConfig, smtpPassword: string, imapPassword: string): Promise<{ smtp: boolean; imap: boolean; detail: string | null }> {
  let smtp = false; let imap = false; let detail: string | null = null;
  try {
    await smtpTransport(cfg, smtpPassword).verify();
    smtp = true;
  } catch (e) { detail = `SMTP: ${safeText((e as Error).message, 120)}`; }
  const v = await verifyImapLogin(cfg, imapPassword);
  imap = v.ok;
  if (!v.ok) detail = `${detail ? detail + '; ' : ''}IMAP: ${v.detail}`;
  return { smtp, imap, detail };
}

/** Login IMAP real (sin leer mensajes). */
export async function verifyImapLogin(cfg: ImapReadConfig, imapPassword: string): Promise<{ ok: boolean; detail: string | null }> {
  try {
    const c = new ImapFlow({ host: cfg.imap.host, port: cfg.imap.port, secure: cfg.imap.secure, auth: { user: cfg.username, pass: imapPassword },
      tls: cfg.allowSelfSignedTls ? { rejectUnauthorized: false } : undefined, logger: false });
    await c.connect(); await c.logout();
    return { ok: true, detail: null };
  } catch (e) {
    return { ok: false, detail: safeText((e as Error).message, 120) };
  }
}

function smtpTransport(cfg: EmailConfig, password: string) {
  return nodemailer.createTransport({
    host: cfg.smtp.host, port: cfg.smtp.port, secure: cfg.smtp.secure,
    auth: { user: cfg.username, pass: password },
    tls: cfg.allowSelfSignedTls ? { rejectUnauthorized: false } : undefined,
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
  });
}

export function mapSmtpError(err: unknown, latencyMs: number): SendResult {
  const e = err as { code?: string; responseCode?: number; message?: string };
  const base = { ok: false as const, latencyMs, httpStatus: null, retryAfterMs: null, message: safeText(e.message) };
  if (e.code === 'EAUTH') return { ...base, retryable: false, code: 'AUTH_INVALID' };
  if (typeof e.responseCode === 'number') {
    if (e.responseCode >= 500) return { ...base, retryable: false, code: `SMTP_${e.responseCode}` };
    if (e.responseCode >= 400) return { ...base, retryable: true, code: `SMTP_${e.responseCode}` };
  }
  if (['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'ECONNREFUSED', 'EDNS'].includes(String(e.code))) return { ...base, retryable: true, code: 'PROVIDER_UNAVAILABLE' };
  return { ...base, retryable: true, code: 'SMTP_ERROR' };
}

export const smtpImapAdapter: OutboundAdapter = {
  kind: 'SMTP_IMAP',
  sendSecrets: ['SMTP_AUTH'],
  async send(account: OutboundAccount, req: SendRequest): Promise<SendResult> {
    const started = Date.now();
    const parsed = readEmailConfig(account.config, process.env.NODE_ENV === 'production');
    if (!parsed.ok) return { ok: false, retryable: false, code: parsed.reason, message: 'configuración de correo inválida', httpStatus: null, retryAfterMs: null, latencyMs: 0 };
    const cfg = parsed.cfg;
    const em = req.email!;
    try {
      const info = await smtpTransport(cfg, account.secrets.SMTP_AUTH!).sendMail({
        from: cfg.fromName ? { name: cfg.fromName, address: cfg.fromAddress } : cfg.fromAddress,
        to: req.to,
        subject: em.subject,
        text: req.text,
        messageId: em.messageId,
        inReplyTo: em.inReplyTo ?? undefined,
        references: em.references.length ? em.references : undefined,
        headers: { 'Auto-Submitted': 'no' },
      });
      const latencyMs = Date.now() - started;
      if (Array.isArray(info.rejected) && info.rejected.length > 0) {
        return { ok: false, retryable: false, code: 'SMTP_RECIPIENT_REJECTED', message: 'destinatario rechazado', httpStatus: null, retryAfterMs: null, latencyMs };
      }
      return { ok: true, providerMessageId: em.messageId, latencyMs, httpStatus: null };
    } catch (err) {
      return mapSmtpError(err, Date.now() - started);
    }
  },
};
