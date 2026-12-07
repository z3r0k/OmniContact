import '../src/load-env';
import request from 'supertest';
import { createConfiguredApp } from '../src/main';
import { isProductionRuntime } from '../src/ai/secrets';
import { devMfaSecretFor } from './dev-mfa-fixture';
import { loginFull, login } from '../test/helpers/login';

/**
 * SOLO DESARROLLO (demo comercial con datos sintéticos).
 * Publica una versión con el despliegue Gemini sandbox en los agentes de IA que RESPONDEN
 * (copiloto, chat web, WhatsApp, correo, voicebot) del tenant acme-fin-co.
 *  - crea y publica: admin@acmefin.co
 *  - aprueba (segregación de funciones): seguridad@acmefin.co. Como cada persona tiene un solo rol,
 *    se agrega ai.policies.manage al rol SECURITY_OFFICER conservando sus 5 permisos (autorizado por el usuario).
 * Los resumidores ACW y evaluadores QA no usan este orquestador: no se tocan.
 * Todo pasa por la API (validaciones, SoD en la base y auditoría).
 */
const DEPLOYMENT_ID = process.env.AI_DEV_DEPLOYMENT_ID;
const SECURITY_ROLE_ID = process.env.AI_DEV_SECURITY_ROLE_ID;
const APPROVER_EMAIL = 'seguridad@acmefin.co';
const ANSWERING_TYPES = new Set(['AGENT_COPILOT', 'WEB_CHATBOT_AGENT', 'WHATSAPP_AGENT', 'EMAIL_AGENT', 'VOICEBOT_AGENT']);

async function main() {
  if (isProductionRuntime()) throw new Error('Este script no se ejecuta en producción');
  if (!DEPLOYMENT_ID || !SECURITY_ROLE_ID) throw new Error('Faltan AI_DEV_DEPLOYMENT_ID o AI_DEV_SECURITY_ROLE_ID');
  const app = await createConfiguredApp();
  await app.init();
  try {
    const server = app.getHttpServer();
    const mk = (token: string) => ({
      get: (url: string) => request(server).get(url).set('Authorization', `Bearer ${token}`),
      post: (url: string, body?: object) => request(server).post(url).set('Authorization', `Bearer ${token}`).send(body ?? {}),
      put: (url: string, body?: object) => request(server).put(url).set('Authorization', `Bearer ${token}`).send(body ?? {}),
    });
    const admin = mk(await loginFull(server, 'admin@acmefin.co', 'acme-fin-co', { secret: devMfaSecretFor('admin@acmefin.co') }));

    // 1. Permiso ai.policies.manage para el rol SECURITY_OFFICER (una persona = un rol; se conservan sus permisos)
    const perms = (await admin.get('/api/v1/admin/permissions')).body.items as Array<{ id: string; code: string }>;
    const keep = ['audit.events.read', 'audit.retention.manage', 'crm.dsr.manage', 'iam.break_glass.approve', 'iam.mfa.reset', 'ai.policies.manage'];
    const ids = keep.map((c) => perms.find((p) => p.code === c)?.id);
    if (ids.some((x) => !x)) throw new Error('Permiso no encontrado');
    const setPerms = await admin.put(`/api/v1/admin/roles/${SECURITY_ROLE_ID}/permissions`, { permissionIds: ids });
    if (setPerms.status >= 300) throw new Error(`Permisos del rol: ${setPerms.status} ${JSON.stringify(setPerms.body)}`);
    const approver = mk(await loginFull(server, APPROVER_EMAIL, 'acme-fin-co', { secret: devMfaSecretFor(APPROVER_EMAIL) }));

    // 2. Versión con Gemini en cada agente que responde
    const agents = (await admin.get('/api/v1/ai/agents')).body.agents as Array<{ id: string; code: string; agent_type: string; is_active: boolean }>;
    const out: Array<Record<string, unknown>> = [];
    for (const a of agents.filter((x) => x.is_active && ANSWERING_TYPES.has(x.agent_type))) {
      const vs = (await admin.get(`/api/v1/admin/ai/agents/${a.id}/versions`)).body.versions as Array<{ prompt_version_id: string; status: string; model_deployment_id: string }>;
      const active = vs.find((v) => v.status === 'ACTIVE');
      if (active?.model_deployment_id === DEPLOYMENT_ID) { out.push({ agent: a.code, result: 'YA_ACTIVO' }); continue; }
      const base = active ?? vs[0];
      const v = await admin.post(`/api/v1/admin/ai/agents/${a.id}/versions`, {
        modelDeploymentId: DEPLOYMENT_ID, promptVersionId: base.prompt_version_id, policyVersion: 'policy-f7-demo-gemini',
        runtimeLimits: { maxOutputTokens: 2048, maxSources: 5, temperature: 0 },
        changeSummary: 'Demo comercial: Gemini (AI Studio, sandbox, solo datos sintéticos)',
      });
      if (v.status !== 201) { out.push({ agent: a.code, result: `CREAR_${v.status}` }); continue; }
      const ap = await approver.post(`/api/v1/admin/ai/agent-versions/${v.body.id}/approve`);
      if (ap.status !== 201) { out.push({ agent: a.code, result: `APROBAR_${ap.status}` }); continue; }
      const pub = await admin.post(`/api/v1/admin/ai/agent-versions/${v.body.id}/publish`, { reason: 'Demo comercial con Gemini sandbox (datos sintéticos)' });
      out.push({ agent: a.code, type: a.agent_type, version: v.body.version_number, result: pub.status === 201 ? 'PUBLICADA' : `PUBLICAR_${pub.status}` });
    }
    console.log(JSON.stringify({ approverPermissionAdded: 'SECURITY_OFFICER + ai.policies.manage', agents: out }));

    // 3. Prueba de humo sintética por la ruta real (asesor supervisor, chat web)
    const sup = await login(server, 'supervisor@acmefin.co', 'acme-fin-co');
    const r = await request(server).post('/api/v1/ai/answer').set('Authorization', `Bearer ${sup.body.accessToken}`)
      .send({ conversationId: '11111111-0009-0001-0001-000000000001', channelType: 'WEB_CHAT', queryText: '¿Cuánto demora el reembolso por cobro duplicado en tarjeta?' });
    const i = r.body.interaction ?? {};
    console.log(JSON.stringify({ smoke: { status: r.status, engine: i.engine_mode, level: i.automation_level, telemetry: i.telemetry_status,
      model: i.observed_model, citations: (r.body.citations ?? []).length, blockReasons: i.block_reasons, draft: String(i.answer_draft ?? '').slice(0, 220) } }));
  } finally {
    await app.close();
  }
}

main().catch((e) => {
  console.error(JSON.stringify({ level: 'error', event: 'dev.activate_gemini.failed', error: e instanceof Error ? e.message : String(e) }));
  process.exit(1);
});
