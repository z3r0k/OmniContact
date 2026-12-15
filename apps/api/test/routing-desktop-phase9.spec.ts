import { INestApplication } from '@nestjs/common';
import { connect as amqpConnect } from 'amqplib';
import { randomUUID } from 'node:crypto';
import { io, Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseService } from '../src/database/database.service';
import { createConfiguredApp } from '../src/main';
import { publishConfirmed } from '../src/messaging/broker';
import { EXCHANGES } from '../src/messaging/contracts';
import { enqueueDomainEvent } from '../src/messaging/domain-events';
import { toEnvelope } from '../src/messaging/outbox-publisher';
import { NotificationRealtimeBridge } from '../src/modules/notifications/notifications.module';
import { adminTokens, bearer, login } from './helpers/auth';
import { createUserWithPassword } from './helpers/users';

/**
 * Fase 9 — Smart Routing, tiempo real, escritorio, copiloto y ACW (tarea 11 de la especificación).
 * PostgreSQL real (RLS), API real y Socket.IO real. Datos sintéticos propios de esta ejecución:
 * colas con prioridad mínima (no compiten con las del seed) que se desactivan al terminar.
 * El puente del broker usa RabbitMQ real si RABBITMQ_TEST_URL está definido; si no, esa prueba se omite
 * y se reporta como omitida (no como aprobada).
 */
