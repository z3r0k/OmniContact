import { INestApplication } from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseService } from '../src/database/database.service';
import { SlaMonitor } from '../src/messaging/sla-monitor';
import { WorkerDb } from '../src/messaging/worker-db';
import { createConfiguredApp } from '../src/main';
import { adminTokens, freshTotp, login, loginFull } from './helpers/auth';
import { createUserWithPassword } from './helpers/users';

/** F13-21: la clave demo publicada ya no vale para cuentas nuevas; esta es solo de prueba. */
const NEW_USER_PASSWORD = 'ClaveDePrueba2026!';

/**
 * Fase 4 — PQRS: calendarios hábiles, SLA versionado, pausas, alertas idempotentes y evidencia.
 * Datos SINTÉTICOS: los calendarios y festivos de estas pruebas son ficticios (jurisdicciones ZA..ZH)
 * y no representan ninguna jurisdicción real. Base desechable.
 */
const ACME = '11111111-1111-1111-1111-111111111111';
const run = randomBytes(2).toString('hex').toUpperCase().slice(0, 3);
const jur = (i: number) => `Z${'ABCDEFGH'[i]}-${run}`;
const code = (name: string) => `TEST-${name}-${run}`;
const silent = { log: () => undefined };
const iso = (d: string | Date) => new Date(d).toISOString();

const WEEKDAYS_SPLIT = [1, 2, 3, 4, 5].flatMap((d) => [
  { isoDow: d, start: '08:00', end: '12:00' },
  { isoDow: d, start: '13:00', end: '17:00' },
]);
const WEEKDAYS_9_17 = [1, 2, 3, 4, 5].map((d) => ({ isoDow: d, start: '09:00', end: '17:00' }));

