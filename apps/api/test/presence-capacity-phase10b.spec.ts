import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseService } from '../src/database/database.service';
import { createConfiguredApp } from '../src/main';
import { MessagingLogger } from '../src/messaging/log';
import { WorkerDb } from '../src/messaging/worker-db';
import { requiredAgents } from '../src/wfm/capacity';
import { PresenceTimeoutMonitor } from '../src/workforce/presence';
import { adminTokens, bearer, login } from './helpers/auth';
import { createUserWithPassword } from './helpers/users';

/**
 * Fase 10 (ampliación) — historial de presencia, ciclo de vida de asignaciones, capacidad medida y Erlang C.
 * PostgreSQL real con RLS, API y worker reales. Datos SINTÉTICOS de esta ejecución (usuarios, colas,
 * conversaciones, asignaciones e intervalos marcados con el identificador de corrida). Las colas se desactivan al final.
 */
const SLUG = 'acme-fin-co';
const PWD = 'ClaveSegura2026!';
const run = Date.now().toString().slice(-7);
const silent: MessagingLogger = { log: () => undefined };

describe('Fase 10 (ampliación) — presencia, concurrencia y Erlang C', () => {
  let app: INestApplication;
  let db: DatabaseService;
  const workerDb = new WorkerDb();
  const monitor = new PresenceTimeoutMonitor(workerDb, silent);
  let tenantId = '';
  let acmeAdmin = '';
  let novaAdmin = '';
  const id: Record<string, string> = {};
  const t: Record<string, string> = {};
  const email: Record<string, string> = {};
  let contactId = '';
  let webChatAccount = '';
  const queues: string[] = [];

  const http = () => app.getHttpServer();
  const api = (token: string) => ({
    get: (url: string) => request(http()).get(url).set(bearer(token)),
    post: (url: string, body?: object) => request(http()).post(url).set(bearer(token)).send(body ?? {}),
  });
  const q = <R extends Record<string, any>>(sql: string, params: unknown[] = []) =>
    db.withTenantTx({ tenantId, actorId: null, correlationId: `test-f10b-${run}` }, async (c) => (await c.query<R>(sql, params)).rows);
  const sqlError = async (sql: string, params: unknown[] = []) => {
    try { await q(sql, params); return null; } catch (err) { return (err as { code?: string }).code ?? 'ERR'; }
  };

  async function roleId(roleCode: string, perms?: string[]) {
    if (!perms) {
      const roles = await api(acmeAdmin).get('/api/v1/admin/roles');
      return (roles.body.items as Array<{ id: string; code: string }>).find((r) => r.code === roleCode)!.id;
    }
    const all = await api(acmeAdmin).get('/api/v1/admin/permissions');
    const permissionIds = (all.body.items as Array<{ id: string; code: string }>).filter((x) => perms.includes(x.code)).map((x) => x.id);
    const created = await api(acmeAdmin).post('/api/v1/admin/roles', { code: `F10B_${roleCode}_${run}`, name: `F10B ${roleCode} (sintético)`, permissionIds });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body.id as string;
  }
  async function newUser(label: string, roleCode: string, perms?: string[]) {
    email[label] = `f10b.${label}.${run}@acmefin.co`;
    const created = await createUserWithPassword(http(), acmeAdmin, {
      email: email[label], fullName: `Fase10B ${label}`, roleIds: [await roleId(roleCode, perms)],
    }, PWD);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    id[label] = created.body.id;
    const r = await login(http(), email[label], SLUG, PWD);
    expect(r.status).toBe(201);
    t[label] = r.body.accessToken;
  }
  async function newQueue(label: string, members: string[]) {
    const r = await q<{ id: string }>(
      `INSERT INTO workforce.queues (tenant_id, code, name, channel_types, sla_target_sec, max_wait_sec, priority_weight, is_active)
       VALUES ($1, $2, $3, ARRAY['WEB_CHAT']::channel.channel_type[], 60, 86400, 1, true) RETURNING id`,
      [tenantId, `F10B_${label}_${run}`, `Cola F10B ${label}`]);
    for (const m of members) {
      await q(`INSERT INTO workforce.queue_members (tenant_id, queue_id, user_id, is_active) VALUES ($1, $2, $3, true)`, [tenantId, r[0].id, id[m]]);
    }
    queues.push(r[0].id);
    return r[0].id;
  }
  async function newConversation(queue: string | null, status = 'QUEUED') {
    return (await q<{ id: string }>(
      `INSERT INTO conversation.conversations (tenant_id, contact_id, channel_account_id, channel_type, status, queue_id, metadata)
       VALUES ($1, $2, $3, 'WEB_CHAT', $4::conversation.conversation_status, $5, jsonb_build_object('synthetic', 'F10B-' || $6::text)) RETURNING id`,
      [tenantId, contactId, webChatAccount, status, queue, run]))[0].id;
  }
  const assignments = (conv: string) => q<{ assigned_user_id: string; assignment_source: string; accepted_at: string | null;
    released_at: string | null; release_reason: string | null; lifecycle_tracked: boolean }>(
    `SELECT assigned_user_id, assignment_source, accepted_at, released_at, release_reason, lifecycle_tracked
       FROM conversation.conversation_assignments WHERE conversation_id = $1 ORDER BY assigned_at, released_at NULLS LAST`, [conv]);
  const intervals = (user: string) => q<{ presence_state: string; closed_reason: string; started_at: Date; ended_at: Date; duration_sec: number }>(
    `SELECT presence_state, closed_reason, started_at, ended_at, duration_sec FROM workforce.agent_presence_events
      WHERE user_id = $1 AND data_origin = 'OPERATIONAL' ORDER BY started_at`, [user]);

  beforeAll(async () => {
    app = await createConfiguredApp();
    await app.init();
    db = app.get(DatabaseService);
    ({ acmeAdmin, novaAdmin } = adminTokens());
    tenantId = (await api(acmeAdmin).get('/api/v1/me')).body.tenantId;
    for (const [l, r] of [['sup', 'SUPERVISOR'], ['agent', 'AGENT'], ['agent2', 'AGENT'], ['agent3', 'AGENT']] as const) await newUser(l, r);
    await newUser('wfm', 'WFM', ['wfm.forecast.manage', 'analytics.metrics.read']);
    await newUser('bi', 'BI', ['analytics.metrics.read']);
    contactId = (await q<{ id: string }>(`SELECT id FROM crm.contacts ORDER BY created_at LIMIT 1`))[0].id;
    webChatAccount = (await q<{ id: string }>(`SELECT id FROM channel.channel_accounts WHERE channel_type = 'WEB_CHAT' ORDER BY created_at LIMIT 1`))[0].id;
  });

  afterAll(async () => {
    if (queues.length) await q(`UPDATE workforce.queues SET is_active = false WHERE id = ANY($1::uuid[])`, [queues]);
    await workerDb.close();
    await app.close();
  });

  it('C-01 presencia: cada cambio cierra un intervalo inmutable con hora del servidor; mismo estado no duplica', async () => {
    const set = (s: string) => api(t.agent).post('/api/v1/workforce/presence', { presenceState: s });
    expect((await set('AVAILABLE')).status).toBe(201);
    expect((await set('AVAILABLE')).body.presenceChanged).toBe(false);
    expect((await set('BREAK')).body.presenceChanged).toBe(true);
    expect((await set('AVAILABLE')).status).toBe(201);
    const iv = await intervals(id.agent);
    expect(iv.map((x) => [x.presence_state, x.closed_reason])).toEqual([['AVAILABLE', 'STATE_CHANGE'], ['BREAK', 'STATE_CHANGE']]);
    expect(iv[1].started_at.getTime()).toBeGreaterThanOrEqual(iv[0].ended_at.getTime()); // sin solapes
    expect(iv.every((x) => x.ended_at.getTime() >= x.started_at.getTime() && x.duration_sec >= 0)).toBe(true);
    const cur = await q<{ presence_state: string }>(`SELECT presence_state FROM workforce.agent_presence_current WHERE user_id = $1`, [id.agent]);
    expect(cur[0].presence_state).toBe('AVAILABLE');
    // Inmutables: ni la aplicación puede corregir ni borrar intervalos
    expect(await sqlError(`UPDATE workforce.agent_presence_events SET duration_sec = 1 WHERE user_id = $1`, [id.agent])).toBe('42501');
    expect(await sqlError(`DELETE FROM workforce.agent_presence_events WHERE user_id = $1`, [id.agent])).toBe('42501');
    // Un intervalo operativo abierto o sin motivo es inválido
    expect(await sqlError(
      `INSERT INTO workforce.agent_presence_events (tenant_id, user_id, presence_state, source, started_at, data_origin)
       VALUES ($1, $2, 'AVAILABLE', 'X', now(), 'OPERATIONAL')`, [tenantId, id.agent])).toBe('23514');
  });

  it('C-02 latido e inactividad: sin latidos el worker cierra en el último latido y deja al asesor fuera del enrutamiento', async () => {
    // Asesor sin historial previo: el intervalo simulado no se solapa con otros
    expect((await api(t.agent2).post('/api/v1/workforce/presence', { presenceState: 'AVAILABLE' })).status).toBe(201);
    const hb = await api(t.agent2).post('/api/v1/workforce/presence/heartbeat');
    expect(hb.status).toBe(201);
    expect(hb.body).toMatchObject({ presenceState: 'AVAILABLE', active: true, heartbeatTimeoutSec: 120 });
    // Simula 10 minutos sin latido (el reloj del intervalo retrocede de forma coherente)
    await q(`UPDATE workforce.agent_presence_current SET started_at = now() - interval '15 minutes', last_heartbeat_at = now() - interval '10 minutes'
              WHERE user_id = $1`, [id.agent2]);
    const lastHb = (await q<{ h: Date }>(`SELECT last_heartbeat_at AS h FROM workforce.agent_presence_current WHERE user_id = $1`, [id.agent2]))[0].h;
    expect(await monitor.runOnce()).toBeGreaterThanOrEqual(1);
    const iv = await intervals(id.agent2);
    const last = iv[iv.length - 1];
    expect(last).toMatchObject({ presence_state: 'AVAILABLE', closed_reason: 'HEARTBEAT_TIMEOUT' });
    expect(last.ended_at.getTime()).toBe(lastHb.getTime()); // se cierra en el último latido, no al detectar
    expect(last.duration_sec).toBe(300);
    const cur = await q<{ presence_state: string; source: string }>(`SELECT presence_state, source FROM workforce.agent_presence_current WHERE user_id = $1`, [id.agent2]);
    expect(cur[0]).toEqual({ presence_state: 'OFFLINE', source: 'SYSTEM_TIMEOUT' });
    const snap = await q<{ presence_state: string; is_routable: boolean }>(
      `SELECT presence_state, is_routable FROM workforce.agent_capacity_snapshots WHERE user_id = $1 ORDER BY captured_at DESC LIMIT 1`, [id.agent2]);
    expect(snap[0]).toEqual({ presence_state: 'OFFLINE', is_routable: false });
    // El latido posterior no reactiva: el escritorio sabe que debe volver a conectarse
    const after = await api(t.agent2).post('/api/v1/workforce/presence/heartbeat');
    expect(after.body).toMatchObject({ presenceState: 'OFFLINE', active: false, timedOut: true });
    expect(await monitor.runOnce()).toBe(0); // idempotente
    // Al volver a marcar presencia vuelve a ser enrutable, sin intervalo por el tiempo desconectado
    expect((await api(t.agent2).post('/api/v1/workforce/presence', { presenceState: 'AVAILABLE' })).body.is_routable).toBe(true);
    expect((await intervals(id.agent2)).map((x) => x.closed_reason)).toEqual(['HEARTBEAT_TIMEOUT']);
  });

  it('C-03 cierre de sesión: cierra el intervalo vigente (LOGOUT) y deja OFFLINE', async () => {
    expect((await api(t.agent3).post('/api/v1/workforce/presence', { presenceState: 'BUSY' })).status).toBe(201);
    expect((await api(t.agent3).post('/api/v1/auth/logout')).status).toBe(201);
    const iv = await intervals(id.agent3);
    expect(iv.map((x) => [x.presence_state, x.closed_reason])).toEqual([['BUSY', 'LOGOUT']]);
    const cur = await q<{ presence_state: string }>(`SELECT presence_state FROM workforce.agent_presence_current WHERE user_id = $1`, [id.agent3]);
    expect(cur[0].presence_state).toBe('OFFLINE');
  });

  it('C-04 asignaciones: el ciclo de vida se registra en todos los caminos (trigger), con origen y motivo de fin', async () => {
    const queue = await newQueue('CICLO', ['agent', 'agent2']);
    // Camino API: asignación manual del supervisor → SUPERVISOR_ASSIGN
    await api(t.agent2).post('/api/v1/workforce/presence', { presenceState: 'AVAILABLE' });
    const viaApi = await newConversation(queue);
    const ok = await api(t.sup).post(`/api/v1/conversations/${viaApi}/assign`, { assignedUserId: id.agent2, reason: 'Prueba del ciclo de vida' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect((await assignments(viaApi))[0]).toMatchObject({ assigned_user_id: id.agent2, assignment_source: 'SUPERVISOR_ASSIGN', released_at: null });

    // Camino directo (cualquier actualización): asignar, atender, transferir, resolver, reabrir, reencolar
    const conv = await newConversation(queue);
    const upd = (set: string) => q(`UPDATE conversation.conversations SET ${set} WHERE id = $1`, [conv]);
    await upd(`assigned_user_id = '${id.agent}', status = 'ASSIGNED'`);
    await upd(`status = 'IN_PROGRESS'`);
    await upd(`assigned_user_id = '${id.agent2}', status = 'TRANSFERRED'`);
    await upd(`status = 'IN_PROGRESS'`);
    await upd(`status = 'RESOLVED'`);
    await upd(`status = 'REOPENED'`);
    await upd(`assigned_user_id = NULL, status = 'QUEUED'`);
    const rows = await assignments(conv);
    expect(rows.map((r) => [r.assigned_user_id === id.agent ? 'A1' : 'A2', r.assignment_source, r.release_reason])).toEqual([
      ['A1', 'UNSPECIFIED', 'TRANSFERRED'],
      ['A2', 'TRANSFER', 'RESOLVED'],
      ['A2', 'UNSPECIFIED', 'REQUEUED'],
    ]);
    expect(rows[0].accepted_at).not.toBeNull(); // pasó a atención
    expect(rows[1].accepted_at).not.toBeNull();
    expect(rows.every((r) => r.lifecycle_tracked && r.released_at !== null)).toBe(true);
    // Nunca dos abiertas a la vez; las asignaciones no se borran
    expect(await sqlError(
      `INSERT INTO conversation.conversation_assignments (tenant_id, conversation_id, assigned_user_id, assignment_source)
       VALUES ($1, $2, $3, 'MANUAL_CLAIM'), ($1, $2, $3, 'MANUAL_CLAIM')`, [tenantId, conv, id.agent])).toBe('23505');
    expect(await sqlError(`DELETE FROM conversation.conversation_assignments WHERE conversation_id = $1`, [conv])).toBe('42501');
    // Las asignaciones anteriores a la ampliación no se reconstruyen: quedan fuera de las métricas
    const legacy = await q<{ n: number }>(`SELECT count(*)::int AS n FROM conversation.conversation_assignments WHERE NOT lifecycle_tracked`);
    expect(legacy[0].n).toBeGreaterThan(0);
  });

  /** 50 atenciones de 1 h en pares simultáneos (25 h atendiendo) y 30 h conectadas (5 h en pausa). */
  async function seedMeasurements(queue: string, user: string, pairs: number) {
    const base = `now() - interval '12 days'`;
    const convs = await q<{ id: string }>(
      `INSERT INTO conversation.conversations (tenant_id, contact_id, channel_account_id, channel_type, status, queue_id, started_at, metadata)
       SELECT $1, $2, $3, 'WEB_CHAT', 'CLOSED', $4, ${base} + make_interval(hours => (g / 2) * 2), jsonb_build_object('synthetic', 'F10B-CAP-' || $5::text)
         FROM generate_series(0, $6 * 2 - 1) g RETURNING id`, [tenantId, contactId, webChatAccount, queue, run, pairs]);
    await q(
      `INSERT INTO conversation.conversation_assignments (tenant_id, conversation_id, queue_id, assigned_user_id, assignment_source,
         assigned_at, accepted_at, released_at, release_reason, lifecycle_tracked)
       SELECT $1, c.id, $2, $3, 'SMART_ROUTING', c.started_at, c.started_at, c.started_at + interval '1 hour', 'RESOLVED', true
         FROM conversation.conversations c WHERE c.id = ANY($4::uuid[])`, [tenantId, queue, id[user], convs.map((x) => x.id)]);
    await q(
      `INSERT INTO workforce.agent_presence_events (tenant_id, user_id, presence_state, source, started_at, ended_at, duration_sec, closed_reason, data_origin)
       VALUES ($1, $2, 'AVAILABLE', 'AGENT_DESKTOP', ${base} - interval '30 days', ${base} - interval '30 days' + interval '1 hour', 3600, 'STATE_CHANGE', 'OPERATIONAL'),
              ($1, $2, 'AVAILABLE', 'AGENT_DESKTOP', ${base}, ${base} + interval '25 hours', 90000, 'STATE_CHANGE', 'OPERATIONAL'),
              ($1, $2, 'BREAK', 'AGENT_DESKTOP', ${base} + interval '25 hours', ${base} + interval '30 hours', 18000, 'STATE_CHANGE', 'OPERATIONAL')`,
      [tenantId, id[user]]);
  }

  let capQueue = '';
  it('C-05 capacidad medida: atención, concurrencia y shrinkage con su muestra; acceso por rol', async () => {
    await newUser('cap', 'AGENT');
    capQueue = await newQueue('CAP', ['cap']);
    await seedMeasurements(capQueue, 'cap', 25);
    const r = await api(t.bi).get(`/api/v1/wfm/capacity?channelType=WEB_CHAT&queueId=${capQueue}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.handleTime).toMatchObject({ valueSec: 3600, sample: 50, reliable: true });
    expect(r.body.concurrency).toMatchObject({ value: 2, busyHours: 25, reliable: true });
    // Ventana de 28 días: el intervalo de hace 42 días no cuenta → 30 h conectadas, 5 h en pausa
    expect(r.body.shrinkage).toMatchObject({ loggedHours: 30, pct: 16.67, reliable: true, hoursByState: { AVAILABLE: 25, BREAK: 5 } });
    expect(r.body.serviceLevelTarget).toBeNull();
    // Muestra insuficiente → no confiable
    await newUser('cap2', 'AGENT');
    const small = await newQueue('CAP2', ['cap2']);
    await seedMeasurements(small, 'cap2', 5);
    const s = await api(t.wfm).get(`/api/v1/wfm/capacity?channelType=WEB_CHAT&queueId=${small}`);
    expect(s.body.handleTime.reliable).toBe(false);
    expect(s.body.concurrency.reliable).toBe(false);
    expect(s.body.shrinkage.reliable).toBe(true); // la presencia sí alcanza (30 h)
    expect((await api(t.agent2).get(`/api/v1/wfm/capacity?channelType=WEB_CHAT&queueId=${capQueue}`)).status).toBe(403);
  });

  it('C-06 Erlang C: sin objetivo declarado no se calcula; con objetivo, agentes por intervalo, bruto con shrinkage medido', async () => {
    // Histórico de 28 días para el pronóstico en la misma cola
    await q(
      `WITH tz AS (SELECT default_timezone AS z FROM platform.tenants WHERE id = $1),
            d AS (SELECT ((now() AT TIME ZONE (SELECT z FROM tz))::date - g) AS day, g FROM generate_series(1, 28) g),
            s AS (SELECT d.day, d.g, h FROM d, generate_series(16, 35) h)
       INSERT INTO conversation.conversations (tenant_id, contact_id, channel_account_id, channel_type, status, queue_id, started_at, metadata)
       SELECT $1, $2, $3, 'WEB_CHAT', 'CLOSED', $4, ((s.day + make_interval(mins => s.h * 30 + 5 * i))::timestamp AT TIME ZONE (SELECT z FROM tz)),
              jsonb_build_object('synthetic', 'F10B-WFM-' || $5::text)
         FROM s, generate_series(1, CASE extract(dow FROM s.day) WHEN 0 THEN 1 WHEN 6 THEN 2 ELSE 3 END) i`,
      [tenantId, contactId, webChatAccount, capQueue, run]);
    expect((await api(t.wfm).post('/api/v1/wfm/datasets/rebuild', { intervalMinutes: 30, queueId: capQueue })).status).toBe(201);
    const body = { channelType: 'WEB_CHAT', queueId: capQueue, horizonDays: 1 };
    const noTarget = await api(t.wfm).post('/api/v1/wfm/forecasts', body);
    expect(noTarget.status, JSON.stringify(noTarget.body)).toBe(201);
    expect(noTarget.body.capacity.staffing.status).toBe('SIN_OBJETIVO_DECLARADO');
    expect(noTarget.body.points.every((p: { net: number | null }) => p.net === null)).toBe(true);

    const decl = { channelType: 'WEB_CHAT', queueId: capQueue, targetPct: 0.8, thresholdSec: 20, rationale: 'Objetivo sintético de la prueba F10B', approvedRole: 'WFM' };
    expect((await api(t.wfm).post('/api/v1/wfm/service-levels', { ...decl, targetPct: 1 })).status).toBe(400);
    expect((await api(t.wfm).post('/api/v1/wfm/service-levels', { ...decl, rationale: 'corto' })).status).toBe(400);
    expect((await api(t.bi).post('/api/v1/wfm/service-levels', decl)).status).toBe(403);
    expect((await api(t.wfm).post('/api/v1/wfm/service-levels', decl)).status).toBe(201);
    expect(await sqlError(`UPDATE wfm.service_level_targets SET target_pct = 0.5`)).toBe('42501'); // inmutable

    const fc = await api(t.wfm).post('/api/v1/wfm/forecasts', body);
    expect(fc.status, JSON.stringify(fc.body)).toBe(201);
    expect(fc.body.capacity.staffing).toMatchObject({ status: 'CALCULADO', method: 'ERLANG_C_CONCURRENCY_ADJUSTED', ahtEffectiveSec: 1800 });
    expect(fc.body.capacity.shrinkage).toMatchObject({ status: 'MEDIDO', pct: 16.67 });
    expect(fc.body.points.length).toBe(48);
    for (const p of fc.body.points as Array<{ predicted: number; net: number; gross: number; erlang: { serviceLevel: number } | null }>) {
      const ref = requiredAgents({ volume: p.predicted, intervalSec: 1800, ahtSec: 1800, targetPct: 0.8, thresholdSec: 20 });
      expect(p.net).toBe(ref.agents);
      expect(p.gross).toBeCloseTo(ref.agents / (1 - 0.1667), 1);
      if (p.predicted > 0) expect(p.erlang!.serviceLevel).toBeGreaterThanOrEqual(0.8);
    }
    expect(fc.body.points.some((p: { net: number }) => p.net > 0)).toBe(true);
    const stored = await api(t.bi).get(`/api/v1/wfm/forecasts/${fc.body.id}`);
    expect(stored.body.points.some((p: { required_agents_net: string | null }) => p.required_agents_net !== null)).toBe(true);
    expect(Number(stored.body.points[0].predicted_aht_sec)).toBe(3600);
    const ov = await api(t.bi).get('/api/v1/wfm/forecast');
    expect(ov.body.serviceLevelTargets.some((x: { queue_id: string }) => x.queue_id === capQueue)).toBe(true);
  });

  it('C-07 aislamiento: otra organización no ve presencia, asignaciones ni objetivos de Acme', async () => {
    const nova = await api(novaAdmin).get(`/api/v1/wfm/capacity?channelType=WEB_CHAT&queueId=${capQueue}`);
    expect(nova.status).toBe(200);
    expect(nova.body.handleTime.sample).toBe(0);
    expect(nova.body.shrinkage.loggedHours).toBe(0);
    expect(nova.body.serviceLevelTarget).toBeNull();
    const novaTenant = (await api(novaAdmin).get('/api/v1/me')).body.tenantId;
    const seen = await db.withTenantTx({ tenantId: novaTenant, actorId: null, correlationId: `test-f10b-${run}` }, async (c) => ({
      cur: (await c.query(`SELECT 1 FROM workforce.agent_presence_current WHERE user_id = $1`, [id.agent])).rowCount,
      ev: (await c.query(`SELECT 1 FROM workforce.agent_presence_events WHERE user_id = $1`, [id.agent])).rowCount,
      sl: (await c.query(`SELECT 1 FROM wfm.service_level_targets WHERE queue_id = $1`, [capQueue])).rowCount,
    }));
    expect(seen).toEqual({ cur: 0, ev: 0, sl: 0 });
  });
});
