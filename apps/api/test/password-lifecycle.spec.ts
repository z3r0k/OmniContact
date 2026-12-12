import { INestApplication } from '@nestjs/common';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PasswordService } from '../src/auth/password.service';
import { createConfiguredApp } from '../src/main';
import { adminTokens, bearer } from './helpers/auth';
import { login } from './helpers/login';

/**
 * F13-21 — Ciclo de vida de la contraseña con API y PostgreSQL reales.
 * DOBLE DE PRUEBA IDENTIFICADO: el envío a Brevo se reemplaza por una función que guarda el correo y responde
 * como la API documentada (201 con messageId). No sale ningún correo. El modo sin correo (enlace mostrado una
 * vez al administrador) lo usan todas las demás suites a través de helpers/users.ts.
 */
const run = Date.now().toString().slice(-8);
const ORG = { slug: 'acme-fin-co', domain: 'acmefin.co' };

interface Sent { url: string; apiKey: string; body: { to: Array<{ email: string }>; subject: string; textContent: string; htmlContent: string; sender: { email: string } } }

describe('F13-21 — contraseñas: alta, restablecimiento y cambio', () => {
  let app: INestApplication;
  let passwords: PasswordService;
  let pool: Pool;
  const outbox: Sent[] = [];
  let providerStatus = 201;
  const http = () => app.getHttpServer();
  const admin = () => adminTokens().acmeAdmin;
  const post = (u: string, b: object, token?: string) => {
    const r = request(http()).post(u);
    return (token ? r.set(bearer(token)) : r).send(b);
  };
  const tokenFrom = (m: Sent) => /#token=([A-Za-z0-9_-]{43})/.exec(m.body.textContent)![1];
  const db = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows;

  async function newUser(label: string, fullName: string) {
    const email = `f1321.${label}.${run}@${ORG.domain}`;
    const before = outbox.length;
    const created = await post('/api/v1/admin/users', { email, fullName }, admin());
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(outbox.length).toBe(before + 1);
    return { id: created.body.id as string, email, created, mail: outbox[outbox.length - 1] };
  }

  beforeAll(async () => {
    Object.assign(process.env, {
      PASSWORD_MAIL_PROVIDER: 'BREVO',
      PASSWORD_MAIL_FROM: 'no-reply@omni.test',
      PASSWORD_MAIL_API_KEY_REF: 'env://F1321_BREVO_KEY',
      F1321_BREVO_KEY: 'clave-sintetica-de-prueba',
      PASSWORD_MAIL_API_BASE: 'http://127.0.0.1:9',
      PUBLIC_WEB_URL: 'http://localhost:5173',
    });
    app = await createConfiguredApp();
    await app.init();
    passwords = app.get(PasswordService);
    passwords.fetchImpl = async (url, init) => {
      outbox.push({ url, apiKey: init.headers['api-key'], body: JSON.parse(init.body) });
      const ok = providerStatus === 201;
      return { status: providerStatus, headers: { get: () => null },
        text: async () => JSON.stringify(ok ? { messageId: `<prueba-${outbox.length}@relay.test>` } : { code: 'unauthorized', message: 'Key not found' }) };
    };
    pool = new Pool({ host: process.env.POSTGRES_HOST ?? '127.0.0.1', port: Number(process.env.POSTGRES_PORT ?? 5432),
      database: process.env.POSTGRES_DB ?? 'omnicontact', user: 'postgres', password: process.env.TEST_DB_SUPERUSER_PASSWORD, max: 2 });
  }, 60_000);

  afterAll(async () => {
    for (const k of ['PASSWORD_MAIL_PROVIDER', 'PASSWORD_MAIL_FROM', 'PASSWORD_MAIL_API_KEY_REF', 'F1321_BREVO_KEY', 'PASSWORD_MAIL_API_BASE', 'PUBLIC_WEB_URL']) delete process.env[k];
    await pool?.end();
    await app?.close();
  });

  it('PW-01: el alta no acepta contraseña y envía un enlace de activación; sin elegirla no se puede entrar', async () => {
    const rejected = await post('/api/v1/admin/users', { email: `f1321.x.${run}@${ORG.domain}`, fullName: 'Con clave', password: 'ClaveElegida2026!' }, admin());
    expect(rejected.status).toBe(400);
    expect(rejected.body.code).toBe('PASSWORD_SET_BY_USER');

    const u = await newUser('alta', 'Rocío Activación');
    expect(u.created.body.activation).toMatchObject({ delivery: 'EMAIL', deliveryStatus: 'SENT', deliveryError: null });
    expect(u.created.body.activation.code).toBeUndefined();
    expect(u.mail.url).toBe('http://127.0.0.1:9/v3/smtp/email');
    expect(u.mail.apiKey).toBe('clave-sintetica-de-prueba');
    expect(u.mail.body.to).toEqual([{ email: u.email }]);
    expect(u.mail.body.subject).toBe('Activa tu cuenta de OmniContact');
    expect(u.mail.body.textContent).toContain('vence en 72 horas');
    // El enlace va como texto: nada que el proveedor pueda reescribir con su seguimiento de clics
    expect(u.mail.body.htmlContent).not.toMatch(/<a\s/i);
    const token = tokenFrom(u.mail);
    expect(u.mail.body.textContent).toContain(`http://localhost:5173/password/set#token=${token}`);

    expect((await login(http(), u.email, ORG.slug, 'Cualquiera2026!!')).status).toBe(401);
    // En la base solo hay una huella; la bitácora no guarda el enlace
    const stored = await db(`SELECT token_hash, delivery_status, provider_message_id FROM iam.password_tokens WHERE user_id = $1`, [u.id]);
    expect(stored).toHaveLength(1);
    expect(stored[0].token_hash).not.toContain(token);
    expect(stored[0]).toMatchObject({ delivery_status: 'SENT' });
    expect(stored[0].provider_message_id).toMatch(/^prueba-\d+@relay\.test$/);
    const audit = await db(`SELECT action, after_redacted::text AS a FROM audit.audit_events WHERE resource_id = $1`, [u.id]);
    expect(audit.map((x) => x.action)).toContain('AUTH_PASSWORD_ACTIVATION_ISSUED');
    expect(audit.some((x) => x.a?.includes(token))).toBe(false);

    const list = await request(http()).get(`/api/v1/admin/users?search=${encodeURIComponent(u.email)}`).set(bearer(admin()));
    expect(list.body.items[0]).toMatchObject({ has_password: false, pending_password: { purpose: 'ACTIVATION', delivery: 'EMAIL', deliveryStatus: 'SENT' } });
    expect(JSON.stringify(list.body)).not.toContain(token);
  });

  it('PW-02: el enlace aplica las reglas, sirve una vez y deja entrar', async () => {
    const u = await newUser('reglas', 'Mateo Reglas');
    const token = tokenFrom(u.mail);
    const bad = async (newPassword: string) => (await post('/api/v1/auth/password/setup', { token, newPassword })).body;
    expect((await bad('Corta2026!')).code).toBe('PASSWORD_POLICY');
    expect((await bad('OmniContact2026!')).extensions.problems).toContain('Es una clave publicada de demostración.');
    expect((await bad('MiClaveMateo2026!')).extensions.problems).toContain('No puede contener tu nombre.');
    expect((await bad(`${'ñ'.repeat(40)}`)).extensions.problems.join(' ')).toMatch(/72 bytes/);
    expect((await post('/api/v1/auth/password/setup', { token: 'x'.repeat(43), newPassword: 'ClaveValida2026!!' })).body.code).toBe('PASSWORD_TOKEN_INVALID');

    const ok = await post('/api/v1/auth/password/setup', { token, newPassword: 'ClaveValida2026!!' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body).toEqual({ purpose: 'ACTIVATION' });
    expect((await post('/api/v1/auth/password/setup', { token, newPassword: 'OtraClave2026!!' })).body.code).toBe('PASSWORD_TOKEN_INVALID');
    expect((await login(http(), u.email, ORG.slug, 'ClaveValida2026!!')).status).toBe(201);
    const audit = await db(`SELECT action FROM audit.audit_events WHERE resource_id = $1 ORDER BY occurred_at`, [u.id]);
    expect(audit.map((x) => x.action)).toContain('AUTH_PASSWORD_SET');
  });

  it('PW-03: cambiar la propia contraseña pide la actual y cierra todas las sesiones', async () => {
    const u = await newUser('cambio', 'Lucía Cambio');
    await post('/api/v1/auth/password/setup', { token: tokenFrom(u.mail), newPassword: 'PrimeraClave2026!' });
    const s1 = (await login(http(), u.email, ORG.slug, 'PrimeraClave2026!')).body.accessToken as string;
    const s2 = (await login(http(), u.email, ORG.slug, 'PrimeraClave2026!')).body.accessToken as string;
    const change = (b: object, token = s1) => post('/api/v1/auth/password/change', b, token);
    expect((await change({ currentPassword: 'Equivocada2026!!', newPassword: 'SegundaClave2026!' })).body.code).toBe('PASSWORD_CURRENT_INVALID');
    expect((await change({ currentPassword: 'PrimeraClave2026!', newPassword: 'PrimeraClave2026!' })).body.code).toBe('PASSWORD_REUSED');
    expect((await change({ currentPassword: 'PrimeraClave2026!', newPassword: 'corta' })).body.code).toBe('PASSWORD_POLICY');
    const ok = await change({ currentPassword: 'PrimeraClave2026!', newPassword: 'SegundaClave2026!' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.revokedSessions).toBeGreaterThanOrEqual(2);
    for (const t of [s1, s2]) expect((await request(http()).get('/api/v1/me').set(bearer(t))).status).toBe(401);
    expect((await login(http(), u.email, ORG.slug, 'PrimeraClave2026!')).status).toBe(401);
    expect((await login(http(), u.email, ORG.slug, 'SegundaClave2026!')).status).toBe(201);
  });

  it('PW-04: un administrador restablece la contraseña de otra persona: la anula, cierra sus sesiones y envía un enlace', async () => {
    const u = await newUser('reset', 'Andrea Restablecer');
    await post('/api/v1/auth/password/setup', { token: tokenFrom(u.mail), newPassword: 'ClaveAnterior2026!' });
    const session = (await login(http(), u.email, ORG.slug, 'ClaveAnterior2026!')).body.accessToken as string;
    const reset = (id: string, b: object, token = admin()) => post(`/api/v1/admin/users/${id}/password/reset`, b, token);

    expect((await reset(u.id, { reason: 'corto' })).status).toBe(400);
    expect((await reset(u.id, { reason: 'Prueba sin permiso' }, session)).status).toBe(403);
    const me = (await request(http()).get('/api/v1/me').set(bearer(admin()))).body as { userId?: string; id?: string };
    expect((await reset((me.userId ?? me.id)!, { reason: 'Intento sobre la propia cuenta' })).body.code).toBe('PASSWORD_SELF_RESET_BY_ADMIN');
    // Persona de otra organización: no existe para este administrador
    const nova = (await db(`SELECT m.user_id FROM iam.user_tenant_memberships m JOIN platform.tenants t ON t.id = m.tenant_id WHERE t.slug = 'nova-health-mx' LIMIT 1`))[0].user_id;
    expect((await reset(nova, { reason: 'Persona de otra organización' })).status).toBe(404);

    const before = outbox.length;
    const ok = await reset(u.id, { reason: 'La persona reporta acceso sospechoso' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body).toMatchObject({ delivery: 'EMAIL', deliveryStatus: 'SENT' });
    expect(outbox.length).toBe(before + 1);
    const mail = outbox[outbox.length - 1];
    expect(mail.body.subject).toBe('Elige una contraseña nueva para OmniContact');
    expect((await request(http()).get('/api/v1/me').set(bearer(session))).status).toBe(401);
    expect((await login(http(), u.email, ORG.slug, 'ClaveAnterior2026!')).status).toBe(401);
    expect((await post('/api/v1/auth/password/setup', { token: tokenFrom(mail), newPassword: 'ClaveRenovada2026!' })).status).toBe(201);
    expect((await login(http(), u.email, ORG.slug, 'ClaveRenovada2026!')).status).toBe(201);
    const audit = await db(`SELECT reason FROM audit.audit_events WHERE resource_id = $1 AND action = 'AUTH_PASSWORD_RESET_BY_ADMIN'`, [u.id]);
    expect(audit).toEqual([{ reason: 'La persona reporta acceso sospechoso' }]);
  });

  it('PW-05: «olvidé mi contraseña» responde igual exista o no la cuenta o esté suspendida, limita los pedidos y no cambia la clave hasta usar el enlace', async () => {
    const u = await newUser('olvido', 'Tomás Olvido');
    await post('/api/v1/auth/password/setup', { token: tokenFrom(u.mail), newPassword: 'ClaveVigente2026!' });
    const forgot = async (email: string) => {
      const r = await post('/api/v1/auth/password/forgot', { email });
      await passwords.lastBackground;
      return r;
    };
    const before = outbox.length;
    const unknown = await forgot(`nadie.${run}@${ORG.domain}`);
    const known = await forgot(u.email.toUpperCase());
    expect(unknown.status).toBe(202);
    expect(known.status).toBe(202);
    expect(known.body).toEqual(unknown.body);
    expect(known.body.message).toMatch(/comunícate con el administrador/);
    expect(outbox.length).toBe(before + 1);
    const mail = outbox[outbox.length - 1];
    // Una cuenta suspendida (por ejemplo, un asesor) recibe la misma respuesta, sin correo ni enlace
    const asesor = await newUser('suspendido', 'Sara Suspendida');
    expect((await request(http()).patch(`/api/v1/admin/users/${asesor.id}/status`).set(bearer(admin())).send({ membershipStatus: 'SUSPENDED' })).status).toBe(200);
    const sentBefore = outbox.length;
    passwords.requestReset(asesor.email);
    await passwords.lastBackground;
    expect(outbox.length).toBe(sentBefore);
    expect(await db(`SELECT count(*)::int AS n FROM iam.password_tokens WHERE user_id = $1 AND purpose = 'SELF_RESET'`, [asesor.id])).toEqual([{ n: 0 }]);
    expect(mail.body.subject).toBe('Restablece tu contraseña de OmniContact');
    expect(mail.body.textContent).toContain('vence en 60 minutos');
    // Mientras no use el enlace, su contraseña sigue valiendo
    expect((await login(http(), u.email, ORG.slug, 'ClaveVigente2026!')).status).toBe(201);
    // Tres pedidos por hora como mucho: el cuarto no envía nada
    await forgot(u.email);
    await forgot(u.email);
    expect(outbox.length).toBe(before + 4);
    expect((await forgot(u.email)).status).toBe(202);
    expect(outbox.length).toBe(before + 4);
    // Solo vale el último enlace
    expect((await post('/api/v1/auth/password/setup', { token: tokenFrom(mail), newPassword: 'ClaveNueva2026!!' })).body.code).toBe('PASSWORD_TOKEN_INVALID');
    expect((await post('/api/v1/auth/password/setup', { token: tokenFrom(outbox[outbox.length - 1]), newPassword: 'ClaveNueva2026!!' })).status).toBe(201);
    expect((await login(http(), u.email, ORG.slug, 'ClaveNueva2026!!')).status).toBe(201);
    // El sexto pedido del mismo origen en 15 minutos se frena antes de llegar al servicio
    expect((await post('/api/v1/auth/password/forgot', { email: u.email })).status).toBe(429);
  });

  it('PW-06: si el proveedor rechaza el envío, el administrador lo ve y la base lo registra sin datos del correo', async () => {
    providerStatus = 401;
    try {
      const email = `f1321.falla.${run}@${ORG.domain}`;
      const r = await post('/api/v1/admin/users', { email, fullName: 'Pablo Falla' }, admin());
      expect(r.status).toBe(201);
      expect(r.body.activation).toMatchObject({ delivery: 'EMAIL', deliveryStatus: 'FAILED', deliveryError: 'AUTH_TOKEN_INVALID_OR_EXPIRED' });
      const row = (await db(`SELECT delivery_status, delivery_error, provider_message_id FROM iam.password_tokens WHERE user_id = $1`, [r.body.id]))[0];
      expect(row).toEqual({ delivery_status: 'FAILED', delivery_error: 'AUTH_TOKEN_INVALID_OR_EXPIRED', provider_message_id: null });
    } finally {
      providerStatus = 201;
    }
  });

  it('PW-07: la aplicación no puede leer ni escribir los enlaces directamente', async () => {
    const app_ = new Pool({ host: process.env.POSTGRES_HOST ?? '127.0.0.1', port: Number(process.env.POSTGRES_PORT ?? 5432), database: process.env.POSTGRES_DB ?? 'omnicontact',
      user: process.env.OMNICONTACT_APP_USER ?? 'omnicontact_app_user', password: process.env.OMNICONTACT_APP_PASSWORD ?? 'omnicontact_app_dev', max: 1 });
    try {
      for (const sql of ['SELECT token_hash FROM iam.password_tokens LIMIT 1', `UPDATE iam.password_tokens SET used_at = NULL`, 'SELECT password_changed_at FROM iam.users LIMIT 1']) {
        await expect(app_.query(sql)).rejects.toMatchObject({ code: '42501' });
      }
    } finally {
      await app_.end();
    }
  });
});
