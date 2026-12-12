import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createConfiguredApp } from '../src/main';
import { adminTokens, bearer, login } from './helpers/auth';
import { createUserWithPassword } from './helpers/users';

/**
 * Fase 1 — Pruebas negativas de autorización en servidor (RBAC), BOLA/IDOR entre
 * organizaciones y dentro de la organización. Ninguna depende de la interfaz React.
 */
type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** Rutas públicas por diseño (todo lo demás exige token). */
const PUBLIC_ROUTES = new Set([
  'GET /api/v1/health',
  'GET /api/v1/auth/tenants',
  'GET /api/v1/auth/demo-accounts',
  'POST /api/v1/auth/session',
  'POST /api/v1/auth/mfa/verify',
  'POST /webhooks/inbound/:channelAccountId', // autenticado por firma HMAC, no por token
  // Fase 6: el enlace es la credencial (token aleatorio de 256 bits, un solo uso, ≤ 15 min, auditado);
  // lo emite una ruta autenticada con permiso y ACL. Un token inválido responde 404 (ver knowledge-ingestion.spec.ts).
  'GET /api/v1/knowledge/downloads/:token',
  // Fase 8: WhatsApp Cloud API — GET con verify token (hub.challenge) y POST firmado con X-Hub-Signature-256 (App Secret)
  'GET /webhooks/whatsapp/:channelAccountId',
  'POST /webhooks/whatsapp/:channelAccountId',
  // Fase 8 (Brevo): estados de correo; Brevo no firma el cuerpo, se exige token compartido en cabecera personalizada
  'POST /webhooks/brevo/:channelAccountId',
  // F13-21: «olvidé mi contraseña» (respuesta genérica, límite por IP) y elegir contraseña con el enlace de un solo uso (el enlace es la credencial)
  'POST /api/v1/auth/password/forgot',
  'POST /api/v1/auth/password/setup',
  // Fase 8: widget de chat web. Crear sesión exige origen permitido + aviso de IA y consentimiento aceptados;
  // el resto se autentica con el token opaco de la sesión (solo su hash en la base) y el mismo origen.
  'POST /webchat/v1/sessions',
  'POST /webchat/v1/messages',
  'GET /webchat/v1/messages',
  'POST /webchat/v1/acks',
  'POST /webchat/v1/sessions/close',
]);

function firstId(body: unknown): string | undefined {
  const b = body as Record<string, unknown>;
  const arr = (b?.items ?? b?.events ?? b?.data ?? (Array.isArray(body) ? body : undefined)) as
    | Array<{ id?: string; contact_id?: string; case_id?: string }>
    | undefined;
  const row = arr?.find((x) => typeof (x?.id ?? x?.contact_id ?? x?.case_id) === 'string');
  return row?.id ?? row?.contact_id ?? row?.case_id;
}

