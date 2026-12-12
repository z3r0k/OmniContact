import { FetchLike } from '../ai/llm-provider';
import { SecretUnavailableError } from '../ai/secrets';
import { resolveChannelSecret } from '../channels/channel-secrets';
import { mapBrevoError, normalizeBrevoMessageId, readBrevoConfig } from '../channels/adapters/brevo-api';

/**
 * F13-21 — Correos de contraseña (activación y restablecimiento) por la API transaccional de Brevo.
 * Es un envío de PLATAFORMA, separado del canal de clientes: no crea conversaciones ni pasa por consentimientos.
 * Usa la misma cuenta de Brevo (la clave se lee por referencia) y un remitente de un dominio autenticado en Brevo.
 *
 * Configuración (sin ella, el sistema no envía y muestra el enlace una sola vez al administrador):
 *   PASSWORD_MAIL_PROVIDER=BREVO
 *   PASSWORD_MAIL_FROM=no-reply@<dominio autenticado>   PASSWORD_MAIL_FROM_NAME (opcional)
 *   PASSWORD_MAIL_REPLY_TO (opcional)
 *   PASSWORD_MAIL_API_KEY_REF=file:///…/channel-secrets/brevo-api.key  o  env://VARIABLE
 *   PUBLIC_WEB_URL=https://… (dirección de la aplicación web que verá la persona; https en producción)
 *   PASSWORD_MAIL_API_BASE (solo fuera de producción: stub local identificado)
 *
 * El enlace va como TEXTO, nunca como <a href>: así el proveedor no lo reescribe con su seguimiento de clics
 * y el código no pasa por sus servidores de redirección [I]. Va en el fragmento (#), que el navegador no envía
 * al servidor ni en la cabecera Referer.
 */
export type PasswordMailPurpose = 'ACTIVATION' | 'ADMIN_RESET' | 'SELF_RESET';

export interface PasswordMailConfig {
  apiBaseUrl: string;
  fromAddress: string;
  fromName: string | null;
  replyTo: string | null;
  apiKeyRef: string;
  publicWebUrl: string;
}

export type MailSendResult = { ok: true; providerMessageId: string } | { ok: false; code: string };


/** Lee la configuración; null si el envío no está configurado. Lanza si está a medias (mejor fallar al arrancar). */
export function readPasswordMailConfig(env: NodeJS.ProcessEnv = process.env): PasswordMailConfig | null {
  if (!env.PASSWORD_MAIL_PROVIDER) return null;
  if (env.PASSWORD_MAIL_PROVIDER !== 'BREVO') throw new Error('PASSWORD_MAIL_PROVIDER solo admite BREVO');
  const parsed = readBrevoConfig({
    apiBaseUrl: env.PASSWORD_MAIL_API_BASE,
    fromAddress: env.PASSWORD_MAIL_FROM,
    fromName: env.PASSWORD_MAIL_FROM_NAME || 'OmniContact',
    ...(env.PASSWORD_MAIL_REPLY_TO ? { replyTo: env.PASSWORD_MAIL_REPLY_TO } : {}),
  }, env.NODE_ENV === 'production');
  if (!parsed.ok) throw new Error(`Configuración del correo de contraseñas inválida: ${parsed.reason}`);
  const ref = env.PASSWORD_MAIL_API_KEY_REF;
  if (!ref || !/^(file|env):\/\//.test(ref)) throw new Error('PASSWORD_MAIL_API_KEY_REF debe ser file:// o env://');
  const web = (env.PUBLIC_WEB_URL ?? '').replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s/]+$/.test(web) || (env.NODE_ENV === 'production' && !web.startsWith('https://'))) {
    throw new Error('PUBLIC_WEB_URL es obligatoria (https en producción) para enviar enlaces de contraseña');
  }
  return { ...parsed.cfg, apiKeyRef: ref, publicWebUrl: web };
}

export function passwordLink(publicWebUrl: string, token: string): string {
  return `${publicWebUrl}/password/set#token=${token}`;
}

