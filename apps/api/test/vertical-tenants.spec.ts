import { INestApplication } from '@nestjs/common';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createConfiguredApp } from '../src/main';
import { bearer, login } from './helpers/auth';

/**
 * Organizaciones de demostración por vertical (datos sintéticos de database/dev/03, 05 y 11):
 *  - Acme (acme-fin-co) es ahora un centro de contacto de telecomunicaciones (móvil, internet y TV hogar).
 *  - Banco Andino recibió todo el contenido bancario que tenía Acme; Banco de la Sabana atiende cuentas, CDT y
 *    transferencias; Recaudos del Pacífico gestiona cobranza por cuenta de terceros.
 * Comprueba el contenido de cada una y que ninguna ve datos de otra (API y RLS con el rol de la aplicación).
 */
const T = {
  acme: { id: '11111111-1111-1111-1111-111111111111', slug: 'acme-fin-co', sup: 'supervisor@acmefin.co' },
  andino: { id: '33333333-1111-1111-1111-111111111111', slug: 'banco-andino-co', sup: 'supervisor@bancoandino.test' },
  sabana: { id: '44444444-1111-1111-1111-111111111111', slug: 'banco-sabana-co', sup: 'supervisor@bancosabana.test' },
  recaudos: { id: '55555555-1111-1111-1111-111111111111', slug: 'recaudos-pacifico-co', sup: 'supervisor@recaudospacifico.test' },
} as const;
type Key = keyof typeof T;

describe('Organizaciones por vertical — contenido y aislamiento', () => {
  let app: INestApplication;
  const token: Partial<Record<Key, string>> = {};
  const appRole = new Pool({
    host: process.env.POSTGRES_HOST ?? 'localhost', port: Number(process.env.POSTGRES_PORT ?? 5432), database: process.env.POSTGRES_DB ?? 'omnicontact',
    user: process.env.OMNICONTACT_APP_USER ?? 'omnicontact_app_user', password: process.env.OMNICONTACT_APP_PASSWORD ?? 'omnicontact_app_dev', max: 2,
  });
  const http = () => app.getHttpServer();
  const get = (k: Key, url: string) => request(http()).get(url).set(bearer(token[k]!));
  const titles = async (k: Key) =>
    ((await get(k, '/api/v1/knowledge/documents?limit=100')).body.items as Array<{ title: string }>).map((d) => d.title).join(' | ');

  beforeAll(async () => {
    app = await createConfiguredApp();
    await app.init();
    for (const k of Object.keys(T) as Key[]) {
      const r = await login(http(), T[k].sup, T[k].slug);
      expect(r.status, `${k}: ${JSON.stringify(r.body)}`).toBe(201);
      token[k] = r.body.accessToken;
    }
  });
  afterAll(async () => {
    await appRole.end();
    await app?.close();
  });

  it('el selector de ingreso muestra las organizaciones con su vertical', async () => {
    const list = (await request(http()).get('/api/v1/auth/tenants')).body as Array<{ slug: string; displayName: string; industry: string }>;
    const by = Object.fromEntries(list.map((t) => [t.slug, t]));
    expect(by['acme-fin-co']).toMatchObject({ displayName: 'Acme Telecomunicaciones', industry: 'TELCO' });
    expect(by['banco-andino-co']).toMatchObject({ displayName: 'Banco Andino', industry: 'BANKING' });
    expect(by['banco-sabana-co']).toMatchObject({ displayName: 'Banco de la Sabana', industry: 'BANKING' });
    expect(by['recaudos-pacifico-co']).toMatchObject({ displayName: 'Recaudos del Pacífico', industry: 'COLLECTIONS' });
  });

  it('cada organización tiene el conocimiento de su negocio y nada del de las demás', async () => {
    const acme = await titles('acme');
    expect(acme).toMatch(/Internet Hogar/);
    expect(acme).not.toMatch(/Tarjeta|Token Digital|CDT|Acuerdos de Pago|Contacto Responsable/);
    const andino = await titles('andino');
    expect(andino).toMatch(/Reembolsos y Disputas de Tarjeta/);
    expect(andino).toMatch(/Token Digital/);
    expect(andino).not.toMatch(/Internet Hogar|CDT|Contacto Responsable/);
    const sabana = await titles('sabana');
    expect(sabana).toMatch(/CDT/);
    expect(sabana).toMatch(/Transferencias/);
    expect(sabana).not.toMatch(/Tarjeta|Internet Hogar|Contacto Responsable/);
    const recaudos = await titles('recaudos');
    expect(recaudos).toMatch(/Contacto Responsable con Deudores/);
    expect(recaudos).not.toMatch(/Tarjeta|Internet Hogar|CDT/);
  });

  it('cobranza: franjas y frecuencia de contacto quedan pendientes de definición legal (sin valores inventados)', async () => {
    const c = await appRole.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT platform.set_tenant_context($1::uuid, NULL::uuid, 'test-verticales')`, [T.recaudos.id]);
      const r = await c.query<{ content_text: string }>(`SELECT content_text FROM knowledge.document_chunks WHERE section_title = 'Franjas y Frecuencia de Contacto'`);
      expect(r.rows).toHaveLength(1);
      expect(r.rows[0].content_text).toMatch(/pendientes de definición por el área legal \(Ley 2300 de 2023\)/);
      expect(r.rows[0].content_text).not.toMatch(/\d{1,2}:\d{2}|\d+\s*(veces|llamadas|contactos)/);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('la API no entrega conversaciones de otra organización (404) y cada bandeja es solo propia', async () => {
    const convs: Partial<Record<Key, string[]>> = {};
    for (const k of Object.keys(T) as Key[]) {
      const r = await get(k, '/api/v1/conversations?limit=100');
      expect(r.status).toBe(200);
      convs[k] = (r.body.items as Array<{ id: string }>).map((x) => x.id);
      expect(convs[k]!.length).toBeGreaterThan(0);
    }
    const all = Object.values(convs).flat();
    expect(new Set(all).size).toBe(all.length); // ningún id aparece en dos organizaciones
    for (const [from, to] of [['andino', 'acme'], ['acme', 'andino'], ['sabana', 'andino'], ['recaudos', 'sabana'], ['andino', 'recaudos']] as Array<[Key, Key]>) {
      expect((await get(from, `/api/v1/conversations/${convs[to]![0]}`)).status, `${from} → ${to}`).toBe(404);
    }
  });

  it('RLS: con el rol de la aplicación, el contexto de una organización no ve filas de otra', async () => {
    const c = await appRole.connect();
    try {
      for (const k of Object.keys(T) as Key[]) {
        await c.query('BEGIN');
        await c.query(`SELECT platform.set_tenant_context($1::uuid, NULL::uuid, 'test-verticales')`, [T[k].id]);
        const r = await c.query<{ foreign: number; own: number }>(
          `SELECT (SELECT count(*) FROM conversation.conversations WHERE tenant_id <> $1::uuid)::int
                + (SELECT count(*) FROM knowledge.knowledge_documents WHERE tenant_id <> $1::uuid)::int
                + (SELECT count(*) FROM crm.contacts WHERE tenant_id <> $1::uuid)::int
                + (SELECT count(*) FROM cases.pqrs_cases WHERE tenant_id <> $1::uuid)::int AS foreign,
                  (SELECT count(*) FROM conversation.conversations)::int AS own`,
          [T[k].id],
        );
        await c.query('ROLLBACK');
        expect(r.rows[0].foreign, k).toBe(0);
        expect(r.rows[0].own, k).toBeGreaterThan(0);
      }
    } finally {
      c.release();
    }
  });
});
