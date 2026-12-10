import { Broker, publishConfirmed } from './broker';
import { backoffWithJitter, MessagingConfig } from './config';
import type { EventEnvelope } from './contracts';
import { MessagingLogger, safeErrorMessage } from './log';
import { WorkerDb } from './worker-db';
import { inSpanFrom } from '../observability/trace-context';
import { m as otelMetrics } from '../observability/metrics';

interface OutboxRow {
  tenant_id: string;
  id: string;
  exchange_name: string;
  routing_key: string;
  event_type: string;
  schema_version: string;
  aggregate_type: string;
  aggregate_id: string;
  aggregate_version: number;
  correlation_id: string | null;
  causation_id: string | null;
  traceparent: string | null;
  producer: string;
  data_classification: string;
  payload: Record<string, unknown>;
  retry_count: number;
  occurred_at: Date;
}

export interface PublisherStats {
  published: number;
  failed: number;
  deadLettered: number;
  lastRunAt: string | null;
}

/** Tiempo que un lote reclamado queda bloqueado; si el proceso muere, otro lo retoma después. */
const CLAIM_LEASE_SECONDS = 60;

/**
 * Publicador de la Outbox transaccional (Blueprint §15.5).
 *
 * Garantía: entrega AL MENOS UNA VEZ.
 *  1. Reclama un lote por organización (FOR UPDATE SKIP LOCKED → PUBLISHING con lease).
 *  2. Publica cada evento en un canal con confirmaciones y espera el ack del broker.
 *  3. Solo entonces lo marca PUBLISHED. Si el broker falla, lo deja FAILED con
 *     next_attempt_at = backoff exponencial con jitter; al agotar intentos, estado DLQ.
 * Si el proceso cae entre (2) y (3), el evento se vuelve a publicar al vencer el lease:
 * puede llegar duplicado y los consumidores lo deduplican con la Inbox.
 * Solo publica eventos creados después del corte del script 24 (los anteriores son legado).
 */
export class OutboxPublisher {
  readonly stats: PublisherStats = { published: 0, failed: 0, deadLettered: 0, lastRunAt: null };
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = true;

  constructor(
    private readonly db: WorkerDb,
    private readonly broker: Broker,
    private readonly config: MessagingConfig,
    private readonly logger: MessagingLogger,
  ) {}

