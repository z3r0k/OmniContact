import { EventEmitter } from 'events';
import { connect, type Channel, type ChannelModel, type ConfirmChannel, type Options } from 'amqplib';
import { backoffWithJitter, BrokerTlsOptions, MessagingConfig, redactUrl } from './config';
import { MessagingLogger, safeErrorMessage } from './log';

export class BrokerUnavailableError extends Error {
  constructor(message = 'Broker no disponible') {
    super(message);
    this.name = 'BrokerUnavailableError';
  }
}

/**
 * Conexión a RabbitMQ con reconexión automática (backoff exponencial con jitter).
 * - `confirmChannel()` entrega el canal con confirmaciones del broker (publisher confirms).
 * - Emite 'connected' (con el ChannelModel) cada vez que se conecta: los consumidores se
 *   vuelven a suscribir. Emite 'disconnected' al perder la conexión.
 */
export class Broker extends EventEmitter {
  private model: ChannelModel | null = null;
  private confirm: ConfirmChannel | null = null;
  private connecting: Promise<boolean> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private attempt = 0;
  private stopped = false;

  constructor(
    private readonly url: string,
    private readonly connectionName: string,
    private readonly logger: MessagingLogger,
    private readonly setup: (ch: ConfirmChannel) => Promise<void> = async () => undefined,
    private readonly transport: Pick<MessagingConfig, 'heartbeatSeconds' | 'tls'> = {},
  ) {
    super();
  }

  /** URL con latido y opciones de socket (TLS). Las credenciales nunca salen de aquí. */
  private connectArgs(): [string, Record<string, unknown>] {
    let url = this.url;
    const hb = this.transport.heartbeatSeconds;
    if (hb !== undefined && !/[?&]heartbeat=/.test(url)) url += `${url.includes('?') ? '&' : '?'}heartbeat=${hb}`;
    const opts: Record<string, unknown> = { clientProperties: { connection_name: this.connectionName } };
    const tls: BrokerTlsOptions | null | undefined = this.transport.tls;
    if (tls) {
      if (tls.ca) opts.ca = [tls.ca];
      if (tls.cert) opts.cert = tls.cert;
      if (tls.key) opts.key = tls.key;
      if (tls.passphrase) opts.passphrase = tls.passphrase;
      if (tls.servername) opts.servername = tls.servername;
      opts.minVersion = tls.minVersion;
      opts.rejectUnauthorized = true;
    }
    return [url, opts];
  }

  get isConnected(): boolean {
    return this.confirm !== null;
  }

  /** Conecta en segundo plano, reintentando con backoff hasta lograrlo o hasta `close()`. */
  start(): void {
    this.stopped = false;
    void this.connectNow();
  }

  async connectNow(): Promise<boolean> {
    if (this.confirm) return true;
    if (this.connecting) return this.connecting;
    this.connecting = this.doConnect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async doConnect(): Promise<boolean> {
    if (this.stopped) return false;
    let model: ChannelModel | null = null;
    try {
      model = await connect(...this.connectArgs());
      model.on('error', (err) => this.logger.log('warn', 'broker.connection_error', { error: safeErrorMessage(err) }));
      model.on('close', () => this.handleDisconnect(model));
      model.on('blocked', (reason) => this.logger.log('warn', 'broker.blocked', { reason }));
      const confirm = await model.createConfirmChannel();
      confirm.on('error', (err) => this.logger.log('warn', 'broker.channel_error', { error: safeErrorMessage(err) }));
      confirm.on('close', () => {
        if (this.confirm === confirm) {
          this.confirm = null;
          // Un canal cerrado por el broker deja la conexión inservible para publicar: se recicla.
          void model?.close().catch(() => undefined);
        }
      });
      await this.setup(confirm);
      this.model = model;
      this.confirm = confirm;
      this.attempt = 0;
      this.logger.log('info', 'broker.connected', { name: this.connectionName, url: redactUrl(this.url) });
      this.emit('connected', model);
      return true;
    } catch (err) {
      this.logger.log('warn', 'broker.connect_failed', { name: this.connectionName, attempt: this.attempt + 1, error: safeErrorMessage(err) });
      await model?.close().catch(() => undefined);
      this.scheduleReconnect();
      return false;
    }
  }

  private handleDisconnect(model: ChannelModel | null): void {
    if (model && this.model !== model) return;
    const wasConnected = this.model !== null;
    this.model = null;
    this.confirm = null;
    if (wasConnected) {
      this.logger.log('warn', 'broker.disconnected', { name: this.connectionName });
      this.emit('disconnected');
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.timer) return;
    this.attempt += 1;
    const delay = backoffWithJitter(this.attempt, 500, 30_000);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.connectNow();
    }, delay);
    this.timer.unref?.();
  }

  confirmChannel(): ConfirmChannel {
    if (!this.confirm) throw new BrokerUnavailableError();
    return this.confirm;
  }

  /** Canal adicional (p. ej. uno por consumidor, con su propio prefetch). */
  async createChannel(): Promise<Channel> {
    if (!this.model) throw new BrokerUnavailableError();
    return this.model.createChannel();
  }

  async createConfirmChannel(): Promise<ConfirmChannel> {
    if (!this.model) throw new BrokerUnavailableError();
    return this.model.createConfirmChannel();
  }

  async close(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const model = this.model;
    this.model = null;
    this.confirm = null;
    await model?.close().catch(() => undefined);
  }
}

/**
 * Publica y espera la confirmación del broker (ack). Rechaza ante nack, cierre del canal
 * o vencimiento del plazo. Solo después de resolver puede considerarse durable.
 */
export function publishConfirmed(
  ch: ConfirmChannel,
  exchange: string,
  routingKey: string,
  content: Buffer,
  options: Options.Publish,
  timeoutMs: number,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new BrokerUnavailableError(`Sin confirmación del broker en ${timeoutMs} ms`));
    }, timeoutMs);
    try {
      ch.publish(exchange, routingKey, content, { ...options, persistent: true }, (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(new BrokerUnavailableError(`El broker rechazó el mensaje (nack): ${safeErrorMessage(err)}`));
        else resolve();
      });
    } catch (err) {
      settled = true;
      clearTimeout(timer);
      reject(new BrokerUnavailableError(safeErrorMessage(err)));
    }
  });
}

export function sendToQueueConfirmed(
  ch: ConfirmChannel,
  queue: string,
  content: Buffer,
  options: Options.Publish,
  timeoutMs: number,
): Promise<void> {
  return publishConfirmed(ch, '', queue, content, options, timeoutMs);
}
