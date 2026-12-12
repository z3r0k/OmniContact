import { INestApplication } from '@nestjs/common';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JWT_SECRET } from '../src/auth/auth.guard';
import { totpCodeForStep, totpStepAt } from '../src/auth/mfa-crypto';
import { DatabaseService } from '../src/database/database.service';
import { createConfiguredApp } from '../src/main';
import { adminTokens, bearer, freshTotp, login, loginFull, verifyChallenge } from './helpers/auth';
import { createUserWithPassword } from './helpers/users';

/**
 * Fase 1 — GAP-M02-006: MFA para privilegiados y acceso de emergencia (break-glass).
 * Datos sintéticos: cada corrida crea sus propios usuarios en Acme.
 */
const SLUG = 'acme-fin-co';
const PWD = 'ClaveSegura2026!';
const run = Date.now().toString().slice(-7);

describe('Fase 1 — MFA (TOTP) y break-glass', () => {
  let app: INestApplication;
  let server: ReturnType<INestApplication['getHttpServer']>;
  let acmeAdmin: string;
  const roleIds: Record<string, string> = {};
  const users = {
    adminB: `admin.b.${run}@acmefin.co`,
    agent: `agente.bg.${run}@acmefin.co`,
    sensitive: `rol.sensible.${run}@acmefin.co`,
    pwdLock: `bloqueo.pwd.${run}@acmefin.co`,
  };
  const secrets: Record<string, string> = {};
  const ids: Record<string, string> = {};
  let adminBToken = '';
  let adminBRecovery: string[] = [];
  let agentToken = '';

  const api = (token: string) => ({
    get: (url: string) => request(server).get(url).set(bearer(token)),
    post: (url: string, body?: object, headers: Record<string, string> = {}) =>
      request(server).post(url).set(bearer(token)).set(headers).send(body ?? {}),
    put: (url: string, body?: object) => request(server).put(url).set(bearer(token)).send(body ?? {}),
  });

  /** Id de un rol por código (el listado REST se limita a 100 roles; los datos semilla tienen más). */
  async function roleIdByCode(code: string, name: string): Promise<string> {
    const created = await api(acmeAdmin).post('/api/v1/admin/roles', { code, name });
    if (created.status === 201) return created.body.id as string;
    expect(created.status).toBe(409); // ya existe de una corrida anterior
    const tenantId = (await api(acmeAdmin).get('/api/v1/me')).body.tenantId as string;
    return app.get(DatabaseService).withTenantTx({ tenantId, actorId: null, correlationId: 'test-role-lookup' }, async (client) => {
      const res = await client.query<{ id: string }>(`SELECT id FROM iam.roles WHERE code = $1`, [code]);
      return res.rows[0].id;
    });
  }

  /** Enrola TOTP con un token de enrolamiento o de sesión completa; devuelve la sesión verificada. */
  async function enroll(token: string, key: string) {
    const start = await api(token).post('/api/v1/auth/mfa/enrollment');
    expect(start.status).toBe(201);
    expect(start.body.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(start.body.otpauthUri).toMatch(/^otpauth:\/\/totp\//);
    secrets[key] = start.body.secret;
    const confirm = await api(token).post('/api/v1/auth/mfa/enrollment/confirm', { code: await freshTotp(secrets[key]) });
    expect(confirm.status).toBe(201);
    return confirm.body as { accessToken: string; recoveryCodes: string[]; user: { mfaVerified: boolean; sessionScope: string } };
  }

  beforeAll(async () => {
    app = await createConfiguredApp();
    await app.init();
    server = app.getHttpServer();
    acmeAdmin = adminTokens().acmeAdmin;

    const roles = await api(acmeAdmin).get('/api/v1/admin/roles');
    expect(roles.status).toBe(200);
    for (const r of roles.body.items as Array<{ id: string; code: string }>) roleIds[r.code] = r.id;

    // Rol personalizado con un permiso sensible (iam.users.manage): exige MFA
    const perms = await api(acmeAdmin).get('/api/v1/admin/permissions');
    const sensitivePerm = (perms.body.items as Array<{ id: string; code: string }>).find((p) => p.code === 'iam.users.manage');
    const customRole = await api(acmeAdmin).post('/api/v1/admin/roles', {
      code: `GESTOR_USUARIOS_${run}`,
      name: 'Gestor de usuarios (prueba)',
      permissionIds: [sensitivePerm!.id],
    });
    expect(customRole.status).toBe(201);
    roleIds.CUSTOM_SENSITIVE = customRole.body.id;

    const create = async (email: string, roleIdList: string[]) => {
      const res = await createUserWithPassword(server, acmeAdmin, { email, fullName: `Prueba ${email.split('@')[0]}`, roleIds: roleIdList }, PWD);
      expect(res.status).toBe(201);
      ids[email] = res.body.id;
    };
    await create(users.adminB, [roleIds.TENANT_ADMIN]);
    await create(users.agent, [roleIds.AGENT]);
    await create(users.sensitive, [roleIds.CUSTOM_SENSITIVE]);
    await create(users.pwdLock, [roleIds.AGENT]);
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  // --------------------------------------------------------------------------
  // MFA
  // --------------------------------------------------------------------------

  it('MFA-01: un TENANT_ADMIN sin factor recibe solo una sesión de enrolamiento sin capacidades', async () => {
    const res = await login(server, users.adminB, SLUG, PWD);
    expect(res.status).toBe(202);
    expect(res.body.mfaEnrollmentRequired).toBe(true);
    expect(res.body.accessToken).toBeUndefined();
    expect(res.body.user.permissions).toEqual([]);
    const token = res.body.enrollmentToken as string;

    expect((await api(token).get('/api/v1/me')).status).toBe(200);
    const denied = await api(token).get('/api/v1/admin/users');
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('MFA_ENROLLMENT_REQUIRED');
    expect((await api(token).get('/api/v1/conversations?limit=1')).body.code).toBe('MFA_ENROLLMENT_REQUIRED');

    // Un token que declare un alcance o MFA que la sesión no tiene se rechaza (no se puede "ascender")
    const claims = jwt.decode(token) as Record<string, unknown>;
    const { exp: _exp, iat: _iat, ...rest } = claims;
    const forged = jwt.sign({ ...rest, sessionScope: 'FULL', mfaVerified: true }, JWT_SECRET, { expiresIn: 300 });
    expect((await api(forged).get('/api/v1/me')).status).toBe(401);

    // Enrolamiento: código incorrecto rechazado; correcto activa el factor y reemplaza la sesión
    const start = await api(token).post('/api/v1/auth/mfa/enrollment');
    expect(start.status).toBe(201);
    secrets.adminB = start.body.secret;
    const bad = await api(token).post('/api/v1/auth/mfa/enrollment/confirm', { code: '000000' });
    expect(bad.status).toBe(401);
    expect(bad.body.code).toBe('MFA_INVALID_CODE');
    const ok = await api(token).post('/api/v1/auth/mfa/enrollment/confirm', { code: await freshTotp(secrets.adminB) });
    expect(ok.status).toBe(201);
    expect(ok.body.user.mfaVerified).toBe(true);
    expect(ok.body.user.sessionScope).toBe('FULL');
    expect(ok.body.user.permissions).toContain('iam.users.manage');
    expect(ok.body.recoveryCodes).toHaveLength(10);
    adminBToken = ok.body.accessToken;
    adminBRecovery = ok.body.recoveryCodes;

    // La sesión de enrolamiento quedó revocada
    expect((await api(token).get('/api/v1/me')).status).toBe(401);
    expect((await api(adminBToken).get('/api/v1/admin/users?limit=1')).status).toBe(200);
  });

  it('MFA-02: con factor activo, la contraseña sola no abre sesión; el desafío no es token de acceso y el código no se reutiliza', async () => {
    const first = await login(server, users.adminB, SLUG, PWD);
    expect(first.status).toBe(202);
    expect(first.body.mfaRequired).toBe(true);
    expect(first.body.accessToken).toBeUndefined();
    const challengeToken = first.body.challengeToken as string;
    expect((await api(challengeToken).get('/api/v1/me')).status).toBe(401);

    const wrong = await request(server).post('/api/v1/auth/mfa/verify').send({ challengeToken, code: '123456' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.code).toBe('MFA_INVALID_CODE');

    const code = await freshTotp(secrets.adminB);
    const ok = await request(server).post('/api/v1/auth/mfa/verify').send({ challengeToken, code });
    expect(ok.status).toBe(201);
    expect(ok.body.user.mfaVerified).toBe(true);

    // El mismo desafío ya fue consumido
    const again = await request(server).post('/api/v1/auth/mfa/verify').send({ challengeToken, code });
    expect(again.status).toBe(401);
    expect(again.body.code).toBe('MFA_CHALLENGE_INVALID');

    // Anti-replay: el mismo código en un desafío nuevo se rechaza
    const second = await login(server, users.adminB, SLUG, PWD);
    const replay = await request(server).post('/api/v1/auth/mfa/verify').send({ challengeToken: second.body.challengeToken, code });
    expect(replay.status).toBe(401);
    expect(replay.body.code).toBe('MFA_CODE_REUSED');
  });

  it('MFA-03: un código de recuperación sirve una sola vez y los códigos se pueden regenerar con TOTP', async () => {
    const ch = await login(server, users.adminB, SLUG, PWD);
    const used = await request(server).post('/api/v1/auth/mfa/verify').send({ challengeToken: ch.body.challengeToken, code: adminBRecovery[0] });
    expect(used.status).toBe(201);
    expect(used.body.mfa).toEqual({ method: 'RECOVERY_CODE', recoveryCodesRemaining: 9 });

    const ch2 = await login(server, users.adminB, SLUG, PWD);
    const reused = await request(server).post('/api/v1/auth/mfa/verify').send({ challengeToken: ch2.body.challengeToken, code: adminBRecovery[0] });
    expect(reused.status).toBe(401);

    const token = used.body.accessToken as string;
    const status = await api(token).get('/api/v1/auth/mfa');
    expect(status.body).toMatchObject({ enabled: true, required: true, sessionVerified: true, recoveryCodesRemaining: 9 });

    const regen = await api(token).post('/api/v1/auth/mfa/recovery-codes', { code: await freshTotp(secrets.adminB) });
    expect(regen.status).toBe(201);
    expect(regen.body.recoveryCodes).toHaveLength(10);
    // Los códigos anteriores quedan invalidados
    const ch3 = await login(server, users.adminB, SLUG, PWD);
    const old = await request(server).post('/api/v1/auth/mfa/verify').send({ challengeToken: ch3.body.challengeToken, code: adminBRecovery[1] });
    expect(old.status).toBe(401);
    adminBRecovery = regen.body.recoveryCodes;
    adminBToken = await loginFull(server, users.adminB, SLUG, { password: PWD, secret: secrets.adminB });
  });

  it('MFA-04: un rol personalizado con permiso sensible exige MFA; 5 códigos errados bloquean el factor (429) aunque luego llegue el correcto', async () => {
    const first = await login(server, users.sensitive, SLUG, PWD);
    expect(first.status).toBe(202);
    expect(first.body.mfaEnrollmentRequired).toBe(true);
    const session = await enroll(first.body.enrollmentToken, 'sensitive');
    expect(session.user.mfaVerified).toBe(true);

    const ch = await login(server, users.sensitive, SLUG, PWD);
    const challengeToken = ch.body.challengeToken as string;
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      statuses.push((await request(server).post('/api/v1/auth/mfa/verify').send({ challengeToken, code: '000001' })).status);
    }
    expect(statuses.slice(0, 4)).toEqual([401, 401, 401, 401]);
    expect(statuses[4]).toBe(429);

    const ch2 = await login(server, users.sensitive, SLUG, PWD);
    const correct = await request(server)
      .post('/api/v1/auth/mfa/verify')
      .send({ challengeToken: ch2.body.challengeToken, code: totpCodeForStep(secrets.sensitive, totpStepAt()) });
    expect(correct.status).toBe(429);
    expect(correct.body.code).toBe('MFA_LOCKED');

    const audit = await api(acmeAdmin).get('/api/v1/audit/events?limit=100');
    const actions = (audit.body.events as Array<{ action: string; actor_id: string }>)
      .filter((e) => e.actor_id === ids[users.sensitive])
      .map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['AUTH_MFA_LOCKED', 'AUTH_MFA_VERIFICATION_FAILED', 'AUTH_MFA_ENROLLED']));
  });

  it('MFA-05: 5 contraseñas erradas bloquean la cuenta (429) incluso con la contraseña correcta', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 5; i += 1) codes.push((await login(server, users.pwdLock, SLUG, 'Incorrecta2026!')).status);
    expect(codes).toEqual([401, 401, 401, 401, 401]);
    const locked = await login(server, users.pwdLock, SLUG, PWD);
    expect(locked.status).toBe(429);
    expect(locked.body.code).toBe('AUTH_LOCKED');
  });

  // --------------------------------------------------------------------------
  // Break-glass
  // --------------------------------------------------------------------------

  it('BG-01: solicitar exige sesión con MFA, motivo suficiente y duración ≤ 4 h', async () => {
    const plain = await login(server, users.agent, SLUG, PWD);
    expect(plain.status).toBe(201); // asesor: MFA no obligatorio
    const noMfa = await api(plain.body.accessToken).post('/api/v1/admin/break-glass/requests', {
      roleId: roleIds.SUPERVISOR,
      reason: 'Caída de la supervisión del turno nocturno',
    });
    expect(noMfa.status).toBe(403);
    expect(noMfa.body.code).toBe('MFA_REQUIRED');

    // El asesor enrola MFA voluntariamente
    agentToken = (await enroll(plain.body.accessToken, 'agent')).accessToken;
    const shortReason = await api(agentToken).post('/api/v1/admin/break-glass/requests', { roleId: roleIds.SUPERVISOR, reason: 'urgente' });
    expect(shortReason.status).toBe(400);
    const tooLong = await api(agentToken).post('/api/v1/admin/break-glass/requests', {
      roleId: roleIds.SUPERVISOR,
      reason: 'Caída de la supervisión del turno nocturno',
      durationMinutes: 300,
    });
    expect(tooLong.status).toBe(400);
  });

  it('BG-02: nadie aprueba su propia solicitud; un asesor no puede aprobar', async () => {
    const own = await api(adminBToken).post('/api/v1/admin/break-glass/requests', {
      roleId: roleIds.QA_LEAD,
      reason: 'Calibración urgente por auditoría externa de calidad',
      durationMinutes: 30,
    });
    expect(own.status).toBe(201);
    const self = await api(adminBToken).post(`/api/v1/admin/break-glass/requests/${own.body.id}/approve`, { decisionReason: 'Autoaprobación' });
    expect(self.status).toBe(403);
    expect(self.body.code).toBe('BREAK_GLASS_SELF_APPROVAL');
    expect((await api(agentToken).post(`/api/v1/admin/break-glass/requests/${own.body.id}/approve`, { decisionReason: 'No me corresponde' })).status).toBe(403);
    const rejected = await api(acmeAdmin).post(`/api/v1/admin/break-glass/requests/${own.body.id}/reject`, { decisionReason: 'No hay emergencia vigente' });
    expect(rejected.status).toBe(201);
    expect(rejected.body.status).toBe('REJECTED');
  });

  it('BG-03: aprobación por otra persona → rol temporal con MFA, sesión acotada a la expiración y cada acción auditada', async () => {
    const req = await api(agentToken).post('/api/v1/admin/break-glass/requests', {
      roleId: roleIds.SUPERVISOR,
      reason: 'Caída de la supervisión del turno nocturno: no hay supervisor disponible',
      durationMinutes: 60,
    });
    expect(req.status).toBe(201);
    expect(req.body.status).toBe('PENDING');
    const dup = await api(agentToken).post('/api/v1/admin/break-glass/requests', {
      roleId: roleIds.SUPERVISOR,
      reason: 'Caída de la supervisión del turno nocturno: duplicado',
    });
    expect(dup.status).toBe(409);

    const approved = await api(adminBToken).post(`/api/v1/admin/break-glass/requests/${req.body.id}/approve`, {
      decisionReason: 'Confirmado con el jefe de operaciones por teléfono',
    });
    expect(approved.status).toBe(201);
    expect(approved.body.status).toBe('APPROVED');
    const expiresAt = new Date(approved.body.access_expires_at).getTime();
    expect(expiresAt - Date.now()).toBeLessThanOrEqual(60 * 60 * 1000);

    // La sesión anterior del solicitante quedó revocada
    expect((await api(agentToken).get('/api/v1/me')).status).toBe(401);

    // Nueva sesión: con MFA obligatorio y el rol temporal
    const ch = await login(server, users.agent, SLUG, PWD);
    expect(ch.status).toBe(202);
    const verified = await verifyChallenge(server, ch.body.challengeToken, secrets.agent);
    expect(verified.status).toBe(201);
    expect(verified.body.user.roles).toContain('SUPERVISOR');
    expect(verified.body.user.breakGlassRequestIds).toEqual([req.body.id]);
    expect(verified.body.expiresIn).toBeLessThanOrEqual(3600);
    const bgToken = verified.body.accessToken as string;

    const correlationId = `bg-test-${run}-01`;
    const action = await request(server).get('/api/v1/metrics/overview').set(bearer(bgToken)).set('x-correlation-id', correlationId);
    expect(action.status).toBe(200);

    const audit = await api(acmeAdmin).get('/api/v1/audit/events?limit=100');
    const events = audit.body.events as Array<{ action: string; correlation_id: string; resource_id: string; reason: string }>;
    expect(events.find((e) => e.action === 'BREAK_GLASS_ACTION' && e.correlation_id === correlationId)).toMatchObject({
      resource_id: 'GET /api/v1/metrics/overview',
      reason: 'Acción ejecutada bajo acceso de emergencia',
    });
    expect(events.map((e) => e.action)).toEqual(expect.arrayContaining(['BREAK_GLASS_REQUESTED', 'BREAK_GLASS_APPROVED']));

    // Revocación anticipada: corta la sesión y el rol
    const revoked = await api(acmeAdmin).post(`/api/v1/admin/break-glass/requests/${req.body.id}/revoke`, { reason: 'Emergencia atendida' });
    expect(revoked.status).toBe(201);
    expect(revoked.body.status).toBe('REVOKED');
    expect((await api(bgToken).get('/api/v1/me')).status).toBe(401);
    agentToken = await loginFull(server, users.agent, SLUG, { password: PWD, secret: secrets.agent });
    const me = await api(agentToken).get('/api/v1/me');
    expect(me.body.roles).not.toContain('SUPERVISOR');
    expect(me.body.breakGlassRequestIds).toEqual([]);
  });

  it('BG-04: el acceso vence solo (expiración simulada acortando la vigencia en la BD)', async () => {
    const req = await api(agentToken).post('/api/v1/admin/break-glass/requests', {
      roleId: roleIds.SUPERVISOR,
      reason: 'Segunda emergencia del turno nocturno para prueba de expiración',
      durationMinutes: 5,
    });
    expect(req.status).toBe(201);
    const approved = await api(adminBToken).post(`/api/v1/admin/break-glass/requests/${req.body.id}/approve`, { decisionReason: 'Aprobado para prueba de expiración' });
    expect(approved.status).toBe(201);

    // Se prepara el ingreso (desafío + código) antes de acortar la vigencia, para no depender de la espera TOTP
    const ch = await login(server, users.agent, SLUG, PWD);
    expect(ch.status).toBe(202);
    const code = await freshTotp(secrets.agent);

    // Simulación del paso del tiempo (solo en la base desechable de pruebas): vence en 4 s
    const db = app.get(DatabaseService);
    const tenantId = (await api(acmeAdmin).get('/api/v1/me')).body.tenantId as string;
    await db.withTenantTx({ tenantId, actorId: null, correlationId: 'test-bg-04' }, async (client) => {
      await client.query(
        `UPDATE iam.user_role_assignments SET valid_from = now() - interval '1 minute', valid_to = now() + interval '4 seconds' WHERE id = $1`,
        [approved.body.assignment_id],
      );
      await client.query(`UPDATE iam.break_glass_requests SET access_expires_at = now() + interval '4 seconds' WHERE id = $1`, [req.body.id]);
    });

    const verified = await request(server).post('/api/v1/auth/mfa/verify').send({ challengeToken: ch.body.challengeToken, code });
    expect(verified.status).toBe(201);
    const token = verified.body.accessToken as string;
    const me = await api(token).get('/api/v1/me');
    expect(me.body.roles).toContain('SUPERVISOR');
    // La sesión vence con el acceso de emergencia, no a las 8 h
    expect((jwt.decode(token) as { exp: number }).exp * 1000).toBeLessThanOrEqual(Date.now() + 5000);

    await new Promise((r) => setTimeout(r, 5500));
    expect((await api(token).get('/api/v1/me')).status).toBe(401);
    const after = await loginFull(server, users.agent, SLUG, { password: PWD, secret: secrets.agent });
    expect((await api(after).get('/api/v1/me')).body.roles).not.toContain('SUPERVISOR');
    const list = await api(acmeAdmin).get('/api/v1/admin/break-glass/requests');
    expect((list.body.items as Array<{ id: string; status: string }>).find((i) => i.id === req.body.id)?.status).toBe('EXPIRED');
    agentToken = after;
  });

  it('BG-05: un asesor solo ve sus propias solicitudes', async () => {
    const mine = await api(agentToken).get('/api/v1/admin/break-glass/requests');
    expect(mine.status).toBe(200);
    const requesters = new Set((mine.body.items as Array<{ requester_user_id: string }>).map((i) => i.requester_user_id));
    expect([...requesters]).toEqual([ids[users.agent]]);
  });

  // --------------------------------------------------------------------------
  // Recuperación administrada y segregación
  // --------------------------------------------------------------------------

  it('MFA-06: otro administrador con MFA restablece el factor (motivo obligatorio); nadie restablece el suyo', async () => {
    const self = await api(adminBToken).post(`/api/v1/admin/users/${ids[users.adminB]}/mfa/reset`, { reason: 'Perdí mi teléfono' });
    expect(self.status).toBe(403);
    expect(self.body.code).toBe('SELF_MFA_RESET');
    expect((await api(acmeAdmin).post(`/api/v1/admin/users/${ids[users.adminB]}/mfa/reset`, { reason: 'corto' })).status).toBe(400);

    const reset = await api(acmeAdmin).post(`/api/v1/admin/users/${ids[users.adminB]}/mfa/reset`, {
      reason: 'Pérdida del dispositivo validada por mesa de ayuda (ticket SINT-001)',
    });
    expect(reset.status).toBe(201);
    expect(reset.body.revokedFactors).toBe(1);
    expect((await api(adminBToken).get('/api/v1/me')).status).toBe(401);
    const next = await login(server, users.adminB, SLUG, PWD);
    expect(next.status).toBe(202);
    expect(next.body.mfaEnrollmentRequired).toBe(true);
  });

  it('SEG-01: nadie cambia sus propios roles; una persona tiene un solo rol (409 SINGLE_ROLE_ONLY)', async () => {
    const me = (await api(acmeAdmin).get('/api/v1/me')).body;
    const self = await api(acmeAdmin).put(`/api/v1/admin/users/${me.userId}/roles`, { roleIds: [roleIds.SUPERVISOR] });
    expect(self.status).toBe(403);
    expect(self.body.code).toBe('SELF_ROLE_CHANGE');

    // D-4: dos roles se rechazan tanto al cambiar roles como al crear la persona
    const approverRoleId = roleIds.KB_APPROVER ?? (await roleIdByCode('KB_APPROVER', 'Aprobador de conocimiento'));
    const two = await api(acmeAdmin).put(`/api/v1/admin/users/${ids[users.agent]}/roles`, { roleIds: [roleIds.KB_EDITOR, approverRoleId] });
    expect(two.status).toBe(409);
    expect(two.body.code).toBe('SINGLE_ROLE_ONLY');
    const twoOnCreate = await createUserWithPassword(server, acmeAdmin, {
      email: `dos.roles.${run}@acmefin.co`, fullName: 'Dos roles', roleIds: [roleIds.AGENT, roleIds.QA_LEAD],
    }, PWD);
    expect(twoOnCreate.status).toBe(409);
    expect(twoOnCreate.body.code).toBe('SINGLE_ROLE_ONLY');
    // El mismo rol repetido no es "dos roles"
    expect((await api(acmeAdmin).put(`/api/v1/admin/users/${ids[users.agent]}/roles`, { roleIds: [roleIds.AGENT, roleIds.AGENT] })).status).toBe(200);
    agentToken = await loginFull(server, users.agent, SLUG, { password: PWD, secret: secrets.agent });
  });

  it('SEG-03 (D-4): un rol nuevo no puede reunir permisos incompatibles; TENANT_ADMIN no puede darse la retención', async () => {
    const perms = (await api(acmeAdmin).get('/api/v1/admin/permissions')).body.items as Array<{ id: string; code: string }>;
    const pid = (code: string) => perms.find((p) => p.code === code)!.id;

    const editPublish = await api(acmeAdmin).post('/api/v1/admin/roles', {
      code: `REDACTOR_PUBLICADOR_${run}`, name: 'Redacta y publica', permissionIds: [pid('knowledge.documents.edit'), pid('knowledge.documents.publish')],
    });
    expect(editPublish.status).toBe(409);
    expect(editPublish.body.code).toBe('SOD_CONFLICT');

    // La política base de TENANT_ADMIN (administra usuarios) + retención explícita → incompatible
    const adminRetention = await api(acmeAdmin).put(`/api/v1/admin/roles/${roleIds.TENANT_ADMIN}/permissions`, { permissionIds: [pid('audit.retention.manage')] });
    expect(adminRetention.status).toBe(409);
    expect(adminRetention.body.code).toBe('SOD_CONFLICT');

    // Un rol a la medida con permisos compatibles sí se crea y se asigna (la opción para necesidades combinadas)
    const custom = await api(acmeAdmin).post('/api/v1/admin/roles', {
      code: `ASESOR_PQRS_${run}`, name: 'Asesor con gestión PQRS', permissionIds: [pid('conversation.inbox.handle'), pid('cases.pqrs.manage'), pid('crm.contacts.read')],
    });
    expect(custom.status).toBe(201);
    const email = `asesor.pqrs.${run}@acmefin.co`;
    expect((await createUserWithPassword(server, acmeAdmin, { email, fullName: 'Asesor PQRS', roleIds: [custom.body.id] }, PWD)).status).toBe(201);
    const res = await login(server, email, SLUG, PWD);
    expect(res.status).toBe(201);
    expect(res.body.user.roles).toEqual([`ASESOR_PQRS_${run}`]);
  });

  it('SEG-04 (D-3/D-5): Seguridad aprueba break-glass, gestiona retención y restablece MFA; el administrador ya no la tiene; el auditor solo lee', async () => {
    const adminMe = (await api(acmeAdmin).get('/api/v1/me')).body;
    expect(adminMe.permissions).not.toContain('audit.retention.manage');

    const security = await loginFull(server, 'seguridad@acmefin.co', SLUG);
    const secMe = (await api(security).get('/api/v1/me')).body;
    expect(secMe.roles).toEqual(['SECURITY_OFFICER']);
    expect(secMe.permissions).toEqual(expect.arrayContaining(['audit.retention.manage', 'iam.break_glass.approve', 'audit.events.read', 'iam.mfa.reset']));
    expect(secMe.permissions).not.toContain('iam.users.manage');
    expect((await api(security).get('/api/v1/admin/users')).status).toBe(403);

    // Segundo aprobador real, distinto del administrador
    const req = await api(agentToken).post('/api/v1/admin/break-glass/requests', {
      roleId: roleIds.QA_LEAD,
      reason: 'Calibración urgente: el líder de calidad está incapacitado hoy',
      durationMinutes: 15,
    });
    expect(req.status).toBe(201);
    const approved = await api(security).post(`/api/v1/admin/break-glass/requests/${req.body.id}/approve`, { decisionReason: 'Validado con la gerencia de operaciones' });
    expect(approved.status).toBe(201);
    expect(approved.body.status).toBe('APPROVED');
    expect((await api(security).post(`/api/v1/admin/break-glass/requests/${req.body.id}/revoke`, { reason: 'Prueba concluida' })).status).toBe(201);

    // Seguridad restablece el MFA de un administrador (sin administrar usuarios); no el suyo
    expect(adminMe.permissions).toContain('iam.mfa.reset');
    const secReset = await api(security).post(`/api/v1/admin/users/${ids[users.adminB]}/mfa/reset`, {
      reason: 'Administrador sin dispositivo ni códigos; identidad validada (ticket SINT-002)',
    });
    expect(secReset.status).toBe(201);
    expect(secReset.body.userId).toBe(ids[users.adminB]);
    const secSelf = await api(security).post(`/api/v1/admin/users/${secMe.userId}/mfa/reset`, { reason: 'Intento de restablecer el propio factor' });
    expect(secSelf.status).toBe(403);
    expect(secSelf.body.code).toBe('SELF_MFA_RESET');

    const auditor = await loginFull(server, 'auditor@acmefin.co', SLUG);
    const audMe = (await api(auditor).get('/api/v1/me')).body;
    expect(audMe.roles).toEqual(['AUDITOR']);
    expect(audMe.permissions).toEqual(['audit.events.read']);
    expect((await api(auditor).post(`/api/v1/admin/users/${ids[users.adminB]}/mfa/reset`, { reason: 'El auditor no puede restablecer factores' })).status).toBe(403);
    expect((await api(auditor).get('/api/v1/audit/events?limit=1')).status).toBe(200);
    expect((await api(auditor).get('/api/v1/admin/users')).status).toBe(403);
    expect((await api(auditor).get('/api/v1/conversations?limit=1')).status).toBe(403);
  });

  it('SEG-02: un rol personalizado con código de rol de sistema NO hereda sus capacidades', async () => {
    // BI_ANALYST es un rol de sistema del código que no existe en la base de Acme
    const fakeId = await roleIdByCode('BI_ANALYST', 'Imitación de rol de sistema');
    const tenantId = (await api(acmeAdmin).get('/api/v1/me')).body.tenantId as string;
    const isSystem = await app.get(DatabaseService).withTenantTx({ tenantId, actorId: null, correlationId: 'test-seg-02' }, async (client) =>
      (await client.query<{ is_system_role: boolean }>(`SELECT is_system_role FROM iam.roles WHERE id = $1`, [fakeId])).rows[0].is_system_role,
    );
    expect(isSystem).toBe(false);
    const email = `imitacion.${run}@acmefin.co`;
    expect((await createUserWithPassword(server, acmeAdmin, { email, fullName: 'Imitación', roleIds: [fakeId] }, PWD)).status).toBe(201);
    const res = await login(server, email, SLUG, PWD);
    expect(res.status).toBe(201); // no hereda la exportación de métricas (sensible) ni exige MFA
    expect(res.body.user.permissions).not.toContain('analytics.metrics.export');
    expect(res.body.user.permissions).not.toContain('audit.events.read');
    expect((await api(res.body.accessToken).get('/api/v1/audit/events')).status).toBe(403);
  });

  it('SES-01: cambiar los permisos de un rol revoca las sesiones de quienes lo tienen', async () => {
    const email = `rol.dinamico.${run}@acmefin.co`;
    const perms = await api(acmeAdmin).get('/api/v1/admin/permissions');
    const read = (perms.body.items as Array<{ id: string; code: string }>).find((p) => p.code === 'crm.contacts.read')!;
    const role = await api(acmeAdmin).post('/api/v1/admin/roles', { code: `LECTOR_${run}`, name: 'Lector', permissionIds: [read.id] });
    expect((await createUserWithPassword(server, acmeAdmin, { email, fullName: 'Lector', roleIds: [role.body.id] }, PWD)).status).toBe(201);
    const token = (await login(server, email, SLUG, PWD)).body.accessToken as string;
    expect((await api(token).get('/api/v1/contacts?limit=1')).status).toBe(200);

    const changed = await api(acmeAdmin).put(`/api/v1/admin/roles/${role.body.id}/permissions`, { permissionIds: [] });
    expect(changed.status).toBe(200);
    expect(changed.body.revokedSessions).toBeGreaterThanOrEqual(1);
    expect((await api(token).get('/api/v1/contacts?limit=1')).status).toBe(401);
  });
});
