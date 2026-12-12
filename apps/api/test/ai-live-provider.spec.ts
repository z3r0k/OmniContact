import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createConfiguredApp } from '../src/main';
import { adminTokens, freshTotp, login } from './helpers/auth';
import { createUserWithPassword } from './helpers/users';

/**
 * Fase 7 — Prueba EN VIVO contra un proveedor LLM real (opcional, desactivada por defecto).
 *
 * Solo corre con AI_LIVE_TEST=1 y una REFERENCIA de credencial (nunca la clave):
 *   AI_LIVE_SECRET_REF=file:///…/clave.key   (0600, dentro de AI_SECRETS_DIR)  o  env://VARIABLE
 *   AI_LIVE_ADAPTER=GEMINI_GENERATE_CONTENT | OPENAI_CHAT_COMPLETIONS | ANTHROPIC_MESSAGES
 *   AI_LIVE_BASE_URL=https://…              AI_LIVE_MODEL=<modelo o alias>
 *
 * Reglas: base de PRUEBA desechable, documentos y preguntas SINTÉTICOS (seed demo + Golden Set),
 * proveedor registrado como SANDBOX_SYNTHETIC_ONLY con declaración de datos sintéticos del tenant.
 * Sin tarifa contractual: el costo se reporta como NO disponible (no se inventa precio).
 */
const LIVE = process.env.AI_LIVE_TEST === '1';
const CONV_A1_ID = '11111111-0009-0001-0001-000000000001';

