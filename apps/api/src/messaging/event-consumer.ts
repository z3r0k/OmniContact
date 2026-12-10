import type { Channel, ConfirmChannel, ConsumeMessage, Message } from 'amqplib';
import { PoolClient } from 'pg';
import { Broker, sendToQueueConfirmed } from './broker';
import { backoffWithJitter, MessagingConfig } from './config';
import { EventEnvelope, parseEnvelope } from './contracts';
import { classifyError } from './errors';
import { MessagingLogger, safeErrorMessage } from './log';
import { assertConsumerTopology, ConsumerTopology, dlqName, retryQueueName } from './topology';
import { WorkerDb } from './worker-db';
import { m as otelMetrics } from '../observability/metrics';

export interface EventHandler {
  readonly topology: ConsumerTopology;
  /**
   * Aplica el efecto del evento. Corre en la MISMA transacción que el registro en la Inbox:
   * si falla, no queda ni el efecto ni la marca de procesado.
   */
  handle(client: PoolClient, envelope: EventEnvelope): Promise<void>;
}

export interface ConsumerStats {
  processed: number;
  duplicates: number;
  retried: number;
  deadLettered: number;
}

/** Identidad mínima de un mensaje legible aunque no cumpla el contrato (para registrar la cuarentena). */
interface MessageIdentity {
  tenantId: string;
  eventId: string;
  eventType: string;
  schemaVersion: string | null;
  correlationId: string | null;
  raw: unknown;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function identityOf(raw: unknown): MessageIdentity | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.tenantId !== 'string' || !UUID_RE.test(r.tenantId)) return null;
  if (typeof r.eventId !== 'string' || !UUID_RE.test(r.eventId)) return null;
  return {
    tenantId: r.tenantId,
    eventId: r.eventId,
    eventType: typeof r.eventType === 'string' ? r.eventType.slice(0, 120) : 'DESCONOCIDO',
    schemaVersion: typeof r.schemaVersion === 'string' ? r.schemaVersion.slice(0, 20) : null,
    correlationId: typeof r.correlationId === 'string' ? r.correlationId.slice(0, 100) : null,
    raw,
  };
}

export type ProcessOutcome = 'PROCESSED' | 'DUPLICATE' | 'RETRY_SCHEDULED' | 'DEAD_LETTERED' | 'REQUEUED';

/**
 * Consumidor idempotente (Blueprint §16.4):
 *  - prefetch = límite de concurrencia; confirmación MANUAL solo después del COMMIT.
 *  - Inbox: `claim_inbox_event` (único por tenant + consumidor + eventId) en la misma
 *    transacción que el efecto. Un duplicado (redelivery, doble publicación) se confirma sin efecto.
 *  - Error transitorio → cola de reintento <cola>.retry.<n> con backoff exponencial y jitter.
 *  - Mensaje venenoso o intentos agotados → integration.dead_letter_messages + <cola>.dlq.
 *  - Si ni siquiera puede reprogramarse (broker o base caídos), se devuelve a la cola (nack):
 *    nunca se confirma algo que no quedó procesado, reprogramado o en cuarentena.
 */
export class EventConsumer {
  readonly stats: ConsumerStats = { processed: 0, duplicates: 0, retried: 0, deadLettered: 0 };
  private channel: Channel | null = null;
  private publishChannel: ConfirmChannel | null = null;
  private consumerTag: string | null = null;
  private inFlight = 0;
  private stopped = true;
  private readonly onConnected = () => void this.subscribe();

  constructor(
    private readonly db: WorkerDb,
    private readonly broker: Broker,
    private readonly config: MessagingConfig,
    private readonly logger: MessagingLogger,
    readonly handler: EventHandler,
  ) {}

  get name(): string {
    return this.handler.topology.name;
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.broker.on('connected', this.onConnected);
    if (this.broker.isConnected) await this.subscribe();
  }

