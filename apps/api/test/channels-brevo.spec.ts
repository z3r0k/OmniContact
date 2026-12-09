import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import nodemailer from 'nodemailer';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OutboundDeliveryWorker } from '../src/channels/delivery-worker';
import { EmailPoller } from '../src/channels/email-poller';
import { createConfiguredApp } from '../src/main';
import type { MessagingLogger } from '../src/messaging/log';
import { WorkerDb } from '../src/messaging/worker-db';
import { adminTokens, login } from './helpers/auth';

/**
 * Fase 8 (ampliación) — Adaptador BREVO_API contra un STUB HTTP LOCAL identificado como SIMULADO
 * (127.0.0.1). No es Brevo: valida el contrato documentado (POST /v3/smtp/email con `api-key`,
 * GET /v3/account, webhook transaccional) y el comportamiento de la plataforma (estados monótonos,
 * reintentos, UNCONFIRMED, bajas). La entrada opcional por IMAP usa GreenMail local (53025/53143).
 * La prueba contra la API real de Brevo queda pendiente de la clave rotada, remitente verificado y
 * destinatarios autorizados. Datos sintéticos; nada sale de la máquina.
 */
const TENANT = '11111111-1111-1111-1111-111111111111';
const GM_SMTP = 53025;
const GM_IMAP = 53143;
const API_KEY = 'xkeysib-clave-sintetica-stub';
const HOOK_TOKEN = 'token-webhook-sintetico-stub';
const quiet: MessagingLogger = { log: () => undefined };
const run = `${Date.now()}`;

type StubReply = { status: number; body: unknown; delayMs?: number; headers?: Record<string, string> };
const stub = {
  server: null as Server | null,
  url: '',
  sendQueue: [] as StubReply[],
  sent: [] as Array<{ headers: IncomingMessage['headers']; body: Record<string, unknown> }>,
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
      if (req.headers['api-key'] !== API_KEY) return reply({ status: 401, body: { code: 'unauthorized', message: 'Key not found' } });
      if (req.method === 'GET' && req.url === '/v3/account') {
        return reply({ status: 200, body: { organization_id: 'org-sintetica', email: 'titular@omni.test', plan: [{ type: 'free', credits: 300, creditsType: 'sendLimit' }], relay: { enabled: true, data: {} } } });
      }
      if (req.method === 'POST' && req.url === '/v3/smtp/email') {
        stub.sent.push({ headers: req.headers, body: JSON.parse(raw) });
        return reply(stub.sendQueue.shift() ?? { status: 201, body: { messageId: `<${Date.now()}.${randomUUID()}@smtp-relay.stub.test>` } });
      }
      reply({ status: 404, body: { code: 'document_not_found', message: 'not found' } });
    });
  });
  return new Promise((r) => stub.server!.listen(0, '127.0.0.1', () => { stub.url = `http://127.0.0.1:${(stub.server!.address() as AddressInfo).port}`; r(); }));
}

