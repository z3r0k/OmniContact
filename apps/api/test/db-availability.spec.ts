import { createServer, Server, Socket } from 'node:net';
import { AddressInfo } from 'node:net';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GlobalExceptionFilter } from '../src/common/filters/http-exception.filter';
import { DB_CONNECT_TIMEOUT_MS, isDatabaseUnavailable, poolTimeouts } from '../src/database/availability';

/**
 * F13-15 — Con la base caída, la API responde pronto 503 con reintento, no 500 ni una espera sin fin.
 * La «base» que acepta la conexión y nunca contesta es un servidor TCP local de esta prueba (no hay mock de pg).
 */
let silent: Server;
let port = 0;
const sockets: Socket[] = [];

beforeAll(async () => {
  silent = createServer((s) => { sockets.push(s); }); // acepta y nunca responde, como un servidor colgado
  await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
  port = (silent.address() as AddressInfo).port;
});
afterAll(async () => {
  sockets.forEach((s) => s.destroy());
  await new Promise<void>((r) => silent.close(() => r()));
});

function respond(exception: unknown) {
  const out: { status?: number; body?: any; headers: Record<string, string> } = { headers: {} };
  const res = {
    setHeader: (k: string, v: string) => { out.headers[k.toLowerCase()] = v; },
    status: (s: number) => { out.status = s; return res; },
    json: (b: unknown) => { out.body = b; return res; },
  };
  const host = { switchToHttp: () => ({ getResponse: () => res, getRequest: () => ({ url: '/api/v1/conversations', headers: {} }) }) };
  new GlobalExceptionFilter().catch(exception, host as never);
  return out;
}

describe('F13-15 — base de datos no disponible', () => {
  it('el pool deja de esperar al cumplirse el tiempo máximo de conexión', async () => {
    const pool = new Pool({ host: '127.0.0.1', port, user: 'x', password: 'x', database: 'x', max: 2, ...poolTimeouts() });
    pool.on('error', () => undefined);
    const t0 = Date.now();
    const err = await pool.query('SELECT 1').then(() => null, (e: unknown) => e);
    const ms = Date.now() - t0;
    await pool.end().catch(() => undefined);
    expect(err).toBeTruthy();
    expect(isDatabaseUnavailable(err)).toBe(true);
    expect(ms).toBeGreaterThanOrEqual(DB_CONNECT_TIMEOUT_MS - 200);
    expect(ms).toBeLessThan(DB_CONNECT_TIMEOUT_MS + 3_000);
  }, 15_000);

  it('una conexión rechazada también se reconoce como base no disponible', async () => {
    const closed = createServer(); await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
    const closedPort = (closed.address() as AddressInfo).port; await new Promise<void>((r) => closed.close(() => r()));
    const pool = new Pool({ host: '127.0.0.1', port: closedPort, user: 'x', password: 'x', database: 'x', ...poolTimeouts() });
    const err = await pool.query('SELECT 1').then(() => null, (e: unknown) => e);
    await pool.end().catch(() => undefined);
    expect((err as { code?: string }).code).toBe('ECONNREFUSED');
    expect(isDatabaseUnavailable(err)).toBe(true);
  });

  it('el filtro global responde 503 con Retry-After y sin detalles internos', () => {
    for (const e of [
      Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:5432'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' }),
      Object.assign(new Error('the database system is starting up'), { code: '57P03' }),
      new Error('timeout exceeded when trying to connect'),
      new Error('Connection terminated unexpectedly'),
    ]) {
      const r = respond(e);
      expect(r.status).toBe(503);
      expect(r.headers['retry-after']).toBe('5');
      expect(r.body.code).toBe('DATABASE_UNAVAILABLE');
      expect(JSON.stringify(r.body)).not.toMatch(/ECONNREFUSED|10\.0\.0\.5|administrator|starting up/);
    }
  });

  it('los errores de la petición siguen con su código (no todo es 503)', () => {
    expect(respond(Object.assign(new Error('dup'), { code: '23505' })).status).toBe(409);
    expect(respond(Object.assign(new Error('rls'), { code: '42501' })).status).toBe(403);
    expect(respond(new Error('fallo del programa')).status).toBe(500);
    expect(isDatabaseUnavailable(Object.assign(new Error('x'), { code: '23505' }))).toBe(false);
  });
});
