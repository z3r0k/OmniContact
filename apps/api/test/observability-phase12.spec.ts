/**
 * Fase 12 — observabilidad: redacción de URL, propagación W3C a través de la Outbox,
 * correlación de logs, métricas propias y contraseñas obligatorias en producción.
 *
 * Proveedores de trazas y métricas EN MEMORIA (dobles de prueba identificados): no se exporta a
 * ningún colector. La propagación por la Outbox usa la base desechable y, si existe
 * RABBITMQ_TEST_URL, el broker desechable.
 */
import { context, metrics, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { randomUUID } from 'crypto';
import { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DatabaseService } from '../src/database/database.service';
import { Broker } from '../src/messaging/broker';
import { loadMessagingConfig } from '../src/messaging/config';
import { enqueueDomainEvent } from '../src/messaging/domain-events';
import { componentLogger, MessagingLogger } from '../src/messaging/log';
import { OutboxPublisher } from '../src/messaging/outbox-publisher';
import { assertBaseTopology } from '../src/messaging/topology';
import { WorkerDb } from '../src/messaging/worker-db';
import { m as otelMetrics, recordBacklogSample, registerBacklogGauges } from '../src/observability/metrics';
import { otelEnabled, stripQuery, UrlRedactionProcessor } from '../src/observability/otel';
import { contextFromTraceparent, currentTraceparent, isValidTraceparent } from '../src/observability/trace-context';

/** Lector de métricas a demanda (doble de prueba). */
class OnDemandReader extends MetricReader {
  protected onForceFlush(): Promise<void> { return Promise.resolve(); }
  protected onShutdown(): Promise<void> { return Promise.resolve(); }
}

const exporter = new InMemorySpanExporter();
const tracerProvider = new TracerProvider({ spanProcessors: [new UrlRedactionProcessor(), new SimpleSpanProcessor({ exporter })] });
const reader = new OnDemandReader();
const meterProvider = new MeterProvider({ readers: [reader] });
const silent: MessagingLogger = { log: () => undefined };
const RABBIT = process.env.RABBITMQ_URL || undefined;
const TENANT = '11111111-1111-1111-1111-111111111111'; // acme-fin-co (seed sintético)

const parentId = (s: ReadableSpan) =>
  (s as unknown as { parentSpanContext?: { spanId: string } }).parentSpanContext?.spanId ??
  (s as unknown as { parentSpanId?: string }).parentSpanId;

async function collect() {
  const { resourceMetrics } = await reader.collect();
  return resourceMetrics.scopeMetrics.flatMap((s) => s.metrics);
}

beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(tracerProvider);
  metrics.setGlobalMeterProvider(meterProvider);
});

afterAll(async () => {
  await tracerProvider.shutdown();
  await meterProvider.shutdown();
  trace.disable(); propagation.disable(); context.disable(); metrics.disable();
});

