import { INestApplication } from '@nestjs/common';
import { createHmac, randomUUID } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { io, Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseTrustProxy } from '../src/common/http-edge';
import { createConfiguredApp } from '../src/main';
import { WorkerDb } from '../src/messaging/worker-db';
import { adminTokens, bearer, login } from './helpers/auth';
import { createGenericSandboxAccount } from './helpers/channels';

/**
 * Correcciones del dictamen Go-Live (Fase 13): F13-02 identidad única bajo concurrencia, F13-03 mensajes
 * recientes visibles, F13-04 IP de cliente no falsificable y F13-06 chat web desde el sitio del cliente.
 * PostgreSQL real y API completa escuchando en un puerto. Datos sintéticos. F13-05 (rutas de nginx) se
 * comprueba en el smoke test de los contenedores, porque depende del frontal y no de la API.
 */
const TENANT = '11111111-1111-1111-1111-111111111111';
const WIDGET_ORIGIN = 'https://portal-cliente.test';
const APP_ORIGIN = 'http://localhost:5173';
const run = Date.now().toString().slice(-8);

describe('Go-Live — borde HTTP, identidad y mensajes recientes', () => {
  let app: INestApplication;
  let baseUrl = '';
  let sup = '';
  let db: WorkerDb;
  let account = '';
  const prevTrust = process.env.TRUST_PROXY;
  const prevCors = process.env.CORS_ORIGIN;
  const SECRET = `secreto-sintetico-${run}`;
  const http = () => app.getHttpServer();
  const q = <T = Record<string, any>>(sql: string, params: unknown[] = []) =>
    db.withTenantTx(TENANT, 'test-golive', async (c) => (await c.query(sql, params)).rows as T[]);

  beforeAll(async () => {
    process.env.TRUST_PROXY = 'true'; // el valor que usaba el compose auditado
    process.env.CORS_ORIGIN = APP_ORIGIN;
    app = await createConfiguredApp();
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${(http().address() as AddressInfo).port}`;
    sup = (await login(http(), 'supervisor@acmefin.co', 'acme-fin-co')).body.accessToken;
    db = new WorkerDb();
    account = await createGenericSandboxAccount(app, adminTokens().acmeAdmin, { secretEnv: 'GOLIVE_EDGE_SECRET', secret: SECRET, label: 'golive' });
  });
  afterAll(async () => {
    await db?.close();
    await app?.close();
    for (const [k, v] of [['TRUST_PROXY', prevTrust], ['CORS_ORIGIN', prevCors]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  const inbound = (from: string, text: string, n: number) => {
    const raw = JSON.stringify({ eventId: randomUUID(), from, fromName: 'Cliente sintético', text, occurredAt: new Date(Date.now() - 60_000 + n).toISOString() });
    const ts = String(Math.floor(Date.now() / 1000));
    return fetch(`${baseUrl}/webhooks/inbound/${account}`, {
      method: 'POST', body: raw,
      headers: { 'content-type': 'application/json', 'x-omnicontact-timestamp': ts, 'x-omnicontact-signature': `sha256=${createHmac('sha256', SECRET).update(`${ts}.${raw}`).digest('hex')}` },
    });
  };

  // ---------------------------------------------------------------------------------- F13-02 ----
  describe('F13-02: identidad y conversación únicas', () => {
    it('15 clientes nuevos que escriben 5 mensajes a la vez → 15 contactos, 15 conversaciones, 75 mensajes', async () => {
      const tag = `golive-sim-${run}`;
      const res = await Promise.all(Array.from({ length: 75 }, (_, i) => inbound(`5731${run}${String(Math.floor(i / 5)).padStart(2, '0')}`, `${tag} ${i}`, i)));
      expect(res.map((r) => r.status).filter((s) => s !== 200 && s !== 201)).toEqual([]);
      const [r] = await q(
        `SELECT count(*)::int AS messages, count(DISTINCT m.conversation_id)::int AS conversations, count(DISTINCT c.contact_id)::int AS contacts
           FROM conversation.messages m JOIN conversation.conversations c ON c.id = m.conversation_id WHERE m.body_text LIKE $1`, [`${tag} %`]);
      expect(r).toEqual({ messages: 75, conversations: 15, contacts: 15 });
    });

    it('un contacto con dos identidades (fusionado) que escribe desde ambas a la vez → una sola conversación', async () => {
      const a = `+5732${run}01`; const b = `+5732${run}02`; // forma normalizada E.164
      const tag = `golive-fus-${run}`;
      await q(
        `WITH c AS (INSERT INTO crm.contacts (tenant_id, full_name, preferred_channel) VALUES ($1, 'Contacto fusionado sintético', 'WHATSAPP') RETURNING id)
         INSERT INTO crm.contact_identities (tenant_id, contact_id, identity_type, raw_value, normalized_value, source_channel, is_primary, is_verified, match_method, confidence_score)
         SELECT $1, c.id, 'WHATSAPP_ID', v.n, v.n, 'WHATSAPP', v.n = $2, false, 'DETERMINISTIC', 1
           FROM c, (VALUES ($2::text), ($3::text)) v(n)`,
        [TENANT, a, b]);
      const res = await Promise.all(Array.from({ length: 10 }, (_, i) => inbound(i % 2 ? a : b, `${tag} ${i}`, i)));
      expect(res.every((r) => r.ok)).toBe(true);
      const [r] = await q(`SELECT count(*)::int AS n, count(DISTINCT conversation_id)::int AS convs FROM conversation.messages WHERE body_text LIKE $1`, [`${tag} %`]);
      expect(r).toEqual({ n: 10, convs: 1 });
      expect((await q(`SELECT count(DISTINCT contact_id)::int AS n FROM crm.contact_identities WHERE normalized_value IN ($1, $2)`, [a, b]))[0].n).toBe(1);
    });
  });

  // ---------------------------------------------------------------------------------- F13-03 ----
  describe('F13-03: mensajes recientes y paginación', () => {
    let conv = '';
    const total = 230;
    const page = (before?: string) => request(http()).get(`/api/v1/conversations/${conv}${before === undefined ? '' : `/messages?before=${encodeURIComponent(before)}`}`).set(bearer(sup));

    beforeAll(async () => {
      expect((await inbound(`5733${run}00`, 'larga 0', 0)).ok).toBe(true);
      const [m] = await q(`SELECT m.conversation_id, m.channel_account_id, m.sender_contact_id FROM conversation.messages m
                             JOIN crm.contact_identities i ON i.contact_id = m.sender_contact_id WHERE i.normalized_value = $1`, [`+5733${run}00`]);
      conv = m.conversation_id;
      // De 3 en 3 comparten la marca de tiempo, y las marcas difieren en microsegundos: el cursor no debe saltar ni repetir
      await q(`INSERT INTO conversation.messages (tenant_id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_contact_id, content_type, body_text, sent_at)
               SELECT $1, $2, $3, 'WHATSAPP', 'INBOUND', 'CONTACT', $4, 'TEXT', 'larga ' || g, now() + ((g / 3) * interval '7 microseconds')
                 FROM generate_series(1, $5::int) g`, [TENANT, conv, m.channel_account_id, m.sender_contact_id, total - 1]);
    });

    it('el detalle trae los 100 últimos en orden y avisa de que hay más', async () => {
      const r = await page();
      expect(r.status).toBe(200);
      expect(r.body.messages).toHaveLength(100);
      const texts = r.body.messages.map((m: any) => m.body_text);
      expect(texts).toContain(`larga ${total - 1}`);
      expect(texts).not.toContain('larga 0');
      expect(r.body.messagesPage.hasMore).toBe(true);
      expect(r.body.messages[0]).not.toHaveProperty('sent_at_us');
    });

    it('paginar hacia atrás recorre los 230 sin repetir, saltar ni desordenar', async () => {
      const first = await page();
      let all = first.body.messages as any[]; let cur = first.body.messagesPage; let pages = 1;
      while (cur.hasMore) {
        const r = await page(cur.before);
        expect(r.status).toBe(200);
        all = [...r.body.messages, ...all]; cur = r.body.messagesPage; pages += 1;
        expect(pages).toBeLessThan(5);
      }
      expect(pages).toBe(3);
      expect(new Set(all.map((m) => m.id)).size).toBe(total);
      expect(all).toHaveLength(total);
      const group = all.map((m) => Math.floor(Number(m.body_text.split(' ')[1]) / 3));
      expect(group).toEqual([...group].sort((x, y) => x - y));
      expect(cur.before).toBeNull();
    });

    it('cursor inválido 400; la otra organización y el asesor sin asignación no obtienen nada', async () => {
      for (const bad of ['', 'no-es-un-cursor', Buffer.from('["1 OR 1=1","x"]').toString('base64url')]) expect((await page(bad)).status).toBe(400);
      const before = (await page()).body.messagesPage.before;
      const url = `/api/v1/conversations/${conv}/messages?before=${before}`;
      expect((await request(http()).get(url)).status).toBe(401);
      expect([403, 404]).toContain((await request(http()).get(url).set(bearer(adminTokens().novaAdmin))).status);
      const agent = (await login(http(), 'agente1@acmefin.co', 'acme-fin-co')).body.accessToken;
      expect((await request(http()).get(url).set(bearer(agent))).status).toBe(404);
    });
  });

  // ---------------------------------------------------------------------------------- F13-04 ----
  describe('F13-04: la IP del cliente no se puede inventar', () => {
    it('TRUST_PROXY: nunca «confiar en todos»; un valor irreconocible detiene el arranque', () => {
      expect([undefined, '', 'false', '0'].map(parseTrustProxy)).toEqual([false, false, false, false]);
      expect(['true', 'TRUE', '1', '2'].map(parseTrustProxy)).toEqual([1, 1, 1, 2]);
      expect(parseTrustProxy('10.0.0.0/8, 127.0.0.1')).toEqual(['10.0.0.0/8', '127.0.0.1']);
      for (const bad of ['yes', '*', '99', ',']) expect(() => parseTrustProxy(bad)).toThrow(/TRUST_PROXY/);
    });

    it('con un proxy, cambiar la parte que controla el cliente no reinicia el límite (20/min)', async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 25; i += 1) {
        const r = await request(http()).post('/webchat/v1/sessions').set('X-Forwarded-For', `203.0.113.${i + 1}, 198.51.100.${run.slice(-2)}`).send({});
        statuses.push(r.status);
      }
      expect(statuses.slice(0, 20).every((s) => s === 400)).toBe(true);
      expect(statuses.slice(20)).toEqual([429, 429, 429, 429, 429]);
    });
  });

  // ---------------------------------------------------------------------------------- F13-06 ----
  describe('F13-06: chat web desde el sitio del cliente', () => {
    let widgetAccount = '';
    const preflight = (path: string, origin: string) => request(http()).options(path).set('Origin', origin)
      .set('Access-Control-Request-Method', 'POST').set('Access-Control-Request-Headers', 'authorization,content-type');
    const open = (origin: string) => request(http()).post('/webchat/v1/sessions').set('Origin', origin).set('X-Forwarded-For', '198.51.100.200')
      .send({ channelAccountId: widgetAccount, aiNoticeAccepted: true, dataProcessingConsent: true });

    beforeAll(async () => {
      const admin = adminTokens().acmeAdmin;
      const c = await request(http()).post('/api/v1/channel-accounts').set(bearer(admin)).send({
        channelType: 'WEB_CHAT', adapterKind: 'OMNICONTACT_WEBCHAT', integrationMode: 'LOCAL_SANDBOX', accountName: 'Widget Go-Live',
        externalAccountId: `golive-wc-${run}`, config: { allowedOrigins: [WIDGET_ORIGIN], privacyPolicyVersion: 'aviso-sintetico-v1' },
      });
      widgetAccount = c.body.id;
      expect((await request(http()).post(`/api/v1/channel-accounts/${widgetAccount}/activate`).set(bearer(admin))).status).toBe(201);
    });

    it('el navegador del sitio del cliente puede usar /webchat sin credenciales; /api sigue cerrada a ese origen', async () => {
      const w = await preflight('/webchat/v1/sessions', WIDGET_ORIGIN);
      expect(w.headers['access-control-allow-origin']).toBe(WIDGET_ORIGIN);
      expect(w.headers['access-control-allow-credentials']).toBeUndefined();
      expect(w.headers.vary).toMatch(/origin/i);
      const a = await preflight('/api/v1/conversations', WIDGET_ORIGIN);
      expect(a.headers['access-control-allow-origin']).toBeUndefined();
      const own = await preflight('/api/v1/conversations', APP_ORIGIN);
      expect(own.headers['access-control-allow-origin']).toBe(APP_ORIGIN);
      expect(own.headers['access-control-allow-credentials']).toBe('true');
    });

    it('la autorización sigue siendo por cuenta: origen registrado 201, origen ajeno 403', async () => {
      const ok = await open(WIDGET_ORIGIN);
      expect(ok.status).toBe(201);
      expect(ok.headers['access-control-allow-origin']).toBe(WIDGET_ORIGIN);
      expect((await open('https://otro-sitio.test')).status).toBe(403);
    });

    it('el socket del widget conecta por sondeo HTTP (el transporte sujeto a CORS) y los primeros mensajes simultáneos comparten conversación', async () => {
      const hs = await request(http()).get('/socket.io/?EIO=4&transport=polling').set('Origin', WIDGET_ORIGIN);
      expect(hs.headers['access-control-allow-origin']).toBe(WIDGET_ORIGIN);
      expect(hs.headers['access-control-allow-credentials']).toBeUndefined();
      const own = await request(http()).get('/socket.io/?EIO=4&transport=polling').set('Origin', APP_ORIGIN);
      expect(own.headers['access-control-allow-credentials']).toBe('true');

      const token = (await open(WIDGET_ORIGIN)).body.sessionToken as string;
      const connect = (origin: string) => new Promise<string>((resolve, reject) => {
        const s: Socket = io(`${baseUrl}/webchat`, { auth: { token }, extraHeaders: { Origin: origin }, transports: ['polling'], reconnection: false, forceNew: true });
        const done = (v: string) => { s.disconnect(); resolve(v); };
        s.on('session.ready', () => done('ready')); s.on('session.rejected', () => done('rejected'));
        setTimeout(() => reject(new Error('sin respuesta del socket')), 5000).unref();
      });
      expect(await connect(WIDGET_ORIGIN)).toBe('ready');
      expect(await connect('https://otro-sitio.test')).toBe('rejected');

      const sent = await Promise.all(Array.from({ length: 5 }, (_, i) => request(http()).post('/webchat/v1/messages').set('Origin', WIDGET_ORIGIN).set(bearer(token))
        .send({ clientMessageId: randomUUID(), text: `golive-wc-${run} ${i}` })));
      expect(sent.every((r) => r.status === 201)).toBe(true);
      const [r] = await q(`SELECT count(*)::int AS n, count(DISTINCT conversation_id)::int AS convs FROM conversation.messages WHERE body_text LIKE $1`, [`golive-wc-${run} %`]);
      expect(r).toEqual({ n: 5, convs: 1 });
    });
  });
});
