import request from 'supertest';
import { totpCodeForStep, totpStepAt } from '../../src/auth/mfa-crypto';
import { devMfaSecretFor } from '../../scripts/dev-mfa-fixture';

/**
 * Utilidades de autenticación para pruebas (datos sintéticos).
 * Los administradores demo tienen MFA obligatorio; su token verificado lo obtiene
 * una sola vez el globalSetup (test/global-setup.ts) para no agotar los pasos TOTP.
 */
export const PASSWORD = 'OmniContact2026!';

type HttpServer = Parameters<typeof request>[0];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lastStepBySecret = new Map<string, number>();

/**
 * Código TOTP aún no usado en este proceso. El servidor acepta el paso actual y el
 * siguiente (tolerancia de reloj) y exige pasos crecientes (anti-replay): si ambos
 * ya se usaron, espera al siguiente paso.
 */
export async function freshTotp(secret: string): Promise<string> {
  for (;;) {
    const current = totpStepAt();
    const last = lastStepBySecret.get(secret) ?? -1;
    const step = [current, current + 1].find((s) => s > last);
    if (step !== undefined) {
      lastStepBySecret.set(secret, step);
      return totpCodeForStep(secret, step);
    }
    await sleep(1000);
  }
}

export function login(server: HttpServer, email: string, tenantSlug: string, password = PASSWORD) {
  return request(server).post('/api/v1/auth/session').send({ email, password, tenantSlug });
}

/** Completa el desafío MFA con reintento si el paso ya fue consumido por otra sesión. */
export async function verifyChallenge(server: HttpServer, challengeToken: string, secret: string) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const res = await request(server).post('/api/v1/auth/mfa/verify').send({ challengeToken, code: await freshTotp(secret) });
    if (res.status === 401 && res.body.code === 'MFA_CODE_REUSED') continue;
    return res;
  }
  throw new Error('No se obtuvo un código TOTP no usado tras 3 intentos');
}

/** Ingreso completo (contraseña + MFA si aplica). Devuelve el token de acceso. */
export async function loginFull(
  server: HttpServer,
  email: string,
  tenantSlug: string,
  opts: { password?: string; secret?: string } = {},
): Promise<string> {
  const first = await login(server, email, tenantSlug, opts.password);
  if (first.status === 201) return first.body.accessToken as string;
  if (first.status === 202 && first.body.mfaRequired) {
    const verified = await verifyChallenge(server, first.body.challengeToken, opts.secret ?? devMfaSecretFor(email));
    if (verified.status !== 201) throw new Error(`MFA falló (${verified.status}): ${JSON.stringify(verified.body)}`);
    return verified.body.accessToken as string;
  }
  throw new Error(`Ingreso inesperado (${first.status}): ${JSON.stringify(first.body)}`);
}

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
