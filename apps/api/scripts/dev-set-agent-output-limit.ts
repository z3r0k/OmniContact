import '../src/load-env';
import request from 'supertest';
import { createConfiguredApp } from '../src/main';
import { isProductionRuntime } from '../src/ai/secrets';
import { devMfaSecretFor } from './dev-mfa-fixture';
import { loginFull } from '../test/helpers/login';

/**
 * SOLO DESARROLLO (demo con datos sintéticos). Sube el tope de salida (maxOutputTokens) de los agentes de IA
 * que responden en acme-fin-co, mediante una versión nueva por el flujo normal:
 *   admin@acmefin.co crea → seguridad@acmefin.co aprueba (otra persona) → admin publica (retira la anterior).
 * Copia despliegue, prompt, política, herramientas y demás límites de la versión ACTIVA; solo cambia maxOutputTokens.
 * Idempotente: si la versión activa ya tiene el tope pedido, no hace nada.
 * Motivo: con modelos de razonamiento, los tokens de razonamiento cuentan como salida y 2048 se agotaba (LLM_OUTPUT_TRUNCATED).
 */
const MAX = Number(process.env.AI_DEV_MAX_OUTPUT_TOKENS ?? 4096);
const ANSWERING_TYPES = new Set(['AGENT_COPILOT', 'WEB_CHATBOT_AGENT', 'WHATSAPP_AGENT', 'EMAIL_AGENT', 'VOICEBOT_AGENT']);

async function main() {
  if (isProductionRuntime()) throw new Error('Este script no se ejecuta en producción');
  if (!Number.isInteger(MAX) || MAX < 64 || MAX > 16384) throw new Error('AI_DEV_MAX_OUTPUT_TOKENS fuera de rango (64–16384)');
  const app = await createConfiguredApp();
  await app.init();
  try {
    const server = app.getHttpServer();
    const mk = (token: string) => ({
      get: (url: string) => request(server).get(url).set('Authorization', `Bearer ${token}`),
      post: (url: string, body?: object) => request(server).post(url).set('Authorization', `Bearer ${token}`).send(body ?? {}),
    });
    const admin = mk(await loginFull(server, 'admin@acmefin.co', 'acme-fin-co', { secret: devMfaSecretFor('admin@acmefin.co') }));
    const approver = mk(await loginFull(server, 'seguridad@acmefin.co', 'acme-fin-co', { secret: devMfaSecretFor('seguridad@acmefin.co') }));

    const agents = (await admin.get('/api/v1/ai/agents')).body.agents as Array<{ id: string; code: string; agent_type: string; is_active: boolean }>;
    const out: Array<Record<string, unknown>> = [];
    for (const a of agents.filter((x) => x.is_active && ANSWERING_TYPES.has(x.agent_type))) {
      const vs = (await admin.get(`/api/v1/admin/ai/agents/${a.id}/versions`)).body.versions as Array<{
        status: string; version_number: number; model_deployment_id: string; prompt_version_id: string; policy_version: string;
        runtime_limits: Record<string, number> | null; allowed_tool_names: string[] | null;
      }>;
      const active = vs.find((v) => v.status === 'ACTIVE');
      if (!active) { out.push({ agent: a.code, result: 'SIN_VERSION_ACTIVA' }); continue; }
      const limits = { ...(active.runtime_limits ?? {}) };
      if (limits.maxOutputTokens === MAX) { out.push({ agent: a.code, result: 'YA_APLICADO', version: active.version_number }); continue; }
      const before = limits.maxOutputTokens ?? null;
      limits.maxOutputTokens = MAX;
      const v = await admin.post(`/api/v1/admin/ai/agents/${a.id}/versions`, {
        modelDeploymentId: active.model_deployment_id, promptVersionId: active.prompt_version_id, policyVersion: active.policy_version,
        runtimeLimits: limits, allowedToolNames: active.allowed_tool_names ?? [],
        changeSummary: `Demo: tope de salida ${before ?? 'por defecto'} → ${MAX} tokens (el razonamiento del modelo agotaba 2048)`,
      });
      if (v.status !== 201) { out.push({ agent: a.code, result: `CREAR_${v.status}`, detail: v.body?.detail ?? v.body?.message }); continue; }
      const ap = await approver.post(`/api/v1/admin/ai/agent-versions/${v.body.id}/approve`);
      if (ap.status !== 201) { out.push({ agent: a.code, result: `APROBAR_${ap.status}`, detail: ap.body?.detail }); continue; }
      const pub = await admin.post(`/api/v1/admin/ai/agent-versions/${v.body.id}/publish`, { reason: `Demo: tope de salida a ${MAX} tokens` });
      out.push({ agent: a.code, from: active.version_number, to: v.body.version_number, maxOutputTokens: `${before} → ${MAX}`,
        result: pub.status === 201 ? 'PUBLICADA' : `PUBLICAR_${pub.status}` });
    }
    console.log(JSON.stringify({ agents: out }, null, 1));
  } finally {
    await app.close();
  }
}

main().catch((e) => {
  console.error(JSON.stringify({ level: 'error', event: 'dev.set_agent_output_limit.failed', error: e instanceof Error ? e.message : String(e) }));
  process.exit(1);
});
