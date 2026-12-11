import { createHmac, randomBytes, randomUUID } from 'crypto';
import { AddressInfo } from 'net';
import { INestApplication } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { apiDocsEnabled } from '../src/common/http-edge';
import { DatabaseService } from '../src/database/database.service';
import { createConfiguredApp } from '../src/main';
import { adminTokens } from './helpers/auth';
import { createGenericSandboxAccount } from './helpers/channels';
import { bearer, login } from './helpers/login';
import { newPerson } from './helpers/people';

/** F13-09, F13-10, F13-12 y F13-18 contra la API y la base reales, con los roles con los que conecta la aplicación. */
const run = Date.now().toString().slice(-8);
const ACME = '11111111-1111-1111-1111-111111111111';
const pool = (user: string, password: string) => new Pool({
  host: process.env.POSTGRES_HOST ?? 'localhost', port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB ?? 'omnicontact', user, password, max: 2,
});

describe('Endurecimiento Go-Live', () => {
  let app: INestApplication;
  let baseUrl = '';
  let sup = '';
  const roles = {
    api: pool(process.env.OMNICONTACT_APP_USER ?? 'omnicontact_app_user', process.env.OMNICONTACT_APP_PASSWORD ?? 'omnicontact_app_dev'),
    worker: pool(process.env.OMNICONTACT_WORKER_USER ?? 'omnicontact_worker_user', process.env.OMNICONTACT_WORKER_PASSWORD ?? 'omnicontact_worker_dev'),
  };
  const http = () => app.getHttpServer();

  beforeAll(async () => {
    app = await createConfiguredApp();
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${(http().address() as AddressInfo).port}`;
    sup = (await login(http(), 'supervisor@acmefin.co', 'acme-fin-co')).body.accessToken;
  });
  afterAll(async () => {
    await Promise.all(Object.values(roles).map((p) => p.end()));
    await app?.close();
  });

  /** Código SQLSTATE con el que la base responde; 'OK' si lo permite. Nunca deja cambios. */
  const attempt = async (p: Pool, sql: string, params: unknown[] = [], tenant = ACME): Promise<string> => {
    const c: PoolClient = await p.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT platform.set_tenant_context($1::uuid, NULL::uuid, 'test-endurecimiento')`, [tenant]);
      await c.query(sql, params);
      return 'OK';
    } catch (e) {
      return (e as { code?: string }).code ?? String(e);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  };

  describe.each(['api', 'worker'] as const)('F13-09 y F13-10: rol de base de datos de %s', (name) => {
    it('no lee los hashes de contraseña, ni por columna ni con *', async () => {
      expect(await attempt(roles[name], 'SELECT password_hash FROM iam.users LIMIT 1')).toBe('42501');
      expect(await attempt(roles[name], 'SELECT * FROM iam.users LIMIT 1')).toBe('42501');
      expect(await attempt(roles[name], `SELECT 1 FROM iam.users WHERE password_hash LIKE '$2%'`)).toBe('42501');
      expect(await attempt(roles[name], 'SELECT id, email, full_name FROM iam.users LIMIT 1')).toBe('OK');
    });

    it('no crea superadministradores ni modifica cuentas', async () => {
      expect(await attempt(roles[name], `INSERT INTO iam.users (email, full_name, is_platform_super_admin) VALUES ('x-${run}@acmefin.co', 'X', true)`)).toBe('42501');
      expect(await attempt(roles[name], 'UPDATE iam.users SET is_active = is_active')).toBe('42501');
    });

    it('no crea, cambia ni borra organizaciones, aunque fije el contexto a su gusto', async () => {
      const id = randomUUID();
      expect(await attempt(roles[name], `INSERT INTO platform.tenants (id, slug, legal_name, display_name) VALUES ($1, 'intruso-${run}', 'X', 'X')`, [id], id)).toBe('42501');
      expect(await attempt(roles[name], `UPDATE platform.tenants SET status = 'ACTIVE'`)).toBe('42501');
      expect(await attempt(roles[name], 'DELETE FROM platform.tenants')).toBe('42501');
      expect(await attempt(roles[name], 'SELECT id, default_timezone FROM platform.tenants')).toBe('OK');
    });

    it.each(['iam.permissions', 'channel.channels'])('el catálogo común %s es de solo lectura', async (t) => {
      expect(await attempt(roles[name], `DELETE FROM ${t}`)).toBe('42501');
      expect(await attempt(roles[name], `INSERT INTO ${t} DEFAULT VALUES`)).toBe('42501');
      expect(await attempt(roles[name], `SELECT * FROM ${t}`)).toBe('OK');
    });
  });

  it('F13-09: el alta de usuarios y su ingreso siguen funcionando', async () => {
    const p = await newPerson(http(), adminTokens().acmeAdmin, { slug: 'acme-fin-co', domain: 'acmefin.co' }, `endurecido-${run}`, 'AGENT');
    expect((await request(http()).get('/api/v1/me').set(bearer(p.token))).status).toBe(200);
    expect(await attempt(roles.worker, `INSERT INTO iam.users (email, full_name) VALUES ('w-${run}@acmefin.co', 'W')`)).toBe('42501');
  });

  describe('F13-12: exposición pública', () => {
    it('el contrato se publica en producción solo si se activa; fuera de ella, salvo que se apague', () => {
      const on = (NODE_ENV: string | undefined, API_DOCS_ENABLED?: string) => apiDocsEnabled({ NODE_ENV, API_DOCS_ENABLED });
      expect([on('production'), on('production', ''), on('production', '1'), on('production', 'true')]).toEqual([false, false, false, true]);
      expect([on('development'), on(undefined), on('development', 'false')]).toEqual([true, true, false]);
    });

    it('apagado, ninguna de sus rutas existe', async () => {
      const prev = process.env.API_DOCS_ENABLED;
      process.env.API_DOCS_ENABLED = 'false';
      const closed = await createConfiguredApp();
      try {
        await closed.init();
        for (const path of ['/api/docs', '/api/docs/', '/api/docs-json', '/api/docs-yaml', '/api/docs/swagger-ui-init.js']) {
          expect([path, (await request(closed.getHttpServer()).get(path)).status]).toEqual([path, 404]);
        }
      } finally {
        await closed.close();
        if (prev === undefined) delete process.env.API_DOCS_ENABLED; else process.env.API_DOCS_ENABLED = prev;
      }
    });

    it('sin base de datos la salud responde 503 y no explica por qué', async () => {
      const spy = vi.spyOn(app.get(DatabaseService), 'ping').mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.0.0.5:5432'));
      const r = await request(http()).get('/api/v1/health');
      spy.mockRestore();
      expect(r.status).toBe(503);
      expect(JSON.stringify(r.body)).not.toMatch(/ECONNREFUSED|5432|postgres/i);
      expect((await request(http()).get('/api/v1/health')).status).toBe(200);
    });
  });

  describe('F13-18: datos mal formados', () => {
    const post = (path: string, raw: string | Buffer, headers: Record<string, string> = {}) =>
      fetch(baseUrl + path, { method: 'POST', body: raw as BodyInit, headers: { 'content-type': 'application/json', authorization: `Bearer ${sup}`, ...headers } });

    it('carácter nulo en la consulta, en la ruta y en el cuerpo → 4xx', async () => {
      const q = await fetch(`${baseUrl}/api/v1/auth/tenants?email=a%00b`);
      expect([q.status, (await q.json()).title]).toEqual([400, 'InvalidCharacter']);
      const path = await fetch(`${baseUrl}/api/v1/contacts/a%00b`, { headers: bearer(sup) });
      expect(path.status).toBeGreaterThanOrEqual(400);
      expect(path.status).toBeLessThan(500);
      const b = await post('/api/v1/contacts', '{"fullName":"a\\u0000b","identities":[]}');
      expect(b.status).toBeGreaterThanOrEqual(400);
      expect(b.status).toBeLessThan(500);
    });

    it('número fuera de rango en los filtros de las listas → 400', async () => {
      for (const path of ['conversations', 'contacts', 'knowledge/documents', 'qa/evaluations', 'admin/users']) {
        const r = await request(http()).get(`/api/v1/${path}?limit=99999999999999999999&offset=99999999999999999999`).set(bearer(adminTokens().acmeAdmin));
        expect([path, r.status]).toEqual([path, 400]);
      }
    });

    it('cuerpo mayor de 1 MB → 413 y charset no admitido → 415, con su código de correlación', async () => {
      for (const path of ['/api/v1/contacts', `/webhooks/inbound/${randomUUID()}`]) {
        const r = await post(path, JSON.stringify({ a: 'x'.repeat(2_000_000) }), { 'x-correlation-id': `grande-${run}` });
        const body = await r.json();
        expect([r.status, body.correlationId]).toEqual([413, `grande-${run}`]);
        expect(JSON.stringify(body)).not.toMatch(/node_modules|raw-body|limit/i);
      }
      expect((await post('/api/v1/contacts', '{}', { 'content-type': 'application/json; charset=foo' })).status).toBe(415);
    });

    it('un aviso firmado de 150 KB se acepta y se guarda; con la firma alterada, no', async () => {
      const secret = randomBytes(24).toString('hex');
      const account = await createGenericSandboxAccount(app, adminTokens().acmeAdmin, { secretEnv: 'GOLIVE_BIG_SECRET', secret, label: 'grande' });
      const from = `+5734${run}`;
      const raw = JSON.stringify({ eventId: randomUUID(), from, fromName: 'Cliente sintético', text: `aviso grande ${run}`, occurredAt: new Date(Date.now() - 1000).toISOString(), metadata: { relleno: 'ñ'.repeat(75_000) } });
      expect(Buffer.byteLength(raw)).toBeGreaterThan(150_000);
      const ts = String(Math.floor(Date.now() / 1000));
      const signature = `sha256=${createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex')}`;
      const path = `/webhooks/inbound/${account}`;
      expect((await post(path, raw.replace('aviso', 'avisa'), { 'x-omnicontact-timestamp': ts, 'x-omnicontact-signature': signature })).status).toBe(401);
      const ok = await post(path, raw, { 'x-omnicontact-timestamp': ts, 'x-omnicontact-signature': signature });
      expect(ok.status).toBeLessThan(300);
      const saved = await app.get(DatabaseService).withTenantTx({ tenantId: ACME, actorId: null, correlationId: 'test-endurecimiento' }, (c) =>
        c.query<{ body_text: string; full_name: string }>(
          `SELECT m.body_text, ct.full_name FROM conversation.messages m JOIN crm.contacts ct ON ct.id = m.sender_contact_id WHERE m.body_text LIKE $1`, [`%grande ${run}`]));
      expect(saved.rows).toEqual([{ body_text: `aviso grande ${run}`, full_name: 'Cliente sintético' }]);
    });
  });
});
