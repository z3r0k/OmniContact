import { INestApplication } from '@nestjs/common';
import request from 'supertest';

/**
 * Fase 8 — Cuenta de canal SANDBOX para pruebas (adaptador genérico firmado de solo entrada).
 * Se crea por la API real (crear → referencia de secreto → activar con prueba de conexión), en lugar de
 * usar las cuentas seed, que desde la migración 33 están bloqueadas por decisión y desconectadas.
 * El secreto es sintético y vive solo en el entorno del proceso de prueba.
 */
export async function createGenericSandboxAccount(
  app: INestApplication,
  adminToken: string,
  opts: { channelType?: 'WHATSAPP' | 'EMAIL' | 'WEB_CHAT' | 'OTHER'; secretEnv: string; secret: string; label?: string },
): Promise<string> {
  process.env[opts.secretEnv] = opts.secret;
  const auth = { Authorization: `Bearer ${adminToken}` };
  const created = await request(app.getHttpServer()).post('/api/v1/channel-accounts').set(auth).send({
    channelType: opts.channelType ?? 'WHATSAPP',
    adapterKind: 'GENERIC_HMAC',
    integrationMode: 'LOCAL_SANDBOX',
    accountName: `Sandbox genérico ${opts.label ?? ''}`.trim(),
    externalAccountId: `generic-${opts.label ?? 'test'}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  });
  if (created.status !== 201) throw new Error(`No se creó la cuenta sandbox: ${created.status} ${JSON.stringify(created.body)}`);
  const id = created.body.id as string;
  const ref = await request(app.getHttpServer()).post(`/api/v1/channel-accounts/${id}/secret-refs`).set(auth)
    .send({ purpose: 'WEBHOOK_SIGNING', ref: `env://${opts.secretEnv}` });
  if (ref.status !== 201) throw new Error(`No se registró el secreto: ${ref.status} ${JSON.stringify(ref.body)}`);
  const act = await request(app.getHttpServer()).post(`/api/v1/channel-accounts/${id}/activate`).set(auth);
  if (act.status !== 201) throw new Error(`No se activó la cuenta: ${act.status} ${JSON.stringify(act.body)}`);
  return id;
}
