import { INestApplication } from '@nestjs/common';
import { connect as amqpConnect, type ChannelModel, type ConfirmChannel } from 'amqplib';
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import { PoolClient } from 'pg';
import { io, Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseService } from '../src/database/database.service';
import { createConfiguredApp } from '../src/main';
import { Broker, publishConfirmed, sendToQueueConfirmed } from '../src/messaging/broker';
import { assertProductionBrokerPolicy, backoffWithJitter, loadMessagingConfig, MessagingConfig, MessagingConfigError } from '../src/messaging/config';
import { ContractError, EventEnvelope, EXCHANGES, parseEnvelope, UNROUTED_QUEUE } from '../src/messaging/contracts';
import { classifyError, PermanentHandlerError } from '../src/messaging/errors';
import { EventConsumer, EventHandler } from '../src/messaging/event-consumer';
import { LogLevel, MessagingLogger } from '../src/messaging/log';
import { NotificationDispatcher } from '../src/messaging/notification-dispatcher';
import { OutboxPublisher, toEnvelope } from '../src/messaging/outbox-publisher';
import { dlqName, NOTIFICATIONS_CONSUMER } from '../src/messaging/topology';
import { HandlerTimeoutError, WorkerDb } from '../src/messaging/worker-db';
import { WorkerRuntime } from '../src/messaging/worker-runtime';
import { NotificationRealtimeBridge } from '../src/modules/notifications/notifications.module';
import { adminTokens, bearer, login } from './helpers/auth';
import { createUserWithPassword } from './helpers/users';

/**
 * Fase 2 — GAP-M26-003 / GAP-M25-001: Outbox, publicador con confirmaciones, Inbox,
 * reintentos con backoff, DLQ, reprocesamiento controlado y notificaciones internas.
 *
 * Usa PostgreSQL y RabbitMQ REALES (contenedores desechables). Requiere RABBITMQ_TEST_URL
 * (vitest.config la copia a RABBITMQ_URL; la de .env se ignora a propósito).
 * Las pruebas de caída del broker requieren además RABBITMQ_TEST_CONTAINER (nombre del contenedor).
 * Datos sintéticos: cada corrida crea sus propias personas, casos y eventos en Acme.
 */
const RABBIT = process.env.RABBITMQ_URL || undefined;
const RABBIT_CONTAINER = process.env.RABBITMQ_TEST_CONTAINER;
const SLUG = 'acme-fin-co';
const PWD = 'ClaveSegura2026!';
const run = Date.now().toString().slice(-7);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitUntil<T>(fn: () => Promise<T | null | undefined | false>, ms = 10_000, label = 'condición'): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > until) throw new Error(`Tiempo agotado esperando: ${label}`);
    await sleep(100);
  }
}

class MemoryLogger implements MessagingLogger {
  readonly entries: Array<{ level: LogLevel; event: string; fields: Record<string, unknown> }> = [];
  log(level: LogLevel, event: string, fields: Record<string, unknown> = {}) {
    this.entries.push({ level, event, fields });
  }
  count(event: string, where: Record<string, unknown> = {}) {
    return this.entries.filter((e) => e.event === event && Object.entries(where).every(([k, v]) => e.fields[k] === v)).length;
  }
}

describe('Fase 2 — utilidades puras (sin broker)', () => {
  it('MSG-U3: política de producción del broker — solo amqps://, sin credenciales de ejemplo ni localhost', () => {
    const good = 'amqps://svc-worker:Zq8vR2mL4xT9pW6kN3jH@mq.interno.ejemplo:5671/omnicontact';
    expect(() => assertProductionBrokerPolicy(good, 'production')).not.toThrow();
    const bad: Array<[string, RegExp]> = [
      ['amqp://svc-worker:Zq8vR2mL4xT9pW6kN3jH@mq.interno.ejemplo:5672/omnicontact', /amqps/],
      ['amqps://guest:guest@mq.interno.ejemplo:5671/omnicontact', /credenciales/],
      ['amqps://omnicontact_dev:Zq8vR2mL4xT9pW6kN3jH@mq.interno.ejemplo:5671/omnicontact', /credenciales/],
      ['amqps://svc-worker:corta@mq.interno.ejemplo:5671/omnicontact', /credenciales/],
      ['amqps://mq.interno.ejemplo:5671/omnicontact', /usuario y contraseña/],
      ['amqps://svc-worker:Zq8vR2mL4xT9pW6kN3jH@mq.interno.ejemplo:5671', /vhost/],
      ['amqps://svc-worker:Zq8vR2mL4xT9pW6kN3jH@localhost:5671/omnicontact', /localhost/],
    ];
    for (const [url, msg] of bad) {
      expect(() => assertProductionBrokerPolicy(url, 'production')).toThrow(msg);
      // El mensaje de error nunca contiene la contraseña
      try { assertProductionBrokerPolicy(url, 'production'); } catch (e) { expect((e as Error).message).not.toContain('Zq8vR2mL4xT9pW6kN3jH'); }
    }
    // Fuera de producción no se impone (desarrollo local con amqp://)
    expect(() => assertProductionBrokerPolicy('amqp://guest:guest@localhost:5672/', 'development')).not.toThrow();
    // Archivos TLS sin amqps:// → error de configuración
    const saved = { url: process.env.RABBITMQ_URL, ca: process.env.RABBITMQ_TLS_CA_FILE };
    try {
      process.env.RABBITMQ_URL = 'amqp://u:p@localhost:5672/v';
      process.env.RABBITMQ_TLS_CA_FILE = '/ruta/inexistente/ca.pem';
      expect(() => loadMessagingConfig()).toThrow(MessagingConfigError);
      process.env.RABBITMQ_URL = 'amqps://u:p@localhost:5671/v';
      expect(() => loadMessagingConfig()).toThrow(/no se pudo leer/);
    } finally {
      for (const [k, v] of [['RABBITMQ_URL', saved.url], ['RABBITMQ_TLS_CA_FILE', saved.ca]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });

  it('MSG-U1: backoff exponencial con jitter acotado entre 50 % y 100 % y con tope', () => {
    expect(backoffWithJitter(1, 1000, 60_000, () => 0)).toBe(500);
    expect(backoffWithJitter(1, 1000, 60_000, () => 1)).toBe(1000);
    expect(backoffWithJitter(4, 1000, 60_000, () => 0.999)).toBeLessThanOrEqual(8000);
    expect(backoffWithJitter(4, 1000, 60_000, () => 0)).toBe(4000);
    expect(backoffWithJitter(20, 1000, 60_000, () => 1)).toBe(60_000);
    const samples = new Set(Array.from({ length: 50 }, () => backoffWithJitter(3, 1000, 60_000)));
    expect(samples.size).toBeGreaterThan(10); // hay jitter real
  });

  it('MSG-U2: clasificación transitorio / venenoso', () => {
    expect(classifyError(new ContractError('x', 'INVALID_PAYLOAD'))).toEqual({ errorClass: 'POISON', code: 'INVALID_PAYLOAD' });
    expect(classifyError(new PermanentHandlerError('x')).errorClass).toBe('POISON');
    expect(classifyError(new SyntaxError('json')).code).toBe('INVALID_JSON');
    expect(classifyError(new HandlerTimeoutError(10))).toEqual({ errorClass: 'TRANSIENT', code: 'HANDLER_TIMEOUT' });
    expect(classifyError(Object.assign(new Error('deadlock'), { code: '40P01' })).errorClass).toBe('TRANSIENT');
    expect(classifyError(Object.assign(new Error('conn'), { code: '08006' })).errorClass).toBe('TRANSIENT');
    expect(classifyError(Object.assign(new Error('fk'), { code: '23503' })).errorClass).toBe('POISON');
    expect(classifyError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })).errorClass).toBe('TRANSIENT');
    expect(classifyError(new Error('desconocido')).errorClass).toBe('TRANSIENT');
  });
});

