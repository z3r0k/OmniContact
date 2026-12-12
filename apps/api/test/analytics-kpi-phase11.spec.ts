import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseService } from '../src/database/database.service';
import { createConfiguredApp } from '../src/main';
import { adminTokens, bearer, login } from './helpers/auth';
import { createUserWithPassword } from './helpers/users';

/**
 * Fase 11 — BI, diccionario KPI versionado y conciliación.
 * PostgreSQL real con RLS y API real. Conjunto SINTÉTICO de esta ejecución: una cola propia, conversaciones
 * de marzo de 2025 (hora de Bogotá, UTC−5 sin horario de verano), asignaciones, ACW e interacciones IA.
 * Todos los resultados se filtran por la cola de la corrida, así que la base persistente no altera los valores.
 * Los valores esperados se calcularon a mano a partir del conjunto (ver comentarios).
 */
const SLUG = 'acme-fin-co';
const PWD = 'ClaveSegura2026!';
const TZ = 'America/Bogota';
const run = Date.now().toString().slice(-7);
const utc = (local: string) => new Date(`${local}-05:00`).toISOString();

type Kpi = { code: string; status: string; reason: string | null; value: number | null; numerator: number | null; denominator: number | null;
  definition: { id: string; version: number; status: string; parameters: Record<string, number>; outdated: boolean } | null; quality?: Record<string, unknown> };

