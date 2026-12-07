import '../src/load-env';
import request from 'supertest';
import { createConfiguredApp } from '../src/main';
import { isProductionRuntime } from '../src/ai/secrets';
import { devMfaSecretFor } from './dev-mfa-fixture';
import { loginFull } from '../test/helpers/login';

/**
 * SOLO DESARROLLO. Registra Google AI Studio (Gemini) como proveedor SANDBOX_SYNTHETIC_ONLY del
 * tenant demo acme-fin-co, por la API (validaciones y auditoría), y prueba la conexión con un
 * mensaje sintético. No es un proveedor de producción: no hay contrato, revisión de privacidad
 * ni términos verificados, y no se declaran región, retención ni no-entrenamiento.
 *
 * La credencial se pasa como REFERENCIA (AI_DEV_SECRET_REF=file:///…, 0600 en AI_SECRETS_DIR).
 */
async function main() {
  if (isProductionRuntime()) throw new Error('Este script no se ejecuta en producción');
  const secretRef = process.env.AI_DEV_SECRET_REF;
  if (!secretRef?.startsWith('file://') && !secretRef?.startsWith('env://')) throw new Error('Falta AI_DEV_SECRET_REF (file:// o env://)');

  const app = await createConfiguredApp();
  await app.init();
  try {
    const server = app.getHttpServer();
    const token = await loginFull(server, 'admin@acmefin.co', 'acme-fin-co', { secret: devMfaSecretFor('admin@acmefin.co') });
    const api = {
      get: (url: string) => request(server).get(url).set('Authorization', `Bearer ${token}`),
      post: (url: string, body?: object) => request(server).post(url).set('Authorization', `Bearer ${token}`).send(body ?? {}),
    };

    const existing = (await api.get('/api/v1/admin/ai/providers')).body.providers as Array<{ id: string; provider_code: string }>;
    let providerId = existing.find((p) => p.provider_code === 'GEMINI_AISTUDIO_SANDBOX')?.id;
    if (!providerId) {
      const p = await api.post('/api/v1/admin/ai/providers', {
        providerCode: 'GEMINI_AISTUDIO_SANDBOX',
        displayName: 'Google AI Studio — Gemini (sandbox, solo datos sintéticos)',
        adapterKind: 'GEMINI_GENERATE_CONTENT',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        region: 'no-declarada',
        credentialsSecretRef: secretRef,
        maxDataClassification: 'INTERNAL',
        approvalStatus: 'SANDBOX_SYNTHETIC_ONLY',
        notes: 'Clave de prueba de AI Studio. Sin contrato, sin revisión de privacidad, sin términos verificados: no se declaran región, retención ni no-entrenamiento. Solo datos sintéticos.',
      });
      if (p.status !== 201) throw new Error(`Registro de proveedor: ${p.status} ${JSON.stringify(p.body)}`);
      providerId = p.body.id as string;
    }

    const d = await api.post('/api/v1/admin/ai/deployments', {
      providerId, modelName: 'gemini-flash-latest', modelVersion: 'alias', capabilityType: 'CHAT_LLM',
      inputCostPer1kUsd: 0, outputCostPer1kUsd: 0, pricingSource: 'UNVERIFIED', maxTokens: 4096, timeoutMs: 60000,
    });
    if (d.status !== 201) throw new Error(`Despliegue: ${d.status} ${JSON.stringify(d.body)}`);

    const ctl = await api.post('/api/v1/admin/ai/tenant-controls', { sandboxProvidersAllowed: true, syntheticDataAttestation: true });
    if (ctl.status !== 201) throw new Error(`Controles del tenant: ${ctl.status} ${JSON.stringify(ctl.body)}`);

    const t = await api.post(`/api/v1/admin/ai/deployments/${d.body.id}/test-connection`);
    console.log(JSON.stringify({
      providerId, deploymentId: d.body.id, model: d.body.model_name,
      testConnection: { status: t.status, ok: t.body.ok, reason: t.body.reason ?? null, observedModel: t.body.observedModel ?? null,
        finishReason: t.body.finishReason ?? null, usage: t.body.usage ?? null, latencyMs: t.body.latencyMs ?? null, attempts: t.body.attempts ?? null },
    }));
  } finally {
    await app.close();
  }
}

main().catch((e) => {
  console.error(JSON.stringify({ level: 'error', event: 'dev.register_gemini.failed', error: e instanceof Error ? e.message : String(e) }));
  process.exit(1);
});
