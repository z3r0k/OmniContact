import '../src/load-env';
import request from 'supertest';
import { createConfiguredApp } from '../src/main';
import { isProductionRuntime } from '../src/ai/secrets';
import { devMfaSecretFor } from './dev-mfa-fixture';
import { loginFull } from '../test/helpers/login';

/**
 * SOLO DESARROLLO (script 32). Activa embeddings reales de Gemini para el tenant acme-fin-co por la API:
 *   1. Despliegue EMBEDDING `gemini-embedding-001` bajo el proveedor GEMINI_AISTUDIO_SANDBOX (si no existe).
 *   2. Prueba de conectividad con texto sintético fijo.
 *   3. tenant-controls.embedding → GEMINI_EMBEDDING_001_1536.
 *   4. Reindexación: plan y ejecución (solo fragmentos ≤ INTERNAL salen al proveedor de prueba).
 * Idempotente. No imprime secretos.
 */
async function main() {
  if (isProductionRuntime()) throw new Error('Este script no se ejecuta en producción');
  const app = await createConfiguredApp();
  await app.init();
  try {
    const server = app.getHttpServer();
    const email = 'admin@acmefin.co';
    const token = await loginFull(server, email, 'acme-fin-co', { secret: devMfaSecretFor(email) });
    const get = (u: string) => request(server).get(u).set('Authorization', `Bearer ${token}`);
    const post = (u: string, b: object = {}) => request(server).post(u).set('Authorization', `Bearer ${token}`).send(b);
    const out: Record<string, unknown> = {};

    const list = await get('/api/v1/admin/ai/providers');
    const provider = (list.body.providers as Array<{ id: string; provider_code: string }>).find((p) => p.provider_code === 'GEMINI_AISTUDIO_SANDBOX');
    if (!provider) throw new Error('No existe el proveedor GEMINI_AISTUDIO_SANDBOX (ejecute dev-register-gemini-sandbox.ts)');
    let dep = (list.body.deployments as Array<{ id: string; provider_id: string; model_name: string; capability_type: string; is_active: boolean }>)
      .find((d) => d.provider_id === provider.id && d.model_name === 'gemini-embedding-001' && d.capability_type === 'EMBEDDING' && d.is_active);
    if (!dep) {
      const r = await post('/api/v1/admin/ai/deployments', {
        providerId: provider.id, modelName: 'gemini-embedding-001', modelVersion: 'gemini-embedding-001', capabilityType: 'EMBEDDING',
        pricingSource: 'UNVERIFIED', timeoutMs: 30000,
      });
      if (r.status !== 201) throw new Error(`Crear despliegue: HTTP ${r.status} ${r.body?.detail ?? r.body?.message ?? ''}`);
      dep = r.body;
      out.deployment = 'CREADO';
    } else {
      out.deployment = 'YA_EXISTE';
    }
    out.deploymentId = dep!.id;

    const tc = await post(`/api/v1/admin/ai/deployments/${dep!.id}/test-connection`);
    out.testConnection = { status: tc.status, ok: tc.body.ok, dimensions: tc.body.dimensions, reason: tc.body.reason, latencyMs: tc.body.latencyMs };
    if (!tc.body.ok) throw new Error(`Prueba de conectividad fallida: ${JSON.stringify(out.testConnection)}`);

    const ctl = await post('/api/v1/admin/ai/tenant-controls', { embedding: { deploymentId: dep!.id, modelCode: 'GEMINI_EMBEDDING_001_1536' } });
    out.tenantControls = { status: ctl.status, model: ctl.body.embedding_model_code, detail: ctl.body.detail };
    if (ctl.status !== 201) throw new Error(`tenant-controls: ${JSON.stringify(out.tenantControls)}`);

    const plan = await post('/api/v1/admin/ai/embeddings/reindex', { dryRun: true });
    out.plan = plan.body;
    const run = await post('/api/v1/admin/ai/embeddings/reindex', { limit: 2000 });
    out.reindex = run.status === 201 ? run.body : { status: run.status, detail: run.body?.detail ?? run.body?.message };
    console.log(JSON.stringify(out, null, 1));
  } finally {
    await app.close();
  }
}

main().catch((e) => {
  console.error(JSON.stringify({ level: 'error', event: 'dev.enable_gemini_embeddings.failed', error: e instanceof Error ? e.message : String(e) }));
  process.exit(1);
});