describe('Fase 4 — PQRS, calendarios hábiles y SLA (API, worker y base reales)', () => {
  let app: INestApplication;
  let db: DatabaseService;
  const workerDb = new WorkerDb();
  const monitor = new SlaMonitor(workerDb, silent);
  let admin: string;
  let sup: string;
  let agent: string;
  let novaAdmin: string;
  let supId: string;
  let contactId: string;
  const cal: Record<string, string> = {};
  const state: Record<string, any> = {};

  const http = () => app.getHttpServer();
  const api = (token: string) => ({
    get: (url: string) => request(http()).get(url).set('Authorization', `Bearer ${token}`),
    post: (url: string, body?: object) => request(http()).post(url).set('Authorization', `Bearer ${token}`).send(body ?? {}),
  });
  /** SQL con el rol de la API (RLS de Acme). */
  const q = <R = any>(sql: string, params: unknown[] = []) =>
    db.withTenantTx({ tenantId: ACME, actorId: null, correlationId: `test-f4-${run}` }, async (c) => (await c.query(sql, params)).rows as R[]);
  const sqlError = async (sql: string, params: unknown[] = []) => {
    try {
      await q(sql, params);
      return null;
    } catch (err) {
      return (err as { code?: string }).code ?? 'ERR';
    }
  };

  /** Calendario aprobado con cuatro ojos: lo propone la administración y lo aprueba supervisión. */
  async function approvedCalendar(key: string, jurisdiction: string, timezone: string, hours: object[], exceptions: object[] = []) {
    const draft = await api(admin).post('/api/v1/sla/calendars', {
      code: code(key), name: `Calendario FICTICIO de prueba ${key}`, jurisdiction, timezone, effectiveFrom: '2020-01-01',
      sourceReference: 'Datos sintéticos de prueba', hours, exceptions, reason: 'Calendario sintético para pruebas de la Fase 4',
    });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    expect(draft.body.status).toBe('DRAFT');
    const ok = await api(sup).post(`/api/v1/sla/calendars/${draft.body.id}/approve`, {
      approvalReference: `ACTA-SINT-${key}`, reason: 'Aprobación sintética de prueba (cuatro ojos)',
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.status).toBe('APPROVED');
    cal[key] = draft.body.id;
    return draft.body.id as string;
  }

  async function approvedPolicy(body: Record<string, unknown>) {
    const draft = await api(admin).post('/api/v1/sla/policies', { reason: 'Política sintética para pruebas de la Fase 4', ...body });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    const ok = await api(sup).post(`/api/v1/sla/policies/${draft.body.id}/approve`, {
      approvalReference: 'ACTA-SINT-POLITICA', reason: 'Aprobación sintética de prueba (cuatro ojos)',
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    return ok.body as { id: string; policy_key: string; version: number; effective_from: string };
  }

  const simulate = async (calendarId: string, start: string, businessMinutes: number) => {
    const r = await api(sup).post('/api/v1/sla/simulate', { calendarId, start, businessMinutes });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return iso(r.body.dueAt);
  };
  const between = async (calendarId: string, start: string, end: string) => {
    const r = await api(sup).post('/api/v1/sla/simulate', { calendarId, start, end });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.businessMinutesBetween as number;
  };

  async function newCase(jurisdiction: string, subject: string, extra: Record<string, unknown> = {}) {
    const r = await api(sup).post('/api/v1/cases', {
      contactId, pqrsType: 'CLAIM', priority: 'HIGH', subject, jurisdiction, channelType: 'EMAIL',
      description: 'Caso sintético de prueba de la Fase 4 (SLA hábil).', ...extra,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body;
  }

  beforeAll(async () => {
    app = await createConfiguredApp();
    await app.init();
    db = app.get(DatabaseService);
    ({ acmeAdmin: admin, novaAdmin } = adminTokens());
    agent = await loginFull(http(), 'agente1@acmefin.co', 'acme-fin-co');
    // Segunda persona para los cuatro ojos: supervisión sintética que enrola su segundo factor
    // (las aprobaciones de calendario y política exigen sesión verificada con MFA).
    const roles = await api(admin).get('/api/v1/admin/roles');
    const supRole = (roles.body.items as Array<{ id: string; code: string }>).find((r) => r.code === 'SUPERVISOR')!;
    const email = `f4.supervision.${run.toLowerCase()}.${Date.now()}@acmefin.co`;
    const created = await createUserWithPassword(http(), admin, { email, fullName: 'Supervisión sintética F4', roleIds: [supRole.id] }, NEW_USER_PASSWORD);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    supId = created.body.id;
    const first = await login(http(), email, 'acme-fin-co', NEW_USER_PASSWORD);
    expect(first.status).toBe(201);
    const start = await api(first.body.accessToken).post('/api/v1/auth/mfa/enrollment');
    expect(start.status).toBe(201);
    const confirm = await api(first.body.accessToken).post('/api/v1/auth/mfa/enrollment/confirm', { code: await freshTotp(start.body.secret) });
    expect(confirm.status, JSON.stringify(confirm.body)).toBe(201);
    expect(confirm.body.user.mfaVerified).toBe(true);
    sup = confirm.body.accessToken;
    contactId = (await q<{ id: string }>(`SELECT id FROM crm.contacts ORDER BY created_at LIMIT 1`))[0].id;
  });

  afterAll(async () => {
    await app?.close();
    await workerDb.close();
  });

  it('SLA-01: tiempo hábil — día normal, almuerzo, fin de semana, festivo, fuera de horario, cierre parcial y horario especial', async () => {
    const id = await approvedCalendar('BOG', jur(0), 'America/Bogota', WEEKDAYS_SPLIT, [
      { date: '2027-03-15', kind: 'HOLIDAY', description: 'Festivo FICTICIO de prueba' },
      { date: '2027-03-17', kind: 'CLOSURE', start: '08:00', end: '10:00', description: 'Cierre parcial FICTICIO' },
      { date: '2027-03-20', kind: 'SPECIAL_HOURS', start: '09:00', end: '11:00', description: 'Sábado especial FICTICIO' },
    ]);
    // Bogotá = UTC-5 (sin horario de verano)
    expect(await simulate(id, '2027-03-01T09:00:00-05:00', 120)).toBe('2027-03-01T16:00:00.000Z'); // lunes normal
    expect(await simulate(id, '2027-03-01T11:30:00-05:00', 60)).toBe('2027-03-01T18:30:00.000Z'); // cruza el almuerzo
    expect(await simulate(id, '2027-03-05T16:00:00-05:00', 120)).toBe('2027-03-08T14:00:00.000Z'); // viernes -> lunes
    expect(await simulate(id, '2027-03-12T16:00:00-05:00', 120)).toBe('2027-03-16T14:00:00.000Z'); // lunes festivo -> martes
    expect(await simulate(id, '2027-03-06T10:00:00-05:00', 60)).toBe('2027-03-08T14:00:00.000Z'); // sábado (fuera de horario)
    expect(await simulate(id, '2027-03-02T20:00:00-05:00', 30)).toBe('2027-03-03T13:30:00.000Z'); // noche -> mañana siguiente
    expect(await simulate(id, '2027-03-17T08:00:00-05:00', 60)).toBe('2027-03-17T16:00:00.000Z'); // cierre parcial 8–10
    expect(await simulate(id, '2027-03-20T08:00:00-05:00', 60)).toBe('2027-03-20T15:00:00.000Z'); // sábado especial 9–11
    expect(await simulate(id, '2027-03-01T09:00:00-05:00', 0)).toBe('2027-03-01T14:00:00.000Z');
    expect(await between(id, '2027-03-05T16:00:00-05:00', '2027-03-08T10:00:00-05:00')).toBe(180);
    expect(await between(id, '2027-03-12T08:00:00-05:00', '2027-03-16T08:00:00-05:00')).toBe(480); // festivo no cuenta
  });

  it('SLA-02: cambio de horario (DST) y zonas horarias distintas dan vencimientos distintos para el mismo instante', async () => {
    const ny = await approvedCalendar('NYC', jur(1), 'America/New_York', WEEKDAYS_9_17);
    // Inicio del horario de verano 2027-03-14: viernes 16:00 EST (21:00Z) + 120 -> lunes 10:00 EDT = 14:00Z (no 15:00Z)
    expect(await simulate(ny, '2027-03-12T16:00:00-05:00', 120)).toBe('2027-03-15T14:00:00.000Z');
    expect(await between(ny, '2027-03-12T21:00:00Z', '2027-03-15T14:00:00Z')).toBe(120);
    // Fin del horario de verano 2027-11-07: viernes 16:00 EDT (20:00Z) + 120 -> lunes 10:00 EST = 15:00Z
    expect(await simulate(ny, '2027-11-05T16:00:00-04:00', 120)).toBe('2027-11-08T15:00:00.000Z');

    const tokyo = await approvedCalendar('TYO', jur(2), 'Asia/Tokyo', WEEKDAYS_9_17);
    const bogota = cal.BOG;
    const instant = '2027-03-01T14:00:00Z'; // lunes 09:00 en Bogotá; lunes 23:00 en Tokio
    expect(await simulate(bogota, instant, 60)).toBe('2027-03-01T15:00:00.000Z');
    expect(await simulate(tokyo, instant, 60)).toBe('2027-03-02T01:00:00.000Z'); // martes 10:00 JST
  });

  it('SLA-03: gobierno — cuatro ojos, inmutabilidad, nada sintético desde la API y permisos', async () => {
    const draft = await api(admin).post('/api/v1/sla/calendars', {
      code: code('SELF'), name: 'Autoaprobación FICTICIA', jurisdiction: jur(3), timezone: 'America/Bogota', effectiveFrom: '2020-01-01',
      hours: WEEKDAYS_9_17, reason: 'Intento sintético de autoaprobación',
    });
    expect(draft.status).toBe(201);
    const self = await api(admin).post(`/api/v1/sla/calendars/${draft.body.id}/approve`, { approvalReference: 'ACTA-X', reason: 'Intento de autoaprobación sintético' });
    expect(self.status).toBe(409);
    expect((await api(sup).post(`/api/v1/sla/calendars/${draft.body.id}/approve`, { reason: 'Falta la referencia de aprobación' })).status).toBe(400);
    const badTz = await api(admin).post('/api/v1/sla/calendars', {
      code: code('BADTZ'), name: 'Zona inválida', jurisdiction: jur(3), timezone: 'America/Atlantida', effectiveFrom: '2020-01-01',
      hours: WEEKDAYS_9_17, reason: 'Zona horaria inexistente sintética',
    });
    expect(badTz.status).toBe(409);
    // Aprobado = inmutable; sin borrado; la API no puede sembrar SYNTHETIC
    expect(await sqlError(`UPDATE cases.business_calendars SET timezone = 'UTC' WHERE id = $1`, [cal.BOG])).toBe('42501');
    expect(await sqlError(`DELETE FROM cases.business_calendars WHERE id = $1`, [cal.BOG])).toBe('42501');
    expect(await sqlError(`INSERT INTO cases.business_calendar_exceptions (tenant_id, calendar_id, exception_date, kind, description)
                           VALUES ($1, $2, '2027-12-24', 'HOLIDAY', 'x')`, [ACME, cal.BOG])).toBe('42501');
    expect(await sqlError(`INSERT INTO cases.business_calendars (tenant_id, code, version, name, jurisdiction, timezone, status, effective_from)
                           VALUES ($1, $2, 1, 'x', 'ZZ', 'UTC', 'SYNTHETIC', '2020-01-01')`, [ACME, code('SYN')])).toBe('23514');
    // Políticas: quien propone no aprueba; el asesor no gestiona SLA
    const pol = await api(admin).post('/api/v1/sla/policies', {
      name: 'Autoaprobación de política FICTICIA', jurisdiction: jur(3), firstResponseMinutes: 60, resolutionMinutes: 600,
      reason: 'Intento sintético de autoaprobación',
    });
    expect(pol.status).toBe(201);
    expect((await api(admin).post(`/api/v1/sla/policies/${pol.body.id}/approve`, { approvalReference: 'ACTA-X', reason: 'Intento de autoaprobación sintético' })).status).toBe(409);
    expect((await api(agent).post('/api/v1/sla/policies', {})).status).toBe(403);
    expect((await api(agent).get('/api/v1/sla/calendars')).status).toBe(403);
    // RLS: otra organización no ve el calendario
    expect((await api(novaAdmin).get(`/api/v1/sla/calendars/${cal.BOG}`)).status).toBe(404);
    expect((await api(novaAdmin).post('/api/v1/sla/simulate', { calendarId: cal.BOG, start: '2027-03-01T09:00:00Z', businessMinutes: 10 })).status).toBe(404);
    // La configuración queda auditada con el motivo
    const ev = await q<{ action: string; reason: string }>(
      `SELECT action, reason FROM audit.audit_events WHERE resource_id = $1 ORDER BY chain_sequence_no`, [cal.BOG]);
    expect(ev.map((e) => e.action)).toEqual(['BUSINESS_CALENDAR_PROPOSED', 'BUSINESS_CALENDAR_APPROVED']);
    expect(ev[1].reason).toContain('cuatro ojos');
  });

  it('SLA-04: el caso aplica una política identificable y versionada y vence en tiempo hábil (no minutos corridos)', async () => {
    const p = await approvedPolicy({
      name: `Reclamos FICTICIA ${run}`, jurisdiction: jur(0), pqrsType: 'CLAIM', firstResponseMinutes: 60, resolutionMinutes: 960,
      warningThresholdPct: 50, unassignedAlertMinutes: 30,
      escalations: [{ level: 1, triggerPct: 60, targetUserId: supId }, { level: 2, triggerPct: 90, targetUserId: supId }],
    });
    state.policyV1 = p;
    const c = await newCase(jur(0), `Caso SLA hábil ${run}`);
    state.case1 = c;
    expect(c.sla.calc_mode).toBe('BUSINESS_CALENDAR');
    expect(c.sla_policy_id).toBe(p.id);
    expect(c.sla.policy_version).toBe(1);
    expect(c.sla.calendar_id).toBe(cal.BOG);
    expect(c.sla.timezone).toBe('America/Bogota');
    const [check] = await q<{ expected: Date; running: Date }>(
      `SELECT cases.business_add_minutes($1, $2::timestamptz, 960) AS expected, $2::timestamptz + interval '960 minutes' AS running`,
      [cal.BOG, c.received_at]);
    expect(iso(c.due_at)).toBe(iso(check.expected));
    expect(iso(c.due_at)).not.toBe(iso(check.running));
    expect(new Date(c.due_at).getTime() - new Date(c.received_at).getTime()).toBeGreaterThan(960 * 60_000);
    // Evidencia de radicación: número, canal, actor y hash del contenido radicado
    const [filing] = await q<{ kind: string; channel_type: string; content_sha256: string; sent_by_user_id: string; delivery_status: string }>(
      `SELECT kind, channel_type::text, content_sha256, sent_by_user_id, delivery_status FROM cases.case_communications WHERE case_id = $1`, [c.id]);
    expect(filing).toMatchObject({ kind: 'FILING_RECEIPT', channel_type: 'EMAIL', sent_by_user_id: supId, delivery_status: 'NOT_APPLICABLE' });
    expect(filing.content_sha256).toBe(createHash('sha256').update(`Caso SLA hábil ${run}\nCaso sintético de prueba de la Fase 4 (SLA hábil).`).digest('hex'));
    const [created] = await q<{ after_redacted: Record<string, unknown> }>(
      `SELECT after_redacted FROM audit.audit_events WHERE action = 'PQRS_CASE_CREATED' AND resource_id = $1`, [c.id]);
    expect(created.after_redacted).toMatchObject({ slaPolicyId: p.id, slaPolicyVersion: 1, slaCalcMode: 'BUSINESS_CALENDAR' });
  });

  it('SLA-05: una versión nueva de la política aplica a casos nuevos; los existentes conservan la suya', async () => {
    const v2 = await approvedPolicy({
      policyKey: state.policyV1.policy_key, name: `Reclamos FICTICIA ${run} v2`, jurisdiction: jur(0), pqrsType: 'CLAIM',
      firstResponseMinutes: 120, resolutionMinutes: 1440, warningThresholdPct: 50,
    });
    expect(v2.version).toBe(2);
    const [v1] = await q<{ effective_to: Date; status: string }>(`SELECT effective_to, status FROM cases.sla_policies WHERE id = $1`, [state.policyV1.id]);
    expect(iso(v1.effective_to)).toBe(iso(v2.effective_from));
    const old = await api(sup).get(`/api/v1/cases/${state.case1.id}`);
    expect(old.body.sla.policy_version).toBe(1);
    expect(iso(old.body.pqrsCase.due_at)).toBe(iso(state.case1.due_at));
    const c2 = await newCase(jur(0), `Caso con política v2 ${run}`);
    expect(c2.sla_policy_id).toBe(v2.id);
    expect(c2.sla.policy_version).toBe(2);
    const [exp] = await q<{ d: Date }>(`SELECT cases.business_add_minutes($1, $2::timestamptz, 1440) AS d`, [cal.BOG, c2.received_at]);
    expect(iso(c2.due_at)).toBe(iso(exp.d));
    // Una política aprobada no se edita: cambiarla es crear otra versión
    expect(await sqlError(`UPDATE cases.sla_policies SET resolution_minutes = 1 WHERE id = $1`, [v2.id])).toBe('42501');
  });

  it('SLA-06: pausa configurable — apagada por defecto; con la regla activa, pausa y reanuda recalculando en tiempo hábil', async () => {
    // Sin regla (política comodín sintética de la organización): esperar al cliente NO pausa
    const plain = await newCase('DEFAULT', `Caso sin pausa ${run}`, { pqrsType: 'SUGGESTION', priority: 'LOW' });
    const noPause = await api(sup).post(`/api/v1/cases/${plain.id}/status`, { status: 'WAITING_CUSTOMER', reason: 'Se solicitó información al cliente' });
    expect(noPause.status).toBe(201);
    expect(noPause.body.sla.is_paused).toBe(false);

    // Con regla: la política nombra el calendario por código (otra jurisdicción, sin calendario propio)
    await approvedPolicy({
      name: `Pausa FICTICIA ${run}`, jurisdiction: jur(4), pqrsType: 'CLAIM', firstResponseMinutes: 60, resolutionMinutes: 960,
      calendarCode: code('BOG'), pauseOnStatuses: ['WAITING_CUSTOMER'],
    });
    const c = await newCase(jur(4), `Caso con pausa ${run}`);
    expect(c.sla.calendar_id).toBe(cal.BOG);
    const paused = await api(sup).post(`/api/v1/cases/${c.id}/status`, { status: 'WAITING_CUSTOMER', reason: 'Se solicitó información al cliente' });
    expect(paused.status).toBe(201);
    expect(paused.body.sla).toMatchObject({ is_paused: true, state: 'PAUSED' });
    const [pe] = await q<{ paused_at: Date; remaining_resolution_minutes: string }>(
      `SELECT paused_at, remaining_resolution_minutes FROM cases.sla_pause_events WHERE case_id = $1 AND resumed_at IS NULL`, [c.id]);
    const [rem] = await q<{ m: string }>(`SELECT cases.business_minutes_between($1, $2::timestamptz, $3::timestamptz)::text AS m`,
      [cal.BOG, pe.paused_at, c.due_at]);
    expect(Number(pe.remaining_resolution_minutes)).toBeCloseTo(Number(rem.m), 3);

    const resumed = await api(sup).post(`/api/v1/cases/${c.id}/status`, { status: 'IN_PROGRESS', reason: 'El cliente respondió' });
    expect(resumed.status).toBe(201);
    expect(resumed.body.sla.is_paused).toBe(false);
    const [ev] = await q<{ resumed_at: Date; remaining_resolution_minutes: string; resume_status: string }>(
      `SELECT resumed_at, remaining_resolution_minutes, resume_status::text FROM cases.sla_pause_events WHERE case_id = $1`, [c.id]);
    expect(ev.resume_status).toBe('IN_PROGRESS');
    const [due] = await q<{ d: Date }>(`SELECT cases.business_add_minutes($1, $2::timestamptz, $3::numeric) AS d`,
      [cal.BOG, ev.resumed_at, ev.remaining_resolution_minutes]);
    expect(iso(resumed.body.due_at)).toBe(iso(due.d));
    const actions = await q<{ action: string }>(`SELECT action FROM audit.audit_events WHERE action = 'PQRS_CASE_STATUS_CHANGED' AND resource_id = $1`, [c.id]);
    expect(actions).toHaveLength(2);
    // Un caso resuelto/cerrado no acepta cambios operativos (nada se reabre ni se cierra por esta vía)
    expect((await api(sup).post(`/api/v1/cases/${c.id}/status`, { status: 'IN_PROGRESS', reason: 'Mismo estado de nuevo' })).status).toBe(409);
  });

  it('SLA-07: alertas de proximidad, vencimiento, primera respuesta, sin responsable y escalamiento: una sola vez y auditadas', async () => {
    const c = state.case1;
    await q(`UPDATE cases.pqrs_cases SET assigned_user_id = NULL WHERE id = $1`, [c.id]); // sin responsable (dato sintético)
    const [t] = await q<{ warn: Date; esc1: Date; esc2: Date; due: Date }>(
      `SELECT cases.business_add_minutes(si.calendar_id, si.started_at, ceil(si.resolution_target_minutes * 0.50)) + interval '1 second' AS warn,
              cases.business_add_minutes(si.calendar_id, si.started_at, ceil(si.resolution_target_minutes * 0.60)) + interval '1 second' AS esc1,
              cases.business_add_minutes(si.calendar_id, si.started_at, ceil(si.resolution_target_minutes * 0.90)) + interval '1 second' AS esc2,
              si.resolution_due_at + interval '1 minute' AS due
         FROM cases.sla_instances si WHERE si.case_id = $1`, [c.id]);
    const only = { caseIds: [c.id] };
    const alerts = async () => (await q<{ alert_type: string; escalation_level: number }>(
      `SELECT alert_type, escalation_level FROM cases.sla_alerts WHERE case_id = $1 ORDER BY created_at, alert_type`, [c.id]));

    await monitor.runOnce(new Date(t.warn), only);
    await monitor.runOnce(new Date(t.warn), only);
    expect((await alerts()).map((a) => a.alert_type).sort()).toEqual(['FIRST_RESPONSE_OVERDUE', 'RESOLUTION_WARNING', 'UNASSIGNED']);

    await monitor.runOnce(new Date(t.esc1), only);
    await monitor.runOnce(new Date(t.esc1), only);
    await monitor.runOnce(new Date(t.esc2), only);
    await monitor.runOnce(new Date(t.due), only);
    await monitor.runOnce(new Date(t.due), only);
    const all = await alerts();
    expect(all.filter((a) => a.alert_type === 'ESCALATION').map((a) => a.escalation_level).sort()).toEqual([1, 2]);
    expect(all.filter((a) => a.alert_type === 'RESOLUTION_BREACHED')).toHaveLength(1);
    expect(all.filter((a) => a.alert_type === 'RESOLUTION_WARNING')).toHaveLength(1);
    expect(all).toHaveLength(6);

    // Un evento en la Outbox por alerta (Fase 2) y uno de auditoría por alerta
    const events = await q<{ event_type: string }>(
      `SELECT event_type FROM integration.outbox_events WHERE aggregate_id = $1 AND event_type IN
         ('CaseSlaWarning','CaseSlaBreached','CaseFirstResponseOverdue','CaseUnassigned','CaseSlaEscalated')`, [c.id]);
    expect(events.map((e) => e.event_type).sort()).toEqual(
      ['CaseFirstResponseOverdue', 'CaseSlaBreached', 'CaseSlaEscalated', 'CaseSlaEscalated', 'CaseSlaWarning', 'CaseUnassigned']);
    const audits = await q<{ n: number }>(`SELECT count(*)::int AS n FROM audit.audit_events WHERE resource_id = $1 AND action LIKE 'PQRS_SLA_%'`, [c.id]);
    expect(audits[0].n).toBe(6);
    const [si] = await q<{ current_escalation_level: number; breached_at: Date | null; first_response_met: boolean | null }>(
      `SELECT current_escalation_level, breached_at, first_response_met FROM cases.sla_instances WHERE case_id = $1`, [c.id]);
    expect(si).toMatchObject({ current_escalation_level: 2, first_response_met: false });
    expect(si.breached_at).not.toBeNull();
    // El monitor no cambia el estado del caso ni lo cierra
    const [st] = await q<{ status: string }>(`SELECT status::text FROM cases.pqrs_cases WHERE id = $1`, [c.id]);
    expect(st.status).toBe('OPEN');
    // La API y el worker no pueden alterar ni borrar alertas
    expect(await sqlError(`DELETE FROM cases.sla_alerts WHERE case_id = $1`, [c.id])).toBe('42501');
    await q(`UPDATE cases.pqrs_cases SET assigned_user_id = $2 WHERE id = $1`, [c.id, supId]);
  });

  it('SLA-08: la respuesta conserva evidencia (hash, actor, canal, entrega e ID del proveedor) vinculada al caso; no se envía', async () => {
    const c = await newCase(jur(0), `Caso con respuesta ${run}`);
    const resp = await api(sup).post(`/api/v1/cases/${c.id}/communications`, {
      kind: 'RESPONSE', direction: 'OUTBOUND', channelType: 'EMAIL', subject: 'Respuesta a su reclamo', body: 'Texto sintético de respuesta.',
    });
    expect(resp.status, JSON.stringify(resp.body)).toBe(201);
    expect(resp.body.communication.delivery_status).toBe('RECORDED_NOT_SENT');
    expect(resp.body.communication.content_sha256).toBe(createHash('sha256').update('Respuesta a su reclamo\nTexto sintético de respuesta.').digest('hex'));
    // F13-07 (decisión 2026-12-10): registrar el texto no cumple el plazo; lo cumple el envío aceptado
    const met = async () => (await q<{ first_response_met: boolean | null }>(`SELECT first_response_met FROM cases.sla_instances WHERE case_id = $1`, [c.id]))[0].first_response_met;
    expect(resp.body.sla.first_responded_at).toBeNull();
    expect(await met()).toBeNull();

    const commId = resp.body.communication.id;
    const ev = (status: string, extra: object = {}) =>
      api(sup).post(`/api/v1/cases/${c.id}/communications/${commId}/delivery-events`, { status, ...extra });
    expect((await ev('SENT', { providerName: 'correo-manual', providerMessageId: `<msg-${run}@sintetico>` })).status).toBe(201);
    expect(await met()).toBe(true);
    expect((await ev('DELIVERED', { occurredAt: '2099-01-01T00:00:00Z' })).status).toBe(409); // fecha futura
    const delivered = await ev('DELIVERED', { evidenceSha256: 'a'.repeat(64), evidenceRef: 'acuse-sintetico' });
    expect(delivered.status).toBe(201);
    expect(delivered.body.communication.delivery_status).toBe('DELIVERED');
    const late = await ev('QUEUED');
    expect(late.body.communication.delivery_status).toBe('DELIVERED'); // un evento tardío no retrocede el estado
    const list = await api(sup).get(`/api/v1/cases/${c.id}/communications`);
    const item = list.body.items.find((i: { id: string }) => i.id === commId);
    expect(item.provider_message_id).toBe(`<msg-${run}@sintetico>`);
    expect(item.delivery_events.map((e: { status: string }) => e.status)).toEqual(['SENT', 'DELIVERED', 'QUEUED']);
    // Radicación: sin eventos de entrega (no aplica)
    const filingId = list.body.items.find((i: { kind: string }) => i.kind === 'FILING_RECEIPT').id;
    expect((await api(sup).post(`/api/v1/cases/${c.id}/communications/${filingId}/delivery-events`, { status: 'SENT' })).status).toBe(409);
    // Evidencia inmutable y sin borrado (privilegios + trigger)
    expect(await sqlError(`UPDATE cases.case_communications SET body_text = 'alterado' WHERE id = $1`, [commId])).toBe('42501');
    expect(await sqlError(`UPDATE cases.case_communications SET delivery_status = 'READ' WHERE id = $1`, [commId])).toBe('42501');
    expect(await sqlError(`DELETE FROM cases.case_communications WHERE id = $1`, [commId])).toBe('42501');
    const audit = await q<{ action: string }>(
      `SELECT action FROM audit.audit_events WHERE resource_id = $1 ORDER BY chain_sequence_no`, [commId]);
    expect(audit.map((a) => a.action)).toEqual(['PQRS_COMMUNICATION_RECORDED', 'PQRS_COMMUNICATION_DELIVERY_RECORDED',
      'PQRS_COMMUNICATION_DELIVERY_RECORDED', 'PQRS_COMMUNICATION_DELIVERY_RECORDED']);
    // No se envió nada: no hay eventos de mensajería saliente para el caso
    const out = await q(`SELECT 1 FROM integration.outbox_events WHERE aggregate_id = $1 AND event_type ILIKE '%Message%'`, [c.id]);
    expect(out).toHaveLength(0);
  });

  it('SLA-09: panel de coordinación con SLA hábil y política; cierre bloqueado con tarea obligatoria pendiente', async () => {
    const c = state.case1;
    const wi = await api(sup).post('/api/v1/work-items', {
      sourceType: 'PQRS_CASE', caseId: c.id, title: `Tarea bloqueante ${run}`, processArea: 'Prevención de Fraude',
      rootCauseCluster: 'CAUSA_SINTETICA', regionCode: 'REG-SINT', priority: 'HIGH', isBlockingClosure: true,
    });
    expect(wi.status, JSON.stringify(wi.body)).toBe(201);
    expect((await api(sup).post(`/api/v1/cases/${c.id}/resolve`, { resolutionSummary: 'Intento de cierre' })).status).toBe(409);
    const items = await api(sup).get('/api/v1/work-items?limit=100');
    const row = items.body.items.find((i: { id: string }) => i.id === wi.body.id);
    expect(row).toMatchObject({ case_sla_calc_mode: 'BUSINESS_CALENDAR', case_sla_policy_version: 1, region_code: 'REG-SINT',
      root_cause_cluster: 'CAUSA_SINTETICA' });
    const backlog = await api(sup).get('/api/v1/cases?limit=100');
    const b = backlog.body.items.find((i: { case_id: string }) => i.case_id === c.id);
    expect(b).toMatchObject({ sla_calc_mode: 'BUSINESS_CALENDAR', sla_policy_version: 1, sla_timezone: 'America/Bogota', jurisdiction: jur(0) });
    expect(Number(b.sla_consumed_pct)).toBeGreaterThanOrEqual(0);
  });

  it('SLA-10: los datos previos no se recalculan ni se presentan como legales', async () => {
    const legacy = await q<{ n: number }>(`SELECT count(*)::int AS n FROM cases.sla_instances WHERE calc_mode = 'LEGACY_RUNNING_MINUTES'`);
    expect(legacy[0].n).toBeGreaterThanOrEqual(1);
    const pol = await q<{ n: number; cited: number }>(
      `SELECT count(*)::int AS n, count(legal_reference)::int AS cited FROM cases.sla_policies WHERE status = 'SYNTHETIC_PENDING_LEGAL'`);
    expect(pol[0].n).toBeGreaterThan(0);
    expect(pol[0].cited).toBe(0);
    const cals = await q<{ status: string; n: number }>(
      `SELECT status, count(*)::int AS n FROM cases.business_calendars WHERE code = 'DEV-SINTETICO' GROUP BY status`);
    expect(cals).toEqual([{ status: 'SYNTHETIC', n: 1 }]);
    const holidays = await q<{ n: number }>(
      `SELECT count(*)::int AS n FROM cases.business_calendar_exceptions e JOIN cases.business_calendars c ON c.id = e.calendar_id
        WHERE c.code = 'DEV-SINTETICO'`);
    expect(holidays[0].n).toBe(0);
    const comms = await q<{ n: number }>(`SELECT count(*)::int AS n FROM cases.case_communications WHERE evidence_status = 'LEGACY_UNVERIFIED' AND content_sha256 IS NOT NULL`);
    expect(comms[0].n).toBe(0);
  });
});
