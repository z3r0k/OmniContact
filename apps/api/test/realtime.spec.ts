import { INestApplication } from '@nestjs/common';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { io, Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { JWT_SECRET } from '../src/auth/auth.guard';
import { DatabaseService } from '../src/database/database.service';
import { createConfiguredApp } from '../src/main';
import { adminTokens, bearer, login } from './helpers/auth';

/**
 * Fase 1 — GAP-M27-002 / GAP-M15-001 en tiempo real.
 * Autenticación y autorización del WebSocket en el servidor: token ausente,
 * malformado, expirado, revocado, de enrolamiento o de desafío; aislamiento A/B;
 * cambio de tenant; eventos del cliente no autorizados; BOLA por conversación;
 * revocación en caliente; revalidación periódica; reconexión.
 */
const run = Date.now().toString().slice(-7);
const SILENCE_MS = 700;

describe('Fase 1 — WebSocket autenticado y autorizado por evento', () => {
  let app: INestApplication;
  let baseUrl: string;
  const open: Socket[] = [];
  const t: Record<string, string> = {};
  const me: Record<string, { userId: string; tenantId: string }> = {};
  let hiddenConvId = '';
  let agentConvId = '';
  let novaConvId = '';

  const http = () => app.getHttpServer();

  /** Conecta y espera connection.ready (resuelve) o el rechazo del servidor (rechaza). */
  function connect(auth: Record<string, unknown> = {}, opts: { headers?: Record<string, string> } = {}) {
    const socket = io(`${baseUrl}/realtime`, {
      auth,
      extraHeaders: opts.headers,
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
    });
    open.push(socket);
    return new Promise<{ socket: Socket; ready: { tenantId: string; userId: string } }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 5000);
      socket.on('connection.ready', (ready) => {
        clearTimeout(timer);
        resolve({ socket, ready });
      });
      socket.on('connection.error', () => {
        clearTimeout(timer);
        reject(new Error('rejected'));
      });
      socket.on('disconnect', () => {
        clearTimeout(timer);
        reject(new Error('rejected'));
      });
    });
  }

  /** Recoge los eventos de un tipo durante un tiempo. */
  function collect(socket: Socket, event: string, ms = SILENCE_MS) {
    const got: Array<{ tenantId: string; payload: Record<string, unknown> }> = [];
    socket.on(event, (e) => got.push(e));
    return () => new Promise<typeof got>((r) => setTimeout(() => r(got), ms));
  }

  const waitFor = (socket: Socket, event: string, ms = 4000) =>
    new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`sin ${event}`)), ms);
      socket.once(event, (data) => {
        clearTimeout(timer);
        resolve(data);
      });
    });

  const note = (token: string, conversationId: string) =>
    request(http())
      .post(`/api/v1/conversations/${conversationId}/messages`)
      .set(bearer(token))
      .send({ bodyText: `Nota interna de prueba realtime ${run}`, contentType: 'INTERNAL_NOTE' });

  beforeAll(async () => {
    app = await createConfiguredApp();
    await app.init();
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;

    t.acmeAdmin = adminTokens().acmeAdmin;
    t.novaAdmin = adminTokens().novaAdmin;
    for (const [key, email, slug] of [
      ['acmeSup', 'supervisor@acmefin.co', 'acme-fin-co'],
      ['acmeAgent', 'agente1@acmefin.co', 'acme-fin-co'],
      ['novaAgent', 'agente@novahealth.mx', 'nova-health-mx'],
    ] as const) {
      const res = await login(http(), email, slug);
      expect(res.status).toBe(201);
      t[key] = res.body.accessToken;
    }
    for (const key of Object.keys(t)) {
      const res = await request(http()).get('/api/v1/me').set(bearer(t[key]));
      me[key] = { userId: res.body.userId, tenantId: res.body.tenantId };
    }

    // Conversaciones: una oculta al asesor, una suya y una de Nova a su alcance
    type Conv = { id: string; status: string; assigned_user_id: string | null };
    const list = async (token: string, onlyOpen = true) =>
      ((await request(http()).get('/api/v1/conversations?limit=100').set(bearer(token))).body.items as Conv[]).filter(
        (c) => !onlyOpen || !['CLOSED', 'RESOLVED'].includes(c.status),
      );
    const supItems = await list(t.acmeSup);
    const agentItems = await list(t.acmeAgent);
    const agentIds = new Set(agentItems.map((c) => c.id));
    hiddenConvId = supItems.find((c) => !agentIds.has(c.id))?.id ?? '';
    agentConvId = (agentItems.find((c) => c.assigned_user_id === me.acmeAgent.userId) ?? agentItems[0])?.id ?? '';
    // Los datos sintéticos de Nova solo tienen conversaciones resueltas: basta una a su alcance para notas internas
    novaConvId = (await list(t.novaAgent, false))[0]?.id ?? '';
    expect(hiddenConvId).not.toBe('');
    expect(agentConvId).not.toBe('');
    expect(novaConvId).not.toBe('');
    // Control REST: el asesor no puede ver la conversación oculta
    expect((await request(http()).get(`/api/v1/conversations/${hiddenConvId}`).set(bearer(t.acmeAgent))).status).toBe(404);
  });

  afterEach(() => {
    while (open.length) open.pop()?.disconnect();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  // --------------------------------------------------------------------------
  // Autenticación del handshake
  // --------------------------------------------------------------------------

  it('WS-01: rechaza conexión sin token, con token malformado o firmado con otro secreto', async () => {
    await expect(connect()).rejects.toThrow('rejected');
    await expect(connect({ token: 'no-es-un-jwt' })).rejects.toThrow('rejected');
    const claims = jwt.decode(t.acmeSup) as Record<string, unknown>;
    const { exp: _e, iat: _i, ...rest } = claims;
    const otherSecret = jwt.sign(rest, 'otro-secreto-que-no-es-el-del-servidor-0123456789', { expiresIn: 300 });
    await expect(connect({ token: otherSecret })).rejects.toThrow('rejected');
  });

  it('WS-02: rechaza token expirado (aunque la sesión exista)', async () => {
    const claims = jwt.decode(t.acmeSup) as Record<string, unknown>;
    const { exp: _e, iat: _i, ...rest } = claims;
    const expired = jwt.sign({ ...rest, iat: Math.floor(Date.now() / 1000) - 120, exp: Math.floor(Date.now() / 1000) - 60 }, JWT_SECRET);
    await expect(connect({ token: expired })).rejects.toThrow('rejected');
  });

  it('WS-03: rechaza token revocado (logout) y tokens que no son de acceso (enrolamiento MFA y desafío MFA)', async () => {
    const res = await login(http(), 'supervisor@acmefin.co', 'acme-fin-co');
    const token = res.body.accessToken as string;
    expect((await request(http()).post('/api/v1/auth/logout').set(bearer(token))).status).toBe(201);
    await expect(connect({ token })).rejects.toThrow('rejected');

    // Sesión de enrolamiento: un TENANT_ADMIN nuevo sin factor
    const roles = await request(http()).get('/api/v1/admin/roles').set(bearer(t.acmeAdmin));
    const adminRole = (roles.body.items as Array<{ id: string; code: string }>).find((r) => r.code === 'TENANT_ADMIN')!;
    const email = `admin.ws.${run}@acmefin.co`;
    await request(http()).post('/api/v1/admin/users').set(bearer(t.acmeAdmin)).send({ email, fullName: 'Admin WS', password: 'ClaveSegura2026!', roleIds: [adminRole.id] });
    const enrollment = await login(http(), email, 'acme-fin-co', 'ClaveSegura2026!');
    expect(enrollment.status).toBe(202);
    await expect(connect({ token: enrollment.body.enrollmentToken })).rejects.toThrow('rejected');

    // Desafío MFA del administrador demo
    const challenge = await login(http(), 'admin@acmefin.co', 'acme-fin-co');
    expect(challenge.status).toBe(202);
    await expect(connect({ token: challenge.body.challengeToken })).rejects.toThrow('rejected');
  });

  it('WS-04: acepta token válido por auth.token o cabecera Authorization y fija tenant y usuario en el servidor', async () => {
    const a = await connect({ token: t.acmeSup });
    expect(a.ready).toEqual({ tenantId: me.acmeSup.tenantId, userId: me.acmeSup.userId });
    const b = await connect({}, { headers: { Authorization: `Bearer ${t.acmeAgent}` } });
    expect(b.ready.userId).toBe(me.acmeAgent.userId);
  });

  // --------------------------------------------------------------------------
  // Autorización por evento
  // --------------------------------------------------------------------------

  it('WS-05: aislamiento A/B — los eventos de Acme no llegan a Nova y viceversa', async () => {
    const acme = await connect({ token: t.acmeSup });
    const nova = await connect({ token: t.novaAdmin });
    const acmeGot = collect(acme.socket, 'message.created');
    const novaGot = collect(nova.socket, 'message.created');

    expect((await note(t.acmeSup, hiddenConvId)).status).toBe(201);
    expect((await note(t.novaAgent, novaConvId)).status).toBe(201);

    const [acmeEvents, novaEvents] = await Promise.all([acmeGot(), novaGot()]);
    expect(acmeEvents.length).toBeGreaterThanOrEqual(1);
    expect(acmeEvents.every((e) => e.tenantId === me.acmeSup.tenantId)).toBe(true);
    expect(acmeEvents.some((e) => e.payload.conversationId === novaConvId)).toBe(false);
    expect(novaEvents.length).toBeGreaterThanOrEqual(1);
    expect(novaEvents.every((e) => e.tenantId === me.novaAdmin.tenantId)).toBe(true);
    expect(novaEvents.some((e) => e.payload.conversationId === hiddenConvId)).toBe(false);
  });

  it('WS-06: BOLA en tiempo real — el asesor solo recibe eventos de conversaciones a su alcance; supervisión recibe todo', async () => {
    const agent = await connect({ token: t.acmeAgent });
    const sup = await connect({ token: t.acmeSup });
    const agentGot = collect(agent.socket, 'message.created');
    const supGot = collect(sup.socket, 'message.created');

    expect((await note(t.acmeSup, hiddenConvId)).status).toBe(201);
    expect((await note(t.acmeAgent, agentConvId)).status).toBe(201);

    const [agentEvents, supEvents] = await Promise.all([agentGot(), supGot()]);
    const agentConvs = agentEvents.map((e) => e.payload.conversationId);
    expect(agentConvs).toContain(agentConvId);
    expect(agentConvs).not.toContain(hiddenConvId);
    const supConvs = supEvents.map((e) => e.payload.conversationId);
    expect(supConvs).toEqual(expect.arrayContaining([hiddenConvId, agentConvId]));
  });

  it('WS-07: el cliente no puede suscribirse a salas ajenas ni "cambiar de tenant" en el handshake', async () => {
    const agent = await connect({ token: t.acmeAgent, tenantId: me.novaAdmin.tenantId });
    expect(agent.ready.tenantId).toBe(me.acmeAgent.tenantId); // el tenant lo fija el token, no el cliente
    agent.socket.emit('join', { room: `tenant:${me.novaAdmin.tenantId}` });
    agent.socket.emit('subscribe', { room: `tenant:${me.novaAdmin.tenantId}`, conversationId: novaConvId });
    agent.socket.emit('message.created', { forged: true });
    const got = collect(agent.socket, 'message.created');
    expect((await note(t.novaAgent, novaConvId)).status).toBe(201);
    expect(await got()).toEqual([]);
    expect(agent.socket.connected).toBe(true);
  });

  it('WS-08: presencia solo para supervisión y el propio asesor; alertas de seguridad solo para administración/auditoría', async () => {
    const agent = await connect({ token: t.acmeAgent });
    const sup = await connect({ token: t.acmeSup });
    const admin = await connect({ token: t.acmeAdmin });
    const supPresence = collect(sup.socket, 'presence.updated');
    const agentPresence = collect(agent.socket, 'presence.updated');
    const supAlerts = collect(sup.socket, 'security.alert');
    const agentAlerts = collect(agent.socket, 'security.alert');
    const adminAlerts = collect(admin.socket, 'security.alert');

    // Otro asesor (nuevo) cambia su presencia: el agente1 no debe enterarse
    const roles = await request(http()).get('/api/v1/admin/roles').set(bearer(t.acmeAdmin));
    const agentRole = (roles.body.items as Array<{ id: string; code: string }>).find((r) => r.code === 'AGENT')!;
    const email = `agente.ws.${run}@acmefin.co`;
    const created = await request(http()).post('/api/v1/admin/users').set(bearer(t.acmeAdmin)).send({ email, fullName: 'Agente WS', password: 'ClaveSegura2026!', roleIds: [agentRole.id] });
    const other = (await login(http(), email, 'acme-fin-co', 'ClaveSegura2026!')).body.accessToken as string;
    const presence = await request(http()).post('/api/v1/workforce/presence').set(bearer(other)).send({ presenceState: 'AVAILABLE' });
    expect([200, 201]).toContain(presence.status);

    // Alerta de seguridad: restablecimiento de MFA del usuario nuevo
    const reset = await request(http())
      .post(`/api/v1/admin/users/${created.body.id}/mfa/reset`)
      .set(bearer(t.acmeAdmin))
      .send({ reason: 'Prueba de alerta de seguridad en tiempo real' });
    expect(reset.status).toBe(201);

    const [sp, ap, sa, aa, ad] = await Promise.all([supPresence(), agentPresence(), supAlerts(), agentAlerts(), adminAlerts()]);
    expect(sp.some((e) => e.payload.userId === created.body.id)).toBe(true);
    expect(ap.some((e) => e.payload.userId === created.body.id)).toBe(false);
    expect(ad.some((e) => e.payload.type === 'MFA_RESET_BY_ADMIN')).toBe(true);
    expect(sa).toEqual([]);
    expect(aa).toEqual([]);
  });

  // --------------------------------------------------------------------------
  // Revocación y reconexión
  // --------------------------------------------------------------------------

  it('WS-09: cerrar sesión por REST desconecta el socket de esa sesión al instante', async () => {
    const token = (await login(http(), 'supervisor@acmefin.co', 'acme-fin-co')).body.accessToken as string;
    const { socket } = await connect({ token });
    const revoked = waitFor(socket, 'session.revoked');
    expect((await request(http()).post('/api/v1/auth/logout').set(bearer(token))).status).toBe(201);
    expect(await revoked).toEqual({ reason: 'LOGOUT' });
    await new Promise((r) => setTimeout(r, 200));
    expect(socket.connected).toBe(false);
  });

  it('WS-10: suspender la membresía o cambiar roles desconecta al usuario afectado', async () => {
    const roles = await request(http()).get('/api/v1/admin/roles').set(bearer(t.acmeAdmin));
    const byCode = Object.fromEntries((roles.body.items as Array<{ id: string; code: string }>).map((r) => [r.code, r.id]));
    const email = `suspendido.ws.${run}@acmefin.co`;
    const created = await request(http()).post('/api/v1/admin/users').set(bearer(t.acmeAdmin)).send({ email, fullName: 'Suspendido WS', password: 'ClaveSegura2026!', roleIds: [byCode.AGENT] });
    const token = (await login(http(), email, 'acme-fin-co', 'ClaveSegura2026!')).body.accessToken as string;

    const first = await connect({ token });
    const byRoles = waitFor(first.socket, 'session.revoked');
    await request(http()).put(`/api/v1/admin/users/${created.body.id}/roles`).set(bearer(t.acmeAdmin)).send({ roleIds: [byCode.KB_EDITOR] });
    expect(await byRoles).toEqual({ reason: 'ROLES_CHANGED' });

    const token2 = (await login(http(), email, 'acme-fin-co', 'ClaveSegura2026!')).body.accessToken as string;
    const second = await connect({ token: token2 });
    const bySuspension = waitFor(second.socket, 'session.revoked');
    await request(http()).patch(`/api/v1/admin/users/${created.body.id}/status`).set(bearer(t.acmeAdmin)).send({ membershipStatus: 'SUSPENDED' });
    expect(await bySuspension).toEqual({ reason: 'MEMBERSHIP_SUSPENDED' });
    await expect(connect({ token: token2 })).rejects.toThrow('rejected');
  });

  it('WS-11: la revalidación periódica corta sesiones revocadas desde otra instancia (sin aviso directo)', async () => {
    const res = await login(http(), 'supervisor@acmefin.co', 'acme-fin-co');
    const token = res.body.accessToken as string;
    const sessionId = res.body.user.sessionId as string;
    const { socket } = await connect({ token });
    const revoked = waitFor(socket, 'session.revoked', 8000);
    // Revocación directa en la BD, como la haría otra réplica de la API
    const db = app.get(DatabaseService);
    await db.withTenantTx({ tenantId: me.acmeSup.tenantId, actorId: null, correlationId: 'test-ws-11' }, (client) =>
      client.query(`UPDATE iam.sessions SET revoked_at = now(), revoke_reason = 'OTHER_REPLICA' WHERE id = $1`, [sessionId]),
    );
    expect(await revoked).toEqual({ reason: 'SESSION_REVOKED' });
  });

  it('WS-12: reconexión — con token vigente vuelve a entrar a sus salas; tras revocarlo ya no puede', async () => {
    const res = await login(http(), 'supervisor@acmefin.co', 'acme-fin-co');
    const token = res.body.accessToken as string;
    const first = await connect({ token });
    first.socket.disconnect();
    const again = await connect({ token });
    expect(again.ready.userId).toBe(me.acmeSup.userId);
    const got = collect(again.socket, 'message.created');
    expect((await note(t.acmeSup, hiddenConvId)).status).toBe(201);
    expect((await got()).length).toBeGreaterThanOrEqual(1);
    again.socket.disconnect();

    await request(http()).post('/api/v1/auth/logout').set(bearer(token));
    await expect(connect({ token })).rejects.toThrow('rejected');
  });
});
