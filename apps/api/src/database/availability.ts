/**
 * F13-15 — Base de datos caída o inalcanzable.
 *
 * Sin tiempo máximo de conexión, `pg.Pool` deja la petición esperando un cliente hasta que quien llama se rinde
 * (en la auditoría, 8 de 300 peticiones colgadas hasta los 30 s del cliente). Con estos límites, la petición falla
 * pronto y el filtro global responde 503 con `Retry-After`, en lugar de un 500 que parece un fallo del programa.
 */

/** Tiempo máximo para obtener una conexión nueva (ms). */
export const DB_CONNECT_TIMEOUT_MS = positive(process.env.DB_CONNECT_TIMEOUT_MS, 5_000);
/**
 * Tiempo máximo de una consulta en el cliente (ms). Va por encima del `statement_timeout` del servidor (15 s), que
 * sigue siendo el límite normal; este solo actúa si el servidor deja de responder sin cerrar la conexión.
 */
export const DB_QUERY_TIMEOUT_MS = positive(process.env.DB_QUERY_TIMEOUT_MS, 20_000);
/** Segundos que se sugieren al cliente antes de reintentar. */
export const DB_RETRY_AFTER_S = 5;

export const poolTimeouts = () => ({ connectionTimeoutMillis: DB_CONNECT_TIMEOUT_MS, query_timeout: DB_QUERY_TIMEOUT_MS });

/** Errores de red y SQLSTATE que significan «la base no está disponible ahora», no un fallo de la petición. */
const NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE']);
const SQLSTATES = new Set([
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now (arrancando o en recuperación)
  '53300', // too_many_connections
  '08000', '08001', '08003', '08004', '08006', // conexión
]);
const MESSAGES = [
  /timeout exceeded when trying to connect/i,
  /Connection terminated/i,
  /Query read timeout/i,
  /Client has encountered a connection error/i,
];

export function isDatabaseUnavailable(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; message?: unknown };
  if (typeof e.code === 'string' && (NETWORK_CODES.has(e.code) || SQLSTATES.has(e.code))) return true;
  return typeof e.message === 'string' && MESSAGES.some((re) => re.test(e.message as string));
}

function positive(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