  /** Deja de recibir y espera a que terminen los mensajes en curso. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.broker.off('connected', this.onConnected);
    try {
      if (this.channel && this.consumerTag) await this.channel.cancel(this.consumerTag);
    } catch {
      /* canal ya cerrado */
    }
    const deadline = Date.now() + this.config.handlerTimeoutMs + 2_000;
    while (this.inFlight > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    await this.channel?.close().catch(() => undefined);
    await this.publishChannel?.close().catch(() => undefined);
    this.channel = null;
    this.publishChannel = null;
    this.consumerTag = null;
  }

  private async subscribe(): Promise<void> {
    if (this.stopped) return;
    try {
      const ch = await this.broker.createChannel();
      ch.on('error', (err) => this.logger.log('warn', 'consumer.channel_error', { consumer: this.name, error: safeErrorMessage(err) }));
      const pub = await this.broker.createConfirmChannel();
      pub.on('error', (err) => this.logger.log('warn', 'consumer.publish_channel_error', { consumer: this.name, error: safeErrorMessage(err) }));
      await assertConsumerTopology(ch, this.handler.topology, this.config.maxAttempts);
      await ch.prefetch(this.config.prefetch);
      this.channel = ch;
      this.publishChannel = pub;
      const reply = await ch.consume(this.handler.topology.queue, (msg) => {
        if (msg) void this.onMessage(ch, pub, msg);
      }, { noAck: false });
      this.consumerTag = reply.consumerTag;
      this.logger.log('info', 'consumer.subscribed', { consumer: this.name, queue: this.handler.topology.queue, prefetch: this.config.prefetch });
    } catch (err) {
      this.logger.log('warn', 'consumer.subscribe_failed', { consumer: this.name, error: safeErrorMessage(err) });
    }
  }

  private async onMessage(ch: Channel, pub: ConfirmChannel, msg: ConsumeMessage): Promise<void> {
    this.inFlight += 1;
    try {
      const outcome = await this.process(pub, msg);
      otelMetrics().consumerOutcome.add(1, { consumer: this.name, outcome });
      if (outcome === 'REQUEUED') {
        // Pausa antes de devolverlo: evita un bucle sin espera mientras la base o el broker están caídos.
        await new Promise((r) => setTimeout(r, backoffWithJitter(2, this.config.retryBaseMs, this.config.retryMaxMs)));
        safeNack(ch, msg);
      } else safeAck(ch, msg);
    } finally {
      this.inFlight -= 1;
    }
  }

  /** Procesa un mensaje y decide su destino. No confirma: lo hace quien llama según el resultado. */
  async process(pub: ConfirmChannel, msg: Message): Promise<ProcessOutcome> {
    const attempt = Math.max(1, Number(msg.properties.headers?.['x-attempt'] ?? 1) || 1);
    let identity: MessageIdentity | null = null;
    try {
      const raw: unknown = JSON.parse(msg.content.toString('utf8'));
      identity = identityOf(raw);
      const env = parseEnvelope(raw);
      const result = await this.db.withTenantTx(
        env.tenantId,
        env.correlationId ?? null,
        async (client) => {
          const claim = await client.query<{ ok: boolean }>(
            'SELECT integration.claim_inbox_event($1::uuid, $2, $3::uuid, $4) AS ok',
            [env.tenantId, this.name, env.eventId, env.eventType],
          );
          if (!claim.rows[0]?.ok) return 'DUPLICATE' as const;
          await this.handler.handle(client, env);
          await client.query(
            `UPDATE integration.inbox_deduplication
                SET processing_status = 'PROCESSED', processed_at = now(),
                    aggregate_type = $3, aggregate_id = $4::uuid, aggregate_version = $5, correlation_id = $6
              WHERE consumer_name = $1 AND event_id = $2::uuid`,
            [this.name, env.eventId, env.aggregateType, env.aggregateId, env.aggregateVersion, env.correlationId ?? null],
          );
          return 'PROCESSED' as const;
        },
        this.config.handlerTimeoutMs,
      );
      if (result === 'DUPLICATE') {
        this.stats.duplicates += 1;
        this.logger.log('info', 'consumer.duplicate_ignored', { consumer: this.name, eventId: env.eventId, tenantId: env.tenantId, redelivered: msg.fields.redelivered });
        return 'DUPLICATE';
      }
      this.stats.processed += 1;
      this.logger.log('debug', 'consumer.processed', { consumer: this.name, eventId: env.eventId, eventType: env.eventType, attempt });
      return 'PROCESSED';
    } catch (err) {
      const { errorClass, code } = classifyError(err);
      const message = safeErrorMessage(err);
      if (errorClass === 'POISON' || attempt >= this.config.maxAttempts) {
        return this.deadLetter(pub, msg, identity, attempt, errorClass === 'POISON' ? 'POISON' : 'RETRIES_EXHAUSTED', code, message);
      }
      return this.scheduleRetry(pub, msg, identity, attempt, code, message);
    }
  }

  private async scheduleRetry(
    pub: ConfirmChannel,
    msg: Message,
    env: MessageIdentity | null,
    attempt: number,
    code: string,
    message: string,
  ): Promise<ProcessOutcome> {
    const delay = backoffWithJitter(attempt, this.config.retryBaseMs, this.config.retryMaxMs);
    try {
      await sendToQueueConfirmed(
        pub,
        retryQueueName(this.handler.topology.queue, attempt),
        msg.content,
        {
          ...msg.properties,
          expiration: String(delay),
          headers: { ...(msg.properties.headers ?? {}), 'x-attempt': attempt + 1, 'x-last-error-code': code },
        },
        this.config.publisherConfirmTimeoutMs,
      );
      this.stats.retried += 1;
      this.logger.log('warn', 'consumer.retry_scheduled', {
        consumer: this.name, eventId: env?.eventId ?? msg.properties.messageId ?? null, tenantId: env?.tenantId ?? null,
        attempt, nextAttempt: attempt + 1, delayMs: delay, errorCode: code, error: message,
      });
      return 'RETRY_SCHEDULED';
    } catch (err) {
      this.logger.log('error', 'consumer.retry_schedule_failed', { consumer: this.name, eventId: env?.eventId ?? null, error: safeErrorMessage(err) });
      return 'REQUEUED';
    }
  }

  private async deadLetter(
    pub: ConfirmChannel,
    msg: Message,
    env: MessageIdentity | null,
    attempt: number,
    errorClass: 'POISON' | 'RETRIES_EXHAUSTED',
    code: string,
    message: string,
  ): Promise<ProcessOutcome> {
    let recorded = false;
    if (env) {
      try {
        await this.db.withTenantTx(env.tenantId, env.correlationId ?? null, async (client) => {
          await client.query(
            `INSERT INTO integration.dead_letter_messages (
               tenant_id, consumer_name, event_id, event_type, schema_version, error_class, error_code,
               last_error, attempts, envelope, correlation_id
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)
             ON CONFLICT (tenant_id, consumer_name, event_id) DO UPDATE
               SET status = 'QUARANTINED', error_class = EXCLUDED.error_class, error_code = EXCLUDED.error_code,
                   last_error = EXCLUDED.last_error, attempts = EXCLUDED.attempts, updated_at = now()`,
            [env.tenantId, this.name, env.eventId, env.eventType, env.schemaVersion, errorClass, code, message, attempt, JSON.stringify(env.raw), env.correlationId],
          );
        });
        recorded = true;
      } catch (err) {
        // Base no disponible: no se pierde el mensaje, se devuelve a la cola para intentarlo más tarde.
        if (classifyError(err).errorClass === 'TRANSIENT') {
          this.logger.log('error', 'consumer.dead_letter_record_failed', { consumer: this.name, eventId: env.eventId, error: safeErrorMessage(err) });
          return 'REQUEUED';
        }
        this.logger.log('error', 'consumer.dead_letter_record_rejected', { consumer: this.name, eventId: env.eventId, error: safeErrorMessage(err) });
      }
    }
    try {
      await sendToQueueConfirmed(
        pub,
        dlqName(this.handler.topology.queue),
        msg.content,
        {
          ...msg.properties,
          expiration: undefined,
          headers: {
            ...(msg.properties.headers ?? {}),
            'x-attempt': attempt,
            'x-error-class': errorClass,
            'x-error-code': code,
            'x-dead-lettered-at': new Date().toISOString(),
            'x-recorded-in-db': recorded,
          },
        },
        this.config.publisherConfirmTimeoutMs,
      );
    } catch (err) {
      if (!recorded) {
        this.logger.log('error', 'consumer.dead_letter_failed', { consumer: this.name, eventId: env?.eventId ?? null, error: safeErrorMessage(err) });
        return 'REQUEUED';
      }
      // Ya está en la base (fuente para reprocesar): la copia en la cola DLQ es complementaria.
      this.logger.log('warn', 'consumer.dlq_copy_failed', { consumer: this.name, eventId: env?.eventId ?? null, error: safeErrorMessage(err) });
    }
    this.stats.deadLettered += 1;
    this.logger.log('error', 'consumer.dead_lettered', {
      consumer: this.name, eventId: env?.eventId ?? msg.properties.messageId ?? null, tenantId: env?.tenantId ?? null,
      eventType: env?.eventType ?? msg.properties.type ?? null, errorClass, errorCode: code, attempts: attempt, recordedInDb: recorded,
    });
    return 'DEAD_LETTERED';
  }
}

function safeAck(ch: Channel, msg: ConsumeMessage): void {
  try {
    ch.ack(msg);
  } catch {
    /* canal cerrado: el broker lo reentregará y la Inbox evitará el doble efecto */
  }
}

function safeNack(ch: Channel, msg: ConsumeMessage): void {
  try {
    ch.nack(msg, false, true);
  } catch {
    /* canal cerrado: el broker lo reentregará */
  }
}
