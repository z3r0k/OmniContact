import { poolTimeouts } from '../database/availability';
import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { registerPoolGauges } from '../observability/metrics';
import { guardPool } from '../database/pool-guard';
import { currentTraceparent } from '../observability/trace-context';

/**
 * Acceso a la base del worker con el rol `omnicontact_worker_user` (NOBYPASSRLS).
 * Toda operación de negocio corre en una transacción con contexto de tenant (RLS).
 * Sin contexto solo se invocan las funciones SECURITY DEFINER acotadas del script 24
 * (listas de organizaciones con trabajo pendiente y conteos).
 */
export class WorkerDb {
  readonly pool: Pool;

  constructor(pool?: Pool) {
    this.pool =
      pool ??
      new Pool({
        host: process.env.POSTGRES_HOST ?? 'localhost',
        port: Number(process.env.POSTGRES_PORT ?? 5432),
        database: process.env.POSTGRES_DB ?? 'omnicontact',
        user: process.env.OMNICONTACT_WORKER_USER ?? 'omnicontact_worker_user',
        password: process.env.OMNICONTACT_WORKER_PASSWORD ?? '',
        max: Number(process.env.MESSAGING_DB_POOL ?? 10),
        idleTimeoutMillis: 30_000,
        application_name: 'omnicontact-worker',
        ...poolTimeouts(), // F13-15
      });
    guardPool('worker', this.pool);
    if (!pool) registerPoolGauges('worker', this.pool);
  }

  query<T extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<T>> {
    return this.pool.query<T>(text, params);
  }

  /**
   * Transacción con contexto de tenant. `timeoutMs` acota la duración: si se excede, la
   * conexión se descarta (no hay COMMIT) y se lanza un error transitorio.
   */
  async withTenantTx<T>(
    tenantId: string,
    correlationId: string | null,
    fn: (client: PoolClient) => Promise<T>,
    timeoutMs?: number,
  ): Promise<T> {
    const client = await this.pool.connect();
    let broken = false;
    try {
      await client.query('BEGIN');
      if (timeoutMs) await client.query(`SELECT set_config('statement_timeout', $1, true)`, [String(timeoutMs)]);
      await client.query(
        "SELECT platform.set_tenant_context($1::uuid, NULL, $2::text), set_config('app.traceparent', $3::text, true)",
        [tenantId, correlationId, currentTraceparent()],
      );
      const work = fn(client);
      const result = timeoutMs ? await withTimeout(work, timeoutMs) : await work;
      await client.query('COMMIT');
      return result;
    } catch (err) {
      if (err instanceof HandlerTimeoutError) broken = true;
      else await client.query('ROLLBACK').catch(() => (broken = true));
      throw err;
    } finally {
      // Una conexión con trabajo en curso (timeout) se destruye: PostgreSQL revierte la transacción.
      client.release(broken ? true : undefined);
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export class HandlerTimeoutError extends Error {
  constructor(ms: number) {
    super(`El procesamiento superó ${ms} ms`);
    this.name = 'HandlerTimeoutError';
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new HandlerTimeoutError(ms)), ms);
    work.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}
