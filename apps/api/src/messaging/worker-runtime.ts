import type { AuditCheckpointService } from '../audit/checkpoint-service';
import { Broker } from './broker';
import { MessagingConfig, redactUrl } from './config';
import { EventConsumer, EventHandler } from './event-consumer';
import { MessagingLogger } from './log';
import { BacklogMonitor, DeadLetterReprocessor, DueDateMonitor } from './monitors';
import { NotificationDispatcher } from './notification-dispatcher';
import { OutboxPublisher } from './outbox-publisher';
import { SlaMonitor } from './sla-monitor';
import { QaPipeline } from '../qa/pipeline';
import { SentimentPipeline } from '../sentiment/pipeline';
import { AlertEscalator } from '../alerts/escalator';
import { PresenceTimeoutMonitor } from '../workforce/presence';
import type { KnowledgeIngestionPipeline } from '../knowledge/ingestion-pipeline';
import type { OutboundDeliveryWorker } from '../channels/delivery-worker';
import type { EmailPoller } from '../channels/email-poller';
import { assertBaseTopology, assertConsumerTopology } from './topology';
import { WorkerDb } from './worker-db';

/**
 * Worker de mensajería (proceso separado de la API): publicador de la Outbox, consumidores,
 * monitores de vencimientos y backlog, y reprocesamiento controlado de la DLQ.
 */
export class WorkerRuntime {
  readonly broker: Broker;
  readonly publisher: OutboxPublisher;
  readonly consumers: EventConsumer[];
  readonly dueMonitor: DueDateMonitor;
  /** Fase 4: alertas del SLA hábil (proximidad, vencimiento, primera respuesta, sin responsable, escalamiento). */
  readonly slaMonitor: SlaMonitor;
  /** Fase 5: evaluación automática de QA de las interacciones elegibles (sin motor semántico aprobado). */
  readonly qaPipeline: QaPipeline;
  /** Fase 10: señales de sentimiento (sombra/activo según política aprobada) y escalamiento de alertas. */
  readonly sentimentPipeline: SentimentPipeline;
  readonly alertEscalator: AlertEscalator;
  readonly presenceTimeout: PresenceTimeoutMonitor;
  readonly backlogMonitor: BacklogMonitor;
  readonly reprocessor: DeadLetterReprocessor;
  private timers: NodeJS.Timeout[] = [];

  constructor(
    readonly db: WorkerDb,
    readonly config: MessagingConfig,
    readonly logger: MessagingLogger,
    handlers: EventHandler[] = [new NotificationDispatcher()],
    /** Fase 3: checkpoints firmados y exportación de evidencias (null = no configurado, solo desarrollo). */
    readonly audit: AuditCheckpointService | null = null,
    /** Fase 6: ingestión documental (antivirus, extracción aislada, calidad, fragmentos). null = desactivada. */
    readonly knowledge: KnowledgeIngestionPipeline | null = null,
    /** Fase 8: entregas salientes (WhatsApp, correo) y sondeo IMAP. null = desactivado. */
    readonly channels: { delivery: OutboundDeliveryWorker; email: EmailPoller | null; deliveryPollMs: number; emailPollMs: number } | null = null,
  ) {
    if (!config.url) throw new Error('RABBITMQ_URL no está definida: el worker no puede arrancar');
    this.broker = new Broker(config.url, 'omnicontact-worker', logger, async (ch) => {
      await assertBaseTopology(ch);
      for (const h of handlers) await assertConsumerTopology(ch, h.topology, config.maxAttempts);
    }, config);
    this.publisher = new OutboxPublisher(db, this.broker, config, logger);
    this.consumers = handlers.map((h) => new EventConsumer(db, this.broker, config, logger, h));
    this.dueMonitor = new DueDateMonitor(db, config, logger);
    this.slaMonitor = new SlaMonitor(db, logger);
    this.qaPipeline = new QaPipeline(db, logger);
    this.sentimentPipeline = new SentimentPipeline(db, logger, { lookbackDays: Number(process.env.SENTIMENT_LOOKBACK_DAYS ?? 30) });
    this.alertEscalator = new AlertEscalator(db, logger);
    this.presenceTimeout = new PresenceTimeoutMonitor(db, logger);
    this.backlogMonitor = new BacklogMonitor(db, config, logger);
    this.reprocessor = new DeadLetterReprocessor(db, this.broker, config, logger, handlers);
  }

  /** Arranca todo. Con `background: false` (pruebas) no se programan los ciclos periódicos. */
  async start(options: { background?: boolean } = {}): Promise<void> {
    const background = options.background ?? true;
    this.logger.log('info', 'worker.starting', { url: redactUrl(this.config.url!), consumers: this.consumers.map((c) => c.name) });
    await this.broker.connectNow();
    if (!this.broker.isConnected) this.broker.start();
    for (const c of this.consumers) await c.start();
    if (!background) return;
    this.publisher.start();
    this.every(this.config.monitorPollMs, () => this.dueMonitor.runOnce());
    this.every(this.config.monitorPollMs, () => this.slaMonitor.runOnce());
    this.every(this.config.monitorPollMs, () => this.qaPipeline.runOnce());
    if (process.env.SENTIMENT_PIPELINE_DISABLED !== '1') this.every(this.config.monitorPollMs, () => this.sentimentPipeline.runOnce());
    this.every(this.config.monitorPollMs, () => this.alertEscalator.runOnce());
    this.every(this.config.monitorPollMs, () => this.presenceTimeout.runOnce());
    if (this.knowledge) this.every(this.config.monitorPollMs, () => this.knowledge!.runOnce());
    this.every(this.config.monitorPollMs, () => this.backlogMonitor.runOnce());
    if (this.channels) {
      const ch = this.channels;
      this.every(ch.deliveryPollMs, () => ch.delivery.runOnce());
      if (ch.email) this.every(ch.emailPollMs, () => ch.email!.runOnce());
    }
    this.every(Math.max(1_000, Math.min(this.config.monitorPollMs, 5_000)), () => this.reprocessor.runOnce());
    if (this.audit) {
      await this.audit.ensureSigningKey();
      this.every(this.audit.options.checkpointIntervalMs, () => this.audit!.runOnce());
      this.every(this.audit.options.exportPollMs, () => this.audit!.processExports());
    }
  }

  private every(ms: number, fn: () => Promise<unknown>): void {
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        await fn();
      } catch (err) {
        this.logger.log('error', 'worker.job_failed', { error: err instanceof Error ? err.message.slice(0, 300) : String(err) });
      } finally {
        busy = false;
      }
    };
    void tick();
    this.timers.push(setInterval(() => void tick(), ms));
  }

  /** Apagado ordenado: deja de reclamar, termina lo que está en curso y cierra conexiones. */
  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    await this.publisher.stop();
    for (const c of this.consumers) await c.stop();
    await this.broker.close();
    this.logger.log('info', 'worker.stopped', {});
  }
}
