import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { io, Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createConfiguredApp } from '../src/main';
import { realtimeAdapterKind } from '../src/realtime/cluster-adapter';
import { RealtimeGateway } from '../src/realtime/realtime.gateway';
import { bearer, login } from './helpers/auth';

/**
 * F13-11 — Tiempo real con dos instancias de la API (PostgreSQL real, adaptador LISTEN/NOTIFY, migración 46).
 * Dos API en el mismo proceso, cada una en su puerto, simulan dos réplicas: el escritorio está conectado a una y
 * la acción entra por la otra. Datos sintéticos.
 */
const run = Date.now().toString().slice(-7);

describe('F13-11 — eventos de tiempo real entre instancias', () => {
  let a: INestApplication;
  let b: INestApplication;
  const url: Record<'a' | 'b', string> = { a: '', b: '' };
  const open: Socket[] = [];
  const t: Record<string, string> = {};
  let hiddenConvId = '';
  let agentConvId = '';
  let novaConvId = '';

  async function start(): Promise<[INestApplication, string]> {
    const app = await createConfiguredApp();
    await app.init();
    await app.listen(0, '127.0.0.1');
    return [app, `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`];
  }

  function connect(base: string, token: string) {
    const socket = io(`${base}/realtime`, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
    open.push(socket);
    return new Promise<Socket>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 5000);
      socket.on('connection.ready', () => { clearTimeout(timer); resolve(socket); });
      socket.on('disconnect', () => { clearTimeout(timer); reject(new Error('rejected')); });
    });
  }
  const collect = (socket: Socket, event: string, ms = 1500) => {
    const got: Array<{ tenantId: string; payload: Record<string, unknown> }> = [];
    socket.on(event, (e) => got.push(e));
    return () => new Promise<typeof got>((r) => setTimeout(() => r(got), ms));
  };
  const note = (base: string, token: string, conversationId: string) =>
    request(base).post(`/api/v1/conversations/${conversationId}/messages`).set(bearer(token))
      .send({ bodyText: `Nota interna entre instancias ${run}`, contentType: 'INTERNAL_NOTE' });

  beforeAll(async () => {
    expect(realtimeAdapterKind()).toBe('postgres');
    [a, url.a] = await start();
    [b, url.b] = await start();
    for (const [key, email, slug] of [
      ['sup', 'supervisor@acmefin.co', 'acme-fin-co'],
      ['agent', 'agente1@acmefin.co', 'acme-fin-co'],
      ['nova', 'agente@novahealth.mx', 'nova-health-mx'],
    ] as const) {
      const res = await login(a.getHttpServer(), email, slug);
      expect(res.status).toBe(201);
      t[key] = res.body.accessToken;
    }
    type Conv = { id: string; status: string; assigned_user_id: string | null };
    const list = async (token: string, onlyOpen = true) =>
      ((await request(url.a).get('/api/v1/conversations?limit=100').set(bearer(token))).body.items as Conv[])
        .filter((c) => !onlyOpen || !['CLOSED', 'RESOLVED'].includes(c.status));
    const me = (await request(url.a).get('/api/v1/me').set(bearer(t.agent))).body.userId as string;
    const agentItems = await list(t.agent);
    const agentIds = new Set(agentItems.map((c) => c.id));
    hiddenConvId = (await list(t.sup)).find((c) => !agentIds.has(c.id))?.id ?? '';
    agentConvId = (agentItems.find((c) => c.assigned_user_id === me) ?? agentItems[0])?.id ?? '';
    novaConvId = (await list(t.nova, false))[0]?.id ?? '';
    expect([hiddenConvId, agentConvId, novaConvId].every(Boolean)).toBe(true);
    // Las instancias se descubren por latido del adaptador: se espera a que cada una cuente a la otra
    const count = (app: INestApplication) =>
      (app.get(RealtimeGateway) as unknown as { server: { adapter: { serverCount(): Promise<number> } } }).server.adapter.serverCount();
    const deadline = Date.now() + 10_000;
    while ((await count(a)) < 2 || (await count(b)) < 2) {
      if (Date.now() > deadline) throw new Error('las instancias no se descubrieron en 10 s');
      await new Promise((r) => setTimeout(r, 200));
    }
  });

  afterAll(async () => {
    while (open.length) open.pop()?.disconnect();
    await a?.close();
    await b?.close();
  });

  it('una nota que entra por la instancia A llega al supervisor conectado a la instancia B', async () => {
    const sup = await connect(url.b, t.sup);
    const got = collect(sup, 'message.created');
    expect((await note(url.a, t.sup, hiddenConvId)).status).toBe(201);
    const events = await got();
    expect(events.some((e) => e.payload.conversationId === hiddenConvId), JSON.stringify(events)).toBe(true);
  });

  it('las reglas de acceso se mantienen entre instancias: ni otra organización ni un asesor sin acceso reciben el evento', async () => {
    const agent = await connect(url.b, t.agent);
    const nova = await connect(url.a, t.nova);
    const sup = await connect(url.a, t.sup);
    const agentGot = collect(agent, 'message.created');
    const novaGot = collect(nova, 'message.created');
    const supGot = collect(sup, 'message.created');
    expect((await note(url.b, t.sup, hiddenConvId)).status).toBe(201); // el asesor no tiene acceso a esta
    expect((await note(url.a, t.agent, agentConvId)).status).toBe(201); // esta sí es suya
    const [ag, nv, sp] = await Promise.all([agentGot(), novaGot(), supGot()]);
    expect(ag.some((e) => e.payload.conversationId === hiddenConvId)).toBe(false);
    expect(ag.some((e) => e.payload.conversationId === agentConvId)).toBe(true);
    expect(nv).toHaveLength(0);
    expect(sp.some((e) => e.payload.conversationId === hiddenConvId)).toBe(true);
    expect(sp.every((e) => e.tenantId !== '22222222-2222-2222-2222-222222222222')).toBe(true);
  });

  it('cerrar la sesión en la instancia A desconecta el escritorio conectado a la instancia B', async () => {
    const res = await login(a.getHttpServer(), 'supervisor@acmefin.co', 'acme-fin-co');
    const token = res.body.accessToken as string;
    const socket = await connect(url.b, token);
    const revoked = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('sin session.revoked')), 5000);
      socket.once('session.revoked', (d) => { clearTimeout(timer); resolve(d); });
    });
    expect((await request(url.a).post('/api/v1/auth/logout').set(bearer(token))).status).toBe(201);
    expect(await revoked).toEqual({ reason: 'LOGOUT' });
  });

  it('§22: cerrar una instancia conectada no se demora (antes esperaba siempre 3 s y el reinicio ordenado se alargaba)', async () => {
    const [c] = await start();
    const count = () => (c.get(RealtimeGateway) as unknown as { server: { adapter: { serverCount(): Promise<number> } } }).server.adapter.serverCount();
    const deadline = Date.now() + 10_000;
    while ((await count()) < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
    const t0 = Date.now();
    await c.close();
    expect(Date.now() - t0).toBeLessThan(1_500);
  });
});
