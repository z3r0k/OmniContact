import { INestApplication } from '@nestjs/common';
import { createHmac, randomUUID } from 'node:crypto';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import { io, Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fetchNewEmails, readEmailConfig } from '../src/channels/adapters/smtp-imap';
import { OutboundDeliveryWorker } from '../src/channels/delivery-worker';
import { EmailPoller } from '../src/channels/email-poller';
import { ClamdScanner } from '../src/knowledge/antivirus';
import { createConfiguredApp } from '../src/main';
import type { MessagingLogger } from '../src/messaging/log';
import { WorkerDb } from '../src/messaging/worker-db';
import { adminTokens, login } from './helpers/auth';

/**
 * Fase 8 — Integración de canales contra infraestructura REAL y desechable:
 *  - PostgreSQL de prueba (RLS), API Nest completa y worker de entregas / sondeo IMAP.
 *  - Chat web propio: HTTP + socket.io reales.
 *  - Correo: servidor GreenMail local (SMTP 53025 / IMAP 53143) y ClamAV local (CLAMAV_TEST_PORT).
 *  - WhatsApp Cloud API: STUB HTTP LOCAL identificado como SIMULADO (127.0.0.1). No es Meta: valida el
 *    contrato del adaptador, la firma, los estados y los errores. La prueba contra el sandbox real de Meta
 *    queda pendiente de las credenciales del usuario.
 * Datos sintéticos (dominios .test, números ficticios). Nada sale de la máquina.
 */
const TENANT = '11111111-1111-1111-1111-111111111111';
const SEED_CONV_A1 = '11111111-0009-0001-0001-000000000001';
const ORIGIN = 'http://widget.test';
const GM_SMTP = 53025;
const GM_IMAP = 53143;
const quiet: MessagingLogger = { log: () => undefined };
const run = `${Date.now()}`;

// ---- stub local de Graph API (SIMULADO) ------------------------------------------------------------
type StubReply = { status: number; body: unknown; delayMs?: number; headers?: Record<string, string> };
const stub = {
  server: null as Server | null,
  url: '',
  sendQueue: [] as StubReply[],
  sent: [] as Array<{ path: string; auth: boolean; body: Record<string, unknown> }>,
};
function startStub(): Promise<void> {
  stub.server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const reply = (r: StubReply) => {
        const go = () => { res.writeHead(r.status, { 'content-type': 'application/json', ...(r.headers ?? {}) }); res.end(JSON.stringify(r.body)); };
        if (r.delayMs) setTimeout(go, r.delayMs); else go();
      };
      const authOk = req.headers.authorization === 'Bearer token-sintetico-stub';
      if (!authOk) return reply({ status: 401, body: { error: { code: 190, message: 'Invalid OAuth access token' } } });
      if (req.method === 'GET' && /\/v21\.0\/100000000000001\?/.test(req.url ?? '')) {
        return reply({ status: 200, body: { display_phone_number: '+1 555 000 0001', verified_name: 'Sandbox sintético', quality_rating: 'GREEN' } });
      }
      if (req.method === 'GET' && /\/v21\.0\/200000000000001\/message_templates/.test(req.url ?? '')) {
        return reply({ status: 200, body: { data: [
          { name: 'aviso_caso', language: 'es', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Hola, su caso {{1}} tiene novedades.' }] },
          { name: 'promo_rechazada', language: 'es', status: 'REJECTED', category: 'MARKETING', components: [{ type: 'BODY', text: 'Oferta' }] },
        ] } });
      }
      if (req.method === 'POST' && req.url === '/v21.0/100000000000001/messages') {
        stub.sent.push({ path: req.url, auth: authOk, body: JSON.parse(raw) });
        return reply(stub.sendQueue.shift() ?? { status: 200, body: { messages: [{ id: `wamid.STUB.${randomUUID()}` }] } });
      }
      reply({ status: 404, body: { error: { code: 100, message: 'not found' } } });
    });
  });
  return new Promise((r) => stub.server!.listen(0, '127.0.0.1', () => { stub.url = `http://127.0.0.1:${(stub.server!.address() as AddressInfo).port}`; r(); }));
}