  start(): void {
    this.stopped = false;
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    while (this.running) await new Promise((r) => setTimeout(r, 20));
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.loop(), ms);
  }

  private async loop(): Promise<void> {
    let published = 0;
    try {
      published = await this.runOnce();
    } catch (err) {
      this.logger.log('error', 'outbox.publisher_cycle_failed', { error: safeErrorMessage(err) });
    }
    // Si hubo trabajo, se sigue de inmediato; si no, se espera el intervalo de sondeo.
    this.schedule(published > 0 ? 0 : this.config.publisherPollMs);
  }

  /** Un ciclo completo. Devuelve cuántos eventos quedaron PUBLISHED. */
  async runOnce(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      this.stats.lastRunAt = new Date().toISOString();
      if (!this.broker.isConnected) {
        await this.broker.connectNow();
        if (!this.broker.isConnected) return 0; // los eventos siguen PENDING: nada se pierde
      }
      const tenants = await this.db.query<{ t: string }>('SELECT t FROM integration.outbox_due_tenants(100) AS t');
      let total = 0;
      for (const { t } of tenants.rows) total += await this.publishTenant(t);
      return total;
    } finally {
      this.running = false;
    }
  }

  private async publishTenant(tenantId: string): Promise<number> {
    const batch = await this.db.withTenantTx(tenantId, 'outbox-publisher', async (client) => {
      const res = await client.query<OutboxRow>(
        `WITH due AS (
           SELECT o.tenant_id, o.id
           FROM integration.outbox_events o, integration.messaging_settings s
           WHERE o.created_at >= s.publisher_cutover_at
             AND ((o.publish_status IN ('PENDING','FAILED') AND o.next_attempt_at <= now())
               OR (o.publish_status = 'PUBLISHING' AND o.locked_until < now()))
           ORDER BY o.created_at, o.aggregate_version
           LIMIT $1
           FOR UPDATE OF o SKIP LOCKED
         )
         UPDATE integration.outbox_events o
            SET publish_status = 'PUBLISHING', locked_until = now() + make_interval(secs => $2)
           FROM due
          WHERE o.tenant_id = due.tenant_id AND o.id = due.id
         RETURNING o.*`,
        [this.config.publisherBatchSize, CLAIM_LEASE_SECONDS],
      );
      return res.rows.sort((a, b) => +a.occurred_at - +b.occurred_at || a.aggregate_version - b.aggregate_version);
    });

    let ok = 0;
    for (const row of batch) {
      try {
        const envelope = toEnvelope(row);
        // Fase 12: la publicación continúa la traza de la operación que escribió el evento (traceparent de la fila).
        await inSpanFrom(row.traceparent, 'outbox.publish', { 'messaging.destination.name': row.exchange_name, 'omnicontact.event_type': row.event_type, ...(row.correlation_id ? { 'omnicontact.correlation_id': row.correlation_id.slice(0, 100) } : {}) }, () => publishConfirmed(
          this.broker.confirmChannel(),
          row.exchange_name,
          row.routing_key,
          Buffer.from(JSON.stringify(envelope)),
          {
            messageId: row.id,
            type: row.event_type,
            contentType: 'application/json',
            timestamp: Math.floor(Date.now() / 1000),
            correlationId: row.correlation_id ?? undefined,
            headers: {
              'x-tenant-id': row.tenant_id,
              'x-schema-version': row.schema_version,
              'x-aggregate-version': row.aggregate_version,
              'x-data-classification': row.data_classification,
              ...(row.traceparent ? { traceparent: row.traceparent } : {}),
            },
          },
          this.config.publisherConfirmTimeoutMs,
        ));
        await this.markPublished(row);
        otelMetrics().outboxPublished.add(1, { event_type: row.event_type });
        ok += 1;
        this.stats.published += 1;
      } catch (err) {
        otelMetrics().outboxPublishFailed.add(1, { event_type: row.event_type });
        await this.markFailed(row, err);
        // Con el broker caído no tiene sentido seguir con el lote: el resto vuelve a quedar disponible.
        if (!this.broker.isConnected) {
          await this.release(tenantId, batch.slice(batch.indexOf(row) + 1));
          break;
        }
      }
    }
    return ok;
  }

  private async markPublished(row: OutboxRow): Promise<void> {
    await this.db.withTenantTx(row.tenant_id, row.correlation_id, async (client) => {
      await client.query(
        `UPDATE integration.outbox_events
            SET publish_status = 'PUBLISHED', published_at = now(), locked_until = NULL, last_error = NULL
          WHERE id = $1 AND publish_status = 'PUBLISHING'`,
        [row.id],
      );
    });
  }

  private async markFailed(row: OutboxRow, err: unknown): Promise<void> {
    const attempts = row.retry_count + 1;
    const exhausted = attempts >= this.config.publisherMaxAttempts;
    const delayMs = backoffWithJitter(attempts, this.config.publisherRetryBaseMs, this.config.publisherRetryMaxMs);
    const message = safeErrorMessage(err);
    await this.db.withTenantTx(row.tenant_id, row.correlation_id, async (client) => {
      await client.query(
        `UPDATE integration.outbox_events
            SET publish_status = $2, retry_count = $3, last_error = $4, locked_until = NULL,
                next_attempt_at = now() + make_interval(secs => $5::double precision / 1000)
          WHERE id = $1 AND publish_status = 'PUBLISHING'`,
        [row.id, exhausted ? 'DLQ' : 'FAILED', Math.min(attempts, 32767), message, delayMs],
      );
    });
    if (exhausted) this.stats.deadLettered += 1;
    else this.stats.failed += 1;
    this.logger.log(exhausted ? 'error' : 'warn', exhausted ? 'outbox.publish_dead_lettered' : 'outbox.publish_failed', {
      tenantId: row.tenant_id,
      eventId: row.id,
      eventType: row.event_type,
      attempt: attempts,
      nextAttemptInMs: exhausted ? null : delayMs,
      error: message,
    });
  }

  /** Devuelve a PENDING lo reclamado que no se intentó (sin contar intento). */
  private async release(tenantId: string, rows: OutboxRow[]): Promise<void> {
    if (rows.length === 0) return;
    await this.db.withTenantTx(tenantId, 'outbox-publisher', async (client) => {
      await client.query(
        `UPDATE integration.outbox_events SET publish_status = CASE WHEN retry_count > 0 THEN 'FAILED' ELSE 'PENDING' END, locked_until = NULL
          WHERE id = ANY($1::uuid[]) AND publish_status = 'PUBLISHING'`,
        [rows.map((r) => r.id)],
      );
    });
  }
}

export function toEnvelope(row: OutboxRow): EventEnvelope {
  return {
    eventId: row.id,
    eventType: row.event_type,
    schemaVersion: row.schema_version,
    tenantId: row.tenant_id,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    aggregateVersion: row.aggregate_version,
    occurredAt: new Date(row.occurred_at).toISOString(),
    publishedAt: new Date().toISOString(),
    correlationId: row.correlation_id,
    causationId: row.causation_id,
    traceparent: row.traceparent,
    producer: row.producer,
    dataClassification: row.data_classification,
    payload: row.payload,
  };
}