/** Manejador de prueba con fallos programados por evento (cola propia, aislada de producción). */
class ScriptedHandler implements EventHandler {
  readonly topology = { name: `test-scripted-${run}`, queue: `test.scripted.${run}`, bindings: [] };
  readonly plans = new Map<string, { mode: 'ok' | 'transient' | 'timeout' | 'always'; failTimes: number; seen: number }>();
  constructor(private readonly effectUserId: () => string) {}
  async handle(client: PoolClient, env: EventEnvelope): Promise<void> {
    const plan = this.plans.get(env.eventId) ?? { mode: 'ok', failTimes: 0, seen: 0 };
    plan.seen += 1;
    this.plans.set(env.eventId, plan);
    // Efecto real SIN índice único: si la Inbox fallara, aparecerían filas duplicadas.
    await client.query(
      `INSERT INTO integration.notification_jobs (tenant_id, recipient_user_id, notification_channel, template_code, payload, status)
       VALUES ($1, $2, 'IN_APP', 'TEST_EFFECT', $3::jsonb, 'SENT')`,
      [env.tenantId, this.effectUserId(), JSON.stringify({ testEventId: env.eventId })],
    );
    if (plan.mode === 'always') throw new Error('fallo transitorio permanente (prueba)');
    if (plan.seen <= plan.failTimes) {
      if (plan.mode === 'timeout') await sleep(5_000);
      else throw Object.assign(new Error('serialización (prueba)'), { code: '40001' });
    }
  }
}