describe('Fase 11 — KPI gobernados, tableros y conciliación', () => {
  let app: INestApplication;
  let db: DatabaseService;
  let tenantId = '';
  let acmeAdmin = '';
  let novaAdmin = '';
  const id: Record<string, string> = {};
  const t: Record<string, string> = {};
  const conv: Record<string, string> = {};
  const contacts: string[] = [];
  let webChat = '';
  let queue = '';

  const http = () => app.getHttpServer();
  const api = (token: string) => ({
    get: (url: string) => request(http()).get(url).set(bearer(token)),
    post: (url: string, body?: object) => request(http()).post(url).set(bearer(token)).send(body ?? {}),
  });
  const q = <R extends Record<string, any>>(sql: string, params: unknown[] = []) =>
    db.withTenantTx({ tenantId, actorId: null, correlationId: `test-f11-${run}` }, async (c) => (await c.query<R>(sql, params)).rows);
  const sqlError = async (sql: string, params: unknown[] = []) => {
    try { await q(sql, params); return null; } catch (err) { return (err as { code?: string }).code ?? 'ERR'; }
  };
  const win = (extra = '') => `from=2025-03-10&to=2025-03-12&timezone=${encodeURIComponent(TZ)}&queueId=${queue}${extra}`;
  const kpi = (list: Kpi[], code: string) => list.find((k) => k.code === code)!;

  async function roleId(code: string, perms?: string[]) {
    if (!perms) {
      const roles = await api(acmeAdmin).get('/api/v1/admin/roles');
      return (roles.body.items as Array<{ id: string; code: string }>).find((r) => r.code === code)!.id;
    }
    const all = await api(acmeAdmin).get('/api/v1/admin/permissions');
    const permissionIds = (all.body.items as Array<{ id: string; code: string }>).filter((x) => perms.includes(x.code)).map((x) => x.id);
    const created = await api(acmeAdmin).post('/api/v1/admin/roles', { code: `F11_${code}_${run}`, name: `F11 ${code} (sintético)`, permissionIds });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body.id as string;
  }
  async function newUser(label: string, role: string, perms?: string[]) {
    const email = `f11.${label}.${run}@acmefin.co`;
    const created = await createUserWithPassword(http(), acmeAdmin, { email, fullName: `Fase11 ${label}`, roleIds: [await roleId(role, perms)] }, PWD);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    id[label] = created.body.id;
    const r = await login(http(), email, SLUG, PWD);
    expect(r.status).toBe(201);
    t[label] = r.body.accessToken;
  }

  interface ConvSpec { status: string; contact: number; started: string; queued?: string; assigned?: string; resolved?: string; closed?: string;
    agent?: string; transfers?: number; reopens?: number; complexity?: string; origin?: string; inQueue?: boolean }
  async function addConv(label: string, s: ConvSpec) {
    const r = await q<{ id: string }>(
      `INSERT INTO conversation.conversations (tenant_id, contact_id, channel_account_id, channel_type, status, queue_id, assigned_user_id,
         started_at, queued_at, assigned_at, resolved_at, closed_at, transfer_count, reopened_count, intent_complexity, data_origin, metadata)
       VALUES ($1, $2, $3, 'WEB_CHAT', $4::conversation.conversation_status, $5, $6, $7, $8, $9, $10, $11, $12, $13, COALESCE($14::text, 'STANDARD'), $15,
               jsonb_build_object('synthetic', 'F11-' || $16::text)) RETURNING id`,
      [tenantId, contacts[s.contact], webChat, s.status, s.inQueue === false ? null : queue, s.agent ? id[s.agent] : null,
        utc(s.started), s.queued ? utc(s.queued) : null, s.assigned ? utc(s.assigned) : null, s.resolved ? utc(s.resolved) : null,
        s.closed ? utc(s.closed) : null, s.transfers ?? 0, s.reopens ?? 0, s.complexity ?? null, s.origin ?? 'OPERATIONAL', run]);
    conv[label] = r[0].id;
  }
  async function addAssignment(c: string, agent: string, from: string, to: string, reason: string) {
    await q(`INSERT INTO conversation.conversation_assignments (tenant_id, conversation_id, queue_id, assigned_user_id, assignment_source,
               assigned_at, accepted_at, released_at, release_reason, lifecycle_tracked)
             VALUES ($1, $2, $3, $4, 'SMART_ROUTING', $5, $5, $6, $7, true)`, [tenantId, conv[c], queue, id[agent], utc(from), utc(to), reason]);
  }
  async function addAcw(c: string, agent: string, sec: number) {
    await q(`INSERT INTO ai.acw_records (tenant_id, conversation_id, agent_user_id, ai_draft_summary, approval_status, acw_duration_sec, acw_duration_source)
             VALUES ($1, $2, $3, 'Resumen sintético F11', 'ACCEPTED', $4, 'SERVER_MEASURED')`, [tenantId, conv[c], id[agent], sec]);
  }
  async function addAi(c: string, at: string, o: Record<string, unknown>) {
    const overrides = {
      id: crypto.randomUUID(), conversation_id: conv[c], created_at: utc(at), data_origin: 'OPERATIONAL', auto_sent: false, auto_send_allowed: false,
      abstained: false, is_factual_response: true, block_reasons: [], prompt_injection_detected: false, evaluation_tags: [],
      approved_by_user_id: null, approved_at: null, rejected_by_user_id: null, rejection_reason: null, groundedness_passed: null,
      correlation_id: `f11-${run}`, ...o,
    };
    const r = await q<{ id: string }>(
      `INSERT INTO ai.ai_interactions SELECT (jsonb_populate_record(i, $1::jsonb)).* FROM ai.ai_interactions i
        WHERE i.tenant_id = $2 AND NOT i.auto_sent LIMIT 1 RETURNING id`, [JSON.stringify(overrides), tenantId]);
    return r[0].id;
  }
  async function addCitation(interaction: string) {
    await q(`INSERT INTO ai.ai_source_citations SELECT (jsonb_populate_record(s, $1::jsonb)).* FROM ai.ai_source_citations s WHERE s.tenant_id = $2 LIMIT 1`,
      [JSON.stringify({ id: crypto.randomUUID(), ai_interaction_id: interaction, acl_verified: true, data_origin: 'OPERATIONAL' }), tenantId]);
  }

  /** Deja aprobada una versión con estos parámetros (cuatro ojos: sup propone, sup2 aprueba; o al revés si ya hay borrador). */
  async function ensureApproved(code: string, parameters: Record<string, number> = {}) {
    const p = await api(t.sup).post('/api/v1/analytics/kpi-definitions/proposals', { kpiCode: code, ownerRole: 'Gerencia de Operaciones (sintético)', parameters, reason: `Prueba F11 ${run}` });
    let draftId: string;
    let proposer = id.sup;
    if (p.status === 201) {
      draftId = p.body.id;
    } else {
      expect(p.status, JSON.stringify(p.body)).toBe(409);
      const d = await q<{ id: string; proposed_by: string; parameters: Record<string, number> }>(
        `SELECT id, proposed_by, parameters FROM analytics.kpi_definition_versions WHERE kpi_code = $1 AND status = 'DRAFT'`, [code]);
      const decider = d[0].proposed_by === id.sup ? t.sup2 : t.sup;
      if (JSON.stringify(d[0].parameters) !== JSON.stringify(parameters)) {
        expect((await api(decider).post(`/api/v1/analytics/kpi-definitions/${d[0].id}/reject`, { reason: 'Borrador previo con otros parámetros' })).status).toBe(201);
        return ensureApproved(code, parameters);
      }
      draftId = d[0].id;
      proposer = d[0].proposed_by;
    }
    const approver = proposer === id.sup ? t.sup2 : t.sup;
    const a = await api(approver).post(`/api/v1/analytics/kpi-definitions/${draftId}/approve`, { reason: `Aprobación sintética F11 ${run}` });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    return draftId;
  }

  beforeAll(async () => {
    app = await createConfiguredApp();
    await app.init();
    db = app.get(DatabaseService);
    ({ acmeAdmin, novaAdmin } = adminTokens());
    tenantId = (await api(acmeAdmin).get('/api/v1/me')).body.tenantId;
    for (const [l, r] of [['sup', 'SUPERVISOR'], ['sup2', 'SUPERVISOR'], ['agentA', 'AGENT'], ['agentB', 'AGENT'], ['agent', 'AGENT']] as const) await newUser(l, r);
    await newUser('viewer', 'VIEW', ['analytics.metrics.read']);
    contacts.push(...(await q<{ id: string }>(`SELECT id FROM crm.contacts ORDER BY created_at LIMIT 6`)).map((r) => r.id));
    webChat = (await q<{ id: string }>(`SELECT id FROM channel.channel_accounts WHERE channel_type = 'WEB_CHAT' ORDER BY created_at LIMIT 1`))[0].id;
    queue = (await q<{ id: string }>(
      `INSERT INTO workforce.queues (tenant_id, code, name, channel_types, sla_target_sec, max_wait_sec, priority_weight, is_active)
       VALUES ($1, $2, $3, ARRAY['WEB_CHAT']::channel.channel_type[], 60, 86400, 1, true) RETURNING id`, [tenantId, `F11_${run}`, `Cola F11 ${run}`]))[0].id;
    // Objetivo de nivel de servicio de la cola, vigente desde enero de 2025 (umbral 60 s)
    await q(`INSERT INTO wfm.service_level_targets (tenant_id, channel_type, queue_id, target_pct, threshold_sec, rationale, approved_role, declared_by, created_at)
             VALUES ($1, 'WEB_CHAT', $2, 0.8, 60, 'Objetivo sintético de la prueba F11', 'OPERATIONS', $3, '2025-01-01T00:00:00Z')`, [tenantId, queue, id.sup]);

    // ---- Conversaciones (hora local de Bogotá). Contactos: 0..5 ----
    // C1: espera 30 s, asesor A, resuelta; asignación 1170 s + ACW 60 s
    await addConv('C1', { status: 'RESOLVED', contact: 0, started: '2025-03-10T09:59:00', queued: '2025-03-10T10:00:00', assigned: '2025-03-10T10:00:30',
      resolved: '2025-03-10T10:20:00', agent: 'agentA', complexity: 'SIMPLE' });
    await addAssignment('C1', 'agentA', '2025-03-10T10:00:30', '2025-03-10T10:20:00', 'RESOLVED');
    await addAcw('C1', 'agentA', 60);
    // C2: espera 120 s, transferida A→B (480 s + 1200 s), ACW 120 s, resuelta
    await addConv('C2', { status: 'RESOLVED', contact: 1, started: '2025-03-10T10:59:00', queued: '2025-03-10T11:00:00', assigned: '2025-03-10T11:02:00',
      resolved: '2025-03-10T11:30:00', agent: 'agentB', transfers: 1, complexity: 'COMPLEX' });
    await addAssignment('C2', 'agentA', '2025-03-10T11:02:00', '2025-03-10T11:10:00', 'TRANSFERRED');
    await addAssignment('C2', 'agentB', '2025-03-10T11:10:00', '2025-03-10T11:30:00', 'RESOLVED');
    await addAcw('C2', 'agentB', 120);
    // C3: abandono a los 10 s; C4: abandono a los 300 s
    await addConv('C3', { status: 'ABANDONED', contact: 2, started: '2025-03-10T11:59:00', queued: '2025-03-10T12:00:00', closed: '2025-03-10T12:00:10' });
    await addConv('C4', { status: 'ABANDONED', contact: 3, started: '2025-03-10T12:59:00', queued: '2025-03-10T13:00:00', closed: '2025-03-10T13:05:00' });
    // C5: sigue en cola (sin desenlace)
    await addConv('C5', { status: 'QUEUED', contact: 2, started: '2025-03-10T13:59:00', queued: '2025-03-10T14:00:00' });
    // C6: resuelta por el asistente, nunca en cola
    await addConv('C6', { status: 'RESOLVED', contact: 3, started: '2025-03-10T14:30:00', resolved: '2025-03-10T15:00:00' });
    // C7: el contacto 0 vuelve 22 h 40 min después de resolverse C1 (recontacto dentro de 24 h, fuera de 12 h)
    await addConv('C7', { status: 'CLOSED', contact: 0, started: '2025-03-11T09:00:00', closed: '2025-03-11T09:10:00' });
    // C9: espera 60 s (en el umbral), asesor A, reabierta una vez; asignación 1740 s, sin ACW, complejidad por defecto (STANDARD)
    await addConv('C9', { status: 'RESOLVED', contact: 4, started: '2025-03-11T09:59:00', queued: '2025-03-11T10:00:00', assigned: '2025-03-11T10:01:00',
      resolved: '2025-03-11T10:30:00', agent: 'agentA', reopens: 1 });
    await addAssignment('C9', 'agentA', '2025-03-11T10:01:00', '2025-03-11T10:30:00', 'RESOLVED');
    // C10: en cola, terminada como FAILED sin marca de fin (dato faltante)
    await addConv('C10', { status: 'FAILED', contact: 2, started: '2025-03-12T08:00:00', queued: '2025-03-12T08:00:30' });
    // C8: 23:30 del 9 de marzo en Bogotá = 04:30 UTC del 10 (prueba de zona horaria)
    await addConv('C8', { status: 'CLOSED', contact: 5, started: '2025-03-09T23:30:00', closed: '2025-03-09T23:40:00' });
    // C11: semilla dentro de la ventana y la cola → nunca cuenta
    await addConv('C11', { status: 'RESOLVED', contact: 5, started: '2025-03-10T16:00:00', queued: '2025-03-10T16:00:00', assigned: '2025-03-10T16:00:05',
      resolved: '2025-03-10T16:10:00', agent: 'agentA', origin: 'SEED_DEMO' });

    // ---- Interacciones IA ----
    const i1 = await addAi('C1', '2025-03-10T10:05:00', { proposed_action: 'SUGGEST_DRAFT', groundedness_passed: true, approved_by_user_id: id.agentA,
      approved_at: utc('2025-03-10T10:06:00'), latency_ms: 100, cost_estimate_usd: 0.002, cost_source: 'LIST_RATE_X_OBSERVED_TOKENS' });
    await addCitation(i1);
    await addCitation(i1); // dos citas de la misma respuesta: cuenta una vez
    await addAi('C2', '2025-03-10T11:05:00', { proposed_action: 'SUGGEST_DRAFT', groundedness_passed: false, rejected_by_user_id: id.agentA,
      rejection_reason: 'Borrador incorrecto (sintético)', latency_ms: 300, cost_estimate_usd: null, cost_source: 'UNAVAILABLE' });
    await addAi('C6', '2025-03-10T14:40:00', { proposed_action: 'ABSTAIN_BLOCK', abstained: true, groundedness_passed: false, latency_ms: 50,
      cost_estimate_usd: null, cost_source: 'UNAVAILABLE' });
    await addAi('C9', '2025-03-11T10:05:00', { proposed_action: 'HANDOFF_HUMAN', latency_ms: 200, cost_estimate_usd: 0.004, cost_source: 'LIST_RATE_X_OBSERVED_TOKENS' });
    // Golden Set (SYNTHETIC_DEV): excluido de los KPI
    await addAi('C1', '2025-03-10T10:07:00', { proposed_action: 'SUGGEST_DRAFT', data_origin: 'SYNTHETIC_DEV', latency_ms: 9999, evaluation_tags: ['GOLDEN_SET'] });
  });

  afterAll(async () => {
    if (queue) await q(`UPDATE workforce.queues SET is_active = false WHERE id = $1`, [queue]);
    await app.close();
  });

  it('K-01 gobierno del diccionario: permisos, validación, cuatro ojos, inmutabilidad y auditoría', async () => {
    expect((await api(t.agent).get(`/api/v1/analytics/dashboard?${win()}`)).status).toBe(403);
    const prop = (tok: string, b: object) => api(tok).post('/api/v1/analytics/kpi-definitions/proposals', b);
    expect((await prop(t.viewer, { kpiCode: 'OPS_RECEIVED', ownerRole: 'Operaciones', reason: 'Sin permiso de gobierno' })).status).toBe(403);
    expect((await prop(t.sup, { kpiCode: 'OPS_NO_EXISTE', ownerRole: 'Operaciones', reason: 'Código inexistente' })).status).toBe(404);
    expect((await prop(t.sup, { kpiCode: 'AI_RETRIEVAL_HIT_RATE', ownerRole: 'Comité IA', reason: 'No tiene fuente operativa' })).status).toBe(409);
    // Parámetros de negocio obligatorios, sin valores por defecto
    expect((await prop(t.sup, { kpiCode: 'OPS_FCR_RATE', ownerRole: 'Operaciones', reason: 'Falta la ventana de recontacto' })).status).toBe(400);
    expect((await prop(t.sup, { kpiCode: 'OPS_RECEIVED', ownerRole: 'Operaciones', parameters: { x: 1 }, reason: 'No admite parámetros' })).status).toBe(400);
    expect((await prop(t.sup, { kpiCode: 'OPS_RECEIVED', ownerRole: 'Operaciones', reason: 'corto' })).status).toBe(400);

    // Cuatro ojos: quien propone no aprueba
    const versionId = await (async () => {
      const p = await prop(t.sup, { kpiCode: 'OPS_RESOLVED', ownerRole: 'Gerencia de Operaciones (sintético)', reason: `Prueba SoD F11 ${run}` });
      if (p.status === 201) return { id: p.body.id as string, proposer: 'sup' };
      const d = await q<{ id: string; proposed_by: string }>(`SELECT id, proposed_by FROM analytics.kpi_definition_versions WHERE kpi_code = 'OPS_RESOLVED' AND status = 'DRAFT'`);
      return { id: d[0].id, proposer: d[0].proposed_by === id.sup ? 'sup' : 'other' };
    })();
    if (versionId.proposer === 'sup') {
      expect((await api(t.sup).post(`/api/v1/analytics/kpi-definitions/${versionId.id}/approve`, { reason: 'Me apruebo a mí mismo' })).status).toBe(403);
    }
    const approver = versionId.proposer === 'sup' ? t.sup2 : t.sup;
    expect((await api(approver).post(`/api/v1/analytics/kpi-definitions/${versionId.id}/approve`, { reason: 'Aprobación sintética F11' })).status).toBe(201);
    expect((await api(approver).post(`/api/v1/analytics/kpi-definitions/${versionId.id}/approve`, { reason: 'Segunda aprobación' })).status).toBe(409);

    // Inmutabilidad en la base: contenido, transiciones inválidas y borrado
    expect(await sqlError(`UPDATE analytics.kpi_definition_versions SET formula = 'otra' WHERE id = $1`, [versionId.id])).toBe('42501');
    expect(await sqlError(`UPDATE analytics.kpi_definition_versions SET status = 'DRAFT', decided_by = NULL, decided_at = NULL, effective_from = NULL WHERE id = $1`, [versionId.id])).toBe('42501');
    expect(await sqlError(`DELETE FROM analytics.kpi_definition_versions WHERE id = $1`, [versionId.id])).toBe('42501');
    expect(await sqlError(`UPDATE analytics.kpi_definition_versions SET decided_by = proposed_by WHERE id = $1`, [versionId.id])).not.toBeNull();

    const audit = await q<{ action: string }>(`SELECT action FROM audit.audit_events WHERE resource_id = $1 ORDER BY occurred_at`, [versionId.id]);
    expect(audit.map((a) => a.action)).toContain('KPI_DEFINITION_APPROVED');
    // El catálogo heredado ya no es escribible por la aplicación (antes: sin tenant ni RLS)
    expect(await sqlError(`UPDATE analytics.metric_definition_versions SET formula_expression = formula_expression`)).toBe('42501');
  });

  it('K-02 KPI operativos conciliados a mano: volumen, nivel de servicio, ASA, AHT, ACW, transferencias, reaperturas, abandono, FCR', async () => {
    for (const c of ['OPS_RECEIVED', 'OPS_OFFERED', 'OPS_HANDLED', 'OPS_RESOLVED', 'OPS_SERVICE_LEVEL', 'OPS_ASA_SEC', 'OPS_AHT_SEC', 'OPS_ACW_AVG_SEC',
      'OPS_ACW_P90_SEC', 'OPS_REOPEN_RATE', 'PROC_BACKLOG_OPEN']) await ensureApproved(c);
    await ensureApproved('OPS_ABANDON_RATE', { minQueueWaitSec: 60 });
    await ensureApproved('OPS_FCR_RATE', { recontactWindowHours: 24 });
    await ensureApproved('OPS_RECONTACT_RATE', { recontactWindowHours: 24 });
    // Transferencias: solo borrador (se muestra con la etiqueta de propuesta)
    const tr = await api(t.sup).post('/api/v1/analytics/kpi-definitions/proposals', { kpiCode: 'OPS_TRANSFER_RATE', ownerRole: 'Operaciones (sintético)', reason: `Solo borrador F11 ${run}` });
    expect([201, 409]).toContain(tr.status);

    const r = await api(t.viewer).get(`/api/v1/analytics/dashboard?view=operational&${win()}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.window).toMatchObject({ from: '2025-03-10', to: '2025-03-12', timezone: TZ, fromUtc: '2025-03-10T05:00:00.000Z', toUtc: '2025-03-13T05:00:00.000Z' });
    const k = r.body.total as Kpi[];
    // C1,C2,C3,C4,C5,C6,C7,C9,C10 (C8 es del 9 local; C11 es semilla)
    expect(kpi(k, 'OPS_RECEIVED')).toMatchObject({ status: 'CALCULADO', value: 9 });
    expect(kpi(k, 'OPS_OFFERED').value).toBe(7);      // con cola o asignación: C1,C2,C3,C4,C5,C9,C10
    expect(kpi(k, 'OPS_HANDLED').value).toBe(3);      // C1,C2,C9 (C2 tiene dos asignaciones: cuenta una vez)
    expect(kpi(k, 'OPS_RESOLVED').value).toBe(4);     // C1,C2,C6,C9
    // Nivel de servicio (umbral 60 s): C1 (30 s) y C9 (60 s) / C1,C2,C3,C4,C9 → 2/5
    expect(kpi(k, 'OPS_SERVICE_LEVEL')).toMatchObject({ status: 'CALCULADO', numerator: 2, denominator: 5, value: 0.4 });
    expect(kpi(k, 'OPS_SERVICE_LEVEL').quality).toMatchObject({ enCola: 2, sinObjetivo: 0, finSinMarca: 1 });
    expect(kpi(k, 'OPS_ASA_SEC')).toMatchObject({ numerator: 210, denominator: 3, value: 70 });
    // AHT: (1170+60) + (480+1200+120) + 1740 = 4770 / 3
    expect(kpi(k, 'OPS_AHT_SEC')).toMatchObject({ numerator: 4770, denominator: 3, value: 1590 });
    expect(kpi(k, 'OPS_AHT_SEC').quality).toMatchObject({ excluidas: 0, conAcwMedido: 2 });
    expect(kpi(k, 'OPS_ACW_AVG_SEC')).toMatchObject({ numerator: 180, denominator: 2, value: 90 });
    expect(kpi(k, 'OPS_ACW_P90_SEC').value).toBe(114); // percentile_cont(0.9) de [60, 120]
    expect(kpi(k, 'OPS_REOPEN_RATE')).toMatchObject({ numerator: 1, denominator: 4, value: 0.25 });
    // Abandono (≥ 60 s): C4 / (C1,C2,C4,C9); C3 (10 s) sale de ambos
    expect(kpi(k, 'OPS_ABANDON_RATE')).toMatchObject({ numerator: 1, denominator: 4, value: 0.25, definition: { status: 'APPROVED', parameters: { minQueueWaitSec: 60 } } });
    // FCR 24 h: C2 y C6 / C1,C2,C6,C9 (C1 recontactada por C7; C9 reabierta)
    expect(kpi(k, 'OPS_FCR_RATE')).toMatchObject({ numerator: 2, denominator: 4, value: 0.5 });
    expect(kpi(k, 'OPS_RECONTACT_RATE')).toMatchObject({ numerator: 1, denominator: 4, value: 0.25 });
    // Borrador visible como propuesta; con aprobación pendiente no se presenta como aprobado
    const transfer = kpi(k, 'OPS_TRANSFER_RATE');
    if (transfer.definition?.status === 'DRAFT') expect(transfer).toMatchObject({ status: 'CALCULADO', numerator: 1, denominator: 3 });
    expect(r.body.process.find((x: Kpi) => x.code === 'PROC_BACKLOG_OPEN').value).toBe(1); // C5
    // Nunca registrado → NO_DISPONIBLE, nunca 0
    expect(r.body.process.find((x: Kpi) => x.code === 'PROC_PQRS_OPEN')).toMatchObject({ status: 'NO_DISPONIBLE', reason: 'SIN_DEFINICION_REGISTRADA', value: null });
    expect(r.body.byQueue).toHaveLength(1);
    expect(r.body.byQueue[0]).toMatchObject({ key: queue, label: `Cola F11 ${run}` });
  });

  it('K-03 zona horaria: el mismo rango en UTC incluye la conversación de las 23:30 de Bogotá; la serie diaria usa días locales', async () => {
    const bog = await api(t.viewer).get(`/api/v1/analytics/dashboard?view=executive&${win()}`);
    const inUtc = await api(t.viewer).get(`/api/v1/analytics/dashboard?view=executive&from=2025-03-10&to=2025-03-12&timezone=UTC&queueId=${queue}`);
    expect(kpi(bog.body.human, 'OPS_RECEIVED').value).toBe(9);
    expect(kpi(inUtc.body.human, 'OPS_RECEIVED').value).toBe(10);
    const days = (bog.body.daily as Array<{ day: string; kpis: Kpi[] }>).map((d) => [d.day, kpi(d.kpis, 'OPS_RECEIVED').value]);
    expect(days).toEqual([['2025-03-10', 6], ['2025-03-11', 2], ['2025-03-12', 1]]);
    const bad = await api(t.viewer).get(`/api/v1/analytics/dashboard?from=2025-03-10&to=2025-03-12&timezone=Marte/Olympus&queueId=${queue}`);
    expect(bad.status).toBe(400);
    expect((await api(t.viewer).get(`/api/v1/analytics/dashboard?from=2025-03-12&to=2025-03-10&queueId=${queue}`)).status).toBe(400);
    expect((await api(t.viewer).get(`/api/v1/analytics/dashboard?from=2024-01-01&to=2025-03-10&queueId=${queue}`)).status).toBe(400); // > 366 días
  });

  it('K-04 IA separada de humanos: sin Golden Set, sin duplicados por citas y sin ceros ficticios', async () => {
    for (const c of ['AI_INTERACTIONS', 'AI_HANDOFF_RATE', 'AI_ABSTENTION_RATE', 'AI_CITATION_COVERAGE', 'AI_GROUNDEDNESS_PASS_RATE',
      'AI_DRAFT_REJECTION_RATE', 'AI_AUTOSEND_PRECISION', 'AI_LATENCY_P50_MS', 'AI_LATENCY_P95_MS', 'AI_COST_PER_INTERACTION_USD']) await ensureApproved(c);
    const r = await api(t.viewer).get(`/api/v1/analytics/dashboard?view=ai&${win()}`);
    expect(r.status).toBe(200);
    const k = r.body.total as Kpi[];
    expect(kpi(k, 'AI_INTERACTIONS').value).toBe(4);
    expect(kpi(k, 'AI_HANDOFF_RATE')).toMatchObject({ numerator: 1, denominator: 4 });
    expect(kpi(k, 'AI_ABSTENTION_RATE')).toMatchObject({ numerator: 1, denominator: 4 });
    expect(kpi(k, 'AI_CITATION_COVERAGE')).toMatchObject({ numerator: 1, denominator: 3 }); // I1 con dos citas cuenta una vez
    expect(kpi(k, 'AI_GROUNDEDNESS_PASS_RATE')).toMatchObject({ numerator: 1, denominator: 2, value: 0.5 }); // la abstención no entra
    expect(kpi(k, 'AI_DRAFT_REJECTION_RATE')).toMatchObject({ numerator: 1, denominator: 2, value: 0.5 });
    expect(kpi(k, 'AI_LATENCY_P50_MS').value).toBe(150);
    expect(kpi(k, 'AI_LATENCY_P95_MS').value).toBe(285);
    expect(kpi(k, 'AI_COST_PER_INTERACTION_USD')).toMatchObject({ numerator: 0.006, denominator: 2, value: 0.003 });
    expect(kpi(k, 'AI_COST_PER_INTERACTION_USD').quality).toMatchObject({ sinCosto: 2 });
    // Sin autoenvíos: no disponible, no 0
    expect(kpi(k, 'AI_AUTOSEND_PRECISION')).toMatchObject({ status: 'NO_DISPONIBLE', reason: 'SIN_AUTOENVIO', value: null });
    expect(kpi(k, 'AI_CONTAINMENT_RATE').status).toBe('NO_DISPONIBLE');
    expect(kpi(k, 'AI_RETRIEVAL_HIT_RATE')).toMatchObject({ status: 'NO_DISPONIBLE', reason: 'SIN_FUENTE' });
    // Los indicadores IA no aparecen en el tablero humano y viceversa
    expect(k.every((x) => x.code.startsWith('AI_'))).toBe(true);
    expect(r.body.note).toMatch(/separados de los humanos/);
  });

  it('K-05 cambio de definición: la versión nueva reemplaza a la vigente y el valor cambia con sus parámetros; un 0 real sí se muestra', async () => {
    const v1 = await ensureApproved('OPS_ABANDON_RATE', { minQueueWaitSec: 0 });
    let k = (await api(t.viewer).get(`/api/v1/analytics/dashboard?view=operational&${win()}`)).body.total as Kpi[];
    expect(kpi(k, 'OPS_ABANDON_RATE')).toMatchObject({ numerator: 2, denominator: 5, value: 0.4, definition: { id: v1, parameters: { minQueueWaitSec: 0 } } });
    const v2 = await ensureApproved('OPS_ABANDON_RATE', { minQueueWaitSec: 60 });
    k = (await api(t.viewer).get(`/api/v1/analytics/dashboard?view=operational&${win()}`)).body.total as Kpi[];
    expect(kpi(k, 'OPS_ABANDON_RATE')).toMatchObject({ value: 0.25, definition: { id: v2, parameters: { minQueueWaitSec: 60 }, outdated: false } });
    const old = await q<{ status: string; effective_to: Date | null }>(`SELECT status, effective_to FROM analytics.kpi_definition_versions WHERE id = $1`, [v1]);
    expect(old[0].status).toBe('SUPERSEDED');
    expect(old[0].effective_to).not.toBeNull();
    // Recontacto con ventana de 12 h: C7 llega a las 22 h 40 min → 0 casos de 4 (un cero real, con denominador)
    await ensureApproved('OPS_RECONTACT_RATE', { recontactWindowHours: 12 });
    k = (await api(t.viewer).get(`/api/v1/analytics/dashboard?view=operational&${win()}`)).body.total as Kpi[];
    expect(kpi(k, 'OPS_RECONTACT_RATE')).toMatchObject({ status: 'CALCULADO', numerator: 0, denominator: 4, value: 0 });
    await ensureApproved('OPS_RECONTACT_RATE', { recontactWindowHours: 24 });
  });

  it('K-06 por asesor: estratos por canal y complejidad, sin ranking ni mezcla de poblaciones', async () => {
    await ensureApproved('OPS_HANDLED');
    const r = await api(t.viewer).get(`/api/v1/analytics/dashboard?view=agent&${win()}`);
    expect(r.status).toBe(200);
    const strata = (r.body.strata as Array<{ userId: string; complexity: string; agentName: string; kpis: Kpi[] }>)
      .map((s) => ({ who: s.userId === id.agentA ? 'A' : s.userId === id.agentB ? 'B' : '?', cx: s.complexity, n: kpi(s.kpis, 'OPS_HANDLED').value,
        aht: kpi(s.kpis, 'OPS_AHT_SEC').value, name: s.agentName }))
      .sort((a, b) => `${a.who}${a.cx}`.localeCompare(`${b.who}${b.cx}`));
    expect(strata).toEqual([
      { who: 'A', cx: 'SIMPLE', n: 1, aht: 1230, name: 'Fase11 agentA' },
      { who: 'A', cx: 'STANDARD', n: 1, aht: 1740, name: 'Fase11 agentA' },
      { who: 'B', cx: 'COMPLEX', n: 1, aht: 1800, name: 'Fase11 agentB' },
    ]);
    expect(r.body.note).toMatch(/No se ordenan ni se comparan entre estratos/);
  });

  it('K-07 conciliación: cada KPI coincide con su consulta directa (cola de la corrida y tenant completo) y queda la evidencia', async () => {
    const run1 = await api(t.sup).post('/api/v1/analytics/reconciliations', { from: '2025-03-10', to: '2025-03-12', timezone: TZ, queueId: queue });
    expect(run1.status, JSON.stringify(run1.body)).toBe(201);
    const mismatches = (run1.body.items as Array<{ code: string; match: boolean }>).filter((i) => !i.match);
    expect(mismatches, JSON.stringify(mismatches)).toEqual([]);
    expect(run1.body).toMatchObject({ status: 'RECONCILED', discrepancies: 0, checked: 29 });
    // Ventana por defecto (últimos 30 días) sobre todo el tenant: datos de otras pruebas y operación de dev
    const run2 = await api(t.sup).post('/api/v1/analytics/reconciliations', {});
    expect(run2.status, JSON.stringify(run2.body)).toBe(201);
    expect((run2.body.items as Array<{ match: boolean }>).filter((i) => !i.match), JSON.stringify(run2.body.items)).toEqual([]);
    const stored = await q<{ status: string; checked_count: number; results: unknown[] }>(`SELECT status, checked_count, results FROM analytics.kpi_reconciliation_runs WHERE id = $1`, [run1.body.id]);
    expect(stored[0]).toMatchObject({ status: 'RECONCILED', checked_count: 29 });
    expect(await sqlError(`UPDATE analytics.kpi_reconciliation_runs SET status = 'RECONCILED' WHERE id = $1`, [run1.body.id])).toBe('42501');
    expect((await api(t.viewer).post('/api/v1/analytics/reconciliations', {})).status).toBe(403);
    expect((await api(t.viewer).get('/api/v1/analytics/reconciliations')).body.items.length).toBeGreaterThan(0);
  });

  it('K-08 aislamiento y semilla: otro tenant no ve nada; la semilla solo aparece como demostración', async () => {
    const nova = await api(novaAdmin).get(`/api/v1/analytics/dashboard?view=operational&${win()}`);
    expect(nova.status).toBe(200);
    const received = kpi(nova.body.total, 'OPS_RECEIVED');
    expect(received.value === null || received.value === 0).toBe(true);
    const defs = await api(novaAdmin).get('/api/v1/analytics/kpi-definitions');
    const acmeVersionIds = new Set((await q<{ id: string }>(`SELECT id FROM analytics.kpi_definition_versions`)).map((r) => r.id));
    const novaVersions = (defs.body.items as Array<{ versions: Array<{ id: string }> }>).flatMap((x) => x.versions);
    expect(novaVersions.some((v) => acmeVersionIds.has(v.id))).toBe(false);
    // Endpoint heredado: indicadores del motor + semilla aparte como demostración
    const ov = await api(t.sup).get('/api/v1/metrics/overview');
    expect(ov.status).toBe(200);
    expect(ov.body.demo.totalConversations).toBeGreaterThanOrEqual(20);
    expect(ov.body.demo.notice).toMatch(/demostración/);
    expect(Array.isArray(ov.body.kpis)).toBe(true);
  });

  it('K-09 exportación: CSV agregado sin datos personales, con hash y auditoría; requiere permiso (y MFA)', async () => {
    // analytics.metrics.export es sensible (exige MFA): se usa el administrador del tenant, ya verificado
    expect((await api(t.viewer).get(`/api/v1/analytics/export?${win()}`)).status).toBe(403);
    const r = await request(http()).get(`/api/v1/analytics/export?dimension=day&${win()}`).set(bearer(acmeAdmin)).buffer(true).parse((res, cb) => {
      let data = ''; res.on('data', (c: Buffer) => { data += c.toString(); }); res.on('end', () => cb(null, data));
    });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/text\/csv/);
    expect(r.headers['cache-control']).toBe('no-store');
    const body = r.body as string;
    const lines = body.trim().split('\n');
    expect(lines[0]).toBe('dimension,clave,kpi,unidad,estado,motivo,numerador,denominador,valor,definicion_version,definicion_estado,ventana_desde,ventana_hasta,zona_horaria,motor');
    expect(lines.some((l) => l.startsWith('day,2025-03-10,OPS_RECEIVED,COUNT,CALCULADO,,6,,6,'))).toBe(true);
    expect(body).not.toMatch(/[\w.+-]+@[a-z][\w-]*\.[a-z]{2,}|Fase11|agentA|full_name/i); // sin correos ni nombres
    const { createHash } = await import('node:crypto');
    expect(createHash('sha256').update(body).digest('hex')).toBe(r.headers['x-content-sha256']);
    const audit = await q<{ after_redacted: { sha256: string; rows: number } }>(
      `SELECT after_redacted FROM audit.audit_events WHERE action = 'ANALYTICS_EXPORT' AND resource_id = $1`, [r.headers['x-export-id']]);
    expect(audit[0].after_redacted).toMatchObject({ sha256: r.headers['x-content-sha256'], rows: lines.length - 1 });
    expect((await api(acmeAdmin).get(`/api/v1/analytics/export?domain=ai&dimension=queue&${win()}`)).status).toBe(400);
  });
});
