/**
 * Fase 12 — métricas propias de OmniContact sobre la API de OpenTelemetry.
 * Sin SDK configurado, todos los instrumentos son no-op (coste despreciable).
 * Atributos de baja cardinalidad y sin PII: nunca ids de contacto, textos ni tenant en métricas.
 */
import { metrics, ValueType } from '@opentelemetry/api';
import type { Pool } from 'pg';

const meter = () => metrics.getMeter('omnicontact', '2.0.0');

let instruments: ReturnType<typeof create> | null = null;
function create() {
  const m = meter();
  return {
    outboxPublished: m.createCounter('omnicontact.outbox.published', { description: 'Eventos publicados desde la Outbox', valueType: ValueType.INT }),
    outboxPublishFailed: m.createCounter('omnicontact.outbox.publish_failed', { description: 'Intentos de publicación fallidos', valueType: ValueType.INT }),
    consumerOutcome: m.createCounter('omnicontact.consumer.messages', { description: 'Mensajes consumidos por resultado (PROCESSED, DUPLICATE, RETRY_SCHEDULED, DEAD_LETTERED, REQUEUED)', valueType: ValueType.INT }),
    aiRequests: m.createCounter('omnicontact.ai.requests', { description: 'Respuestas de IA por modo y resultado', valueType: ValueType.INT }),
    aiCost: m.createCounter('omnicontact.ai.cost', { description: 'Coste estimado de IA', unit: 'USD', valueType: ValueType.DOUBLE }),
    aiTokens: m.createCounter('omnicontact.ai.tokens', { description: 'Tokens de IA por dirección', valueType: ValueType.INT }),
    aiLatency: m.createHistogram('omnicontact.ai.latency', { description: 'Latencia de extremo a extremo de la respuesta de IA', unit: 'ms', valueType: ValueType.INT }),
  };
}
export function m() {
  if (!instruments) instruments = create();
  return instruments;
}

/** Último muestreo del backlog de mensajería (lo actualiza el BacklogMonitor del worker). */
const backlog = { pending: 0, oldestPendingSeconds: 0, dead: 0, sampled: false };
export function recordBacklogSample(rows: Array<{ pending: number; oldestPendingSeconds: number; dead: number }>): void {
  backlog.pending = rows.reduce((a, r) => a + r.pending, 0);
  backlog.dead = rows.reduce((a, r) => a + r.dead, 0);
  backlog.oldestPendingSeconds = rows.reduce((a, r) => Math.max(a, r.oldestPendingSeconds), 0);
  backlog.sampled = true;
}

let backlogRegistered = false;
export function registerBacklogGauges(): void {
  if (backlogRegistered) return;
  backlogRegistered = true;
  const mt = meter();
  mt.createObservableGauge('omnicontact.outbox.pending', { description: 'Eventos pendientes de publicar (todos los tenants)', valueType: ValueType.INT })
    .addCallback((r) => { if (backlog.sampled) r.observe(backlog.pending); });
  mt.createObservableGauge('omnicontact.outbox.oldest_pending_age', { description: 'Antigüedad del evento pendiente más viejo', unit: 's', valueType: ValueType.INT })
    .addCallback((r) => { if (backlog.sampled) r.observe(backlog.oldestPendingSeconds); });
  mt.createObservableGauge('omnicontact.dlq.messages', { description: 'Mensajes en dead letter sin resolver (todos los tenants)', valueType: ValueType.INT })
    .addCallback((r) => { if (backlog.sampled) r.observe(backlog.dead); });
}

/** Conexiones del pool de PostgreSQL (total, ociosas y peticiones en espera). */
export function registerPoolGauges(poolName: string, pool: Pool): void {
  meter().createObservableGauge('omnicontact.db.pool.connections', { description: 'Conexiones del pool de PostgreSQL por estado', valueType: ValueType.INT })
    .addCallback((r) => {
      r.observe(pool.totalCount, { pool: poolName, state: 'total' });
      r.observe(pool.idleCount, { pool: poolName, state: 'idle' });
      r.observe(pool.waitingCount, { pool: poolName, state: 'waiting' });
    });
}

/** Sockets conectados al gateway de tiempo real. */
export function registerRealtimeGauge(count: () => number): void {
  meter().createObservableGauge('omnicontact.realtime.connections', { description: 'Conexiones WebSocket activas', valueType: ValueType.INT })
    .addCallback((r) => r.observe(count()));
}