describe('Fase 8 — conectores de canal (integración)', () => {
  let app: INestApplication;
  let baseUrl = '';
  let admin = '';
  let sup = '';
  let workerDb: WorkerDb;
  let deliveries: OutboundDeliveryWorker;
  const http = () => app.getHttpServer();
  const as = (token: string) => ({
    get: (u: string) => request(http()).get(u).set('Authorization', `Bearer ${token}`),
    post: (u: string, b?: object) => request(http()).post(u).set('Authorization', `Bearer ${token}`).send(b ?? {}),
  });
  const q = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    workerDb.withTenantTx(TENANT, 'test-fase8', async (c) => (await c.query(sql, params)).rows as T[]);
  const reply = (conversationId: string, bodyText: string, extra: object = {}) =>
    as(sup).post(`/api/v1/conversations/${conversationId}/messages`, { bodyText, ...extra });

  beforeAll(async () => {
    await startStub();
    app = await createConfiguredApp();
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    admin = adminTokens().acmeAdmin;
    const s = await login(app.getHttpServer(), 'supervisor@acmefin.co', 'acme-fin-co');
    sup = s.body.accessToken;
    workerDb = new WorkerDb();
    deliveries = new OutboundDeliveryWorker(workerDb, quiet, { rand: () => 0 });
  });

  afterAll(async () => {
    await workerDb?.close();
    await app?.close();
    stub.server?.close();
  });

  it('cuentas seed: bloqueadas por decisión, sin credencial, y no envían', async () => {
    const list = await as(admin).get('/api/v1/channel-accounts');
    const seeds = (list.body.items as Array<Record<string, unknown>>).filter((a) => a.data_origin === 'SEED_DEMO');
    expect(seeds.length).toBeGreaterThan(0);
    expect(seeds.every((a) => a.integration_mode === 'BLOCKED_BY_DECISION' && a.status !== 'ACTIVE' && a.adapter_kind === 'NONE')).toBe(true);
    const r = await reply(SEED_CONV_A1, 'Respuesta sobre cuenta seed');
    expect(r.status).toBe(201);
    expect(r.body.delivery).toMatchObject({ status: 'BLOCKED', blockReason: 'CHANNEL_SEED_DEMO_NOT_CONNECTED' });
    // Producción no se habilita desde la API
    const prod = await as(admin).post('/api/v1/channel-accounts', { channelType: 'WHATSAPP', adapterKind: 'GENERIC_HMAC', integrationMode: 'PRODUCTION', accountName: 'Prod', externalAccountId: `prod-${run}` });
    expect(prod.status).toBe(400);
    // Las cuentas seed no aceptan credenciales
    const seedId = seeds[0].id as string;
    expect((await as(admin).post(`/api/v1/channel-accounts/${seedId}/secret-refs`, { purpose: 'API_TOKEN', ref: 'env://CUALQUIERA' })).status).toBe(400);
    // Nunca se acepta el VALOR de un secreto como referencia
    expect((await as(admin).post(`/api/v1/channel-accounts/${seedId}/secret-refs`, { purpose: 'API_TOKEN', ref: 'EAAG-valor-de-token' })).status).toBe(400);
  });

  // ------------------------------------------------------------------------------- chat web ----
  describe('chat web propio', () => {
    let accountId = '';
    let token = '';
    let conversationId = '';
    let socket: Socket | null = null;
    const widget = (method: 'get' | 'post', url: string, body?: object, origin = ORIGIN) => {
      const r = request(http())[method](url).set('Origin', origin);
      if (token) r.set('Authorization', `Bearer ${token}`);
      return method === 'get' ? r : r.send(body ?? {});
    };

    afterAll(() => { socket?.disconnect(); });

    it('crea y activa la cuenta (orígenes y aviso de privacidad obligatorios)', async () => {
      const bad = await as(admin).post('/api/v1/channel-accounts', { channelType: 'WEB_CHAT', adapterKind: 'OMNICONTACT_WEBCHAT', integrationMode: 'LOCAL_SANDBOX', accountName: 'Widget sin orígenes', externalAccountId: `wc-bad-${run}` });
      expect(bad.status).toBe(400);
      const c = await as(admin).post('/api/v1/channel-accounts', {
        channelType: 'WEB_CHAT', adapterKind: 'OMNICONTACT_WEBCHAT', integrationMode: 'LOCAL_SANDBOX', accountName: 'Widget sintético',
        externalAccountId: `wc-${run}`, config: { allowedOrigins: [ORIGIN], privacyPolicyVersion: 'aviso-sintetico-v1', sessionTtlMinutes: 30 },
      });
      expect(c.status).toBe(201);
      accountId = c.body.id;
      const act = await as(admin).post(`/api/v1/channel-accounts/${accountId}/activate`);
      expect(act.status).toBe(201);
      expect(act.body.test.providerConnectivity).toBe('INTERNO');
    });

    it('sesión: origen no permitido 403, sin aviso de IA 400; válida entrega token opaco una vez', async () => {
      expect((await widget('post', '/webchat/v1/sessions', { channelAccountId: accountId, aiNoticeAccepted: true, dataProcessingConsent: true }, 'http://otro.test')).status).toBe(403);
      expect((await widget('post', '/webchat/v1/sessions', { channelAccountId: accountId, aiNoticeAccepted: false, dataProcessingConsent: true })).status).toBe(400);
      const s = await widget('post', '/webchat/v1/sessions', { channelAccountId: accountId, visitorName: 'Visitante Sintético', aiNoticeAccepted: true, dataProcessingConsent: true });
      expect(s.status).toBe(201);
      token = s.body.sessionToken;
      expect(token.length).toBeGreaterThan(30);
      const stored = await q<{ token_hash: string }>(`SELECT token_hash FROM channel.webchat_sessions WHERE channel_account_id = $1`, [accountId]);
      expect(stored[0].token_hash).not.toBe(token);
      const consents = await q(`SELECT consent_purpose, policy_version FROM crm.consent_records WHERE evidence_ref LIKE 'channel.webchat_sessions:%' AND policy_version = 'aviso-sintetico-v1'`);
      expect(consents.map((x) => x.consent_purpose)).toEqual(expect.arrayContaining(['DATA_PROCESSING', 'AI_INTERACTION']));
    });

    it('socket /webchat con token y origen; mensaje entrante deduplicado por clientMessageId', async () => {
      socket = io(`${baseUrl}/webchat`, { auth: { token }, extraHeaders: { Origin: ORIGIN }, transports: ['websocket'], forceNew: true });
      await new Promise<void>((resolve, reject) => {
        socket!.on('session.ready', () => resolve());
        socket!.on('session.rejected', () => reject(new Error('rechazado')));
        setTimeout(() => reject(new Error('sin respuesta del socket')), 5000);
      });
      const cm = randomUUID();
      const m1 = await widget('post', '/webchat/v1/messages', { clientMessageId: cm, text: 'Hola, quiero saber el estado de mi solicitud' });
      expect(m1.status).toBe(201);
      expect(m1.body.duplicate).toBe(false);
      const m2 = await widget('post', '/webchat/v1/messages', { clientMessageId: cm, text: 'Hola, quiero saber el estado de mi solicitud' });
      expect(m2.body.duplicate).toBe(true);
      const conv = await q<{ conversation_id: string }>(`SELECT conversation_id FROM channel.webchat_sessions WHERE channel_account_id = $1`, [accountId]);
      conversationId = conv[0].conversation_id;
      expect(conversationId).toBeTruthy();
      // Otro origen con el mismo token: rechazado
      expect((await widget('get', '/webchat/v1/messages', undefined, 'http://otro.test')).status).toBe(401);
    });

    it('respuesta del asesor: SENT, llega por socket, visible en historial; nota interna no visible', async () => {
      const got = new Promise<Record<string, unknown>>((resolve) => socket!.once('message', resolve));
      const r = await reply(conversationId, 'Su solicitud está en revisión.');
      expect(r.body.delivery).toMatchObject({ status: 'SENT', adapterKind: 'OMNICONTACT_WEBCHAT' });
      expect(((await got) as { text: string }).text).toBe('Su solicitud está en revisión.');
      await reply(conversationId, 'Nota interna: cliente VIP', { contentType: 'INTERNAL_NOTE' });
      const h = await widget('get', '/webchat/v1/messages');
      const texts = (h.body.items as Array<{ text: string; direction: string }>).map((x) => x.text);
      expect(texts).toContain('Su solicitud está en revisión.');
      expect(texts.join(' ')).not.toContain('Nota interna');
      // Acuses del widget: READ se aplica; DELIVERED después llega fuera de orden y no retrocede el estado
      const read = await widget('post', '/webchat/v1/acks', { messageId: r.body.id, status: 'READ' });
      expect(read.body).toMatchObject({ applied: true, status: 'READ' });
      const late = await widget('post', '/webchat/v1/acks', { messageId: r.body.id, status: 'DELIVERED' });
      expect(late.body.applied).toBe(false);
      const ev = await q(`SELECT status, applied, ignored_reason FROM channel.delivery_status_events WHERE provider_message_id = $1 ORDER BY created_at`, [r.body.id]);
      expect(ev).toEqual([
        expect.objectContaining({ status: 'READ', applied: true }),
        expect.objectContaining({ status: 'DELIVERED', applied: false, ignored_reason: 'OUT_OF_ORDER_OR_DUPLICATE' }),
      ]);
    });

    it('agente de canal web chat ACTIVO bajo el orquestador (borrador, sin envío)', async () => {
      const a = await as(sup).post('/api/v1/ai/answer', { conversationId, queryText: 'Cuál es el horario de atención' });
      expect(a.status).toBe(201);
      const contract = a.body.contract ?? a.body.interaction?.output_contract ?? a.body;
      expect(JSON.stringify(contract)).toContain('channel-agent-webchat');
      expect(JSON.stringify(a.body)).not.toMatch(/"sent":true/);
    });

    it('cierre de sesión: el token deja de valer y el envío queda BLOCKED', async () => {
      expect((await widget('post', '/webchat/v1/sessions/close')).status).toBe(200);
      expect((await widget('get', '/webchat/v1/messages')).status).toBe(401);
      const r = await reply(conversationId, '¿Sigue ahí?');
      expect(r.body.delivery).toMatchObject({ status: 'BLOCKED', blockReason: 'WEBCHAT_SESSION_NOT_ACTIVE' });
    });
  });

  // ----------------------------------------------------------------------- WhatsApp (stub) ----
  describe('WhatsApp Cloud API contra stub local SIMULADO', () => {
    let accountId = '';
    let conversationId = '';
    const APP_SECRET = 'app-secret-sintetico-stub';
    const signed = (body: object, secret = APP_SECRET) => {
      const raw = JSON.stringify(body);
      return request(http()).post(`/webhooks/whatsapp/${accountId}`).set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex')).send(raw);
    };
    const waFrom = `57300${run.slice(-7)}`;
    const inbound = (id: string, text: string, phoneId = '100000000000001') => ({
      object: 'whatsapp_business_account',
      entry: [{ id: '200000000000001', changes: [{ field: 'messages', value: {
        messaging_product: 'whatsapp', metadata: { phone_number_id: phoneId, display_phone_number: '15550000001' },
        contacts: [{ wa_id: waFrom, profile: { name: 'Cliente WA Sintético' } }],
        messages: [{ id, from: waFrom, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }],
      } }] }],
    });
    const statusEvt = (wamid: string, status: string, extra: object = {}) => ({
      object: 'whatsapp_business_account',
      entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: '100000000000001' },
        statuses: [{ id: wamid, status, timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: waFrom, ...extra }] } }] }],
    });
    const delivery = async (messageId: string) =>
      (await q<{ id: string; status: string; attempts: number; last_error_code: string | null; provider_message_id: string | null; block_reason: string | null }>(
        `SELECT id, status, attempts, last_error_code, provider_message_id, block_reason FROM channel.outbound_deliveries WHERE message_id = $1`, [messageId]))[0];
    const makeDue = (id: string) => q(`UPDATE channel.outbound_deliveries SET next_attempt_at = now() WHERE id = $1`, [id]);

    it('crea la cuenta con referencias de secreto; la prueba de conexión llega al stub (marcado SIMULADO) y activa', async () => {
      process.env.WA_STUB_TOKEN = 'token-sintetico-stub';
      process.env.WA_STUB_APP_SECRET = APP_SECRET;
      process.env.WA_STUB_VERIFY = 'verify-sintetico-stub';
      const c = await as(admin).post('/api/v1/channel-accounts', {
        channelType: 'WHATSAPP', adapterKind: 'META_WHATSAPP_CLOUD', integrationMode: 'PROVIDER_SANDBOX', accountName: 'WA stub sintético',
        externalAccountId: `wa-stub-${run}`,
        // Límite explícito holgado: el bloque envía ~10 mensajes por segundo (el valor por defecto es 10/s)
        rateLimit: { perSecond: 100, perMinute: 6000 },
        config: { graphApiVersion: 'v21.0', phoneNumberId: '100000000000001', wabaId: '200000000000001', graphBaseUrl: stub.url, timeoutMs: 400 },
      });
      expect(c.status).toBe(201);
      accountId = c.body.id;
      // Sin credenciales no se activa
      expect((await as(admin).post(`/api/v1/channel-accounts/${accountId}/activate`)).status).toBe(400);
      for (const [purpose, env] of [['API_TOKEN', 'WA_STUB_TOKEN'], ['APP_SECRET', 'WA_STUB_APP_SECRET'], ['VERIFY_TOKEN', 'WA_STUB_VERIFY']]) {
        const r = await as(admin).post(`/api/v1/channel-accounts/${accountId}/secret-refs`, { purpose, ref: `env://${env}` });
        expect(r.body.resolvable).toBe(true);
      }
      const t = await as(admin).post(`/api/v1/channel-accounts/${accountId}/test`);
      expect(t.body.providerConnectivity).toBe('VERIFICADO');
      expect(t.body.providerConnectivityNote).toMatch(/^SIMULADO/);
      expect(JSON.stringify(t.body)).not.toContain('token-sintetico-stub');
      expect((await as(admin).post(`/api/v1/channel-accounts/${accountId}/activate`)).status).toBe(201);
    });

    it('verificación GET: token correcto devuelve challenge; incorrecto 401', async () => {
      const ok = await request(http()).get(`/webhooks/whatsapp/${accountId}`).query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-sintetico-stub', 'hub.challenge': '987654' });
      expect(ok.status).toBe(200);
      expect(ok.text).toBe('987654');
      const bad = await request(http()).get(`/webhooks/whatsapp/${accountId}`).query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'x', 'hub.challenge': '1' });
      expect(bad.status).toBe(401);
    });

    it('webhook: válido persiste antes del ACK; inválido, alterado, replay y otro número', async () => {
      const body = inbound(`wamid.IN.${run}`, 'Hola, necesito ayuda con mi factura');
      const ok = await signed(body);
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ messages: 1, duplicates: 0 });
      // Firma con otro secreto
      expect((await signed(body, 'otro-secreto')).status).toBe(401);
      // Cuerpo alterado tras firmar
      const raw = JSON.stringify(body);
      const sig = 'sha256=' + createHmac('sha256', APP_SECRET).update(raw).digest('hex');
      const tampered = await request(http()).post(`/webhooks/whatsapp/${accountId}`).set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', sig).send(raw.replace('factura', 'factura!!'));
      expect(tampered.status).toBe(401);
      // Sin firma
      expect((await request(http()).post(`/webhooks/whatsapp/${accountId}`).send(body)).status).toBe(401);
      // Replay exacto: deduplicado (efecto único)
      const replay = await signed(body);
      expect(replay.body).toMatchObject({ messages: 0, duplicates: 1 });
      // Cambio de otro phone_number_id de la WABA: no se mezcla
      const other = await signed(inbound(`wamid.OTHER.${run}`, 'x', '999999999999'));
      expect(other.body).toMatchObject({ messages: 0, ignored: 1 });
      const ev = await q<{ normalized_envelope: { conversationId: string; contractVersion: string } }>(
        `SELECT normalized_envelope FROM channel.provider_webhook_events WHERE channel_account_id = $1 AND provider_event_id = $2`, [accountId, `wamid.IN.${run}`]);
      expect(ev).toHaveLength(1);
      expect(ev[0].normalized_envelope.contractVersion).toBe('channel-canonical-v1');
      conversationId = ev[0].normalized_envelope.conversationId;
    });

    it('envío dentro de la ventana → worker → stub; estados fuera de orden y FAILED tardío', async () => {
      const r = await reply(conversationId, 'Con gusto le ayudamos con su factura.');
      expect(r.body.delivery.status).toBe('QUEUED');
      const before = stub.sent.length;
      const res = await deliveries.runOnce();
      expect(res.sent).toBeGreaterThanOrEqual(1);
      expect(stub.sent.length).toBe(before + 1);
      const sentReq = stub.sent[stub.sent.length - 1];
      expect(sentReq.body).toMatchObject({ messaging_product: 'whatsapp', to: waFrom, type: 'text' });
      const d = await delivery(r.body.id);
      expect(d.status).toBe('SENT');
      expect(d.provider_message_id).toMatch(/^wamid\.STUB\./);
      // READ antes que DELIVERED (fuera de orden), luego FAILED tardío, luego replay de READ
      expect((await signed(statusEvt(d.provider_message_id!, 'read'))).body.statusesApplied).toBe(1);
      expect((await signed(statusEvt(d.provider_message_id!, 'delivered'))).body.statusesIgnored).toBe(1);
      expect((await signed(statusEvt(d.provider_message_id!, 'failed', { errors: [{ code: 131026, title: 'Undeliverable' }] }))).body.statusesIgnored).toBe(1);
      expect((await signed(statusEvt(d.provider_message_id!, 'read'))).body.statusesIgnored).toBe(1);
      expect((await delivery(r.body.id)).status).toBe('READ');
      const evs = await q(`SELECT status, applied, ignored_reason FROM channel.delivery_status_events WHERE provider_message_id = $1 ORDER BY created_at`, [d.provider_message_id]);
      expect(evs).toEqual([
        expect.objectContaining({ status: 'READ', applied: true }),
        expect.objectContaining({ status: 'DELIVERED', applied: false, ignored_reason: 'OUT_OF_ORDER_OR_DUPLICATE' }),
        expect.objectContaining({ status: 'FAILED', applied: false, ignored_reason: 'FAILED_AFTER_DELIVERED_IGNORED' }),
      ]);
    });

    it('rate limit del proveedor (429) → reintento con backoff; luego éxito', async () => {
      const r = await reply(conversationId, 'Mensaje con límite del proveedor');
      stub.sendQueue.push({ status: 429, body: { error: { code: 130429, message: 'Rate limit hit' } }, headers: { 'retry-after': '0' } });
      await deliveries.runOnce();
      let d = await delivery(r.body.id);
      expect(d).toMatchObject({ status: 'QUEUED', attempts: 1, last_error_code: 'RATE_LIMITED' });
      const att = await q(`SELECT delivery_status, http_status_code FROM channel.channel_delivery_attempts WHERE idempotency_key = $1`, [`msg:${r.body.id}`]);
      expect(att[0]).toMatchObject({ delivery_status: 'RATE_LIMITED', http_status_code: 429 });
      await makeDue(d.id);
      await deliveries.runOnce();
      d = await delivery(r.body.id);
      expect(d).toMatchObject({ status: 'SENT', attempts: 2 });
    });

    it('token vencido → FAILED permanente (sin reintentos)', async () => {
      const r = await reply(conversationId, 'Mensaje con token vencido');
      stub.sendQueue.push({ status: 401, body: { error: { code: 190, message: 'Error validating access token: Session has expired' } } });
      await deliveries.runOnce();
      expect(await delivery(r.body.id)).toMatchObject({ status: 'FAILED', attempts: 1, last_error_code: 'AUTH_TOKEN_INVALID_OR_EXPIRED' });
    });

    it('proveedor caído (503) agota intentos → DLQ; reintento manual auditado → QUEUED', async () => {
      const r = await reply(conversationId, 'Mensaje con proveedor caído');
      let d = await delivery(r.body.id);
      await q(`UPDATE channel.outbound_deliveries SET max_attempts = 2 WHERE id = $1`, [d.id]);
      stub.sendQueue.push({ status: 503, body: { error: { code: 2, message: 'Service temporarily unavailable' } } });
      await deliveries.runOnce();
      expect((await delivery(r.body.id)).status).toBe('QUEUED');
      await makeDue(d.id);
      stub.sendQueue.push({ status: 503, body: { error: { code: 2, message: 'Service temporarily unavailable' } } });
      await deliveries.runOnce();
      d = await delivery(r.body.id);
      expect(d).toMatchObject({ status: 'DLQ', attempts: 2, last_error_code: 'PROVIDER_UNAVAILABLE' });
      const retry = await as(admin).post(`/api/v1/channel-deliveries/${d.id}/retry`, {});
      expect(retry.body).toMatchObject({ status: 'QUEUED', previousStatus: 'DLQ' });
      await deliveries.runOnce();
      expect((await delivery(r.body.id)).status).toBe('SENT');
    });

    it('timeout ambiguo → UNCONFIRMED (sin reenvío a ciegas); reintento exige aceptar riesgo de duplicado', async () => {
      const r = await reply(conversationId, 'Mensaje con timeout');
      stub.sendQueue.push({ status: 200, body: { messages: [{ id: 'wamid.TARDE' }] }, delayMs: 1500 });
      await deliveries.runOnce();
      const d = await delivery(r.body.id);
      expect(d).toMatchObject({ status: 'UNCONFIRMED', last_error_code: 'TIMEOUT' });
      expect((await as(admin).post(`/api/v1/channel-deliveries/${d.id}/retry`, {})).status).toBe(400);
      expect((await as(admin).post(`/api/v1/channel-deliveries/${d.id}/retry`, { acceptDuplicateRisk: true })).body.status).toBe('QUEUED');
      await deliveries.runOnce();
      expect((await delivery(r.body.id)).status).toBe('SENT');
    });

    it('reconciliación: candado SENDING vencido → UNCONFIRMED y reporte', async () => {
      const r = await reply(conversationId, 'Mensaje que quedará colgado');
      const d = await delivery(r.body.id);
      await q(`UPDATE channel.outbound_deliveries SET status = 'SENDING', locked_until = now() - interval '1 minute' WHERE id = $1`, [d.id]);
      const rec = await as(admin).post('/api/v1/channel-deliveries/reconcile');
      expect(rec.body.markedUnconfirmed).toBeGreaterThanOrEqual(1);
      expect((await delivery(r.body.id)).status).toBe('UNCONFIRMED');
      const list = await as(admin).get(`/api/v1/channel-deliveries?status=UNCONFIRMED&channelAccountId=${accountId}`);
      expect(JSON.stringify(list.body)).not.toContain(waFrom);
    });

    it('rate limit propio en base de datos: sin cupo no se llama al proveedor ni se consume intento', async () => {
      await q(`UPDATE channel.channel_accounts SET rate_limit_config = '{"perSecond":1,"perMinute":1}' WHERE id = $1`, [accountId]);
      const r = await reply(conversationId, 'Mensaje con cupo agotado');
      const before = stub.sent.length;
      await deliveries.runOnce();
      expect(stub.sent.length).toBe(before);
      expect(await delivery(r.body.id)).toMatchObject({ status: 'QUEUED', attempts: 0 });
      await q(`UPDATE channel.channel_accounts SET rate_limit_config = '{"perSecond":100,"perMinute":6000}' WHERE id = $1`, [accountId]);
      await makeDue((await delivery(r.body.id)).id);
      await deliveries.runOnce();
      expect((await delivery(r.body.id)).status).toBe('SENT');
    });

    it('ventana de 24 h, plantillas del proveedor, opt-in y opt-out por palabra clave', async () => {
      const age = () => q(`UPDATE conversation.messages SET sent_at = now() - interval '25 hours' WHERE conversation_id = $1 AND direction = 'INBOUND'`, [conversationId]);
      await age();
      const free = await reply(conversationId, 'Texto libre fuera de ventana');
      expect(free.body.delivery).toMatchObject({ status: 'BLOCKED', blockReason: 'WHATSAPP_OUTSIDE_SERVICE_WINDOW_TEMPLATE_REQUIRED' });
      const tpl = { template: { name: 'aviso_caso', language: 'es', parameters: ['RAD-123'] } };
      expect((await reply(conversationId, 'Plantilla aviso_caso', tpl)).body.delivery.blockReason).toBe('TEMPLATE_NOT_APPROVED');
      const sync = await as(admin).post(`/api/v1/channel-accounts/${accountId}/templates/sync`);
      expect(sync.body).toMatchObject({ synced: 2, approved: 1 });
      expect((await reply(conversationId, 'Plantilla rechazada', { template: { name: 'promo_rechazada', language: 'es', parameters: [] } })).body.delivery.blockReason).toBe('TEMPLATE_NOT_APPROVED');
      expect((await reply(conversationId, 'Plantilla aviso_caso', tpl)).body.delivery.blockReason).toBe('WHATSAPP_OPT_IN_REQUIRED');
      // El cliente escribe ALTA (opt-in) → consentimiento GRANTED; se envejece de nuevo la ventana
      await signed(inbound(`wamid.ALTA.${run}`, 'ALTA'));
      await age();
      const ok = await reply(conversationId, 'Plantilla aviso_caso', tpl);
      expect(ok.body.delivery.status).toBe('QUEUED');
      const tplRun = await deliveries.runOnce();
      const tplRow = await q(`SELECT status, attempts, next_attempt_at, block_reason FROM channel.outbound_deliveries WHERE message_id = $1`, [ok.body.id]);
      expect(tplRow[0].status, JSON.stringify({ tplRun, tplRow })).toBe('SENT');
      expect(stub.sent[stub.sent.length - 1].body).toMatchObject({ type: 'template', template: { name: 'aviso_caso', language: { code: 'es' } } });
      // STOP → REVOKED: todo envío queda bloqueado (sin mensaje automático de confirmación)
      const sentBefore = stub.sent.length;
      await signed(inbound(`wamid.STOP.${run}`, 'STOP'));
      expect((await reply(conversationId, 'Después de la baja')).body.delivery.blockReason).toBe('CONTACT_OPTED_OUT');
      await deliveries.runOnce();
      expect(stub.sent.length).toBe(sentBefore);
      const consents = await q(`SELECT status, capture_source FROM crm.consent_records WHERE consent_purpose = 'WHATSAPP_MESSAGING' AND capture_source = 'CHANNEL_KEYWORD' AND evidence_ref IN (
        SELECT 'conversation.messages:' || id FROM conversation.messages WHERE conversation_id = $1) ORDER BY created_at`, [conversationId]);
      expect(consents.map((c) => c.status)).toEqual(['GRANTED', 'REVOKED']);
    });

    it('métricas por proveedor y canal', async () => {
      const m = await as(admin).get('/api/v1/channel-metrics');
      const row = (m.body.items as Array<Record<string, unknown>>).find((x) => x.channel_account_id === accountId)!;
      expect(row.inbound_24h).toBeGreaterThanOrEqual(3);
      expect(row.provider_rate_limited_24h).toBeGreaterThanOrEqual(1);
      expect(Object.keys(row.outbound_by_status_24h as object)).toEqual(expect.arrayContaining(['SENT', 'FAILED', 'BLOCKED']));
    });
  });

  // ------------------------------------------------------------------- correo (GreenMail) ----
  describe('correo SMTP/IMAP contra servidor local desechable (GreenMail)', () => {
    let accountId = '';
    let poller: EmailPoller;
    let conversationId = '';
    const customer = nodemailer.createTransport({ host: '127.0.0.1', port: GM_SMTP, secure: false, auth: { user: 'cliente@externo.test', pass: 'clave-cliente-sintetica' } });
    // Dirección única por ejecución: la identidad del contacto (y su consentimiento) no se arrastra entre corridas.
    // GreenMail crea el buzón al recibir; su usuario y contraseña son la propia dirección (servidor de prueba).
    const CUSTOMER = `cliente-${run}@externo.test`;
    const firstId = `<c1-${run}@externo.test>`;
    const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';
    const convOf = async (messageId: string) => (await q<{ c: string }>(
      `SELECT normalized_envelope->>'conversationId' AS c FROM channel.provider_webhook_events WHERE channel_account_id = $1 AND provider_event_id = $2`, [accountId, messageId]))[0]?.c;

    it('crea la cuenta, la prueba SMTP+IMAP es real y activa; primer sondeo fija el cursor sin ingerir histórico', async () => {
      process.env.EMAIL_TEST_SMTP = 'clave-soporte-sintetica';
      process.env.EMAIL_TEST_IMAP = 'clave-soporte-sintetica';
      const c = await as(admin).post('/api/v1/channel-accounts', {
        channelType: 'EMAIL', adapterKind: 'SMTP_IMAP', integrationMode: 'LOCAL_SANDBOX', accountName: 'Soporte correo sintético', externalAccountId: `mail-${run}`,
        config: { smtp: { host: '127.0.0.1', port: GM_SMTP, secure: false }, imap: { host: '127.0.0.1', port: GM_IMAP, secure: false },
          username: 'soporte@omni.test', fromAddress: 'soporte@omni.test', fromName: 'Soporte Sintético', mailbox: 'INBOX', messageIdDomain: 'omni.test' },
      });
      expect(c.status).toBe(201);
      accountId = c.body.id;
      await as(admin).post(`/api/v1/channel-accounts/${accountId}/secret-refs`, { purpose: 'SMTP_AUTH', ref: 'env://EMAIL_TEST_SMTP' });
      await as(admin).post(`/api/v1/channel-accounts/${accountId}/secret-refs`, { purpose: 'IMAP_AUTH', ref: 'env://EMAIL_TEST_IMAP' });
      const act = await as(admin).post(`/api/v1/channel-accounts/${accountId}/activate`);
      expect(act.status).toBe(201);
      expect(act.body.test.providerConnectivity).toBe('VERIFICADO');
      poller = new EmailPoller(workerDb, quiet, new ClamdScanner('127.0.0.1', Number(process.env.CLAMAV_TEST_PORT ?? 3310), 20_000));
      expect(await poller.pollAccount(TENANT, accountId)).toEqual({ ingested: 0, bounces: 0, ignored: 0 });
    });

    it('correo entrante con adjuntos: limpio CLEAN, EICAR INFECTED (antivirus real), hilo por Message-ID', async () => {
      await customer.sendMail({
        from: `Cliente Sintético <${CUSTOMER}>`, to: 'soporte@omni.test', subject: 'Reclamo sintético', messageId: firstId,
        text: 'Buenas tardes, mi pedido llegó incompleto.',
        attachments: [{ filename: 'nota.txt', content: 'adjunto limpio sintético' }, { filename: 'eicar.txt', content: EICAR }],
      });
      const r = await poller.pollAccount(TENANT, accountId);
      expect(r.ingested).toBe(1);
      conversationId = await convOf(firstId);
      expect(conversationId).toBeTruthy();
      const att = await q<{ file_name: string; av_scan_status: string; storage_uri: string }>(
        `SELECT a.file_name, a.av_scan_status, a.storage_uri FROM conversation.message_attachments a JOIN conversation.messages m ON m.id = a.message_id
          WHERE m.conversation_id = $1 ORDER BY a.file_name`, [conversationId]);
      expect(att.map((a) => [a.file_name, a.av_scan_status])).toEqual([['eicar.txt', 'INFECTED'], ['nota.txt', 'CLEAN']]);
      expect(att[0].storage_uri).toMatch(/^imap:\/\//);
      // Re-sondeo: el cursor no vuelve a ingerir
      expect((await poller.pollAccount(TENANT, accountId)).ingested).toBe(0);
    });

    it('respuesta del asesor por SMTP con In-Reply-To/References y Message-ID estable; la respuesta del cliente vuelve al mismo hilo', async () => {
      const r = await reply(conversationId, 'Lamentamos lo ocurrido; revisaremos su pedido.');
      expect(r.body.delivery.status).toBe('QUEUED');
      await deliveries.runOnce();
      const d = (await q<{ id: string; status: string; provider_message_id: string }>(`SELECT id, status, provider_message_id FROM channel.outbound_deliveries WHERE message_id = $1`, [r.body.id]))[0];
      expect(d.status).toBe('SENT');
      expect(d.provider_message_id).toBe(`<od-${d.id}@omni.test>`);
      // El cliente lo recibe en su buzón (IMAP real) con el hilo correcto
      const cfg = readEmailConfig({ smtp: { host: '127.0.0.1', port: GM_SMTP }, imap: { host: '127.0.0.1', port: GM_IMAP }, username: CUSTOMER, fromAddress: CUSTOMER }, false);
      if (!cfg.ok) throw new Error(cfg.reason);
      const box = await fetchNewEmails(cfg.cfg, CUSTOMER, { uidValidity: null, lastUid: 0 }, 500, 'ALL');
      const got = box.items.map((i) => i.source.toString('utf8')).find((s) => s.includes(`od-${d.id}@omni.test`));
      expect(got).toBeTruthy();
      const parsed = await simpleParser(Buffer.from(got!));
      expect(parsed.inReplyTo).toBe(firstId);
      expect(parsed.subject).toBe('Re: Reclamo sintético');
      expect(parsed.messageId).toBe(d.provider_message_id);
      // El cliente responde citando nuestro Message-ID
      const replyId = `<c2-${run}@externo.test>`;
      await customer.sendMail({ from: CUSTOMER, to: 'soporte@omni.test', subject: 'Re: Reclamo sintético', messageId: replyId,
        inReplyTo: d.provider_message_id, references: [firstId, d.provider_message_id], text: 'Gracias, quedo atento.' });
      await poller.pollAccount(TENANT, accountId);
      expect(await convOf(replyId)).toBe(conversationId);
    });

    it('rebote (DSN) con nuestro Message-ID marca la entrega FAILED/BOUNCED', async () => {
      const r = await reply(conversationId, 'Mensaje que rebotará');
      await deliveries.runOnce();
      const d = (await q<{ id: string; provider_message_id: string }>(`SELECT id, provider_message_id FROM channel.outbound_deliveries WHERE message_id = $1`, [r.body.id]))[0];
      const dsn = [
        'From: MAILER-DAEMON@omni.test', 'To: soporte@omni.test', 'Subject: Undelivered Mail Returned to Sender', `Message-ID: <dsn-${run}@omni.test>`,
        'MIME-Version: 1.0', 'Content-Type: multipart/report; report-type=delivery-status; boundary="bnd"', '',
        '--bnd', 'Content-Type: text/plain', '', 'No se pudo entregar.', '--bnd', 'Content-Type: message/delivery-status', '',
        'Reporting-MTA: dns; omni.test', '', `Final-Recipient: rfc822; ${CUSTOMER}`, 'Action: failed', 'Status: 5.1.1',
        'Diagnostic-Code: smtp; 550 5.1.1 buzon inexistente (sintetico)', '--bnd', 'Content-Type: text/rfc822-headers', '',
        `Message-ID: ${d.provider_message_id}`, '--bnd--', '',
      ].join('\r\n');
      const mta = nodemailer.createTransport({ host: '127.0.0.1', port: GM_SMTP, secure: false });
      await mta.sendMail({ envelope: { from: 'mailer-daemon@omni.test', to: 'soporte@omni.test' }, raw: dsn });
      const res = await poller.pollAccount(TENANT, accountId);
      expect(res.bounces).toBe(1);
      const st = (await q<{ status: string; last_error_code: string }>(`SELECT status, last_error_code FROM channel.outbound_deliveries WHERE id = $1`, [d.id]))[0];
      expect(st).toMatchObject({ status: 'FAILED', last_error_code: 'BOUNCED' });
      const mds = await q(`SELECT status FROM conversation.message_delivery_statuses WHERE message_id = $1 ORDER BY created_at`, [r.body.id]);
      expect(mds.map((x) => x.status)).toEqual(['SENT', 'BOUNCED']);
    });

    it('baja por correo ("baja") → EMAIL_MESSAGING REVOKED y envío bloqueado', async () => {
      await customer.sendMail({ from: CUSTOMER, to: 'soporte@omni.test', subject: 'Re: Reclamo sintético', messageId: `<c3-${run}@externo.test>`,
        references: [firstId], text: 'baja' });
      await poller.pollAccount(TENANT, accountId);
      const r = await reply(conversationId, 'Después de la baja por correo');
      expect(r.body.delivery).toMatchObject({ status: 'BLOCKED', blockReason: 'CONTACT_OPTED_OUT' });
    });
  });
});
