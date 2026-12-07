import { readFileSync } from 'fs';

/**
 * TLS hacia el broker. Con `amqps://` Node verifica SIEMPRE el certificado del servidor
 * (cadena y nombre); no existe opción para desactivarlo. `ca` solo hace falta si la CA no es
 * pública (p. ej. RabbitMQ propio en Kubernetes). `cert`/`key`: mTLS opcional.
 */
export interface BrokerTlsOptions {
  ca?: Buffer;
  cert?: Buffer;
  key?: Buffer;
  passphrase?: string;
  servername?: string;
  minVersion: 'TLSv1.2' | 'TLSv1.3';
}

/** Configuración de mensajería (Fase 2). Valores por defecto pensados para desarrollo. */
export interface MessagingConfig {
  url: string | null;
  /** Latido AMQP (s): detecta conexiones caídas detrás de balanceadores. */
  heartbeatSeconds?: number;
  /** Solo con amqps:// */
  tls?: BrokerTlsOptions | null;
  /** Mensajes sin confirmar por consumidor (límite de concurrencia). */
  prefetch: number;
  /** Intentos totales de un consumidor antes de enviar a DLQ. */
  maxAttempts: number;
  /** Backoff exponencial con jitter: base * 2^(intento-1), con tope. */
  retryBaseMs: number;
  retryMaxMs: number;
  /** Tiempo máximo de un manejador antes de tratarse como error transitorio. */
  handlerTimeoutMs: number;
  /** Publicador de la Outbox */
  publisherBatchSize: number;
  publisherPollMs: number;
  publisherMaxAttempts: number;
  publisherConfirmTimeoutMs: number;
  /** Reintento de publicación tras fallo del broker (base/tope) */
  publisherRetryBaseMs: number;
  publisherRetryMaxMs: number;
  /** Alertas */
  backlogAlertSeconds: number;
  monitorPollMs: number;
  /** Vencimientos: aviso con esta anticipación */
  dueWarningMinutes: number;
}

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  const value = raw === undefined || raw === '' ? fallback : Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} debe ser un número positivo`);
  return value;
}

export class MessagingConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MessagingConfigError';
  }
}

/** Credenciales de ejemplo o de desarrollo que nunca deben llegar a producción. */
const DEV_CREDENTIALS = ['guest', 'omnicontact_dev', 'omnicontact_rabbit_dev', 'cambiar-en-local', 'prueba', 'prueba-desechable'];

function readTlsFile(name: string): Buffer | undefined {
  const path = process.env[name]?.trim();
  if (!path) return undefined;
  try {
    return readFileSync(path);
  } catch {
    // No se incluye el contenido ni el error del sistema: solo la variable afectada.
    throw new MessagingConfigError(`${name}: no se pudo leer el archivo indicado`);
  }
}

function loadTls(url: string | null): BrokerTlsOptions | null {
  if (!url || !url.startsWith('amqps://')) {
    for (const name of ['RABBITMQ_TLS_CA_FILE', 'RABBITMQ_TLS_CERT_FILE', 'RABBITMQ_TLS_KEY_FILE']) {
      if (process.env[name]?.trim()) throw new MessagingConfigError(`${name} requiere RABBITMQ_URL con amqps://`);
    }
    return null;
  }
  const cert = readTlsFile('RABBITMQ_TLS_CERT_FILE');
  const key = readTlsFile('RABBITMQ_TLS_KEY_FILE');
  if (Boolean(cert) !== Boolean(key)) {
    throw new MessagingConfigError('mTLS: RABBITMQ_TLS_CERT_FILE y RABBITMQ_TLS_KEY_FILE van juntos');
  }
  const minVersion = (process.env.RABBITMQ_TLS_MIN_VERSION?.trim() || 'TLSv1.2') as BrokerTlsOptions['minVersion'];
  if (minVersion !== 'TLSv1.2' && minVersion !== 'TLSv1.3') {
    throw new MessagingConfigError('RABBITMQ_TLS_MIN_VERSION admite TLSv1.2 o TLSv1.3');
  }
  return {
    ca: readTlsFile('RABBITMQ_TLS_CA_FILE'),
    cert,
    key,
    passphrase: process.env.RABBITMQ_TLS_KEY_PASSPHRASE || undefined,
    servername: process.env.RABBITMQ_TLS_SERVERNAME?.trim() || undefined,
    minVersion,
  };
}

