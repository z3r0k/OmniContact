import { INestApplication } from '@nestjs/common';
import { randomBytes, randomInt } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rateLimitKey, rateLimitStore } from '../src/common/rate-limit';
import { createConfiguredApp } from '../src/main';

/**
 * M26-004 — El límite de intentos se comparte entre instancias de la API (PostgreSQL real, migración 45).
 * Dos API en el mismo proceso simulan dos réplicas detrás de un balanceador. La IP de cliente es una dirección
 * de documentación (RFC 5737) distinta en cada corrida, para no heredar cupos de corridas anteriores.
 */
const prev = { store: process.env.RATE_LIMIT_STORE, trust: process.env.TRUST_PROXY };
const clientIp = `198.51.100.${randomInt(1, 254)}`;
// Un correo distinto por intento: el bloqueo por cuenta (5 fallos → AUTH_LOCKED) no debe confundirse con el límite por IP
const email = () => `nadie.${randomBytes(4).toString('hex')}@sin-cuenta.test`;

describe('M26-004 — límite de intentos compartido entre instancias', () => {
  let a: INestApplication;
  let b: INestApplication;

  beforeAll(async () => {
    process.env.RATE_LIMIT_STORE = 'database';
    process.env.TRUST_PROXY = '1'; // un proxy propio delante: la IP del cliente sale de X-Forwarded-For
    a = await createConfiguredApp(); await a.init();
    b = await createConfiguredApp(); await b.init();
  });
  afterAll(async () => {
    await a?.close(); await b?.close();
    for (const [k, v] of [['RATE_LIMIT_STORE', prev.store], ['TRUST_PROXY', prev.trust]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  const attempt = (app: INestApplication) => request(app.getHttpServer()).post('/api/v1/auth/session')
    .set('X-Forwarded-For', clientIp).send({ email: email(), password: 'NoEsLaClave-2026', tenantSlug: 'acme-fin-co' });

  it('repartir intentos entre dos instancias no multiplica el cupo (20 por minuto en el ingreso)', async () => {
    const statuses: number[] = [];
    const codes: unknown[] = [];
    for (let i = 0; i < 26; i++) {
      const r = await attempt(i % 2 === 0 ? a : b);
      statuses.push(r.status);
      if (r.status === 429) codes.push(r.body?.code);
    }
    expect(statuses.slice(0, 20).every((s) => s === 401), JSON.stringify(statuses)).toBe(true);
    expect(statuses.slice(20).every((s) => s === 429), JSON.stringify(statuses)).toBe(true);
    // El 429 es del límite por IP, no del bloqueo de una cuenta
    expect(codes.includes('AUTH_LOCKED'), JSON.stringify(codes)).toBe(false);
    // Otra IP no hereda el cupo agotado
    const other = await request(b.getHttpServer()).post('/api/v1/auth/session').set('X-Forwarded-For', `203.0.113.${randomInt(1, 254)}`)
      .send({ email: email(), password: 'NoEsLaClave-2026', tenantSlug: 'acme-fin-co' });
    expect(other.status).toBe(401);
  });

  it('la base guarda solo la huella, nunca la IP, y la API no puede leer ni escribir la tabla', async () => {
    const key = rateLimitKey(clientIp, '/api/v1/auth/session', 20, 60_000);
    const app = a.get((await import('../src/database/database.service')).DatabaseService);
    const read = await app.authQuery('SELECT count(*) FROM platform.rate_limit_counters').then(() => 'leyó', (e: { code?: string }) => e.code);
    expect(read).toBe('42501');
    const write = await app.authQuery(`INSERT INTO platform.rate_limit_counters (bucket_key, window_ms, window_start) VALUES ($1, 60000, now())`, ['0'.repeat(64)])
      .then(() => 'escribió', (e: { code?: string }) => e.code);
    expect(write).toBe('42501');
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).not.toContain(clientIp);
  });

  it('la ventana caduca: en una ventana nueva el contador vuelve a empezar', async () => {
    const app = a.get((await import('../src/database/database.service')).DatabaseService);
    const key = randomBytes(32).toString('hex');
    const hit = async () => Number((await app.authQuery<{ n: number }>('SELECT platform.rate_limit_hit($1, $2) AS n', [key, 1000])).rows[0].n);
    const first = [await hit(), await hit(), await hit()];
    expect(first[2]).toBeGreaterThanOrEqual(3);
    await new Promise((r) => setTimeout(r, 2_200)); // más de dos ventanas de 1 s: la anterior ya no pesa
    expect(await hit()).toBe(1);
    // Valores inválidos se rechazan
    expect(await app.authQuery('SELECT platform.rate_limit_hit($1, $2)', ['no-es-huella', 1000]).then(() => 'ok', (e: { code?: string }) => e.code)).toBe('22023');
    expect(await app.authQuery('SELECT platform.rate_limit_hit($1, $2)', [key, 10]).then(() => 'ok', (e: { code?: string }) => e.code)).toBe('22023');
  });

  it('la memoria solo se admite fuera de producción', () => {
    const env = { store: process.env.RATE_LIMIT_STORE, node: process.env.NODE_ENV };
    try {
      process.env.RATE_LIMIT_STORE = 'memory'; process.env.NODE_ENV = 'production';
      expect(() => rateLimitStore()).toThrow(/no se admite en producción/);
      process.env.RATE_LIMIT_STORE = 'redis';
      expect(() => rateLimitStore()).toThrow(/database.*memory/);
    } finally {
      process.env.RATE_LIMIT_STORE = env.store; process.env.NODE_ENV = env.node;
    }
  });
});