const SLUG = 'acme-fin-co';
const PWD = 'ClaveSegura2026!';
const run = Date.now().toString().slice(-7);
const RABBIT = process.env.RABBITMQ_URL || '';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Fase 9 — enrutamiento, escritorio, copiloto y ACW', () => {
  let app: INestApplication;
  let baseUrl = '';
  let db: DatabaseService;
  let tenantId = '';
  let acmeAdmin = '';
  let novaAdmin = '';
  let novaSup = '';
  const id: Record<string, string> = {};
  const t: Record<string, string> = {};
  const sockets: Socket[] = [];
  let skill = '';
  let langSkill = '';
  let qa = '';
  let qb = '';
  let qc = '';
  let contactId = '';
  let accountId = '';

  const http = () => app.getHttpServer();
  const api = (token: string) => ({
    get: (url: string) => request(http()).get(url).set(bearer(token)),
    post: (url: string, body?: object) => request(http()).post(url).set(bearer(token)).send(body ?? {}),
  });
  const q = <R extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    db.withTenantTx({ tenantId, actorId: null, correlationId: `test-f9-${run}` }, async (c) => (await c.query<R>(sql, params)).rows);

  async function newUser(label: string, roleCode: string) {
    const findRole = async () =>
      ((await api(acmeAdmin).get('/api/v1/admin/roles')).body.items as Array<{ id: string; code: string }>).find((r) => r.code === roleCode);
    let role = await findRole();
    if (!role) {
      // Fase 12: en una instalación limpia BI_ANALYST no existe en la base (solo en el código); antes la prueba
      // dependía de que otra suite lo hubiera creado. Se crea aquí de forma idempotente (409 = ya existe).
      const created = await api(acmeAdmin).post('/api/v1/admin/roles', { code: roleCode, name: `Rol ${roleCode} (prueba F9)` });
      expect([201, 409]).toContain(created.status);
      role = await findRole();
    }
    if (!role) throw new Error(`Rol ${roleCode} no disponible`);
    const email = `f9.${label}.${run}@acmefin.co`;
    const created = await createUserWithPassword(http(), acmeAdmin, { email, fullName: `Fase9 ${label}`, roleIds: [role.id] }, PWD);
    expect(created.status).toBe(201);
    id[label] = created.body.id;
    const res = await login(http(), email, SLUG, PWD);
    expect(res.status).toBe(201);
    t[label] = res.body.accessToken;
  }
  const presence = (user: string, state: string, cap = 4) =>
    q(`INSERT INTO workforce.agent_capacity_snapshots (tenant_id, user_id, presence_state, max_capacity_score, is_routable, captured_at)
       VALUES ($1, $2, $3, $4, $5, clock_timestamp())`, [tenantId, id[user], state, cap, ['AVAILABLE', 'BUSY'].includes(state)]);
  const member = (queue: string, user: string) =>
    q(`INSERT INTO workforce.queue_members (tenant_id, queue_id, user_id, is_active) VALUES ($1, $2, $3, true)`, [tenantId, queue, id[user]]);
  const certify = (user: string, skillId: string, level = 3) =>
    q(`INSERT INTO workforce.user_skills (tenant_id, user_id, skill_id, proficiency_level, is_certified) VALUES ($1, $2, $3, $4, true)`,
      [tenantId, id[user], skillId, level]);
  async function newConv(o: { queue?: string | null; lang?: string; cls?: string; jurisdiction?: string; queuedAgoSec?: number; status?: string } = {}) {
    const meta = o.jurisdiction ? { jurisdiction: o.jurisdiction } : {};
    const r = await q<{ id: string }>(
      `INSERT INTO conversation.conversations (tenant_id, contact_id, channel_account_id, channel_type, status, priority, queue_id,
         detected_language, data_classification, metadata, started_at, queued_at, sla_target_sec)
       VALUES ($1, $2, $3, 'WHATSAPP', $4::conversation.conversation_status, 'MEDIUM'::cases.priority_level, $5, $6, $7::platform.data_classification, $8::jsonb,
               now() - make_interval(secs => $9), now() - make_interval(secs => $9), 60)
       RETURNING id`,
      [tenantId, contactId, accountId, o.status ?? 'QUEUED', o.queue === undefined ? qa : o.queue, o.lang ?? 'es', o.cls ?? 'CONFIDENTIAL',
        JSON.stringify(meta), o.queuedAgoSec ?? 1],
    );
    return r[0].id;
  }
  function connect(token: string) {
    const s = io(`${baseUrl}/realtime`, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
    sockets.push(s);
    return new Promise<Socket>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout ws')), 5_000);
      s.on('connection.ready', () => { clearTimeout(timer); resolve(s); });
    });
  }
  function waitFor<T = Record<string, unknown>>(s: Socket, event: string, pred: (p: T) => boolean, ms = 5_000) {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { s.off(event, h); reject(new Error(`sin evento ${event}`)); }, ms);
      // El gateway emite un sobre { tenantId, event, payload, occurredAt }
      const h = (env: { payload?: T }) => {
        const p = (env?.payload ?? env) as T;
        if (pred(p)) { clearTimeout(timer); s.off(event, h); resolve(p); }
      };
      s.on(event, h);
    });
  }
  const notReceived = (s: Socket, event: string, pred: (p: Record<string, unknown>) => boolean, ms = 800) =>
    waitFor(s, event, pred, ms).then(() => false, () => true);

  beforeAll(async () => {
    app = await createConfiguredApp();
    await app.init();
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
    db = app.get(DatabaseService);
    ({ acmeAdmin, novaAdmin } = adminTokens());
    tenantId = (await api(acmeAdmin).get('/api/v1/me')).body.tenantId;
    for (const [l, r] of [['sup', 'SUPERVISOR'], ['a1', 'AGENT'], ['a2', 'AGENT'], ['a3', 'AGENT'], ['a4', 'AGENT'], ['an', 'BI_ANALYST']] as const) {
      await newUser(l, r);
    }
    {
      // Nova no trae rol de supervisión: se crea uno sintético con los permisos de enrutamiento/ACW
      const perms = await request(http()).get('/api/v1/admin/permissions').set(bearer(novaAdmin));
      const want = ['conversation.inbox.handle', 'conversation.monitor', 'routing.decisions.override'];
      const permissionIds = (perms.body.items as Array<{ id: string; code: string }>).filter((x) => want.includes(x.code)).map((x) => x.id);
      expect(permissionIds).toHaveLength(3);
      const created = await request(http()).post('/api/v1/admin/roles').set(bearer(novaAdmin))
        .send({ code: `F9_SUP_${run}`, name: 'Supervisión F9 (sintético)', permissionIds });
      expect(created.status).toBe(201);
      const role = { id: created.body.id as string };
      const email = `f9.novasup.${run}@novahealth.mx`;
      expect((await createUserWithPassword(http(), novaAdmin, { email, fullName: 'Fase9 Nova Sup', roleIds: [role.id] }, PWD)).status).toBe(201);
      novaSup = (await login(http(), email, 'nova-health-mx', PWD)).body.accessToken;
    }
    contactId = (await q<{ id: string }>(`SELECT id FROM crm.contacts ORDER BY created_at LIMIT 1`))[0].id;
    accountId = (await q<{ id: string }>(`SELECT id FROM channel.channel_accounts WHERE channel_type = 'WHATSAPP' ORDER BY created_at LIMIT 1`))[0].id;
    skill = (await q<{ id: string }>(`INSERT INTO workforce.skills (tenant_id, code, name, category) VALUES ($1, $2, 'Skill F9', 'PRODUCT') RETURNING id`, [tenantId, `F9_SK_${run}`]))[0].id;
    langSkill = (await q<{ id: string }>(`INSERT INTO workforce.skills (tenant_id, code, name, category) VALUES ($1, $2, 'Inglés F9', 'LANGUAGE') RETURNING id`, [tenantId, `F9_LANG_EN_${run}`]))[0].id;
    const queue = async (code: string, req: string[], maxWait: number, overflow: string | null) =>
      (await q<{ id: string }>(
        `INSERT INTO workforce.queues (tenant_id, code, name, channel_types, required_skill_ids, sla_target_sec, max_wait_sec, overflow_queue_id, priority_weight, is_active)
         VALUES ($1, $2, $6, ARRAY['WHATSAPP']::channel.channel_type[], $3::uuid[], 60, $4, $5, 1, true) RETURNING id`,
        [tenantId, code, req, maxWait, overflow, `Cola ${code.slice(4, 5)} de prueba F9`]))[0].id;
    qb = await queue(`F9_QB_${run}`, [], 86_400, null);
    qa = await queue(`F9_QA_${run}`, [skill], 30, qb);
    qc = await queue(`F9_QC_${run}`, [], 86_400, null);
    for (const u of ['a1', 'a2', 'a3', 'an']) await member(qa, u);
    await member(qb, 'a3');
    await member(qc, 'a4');
    await certify('a1', skill, 5);
    await certify('a2', skill, 3);
    await certify('an', skill, 5);
    await presence('a1', 'AVAILABLE');
    await presence('a2', 'BUSY');
    await presence('a3', 'AVAILABLE');
    await presence('a4', 'AVAILABLE', 1);
    await presence('an', 'AVAILABLE');
  }, 120_000);

  afterAll(async () => {
    for (const s of sockets) s.close();
    await q(`UPDATE workforce.queues SET is_active = false WHERE id = ANY($1::uuid[])`, [[qa, qb, qc].filter(Boolean)]).catch(() => undefined);
    await app?.close();
  });

  it('P9-01: disponible/ocupado con capacidad elegibles; sin skill y sin permiso excluidos; resultado por regla registrado', async () => {
    const conv = await newConv();
    const d = await api(t.sup).post('/api/v1/routing/decisions', { conversationId: conv });
    expect(d.status).toBe(201);
    expect(d.body.selectedAgent.userId).toBe(id.a1); // mayor nivel de skill, misma carga
    const by = Object.fromEntries((d.body.candidates as Array<{ userId: string; eligible: boolean; exclusionReasons: string[] }>).map((c) => [c.userId, c]));
    expect(by[id.a2].eligible).toBe(true); // BUSY con capacidad
    expect(by[id.a3].exclusionReasons).toContain('FALTA_SKILL_CERTIFICADA(1)');
    expect(by[id.an].exclusionReasons).toContain('SIN_PERMISO_ATENCION');
    const stored = await q<{ rule_results: Array<{ rule: string }>; model_id: string; policy_config_sha256: string }>(
      `SELECT c.rule_results, d.model_id, d.policy_config_sha256 FROM routing.routing_candidates c
         JOIN routing.routing_decisions d ON d.tenant_id = c.tenant_id AND d.id = c.routing_decision_id
        WHERE d.id = $1 AND c.candidate_user_id = $2`, [d.body.decision.id, id.a3]);
    expect(stored[0].model_id).toBe('RULES_HARD_FILTER_V2');
    expect(stored[0].policy_config_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(stored[0].rule_results.map((r) => r.rule)).toEqual(expect.arrayContaining(['PERMISSION', 'LANGUAGE', 'PRIVACY', 'SCHEDULE', 'JURISDICTION']));
    // Re-enrutar una conversación ya asignada y en atención no la desasigna
    expect((await api(t.sup).post('/api/v1/routing/decisions', { conversationId: conv })).status).toBe(409);
    const hist = await api(t.sup).get(`/api/v1/routing/conversations/${conv}/decisions`);
    expect(hist.status).toBe(200);
    expect(hist.body.items.length).toBe(1);
  });

  it('P9-02: nadie disponible → cola sin asignar (fallback); SLA vencido → desbordamiento a la cola de overflow', async () => {
    await presence('a1', 'BREAK');
    await presence('a2', 'OFFLINE');
    try {
      const fresh = await newConv();
      const d1 = await api(t.sup).post('/api/v1/routing/decisions', { conversationId: fresh });
      expect(d1.body.selectedAgent).toBeNull();
      expect(d1.body.conversationStatus).toBe('QUEUED');
      expect(d1.body.decision.reason_codes).toContain('NO_ELIGIBLE_AGENT');

      const late = await newConv({ queuedAgoSec: 120 });
      const d2 = await api(t.sup).post('/api/v1/routing/decisions', { conversationId: late });
      expect(d2.status).toBe(201);
      expect(d2.body.decision.reason_codes).toEqual(expect.arrayContaining(['SLA_MAX_WAIT_EXCEEDED', 'SLA_OVERFLOW_QUEUE']));
      expect(d2.body.decision.overflow_from_queue_id).toBe(qa);
      expect(d2.body.decision.selected_queue_id).toBe(qb);
      expect(d2.body.selectedAgent.userId).toBe(id.a3);
    } finally {
      await presence('a1', 'AVAILABLE');
      await presence('a2', 'BUSY');
    }
  });

  it('P9-03: override sin motivo → 400; a quien no cumple reglas obligatorias → 400; saltar presencia con motivo → 201 y aviso al anterior', async () => {
    const conv = await newConv();
    const d = await api(t.sup).post('/api/v1/routing/decisions', { conversationId: conv });
    expect(d.body.selectedAgent.userId).toBe(id.a1);
    const url = `/api/v1/routing/decisions/${d.body.decision.id}/override`;
    expect((await api(t.sup).post(url, { newAgentId: id.a2, reason: '   ' })).status).toBe(400);
    const noSkill = await api(t.sup).post(url, { newAgentId: id.a3, reason: 'Prueba de regla obligatoria' });
    expect(noSkill.status).toBe(400);
    expect(noSkill.body.detail).toContain('FALTA_SKILL_CERTIFICADA');
    expect((await api(t.sup).post(url, { newAgentId: id.an, reason: 'Prueba de permiso' })).status).toBe(400);
    expect((await api(t.a1).post(url, { newAgentId: id.a2, reason: 'Me la quito' })).status).toBe(403);

    await presence('a2', 'BREAK');
    try {
      const s1 = await connect(t.a1);
      const s2 = await connect(t.a2);
      const gone = waitFor(s1, 'conversation.unassigned', (p) => p.conversationId === conv);
      const got = waitFor(s2, 'conversation.assigned', (p) => p.conversationId === conv);
      const ov = await api(t.sup).post(url, { newAgentId: id.a2, reason: 'Cliente pidió continuidad con A2' });
      expect(ov.status).toBe(201);
      expect(ov.body.bypassedRules).toContain('NO_DISPONIBLE_BREAK');
      expect(ov.body.previousAgentId).toBe(id.a1);
      await Promise.all([gone, got]);
    } finally {
      await presence('a2', 'BUSY');
    }
  });

  it('P9-04: asignación manual exige motivo, aplica reglas duras y solo la hace quien tiene permiso de override', async () => {
    const conv = await newConv();
    expect((await api(t.sup).post(`/api/v1/conversations/${conv}/assign`, { assignedUserId: id.a2 })).status).toBe(400);
    const np = await api(t.sup).post(`/api/v1/conversations/${conv}/assign`, { assignedUserId: id.an, reason: 'Asignación de prueba' });
    expect(np.status).toBe(400);
    expect(np.body.detail).toContain('SIN_PERMISO_ATENCION');
    expect((await api(t.a1).post(`/api/v1/conversations/${conv}/assign`, { assignedUserId: id.a1, reason: 'Me la asigno' })).status).toBe(403);
    const ok = await api(t.sup).post(`/api/v1/conversations/${conv}/assign`, { assignedUserId: id.a2, reason: 'Asignación de prueba' });
    expect(ok.status).toBe(201);
    expect(ok.body.status).toBe('ASSIGNED');
    const audit = await q<{ reason: string }>(
      `SELECT reason FROM audit.audit_events WHERE action = 'CONVERSATION_MANUAL_ASSIGNMENT' AND resource_id = $1`, [conv]);
    expect(audit[0].reason).toBe('Asignación de prueba');
  });

  it('P9-05: concurrencia — decisiones simultáneas no superan la capacidad ni asignan dos veces', async () => {
    // A4 (única en su cola) admite 1,0 de carga: dos chats (0,5 c/u). Cuatro decisiones a la vez.
    const convs = await Promise.all([1, 2, 3, 4].map(() => newConv({ queue: qc })));
    const res = await Promise.all(convs.map((c) => api(t.sup).post('/api/v1/routing/decisions', { conversationId: c })));
    expect(res.every((r) => r.status === 201)).toBe(true);
    expect(res.filter((r) => r.body.selectedAgent?.userId === id.a4)).toHaveLength(2);
    expect(res.filter((r) => r.body.conversationStatus === 'QUEUED')).toHaveLength(2);
    // La misma conversación decidida dos veces a la vez: una asigna, la otra choca (409)
    await q(`UPDATE conversation.conversations SET status = 'RESOLVED' WHERE id = ANY($1::uuid[]) AND assigned_user_id = $2`, [convs, id.a4]);
    const same = await newConv({ queue: qc });
    const pair = await Promise.all([1, 2].map(() => api(t.sup).post('/api/v1/routing/decisions', { conversationId: same })));
    expect(pair.map((r) => r.status).sort()).toEqual([201, 409]);
    const rows = await q<{ n: number }>(`SELECT count(*)::int AS n FROM routing.routing_decisions WHERE conversation_id = $1 AND is_shadow_evaluation = false`, [same]);
    expect(rows[0].n).toBe(1);
  });

  it('P9-06: modo sombra con política en borrador — idioma, privacidad, turno y jurisdicción; nunca asigna', async () => {
    const pol = (await q<{ id: string }>(`INSERT INTO routing.routing_policies (tenant_id, code, name) VALUES ($1, $2, 'Sombra F9') RETURNING id`, [tenantId, `F9_POL_${run}`]))[0].id;
    const ver = (await q<{ id: string }>(
      `INSERT INTO routing.routing_policy_versions (tenant_id, policy_id, version_number, status, hard_rules_config)
       VALUES ($1, $2, 1, 'DRAFT', $3::jsonb) RETURNING id`,
      [tenantId, pol, JSON.stringify({
        languageSkills: { en: [`F9_LANG_EN_${run}`] }, requirePublishedShift: true, requireJurisdictionMatch: true, defaultAgentClearance: 'INTERNAL',
      })]))[0].id;
    const conv = await newConv({ lang: 'en', cls: 'CONFIDENTIAL', jurisdiction: 'CO' });
    expect((await api(t.sup).post('/api/v1/routing/decisions', { conversationId: conv, policyVersionId: ver })).status).toBe(400);

    const s1 = await api(t.sup).post('/api/v1/routing/decisions', { conversationId: conv, shadowMode: true, policyVersionId: ver });
    expect(s1.status).toBe(201);
    expect(s1.body.decision.is_shadow_evaluation).toBe(true);
    const a1 = (s1.body.candidates as Array<{ userId: string; exclusionReasons: string[] }>).find((c) => c.userId === id.a1)!;
    expect(a1.exclusionReasons).toEqual(expect.arrayContaining([
      'FALTA_SKILL_IDIOMA_en', 'FUERA_DE_TURNO_PUBLICADO', 'HABILITACION_INSUFICIENTE_CONFIDENTIAL', 'JURISDICCION_NO_HABILITADA_CO',
    ]));
    // Se habilita a A1: idioma certificado, turno publicado ahora, habilitación y jurisdicción en su membresía (ABAC)
    await certify('a1', langSkill, 4);
    await q(`INSERT INTO wfm.workforce_schedules (tenant_id, user_id, shift_date, shift_start, shift_end, activity_type, is_published)
             VALUES ($1, $2, current_date, now() - interval '1 hour', now() + interval '1 hour', 'PRODUCTION', true)`, [tenantId, id.a1]);
    await q(`UPDATE iam.user_tenant_memberships SET abac_attributes = COALESCE(abac_attributes, '{}'::jsonb) || $2::jsonb WHERE user_id = $1`,
      [id.a1, JSON.stringify({ dataClearance: 'RESTRICTED', jurisdictions: ['CO'] })]);
    const s2 = await api(t.sup).post('/api/v1/routing/decisions', { conversationId: conv, shadowMode: true, policyVersionId: ver });
    expect(s2.body.selectedAgent?.userId).toBe(id.a1);
    const after = await q<{ status: string; assigned_user_id: string | null }>(`SELECT status::text, assigned_user_id FROM conversation.conversations WHERE id = $1`, [conv]);
    expect(after[0]).toEqual({ status: 'QUEUED', assigned_user_id: null });
    expect((await api(t.sup).post(`/api/v1/routing/decisions/${s2.body.decision.id}/override`, { newAgentId: id.a1, reason: 'Override sobre sombra' })).status).toBe(400);
  });

  it('P9-07: transferencia con contexto estructurado (referencias), aviso al anterior y a la cola destino', async () => {
    const conv = await newConv();
    const d = await api(t.sup).post('/api/v1/routing/decisions', { conversationId: conv });
    const holder = d.body.selectedAgent.userId as string;
    const holderToken = holder === id.a1 ? t.a1 : t.a2;
    expect((await api(holderToken).post(`/api/v1/conversations/${conv}/transfer`, { toUserId: id.an, handoffContextSummary: 'Pasa a analista' })).status).toBe(400);
    const sPrev = await connect(holderToken);
    const sQueue = await connect(t.a3);
    const gone = waitFor(sPrev, 'conversation.unassigned', (p) => p.conversationId === conv);
    const queued = waitFor(sQueue, 'conversation.updated', (p) => p.conversationId === conv);
    const tr = await api(holderToken).post(`/api/v1/conversations/${conv}/transfer`, {
      toQueueId: qb, reasonCode: 'SPECIALIST_ESCALATION', handoffContextSummary: 'Cliente pide revisión de cargo', handoffNotes: 'Ya validó identidad',
    });
    expect(tr.status).toBe(201);
    expect(tr.body.assigned_user_id).toBeNull();
    await Promise.all([gone, queued]);
    const detail = await api(t.sup).get(`/api/v1/conversations/${conv}`);
    const h = detail.body.handoffs[0].handoff_context;
    expect(h).toMatchObject({ schemaVersion: 1, fromUserId: holder, notes: 'Ya validó identidad', language: 'es', dataClassification: 'CONFIDENTIAL' });
    expect(h.lastRoutingDecisionId).toBe(d.body.decision.id);
    expect(Array.isArray(h.consents)).toBe(true);
    expect(JSON.stringify(h)).not.toMatch(/body_text|full_name/);
    // A3 (cola destino) la ve sin asignar en su bandeja; el anterior ya no
    const listA3 = await api(t.a3).get(`/api/v1/conversations?queueId=${qb}&limit=100`);
    expect((listA3.body.items as Array<{ id: string }>).some((c) => c.id === conv)).toBe(true);
    expect((await api(holderToken).get(`/api/v1/conversations/${conv}`)).status).toBe(404);
  });

  it('P9-08: bandeja — filtros por cola y SLA; conversación sin asignar visible solo para miembros de la cola', async () => {
    const late = await newConv({ queuedAgoSec: 600 });
    const r = await api(t.sup).get(`/api/v1/conversations?queueId=${qa}&sla=BREACHED&limit=100`);
    expect(r.status).toBe(200);
    expect((r.body.items as Array<{ id: string; waited_sec: number }>).find((c) => c.id === late)?.waited_sec).toBeGreaterThanOrEqual(600);
    expect((await api(t.sup).get('/api/v1/conversations?sla=TARDE')).status).toBe(400);
    expect((await api(t.a4).get(`/api/v1/conversations/${late}`)).status).toBe(404); // A4 no es de QA
    expect((await api(t.a1).get(`/api/v1/conversations/${late}`)).status).toBe(200);
  });

  it('P9-09: desconexión y reconexión — tras reconectar llegan los eventos nuevos; mensaje concurrente de dos asesores', async () => {
    const conv = await newConv({ queue: qb });
    await api(t.sup).post(`/api/v1/conversations/${conv}/assign`, { assignedUserId: id.a3, reason: 'Prueba de reconexión' });
    const s = await connect(t.a3);
    s.close();
    const missedWhileOffline = api(t.sup).post(`/api/v1/conversations/${conv}/messages`, { bodyText: 'Nota mientras A3 estaba fuera', contentType: 'INTERNAL_NOTE' });
    expect((await missedWhileOffline).status).toBe(201);
    const s2 = await connect(t.a3); // reconexión con el mismo token
    const next = waitFor(s2, 'message.created', (p) => p.conversationId === conv);
    const [m1, m2] = await Promise.all([
      api(t.a3).post(`/api/v1/conversations/${conv}/messages`, { bodyText: 'Nota concurrente 1', contentType: 'INTERNAL_NOTE' }),
      api(t.sup).post(`/api/v1/conversations/${conv}/messages`, { bodyText: 'Nota concurrente 2', contentType: 'INTERNAL_NOTE' }),
    ]);
    expect([m1.status, m2.status]).toEqual([201, 201]);
    await next;
    const msgs = await q<{ n: number }>(`SELECT count(*)::int AS n FROM conversation.messages WHERE conversation_id = $1`, [conv]);
    expect(msgs[0].n).toBe(3); // la nota "perdida" se recupera por consulta al reconectar (la bandeja refresca)
  });

  it.skipIf(!RABBIT)('P9-10: mensaje ingerido fuera de la petición HTTP → llega por WebSocket vía broker (R5 de Fase 8)', async () => {
    const bridge = app.get(NotificationRealtimeBridge);
    expect(await bridge.ready()).toBe(true);
    const conv = await newConv({ queue: qb });
    const s = await connect(t.a3);
    const got = waitFor(s, 'message.created', (p) => p.conversationId === conv && p.source === 'BROKER', 8_000);
    const outbox = await db.withTenantTx({ tenantId, actorId: null, correlationId: `test-f9-${run}` }, async (c) => {
      await enqueueDomainEvent(c, tenantId, 'ChannelMessageReceived', conv, { webhookEventId: randomUUID(), messageId: randomUUID() });
      return (await c.query(`SELECT * FROM integration.outbox_events WHERE aggregate_id = $1 AND event_type = 'ChannelMessageReceived'`, [conv])).rows[0];
    });
    const conn = await amqpConnect(RABBIT);
    try {
      const ch = await conn.createConfirmChannel();
      const env = toEnvelope(outbox);
      await publishConfirmed(ch, EXCHANGES.OMNICHANNEL, 'channel.inbound.normalize', Buffer.from(JSON.stringify(env)), { contentType: 'application/json', persistent: true }, 3_000);
      await ch.close();
    } finally {
      await conn.close();
    }
    const p = await got;
    expect(p).not.toHaveProperty('body_text');
    // A4 no es de la cola QB: no recibe nada
    const s4 = await connect(t.a4);
    expect(await notReceived(s4, 'message.created', (x) => x.conversationId === conv)).toBe(true);
  });

  it('P9-11: aislamiento entre organizaciones — Nova no decide, no lee ni asigna sobre Acme', async () => {
    const conv = await newConv();
    // Supervisor de Nova CON los permisos: el rechazo es por aislamiento (RLS), no por falta de permiso
    expect((await api(novaSup).post('/api/v1/routing/decisions', { conversationId: conv })).status).toBe(404);
    const h = await api(novaSup).get(`/api/v1/routing/conversations/${conv}/decisions`);
    expect(h.status).toBe(200);
    expect(h.body.items).toHaveLength(0);
    expect((await api(novaSup).post(`/api/v1/conversations/${conv}/assign`, { assignedUserId: id.a1, reason: 'Cruce de organización' })).status).toBe(404);
    expect((await api(novaSup).get(`/api/v1/ai/acw/${conv}/versions`)).status).toBe(404);
    expect((await api(novaSup).post('/api/v1/ai/acw/summarize', { conversationId: conv })).status).toBe(404);
    const after = await q<{ status: string; assigned_user_id: string | null }>(`SELECT status::text, assigned_user_id FROM conversation.conversations WHERE id = $1`, [conv]);
    expect(after[0]).toEqual({ status: 'QUEUED', assigned_user_id: null });
  });

  it('P9-12: ACW — borrador con evidencia, edición, confirmación tras resolver, duración medida por el servidor, inmutable', async () => {
    const conv = await newConv({ queue: qb });
    await api(t.sup).post(`/api/v1/conversations/${conv}/assign`, { assignedUserId: id.a3, reason: 'Prueba ACW' });
    await api(t.a3).post(`/api/v1/conversations/${conv}/messages`, { bodyText: 'Nota de trabajo', contentType: 'INTERNAL_NOTE' });
    const msgId = (await q<{ id: string }>(`SELECT id FROM conversation.messages WHERE conversation_id = $1 LIMIT 1`, [conv]))[0].id;
    const foreign = (await q<{ id: string }>(`SELECT id FROM conversation.messages WHERE conversation_id <> $1 LIMIT 1`, [conv]))[0].id;
    const acw = (body: object) => api(t.a3).post('/api/v1/ai/acw/summarize', { conversationId: conv, ...body });

    const draft = await acw({});
    expect(draft.status).toBe(201);
    expect(draft.body.draft_evidence).toHaveProperty('messageCounts');
    expect((await acw({ structured: { commitments: [{ text: 'Llamar mañana', evidenceMessageId: foreign }] } })).status).toBe(400);
    const edit = await acw({ structured: { reasonCode: 'CARGO_NO_RECONOCIDO', outcomeCode: 'ESCALADO', commitments: [{ text: 'Llamar mañana', evidenceMessageId: msgId }] } });
    expect(edit.status).toBe(201);
    expect((await acw({ approvalStatus: 'ACCEPTED' })).status).toBe(409); // aún no está resuelta

    await q(`UPDATE conversation.conversations SET status = 'RESOLVED', resolved_at = now() - interval '42 seconds' WHERE id = $1`, [conv]);
    const fin = await acw({ approvalStatus: 'EDITED_ACCEPTED', humanFinalSummary: 'Cliente reporta cargo; se escala a revisión.', acwDurationSec: 9999 });
    expect(fin.status).toBe(201);
    expect(fin.body.acw_duration_source).toBe('SERVER_MEASURED');
    expect(fin.body.acw_duration_sec).toBeGreaterThanOrEqual(42);
    expect(fin.body.acw_duration_sec).toBeLessThan(120);
    expect(fin.body.clientDurationIgnored).toBe(true);
    expect(Number(fin.body.human_edit_distance_pct)).toBeGreaterThan(0);
    expect((await acw({ approvalStatus: 'ACCEPTED' })).status).toBe(409);

    const v = await api(t.a3).get(`/api/v1/ai/acw/${conv}/versions`);
    expect(v.body.items.map((x: { version_kind: string }) => x.version_kind)).toEqual(['SYSTEM_DRAFT', 'HUMAN_EDIT', 'FINAL_EDITED']);
    // Historial inmutable también en la base: la aplicación no puede modificarlo
    await expect(q(`UPDATE ai.acw_record_versions SET summary_text = 'x' WHERE conversation_id = $1`, [conv])).rejects.toThrow(/permission denied/);
  });

  it('P9-13: métricas de ACW — sin línea base no se afirma mejora; la declaración exige método y fuente y permiso', async () => {
    const past = await api(t.sup).get('/api/v1/ai/acw/metrics?from=2020-01-01T00:00:00Z&to=2020-02-01T00:00:00Z');
    expect(past.status).toBe(200);
    expect(past.body.n).toBe(0);
    expect(past.body.comparisons.map((c: { status: string }) => c.status)).toEqual(['SIN_BASELINE', 'SIN_BASELINE']);
    expect((await api(t.a1).post('/api/v1/ai/acw/baselines', { kpiCode: 'ACW_MEDIAN_SEC', baselineValue: 120, method: 'x', source: 'y' })).status).toBe(403);
    expect((await api(acmeAdmin).post('/api/v1/ai/acw/baselines', { kpiCode: 'ACW_MEDIAN_SEC', baselineValue: 120, method: 'corto', source: 'export' })).status).toBe(400);
    const b = await api(acmeAdmin).post('/api/v1/ai/acw/baselines', {
      kpiCode: 'ACW_MEDIAN_SEC', baselineValue: 120, method: 'Mediana sintética de prueba F9 (no es un dato operativo)', source: `prueba-f9-${run}`,
    });
    expect(b.status).toBe(201);
    const now = await api(t.sup).get('/api/v1/ai/acw/metrics');
    expect(now.body.n).toBeGreaterThan(0);
    expect(now.body.durationSource).toBe('SERVER_MEASURED');
    expect(now.body.comparisons[0].status).toBe('COMPARADO');
  });

  it('P9-14: copiloto — solo se inserta en el editor (nunca envía), advertencias y lista de verificación; feedback con alcance', async () => {
    const conv = await newConv({ queue: qb });
    await api(t.sup).post(`/api/v1/conversations/${conv}/assign`, { assignedUserId: id.a3, reason: 'Prueba copiloto' });
    const before = await q<{ n: number }>(`SELECT count(*)::int AS n FROM conversation.messages WHERE conversation_id = $1`, [conv]);
    const s = await api(t.a3).post('/api/v1/ai/copilot/suggest', { conversationId: conv, queryText: '¿Cómo reporto un cargo no reconocido?', attemptAutoSend: true });
    expect(s.status).toBe(201);
    expect(s.body.copilot.autoSend).toBe(false);
    expect(['INSERT_INTO_COMPOSER_ONLY', 'NONE']).toContain(s.body.copilot.delivery);
    expect(Array.isArray(s.body.copilot.warnings)).toBe(true);
    if (s.body.contract) {
      expect(s.body.contract.autoSend.sent).toBe(false);
      expect(s.body.copilot.checklist.map((c: { id: string }) => c.id)).toContain('READ_SOURCES');
    }
    const after = await q<{ n: number }>(`SELECT count(*)::int AS n FROM conversation.messages WHERE conversation_id = $1`, [conv]);
    expect(after[0].n).toBe(before[0].n); // nada se envió ni se registró como mensaje
    const interactionId = s.body.interaction?.id as string | undefined;
    if (interactionId) {
      expect((await api(t.a3).post(`/api/v1/ai/copilot/${interactionId}/feedback`, { verdict: 'EDITED_MINOR', rating: 4, insertedIntoComposer: true })).status).toBe(201);
      expect((await api(t.a4).post(`/api/v1/ai/copilot/${interactionId}/feedback`, { verdict: 'ACCURATE' })).status).toBe(404);
      expect((await api(t.a3).post(`/api/v1/ai/copilot/${interactionId}/feedback`, { verdict: 'GENIAL' })).status).toBe(400);
    }
    await sleep(10);
  });
});