const HOURS = (ms: number) => Math.round(ms / 3_600_000);

export function composePasswordMail(purpose: PasswordMailPurpose, p: { fullName: string; tenantName: string | null; link: string; expiresAt: Date; now?: Date }) {
  const left = p.expiresAt.getTime() - (p.now ?? new Date()).getTime();
  const vence = left >= 2 * 3_600_000 ? `${HOURS(left)} horas` : `${Math.max(1, Math.round(left / 60_000))} minutos`;
  const saludo = `Hola, ${p.fullName}:`;
  const cierre = [
    `El enlace sirve una sola vez y vence en ${vence}.`,
    'Nadie de soporte te pedirá esta contraseña ni este enlace.',
  ];
  if (purpose === 'ACTIVATION') {
    return {
      subject: 'Activa tu cuenta de OmniContact',
      text: [saludo, '', `Se creó tu cuenta en ${p.tenantName ?? 'OmniContact'}. Para entrar, elige tu contraseña aquí:`, '', p.link, '', ...cierre].join('\n'),
    };
  }
  if (purpose === 'ADMIN_RESET') {
    return {
      subject: 'Elige una contraseña nueva para OmniContact',
      text: [saludo, '', `Una persona administradora de ${p.tenantName ?? 'tu organización'} restableció tu contraseña y cerró tus sesiones.`,
        'Tu contraseña anterior ya no sirve. Elige una nueva aquí:', '', p.link, '', ...cierre].join('\n'),
    };
  }
  return {
    subject: 'Restablece tu contraseña de OmniContact',
    text: [saludo, '', 'Pediste restablecer tu contraseña. Elige una nueva aquí:', '', p.link, '', ...cierre,
      'Si no lo pediste, ignora este correo: tu contraseña actual sigue igual.'].join('\n'),
  };
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const defaultFetch: FetchLike = (u, init) => fetch(u, init) as unknown as ReturnType<FetchLike>;

export async function sendPasswordMail(
  cfg: PasswordMailConfig,
  to: string,
  mail: { subject: string; text: string },
  idempotencyKey: string,
  fetchImpl: FetchLike = defaultFetch,
): Promise<MailSendResult> {
  let apiKey: string;
  try {
    apiKey = resolveChannelSecret(cfg.apiKeyRef);
  } catch (e) {
    return { ok: false, code: e instanceof SecretUnavailableError ? `SECRET_${e.code}` : 'SECRET_UNAVAILABLE' };
  }
  const body = {
    sender: cfg.fromName ? { email: cfg.fromAddress, name: cfg.fromName } : { email: cfg.fromAddress },
    to: [{ email: to }],
    subject: mail.subject,
    textContent: mail.text,
    htmlContent: `<html><body><pre style="font-family:inherit;white-space:pre-wrap">${escapeHtml(mail.text)}</pre></body></html>`,
    ...(cfg.replyTo ? { replyTo: { email: cfg.replyTo } } : {}),
    headers: { IdempotencyKey: idempotencyKey, 'Auto-Submitted': 'auto-generated' },
    tags: ['omnicontact-password'],
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  const started = Date.now();
  try {
    const res = await fetchImpl(`${cfg.apiBaseUrl}/v3/smtp/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'api-key': apiKey },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const raw = await res.text();
    let json: unknown = null;
    try { json = JSON.parse(raw); } catch { /* cuerpo no JSON */ }
    if (res.status === 201) {
      const id = normalizeBrevoMessageId((json as { messageId?: unknown } | null)?.messageId);
      return id ? { ok: true, providerMessageId: id } : { ok: false, code: 'INVALID_PROVIDER_RESPONSE' };
    }
    const mapped = mapBrevoError(res.status, json, Date.now() - started, null);
    return { ok: false, code: mapped.ok ? 'INVALID_PROVIDER_RESPONSE' : mapped.code };
  } catch {
    return { ok: false, code: ctrl.signal.aborted ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UNREACHABLE' };
  } finally {
    clearTimeout(timer);
  }
}