describe('Fase 1 — Autorización en servidor, BOLA e IDOR', () => {
  let app: INestApplication;
  const t: Record<string, string> = {};
  const acme: Record<string, string> = {};
  const http = () => app.getHttpServer();
  /** Enrutador de Express (v5: app.router; v4: app._router). */
  const expressRouter = () => {
    const inst = app.getHttpAdapter().getInstance() as { router?: unknown; _router?: unknown };
    return (inst.router ?? inst._router) as unknown;
  };
  const call = (method: Method, url: string, token?: string, body: object = {}) => {
    const r = request(http())[method](url);
    if (token) r.set(bearer(token));
    return method === 'get' || method === 'delete' ? r : r.send(body);
  };

  beforeAll(async () => {
    app = await createConfiguredApp();
    await app.init();
    t.acmeAdmin = adminTokens().acmeAdmin;
    t.novaAdmin = adminTokens().novaAdmin;
    for (const [key, email, slug] of [
      ['acmeSup', 'supervisor@acmefin.co', 'acme-fin-co'],
      ['acmeAgent', 'agente1@acmefin.co', 'acme-fin-co'],
      ['novaAgent', 'agente@novahealth.mx', 'nova-health-mx'],
    ] as const) {
      const res = await login(http(), email, slug);
      expect(res.status).toBe(201);
      t[key] = res.body.accessToken;
    }

    // Identificadores reales de Acme (víctima de los intentos cruzados)
    const pick = async (key: string, url: string, token: string) => {
      const res = await call('get', url, token);
      expect(res.status, `${url} → ${res.status}`).toBe(200);
      const id = firstId(res.body);
      expect(id, `sin datos en ${url}`).toBeDefined();
      acme[key] = id!;
    };
    await pick('contact', '/api/v1/contacts?limit=5', t.acmeSup);
    await pick('conversation', '/api/v1/conversations?limit=5', t.acmeSup);
    await pick('case', '/api/v1/cases?limit=5', t.acmeSup);
    await pick('workItem', '/api/v1/work-items?limit=5', t.acmeSup);
    await pick('document', '/api/v1/knowledge/documents?limit=5', t.acmeSup);
    await pick('auditEvent', '/api/v1/audit/events?limit=5', t.acmeAdmin);
    // Usuario solo de Acme (el más reciente podría ser una identidad compartida con Nova, ver AUTHZ-06)
    acme.user = (await call('get', '/api/v1/me', t.acmeSup)).body.userId as string;
    await pick('role', '/api/v1/admin/roles', t.acmeAdmin);
    await pick('evaluation', '/api/v1/qa/evaluations?limit=5', t.acmeSup);
    await pick('training', '/api/v1/training/recommendations?limit=5&origin=SEED_DEMO', t.acmeSup);
    await pick('channelAccount', '/api/v1/channel-accounts', t.acmeAdmin);

    // Solicitud de break-glass de Acme (pendiente) para probar decisiones cruzadas
    const roles = await call('get', '/api/v1/admin/roles', t.acmeAdmin);
    const qaLead = (roles.body.items as Array<{ id: string; code: string }>).find((r) => r.code === 'QA_LEAD')!;
    const bg = await call('post', '/api/v1/admin/break-glass/requests', t.acmeAdmin, {
      roleId: qaLead.id,
      reason: 'Solicitud sintética para pruebas de IDOR entre organizaciones',
      durationMinutes: 15,
    });
    expect([201, 409]).toContain(bg.status);
    const list = await call('get', '/api/v1/admin/break-glass/requests', t.acmeAdmin);
    acme.breakGlass = firstId(list.body)!;
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  it('AUTHZ-01: todas las rutas no públicas rechazan peticiones sin token (401), enumeradas del enrutador real', async () => {
    const router = expressRouter() as {
      stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }>;
    };
    const routes = router.stack
      .filter((l) => l.route && !l.route.path.startsWith('/api/docs'))
      .flatMap((l) => Object.keys(l.route!.methods).map((m) => ({ method: m as Method, path: l.route!.path })));
    expect(routes.length).toBeGreaterThanOrEqual(90);

    const unprotected: string[] = [];
    for (const r of routes) {
      const key = `${r.method.toUpperCase()} ${r.path}`;
      if (PUBLIC_ROUTES.has(key)) continue;
      const url = r.path.replace(/:[A-Za-z]+/g, randomUUID());
      const res = await call(r.method, url);
      if (res.status !== 401) unprotected.push(`${key} → ${res.status}`);
    }
    expect(unprotected).toEqual([]);
  });

  it('AUTHZ-02: un asesor recibe 403 en endpoints sensibles aunque llame al API directamente', async () => {
    const denied: Array<[Method, string, object?]> = [
      ['get', '/api/v1/audit/events'],
      ['get', `/api/v1/audit/events/${acme.auditEvent}`],
      ['get', '/api/v1/audit/verify-chain'],
      ['get', '/api/v1/audit/rls-check'],
      ['get', '/api/v1/admin/overview'],
      ['get', '/api/v1/admin/users'],
      ['post', '/api/v1/admin/users', { email: 'x@acmefin.co', fullName: 'X' }],
      ['put', `/api/v1/admin/users/${acme.user}/roles`, { roleIds: [] }],
      ['patch', `/api/v1/admin/users/${acme.user}/status`, { membershipStatus: 'SUSPENDED' }],
      ['post', `/api/v1/admin/users/${acme.user}/mfa/reset`, { reason: 'intento de asesor sin permiso' }],
      ['get', '/api/v1/admin/roles'],
      ['get', '/api/v1/admin/permissions'],
      ['post', '/api/v1/admin/roles', { code: 'HACK', name: 'Hack' }],
      ['put', `/api/v1/admin/roles/${acme.role}/permissions`, { permissionIds: [] }],
      ['post', `/api/v1/admin/break-glass/requests/${acme.breakGlass}/approve`, { decisionReason: 'aprobación indebida' }],
      ['post', `/api/v1/contacts/${acme.contact}/merge`, { sourceContactId: randomUUID(), reason: 'fusión indebida' }],
      ['post', `/api/v1/knowledge/documents/${acme.document}/publish`],
      ['post', `/api/v1/knowledge/documents/${acme.document}/approve`],
      ['post', `/api/v1/work-items/${acme.workItem}/decision`, { decision: 'APPROVED', rationale: 'indebida' }],
      ['post', `/api/v1/qa/evaluations/${acme.evaluation}/calibrate`, { calibratedScore: 1, notes: 'x' }],
      ['get', '/api/v1/metrics/overview'],
      ['get', '/api/v1/wfm/forecast'],
      ['post', `/api/v1/channel-accounts/${acme.channelAccount}/test`],
      ['post', '/api/v1/webhooks/simulate', {}],
      ['post', `/api/v1/admin/ai-agents/${randomUUID()}/kill-switch`, { enabled: true, reason: 'x' }],
    ];
    const allowed: string[] = [];
    for (const [m, url, body] of denied) {
      const res = await call(m, url, t.acmeAgent, body);
      if (res.status !== 403) allowed.push(`${m.toUpperCase()} ${url} → ${res.status}`);
    }
    expect(allowed).toEqual([]);
  });

  it('AUTHZ-03 (IDOR entre organizaciones): Nova no ve ni modifica recursos de Acme aunque conozca sus identificadores', async () => {
    const attempts: Array<[string, Method, string, object?]> = [
      ['novaAdmin', 'get', `/api/v1/contacts/${acme.contact}`],
      ['novaAgent', 'get', `/api/v1/contacts/${acme.contact}`],
      ['novaAgent', 'post', `/api/v1/contacts/${acme.contact}/identities/${randomUUID()}/verify`, { method: 'OTP', evidence: 'x' }],
      ['novaAgent', 'get', `/api/v1/conversations/${acme.conversation}`],
      ['novaAgent', 'get', `/api/v1/conversations/${acme.conversation}/timeline`],
      ['novaAgent', 'post', `/api/v1/conversations/${acme.conversation}/messages`, { bodyText: 'intrusión', contentType: 'INTERNAL_NOTE' }],
      ['novaAgent', 'post', `/api/v1/conversations/${acme.conversation}/close`],
      ['novaAgent', 'get', `/api/v1/cases/${acme.case}`],
      ['novaAgent', 'post', `/api/v1/cases/${acme.case}/resolve`, { resolutionSummary: 'cierre indebido entre organizaciones' }],
      ['novaAgent', 'get', `/api/v1/work-items/${acme.workItem}/comments`],
      ['novaAgent', 'post', `/api/v1/work-items/${acme.workItem}/comments`, { body: 'intrusión' }],
      ['novaAgent', 'get', `/api/v1/knowledge/documents/${acme.document}`],
      ['novaAdmin', 'get', `/api/v1/audit/events/${acme.auditEvent}`],
      ['novaAdmin', 'put', `/api/v1/admin/users/${acme.user}/roles`, { roleIds: [] }],
      ['novaAdmin', 'patch', `/api/v1/admin/users/${acme.user}/status`, { membershipStatus: 'SUSPENDED' }],
      ['novaAdmin', 'post', `/api/v1/admin/users/${acme.user}/mfa/reset`, { reason: 'restablecimiento entre organizaciones' }],
      ['novaAdmin', 'put', `/api/v1/admin/roles/${acme.role}/permissions`, { permissionIds: [] }],
      ['novaAdmin', 'post', `/api/v1/admin/break-glass/requests/${acme.breakGlass}/approve`, { decisionReason: 'aprobación entre organizaciones' }],
      ['novaAdmin', 'post', `/api/v1/admin/break-glass/requests/${acme.breakGlass}/revoke`, { reason: 'revocación entre organizaciones' }],
      ['novaAdmin', 'post', `/api/v1/channel-accounts/${acme.channelAccount}/test`],
      ['novaAgent', 'post', `/api/v1/training/recommendations/${acme.training}/complete`],
    ];
    const leaks: string[] = [];
    for (const [who, m, url, body] of attempts) {
      const res = await call(m, url, t[who], body);
      // 404 (RLS oculta el recurso), 400 (validación) o 403/409 son denegaciones; 2xx sería fuga
      if (res.status < 300) leaks.push(`${who} ${m.toUpperCase()} ${url} → ${res.status}`);
    }
    expect(leaks).toEqual([]);

    // Los recursos de Acme siguen intactos para Acme
    expect((await call('get', `/api/v1/contacts/${acme.contact}`, t.acmeSup)).status).toBe(200);
    const bg = await call('get', '/api/v1/admin/break-glass/requests', t.acmeAdmin);
    expect((bg.body.items as Array<{ id: string; status: string }>).find((i) => i.id === acme.breakGlass)?.status).not.toBe('APPROVED');
  });

  it('AUTHZ-04 (BOLA dentro de la organización): el asesor no lee ni opera conversaciones fuera de su alcance', async () => {
    type Conv = { id: string; status: string };
    const supItems = (await call('get', '/api/v1/conversations?limit=100', t.acmeSup)).body.items as Conv[];
    const agentIds = new Set(((await call('get', '/api/v1/conversations?limit=100', t.acmeAgent)).body.items as Conv[]).map((c) => c.id));
    const hidden = supItems.find((c) => !agentIds.has(c.id))!;
    expect(hidden).toBeDefined();
    const meSup = (await call('get', '/api/v1/me', t.acmeSup)).body.userId as string;
    const ops: Array<[Method, string, object?]> = [
      ['get', `/api/v1/conversations/${hidden.id}`],
      ['get', `/api/v1/conversations/${hidden.id}/timeline`],
      ['post', `/api/v1/conversations/${hidden.id}/messages`, { bodyText: 'no autorizado', contentType: 'INTERNAL_NOTE' }],
      ['post', `/api/v1/conversations/${hidden.id}/assign`, { assignedUserId: meSup }],
      ['post', `/api/v1/conversations/${hidden.id}/transfer`, { toUserId: meSup, handoffContextSummary: 'transferencia indebida' }],
      ['post', `/api/v1/conversations/${hidden.id}/resolve`],
      ['post', `/api/v1/conversations/${hidden.id}/close`],
    ];
    const leaks: string[] = [];
    for (const [m, url, body] of ops) {
      const res = await call(m, url, t.acmeAgent, body);
      if (res.status < 300) leaks.push(`${m.toUpperCase()} ${url} → ${res.status}`);
    }
    expect(leaks).toEqual([]);
  });

  it('AUTHZ-06: con una identidad compartida por dos organizaciones, lo que hace Nova solo afecta su membresía en Nova', async () => {
    const email = `compartida.${Date.now().toString().slice(-7)}@novahealth.mx`;
    const pwd = 'ClaveDeDosOrgs2026!';
    const created = await createUserWithPassword(http(), t.novaAdmin, { email, fullName: 'Identidad compartida' }, pwd);
    expect(created.status).toBe(201);
    const linked = await call('post', '/api/v1/admin/users', t.acmeAdmin, { email, fullName: 'Identidad compartida' });
    expect(linked.body.linkedExistingIdentity).toBe(true);
    const userId = created.body.id as string;

    expect((await login(http(), email, 'acme-fin-co', pwd)).status).toBe(201);
    const suspended = await call('patch', `/api/v1/admin/users/${userId}/status`, t.novaAdmin, { membershipStatus: 'SUSPENDED' });
    expect(suspended.status).toBe(200);
    expect((await login(http(), email, 'nova-health-mx', pwd)).status).toBe(401);
    // La membresía en Acme sigue activa: Nova no puede afectarla
    const acmeLogin = await login(http(), email, 'acme-fin-co', pwd);
    expect(acmeLogin.status).toBe(201);
    expect((await call('get', '/api/v1/me', acmeLogin.body.accessToken)).status).toBe(200);
  });

  it('AUTHZ-07 (GAP-M02-005): un usuario sin roles no recibe ningún rol ni permiso implícito', async () => {
    const email = `sin.rol.${Date.now().toString().slice(-7)}@acmefin.co`;
    const pwd = 'ClaveSinRol2026!';
    expect((await createUserWithPassword(http(), t.acmeAdmin, { email, fullName: 'Sin rol', roleIds: [] }, pwd)).status).toBe(201);
    const res = await login(http(), email, 'acme-fin-co', pwd);
    expect(res.status).toBe(201);
    expect(res.body.user.roles).toEqual([]);
    expect(res.body.user.permissions).toEqual([]);
    expect((await call('get', '/api/v1/conversations?limit=1', res.body.accessToken)).status).toBe(403);
    expect((await call('get', '/api/v1/contacts?limit=1', res.body.accessToken)).status).toBe(403);
  });

  it('AUTHZ-08 (D-2): el asesor solo ve casos, tareas y contactos asignados a él; supervisión ve todo', async () => {
    const run = Date.now().toString().slice(-7);
    const roles = (await call('get', '/api/v1/admin/roles', t.acmeAdmin)).body.items as Array<{ id: string; code: string }>;
    const agentRole = roles.find((r) => r.code === 'AGENT')!;
    const email = `asesor.alcance.${run}@acmefin.co`;
    const pwd = 'ClaveDeAmbito2026!';
    const created = await createUserWithPassword(http(), t.acmeAdmin, { email, fullName: 'Asesora alcance D-2', roleIds: [agentRole.id] }, pwd);
    expect(created.status).toBe(201);
    const agentId = created.body.id as string;
    const tok = (await login(http(), email, 'acme-fin-co', pwd)).body.accessToken as string;

    // Sin asignaciones no ve nada, y los identificadores ajenos responden 404 (no revela su existencia)
    expect((await call('get', '/api/v1/cases?limit=100', tok)).body.total).toBe(0);
    expect((await call('get', '/api/v1/work-items?limit=100', tok)).body.total).toBe(0);
    expect((await call('get', '/api/v1/contacts?limit=100', tok)).body.total).toBe(0);
    const outOfScope: Array<[Method, string, object?]> = [
      ['get', `/api/v1/cases/${acme.case}`],
      ['post', `/api/v1/cases/${acme.case}/resolve`, { resolutionSummary: 'cierre fuera de alcance' }],
      ['post', `/api/v1/cases/${acme.case}/assign`, { assignedUserId: agentId, reason: 'autoasignación indebida' }],
      ['get', `/api/v1/contacts/${acme.contact}`],
      ['post', `/api/v1/contacts/${acme.contact}/identities/${randomUUID()}/verify`, { evidence: 'verificación fuera de alcance' }],
      ['get', `/api/v1/work-items/${acme.workItem}/comments`],
      ['post', `/api/v1/work-items/${acme.workItem}/comments`, { bodyText: 'comentario fuera de alcance' }],
      ['post', '/api/v1/cases', { contactId: acme.contact, pqrsType: 'PETITION', subject: 'Radicación indebida', description: 'Contacto fuera del alcance del asesor.' }],
      ['post', '/api/v1/work-items', { sourceType: 'PQRS_CASE', caseId: acme.case, title: 'Tarea indebida', processArea: 'Operaciones Clientes' }],
    ];
    const wrong: string[] = [];
    for (const [m, url, body] of outOfScope) {
      const res = await call(m, url, tok, body);
      if (res.status !== 404) wrong.push(`${m.toUpperCase()} ${url} → ${res.status}`);
    }
    expect(wrong).toEqual([]);

    // Supervisión radica un caso y se lo asigna: el asesor ve ese caso y su contacto, nada más
    const supCase = await call('post', '/api/v1/cases', t.acmeSup, {
      contactId: acme.contact, pqrsType: 'PETITION', subject: 'Solicitud de paz y salvo', description: 'Caso sintético para validar el alcance por asignación (D-2).',
    });
    expect(supCase.status).toBe(201);
    expect((await call('post', `/api/v1/cases/${supCase.body.id}/assign`, t.acmeSup, { assignedUserId: agentId, reason: 'Asignación de prueba D-2' })).status).toBe(201);
    const mine = await call('get', '/api/v1/cases?limit=100', tok);
    expect(mine.body.total).toBe(1);
    expect(mine.body.items[0].case_id).toBe(supCase.body.id);
    expect((await call('get', `/api/v1/cases/${supCase.body.id}`, tok)).status).toBe(200);
    const contacts = await call('get', '/api/v1/contacts?limit=100', tok);
    expect((contacts.body.items as Array<{ contact_id: string }>).map((c) => c.contact_id)).toEqual([acme.contact]);
    const c360 = await call('get', `/api/v1/contacts/${acme.contact}`, tok);
    expect(c360.status).toBe(200);
    expect((c360.body.cases as Array<{ id: string }>).map((c) => c.id)).toEqual([supCase.body.id]);
    expect(c360.body.conversations).toEqual([]);

    // Lo que el asesor radica queda asignado a él y lo sigue viendo
    const own = await call('post', '/api/v1/cases', tok, {
      contactId: acme.contact, pqrsType: 'COMPLAINT', subject: 'Queja por tiempo de espera', description: 'El cliente esperó más de 20 minutos en la línea.',
    });
    expect(own.status).toBe(201);
    expect(own.body.assigned_user_id).toBe(agentId);
    expect((await call('get', '/api/v1/cases?limit=100', tok)).body.total).toBe(2);

    // Tareas: ve las que creó (puede comentar, no decidir) y no ve las ajenas
    const wi = await call('post', '/api/v1/work-items', tok, { sourceType: 'PQRS_CASE', caseId: own.body.id, title: 'Solicitar grabación de la llamada', processArea: 'Operaciones Clientes' });
    expect(wi.status).toBe(201);
    expect((await call('get', '/api/v1/work-items?limit=100', tok)).body.total).toBe(1);
    expect((await call('get', `/api/v1/work-items/${wi.body.id}/comments`, tok)).status).toBe(200);
    expect((await call('post', `/api/v1/work-items/${wi.body.id}/comments`, tok, { bodyText: 'Se pidió la grabación al área de calidad.' })).status).toBe(201);
    expect((await call('post', `/api/v1/work-items/${wi.body.id}/decision`, tok, { decisionType: 'CLOSED', decisionSummary: 'Cierre por el asesor', newStatus: 'CLOSED' })).status).toBe(403);

    // Supervisión conserva la visión completa de la organización
    expect((await call('get', '/api/v1/cases?limit=1', t.acmeSup)).body.total).toBeGreaterThan(2);
    expect((await call('get', '/api/v1/work-items?limit=1', t.acmeSup)).body.total).toBeGreaterThan(1);
    expect((await call('get', `/api/v1/work-items/${wi.body.id}/comments`, t.acmeSup)).status).toBe(200);
  });

  it('AUTHZ-05: no existen endpoints de exportación masiva expuestos (solo las excepciones controladas y auditadas)', async () => {
    const router = expressRouter() as { stack: Array<{ route?: { path: string } }> };
    const exportRoutes = router.stack.filter((l) => l.route && /export|download|dump/i.test(l.route.path)).map((l) => l.route!.path);
    // Única excepción (Fase 3, GAP-M23-001): /api/v1/audit/exports. No entrega datos por la API:
    // registra una solicitud (audit.events.read + MFA + motivo, auditada) que el worker firma y deja
    // en el almacenamiento de evidencias. Cualquier otra ruta de exportación sigue prohibida.
    // Fase 6: descarga de UN original de Knowledge Studio (no masiva): concesión autenticada con permiso de
    // conocimiento + ACL del documento, de un solo uso y auditada; el consumo usa ese token.
    // Fase 11 (tarea 9 de la especificación): exportación CONTROLADA de KPI. Solo agregados (sin asesores ni
    // contactos), permiso analytics.metrics.export (sensible: exige MFA), máximo 5000 filas y auditada con SHA-256.
    const allowed = new Set(['/api/v1/audit/exports', '/api/v1/knowledge/versions/:versionId/original/download-grant',
      '/api/v1/knowledge/downloads/:token', '/api/v1/analytics/export']);
    expect(exportRoutes.filter((p) => !allowed.has(p))).toEqual([]);
    const agent = (await login(app.getHttpServer(), 'agente1@acmefin.co', 'acme-fin-co')).body.accessToken as string;
    expect((await request(app.getHttpServer()).post('/api/v1/knowledge/versions/00000000-0000-0000-0000-000000000000/original/download-grant')
      .set(bearer(agent))).status).toBe(403);
    expect((await request(app.getHttpServer()).get('/api/v1/audit/exports').set(bearer(agent))).status).toBe(403);
    expect((await request(app.getHttpServer()).post('/api/v1/audit/exports').set(bearer(agent)).send({})).status).toBe(403);
    expect((await request(app.getHttpServer()).get('/api/v1/analytics/export').set(bearer(agent))).status).toBe(403);
  });
});