describe.skipIf(!RABBIT)('Fase 2 — Mensajería confiable (PostgreSQL + RabbitMQ reales)', () => {
  let app: INestApplication;
  let baseUrl: string;
  let dbApi: DatabaseService;
  let workerDb: WorkerDb;
  let runtime: WorkerRuntime;
  let dispatcherConsumer: EventConsumer;
  let scriptedConsumer: EventConsumer;
  let scripted: ScriptedHandler;
  let raw: ChannelModel;
  let rawPub: ConfirmChannel;
  const logger = new MemoryLogger();
  const sockets: Socket[] = [];
  let tenantId = '';
  let acmeAdmin = '';
  const t: Record<string, string> = {};
  const id: Record<string, string> = {};
  let contactId = '';
  let conversationId = '';
  let originalConversation: { assignedUserId: string; status: string; queueId: string | null } | null = null;
  let caseId = '';
  let caseNumber = '';

  const config: MessagingConfig = {
    ...loadMessagingConfig(),
    url: RABBIT ?? null,
    prefetch: 5,
    maxAttempts: 3,
    retryBaseMs: 150,
    retryMaxMs: 600,
    handlerTimeoutMs: 1_500,
    publisherBatchSize: 200,
    publisherMaxAttempts: 3,
    publisherConfirmTimeoutMs: 3_000,
    publisherRetryBaseMs: 100,
    publisherRetryMaxMs: 300,
    backlogAlertSeconds: 60,
    dueWarningMinutes: 240,
  };

  /** Conexión auxiliar de la prueba con las mismas opciones TLS que el worker (amqps://). */
  const rawConnect = () => {
    const tls = config.tls;
    const opts: Record<string, unknown> = {};
    if (tls) Object.assign(opts, { ca: tls.ca ? [tls.ca] : undefined, cert: tls.cert, key: tls.key, servername: tls.servername, rejectUnauthorized: true });
    return amqpConnect(RABBIT!, opts);
  };
  const http = () => app.getHttpServer();
  const api = (token: string) => ({
    get: (url: string) => request(http()).get(url).set(bearer(token)),
    post: (url: string, body?: object) => request(http()).post(url).set(bearer(token)).send(body ?? {}),
  });
  const q = <R extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    dbApi.withTenantTx({ tenantId, actorId: null, correlationId: `test-msg-${run}` }, async (c) => (await c.query<R>(sql, params)).rows);

  /** Publica todo lo pendiente (varias pasadas). */
  async function pump(): Promise<void> {
    for (let i = 0; i < 10; i++) if ((await runtime.publisher.runOnce()) === 0) break;
  }
  const outboxFor = (aggregateId: string, eventType: string) =>
    q<{ id: string; publish_status: string; aggregate_version: number; correlation_id: string | null; retry_count: number; last_error: string | null; next_attempt_at: Date }>(
      `SELECT id, publish_status, aggregate_version, correlation_id, retry_count, last_error, next_attempt_at
         FROM integration.outbox_events WHERE aggregate_id = $1 AND event_type = $2 ORDER BY aggregate_version`, [aggregateId, eventType]);
  const notificationsFor = (userId: string, sourceEventId: string) =>
    q<{ id: string; template_code: string }>(
      `SELECT id, template_code FROM integration.notification_jobs WHERE recipient_user_id = $1 AND source_event_id = $2`, [userId, sourceEventId]);
  const effectCount = async (eventId: string) =>
    (await q<{ n: number }>(`SELECT count(*)::int AS n FROM integration.notification_jobs WHERE template_code = 'TEST_EFFECT' AND payload->>'testEventId' = $1`, [eventId]))[0].n;
  async function envelopeOf(eventId: string): Promise<EventEnvelope> {
    const rows = await q<any>(`SELECT * FROM integration.outbox_events WHERE id = $1`, [eventId]);
    return toEnvelope(rows[0]);
  }
  const queueDepth = async (queue: string) => {
    const ch = await raw.createChannel();
    try {
      return (await ch.checkQueue(queue)).messageCount;
    } finally {
      await ch.close();
    }
  };
  function syntheticEnvelope(overrides: Partial<EventEnvelope> = {}): EventEnvelope {
    return {
      eventId: randomUUID(), eventType: 'WorkItemDueSoon', schemaVersion: '1.0.0', tenantId,
      aggregateType: 'WorkItem', aggregateId: randomUUID(), aggregateVersion: 1, occurredAt: new Date().toISOString(),
      correlationId: `test-msg-${run}`, causationId: null, traceparent: null, producer: 'test', dataClassification: 'INTERNAL',
      payload: { workItemId: randomUUID(), dueAt: new Date().toISOString(), assignedUserId: null },
      ...overrides,
    };
  }
  const sendRaw = (queue: string, body: Buffer | object, headers: Record<string, unknown> = {}) =>
    sendToQueueConfirmed(rawPub, queue, Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)),
      { contentType: 'application/json', persistent: true, headers }, 3_000);

  async function newUser(label: string, roleCode: string): Promise<void> {
    const roles = await api(acmeAdmin).get('/api/v1/admin/roles');
    const role = (roles.body.items as Array<{ id: string; code: string }>).find((r) => r.code === roleCode)!;
    const email = `msg.${label}.${run}@acmefin.co`;
    const created = await createUserWithPassword(http(), acmeAdmin, { email, fullName: `Mensajería ${label}`, roleIds: [role.id] }, PWD);
    expect(created.status).toBe(201);
    id[label] = created.body.id;
    const res = await login(http(), email, SLUG, PWD);
    expect(res.status).toBe(201);
    t[label] = res.body.accessToken;
  }

  function connectSocket(token: string) {
    const socket = io(`${baseUrl}/realtime`, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
    sockets.push(socket);
    return new Promise<Socket>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout ws')), 5_000);
      socket.on('connection.ready', () => {
        clearTimeout(timer);
        resolve(socket);
      });
    });
  }

  const rabbitctl = (...args: string[]) =>
    execFileSync('docker', ['exec', RABBIT_CONTAINER!, 'rabbitmqctl', ...args], { stdio: 'ignore', timeout: 60_000 });

  beforeAll(async () => {
    app = await createConfiguredApp();
    await app.init();
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
    dbApi = app.get(DatabaseService);
    acmeAdmin = adminTokens().acmeAdmin;
    tenantId = (await api(acmeAdmin).get('/api/v1/me')).body.tenantId;
    await newUser('sup', 'SUPERVISOR');
    await newUser('a1', 'AGENT');
    await newUser('a2', 'AGENT');
    contactId = (await q<{ id: string }>(`SELECT id FROM crm.contacts ORDER BY created_at LIMIT 1`))[0].id;
    // Conversación abierta asignada a alguien que NO es una cuenta demo usada por otras suites
    // (p. ej. agente1@ en realtime.spec); se restaura al terminar.
    const conv = (await q<{ id: string; assigned_user_id: string; status: string; queue_id: string | null }>(
      `SELECT cv.id, cv.assigned_user_id, cv.status::text AS status, cv.queue_id
         FROM conversation.conversations cv JOIN iam.users u ON u.id = cv.assigned_user_id
        WHERE cv.status::text NOT IN ('CLOSED','RESOLVED','ABANDONED') AND u.email::text NOT IN ('agente1@acmefin.co', 'supervisor@acmefin.co')
        ORDER BY cv.created_at LIMIT 1`))[0];
    conversationId = conv.id;
    originalConversation = { assignedUserId: conv.assigned_user_id, status: conv.status, queueId: conv.queue_id };

    workerDb = new WorkerDb();
    scripted = new ScriptedHandler(() => id.a1);
    runtime = new WorkerRuntime(workerDb, config, logger, [new NotificationDispatcher(), scripted]);
    await runtime.start({ background: false });
    dispatcherConsumer = runtime.consumers.find((c) => c.name === NOTIFICATIONS_CONSUMER.name)!;
    scriptedConsumer = runtime.consumers.find((c) => c.name === scripted.topology.name)!;
    expect(runtime.broker.isConnected).toBe(true);
    expect(await app.get(NotificationRealtimeBridge).ready()).toBe(true);

    raw = await rawConnect();
    rawPub = await raw.createConfirmChannel();
    await pump(); // eventos previos de otras suites
  });

  afterAll(async () => {
    for (const s of sockets) s.close();
    if (originalConversation) {
      await q(`UPDATE conversation.conversations SET assigned_user_id = $2, status = $3::conversation.conversation_status, queue_id = $4 WHERE id = $1`,
        [conversationId, originalConversation.assignedUserId, originalConversation.status, originalConversation.queueId]).catch(() => undefined);
    }
    await runtime?.stop();
    try {
      const ch = await raw.createChannel();
      for (const name of [scripted.topology.queue, dlqName(scripted.topology.queue), `${scripted.topology.queue}.retry.1`, `${scripted.topology.queue}.retry.2`, `test.redelivery.${run}`]) {
        await ch.deleteQueue(name).catch(() => undefined);
      }
      await ch.close().catch(() => undefined);
    } catch {
      /* broker ya cerrado */
    }
    await raw?.close().catch(() => undefined);
    await workerDb?.close();
    await app?.close();
  });

  it('MSG-01: el evento se escribe en la Outbox en la MISMA transacción; si la transacción falla, no hay evento', async () => {
    const res = await api(t.sup).post('/api/v1/cases', {
      contactId, pqrsType: 'CLAIM', priority: 'HIGH', subject: `Reclamo sintético ${run}`, description: 'Caso sintético de la prueba de mensajería',
    });
    expect(res.status).toBe(201);
    caseId = res.body.id;
    caseNumber = res.body.case_number;
    const created = await outboxFor(caseId, 'CaseCreated');
    expect(created).toHaveLength(1);
    expect(created[0].publish_status).toBe('PENDING');
    expect(created[0].aggregate_version).toBe(1);
    expect(created[0].correlation_id).toBe(res.headers['x-correlation-id']);

    // Transacción que falla (tarea obligatoria pendiente → 409): ni el cambio ni el evento existen
    const wi = await api(t.sup).post('/api/v1/work-items', {
      sourceType: 'PQRS_CASE', caseId, title: 'Tarea bloqueante sintética', processArea: 'Operaciones', isBlockingClosure: true,
    });
    expect(wi.status).toBe(201);
    expect((await api(t.sup).post(`/api/v1/cases/${caseId}/resolve`, { resolutionSummary: 'Intento de cierre' })).status).toBe(409);
    expect(await outboxFor(caseId, 'CaseUpdated')).toHaveLength(0);

    expect((await api(t.sup).post(`/api/v1/cases/${caseId}/assign`, { assignedUserId: id.a1, reason: 'Asignación de prueba' })).status).toBe(201);
    const updated = await outboxFor(caseId, 'CaseUpdated');
    expect(updated).toHaveLength(1);
    expect(updated[0].aggregate_version).toBe(2); // versión secuencial por aggregate
  });

  it('MSG-02: publicación con confirmación → consumidor → aviso persistido y empujado por WebSocket solo al destinatario', async () => {
    const a1Socket = await connectSocket(t.a1);
    const a2Socket = await connectSocket(t.a2);
    const gotA1: any[] = [];
    const gotA2: any[] = [];
    a1Socket.on('notification.created', (e) => gotA1.push(e));
    a2Socket.on('notification.created', (e) => gotA2.push(e));

    await pump();
    const [ev] = await outboxFor(caseId, 'CaseUpdated');
    expect(ev.publish_status).toBe('PUBLISHED');
    expect((await outboxFor(caseId, 'CaseCreated'))[0].publish_status).toBe('PUBLISHED');

    const notif = await waitUntil(async () => (await notificationsFor(id.a1, ev.id))[0], 10_000, 'aviso de asignación');
    expect(notif.template_code).toBe('CASE_ASSIGNED');
    // El creador del caso (supervisor) se autoasignó: no recibe aviso de su propia acción
    expect(await q(`SELECT 1 FROM integration.notification_jobs WHERE recipient_user_id = $1 AND payload->>'caseId' = $2`, [id.sup, caseId])).toHaveLength(0);

    // El aviso generó su propio evento NotificationCreated en la Outbox: se publica en la siguiente pasada
    await pump();
    await waitUntil(async () => gotA1.length > 0, 10_000, 'evento WebSocket');
    expect(gotA1[0].payload.id).toBe(notif.id);
    expect(gotA1[0].payload.message).toContain(caseNumber);
    await sleep(300);
    expect(gotA2).toHaveLength(0);

    const inbox = await api(t.a1).get('/api/v1/notifications?unreadOnly=true');
    expect(inbox.status).toBe(200);
    expect(inbox.body.items.map((i: { id: string }) => i.id)).toContain(notif.id);
    expect((await api(t.a2).get('/api/v1/notifications')).body.items.map((i: { id: string }) => i.id)).not.toContain(notif.id);
    expect((await api(t.a2).post(`/api/v1/notifications/${notif.id}/read`)).status).toBe(404);
    const read = await api(t.a1).post(`/api/v1/notifications/${notif.id}/read`);
    expect(read.status).toBe(201);
    expect(read.body.readAt).toBeTruthy();
  });

  it('MSG-03: mensaje duplicado y reentrega tras caída antes del ack → un solo efecto (Inbox)', async () => {
    const [ev] = await outboxFor(caseId, 'CaseUpdated');
    const env = await envelopeOf(ev.id);
    const before = dispatcherConsumer.stats.duplicates;
    await sendRaw(NOTIFICATIONS_CONSUMER.queue, env);
    await sendRaw(NOTIFICATIONS_CONSUMER.queue, env);
    await waitUntil(async () => dispatcherConsumer.stats.duplicates >= before + 2, 10_000, 'duplicados ignorados');
    expect(await notificationsFor(id.a1, ev.id)).toHaveLength(1);

    // Reentrega: se procesa y CONFIRMA en la base, pero el canal se cierra antes del ack
    expect((await api(t.sup).post(`/api/v1/cases/${caseId}/assign`, { assignedUserId: id.a2, reason: 'Reasignación de prueba' })).status).toBe(201);
    const [, second] = await outboxFor(caseId, 'CaseUpdated');
    const env2 = await envelopeOf(second.id);
    const tmp = `test.redelivery.${run}`;
    const ch1 = await raw.createChannel();
    await ch1.assertQueue(tmp, { durable: true });
    await sendRaw(tmp, env2);
    const msg1 = await waitUntil(async () => ch1.get(tmp, { noAck: false }), 5_000, 'mensaje temporal');
    expect(await dispatcherConsumer.process(rawPub, msg1)).toBe('PROCESSED');
    await ch1.close(); // "caída" del consumidor: sin ack, el broker lo devuelve
    const ch2 = await raw.createChannel();
    const msg2 = await waitUntil(async () => ch2.get(tmp, { noAck: false }), 5_000, 'reentrega');
    expect(msg2.fields.redelivered).toBe(true);
    expect(await dispatcherConsumer.process(rawPub, msg2)).toBe('DUPLICATE');
    ch2.ack(msg2);
    await ch2.close();
    expect(await notificationsFor(id.a2, second.id)).toHaveLength(1);
    await pump(); // el publicador también lo entrega: otra copia, también ignorada
    await sleep(500);
    expect(await notificationsFor(id.a2, second.id)).toHaveLength(1);
  });

  it('MSG-04: evento fuera de orden → no genera un aviso que ya no es cierto', async () => {
    // Fase 9: la asignación manual aplica reglas duras; sin cola, A1/A2 (recién creados, sin skills)
    // solo necesitan permiso de atención. Disponibilidad/capacidad se saltan con motivo. Se restaura en afterAll.
    await q(`UPDATE conversation.conversations SET queue_id = NULL WHERE id = $1`, [conversationId]);
    expect((await api(t.sup).post(`/api/v1/conversations/${conversationId}/assign`, { assignedUserId: id.a1, reason: 'Asignación de prueba MSG-04' })).status).toBe(201);
    expect((await api(t.sup).post(`/api/v1/conversations/${conversationId}/assign`, { assignedUserId: id.a2, reason: 'Reasignación de prueba MSG-04' })).status).toBe(201);
    const [v1, v2] = (await outboxFor(conversationId, 'ConversationAssigned')).slice(-2);
    expect(v2.aggregate_version).toBe(v1.aggregate_version + 1);
    // Llega primero el más nuevo y después el viejo
    await sendRaw(NOTIFICATIONS_CONSUMER.queue, await envelopeOf(v2.id));
    await sendRaw(NOTIFICATIONS_CONSUMER.queue, await envelopeOf(v1.id));
    await waitUntil(async () => (await q(`SELECT 1 FROM integration.inbox_deduplication WHERE event_id = ANY($1::uuid[]) AND consumer_name = $2`,
      [[v1.id, v2.id], NOTIFICATIONS_CONSUMER.name])).length === 2, 10_000, 'ambos eventos procesados');
    expect(await notificationsFor(id.a2, v2.id)).toHaveLength(1);
    expect(await notificationsFor(id.a1, v1.id)).toHaveLength(0); // ya no está asignada a A1
    await pump();
  });

  it.skipIf(!RABBIT_CONTAINER)('MSG-05: caída del broker → la API sigue, el evento queda PENDING y se publica al volver (sin pérdida ni duplicado)', async () => {
    rabbitctl('stop_app');
    try {
      await waitUntil(async () => !runtime.broker.isConnected, 15_000, 'desconexión del broker');
      const res = await api(t.sup).post(`/api/v1/cases/${caseId}/assign`, { assignedUserId: id.a1, reason: 'Asignación con broker caído' });
      expect(res.status).toBe(201);
      const ev = (await outboxFor(caseId, 'CaseUpdated')).at(-1)!;
      expect(await runtime.publisher.runOnce()).toBe(0);
      const [still] = await q<{ publish_status: string }>(`SELECT publish_status FROM integration.outbox_events WHERE id = $1`, [ev.id]);
      expect(still.publish_status).toBe('PENDING');
    } finally {
      rabbitctl('start_app');
    }
    // La conexión auxiliar de la prueba también se cerró con el broker
    await waitUntil(async () => {
      try {
        raw = await rawConnect();
        rawPub = await raw.createConfirmChannel();
        return true;
      } catch {
        return false;
      }
    }, 30_000, 'conexión auxiliar');
    await waitUntil(async () => (await runtime.broker.connectNow()) && runtime.broker.isConnected, 30_000, 'reconexión');
    await waitUntil(async () => app.get(NotificationRealtimeBridge).ready(500), 30_000, 'puente reconectado');
    await sleep(500); // reanudación de consumidores
    await pump();
    const ev = (await outboxFor(caseId, 'CaseUpdated')).at(-1)!;
    expect(ev.publish_status).toBe('PUBLISHED');
    await waitUntil(async () => (await notificationsFor(id.a1, ev.id)).length === 1, 15_000, 'aviso tras reconexión');
    await sleep(500);
    expect(await notificationsFor(id.a1, ev.id)).toHaveLength(1);
  });

  it('MSG-06: consumidor caído → el mensaje espera en la cola durable y se procesa una vez al volver', async () => {
    await dispatcherConsumer.stop();
    let ev: { id: string; publish_status: string };
    try {
      const wi = await api(t.sup).post('/api/v1/work-items', { sourceType: 'MANUAL', title: `Tarea sintética ${run}`, processArea: 'Operaciones' });
      expect(wi.status).toBe(201);
      expect((await api(t.sup).post(`/api/v1/work-items/${wi.body.id}/assign`, { assignedUserId: id.a1, reason: 'Asignación de prueba' })).status).toBe(201);
      await pump();
      [ev] = await outboxFor(wi.body.id, 'WorkItemAssigned');
      expect(ev.publish_status).toBe('PUBLISHED');
      await sleep(500);
      expect(await notificationsFor(id.a1, ev.id)).toHaveLength(0);
      expect(await queueDepth(NOTIFICATIONS_CONSUMER.queue)).toBeGreaterThanOrEqual(1);
    } finally {
      await dispatcherConsumer.start();
    }
    await waitUntil(async () => (await notificationsFor(id.a1, ev.id)).length === 1, 10_000, 'aviso tras reanudar');
  });

  it('MSG-07: error transitorio y timeout → reintento con backoff exponencial; el efecto queda una sola vez', async () => {
    const transient = syntheticEnvelope();
    const timeout = syntheticEnvelope();
    scripted.plans.set(transient.eventId, { mode: 'transient', failTimes: 2, seen: 0 });
    scripted.plans.set(timeout.eventId, { mode: 'timeout', failTimes: 1, seen: 0 });
    await sendRaw(scripted.topology.queue, transient);
    await sendRaw(scripted.topology.queue, timeout);
    await waitUntil(async () => (await effectCount(transient.eventId)) === 1 && (await effectCount(timeout.eventId)) === 1, 20_000, 'procesados tras reintentos');
    expect(scripted.plans.get(transient.eventId)!.seen).toBe(3);
    expect(scripted.plans.get(timeout.eventId)!.seen).toBe(2);
    const retries = logger.entries.filter((e) => e.event === 'consumer.retry_scheduled' && e.fields.eventId === transient.eventId);
    expect(retries.map((r) => r.fields.attempt)).toEqual([1, 2]);
    expect(retries.every((r) => r.fields.errorCode === 'SQLSTATE_40001')).toBe(true);
    expect(logger.count('consumer.retry_scheduled', { eventId: timeout.eventId, errorCode: 'HANDLER_TIMEOUT' })).toBe(1);
    await sleep(800);
    // El intento que excedió el tiempo no dejó efecto (se revirtió)
    expect(await effectCount(timeout.eventId)).toBe(1);
    expect(await effectCount(transient.eventId)).toBe(1);
  });

  it('MSG-08: mensaje venenoso → DLQ inmediata; intentos agotados → DLQ; sin efectos', async () => {
    const dlqBefore = await queueDepth(dlqName(scripted.topology.queue));
    const badPayload = syntheticEnvelope({ payload: { workItemId: 'no-es-uuid' } });
    const badVersion = syntheticEnvelope({ schemaVersion: '2.0.0' });
    const always = syntheticEnvelope();
    scripted.plans.set(always.eventId, { mode: 'always', failTimes: 0, seen: 0 });
    await sendRaw(scripted.topology.queue, badPayload);
    await sendRaw(scripted.topology.queue, badVersion);
    await sendRaw(scripted.topology.queue, Buffer.from('{ esto no es json'));
    await sendRaw(scripted.topology.queue, always);

    const dl = await waitUntil(async () => {
      const rows = await q<{ event_id: string; error_class: string; error_code: string; attempts: number; status: string }>(
        `SELECT event_id, error_class, error_code, attempts, status FROM integration.dead_letter_messages WHERE event_id = ANY($1::uuid[])`,
        [[badPayload.eventId, badVersion.eventId, always.eventId]]);
      return rows.length === 3 ? rows : null;
    }, 20_000, 'tres mensajes en cuarentena');
    const by = Object.fromEntries(dl.map((r) => [r.event_id, r]));
    expect(by[badPayload.eventId]).toMatchObject({ error_class: 'POISON', error_code: 'INVALID_PAYLOAD', attempts: 1, status: 'QUARANTINED' });
    expect(by[badVersion.eventId]).toMatchObject({ error_class: 'POISON', error_code: 'UNSUPPORTED_SCHEMA_VERSION', attempts: 1 });
    expect(by[always.eventId]).toMatchObject({ error_class: 'RETRIES_EXHAUSTED', attempts: config.maxAttempts });
    expect(logger.count('consumer.dead_lettered', { errorCode: 'INVALID_JSON', recordedInDb: false })).toBe(1);
    await waitUntil(async () => (await queueDepth(dlqName(scripted.topology.queue))) >= dlqBefore + 4, 10_000, 'copias en la cola DLQ');
    for (const e of [badPayload, badVersion, always]) expect(await effectCount(e.eventId)).toBe(0);
    id.dlqExhausted = always.eventId;
    id.dlqPoison = badPayload.eventId;
  });

  it('MSG-09: reprocesamiento controlado (permiso, MFA, motivo, auditoría) y descarte', async () => {
    expect((await api(t.a1).get('/api/v1/admin/messaging/dead-letters')).status).toBe(403);
    const list = await api(acmeAdmin).get('/api/v1/admin/messaging/dead-letters?status=QUARANTINED&limit=200');
    expect(list.status).toBe(200);
    const exhausted = (list.body.items as Array<{ id: string; event_id: string }>).find((i) => i.event_id === id.dlqExhausted)!;
    const poison = (list.body.items as Array<{ id: string; event_id: string }>).find((i) => i.event_id === id.dlqPoison)!;
    expect(exhausted && poison).toBeTruthy();

    expect((await api(acmeAdmin).post(`/api/v1/admin/messaging/dead-letters/${exhausted.id}/reprocess`, { reason: 'corto' })).status).toBe(400);
    const ok = await api(acmeAdmin).post(`/api/v1/admin/messaging/dead-letters/${exhausted.id}/reprocess`, { reason: 'Corregida la causa del fallo (prueba sintética)' });
    expect(ok.status).toBe(201);
    expect(ok.body.status).toBe('REPROCESS_REQUESTED');
    expect((await api(acmeAdmin).post(`/api/v1/admin/messaging/dead-letters/${exhausted.id}/reprocess`, { reason: 'Segundo intento de prueba' })).status).toBe(409);
    expect(await q(`SELECT 1 FROM audit.audit_events WHERE action = 'MESSAGING_DLQ_REPROCESS_REQUESTED' AND resource_id = $1`, [exhausted.id])).toHaveLength(1);

    scripted.plans.set(id.dlqExhausted, { mode: 'ok', failTimes: 0, seen: 0 });
    expect(await runtime.reprocessor.runOnce()).toBeGreaterThanOrEqual(1);
    await waitUntil(async () => (await effectCount(id.dlqExhausted)) === 1, 10_000, 'reprocesado');
    const [row] = await q<{ status: string; reprocess_count: number }>(`SELECT status, reprocess_count FROM integration.dead_letter_messages WHERE id = $1`, [exhausted.id]);
    expect(row).toEqual({ status: 'REPROCESSED', reprocess_count: 1 });
    expect(await runtime.reprocessor.runOnce()).toBe(0); // no reenvía dos veces

    const discard = await api(acmeAdmin).post(`/api/v1/admin/messaging/dead-letters/${poison.id}/discard`, { reason: 'Contrato inválido, sin efecto de negocio' });
    expect(discard.status).toBe(201);
    expect(discard.body.status).toBe('DISCARDED');
  });

  it('MSG-10 (doble de prueba del broker): fallo de confirmación → FAILED con backoff; al agotar intentos → DLQ; reintento auditado', async () => {
    await pump();
    expect((await api(t.sup).post(`/api/v1/cases/${caseId}/assign`, { assignedUserId: id.a2, reason: 'Evento para el doble de prueba' })).status).toBe(201);
    const ev = (await outboxFor(caseId, 'CaseUpdated')).at(-1)!;
    // DOBLE DE PRUEBA (aislado): canal que responde nack a toda publicación
    const nackChannel = { publish: (_e: string, _r: string, _c: Buffer, _o: unknown, cb: (err: unknown) => void) => { setImmediate(() => cb(new Error('nack simulado'))); return true; } };
    const fakeBroker = { isConnected: true, connectNow: async () => true, confirmChannel: () => nackChannel } as unknown as Broker;
    const failing = new OutboxPublisher(workerDb, fakeBroker, { ...config, publisherMaxAttempts: 2 }, logger);

    await failing.runOnce();
    let [row] = await outboxFor(caseId, 'CaseUpdated').then((r) => r.filter((x) => x.id === ev.id));
    expect(row.publish_status).toBe('FAILED');
    expect(row.retry_count).toBe(1);
    expect(row.last_error).toContain('nack');
    expect(new Date(row.next_attempt_at).getTime()).toBeGreaterThan(Date.now() - 1000);
    await sleep(400); // vence el backoff (tope 300 ms)
    await failing.runOnce();
    [row] = await outboxFor(caseId, 'CaseUpdated').then((r) => r.filter((x) => x.id === ev.id));
    expect(row.publish_status).toBe('DLQ');

    const metrics = await api(acmeAdmin).get('/api/v1/admin/messaging/metrics');
    expect(metrics.status).toBe(200);
    expect(metrics.body.outbox.publisherDeadLetter).toBeGreaterThanOrEqual(1);
    expect(metrics.body.alerts.map((a: { kind: string }) => a.kind)).toContain('PUBLISHER_DLQ');

    const retry = await api(acmeAdmin).post(`/api/v1/admin/messaging/outbox/${ev.id}/retry`, { reason: 'Broker restablecido (prueba sintética)' });
    expect(retry.status).toBe(201);
    await pump();
    [row] = await outboxFor(caseId, 'CaseUpdated').then((r) => r.filter((x) => x.id === ev.id));
    expect(row.publish_status).toBe('PUBLISHED');
    expect(await q(`SELECT 1 FROM audit.audit_events WHERE action = 'MESSAGING_OUTBOX_RETRY_REQUESTED' AND resource_id = $1`, [ev.id])).toHaveLength(1);
    await waitUntil(async () => (await notificationsFor(id.a2, ev.id)).length === 1, 10_000, 'aviso tras reintento');
  });

  it('MSG-11: eventos anteriores al publicador (legado) NO se publican ni se reintentan sin plan aprobado', async () => {
    const legacyId = randomUUID();
    await q(
      `INSERT INTO integration.outbox_events (tenant_id, id, exchange_name, routing_key, event_type, aggregate_type, aggregate_id, payload, created_at, occurred_at)
       SELECT $1, $2, 'conversation.events', 'case.created', 'CaseCreated', 'PqrsCase', $3, '{"synthetic":true}'::jsonb,
              s.publisher_cutover_at - interval '1 day', s.publisher_cutover_at - interval '1 day'
         FROM integration.messaging_settings s`,
      [tenantId, legacyId, randomUUID()],
    );
    await pump();
    const [row] = await q<{ publish_status: string }>(`SELECT publish_status FROM integration.outbox_events WHERE id = $1`, [legacyId]);
    expect(row.publish_status).toBe('PENDING');
    const metrics = await api(acmeAdmin).get('/api/v1/admin/messaging/metrics');
    expect(metrics.body.outbox.legacyPending).toBeGreaterThanOrEqual(1);
    expect(metrics.body.alerts.map((a: { kind: string }) => a.kind)).toContain('LEGACY_PENDING_REQUIRES_PLAN');
    const retry = await api(acmeAdmin).post(`/api/v1/admin/messaging/outbox/${legacyId}/retry`, { reason: 'Intento de reintento individual' });
    expect(retry.status).toBe(409);
    expect(retry.body.code).toBe('LEGACY_EVENT_REQUIRES_PLAN');
    const inv = await api(acmeAdmin).get('/api/v1/admin/messaging/outbox?legacy=true&limit=200');
    const item = (inv.body.items as Array<Record<string, unknown>>).find((i) => i.id === legacyId)!;
    expect(item.legacy).toBe(true);
    expect(item).not.toHaveProperty('payload');
    // §22: el evento es sintético y por diseño nunca se publica; si queda, las pruebas de carga que corren después
    // sobre la misma base lo cuentan como pendiente («drenaje quedan 1»). Se borra al terminar.
    await q('DELETE FROM integration.outbox_events WHERE id = $1', [legacyId]);
  });

  it('MSG-12: backlog atascado → alerta (log + aviso a quien opera la mensajería), sin depender del bus', async () => {
    expect((await api(t.sup).post(`/api/v1/cases/${caseId}/assign`, { assignedUserId: id.a1, reason: 'Evento para backlog' })).status).toBe(201);
    const future = new Date(Date.now() + 3_600_000); // simula que pasó una hora sin publicar
    const alerts = await runtime.backlogMonitor.runOnce(future);
    expect(alerts.some((a) => a.tenantId === tenantId && a.kind === 'BACKLOG_STALE')).toBe(true);
    expect(logger.count('monitor.messaging_alert', { tenantId, kind: 'BACKLOG_STALE' })).toBeGreaterThanOrEqual(1);
    const adminInbox = await api(acmeAdmin).get('/api/v1/notifications?limit=100');
    expect(adminInbox.body.items.some((i: { templateCode: string; data: { kind: string } }) => i.templateCode === 'MESSAGING_ALERT' && i.data.kind === 'BACKLOG_STALE')).toBe(true);
    await runtime.backlogMonitor.runOnce(future); // misma hora: no duplica el aviso
    const again = await api(acmeAdmin).get('/api/v1/notifications?limit=100');
    expect(again.body.items.filter((i: { templateCode: string; data: { kind: string; hour: string } }) =>
      i.templateCode === 'MESSAGING_ALERT' && i.data.kind === 'BACKLOG_STALE' && i.data.hour === future.toISOString().slice(0, 13))).toHaveLength(1);
    await pump();
  });

  it('MSG-13: vencimientos → un evento por caso y fecha (dedupe) y aviso al responsable; vencido → también a supervisión', async () => {
    // Fase 4: el caso tiene SLA hábil (calendario), así que lo evalúa SlaMonitor con el umbral de su
    // política, en instantes calculados con el mismo motor (antes se movía due_at a mano).
    const [plan] = await q<{ warn: Date; due: Date }>(
      `SELECT cases.business_add_minutes(si.calendar_id, si.started_at, ceil(si.resolution_target_minutes * si.warning_threshold_pct / 100.0))
                + interval '1 second' AS warn,
              si.resolution_due_at + interval '1 minute' AS due
         FROM cases.sla_instances si WHERE si.case_id = $1 AND si.calc_mode = 'BUSINESS_CALENDAR'`, [caseId]);
    expect(plan).toBeDefined();
    await runtime.slaMonitor.runOnce(new Date(plan.warn), { caseIds: [caseId] });
    await runtime.slaMonitor.runOnce(new Date(plan.warn), { caseIds: [caseId] });
    const warnings = await outboxFor(caseId, 'CaseSlaWarning');
    expect(warnings).toHaveLength(1);
    await pump();
    await waitUntil(async () => (await notificationsFor(id.a1, warnings[0].id)).length === 1, 10_000, 'aviso de vencimiento');

    await runtime.slaMonitor.runOnce(new Date(plan.due), { caseIds: [caseId] });
    const [breach] = await outboxFor(caseId, 'CaseSlaBreached');
    await pump();
    await waitUntil(async () => (await notificationsFor(id.sup, breach.id)).length === 1, 10_000, 'aviso de vencido a supervisión');
    expect(await notificationsFor(id.a1, breach.id)).toHaveLength(1);
  });

  it('MSG-14: alerta de seguridad persistida para Seguridad aunque no esté conectada (M25)', async () => {
    const securityId = (await q<{ id: string }>(`SELECT u.id FROM iam.users u WHERE u.email = 'seguridad@acmefin.co'`))[0].id;
    const reset = await api(acmeAdmin).post(`/api/v1/admin/users/${id.a2}/mfa/reset`, { reason: 'Prueba sintética de alerta persistida' });
    expect(reset.status).toBe(201);
    const [ev] = await outboxFor(id.a2, 'SecurityAlertRaised');
    expect(ev).toBeTruthy();
    await pump();
    const n = await waitUntil(async () => (await notificationsFor(securityId, ev.id))[0], 10_000, 'alerta para Seguridad');
    expect(n.template_code).toBe('SECURITY_ALERT');
    const adminId = (await api(acmeAdmin).get('/api/v1/me')).body.userId;
    expect(await notificationsFor(adminId, ev.id)).toHaveLength(0); // quien la originó no se avisa a sí mismo
  });

  it('MSG-15: un evento sin consumidor enlazado no se pierde: va al exchange alterno', async () => {
    const before = await queueDepth(UNROUTED_QUEUE);
    await publishConfirmed(rawPub, EXCHANGES.ROUTING, `test.sin.consumidor.${run}`, Buffer.from('{}'), {}, 3_000);
    await waitUntil(async () => (await queueDepth(UNROUTED_QUEUE)) >= before + 1, 5_000, 'mensaje en unrouted.events');
  });
  it('MSG-16 (R-6): la fusión de contactos encola un evento con contrato, sin el motivo (texto libre) y con versión por agregado', async () => {
    const mk = async (n: string) => {
      const r = await api(t.sup).post('/api/v1/contacts', { fullName: `Contacto sintético ${n} ${run}` });
      expect(r.status).toBe(201);
      return r.body.id as string;
    };
    const source = await mk('origen');
    const target = await mk('destino');
    const reason = `Motivo con dato sensible sintético ${run}`;
    expect((await api(t.sup).post(`/api/v1/contacts/${target}/merge`, { sourceContactId: source, reason })).status).toBe(201);
    const [ev] = await q<{ id: string; payload: Record<string, unknown>; aggregate_version: number; producer: string; correlation_id: string | null }>(
      `SELECT id, payload, aggregate_version, producer, correlation_id FROM integration.outbox_events
        WHERE aggregate_id = $1 AND event_type = 'ContactIdentityResolved'`, [target]);
    expect(ev.payload).toEqual({ sourceContactId: source, targetContactId: target, actorId: id.sup });
    expect(JSON.stringify(ev.payload)).not.toContain(run);
    expect(ev.aggregate_version).toBe(1);
    expect(ev.producer).toBe('postgres-core');
    expect(ev.correlation_id).toBeTruthy();
    // El sobre cumple el contrato (lo que verá un consumidor)
    expect(parseEnvelope(JSON.parse(JSON.stringify(await envelopeOf(ev.id)))).payload).toEqual(ev.payload);
    // El motivo sigue en la auditoría
    const audit = await q<{ reason: string }>(
      `SELECT reason FROM audit.audit_events WHERE action = 'CONTACT_MERGED' AND resource_id = $1`, [target]);
    expect(audit[0].reason).toBe(reason);
    // La función heredada ya no acepta un tenant distinto al del contexto
    await expect(q(`SELECT integration.enqueue_outbox_event($1, 'omnichannel.events', 'x', 'X', 'Contact', $2, '{}'::jsonb)`, [randomUUID(), target]))
      .rejects.toThrow(/no coincide con el contexto/);
  });
  it.skipIf(!RABBIT?.startsWith('amqps://'))('MSG-17: TLS — se rechaza la conexión sin la CA correcta, sin certificado de cliente (mTLS) o sin cifrar', async () => {
    const tls = config.tls!;
    expect(tls).toBeTruthy();
    const attempt = async (url: string, opts: Record<string, unknown>) => {
      try {
        const c = await amqpConnect(url, { ...opts, timeout: 5_000 });
        await c.close();
        return 'CONECTÓ';
      } catch (err) {
        return (err as Error).message || 'rechazado';
      }
    };
    // Sin la CA privada: el certificado del servidor no es de confianza
    expect(await attempt(RABBIT!, { cert: tls.cert, key: tls.key })).not.toBe('CONECTÓ');
    // Con la CA pero sin certificado de cliente: el broker exige mTLS
    if (tls.cert) expect(await attempt(RABBIT!, { ca: [tls.ca] })).not.toBe('CONECTÓ');
    // AMQP sin cifrar contra el puerto TLS
    expect(await attempt(RABBIT!.replace('amqps://', 'amqp://'), {})).not.toBe('CONECTÓ');
    // Control: con la configuración completa sí conecta
    expect(await attempt(RABBIT!, { ca: [tls.ca], cert: tls.cert, key: tls.key })).toBe('CONECTÓ');
  });
});