describe('Fase 12 — observabilidad (unidad)', () => {
  it('O-01: las URL se exportan sin query string ni fragmento', async () => {
    expect(stripQuery('/api/v1/knowledge/download?token=abc#x')).toBe('/api/v1/knowledge/download');
    expect(stripQuery('/sin-query')).toBe('/sin-query');
    exporter.reset();
    const span = trace.getTracer('t').startSpan('GET', {
      attributes: {
        'url.full': 'https://api.ejemplo/api/v1/x?email=persona%40correo.test&token=secreto',
        'http.target': '/api/v1/x?token=secreto',
        'http.url': 'http://h/a?b=c',
        'url.query': 'token=secreto',
        'http.route': '/api/v1/x',
      },
    });
    span.end();
    const [s] = exporter.getFinishedSpans();
    const json = JSON.stringify(s.attributes);
    expect(json).not.toMatch(/secreto|persona|correo|\?/);
    expect(s.attributes['url.full']).toBe('https://api.ejemplo/api/v1/x');
    expect(s.attributes['url.query']).toBe('[redactado]');
    expect(s.attributes['http.route']).toBe('/api/v1/x');
  });

  it('O-02: traceparent W3C — validación, ausencia sin span y continuidad desde un valor guardado', () => {
    expect(isValidTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')).toBe(true);
    for (const bad of ['', 'basura', '01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      '00-00000000000000000000000000000000-00f067aa0ba902b7-01', '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01',
      '00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01', null, undefined, 42]) {
      expect(isValidTraceparent(bad)).toBe(false);
    }
    expect(currentTraceparent()).toBe('');
    const tp = trace.getTracer('t').startActiveSpan('raiz', (span) => {
      const v = currentTraceparent();
      span.end();
      return { v, traceId: span.spanContext().traceId, spanId: span.spanContext().spanId };
    });
    expect(tp.v).toBe(`00-${tp.traceId}-${tp.spanId}-01`);
    const restored = trace.getSpanContext(contextFromTraceparent(tp.v));
    expect(restored?.traceId).toBe(tp.traceId);
    expect(trace.getSpanContext(contextFromTraceparent('basura'))).toBeUndefined();
  });

  it('O-03: los logs JSON llevan traceId/spanId dentro de una traza y no fuera de ella', () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((l: string) => { lines.push(l); });
    try {
      const log = componentLogger('test');
      log.log('info', 'fuera', { n: 1 });
      const ids = trace.getTracer('t').startActiveSpan('con-traza', (span) => {
        log.log('info', 'dentro', { n: 2 });
        span.end();
        return span.spanContext();
      });
      const [fuera, dentro] = lines.map((l) => JSON.parse(l));
      expect(fuera.traceId).toBeUndefined();
      expect(dentro).toMatchObject({ event: 'dentro', traceId: ids.traceId, spanId: ids.spanId, n: 2 });
    } finally {
      spy.mockRestore();
    }
  });

  it('O-04: métricas propias — consumidor, backlog/DLQ y coste IA sin tenant ni contenido', async () => {
    registerBacklogGauges();
    recordBacklogSample([{ pending: 3, oldestPendingSeconds: 40, dead: 1 }, { pending: 2, oldestPendingSeconds: 90, dead: 0 }]);
    otelMetrics().consumerOutcome.add(1, { consumer: 'notifications-dispatcher', outcome: 'PROCESSED' });
    otelMetrics().aiCost.add(0.0125, { provider: 'none', mode: 'CHAT' });
    const ms = await collect();
    const byName = (n: string) => ms.find((x) => x.descriptor.name === n);
    expect(byName('omnicontact.outbox.pending')?.dataPoints[0].value).toBe(5);
    expect(byName('omnicontact.outbox.oldest_pending_age')?.dataPoints[0].value).toBe(90);
    expect(byName('omnicontact.dlq.messages')?.dataPoints[0].value).toBe(1);
    expect(byName('omnicontact.consumer.messages')?.dataPoints[0]).toMatchObject({ value: 1, attributes: { outcome: 'PROCESSED' } });
    expect(byName('omnicontact.ai.cost')?.descriptor.unit).toBe('USD');
    const attrs = JSON.stringify(ms.flatMap((x) => x.dataPoints.map((d) => d.attributes)));
    expect(attrs).not.toMatch(/tenant|1111/);
  });

  it('O-05: el SDK solo arranca con endpoint OTLP y sin OTEL_SDK_DISABLED', () => {
    expect(otelEnabled({})).toBe(false);
    expect(otelEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel-collector:4318' })).toBe(true);
    expect(otelEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel-collector:4318', OTEL_SDK_DISABLED: 'true' })).toBe(false);
  });

  it('O-06: en producción las contraseñas de base de datos son obligatorias (sin valores por defecto)', () => {
    const saved = { ...process.env };
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.OMNICONTACT_ANALYTICS_PASSWORD;
      expect(() => new DatabaseService()).toThrow(/OMNICONTACT_(APP|ANALYTICS)_PASSWORD es obligatoria en producción/);
    } finally {
      process.env = saved;
    }
  });
});

describe('Fase 12 — traza continua a través de la Outbox (BD desechable)', () => {
  const db = new DatabaseService();
  afterAll(async () => { await db.onModuleDestroy(); });

  const enqueue = (dedupe: string) => db.withTenantTx({ tenantId: TENANT, actorId: null, correlationId: `o12-${dedupe}` }, async (c) => {
    const id = await enqueueDomainEvent(c, TENANT, 'ChannelMessageReceived', randomUUID(),
      { webhookEventId: randomUUID(), messageId: randomUUID() }, { dedupeKey: `o12-${dedupe}`, producer: 'test-fase12' });
    const row = await c.query<{ traceparent: string | null }>(
      `SELECT traceparent FROM integration.outbox_events WHERE id = $1`, [id]);
    return { id: id!, traceparent: row.rows[0].traceparent };
  });

  it('O-07: el trigger guarda el traceparent de la transacción; sin traza o con valor inválido queda NULL', async () => {
    const run = randomUUID();
    const traced = await trace.getTracer('t').startActiveSpan('http.request', async (span) => {
      const r = await enqueue(`${run}-a`);
      span.end();
      return { ...r, sc: span.spanContext() };
    });
    expect(traced.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(traced.traceparent!.slice(3, 35)).toBe(traced.sc.traceId);

    const untraced = await enqueue(`${run}-b`);
    expect(untraced.traceparent).toBeNull();

    const forged = await db.withTenantTx({ tenantId: TENANT, actorId: null, correlationId: 'o12' }, async (c) => {
      await c.query(`SELECT set_config('app.traceparent', $1, true)`, ["00-zz'; DROP TABLE x;--"]);
      const id = await enqueueDomainEvent(c, TENANT, 'ChannelMessageReceived', randomUUID(),
        { webhookEventId: randomUUID(), messageId: randomUUID() }, { dedupeKey: `o12-${run}-c`, producer: 'test-fase12' });
      return (await c.query<{ traceparent: string | null }>('SELECT traceparent FROM integration.outbox_events WHERE id = $1', [id])).rows[0].traceparent;
    });
    expect(forged).toBeNull();
  });

  it.skipIf(!RABBIT)('O-08: el publicador continúa la traza de quien escribió el evento (broker desechable)', async () => {
    const run = randomUUID();
    exporter.reset();
    const origin = await trace.getTracer('t').startActiveSpan('POST /webhook', async (span) => {
      const r = await enqueue(`${run}-p`);
      span.end();
      return { ...r, sc: span.spanContext() };
    });
    const workerDb = new WorkerDb();
    const config = { ...loadMessagingConfig(), url: RABBIT! };
    const broker = new Broker(RABBIT!, 'otel-test-fase12', silent, assertBaseTopology, config);
    try {
      expect(await broker.connectNow()).toBe(true);
      const publisher = new OutboxPublisher(workerDb, broker, config, silent);
      for (let i = 0; i < 10; i++) if ((await publisher.runOnce()) === 0) break;
      const publishSpans = exporter.getFinishedSpans().filter((s) => s.name === 'outbox.publish');
      const ours = publishSpans.find((s) => s.spanContext().traceId === origin.sc.traceId);
      expect(ours, 'span de publicación en la misma traza').toBeDefined();
      expect(parentId(ours!)).toBe(origin.sc.spanId);
      expect(ours!.attributes['omnicontact.event_type']).toBe('ChannelMessageReceived');
      expect(JSON.stringify(ours!.attributes)).not.toMatch(/webhookEventId|messageId|payload/);
      // Los eventos escritos sin traza se publican en trazas raíz independientes (no se inventa parentesco).
      const status = await db.withTenantTx({ tenantId: TENANT, actorId: null, correlationId: 'o12' }, async (c) =>
        (await c.query<{ publish_status: string }>('SELECT publish_status FROM integration.outbox_events WHERE id = $1', [origin.id])).rows[0].publish_status);
      expect(status).toBe('PUBLISHED');
    } finally {
      await broker.close();
      await workerDb.pool.end();
    }
  });
});

const SU_PASSWORD = process.env.TEST_DB_SUPERUSER_PASSWORD;
describe.skipIf(!SU_PASSWORD)('Fase 12 — resiliencia ante reinicio de PostgreSQL (BD desechable)', () => {
  it('O-09: si el servidor termina una conexión ociosa, el worker no cae y vuelve a consultar', async () => {
    const workerDb = new WorkerDb();
    const su = new Pool({
      host: process.env.POSTGRES_HOST ?? 'localhost', port: Number(process.env.POSTGRES_PORT ?? 5432),
      database: process.env.POSTGRES_DB ?? 'omnicontact', user: process.env.TEST_DB_SUPERUSER ?? 'postgres', password: SU_PASSWORD, max: 1,
    });
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((l: string) => { lines.push(String(l)); });
    try {
      const client = await workerDb.pool.connect();
      const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      client.release(); // queda OCIOSO en el pool, como en el reinicio real
      expect(workerDb.pool.idleCount).toBeGreaterThanOrEqual(1);
      await su.query('SELECT pg_terminate_backend($1)', [pid]); // 57P01, igual que un apagado del servidor
      for (let i = 0; i < 50 && !lines.some((l) => l.includes('db.pool_idle_client_error')); i++) await new Promise((r) => setTimeout(r, 100));
      const entry = JSON.parse(lines.find((l) => l.includes('db.pool_idle_client_error'))!);
      expect(entry).toMatchObject({ level: 'warn', component: 'database', pool: 'worker', code: '57P01' });
      expect(Object.keys(entry).sort()).toEqual(['code', 'component', 'event', 'level', 'pool', 'ts'].sort());
      // El proceso sigue vivo y el pool abre una conexión nueva
      const again = await workerDb.query<{ ok: number }>('SELECT 1 AS ok');
      expect(again.rows[0].ok).toBe(1);
    } finally {
      spy.mockRestore();
      await su.end();
      await workerDb.pool.end();
    }
  });

  it('§22: si el servidor corta una conexión PRESTADA (transacción en curso), el proceso no cae y la consulta recibe el error', async () => {
    const workerDb = new WorkerDb();
    const su = new Pool({
      host: process.env.POSTGRES_HOST ?? 'localhost', port: Number(process.env.POSTGRES_PORT ?? 5432),
      database: process.env.POSTGRES_DB ?? 'omnicontact', user: process.env.TEST_DB_SUPERUSER ?? 'postgres', password: SU_PASSWORD, max: 1,
    });
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((l: string) => { lines.push(String(l)); });
    let client: PoolClient | undefined;
    try {
      client = await workerDb.pool.connect();
      // Antes de §22 un cliente prestado no tenía escucha de 'error': Node terminaba el proceso (API y worker «exited»).
      expect(client.listenerCount('error')).toBeGreaterThan(0);
      const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const inFlight = client.query('SELECT pg_sleep(5)').then(() => 'ok', (e: Error & { code?: string }) => e.code ?? e.message);
      await new Promise((r) => setTimeout(r, 200));
      await su.query('SELECT pg_terminate_backend($1)', [pid]);
      expect(await inFlight).not.toBe('ok');
      for (let i = 0; i < 50 && !lines.some((l) => l.includes('db.pool_client_error')); i++) await new Promise((r) => setTimeout(r, 100));
      const entry = JSON.parse(lines.find((l) => l.includes('db.pool_client_error'))!);
      expect(entry).toMatchObject({ level: 'warn', component: 'database', pool: 'worker' });
      expect(Object.keys(entry).sort()).toEqual(['code', 'component', 'event', 'level', 'pool', 'ts'].sort());
      client.release();
      client = undefined;
      // Al devolverlo, el pool lo descarta y abre uno nuevo; ya ocioso no queda la escucha de «prestado».
      const again = await workerDb.query<{ ok: number }>('SELECT 1 AS ok');
      expect(again.rows[0].ok).toBe(1);
      const next = await workerDb.pool.connect();
      next.release();
      expect(next.listeners('error').length).toBe(1); // solo la del pool para ociosos
    } finally {
      client?.release(true); // si una aserción falla antes, sin devolverlo `pool.end()` espera para siempre
      spy.mockRestore();
      await su.end();
      await workerDb.pool.end();
    }
  });
});