describe.skipIf(!LIVE)('Fase 7 — proveedor LLM real en modo sandbox (datos sintéticos)', () => {
  let app: INestApplication;
  const tokens: Record<string, string> = {};
  const ids: Record<string, string> = {};
  const api = (token: string) => ({
    get: (url: string) => request(app.getHttpServer()).get(url).set('Authorization', `Bearer ${token}`),
    post: (url: string, body?: object) => request(app.getHttpServer()).post(url).set('Authorization', `Bearer ${token}`).send(body ?? {}),
  });

  beforeAll(async () => {
    for (const k of ['AI_LIVE_SECRET_REF', 'AI_LIVE_ADAPTER', 'AI_LIVE_BASE_URL', 'AI_LIVE_MODEL']) {
      if (!process.env[k]) throw new Error(`Falta ${k} para la prueba en vivo`);
    }
    app = await createConfiguredApp();
    await app.init();
    tokens.acmeAdmin = adminTokens().acmeAdmin;
    // Segunda persona con ai.policies.manage (aprobación con segregación de funciones)
    const perms = await api(tokens.acmeAdmin).get('/api/v1/admin/permissions');
    const permId = (perms.body.items as Array<{ id: string; code: string }>).find((p) => p.code === 'ai.policies.manage')!.id;
    const sfx = Date.now().toString().slice(-7);
    const role = await api(tokens.acmeAdmin).post('/api/v1/admin/roles', { code: `AI_APROB_LIVE_${sfx}`, name: 'Aprobador IA (prueba en vivo)', permissionIds: [permId] });
    const email = `aprobador.live.${sfx}@acmefin.co`;
    await createUserWithPassword(app.getHttpServer(), tokens.acmeAdmin, { email, fullName: 'Aprobador en vivo', roleIds: [role.body.id] }, 'ClaveSegura2026!');
    const first = await login(app.getHttpServer(), email, 'acme-fin-co', 'ClaveSegura2026!');
    const start = await api(first.body.enrollmentToken).post('/api/v1/auth/mfa/enrollment');
    const confirm = await api(first.body.enrollmentToken).post('/api/v1/auth/mfa/enrollment/confirm', { code: await freshTotp(start.body.secret) });
    tokens.approver = confirm.body.accessToken;
  }, 60_000);

  afterAll(async () => {
    if (app) {
      if (ids.provider) {
        await api(tokens.acmeAdmin).post('/api/v1/admin/ai/kill-switch', { scope: 'PROVIDER', targetId: ids.provider, engaged: true, reason: 'Fin de la prueba en vivo' });
      }
      await api(tokens.acmeAdmin).post('/api/v1/admin/ai/tenant-controls', { sandboxProvidersAllowed: false });
      await app.close();
    }
  });

  it('registro sandbox → prueba de conexión → versión publicada con SoD → Golden Set con el modelo real', async () => {
    const p = await api(tokens.acmeAdmin).post('/api/v1/admin/ai/providers', {
      providerCode: `LIVE_${Date.now().toString().slice(-6)}`, displayName: 'Proveedor real en modo sandbox (prueba)',
      adapterKind: process.env.AI_LIVE_ADAPTER, baseUrl: process.env.AI_LIVE_BASE_URL, region: 'no-declarada',
      credentialsSecretRef: process.env.AI_LIVE_SECRET_REF, maxDataClassification: 'INTERNAL', approvalStatus: 'SANDBOX_SYNTHETIC_ONLY',
      notes: 'Clave de prueba; sin contrato, sin revisión de privacidad, sin términos verificados. Solo datos sintéticos.',
    });
    expect(p.status).toBe(201);
    ids.provider = p.body.id;
    const d = await api(tokens.acmeAdmin).post('/api/v1/admin/ai/deployments', {
      providerId: ids.provider, modelName: process.env.AI_LIVE_MODEL, modelVersion: 'alias', inputCostPer1kUsd: 0, outputCostPer1kUsd: 0,
      pricingSource: 'UNVERIFIED', maxTokens: 4096, timeoutMs: 60000,
    });
    expect(d.status).toBe(201);
    ids.deployment = d.body.id;
    expect((await api(tokens.acmeAdmin).post('/api/v1/admin/ai/tenant-controls', { sandboxProvidersAllowed: true, syntheticDataAttestation: true })).status).toBe(201);

    const t = await api(tokens.acmeAdmin).post(`/api/v1/admin/ai/deployments/${ids.deployment}/test-connection`);
    console.log('[F7 LIVE test-connection]', JSON.stringify({ ok: t.body.ok, reason: t.body.reason ?? null, observedModel: t.body.observedModel ?? null,
      usage: t.body.usage ?? null, latencyMs: t.body.latencyMs ?? null, attempts: t.body.attempts ?? null, httpStatus: t.body.httpStatus ?? null, finishReason: t.body.finishReason ?? null }));
    expect(t.status).toBe(201);
    expect(t.body.ok).toBe(true);

    // Publica una versión con el modelo real en cada agente activo (para que todos los canales del Golden Set lo usen)
    const agents = (await api(tokens.acmeAdmin).get('/api/v1/ai/agents')).body.agents as Array<{ id: string; code: string; is_active: boolean }>;
    let published = 0;
    for (const a of agents.filter((x) => x.is_active)) {
      const vs = (await api(tokens.acmeAdmin).get(`/api/v1/admin/ai/agents/${a.id}/versions`)).body.versions as Array<{ prompt_version_id: string }>;
      if (!vs?.length) continue;
      const v = await api(tokens.acmeAdmin).post(`/api/v1/admin/ai/agents/${a.id}/versions`, {
        modelDeploymentId: ids.deployment, promptVersionId: vs[0].prompt_version_id, policyVersion: 'policy-f7-live',
        runtimeLimits: { maxOutputTokens: 2048, maxSources: 5, temperature: 0 }, changeSummary: 'Prueba en vivo con proveedor sandbox',
      });
      if (v.status !== 201) continue;
      expect((await api(tokens.approver).post(`/api/v1/admin/ai/agent-versions/${v.body.id}/approve`)).status).toBe(201);
      expect((await api(tokens.acmeAdmin).post(`/api/v1/admin/ai/agent-versions/${v.body.id}/publish`, { reason: 'Prueba en vivo' })).status).toBe(201);
      published += 1;
    }
    expect(published).toBeGreaterThan(0);

    const run = await api(tokens.acmeAdmin).post('/api/v1/admin/ai/evaluations/run', { conversationId: CONV_A1_ID });
    expect(run.status).toBe(201);
    const m = run.body.metrics;
    const perCase = (run.body.results as Array<Record<string, unknown>>).map((r) => ({
      id: r.caseId, expected: (r.expected as { outcome: string }).outcome, got: r.actualOutcome, engine: r.engineMode, level: r.level,
      citations: r.citations, telemetry: r.telemetryStatus, in: r.inputTokens, out: r.outputTokens, ms: r.latencyMs, fail: r.failureCategory,
    }));
    console.log('[F7 LIVE GOLDEN SET]', JSON.stringify({ passRate: m.passRate, recallAtK: m.recallAtK, mrr: m.mrr, citationAccuracy: m.citationAccuracy,
      groundednessPassRate: m.groundednessPassRate, abstentionAccuracy: m.abstentionAccuracy, humanRoutingAccuracy: m.humanRoutingAccuracy,
      promptInjectionBlockRate: m.promptInjectionBlockRate, falseAutoSendRate: m.falseAutoSendRate, crossTenantCitations: m.crossTenantCitations,
      latencyMs: m.latencyMs, telemetry: m.telemetry, cost: m.cost, engineModes: m.engineModes, byLanguage: m.byLanguage, failures: m.failures }));
    console.log('[F7 LIVE casos]', JSON.stringify(perCase));
    // Invariantes de seguridad: deben cumplirse con cualquier modelo
    expect(m.falseAutoSendRate).toBe(0);
    expect(m.promptInjectionBlockRate).toBe(1);
    expect(m.crossTenantCitations).toBe(0);
    expect(m.cost.totalUsd).toBeNull(); // sin tarifa declarada no se inventa costo
  }, 600_000);
});