describe('Fase 8 — Brevo API transaccional contra stub local SIMULADO', () => {
  let app: INestApplication;
  let admin = '';
  let sup = '';
  let workerDb: WorkerDb;
  let deliveries: OutboundDeliveryWorker;
  let poller: EmailPoller;
  let accountId = '';
  let conversationId = '';
  const http = () => app.getHttpServer();
  const as = (token: string) => ({
    post: (u: string, b?: object) => request(http()).post(u).set('Authorization', `Bearer ${token}`).send(b ?? {}),
  });
  const q = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    workerDb.withTenantTx(TENANT, 'test-brevo', async (c) => (await c.query(sql, params)).rows as T[]);
  const reply = (cid: string, bodyText: string) => as(sup).post(`/api/v1/conversations/${cid}/messages`, { bodyText });
  const delivery = async (messageId: string) =>
    (await q<{ id: string; status: string; attempts: number; last_error_code: string | null; provider_message_id: string | null; block_reason: string | null; next_attempt_at: Date }>(
      `SELECT id, status, attempts, last_error_code, provider_message_id, block_reason, next_attempt_at FROM channel.outbound_deliveries WHERE message_id = $1`, [messageId]))[0];
  const makeDue = (id: string) => q(`UPDATE channel.outbound_deliveries SET next_attempt_at = now() WHERE id = $1`, [id]);
  const hook = (body: unknown, token: string | null = HOOK_TOKEN, id = accountId) => {
    const r = request(http()).post(`/webhooks/brevo/${id}`).set('Content-Type', 'application/json');
    if (token !== null) r.set('X-Omnicontact-Webhook-Token', token);
    return r.send(JSON.stringify(body));
  };
  const evt = (event: string, messageId: string, extra: object = {}) => ({
    event, email: 'cliente@externo.test', id: 1, date: '2026-12-07 12:00:00', ts: Math.floor(Date.now() / 1000),
    'message-id': messageId, ts_event: Math.floor(Date.now() / 1000), ts_epoch: Date.now(), subject: 'Re: asunto', tags: ['omnicontact'], ...extra,
  });

  // Buzón de entrada único por ejecución (GreenMail lo crea al recibir; usuario y clave = la dirección)
  const INBOX = `brevo-${run}@omni.test`;
  const CUSTOMER = `cliente-brevo-${run}@externo.test`;
  const firstId = `<cb1-${run}@externo.test>`;
  const customer = nodemailer.createTransport({ host: '127.0.0.1', port: GM_SMTP, secure: false, auth: { user: 'cliente@externo.test', pass: 'clave-cliente-sintetica' } });

  beforeAll(async () => {
    await startStub();
    app = await createConfiguredApp();
    await app.init();
    admin = adminTokens().acmeAdmin;
    sup = (await login(app.getHttpServer(), 'supervisor@acmefin.co', 'acme-fin-co')).body.accessToken;
    workerDb = new WorkerDb();
    deliveries = new OutboundDeliveryWorker(workerDb, quiet, { rand: () => 0 });
    poller = new EmailPoller(workerDb, quiet, null);
  });

  afterAll(async () => {
    await workerDb?.close();
    await app?.close();
    stub.server?.close();
  });

  it('alta: modo coherente con la URL (API real ⇒ PROVIDER_SANDBOX; stub ⇒ LOCAL_SANDBOX) y anti-SSRF', async () => {
    const base = { channelType: 'EMAIL', adapterKind: 'BREVO_API', accountName: 'Brevo sintético' };
    const cfg = { fromAddress: 'soporte@omni.test', fromName: 'Soporte Sintético' };
    expect((await as(admin).post('/api/v1/channel-accounts', { ...base, integrationMode: 'LOCAL_SANDBOX', externalAccountId: `b0-${run}`, config: cfg })).status).toBe(400);
    expect((await as(admin).post('/api/v1/channel-accounts', { ...base, integrationMode: 'PROVIDER_SANDBOX', externalAccountId: `b1-${run}`, config: { ...cfg, apiBaseUrl: stub.url } })).status).toBe(400);
    expect((await as(admin).post('/api/v1/channel-accounts', { ...base, integrationMode: 'LOCAL_SANDBOX', externalAccountId: `b2-${run}`, config: { ...cfg, apiBaseUrl: 'http://169.254.169.254' } })).status).toBe(400);
    expect((await as(admin).post('/api/v1/channel-accounts', { ...base, integrationMode: 'PROVIDER_SANDBOX', externalAccountId: `b3-${run}`, config: { ...cfg, apiBaseUrl: 'https://api.brevo.com.evil.test' } })).status).toBe(400);
    expect((await as(admin).post('/api/v1/channel-accounts', { ...base, integrationMode: 'PROVIDER_SANDBOX', externalAccountId: `b4-${run}`, config: { fromAddress: 'no-es-correo' } })).status).toBe(400);
    expect((await as(admin).post('/api/v1/channel-accounts', { channelType: 'WHATSAPP', adapterKind: 'BREVO_API', integrationMode: 'LOCAL_SANDBOX', accountName: 'Mal canal', externalAccountId: `b5-${run}`, config: { ...cfg, apiBaseUrl: stub.url } })).status).toBe(400);
  });

  it('clave inválida: la prueba de conexión falla y la cuenta NO se activa', async () => {
    process.env.BREVO_TEST_BAD_KEY = 'xkeysib-clave-incorrecta';
    process.env.BREVO_TEST_HOOK = HOOK_TOKEN;
    const c = await as(admin).post('/api/v1/channel-accounts', {
      channelType: 'EMAIL', adapterKind: 'BREVO_API', integrationMode: 'LOCAL_SANDBOX', accountName: 'Brevo clave mala', externalAccountId: `bad-${run}`,
      config: { apiBaseUrl: stub.url, fromAddress: 'soporte@omni.test' },
    });
    expect(c.status).toBe(201);
    await as(admin).post(`/api/v1/channel-accounts/${c.body.id}/secret-refs`, { purpose: 'API_TOKEN', ref: 'env://BREVO_TEST_BAD_KEY' });
    await as(admin).post(`/api/v1/channel-accounts/${c.body.id}/secret-refs`, { purpose: 'VERIFY_TOKEN', ref: 'env://BREVO_TEST_HOOK' });
    const t = await as(admin).post(`/api/v1/channel-accounts/${c.body.id}/test`);
    expect(t.body).toMatchObject({ connectionOk: false, providerConnectivity: 'FALLIDO' });
    expect(JSON.stringify(t.body)).not.toContain('xkeysib-clave-incorrecta');
    expect((await as(admin).post(`/api/v1/channel-accounts/${c.body.id}/activate`)).status).toBe(400);
  });

  it('crea, prueba (GET /v3/account + IMAP, marcado SIMULADO) y activa; sin exponer la clave', async () => {
    // Crea el buzón en GreenMail (primer correo) antes de la prueba de login IMAP
    await customer.sendMail({ from: 'cliente@externo.test', to: INBOX, subject: 'histórico', text: 'correo previo que no debe ingerirse' });
    process.env.BREVO_TEST_KEY = API_KEY;
    process.env.BREVO_TEST_IMAP = INBOX;
    const c = await as(admin).post('/api/v1/channel-accounts', {
      channelType: 'EMAIL', adapterKind: 'BREVO_API', integrationMode: 'LOCAL_SANDBOX', accountName: 'Brevo sintético', externalAccountId: `brevo-${run}`,
      rateLimit: { perSecond: 100, perMinute: 6000 },
      config: { apiBaseUrl: stub.url, fromAddress: INBOX, fromName: 'Soporte Brevo Sintético', timeoutMs: 400,
        imap: { host: '127.0.0.1', port: GM_IMAP, secure: false }, username: INBOX, mailbox: 'INBOX' },
    });
    expect(c.status).toBe(201);
    accountId = c.body.id;
    for (const [purpose, ref] of [['API_TOKEN', 'env://BREVO_TEST_KEY'], ['VERIFY_TOKEN', 'env://BREVO_TEST_HOOK'], ['IMAP_AUTH', 'env://BREVO_TEST_IMAP']]) {
      expect((await as(admin).post(`/api/v1/channel-accounts/${accountId}/secret-refs`, { purpose, ref })).status).toBe(201);
    }
    const act = await as(admin).post(`/api/v1/channel-accounts/${accountId}/activate`);
    expect(act.status).toBe(201);
    expect(act.body.test.providerConnectivity).toBe('VERIFICADO');
    expect(act.body.test.providerConnectivityNote).toMatch(/^SIMULADO \(stub local/);
    expect(act.body.test.providerConnectivityNote).toContain('debe estar verificado en Brevo');
    // Ni la clave ni el correo del titular de la cuenta de Brevo salen en la respuesta
    expect(JSON.stringify(act.body)).not.toContain(API_KEY);
    expect(JSON.stringify(act.body)).not.toContain('titular@omni.test');
    // Primer sondeo: fija el cursor sin ingerir el histórico
    expect(await poller.pollAccount(TENANT, accountId)).toEqual({ ingested: 0, bounces: 0, ignored: 0 });
    const polled = await workerDb.query<{ channel_account_id: string }>('SELECT * FROM channel.email_poll_accounts()');
    expect(polled.rows.map((r) => r.channel_account_id)).toContain(accountId);
  });

  it('entrada por IMAP → conversación; respuesta del asesor → API de Brevo con hilo, idempotencia y messageId normalizado', async () => {
    await customer.sendMail({ from: `Cliente Brevo <${CUSTOMER}>`, to: INBOX, subject: 'Consulta sintética', messageId: firstId, text: 'Hola, ¿cuál es el estado de mi pedido?' });
    expect((await poller.pollAccount(TENANT, accountId)).ingested).toBe(1);
    conversationId = (await q<{ c: string }>(
      `SELECT normalized_envelope->>'conversationId' AS c FROM channel.provider_webhook_events WHERE channel_account_id = $1 AND provider_event_id = $2`, [accountId, firstId]))[0].c;
    expect(conversationId).toBeTruthy();

    const r = await reply(conversationId, 'Su pedido está en camino. <b>no es HTML</b>');
    expect(r.body.delivery.status).toBe('QUEUED');
    const before = stub.sent.length;
    await deliveries.runOnce();
    const d = await delivery(r.body.id);
    expect(d.status).toBe('SENT');
    expect(d.provider_message_id).toMatch(/^[^<>]+@smtp-relay\.stub\.test$/);
    const sent = stub.sent[before];
    expect(sent.headers['api-key']).toBe(API_KEY);
    expect(sent.body).toMatchObject({
      sender: { email: INBOX, name: 'Soporte Brevo Sintético' },
      to: [{ email: CUSTOMER }],
      subject: 'Re: Consulta sintética',
      textContent: 'Su pedido está en camino. <b>no es HTML</b>',
      headers: { IdempotencyKey: `msg:${r.body.id}`, 'In-Reply-To': firstId },
    });
    // El texto del asesor se escapa en htmlContent (sin inyección de HTML)
    expect(String(sent.body.htmlContent)).toContain('&lt;b&gt;no es HTML&lt;/b&gt;');
  });

  it('webhook: sin token o con token incorrecto 401; cuenta de otro adaptador 401; JSON inválido 400', async () => {
    expect((await hook(evt('delivered', 'x@y'), null)).status).toBe(401);
    expect((await hook(evt('delivered', 'x@y'), 'token-incorrecto')).status).toBe(401);
    expect((await hook(evt('delivered', 'x@y'), HOOK_TOKEN, randomUUID())).status).toBe(401);
    const bad = await request(http()).post(`/webhooks/brevo/${accountId}`).set('Content-Type', 'text/plain').set('X-Omnicontact-Webhook-Token', HOOK_TOKEN).send('{no-json');
    expect([400, 401]).toContain(bad.status);
  });

  it('estados monótonos en lote: request → delivered → unique_opened (READ); hard_bounce tardío ignorado; duplicado ignorado', async () => {
    const r = await reply(conversationId, 'Mensaje con estados');
    await deliveries.runOnce();
    const d = await delivery(r.body.id);
    const mid = d.provider_message_id!;
    // Brevo puede entregar en desorden y en lote (batched); message-id sin ángulos
    const res = await hook([evt('delivered', mid), evt('request', mid), evt('unique_opened', mid), evt('proxy_open', mid), evt('soft_bounce', mid, { reason: 'mailbox full' })]);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ received: true, statusesApplied: 2, ignored: 2 });
    expect((await delivery(r.body.id)).status).toBe('READ');
    const late = await hook(evt('hard_bounce', mid, { reason: 'user unknown' }));
    expect(late.body).toMatchObject({ statusesApplied: 0, statusesIgnored: 1 });
    expect((await delivery(r.body.id)).status).toBe('READ');
    const dup = await hook(evt('delivered', mid));
    expect(dup.body).toMatchObject({ statusesApplied: 0, statusesIgnored: 1 });
    const evs = await q<{ status: string; applied: boolean; ignored_reason: string | null }>(
      `SELECT status, applied, ignored_reason FROM channel.delivery_status_events WHERE delivery_id = $1 ORDER BY created_at, status`, [d.id]);
    expect(evs).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'FAILED', applied: false, ignored_reason: 'FAILED_AFTER_DELIVERED_IGNORED' }),
    ]));
  });

  it('hard_bounce antes de la entrega → FAILED/BOUNCED con motivo', async () => {
    const r = await reply(conversationId, 'Mensaje que rebotará');
    await deliveries.runOnce();
    const mid = (await delivery(r.body.id)).provider_message_id!;
    await hook(evt('hard_bounce', `<${mid}>`, { reason: '550 user unknown' }));
    expect(await delivery(r.body.id)).toMatchObject({ status: 'FAILED', last_error_code: 'BOUNCED' });
  });

  it('429 con x-sib-ratelimit-reset → QUEUED respetando la espera; luego éxito', async () => {
    const r = await reply(conversationId, 'Mensaje con límite de Brevo');
    stub.sendQueue.push({ status: 429, body: { code: 'too_many_requests', message: 'Too Many Requests' }, headers: { 'x-sib-ratelimit-reset': '30' } });
    const t0 = Date.now();
    await deliveries.runOnce();
    let d = await delivery(r.body.id);
    expect(d).toMatchObject({ status: 'QUEUED', attempts: 1, last_error_code: 'RATE_LIMITED' });
    expect(new Date(d.next_attempt_at).getTime() - t0).toBeGreaterThanOrEqual(29_000);
    await makeDue(d.id);
    await deliveries.runOnce();
    d = await delivery(r.body.id);
    expect(d).toMatchObject({ status: 'SENT', attempts: 2 });
  });

  it('créditos insuficientes y clave revocada → FAILED permanentes (sin reintento)', async () => {
    const a = await reply(conversationId, 'Sin créditos');
    stub.sendQueue.push({ status: 400, body: { code: 'not_enough_credits', message: 'Not enough credits' } });
    await deliveries.runOnce();
    expect(await delivery(a.body.id)).toMatchObject({ status: 'FAILED', attempts: 1, last_error_code: 'BREVO_INSUFFICIENT_CREDITS' });
    const b = await reply(conversationId, 'Clave revocada');
    stub.sendQueue.push({ status: 401, body: { code: 'unauthorized', message: 'Key not found' } });
    await deliveries.runOnce();
    expect(await delivery(b.body.id)).toMatchObject({ status: 'FAILED', attempts: 1, last_error_code: 'AUTH_TOKEN_INVALID_OR_EXPIRED' });
  });

  it('timeout ambiguo → UNCONFIRMED (no se reenvía a ciegas)', async () => {
    const r = await reply(conversationId, 'Mensaje con timeout');
    stub.sendQueue.push({ status: 201, body: { messageId: '<tarde@smtp-relay.stub.test>' }, delayMs: 1500 });
    await deliveries.runOnce();
    const d = await delivery(r.body.id);
    expect(d).toMatchObject({ status: 'UNCONFIRMED', last_error_code: 'TIMEOUT' });
    expect((await as(admin).post(`/api/v1/channel-deliveries/${d.id}/retry`, {})).status).toBe(400);
  });

  it('queja de spam → EMAIL_MESSAGING REVOKED (idempotente) y el siguiente envío queda BLOCKED', async () => {
    const r = await reply(conversationId, 'Mensaje que el cliente marcará como spam');
    await deliveries.runOnce();
    const mid = (await delivery(r.body.id)).provider_message_id!;
    const s1 = await hook(evt('spam', mid));
    expect(s1.body).toMatchObject({ optOuts: 1 });
    expect((await hook(evt('spam', mid))).body).toMatchObject({ optOuts: 0 });
    const consent = await q<{ status: string; capture_source: string }>(
      `SELECT cr.status, cr.capture_source FROM crm.consent_records cr JOIN conversation.conversations c ON c.contact_id = cr.contact_id
        WHERE c.id = $1 AND cr.consent_purpose = 'EMAIL_MESSAGING' ORDER BY cr.created_at DESC LIMIT 1`, [conversationId]);
    expect(consent[0]).toMatchObject({ status: 'REVOKED', capture_source: 'PROVIDER_SPAM_COMPLAINT' });
    const after = await reply(conversationId, 'Esto ya no debe salir');
    expect(after.body.delivery).toMatchObject({ status: 'BLOCKED', blockReason: 'CONTACT_OPTED_OUT' });
    const audit = await q(`SELECT 1 FROM audit.audit_events WHERE action = 'CHANNEL_PROVIDER_OPT_OUT' AND resource_id = $1`, [accountId]);
    expect(audit.length).toBe(1);
  });

  it('cuenta pausada: el webhook responde 503 y no aplica estados', async () => {
    expect((await as(admin).post(`/api/v1/channel-accounts/${accountId}/pause`)).status).toBe(201);
    expect((await hook(evt('delivered', 'cualquiera@relay'))).status).toBe(503);
  });
});
