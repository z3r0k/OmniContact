import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { Logger } from '@nestjs/common';

/**
 * Primitivas del segundo factor (Fase 1, GAP-M02-006).
 * - TOTP según RFC 6238 (HMAC-SHA1, pasos de 30 s, 6 dígitos), compatible con
 *   Google Authenticator, Microsoft Authenticator, Authy, 1Password, etc.
 * - El secreto se cifra con AES-256-GCM; la clave vive solo en la API
 *   (variable MFA_ENCRYPTION_KEY), nunca en la base de datos.
 * - Los códigos de recuperación se guardan como HMAC-SHA256, no en claro.
 * Sin dependencias externas: solo node:crypto.
 */

export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** Tolerancia de reloj: se acepta el paso anterior, el actual y el siguiente. */
export const TOTP_WINDOW = 1;
export const RECOVERY_CODE_COUNT = 10;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const KEY_VERSION = 1;
const logger = new Logger('MfaCrypto');

// --------------------------------------------------------------------------
// Clave de cifrado
// --------------------------------------------------------------------------

function resolveEncryptionKey(): Buffer {
  const raw = process.env.MFA_ENCRYPTION_KEY?.trim();
  if (raw) {
    const key = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
    if (key.length !== 32) {
      throw new Error('MFA_ENCRYPTION_KEY debe tener 32 bytes (64 caracteres hex o base64 de 32 bytes)');
    }
    return key;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('MFA_ENCRYPTION_KEY es obligatoria en producción');
  }
  logger.warn('MFA_ENCRYPTION_KEY no definida: se usa una clave de DESARROLLO. No apta para producción.');
  return createHash('sha256').update('omnicontact-dev-mfa-key-not-for-production').digest();
}

const ENCRYPTION_KEY = resolveEncryptionKey();
const RECOVERY_HMAC_KEY = createHmac('sha256', ENCRYPTION_KEY).update('recovery-codes:v1').digest();

export function currentKeyVersion(): number {
  return KEY_VERSION;
}

/** Cifra el secreto TOTP. El AAD liga el texto cifrado a la organización y al usuario. */
export function encryptSecret(secretBase32: string, tenantId: string, userId: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
  cipher.setAAD(Buffer.from(`${tenantId}:${userId}`));
  const ct = Buffer.concat([cipher.update(secretBase32, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', iv.toString('base64url'), tag.toString('base64url'), ct.toString('base64url')].join('.');
}

export function decryptSecret(payload: string, tenantId: string, userId: string): string {
  const [version, ivB64, tagB64, ctB64] = payload.split('.');
  if (version !== 'v1' || !ivB64 || !tagB64 || !ctB64) throw new Error('Formato de secreto MFA desconocido');
  const decipher = createDecipheriv('aes-256-gcm', ENCRYPTION_KEY, Buffer.from(ivB64, 'base64url'));
  decipher.setAAD(Buffer.from(`${tenantId}:${userId}`));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64url')), decipher.final()]).toString('utf8');
}

// --------------------------------------------------------------------------
// Base32 (RFC 4648, sin relleno)
// --------------------------------------------------------------------------

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error('Secreto base32 inválido');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

// --------------------------------------------------------------------------
// TOTP
// --------------------------------------------------------------------------

export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20)); // 160 bits, recomendado por RFC 4226
}

export function totpStepAt(timeMs: number = Date.now()): number {
  return Math.floor(timeMs / 1000 / TOTP_STEP_SECONDS);
}

export function totpCodeForStep(secretBase32: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = createHmac('sha1', base32Decode(secretBase32)).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin =
    ((hmac[offset] & 0x7f) << 24) | (hmac[offset + 1] << 16) | (hmac[offset + 2] << 8) | hmac[offset + 3];
  return String(bin % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

/**
 * Devuelve el paso que coincide con el código (o null). El control anti-replay
 * (rechazar pasos ya usados) lo aplica el servicio de forma atómica en la base.
 */
export function matchTotpStep(secretBase32: string, code: string, nowMs: number = Date.now()): number | null {
  const normalized = code.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(normalized)) return null;
  const current = totpStepAt(nowMs);
  for (let delta = -TOTP_WINDOW; delta <= TOTP_WINDOW; delta += 1) {
    const candidate = totpCodeForStep(secretBase32, current + delta);
    if (timingSafeEqual(Buffer.from(candidate), Buffer.from(normalized))) return current + delta;
  }
  return null;
}

export function otpauthUri(secretBase32: string, accountLabel: string, issuer = 'OmniContact'): string {
  const label = encodeURIComponent(`${issuer}:${accountLabel}`);
  const params = new URLSearchParams({
    secret: secretBase32,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

// --------------------------------------------------------------------------
// Códigos de recuperación
// --------------------------------------------------------------------------

export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z2-7]/g, '');
}

export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  return Array.from({ length: count }, () => {
    const raw = base32Encode(randomBytes(7)).slice(0, 10); // ~50 bits por código
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  });
}

export function hashRecoveryCode(code: string): string {
  return createHmac('sha256', RECOVERY_HMAC_KEY).update(normalizeRecoveryCode(code)).digest('hex');
}

export function looksLikeRecoveryCode(code: string): boolean {
  return normalizeRecoveryCode(code).length === 10 && !/^\d+$/.test(code.trim());
}
