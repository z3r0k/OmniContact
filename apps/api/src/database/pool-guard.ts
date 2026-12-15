import type { Pool } from 'pg';
import { metrics, ValueType } from '@opentelemetry/api';
import { componentLogger } from '../messaging/log';

const log = componentLogger('database');

/**
 * Fase 12 — un cliente OCIOSO del pool puede recibir un error cuando PostgreSQL se reinicia,
 * hace failover o termina la conexión (57P01, ECONNRESET). Sin manejador, `pg.Pool` emite
 * 'error' sin escucha y Node termina el proceso (observado en el simulacro de reinicio del
 * 2026-12-10: el worker cayó). Con el manejador, el cliente se descarta y el pool abre uno
 * nuevo en la siguiente consulta. Se registra solo el código, sin mensaje ni datos.
 */
export function guardPool(poolName: string, pool: Pool): Pool {
  if (pool.listenerCount('error') > 0) return pool;
  const counter = metrics.getMeter('omnicontact', '2.0.0').createCounter('omnicontact.db.pool.idle_client_errors', {
    description: 'Errores de clientes ociosos del pool (reinicio, failover o conexión terminada)',
    valueType: ValueType.INT,
  });
  pool.on('error', (err: Error & { code?: string }) => {
    const code = typeof err.code === 'string' ? err.code.slice(0, 20) : 'UNKNOWN';
    counter.add(1, { pool: poolName, code });
    log.log('warn', 'db.pool_idle_client_error', { pool: poolName, code });
  });
  // F13-15 (§22): un cliente PRESTADO (transacción en curso, o el LISTEN del adaptador de tiempo real) no tiene la
  // escucha del pool; si PostgreSQL corta la conexión, pg emite 'error' en el cliente y, sin escucha, Node termina el
  // proceso (observado en la prueba de base caída: API y worker «exited»). La consulta en curso ya recibe el error;
  // aquí solo se registra el código y el pool descarta el cliente al liberarlo (`_queryable` = false).
  // Solo mientras está prestado: ocioso, ya lo cubre la escucha del pool (sin registrar dos veces).
  const onBorrowedError = (err: Error & { code?: string }) => {
    const code = typeof err.code === 'string' ? err.code.slice(0, 20) : 'UNKNOWN';
    counter.add(1, { pool: poolName, code, state: 'checked_out' });
    log.log('warn', 'db.pool_client_error', { pool: poolName, code });
  };
  pool.on('acquire', (client) => {
    if (!client.listeners('error').includes(onBorrowedError)) client.on('error', onBorrowedError);
  });
  pool.on('release', (_err, client) => client.removeListener('error', onBorrowedError));
  return pool;
}
