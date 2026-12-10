import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { PoolClient } from 'pg';
import { resolveSecret, SecretUnavailableError } from '../ai/secrets';

/**
 * Fase 8 — Credenciales de canal por REFERENCIA (channel.channel_account_secrets_refs). La base nunca
 * guarda el valor. Esquemas: env://VARIABLE, file:///ruta (0600, dentro de CHANNEL_SECRETS_DIR, solo
 * fuera de producción) y, por compatibilidad con el seed y el adaptador genérico, kms://secrets/… →
 * variable WEBHOOK_SECRET__… (Fase 1). sm:// queda sin adaptador (falla cerrado).
 */
export type ChannelSecretPurpose = 'API_TOKEN' | 'WEBHOOK_SIGNING' | 'APP_SECRET' | 'VERIFY_TOKEN' | 'SMTP_AUTH' | 'IMAP_AUTH' | 'WIDGET_SIGNING';

export const channelSecretsDir = (): string => resolve(process.env.CHANNEL_SECRETS_DIR ?? `${homedir()}/.omnicontact/channel-secrets`);

/** Referencia de secreto (kms://secrets/acme/wa_webhook) → variable de entorno WEBHOOK_SECRET__ACME_WA_WEBHOOK. */
export function legacySecretEnvName(ref: string): string {
  const path = ref.replace(/^[a-z]+:\/\//i, '').replace(/^secrets\//i, '');
  return `WEBHOOK_SECRET__${path.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
}

export function resolveChannelSecret(ref: string): string {
  if (/^kms:\/\//i.test(ref)) {
    const v = process.env[legacySecretEnvName(ref)];
    if (!v) throw new SecretUnavailableError('SECRET_NOT_FOUND', `Secreto no disponible (${legacySecretEnvName(ref)})`);
    return v;
  }
  return resolveSecret(ref, { secretsDir: channelSecretsDir() });
}

export async function loadAccountSecretRefs(client: PoolClient, channelAccountId: string): Promise<Partial<Record<ChannelSecretPurpose, string>>> {
  const r = await client.query<{ secret_purpose: ChannelSecretPurpose; secret_manager_uri: string }>(
    `SELECT secret_purpose, secret_manager_uri FROM channel.channel_account_secrets_refs WHERE channel_account_id = $1`,
    [channelAccountId],
  );
  return Object.fromEntries(r.rows.map((x) => [x.secret_purpose, x.secret_manager_uri]));
}

/** Resuelve los secretos pedidos; devuelve el primer motivo de fallo sin exponer valores. */
export function resolveSecrets(
  refs: Partial<Record<ChannelSecretPurpose, string>>,
  needed: ChannelSecretPurpose[],
): { ok: true; values: Partial<Record<ChannelSecretPurpose, string>> } | { ok: false; reason: string } {
  const values: Partial<Record<ChannelSecretPurpose, string>> = {};
  for (const p of needed) {
    const ref = refs[p];
    if (!ref) return { ok: false, reason: `SECRET_${p}_NOT_CONFIGURED` };
    try {
      values[p] = resolveChannelSecret(ref);
    } catch (e) {
      return { ok: false, reason: e instanceof SecretUnavailableError ? `SECRET_${p}_${e.code}` : `SECRET_${p}_UNAVAILABLE` };
    }
  }
  return { ok: true, values };
}
