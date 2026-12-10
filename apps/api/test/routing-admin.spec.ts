import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseService } from '../src/database/database.service';
import { createConfiguredApp } from '../src/main';
import { adminTokens, bearer } from './helpers/auth';
import { newPerson } from './helpers/people';

/**
 * F13-08 — Administración de colas, habilidades y políticas por API, y su efecto en el motor de reparto.
 * PostgreSQL y API reales; datos sintéticos propios. Al terminar restituye la política que estaba en vigor.
 */
const TENANT = '11111111-1111-1111-1111-111111111111';
const run = Date.now().toString().slice(-8);

describe('F13-08 — colas, habilidades y políticas', () => {
  let app: INestApplication;
  let db: DatabaseService;
  let originalPolicy: string | null = null;
  let contactId = '';
  let accountId = '';
  const p: Record<string, { id: string; token: string; name: string }> = {};
  const queues: string[] = [];
  const http = () => app.getHttpServer();
  const R = '/api/v1/routing-admin';
  const as = (who: string) => {
    const t = who === 'admin' ? adminTokens().acmeAdmin : p[who].token;
    return {
      get: (u: string) => request(http()).get(u).set(bearer(t)),
      post: (u: string, b?: object) => request(http()).post(u).set(bearer(t)).send(b ?? {}),
      put: (u: string, b?: object) => request(http()).put(u).set(bearer(t)).send(b ?? {}),
      del: (u: string) => request(http()).delete(u).set(bearer(t)),
    };
  };
  const q = <T = Record<string, any>>(sql: string, params: unknown[] = []) =>
    db.withTenantTx({ tenantId: TENANT, actorId: null, correlationId: 'test-f13-08' }, async (c) => (await c.query(sql, params)).rows as T[]);
  let n = 0;
  async function queue(extra: object = {}) {
    const r = await as('sup').post(`${R}/queues`, { code: `F1308_${run}_${(n += 1)}`, name: `Cola F13 ${run} ${n}`, channelTypes: ['WHATSAPP'], slaTargetSec: 60, maxWaitSec: 600, priorityWeight: 1, ...extra });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    queues.push(r.body.id);
    return r.body.id as string;
  }
  async function skill(label: string, category = 'PRODUCT') {
    const code = `F1308_${label}_${run}`;
    const r = await as('sup').post(`${R}/skills`, { code, name: `Habilidad ${label} ${run}`, category });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return { id: r.body.id as string, code };
  }
  const conv = async (queueId: string | null, lang = 'es') => (await q<{ id: string }>(
    `INSERT INTO conversation.conversations (tenant_id, contact_id, channel_account_id, channel_type, status, queue_id, detected_language, queued_at)
     VALUES ($1, $2, $3, 'WHATSAPP', 'QUEUED', $4, $5, now()) RETURNING id`, [TENANT, contactId, accountId, queueId, lang]))[0].id;
  const available = (who: string, cap = 10) => q(
    `INSERT INTO workforce.agent_capacity_snapshots (tenant_id, user_id, presence_state, max_capacity_score, is_routable, captured_at) VALUES ($1, $2, 'AVAILABLE', $3, true, clock_timestamp())`, [TENANT, p[who].id, cap]);
  const member = (queueId: string, who: string, chats = 3, isActive = true) =>
    as('sup').put(`${R}/queues/${queueId}/members/${p[who].id}`, { maxConcurrentChats: chats, maxConcurrentEmails: 5, maxConcurrentCalls: 1, isActive });
  const decide = (conversationId: string) => as('sup').post('/api/v1/routing/decisions', { conversationId });
  const off = (id: string) => as('sup').post(`${R}/queues/${id}/status`, { isActive: false, reason: 'Cierre de la prueba' });

  beforeAll(async () => {
    app = await createConfiguredApp();
    await app.init();
    db = app.get(DatabaseService);
    const acme = { slug: 'acme-fin-co', domain: 'acmefin.co' };
    for (const [l, r] of [['sup', 'SUPERVISOR'], ['a1', 'AGENT'], ['a2', 'AGENT']] as const) p[l] = await newPerson(http(), adminTokens().acmeAdmin, acme, `f1308.${l}.${run}`, r);
    p.nova = await newPerson(http(), adminTokens().novaAdmin, { slug: 'nova-health-mx', domain: 'novahealth.mx' }, `f1308.nova.${run}`,
      { code: `F1308_${run}`, permissions: ['routing.queues.manage', 'routing.policies.manage', 'routing.policies.approve'] });
    contactId = (await q(`SELECT id FROM crm.contacts ORDER BY created_at LIMIT 1`))[0].id;
    accountId = (await q(`SELECT id FROM channel.channel_accounts WHERE channel_type = 'WHATSAPP' ORDER BY created_at LIMIT 1`))[0].id;
    originalPolicy = (await as('sup').get(`${R}/policies`)).body.activeVersionId;
    await available('a1');
    await available('a2');
  }, 120_000);

  afterAll(async () => {
    if (db) {
      const now = (await as('sup').get(`${R}/policies`)).body.activeVersionId;
      if (originalPolicy && now !== originalPolicy) expect((await as('sup').post(`${R}/policies/${originalPolicy}/restore`, { reason: 'Fin de la prueba F13-08' })).status).toBe(200);
      await q(`UPDATE conversation.conversations SET status = 'ABANDONED' WHERE queue_id = ANY($1::uuid[]) AND status IN ('QUEUED','ASSIGNED')`, [queues]);
      await q(`UPDATE workforce.queues SET is_active = false WHERE id = ANY($1::uuid[])`, [queues]);
    }
    await app?.close();
  });

  it('RA-01: crear, editar y validar una cola; todo auditado con antes y después', async () => {
    const s = await skill('COLA');
    const back = await queue();
    const id = await queue({ requiredSkillIds: [s.id], overflowQueueId: back });
    expect((await as('sup').post(`${R}/queues`, { code: `F1308_${run}_${n}`, name: 'Repetida', channelTypes: ['WHATSAPP'], slaTargetSec: 60, maxWaitSec: 60 })).status).toBe(409);
    const base = { name: 'Cola editada', channelTypes: ['WHATSAPP', 'WEB_CHAT'], requiredSkillIds: [], slaTargetSec: 30, maxWaitSec: 300, overflowQueueId: back, priorityWeight: 2 };
    expect((await as('sup').put(`${R}/queues/${id}`, base)).status).toBe(200);
    for (const bad of [{ overflowQueueId: id }, { overflowQueueId: randomUUID() }, { channelTypes: [] }, { requiredSkillIds: [randomUUID()] }, { slaTargetSec: 0 }, { channelTypes: ['EMAIL'] }]) {
      expect((await as('sup').put(`${R}/queues/${id}`, { ...base, ...bad })).status, JSON.stringify(bad)).toBe(400);
    }
    const a = await q(`SELECT action, actor_id, before_redacted->>'name' AS antes, after_redacted->>'name' AS despues FROM audit.audit_events WHERE resource_id = $1 ORDER BY chain_sequence_no`, [id]);
    expect(a.map((x) => x.action)).toEqual(['QUEUE_CREATED', 'QUEUE_UPDATED']);
    expect(a[1]).toMatchObject({ actor_id: p.sup.id, antes: `Cola F13 ${run} ${n}`, despues: 'Cola editada' });
  });

  it('RA-02: no se desactiva una cola con conversaciones en espera ni la de respaldo de otra; sí cuando queda libre', async () => {
    const back = await queue();
    const id = await queue({ overflowQueueId: back });
    const c = await conv(id);
    const no = await off(id);
    expect([no.status, no.body.code]).toEqual([409, 'QUEUE_HAS_WAITING']);
    expect((await off(back)).body.code).toBe('QUEUE_IS_OVERFLOW');
    const chan = await as('sup').put(`${R}/queues/${id}`, { name: 'Sin canal', channelTypes: ['WEB_CHAT'], slaTargetSec: 60, maxWaitSec: 60, overflowQueueId: null });
    expect(chan.body.code).toBe('QUEUE_HAS_WAITING');
    await q(`UPDATE conversation.conversations SET status = 'ABANDONED' WHERE id = $1`, [c]);
    expect((await off(id)).status).toBe(200);
    expect((await off(back)).status).toBe(200);
    // Nadie puede enviar después una conversación a la cola inactiva
    const other = await conv(await queue());
    expect((await as('sup').post(`/api/v1/conversations/${other}/transfer`, { toQueueId: id, reasonCode: 'PRUEBA', handoffContextSummary: 'Traspaso de prueba a una cola inactiva' })).status).toBe(404);
  });

  it('RA-03: desactivar mientras llegan traspasos: nunca queda una conversación esperando en una cola inactiva', async () => {
    const src = await queue();
    for (let i = 0; i < 6; i += 1) {
      const target = await queue();
      const c = await conv(src);
      const [a, b] = await Promise.all([
        off(target),
        as('sup').post(`/api/v1/conversations/${c}/transfer`, { toQueueId: target, reasonCode: 'PRUEBA', handoffContextSummary: 'Traspaso simultáneo de prueba' }),
      ]);
      expect([[200, 404], [409, 201]], `${a.status}/${b.status} ${JSON.stringify(b.body)}`).toContainEqual([a.status, b.status]);
    }
    expect(await q(`SELECT 1 FROM conversation.conversations c JOIN workforce.queues w ON w.id = c.queue_id WHERE NOT w.is_active AND c.assigned_user_id IS NULL AND c.status::text IN ('QUEUED','TRANSFERRED') AND w.id = ANY($1::uuid[])`, [queues])).toHaveLength(0);
  });

  it('RA-04: miembros y capacidad por canal: el motor respeta el máximo configurado, también con decisiones simultáneas', async () => {
    const id = await queue();
    expect((await member(id, 'a1', 2)).status).toBe(200);
    const cs = await Promise.all([1, 2, 3, 4, 5].map(() => conv(id)));
    const ds = await Promise.all(cs.map(decide));
    expect(ds.filter((d) => d.body.selectedAgent?.userId === p.a1.id)).toHaveLength(2);
    expect(ds.find((d) => !d.body.selectedAgent)!.body.candidates[0].exclusionReasons).toEqual(['CAPACIDAD_DE_CANAL_COMPLETA(2/2)']);
    await member(id, 'a1', 3);
    const waiting = cs.filter((_, i) => !ds[i].body.selectedAgent);
    expect((await decide(waiting[0])).body.selectedAgent?.userId).toBe(p.a1.id);
    expect((await member(id, 'a1', 3, false)).status).toBe(200);
    const none = await decide(waiting[1]);
    expect(none.body.selectedAgent).toBeNull();
    const list = (await as('sup').get(`${R}/queues/${id}/members`)).body.items;
    expect(list).toEqual([expect.objectContaining({ user_id: p.a1.id, is_active: false, in_attention: 3 })]);
    for (const bad of [{ maxConcurrentChats: -1 }, { maxConcurrentCalls: 3 }]) {
      expect((await as('sup').put(`${R}/queues/${id}/members/${p.a1.id}`, { maxConcurrentChats: 1, maxConcurrentEmails: 1, maxConcurrentCalls: 1, ...bad })).status).toBe(400);
    }
    await q(`UPDATE conversation.conversations SET status = 'RESOLVED' WHERE queue_id = $1 AND status = 'ASSIGNED'`, [id]);
  });

  it('RA-05: habilidades con nivel y vencimiento: vencida no cuenta; en uso no se desactiva', async () => {
    const s = await skill('CERT');
    const id = await queue({ requiredSkillIds: [s.id] });
    await member(id, 'a2');
    const set = (b: object) => as('sup').put(`${R}/people/${p.a2.id}/skills/${s.id}`, b);
    expect((await set({ proficiencyLevel: 6, isCertified: true })).status).toBe(400);
    expect((await set({ proficiencyLevel: 4, isCertified: false, certifiedUntil: '2030-01-01T00:00:00Z' })).status).toBe(400);
    expect((await set({ proficiencyLevel: 4, isCertified: true, certifiedUntil: '2020-01-01T00:00:00Z' })).status).toBe(200);
    const c = await conv(id);
    expect((await decide(c)).body.candidates[0].exclusionReasons).toEqual(['FALTA_SKILL_CERTIFICADA(1)']);
    expect((await set({ proficiencyLevel: 4, isCertified: true, certifiedUntil: '2099-01-01T00:00:00Z' })).status).toBe(200);
    const me = ((await as('sup').get(`${R}/people`)).body.items as any[]).find((x) => x.id === p.a2.id);
    expect(me.skills).toEqual([expect.objectContaining({ skillId: s.id, proficiencyLevel: 4, isCurrent: true })]);
    expect((await decide(c)).body.selectedAgent?.userId).toBe(p.a2.id);
    const no = await as('sup').post(`${R}/skills/${s.id}/status`, { isActive: false, reason: 'Ya no aplica' });
    expect([no.status, no.body.code]).toEqual([409, 'SKILL_IN_USE']);
    expect((await as('sup').del(`${R}/people/${p.a2.id}/skills/${s.id}`)).status).toBe(200);
    expect((await as('sup').del(`${R}/people/${p.a2.id}/skills/${s.id}`)).status).toBe(404);
    const audit = (await q(`SELECT action FROM audit.audit_events WHERE resource_id = $1 AND action LIKE 'USER_SKILL%' ORDER BY chain_sequence_no`, [p.a2.id])).map((a) => a.action);
    expect(audit).toEqual(['USER_SKILL_SET', 'USER_SKILL_SET', 'USER_SKILL_REMOVED']);
    await q(`UPDATE conversation.conversations SET status = 'RESOLVED' WHERE id = $1`, [c]);
  });

  it('RA-06: política: borrador, simulación, aprobación de otra persona, efecto real y vuelta a la anterior', async () => {
    const lang = await skill('EN', 'LANGUAGE');
    const id = await queue();
    await member(id, 'a1');
    const c = await conv(id, 'en');
    const list = (await as('admin').get(`${R}/policies`)).body;
    const config = { ...list.defaults, languageSkills: { en: [lang.code] } };
    expect((await as('sup').post(`${R}/policies`, { config, reason: 'Exigir inglés certificado' })).status).toBe(403); // el supervisor aprueba, no propone
    expect((await as('admin').post(`${R}/policies`, { config: { ...config, reglaInventada: true }, reason: 'Clave desconocida' })).status).toBe(400);
    expect((await as('admin').post(`${R}/policies`, { config: { ...config, languageSkills: { en: ['NO_EXISTE'] } }, reason: 'Habilidad inexistente' })).status).toBe(400);
    const d = await as('admin').post(`${R}/policies`, { config, reason: 'Exigir inglés certificado' });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    const ok = (who: string, hash = d.body.configSha256) => as(who).post(`${R}/policies/${d.body.id}/approve`, { configSha256: hash });
    expect((await ok('sup')).body.code).toBe('POLICY_NOT_SIMULATED');

    const before = (await q(`SELECT (SELECT count(*) FROM routing.routing_decisions)::int AS d, (SELECT assigned_user_id FROM conversation.conversations WHERE id = $1) AS a`, [c]))[0];
    const sim = await as('sup').post(`${R}/policies/${d.body.id}/simulate`, { limit: 50 });
    expect(sim.status, JSON.stringify(sim.body)).toBe(200);
    const item = sim.body.items.find((i: any) => i.conversationId === c);
    expect(item).toMatchObject({ changed: true, current: { agentId: p.a1.id, qualified: 1 }, proposed: { agentId: null, qualified: 0 } });
    expect((await q(`SELECT (SELECT count(*) FROM routing.routing_decisions)::int AS d, (SELECT assigned_user_id FROM conversation.conversations WHERE id = $1) AS a`, [c]))[0]).toEqual(before);

    // Editar después de simular obliga a simular otra vez
    const e = await as('admin').put(`${R}/policies/${d.body.id}`, { config: { ...config, slaOverflow: false }, reason: 'Sin cola de respaldo' });
    expect(e.status).toBe(200);
    expect((await ok('sup')).status).toBe(409); // huella de la versión anterior del borrador
    expect((await ok('sup', e.body.configSha256)).body.code).toBe('POLICY_NOT_SIMULATED');
    await as('admin').post(`${R}/policies/${d.body.id}/simulate`, {});
    const self = await ok('admin', e.body.configSha256);
    expect([self.status, self.body.code]).toEqual([403, 'POLICY_SAME_PERSON']);

    const both = await Promise.all([ok('sup', e.body.configSha256), ok('sup', e.body.configSha256)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await q(`SELECT id FROM routing.routing_policy_versions WHERE status = 'PUBLISHED'`)).toEqual([{ id: d.body.id }]);
    const r1 = await decide(c);
    expect(r1.body.decision.policy_version_id).toBe(d.body.id);
    expect(r1.body.candidates[0].exclusionReasons).toEqual(['FALTA_SKILL_IDIOMA_en']);
    expect((await as('sup').post(`${R}/skills/${lang.id}/status`, { isActive: false, reason: 'Ya no aplica' })).body.code).toBe('SKILL_IN_USE');

    // Vuelta atrás: no la hace quien creó la versión que se restituye
    expect(originalPolicy).not.toBeNull();
    expect((await as('admin').post(`${R}/policies/${originalPolicy}/restore`, { reason: 'Volver a la anterior' })).status).toBe(403);
    expect((await as('sup').post(`${R}/policies/${originalPolicy}/restore`, { reason: 'Volver a la anterior' })).status).toBe(200);
    expect((await decide(c)).body.selectedAgent?.userId).toBe(p.a1.id);
    const audit = (await q(`SELECT action FROM audit.audit_events WHERE resource_id = $1 ORDER BY chain_sequence_no`, [d.body.id])).map((a) => a.action);
    expect(audit).toEqual(['ROUTING_POLICY_DRAFTED', 'ROUTING_POLICY_SIMULATED', 'ROUTING_POLICY_DRAFT_EDITED', 'ROUTING_POLICY_SIMULATED', 'ROUTING_POLICY_APPROVED']);
    await q(`UPDATE conversation.conversations SET status = 'RESOLVED' WHERE id = $1`, [c]);
  });

  it('RA-07: la base impide lo mismo aunque se salte la API', async () => {
    const list = (await as('admin').get(`${R}/policies`)).body;
    const d = (await as('admin').post(`${R}/policies`, { config: list.defaults, reason: 'Borrador para la base' })).body.id;
    const err = (sql: string, v: unknown[]) => q(sql, v).then(() => null, (e: { code?: string }) => e.code);
    expect(await err(`UPDATE routing.routing_policy_versions SET status = 'PUBLISHED', published_at = now(), approved_by = created_by, activated_by = created_by WHERE id = $1`, [d])).toBe('42501');
    expect(await err(`UPDATE routing.routing_policy_versions SET created_by = $2 WHERE id = $1`, [d, p.sup.id])).toBe('42501');
    expect(await err(`UPDATE routing.routing_policy_versions SET hard_rules_config = '{}'::jsonb WHERE id = $1`, [originalPolicy])).toBe('42501');
    expect(await err(`DELETE FROM routing.routing_policy_versions WHERE id = $1`, [d])).toBe('42501');
    expect(await err(`INSERT INTO routing.routing_policy_versions (tenant_id, policy_id, version_number, status) SELECT tenant_id, policy_id, 9999, 'PUBLISHED' FROM routing.routing_policy_versions WHERE id = $1`, [d])).toBe('23514');
    expect((await as('admin').post(`${R}/policies/${d}/discard`, { reason: 'Fin de la prueba' })).status).toBe(200);
    expect((await as('sup').post(`${R}/policies/${d}/restore`, { reason: 'Nunca estuvo en vigor' })).status).toBe(409);
  });

  it('RA-08: otra organización no ve ni toca nada; un asesor no tiene acceso', async () => {
    const s = await skill('AISLA');
    const id = await queue();
    expect(((await as('nova').get(`${R}/queues`)).body.items as any[]).some((x) => x.id === id)).toBe(false);
    expect((await as('nova').get(`${R}/queues/${id}/members`)).status).toBe(404);
    expect((await as('nova').put(`${R}/queues/${id}`, { name: 'Ajena', channelTypes: ['WHATSAPP'], slaTargetSec: 1, maxWaitSec: 1 })).status).toBe(404);
    expect((await as('nova').put(`${R}/people/${p.a1.id}/skills/${s.id}`, { proficiencyLevel: 1, isCertified: true })).status).toBe(404);
    expect((await as('nova').post(`${R}/policies/${originalPolicy}/restore`, { reason: 'Política ajena' })).status).toBe(404);
    expect((await as('nova').post(`${R}/queues`, { code: `F1308_X_${run}`, name: 'Con cola ajena', channelTypes: ['WHATSAPP'], slaTargetSec: 1, maxWaitSec: 1, overflowQueueId: id })).status).toBe(400);
    // Persona de otra organización en una cola propia
    expect((await as('sup').put(`${R}/queues/${id}/members/${p.nova.id}`, { maxConcurrentChats: 1, maxConcurrentEmails: 1, maxConcurrentCalls: 1 })).status).toBe(404);
    for (const u of ['queues', 'skills', 'people', 'policies']) expect((await as('a1').get(`${R}/${u}`)).status).toBe(403);
    expect((await as('a1').post(`${R}/queues`, {})).status).toBe(403);
  });
});