/**
 * Política de producción (NODE_ENV=production): solo amqps://, sin credenciales de ejemplo,
 * con usuario y vhost explícitos. Falla al arrancar (fail closed) en lugar de conectar inseguro.
 */
export function assertProductionBrokerPolicy(url: string | null, env: string | undefined = process.env.NODE_ENV): void {
  if (env !== 'production' || !url) return;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new MessagingConfigError('RABBITMQ_URL no es una URL válida');
  }
  if (parsed.protocol !== 'amqps:') {
    throw new MessagingConfigError('Producción: RABBITMQ_URL debe usar amqps:// (TLS)');
  }
  const user = decodeURIComponent(parsed.username);
  const pass = decodeURIComponent(parsed.password);
  if (!user || !pass) throw new MessagingConfigError('Producción: RABBITMQ_URL debe incluir usuario y contraseña del servicio');
  if (DEV_CREDENTIALS.includes(user) || DEV_CREDENTIALS.includes(pass) || pass.length < 16) {
    throw new MessagingConfigError('Producción: credenciales de RabbitMQ de ejemplo, de desarrollo o demasiado cortas');
  }
  if (!parsed.pathname || parsed.pathname === '/' ) {
    throw new MessagingConfigError('Producción: RABBITMQ_URL debe indicar el vhost (p. ej. /omnicontact)');
  }
  if (['localhost', '127.0.0.1', '::1'].includes(parsed.hostname)) {
    throw new MessagingConfigError('Producción: RABBITMQ_URL apunta a localhost');
  }
}

export function loadMessagingConfig(): MessagingConfig {
  const url = process.env.RABBITMQ_URL?.trim() || null;
  assertProductionBrokerPolicy(url);
  return {
    url,
    heartbeatSeconds: num('RABBITMQ_HEARTBEAT_SECONDS', 30),
    tls: loadTls(url),
    prefetch: Math.max(1, num('MESSAGING_PREFETCH', 10)),
    maxAttempts: Math.max(1, num('MESSAGING_MAX_ATTEMPTS', 5)),
    retryBaseMs: num('MESSAGING_RETRY_BASE_MS', 1_000),
    retryMaxMs: num('MESSAGING_RETRY_MAX_MS', 60_000),
    handlerTimeoutMs: num('MESSAGING_HANDLER_TIMEOUT_MS', 10_000),
    publisherBatchSize: Math.max(1, num('MESSAGING_PUBLISHER_BATCH', 50)),
    publisherPollMs: num('MESSAGING_PUBLISHER_POLL_MS', 1_000),
    publisherMaxAttempts: Math.max(1, num('MESSAGING_PUBLISHER_MAX_ATTEMPTS', 10)),
    publisherConfirmTimeoutMs: num('MESSAGING_PUBLISHER_CONFIRM_TIMEOUT_MS', 5_000),
    publisherRetryBaseMs: num('MESSAGING_PUBLISHER_RETRY_BASE_MS', 2_000),
    publisherRetryMaxMs: num('MESSAGING_PUBLISHER_RETRY_MAX_MS', 300_000),
    backlogAlertSeconds: num('MESSAGING_BACKLOG_ALERT_SECONDS', 300),
    monitorPollMs: num('MESSAGING_MONITOR_POLL_MS', 60_000),
    dueWarningMinutes: num('MESSAGING_DUE_WARNING_MINUTES', 240),
  };
}

/** Backoff exponencial con "full jitter" acotado: entre 50 % y 100 % del valor exponencial. */
export function backoffWithJitter(attempt: number, baseMs: number, maxMs: number, random: () => number = Math.random): number {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(exp / 2 + random() * (exp / 2));
}

/** Oculta credenciales de una URL AMQP para logs. */
export function redactUrl(url: string): string {
  return url.replace(/\/\/[^@/]*@/, '//***@');
}
