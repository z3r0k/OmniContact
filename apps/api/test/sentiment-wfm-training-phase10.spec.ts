import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { raiseAlert } from '../src/alerts/alerts';
import { AlertEscalator } from '../src/alerts/escalator';
import { DatabaseService } from '../src/database/database.service';
import { createConfiguredApp } from '../src/main';
import { MessagingLogger } from '../src/messaging/log';
import { WorkerDb } from '../src/messaging/worker-db';
import { evaluateDetector } from '../src/sentiment/evaluate';
import { EVAL_SET } from '../src/sentiment/eval-set';
import { DETECTOR_VERSION } from '../src/sentiment/detector';
import { SentimentPipeline } from '../src/sentiment/pipeline';
import { adminTokens, bearer, freshTotp, login } from './helpers/auth';
import { createUserWithPassword } from './helpers/users';

/**
 * Fase 10 — Sentimiento, alertas, WFM/forecast y capacitación (tarea 11 de la especificación).
 * PostgreSQL real (RLS), API real y worker real (pipeline de sentimiento y escalador). Todos los datos son
 * SINTÉTICOS de esta ejecución: conversaciones y mensajes redactados en la prueba, colas propias (se
 * desactivan al terminar) y usuarios sintéticos. Al terminar se retira la política de sentimiento aprobada
 * por la prueba (el detector vuelve a modo sombra).
 */
const SLUG = 'acme-fin-co';
const PWD = 'ClaveSegura2026!';
const run = Date.now().toString().slice(-7);
const silent: MessagingLogger = { log: () => undefined };

describe('Fase 10 — sentimiento, alertas, WFM y capacitación', () => {
  let app: INestApplication;
  let db: DatabaseService;
  const workerDb = new WorkerDb();
  const pipeline = new SentimentPipeline(workerDb, silent);
  const escalator = new AlertEscalator(workerDb, silent);
  let tenantId = '';
  let acmeAdmin = '';
  let novaAdmin = '';
  const id: Record<string, string> = {};
  const t: Record<string, string> = {};
  let contactId = '';
  const account: Record<string, string> = {};
  const queues: string[] = [];
  let policyId = '';
  let conv = '';
  let alertId = '';

  const http = () => app.getHttpServer();
  const api = (token: string) => ({
    get: (url: string) => request(http()).get(url).set(bearer(token)),
    post: (url: string, body?: object) => request(http()).post(url).set(bearer(token)).send(body ?? {}),
  });
  const q = <R extends Record<string, any>>(sql: string, params: unknown[] = []) =>
    db.withTenantTx({ tenantId, actorId: null, correlationId: `test-f10-${run}` }, async (c) => (await c.query<R>(sql, params)).rows);
  const sqlError = async (sql: string, params: unknown[] = []) => {
    try { await q(sql, params); return null; } catch (err) { return (err as { code?: string }).code ?? 'ERR'; }
  };

  /** Rol de sistema existente, o rol sintético con exactamente los permisos indicados (Acme no trae TRAINER/WFM/BI). */
  async function roleId(roleCode: string, perms?: string[]) {
    if (!perms) {
      const roles = await api(acmeAdmin).get('/api/v1/admin/roles');
      return (roles.body.items as Array<{ id: string; code: string }>).find((r) => r.code === roleCode)!.id;
    }
    const all = await api(acmeAdmin).get('/api/v1/admin/permissions');
    const permissionIds = (all.body.items as Array<{ id: string; code: string }>).filter((x) => perms.includes(x.code)).map((x) => x.id);
    expect(permissionIds).toHaveLength(perms.length);
    const created = await api(acmeAdmin).post('/api/v1/admin/roles', { code: `F10_${roleCode}_${run}`, name: `F10 ${roleCode} (sintético)`, permissionIds });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body.id as string;
  }

  async function newUser(label: string, roleCode: string, mfa = false, perms?: string[]) {
    const role = { id: await roleId(roleCode, perms) };
    const email = `f10.${label}.${run}@acmefin.co`;
    const created = await createUserWithPassword(http(), acmeAdmin, { email, fullName: `Fase10 ${label}`, roleIds: [role.id] }, PWD);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    id[label] = created.body.id;
    const first = await login(http(), email, SLUG, PWD);
    if (!mfa) { expect(first.status).toBe(201); t[label] = first.body.accessToken; return; }
    const start = await api(first.body.accessToken).post('/api/v1/auth/mfa/enrollment');
    const confirm = await api(first.body.accessToken).post('/api/v1/auth/mfa/enrollment/confirm', { code: await freshTotp(start.body.secret) });
    expect(confirm.status, JSON.stringify(confirm.body)).toBe(201);
    t[label] = confirm.body.accessToken;
  }

  async function newConversation(channel: string, o: { lang?: string; queue?: string | null; status?: string } = {}) {
    const r = await q<{ id: string }>(
      `INSERT INTO conversation.conversations (tenant_id, contact_id, channel_account_id, channel_type, status, detected_language, queue_id, metadata)
       VALUES ($1, $2, $3, $4::channel.channel_type, $5::conversation.conversation_status, $6, $7, jsonb_build_object('synthetic', 'F10-' || $8::text))
       RETURNING id`, [tenantId, contactId, account[channel], channel, o.status ?? 'IN_PROGRESS', o.lang ?? 'es', o.queue ?? null, run]);
    return r[0].id;
  }
  async function message(convId: string, channel: string, text: string, o: { locale?: string; from?: 'CONTACT' | 'HUMAN_AGENT' } = {}) {
    const from = o.from ?? 'CONTACT';
    const r = await q<{ id: string }>(
      `INSERT INTO conversation.messages (tenant_id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_contact_id,
         body_text, locale, sent_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now()) RETURNING id`,
      [tenantId, convId, account[channel], channel, from === 'CONTACT' ? 'INBOUND' : 'OUTBOUND', from, from === 'CONTACT' ? contactId : null, text,
        o.locale ?? null]);
    return r[0].id;
  }
  async function newQueue(label: string, channel: string) {
    const r = await q<{ id: string }>(
      `INSERT INTO workforce.queues (tenant_id, code, name, channel_types, sla_target_sec, max_wait_sec, priority_weight, is_active)
       VALUES ($1, $2, $3, ARRAY[$4]::channel.channel_type[], 60, 86400, 1, true) RETURNING id`,
      [tenantId, `F10_${label}_${run}`, `Cola F10 ${label}`, channel]);
    queues.push(r[0].id);
    return r[0].id;
  }
  /**
   * Histórico sintético en hora local del tenant: `days` días completos terminando ayer; volumen por
   * franja de 08:00 a 18:00 con patrón semanal (L–V 3, sábado 2, domingo 1) y una variación determinista.
   */
  async function synthHistory(queue: string, channel: string, days: number) {
    await q(
      `WITH tz AS (SELECT default_timezone AS z FROM platform.tenants WHERE id = $1),
            d AS (SELECT ((now() AT TIME ZONE (SELECT z FROM tz))::date - g) AS day, g FROM generate_series(1, $2) g),
            s AS (SELECT d.day, d.g, h FROM d, generate_series(16, 35) h),
            n AS (SELECT s.day, s.h, CASE extract(dow FROM s.day) WHEN 0 THEN 1 WHEN 6 THEN 2 ELSE 3 END + ((s.g + s.h) % 2) AS k FROM s)
       INSERT INTO conversation.conversations (tenant_id, contact_id, channel_account_id, channel_type, status, queue_id, started_at, metadata)
       SELECT $1, $3, $4, $5::channel.channel_type, 'CLOSED', $6,
              ((n.day + make_interval(mins => n.h * 30 + 5 * i))::timestamp AT TIME ZONE (SELECT z FROM tz)), jsonb_build_object('synthetic', 'F10-WFM-' || $7::text)
         FROM n, generate_series(1, n.k) i`,
      [tenantId, days, contactId, account[channel], channel, queue, run]);
  }

  beforeAll(async () => {
    app = await createConfiguredApp();
    await app.init();
    db = app.get(DatabaseService);
    ({ acmeAdmin, novaAdmin } = adminTokens());
    tenantId = (await api(acmeAdmin).get('/api/v1/me')).body.tenantId;
    for (const [l, r] of [['sup', 'SUPERVISOR'], ['agent', 'AGENT'], ['agent2', 'AGENT']] as const) await newUser(l, r);
    await newUser('trainer', 'TRAINER', false, ['training.plans.manage']);
    await newUser('wfm', 'WFM', false, ['wfm.forecast.manage', 'analytics.metrics.read']);
    await newUser('bi', 'BI', false, ['analytics.metrics.read']);
    await newUser('qaA', 'QA_LEAD', true);
    await newUser('qaB', 'QA_LEAD', true);
    contactId = (await q<{ id: string }>(`SELECT id FROM crm.contacts ORDER BY created_at LIMIT 1`))[0].id;
    for (const ch of ['WHATSAPP', 'EMAIL', 'WEB_CHAT']) {
      account[ch] = (await q<{ id: string }>(`SELECT id FROM channel.channel_accounts WHERE channel_type = $1 ORDER BY created_at LIMIT 1`, [ch]))[0].id;
    }
    // Estado inicial reproducible: sin política aprobada (modo sombra)
    const approved = (await api(t.qaA).get('/api/v1/sentiment/policies')).body.items.filter((p: { status: string }) => p.status === 'APPROVED');
    for (const p of approved) expect((await api(t.qaA).post(`/api/v1/sentiment/policies/${p.id}/retire`, { notes: 'Reinicio de la prueba F10' })).status).toBe(201);
  });

  afterAll(async () => {
    if (policyId) await api(t.qaA).post(`/api/v1/sentiment/policies/${policyId}/retire`, { notes: 'Fin de la prueba F10: vuelve a sombra' });
    if (queues.length) await q(`UPDATE workforce.queues SET is_active = false WHERE id = ANY($1::uuid[])`, [queues]);
    await workerDb.close();
    await app.close();
  });

  it('P10-01 datos semilla en cuarentena: SEED_DEMO, fuera de las vistas operativas y sin operarse', async () => {
    const seed = await q<{ alerts: number; recs: number; runs: number; sentiment: number }>(
      `SELECT (SELECT count(*) FROM qa.alerts WHERE data_origin = 'SEED_DEMO')::int AS alerts,
              (SELECT count(*) FROM training.training_recommendations WHERE data_origin = 'SEED_DEMO')::int AS recs,
              (SELECT count(*) FROM wfm.forecast_runs WHERE data_origin = 'SEED_DEMO')::int AS runs,
              (SELECT count(*) FROM qa.sentiment_events WHERE data_origin = 'SEED_DEMO')::int AS sentiment`);
    expect(seed[0].alerts).toBeGreaterThan(0);
    expect(seed[0].recs).toBeGreaterThan(0);
    expect(seed[0].runs).toBeGreaterThan(0);
    expect(seed[0].sentiment).toBeGreaterThan(0);
    const op = await api(t.sup).get('/api/v1/alerts?limit=100');
    expect(op.status).toBe(200);
    expect(op.body.items.every((a: { data_origin: string }) => a.data_origin === 'OPERATIONAL')).toBe(true);
    const demo = await api(t.sup).get('/api/v1/alerts?origin=SEED_DEMO&limit=5');
    expect(demo.body.items.length).toBeGreaterThan(0);
    expect((await api(t.sup).post(`/api/v1/alerts/${demo.body.items[0].id}/acknowledge`, {})).status).toBe(409);
    const wfm = await api(t.wfm).get('/api/v1/wfm/forecast');
    expect(wfm.status).toBe(200);
    expect(wfm.body.demo.accuracy.length).toBeGreaterThan(0);
    expect(wfm.body.exPostAccuracy.every((r: { data_origin: string }) => r.data_origin === 'OPERATIONAL')).toBe(true);
    const tr = await api(t.trainer).get('/api/v1/training/recommendations');
    expect(tr.body.items.every((r: { data_origin: string }) => r.data_origin === 'OPERATIONAL')).toBe(true);
    // La regla de turno de routing ya no cuenta turnos del seed
    expect((await q(`SELECT 1 FROM wfm.workforce_schedules WHERE data_origin = 'SEED_DEMO' LIMIT 1`)).length).toBe(1);
  });

  it('P10-02 sentimiento en SOMBRA: registra la señal con evidencia por referencia, sin alerta ni visibilidad para el asesor', async () => {
    const st = await api(t.sup).get('/api/v1/sentiment/status');
    expect(st.body.effectiveMode).toBe('SHADOW');
    conv = await newConversation('WHATSAPP');
    const text = 'Estoy harta, ya les he explicado tres veces y es urgente';
    const m1 = await message(conv, 'WHATSAPP', text);
    const mPt = await message(conv, 'WHATSAPP', 'Estou muito chateada com o serviço', { locale: 'pt-BR' });
    const mAgent = await message(conv, 'WHATSAPP', 'Es urgente que lo revisemos, qué terrible', { from: 'HUMAN_AGENT' });
    const r = await pipeline.runOnce(new Date(), { messageIds: [m1, mPt, mAgent] });
    expect(r).toMatchObject({ analyzed: 1, skipped: 1, shadow: 1, active: 0, alerts: 0 });
    const ev = await q<{ mode: string; evidence_excerpt: string | null; signals: Array<{ signal: string; rules: Array<{ code: string; start: number; end: number }> }>; alert_id: string | null }>(
      `SELECT mode, evidence_excerpt, signals, alert_id FROM qa.sentiment_events WHERE message_id = $1`, [m1]);
    expect(ev[0].mode).toBe('SHADOW');
    expect(ev[0].evidence_excerpt).toBeNull();
    expect(ev[0].alert_id).toBeNull();
    const fr = ev[0].signals.find((s) => s.signal === 'FRUSTRATION')!;
    const hit = fr.rules.find((x) => x.code === 'ES_FR_HARTO')!;
    expect(text.slice(hit.start, hit.end)).toBe('harta');
    expect((await q(`SELECT reason FROM qa.sentiment_skips WHERE message_id = $1`, [mPt]))[0].reason).toBe('UNSUPPORTED_LANGUAGE');
    expect(await q(`SELECT 1 FROM qa.sentiment_events WHERE message_id = $1`, [mAgent])).toHaveLength(0); // no evalúa a asesores
    const detail = await api(t.sup).get(`/api/v1/conversations/${conv}`);
    expect(detail.status).toBe(200);
    expect(detail.body.sentimentEvents).toEqual([]); // la sombra no se muestra como verdad
    // Inmutabilidad de la señal
    expect(await sqlError(`UPDATE qa.sentiment_events SET sentiment_label = 'POSITIVE' WHERE message_id = $1`, [m1])).toBe('42501');
  });

  it('P10-03 evaluación etiquetada y política: cuatro ojos con MFA, versión del detector y contenido inmutable', async () => {
    const thresholds = { default: { FRUSTRATION: 0.4, URGENCY: 0.4, COMPLAINT_RISK: 0.4 } };
    const ev = await api(t.qaA).post('/api/v1/sentiment/evaluations', { thresholds });
    expect(ev.status, JSON.stringify(ev.body)).toBe(201);
    expect(ev.body.dataset.origin).toBe('SYNTHETIC_DEV');
    const direct = evaluateDetector(EVAL_SET, thresholds).segments.filter((s) => s.language === '*');
    expect(ev.body.overall).toEqual(direct); // lo guardado coincide con el cálculo reproducible
    expect(ev.body.segments.length).toBe(6 * 3);
    expect(ev.body.errors.length).toBeGreaterThan(0);
    // El agente no evalúa ni propone
    expect((await api(t.agent).post('/api/v1/sentiment/evaluations', { thresholds })).status).toBe(403);
    // Evaluación de otra versión del detector → no sirve para proponer
    const other = await q<{ id: string }>(
      `INSERT INTO qa.sentiment_evaluation_runs (tenant_id, detector_code, detector_version, dataset_code, dataset_version, dataset_origin,
         dataset_sha256, sample_count, probe_thresholds, metrics, created_by)
       VALUES ($1, 'SENTIMENT_RULES', 'SENTIMENT_RULES@0.9.0+viejo', 'X', '1', 'SYNTHETIC_DEV', 'x', 1, '{}', '{}', $2) RETURNING id`, [tenantId, id.qaA]);
    const body = { thresholds, languages: ['es'], evaluationRunId: other[0].id, rationale: 'Umbrales de prueba sintéticos F10' };
    expect((await api(t.qaA).post('/api/v1/sentiment/policies', body)).status).toBe(409);
    const prop = await api(t.qaA).post('/api/v1/sentiment/policies', { ...body, evaluationRunId: ev.body.id });
    expect(prop.status, JSON.stringify(prop.body)).toBe(201);
    policyId = prop.body.id;
    expect((await api(t.qaA).post(`/api/v1/sentiment/policies/${policyId}/approve`, { notes: 'Autoaprobación indebida' })).status).toBe(409);
    expect((await api(t.sup).post(`/api/v1/sentiment/policies/${policyId}/approve`, { notes: 'Sin permiso QA' })).status).toBe(403);
    const ok = await api(t.qaB).post(`/api/v1/sentiment/policies/${policyId}/approve`, { notes: 'Aprobada para pruebas sintéticas F10' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(await sqlError(`UPDATE qa.sentiment_policies SET thresholds = '{"default":{}}' WHERE id = $1`, [policyId])).toBe('23514');
    const st = await api(t.sup).get('/api/v1/sentiment/status');
    expect(st.body.effectiveMode).toBe('ACTIVE');
    expect(st.body.approvedPolicy.detector_version).toBe(DETECTOR_VERSION);
    const audit = await q(`SELECT action FROM audit.audit_events WHERE resource_id = $1 ORDER BY occurred_at`, [policyId]);
    expect(audit.map((a: { action: string }) => a.action)).toEqual(expect.arrayContaining(['SENTIMENT_POLICY_PROPOSED', 'SENTIMENT_POLICY_APPROVED']));
  });

  it('P10-04 modo ACTIVO: alerta trazable con evidencia; reaparición deduplicada; idioma fuera de política sigue en sombra', async () => {
    const text = 'Voy a poner una queja en la superintendencia, estoy harta';
    const m = await message(conv, 'WHATSAPP', text);
    const r = await pipeline.runOnce(new Date(), { messageIds: [m] });
    expect(r).toMatchObject({ analyzed: 1, active: 1, alerts: 1 });
    const ev = await q<{ mode: string; alert_id: string; policy_version_id: string }>(
      `SELECT mode, alert_id, policy_version_id FROM qa.sentiment_events WHERE message_id = $1`, [m]);
    expect(ev[0].mode).toBe('ACTIVE');
    expect(ev[0].policy_version_id).toBe(policyId);
    alertId = ev[0].alert_id;
    const a = await api(t.sup).get(`/api/v1/alerts/${alertId}`);
    expect(a.status).toBe(200);
    expect(a.body.alert).toMatchObject({ alert_type: 'SENTIMENT_ESCALATION', severity: 'HIGH', status: 'OPEN', priority: 2, source: 'SENTIMENT_DETECTOR',
      tenant_id: tenantId, conversation_id: conv, data_origin: 'OPERATIONAL', occurrence_count: 1 });
    expect(a.body.alert.ack_due_at).toBeTruthy();
    expect(a.body.alert.evidence_payload.messageId).toBe(m);
    expect(a.body.alert.evidence_payload.signals.map((s: { signal: string }) => s.signal)).toEqual(expect.arrayContaining(['COMPLAINT_RISK', 'FRUSTRATION']));
    expect(a.body.alert.reason_summary).toContain('ES_CR_ENTE');
    expect(JSON.stringify(a.body.alert)).not.toContain('superintendencia'); // sin copiar texto del cliente
    expect(a.body.history.map((h: { event_type: string }) => h.event_type)).toEqual(['RAISED']);
    const outbox = await q(`SELECT 1 FROM integration.outbox_events WHERE event_type = 'OperationalAlertRaised' AND aggregate_id = $1`, [alertId]);
    expect(outbox).toHaveLength(1);
    // Reaparición en la misma conversación: misma alerta, contador e historial
    const m2 = await message(conv, 'WHATSAPP', 'Pésimo servicio, nadie me responde');
    await pipeline.runOnce(new Date(), { messageIds: [m2] });
    const again = await api(t.sup).get(`/api/v1/alerts/${alertId}`);
    expect(again.body.alert.occurrence_count).toBe(2);
    expect(again.body.history.map((h: { event_type: string }) => h.event_type)).toEqual(['RAISED', 'REOCCURRED']);
    expect((await q(`SELECT count(*)::int AS n FROM qa.alerts WHERE dedupe_key = $1`, [`sentiment:${conv}`]))[0].n).toBe(1);
    // Inglés no está en la política: sombra
    const en = await newConversation('EMAIL', { lang: 'en' });
    const m3 = await message(en, 'EMAIL', 'This is unacceptable, I will file a formal complaint', { locale: 'en' });
    const r3 = await pipeline.runOnce(new Date(), { messageIds: [m3] });
    expect(r3).toMatchObject({ analyzed: 1, shadow: 1, alerts: 0 });
    // El escritorio ve ahora la señal activa (no la de sombra)
    const detail = await api(t.sup).get(`/api/v1/conversations/${conv}`);
    expect(detail.body.sentimentEvents.length).toBe(2);
  });

  it('P10-05 ciclo de vida: responsable, transiciones válidas, cierre con revisión humana, historial y auditoría inmutables', async () => {
    expect((await api(t.agent).post(`/api/v1/alerts/${alertId}/acknowledge`, {})).status).toBe(403);
    expect((await api(t.sup).post(`/api/v1/alerts/${alertId}/start`, {})).status).toBe(409); // primero se reconoce
    const ack = await api(t.sup).post(`/api/v1/alerts/${alertId}/acknowledge`, { notes: 'Reviso la conversación' });
    expect(ack.status).toBe(201);
    expect(ack.body).toMatchObject({ status: 'ACKNOWLEDGED', ownerUserId: id.sup });
    expect((await api(t.sup).post(`/api/v1/alerts/${alertId}/assign`, { assigneeUserId: id.agent, notes: 'Asignar a un asesor' })).status).toBe(400);
    expect((await api(t.sup).post(`/api/v1/alerts/${alertId}/start`, {})).status).toBe(201);
    expect((await api(t.sup).post(`/api/v1/alerts/${alertId}/resolve`, { reviewOutcome: 'CONFIRMED' })).status).toBe(400);
    const res = await api(t.sup).post(`/api/v1/alerts/${alertId}/resolve`, { notes: 'Cliente contactado y caso escalado', reviewOutcome: 'CONFIRMED' });
    expect(res.status).toBe(201);
    expect((await api(t.sup).post(`/api/v1/alerts/${alertId}/resolve`, { notes: 'Otra vez', reviewOutcome: 'CONFIRMED' })).status).toBe(409);
    const d = await api(t.sup).get(`/api/v1/alerts/${alertId}`);
    expect(d.body.history.map((h: { event_type: string }) => h.event_type)).toEqual(['RAISED', 'REOCCURRED', 'ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED']);
    expect(d.body.alert).toMatchObject({ status: 'RESOLVED', review_outcome: 'CONFIRMED', resolved_by: id.sup, assigned_supervisor_id: id.sup });
    // La base impide reabrir, borrar o reescribir el historial
    expect(await sqlError(`UPDATE qa.alerts SET status = 'OPEN' WHERE id = $1`, [alertId])).toBe('23514');
    expect(await sqlError(`DELETE FROM qa.alerts WHERE id = $1`, [alertId])).toBe('42501');
    expect(await sqlError(`UPDATE qa.alert_events SET notes = 'x' WHERE alert_id = $1`, [alertId])).toBe('42501');
    const audit = await q<{ action: string }>(`SELECT action FROM audit.audit_events WHERE resource_id = $1 ORDER BY occurred_at`, [alertId]);
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['ALERT_ACKNOWLEDGED', 'ALERT_IN_PROGRESS', 'ALERT_RESOLVED']));
    // Cerrada la alerta, una nueva señal abre otra (la deduplicación es solo mientras está abierta)
    const m = await message(conv, 'WHATSAPP', 'Es inaceptable, voy a presentar una demanda con mi abogado');
    await pipeline.runOnce(new Date(), { messageIds: [m] });
    const open = await q<{ id: string }>(`SELECT id FROM qa.alerts WHERE dedupe_key = $1 AND status = 'OPEN'`, [`sentiment:${conv}`]);
    expect(open).toHaveLength(1);
    expect(open[0].id).not.toBe(alertId);
    const dis = await api(t.sup).post(`/api/v1/alerts/${open[0].id}/dismiss`, { notes: 'Revisado: falso positivo', reviewOutcome: 'FALSE_POSITIVE' });
    expect(dis.status).toBe(201);
    const st = await api(t.sup).get('/api/v1/sentiment/status');
    expect(st.body.humanReview.confirmed).toBeGreaterThanOrEqual(1);
    expect(st.body.humanReview.falsePositive).toBeGreaterThanOrEqual(1);
    expect(st.body.humanReview.recall).toBeNull();
  });

  it('P10-06 escalamiento: alerta sin reconocer escala una vez por vencimiento y avisa por la Outbox', async () => {
    const c2 = await newConversation('WHATSAPP');
    const past = new Date(Date.now() - 60 * 60_000);
    const raised = await workerDb.withTenantTx(tenantId, 'test-f10', (c) => raiseAlert(c, tenantId, {
      alertType: 'SENTIMENT_ESCALATION', severity: 'HIGH', source: 'SENTIMENT_DETECTOR', dedupeKey: `sentiment:${c2}`,
      title: 'Prueba de escalamiento F10', reasonSummary: 'Alerta sintética para probar el escalamiento', evidence: { synthetic: true },
      conversationId: c2 }, past));
    expect(raised.created).toBe(true);
    const n = await escalator.runOnce(new Date());
    expect(n).toBeGreaterThanOrEqual(1);
    const a = await q<{ escalation_level: number; priority: number; ack_due_at: Date }>(`SELECT escalation_level, priority, ack_due_at FROM qa.alerts WHERE id = $1`, [raised.alertId]);
    expect(a[0].escalation_level).toBe(1);
    expect(a[0].priority).toBe(1);
    expect(new Date(a[0].ack_due_at).getTime()).toBeGreaterThan(Date.now());
    await escalator.runOnce(new Date()); // el nuevo plazo no venció: no vuelve a escalar
    expect((await q(`SELECT escalation_level FROM qa.alerts WHERE id = $1`, [raised.alertId]))[0].escalation_level).toBe(1);
    expect(await q(`SELECT 1 FROM integration.outbox_events WHERE event_type = 'OperationalAlertEscalated' AND aggregate_id = $1`, [raised.alertId])).toHaveLength(1);
    const hist = await api(t.sup).get(`/api/v1/alerts/${raised.alertId}`);
    expect(hist.body.history.map((h: { event_type: string }) => h.event_type)).toEqual(['RAISED', 'ESCALATED']);
    await api(t.sup).post(`/api/v1/alerts/${raised.alertId}/dismiss`, { notes: 'Alerta sintética de prueba', reviewOutcome: 'NOT_ACTIONABLE' });
  });

  it('P10-07 aislamiento entre organizaciones', async () => {
    expect((await api(novaAdmin).get(`/api/v1/alerts/${alertId}`)).status).toBe(404); // RLS oculta la alerta de Acme
    const roles = await api(novaAdmin).get('/api/v1/admin/permissions');
    const perm = (roles.body.items as Array<{ id: string; code: string }>).find((x) => x.code === 'conversation.monitor')!;
    const role = await api(novaAdmin).post('/api/v1/admin/roles', { code: `F10_MON_${run}`, name: 'Monitoreo F10 (sintético)', permissionIds: [perm.id] });
    const email = `f10.novamon.${run}@novahealth.mx`;
    expect((await createUserWithPassword(http(), novaAdmin, { email, fullName: 'F10 Nova monitor', roleIds: [role.body.id] }, PWD)).status).toBe(201);
    const novaMon = (await login(http(), email, 'nova-health-mx', PWD)).body.accessToken;
    expect((await api(novaMon).get(`/api/v1/alerts/${alertId}`)).status).toBe(404);
    expect((await api(novaMon).post(`/api/v1/alerts/${alertId}/acknowledge`, {})).status).toBe(404);
    const list = await api(novaMon).get('/api/v1/alerts?limit=100');
    expect(list.body.items.some((a: { id: string }) => a.id === alertId)).toBe(false);
    expect((await api(novaMon).get('/api/v1/sentiment/status')).body.effectiveMode).toBe('SHADOW');
  });

  it('P10-08 WFM con historia insuficiente: dataset real, backtest y pronóstico quedan INSUFFICIENT_HISTORY', async () => {
    const qShort = await newQueue('CORTA', 'WHATSAPP');
    await synthHistory(qShort, 'WHATSAPP', 3);
    const rb = await api(t.wfm).post('/api/v1/wfm/datasets/rebuild', { intervalMinutes: 30, queueId: qShort });
    expect(rb.status, JSON.stringify(rb.body)).toBe(201);
    expect(rb.body.timezone).toBe('America/Bogota');
    expect(rb.body.rows).toBeGreaterThan(0);
    const bt = await api(t.wfm).post('/api/v1/wfm/backtests', { channelType: 'WHATSAPP', queueId: qShort });
    expect(bt.status, JSON.stringify(bt.body)).toBe(201);
    expect(bt.body.status).toBe('INSUFFICIENT_HISTORY');
    expect(bt.body.insufficiency).toMatchObject({ availableDays: 3, requiredDays: 18 });
    const fc = await api(t.wfm).post('/api/v1/wfm/forecasts', { channelType: 'WHATSAPP', queueId: qShort, horizonDays: 3 });
    expect(fc.status).toBe(201);
    expect(fc.body.status).toBe('INSUFFICIENT_HISTORY');
    expect(fc.body.points).toEqual([]);
    expect((await q(`SELECT count(*)::int AS n FROM wfm.forecast_points WHERE forecast_run_id = $1`, [fc.body.id]))[0].n).toBe(0);
  });

  it('F13-13 WFM: las conversaciones de la semilla y las sintéticas de desarrollo no entran en la historia del pronóstico', async () => {
    const qSeed = await newQueue('SEMILLA', 'WHATSAPP');
    await synthHistory(qSeed, 'WHATSAPP', 3);
    const marked = await q<{ n: number }>(
      `WITH u AS (UPDATE conversation.conversations SET data_origin = CASE WHEN extract(dow FROM started_at)::int % 2 = 0 THEN 'SEED_DEMO' ELSE 'SYNTHETIC_DEV' END
                  WHERE queue_id = $1 RETURNING 1) SELECT count(*)::int AS n FROM u`, [qSeed]);
    expect(marked[0].n).toBeGreaterThan(0);
    const rb = await api(t.wfm).post('/api/v1/wfm/datasets/rebuild', { intervalMinutes: 30, queueId: qSeed });
    expect(rb.status, JSON.stringify(rb.body)).toBe(201);
    const actuals = await q<{ v: number }>(`SELECT COALESCE(sum(actual_volume), 0)::int AS v FROM wfm.forecast_actuals WHERE queue_id = $1`, [qSeed]);
    expect(actuals[0].v).toBe(0);
    // Las mismas conversaciones, ya operativas, sí cuentan
    await q(`UPDATE conversation.conversations SET data_origin = 'OPERATIONAL' WHERE queue_id = $1`, [qSeed]);
    await api(t.wfm).post('/api/v1/wfm/datasets/rebuild', { intervalMinutes: 30, queueId: qSeed });
    const after = await q<{ v: number }>(`SELECT COALESCE(sum(actual_volume), 0)::int AS v FROM wfm.forecast_actuals WHERE queue_id = $1`, [qSeed]);
    expect(after[0].v).toBe(marked[0].n);
  });

  it('P10-09 WFM con histórico: backtest fuera de muestra vs baseline, puntos registrados, umbrales y pronóstico con intervalos', async () => {
    const qLong = await newQueue('LARGA', 'WEB_CHAT');
    await synthHistory(qLong, 'WEB_CHAT', 28);
    const rb = await api(t.wfm).post('/api/v1/wfm/datasets/rebuild', { intervalMinutes: 30, queueId: qLong });
    expect(rb.status).toBe(201);
    // Las llegadas se agrupan en hora LOCAL: la primera franja con volumen es 08:00 en Bogotá
    const first = await q<{ local: string; utc_hour: number }>(
      `SELECT to_char(min(local_start), 'HH24:MI') AS local, min(extract(hour FROM interval_start AT TIME ZONE 'UTC'))::int AS utc_hour
         FROM wfm.forecast_actuals WHERE queue_id = $1 AND data_origin = 'OPERATIONAL'`, [qLong]);
    expect(first[0].local).toBe('08:00');
    expect(first[0].utc_hour).toBe(13);
    const bt = await api(t.wfm).post('/api/v1/wfm/backtests', { channelType: 'WEB_CHAT', queueId: qLong });
    expect(bt.status, JSON.stringify(bt.body)).toBe(201);
    expect(bt.body.status).toBe('COMPLETED');
    expect(bt.body.segment).toMatchObject({ workType: 'CHAT_CONCURRENT', intervalMinutes: 30, timezone: 'America/Bogota' });
    const m = Object.fromEntries(bt.body.results.map((x: { model: string; metrics: Record<string, number> }) => [x.model, x.metrics]));
    expect(Object.keys(m).sort()).toEqual(['NAIVE', 'SEASONAL_MEAN_4W', 'SEASONAL_NAIVE_DAILY', 'SEASONAL_NAIVE_WEEKLY']);
    expect(m.NAIVE.wape).toBe(1);
    expect(m.SEASONAL_NAIVE_WEEKLY.wape).toBeLessThan(m.NAIVE.wape);
    expect(m.SEASONAL_NAIVE_WEEKLY.mase).not.toBeNull();
    expect(typeof m.SEASONAL_NAIVE_WEEKLY.bias).toBe('number');
    expect(bt.body.reference).toBe('SEASONAL_NAIVE_WEEKLY');
    expect(bt.body.best).not.toBe('NAIVE');
    // Los umbrales son inmutables y del tenant: en una base reutilizada puede quedar el de una corrida anterior
    const prior = await q<{ n: number }>(
      `SELECT count(*)::int AS n FROM wfm.forecast_acceptance_thresholds WHERE work_type IS NULL OR work_type = 'CHAT_CONCURRENT'`);
    if (prior[0].n === 0) expect(bt.body.thresholdCheck.status).toBe('SIN_UMBRAL_APROBADO');
    else expect(['CUMPLE', 'NO_CUMPLE', 'INDETERMINADO']).toContain(bt.body.thresholdCheck.status);
    expect(bt.body.points).toBe(4 * 4 * 48);
    const stored = await api(t.bi).get(`/api/v1/wfm/backtests/${bt.body.id}?model=SEASONAL_NAIVE_WEEKLY`);
    expect(stored.status).toBe(200);
    expect(stored.body.points).toHaveLength(4 * 48);
    expect(stored.body.points.every((p: { actual: string; predicted: string | null }) => p.actual !== null && p.predicted !== null)).toBe(true);
    // Reconstrucción completa: además de las colas genera el total por canal (queue_id NULL), usable sin indicar cola
    const from = (await q<{ d: string }>(`SELECT ((now() AT TIME ZONE 'America/Bogota')::date - 35)::text AS d`))[0].d;
    const full = await api(t.wfm).post('/api/v1/wfm/datasets/rebuild', { intervalMinutes: 30, fromDate: from });
    expect(full.status, JSON.stringify(full.body)).toBe(201);
    expect(full.body.channelTotals).toBe(true);
    const sums = await q<{ total: number; per_queue: number }>(
      `SELECT sum(actual_volume) FILTER (WHERE queue_id IS NULL)::int AS total, sum(actual_volume) FILTER (WHERE queue_id IS NOT NULL)::int AS per_queue
         FROM wfm.forecast_actuals WHERE data_origin = 'OPERATIONAL' AND channel_type = 'WEB_CHAT' AND interval_minutes = 30 AND local_start >= $1::date`, [from]);
    expect(sums[0].total).toBeGreaterThanOrEqual(sums[0].per_queue); // el total incluye además las conversaciones sin cola
    expect(sums[0].per_queue).toBeGreaterThan(0);
    const btAll = await api(t.wfm).post('/api/v1/wfm/backtests', { channelType: 'WEB_CHAT' });
    expect(btAll.status, JSON.stringify(btAll.body)).toBe(201);
    expect(btAll.body.status).toBe('COMPLETED');
    expect(btAll.body.segment.queueId).toBeNull();
    // El analista BI lee pero no ejecuta
    expect((await api(t.bi).post('/api/v1/wfm/backtests', { channelType: 'WEB_CHAT', queueId: qLong })).status).toBe(403);
    // Umbral declarado por WFM: el backtest se compara y lo dice
    expect((await api(t.wfm).post('/api/v1/wfm/thresholds', { metric: 'WAPE_MAX', value: 0.5, rationale: 'x', approvedRole: 'WFM' })).status).toBe(400);
    expect((await api(t.wfm).post('/api/v1/wfm/thresholds', { metric: 'WAPE_MAX', value: 0.5, workType: 'CHAT_CONCURRENT',
      rationale: 'Umbral sintético para la prueba F10', approvedRole: 'WFM' })).status).toBe(201);
    const bt2 = await api(t.wfm).post('/api/v1/wfm/backtests', { channelType: 'WEB_CHAT', queueId: qLong });
    const bestWape = bt2.body.results.find((x: { model: string }) => x.model === bt2.body.best).metrics.wape;
    expect(bt2.body.thresholdCheck.status).toBe(bestWape <= 0.5 ? 'CUMPLE' : 'NO_CUMPLE');
    // Pronóstico con el mejor baseline validado, intervalos y capacidad honesta
    expect((await api(t.wfm).post('/api/v1/wfm/forecasts', { channelType: 'WEB_CHAT', queueId: qLong, shrinkagePct: 30 })).status).toBe(400);
    const fc = await api(t.wfm).post('/api/v1/wfm/forecasts', { channelType: 'WEB_CHAT', queueId: qLong, horizonDays: 2 });
    expect(fc.status, JSON.stringify(fc.body)).toBe(201);
    expect(fc.body.status).toBe('COMPLETED');
    expect(fc.body.points).toHaveLength(2 * 48);
    expect(fc.body.points.every((p: { predicted: number; lower: number; upper: number }) => p.predicted >= 0 && p.lower <= p.upper)).toBe(true);
    expect(fc.body.capacity.aht.reliable).toBe(false); // sin duraciones medidas no se calcula dotación
    expect(fc.body.capacity.shrinkage.status).toBe('NO_DECLARADO');
    expect(fc.body.points.every((p: { net: number | null }) => p.net === null)).toBe(true);
    const run2 = await api(t.wfm).get(`/api/v1/wfm/forecasts/${fc.body.id}`);
    expect(run2.body.run.model_version_id).toBeTruthy();
    expect(run2.body.run.backtest_run_id).toBe(fc.body.backtestRunId);
    expect(run2.body.points).toHaveLength(96);
    const ov = await api(t.wfm).get('/api/v1/wfm/forecast');
    expect(ov.body.backtests.some((b: { queue_id: string }) => b.queue_id === qLong)).toBe(true);
    expect(ov.body.forecasts.some((f: { queue_id: string; status: string }) => f.queue_id === qLong && f.status === 'COMPLETED')).toBe(true);
  });

  it('P10-10 capacitación: catálogo, recomendación explicable, aprobación humana, asignación, progreso, finalización y resultado', async () => {
    const before = await q(`SELECT role_id FROM iam.user_role_assignments WHERE user_id = $1 ORDER BY role_id`, [id.agent]);
    const comp = await api(t.trainer).post('/api/v1/training/competencies', { code: `F10_FCR_${run}`, name: 'Resolución en primer contacto', category: 'RESOLUCION' });
    expect(comp.status).toBe(201);
    const comp2 = await api(t.trainer).post('/api/v1/training/competencies', { code: `F10_REOPEN_${run}`, name: 'Cierre efectivo', category: 'RESOLUCION' });
    expect((await api(t.trainer).post('/api/v1/training/modules', { competencyId: comp.body.id, code: `F10_MOD_${run}`, title: 'Microcurso FCR',
      moduleType: 'MICROLEARNING', estimatedDurationMin: 20, passingScore: 80 })).status).toBe(201);
    expect((await api(t.trainer).post('/api/v1/training/modules', { competencyId: comp2.body.id, code: `F10_MOD2_${run}`, title: 'Lectura de cierre',
      moduleType: 'READING', estimatedDurationMin: 10 })).status).toBe(201);
    // El mapa por señal es único en la organización: se reemplazan asociaciones previas de corridas anteriores
    await q(`UPDATE training.competency_signal_map SET is_active = false WHERE signal_type IN ('FCR', 'REOPEN')`);
    expect((await api(t.trainer).post('/api/v1/training/signal-map', { competencyId: comp.body.id, signalType: 'FCR' })).status).toBe(201);
    expect((await api(t.trainer).post('/api/v1/training/signal-map', { competencyId: comp2.body.id, signalType: 'REOPEN' })).status).toBe(201);
    expect((await api(t.trainer).post('/api/v1/training/signal-map', { competencyId: comp.body.id, signalType: 'QA_CRITERION' })).status).toBe(400);
    // Histórico sintético: 10 conversaciones del asesor (3 FCR, 4 reabiertas) y 2 del asesor 2
    const ins = (user: string, n: number, fcr: number, reopened: number, daysAgo: number) => q(
      `INSERT INTO conversation.conversations (tenant_id, contact_id, channel_account_id, channel_type, status, assigned_user_id, is_fcr_eligible,
         is_resolved_first_contact, reopened_count, started_at, resolved_at, metadata)
       SELECT $1, $2, $3, 'WHATSAPP', 'RESOLVED', $4, true, g <= $6, CASE WHEN g <= $7 THEN 1 ELSE 0 END,
              now() - make_interval(days => $8) - interval '1 hour', now() - make_interval(days => $8), jsonb_build_object('synthetic', 'F10-TR-' || $9::text)
         FROM generate_series(1, $5) g`, [tenantId, contactId, account.WHATSAPP, id[user], n, fcr, reopened, daysAgo, run]);
    await ins('agent', 10, 3, 4, 2);
    await ins('agent2', 2, 0, 0, 2);
    const params = { windowDays: 30, minSample: 5, qaPassRateMin: 0.8, fcrRateMin: 0.6, reopenRateMax: 0.2, userIds: [id.agent, id.agent2] };
    expect((await api(t.trainer).post('/api/v1/training/recommendations/generate', { windowDays: 30 })).status).toBe(400); // umbrales explícitos
    const gen = await api(t.trainer).post('/api/v1/training/recommendations/generate', params);
    expect(gen.status, JSON.stringify(gen.body)).toBe(201);
    expect(gen.body.created).toHaveLength(2);
    expect(gen.body.insufficientSample).toEqual(expect.arrayContaining([expect.objectContaining({ userId: id.agent2, metric: 'FCR_RATE', n: 2 })]));
    const again = await api(t.trainer).post('/api/v1/training/recommendations/generate', params);
    expect(again.body.created).toHaveLength(0);
    expect(again.body.deduplicated).toHaveLength(2);
    const list = await api(t.trainer).get('/api/v1/training/recommendations?limit=100');
    const fcr = list.body.items.find((r: { id: string; gap_metric: string }) => gen.body.created.includes(r.id) && r.gap_metric === 'FCR_RATE');
    const reo = list.body.items.find((r: { id: string; gap_metric: string }) => gen.body.created.includes(r.id) && r.gap_metric === 'REOPEN_RATE');
    expect(fcr.evidence).toMatchObject({ metric: 'FCR_RATE', n: 10, hits: 3, value: 0.3, threshold: 0.6, requiresHumanValidation: false });
    expect(fcr.evidence.evidenceIds).toHaveLength(10);
    expect(fcr.rationale).toContain('30.0 % sobre 10 casos');
    expect(fcr.rationale).toContain('no una evaluación de desempeño');
    expect(reo.evidence).toMatchObject({ metric: 'REOPEN_RATE', value: 0.4 });
    // Acceso: el asesor solo ve lo suyo y no decide
    const own = await api(t.agent).get('/api/v1/training/recommendations?limit=100');
    expect(own.body.items.every((r: { user_id: string }) => r.user_id === id.agent)).toBe(true);
    expect((await api(t.agent2).get(`/api/v1/training/recommendations/${fcr.id}`)).status).toBe(404);
    expect((await api(t.agent).post(`/api/v1/training/recommendations/${fcr.id}/approve`, { notes: 'Me apruebo', evidenceReviewed: true })).status).toBe(403);
    expect(await sqlError(`UPDATE training.training_recommendations SET reviewed_by_user_id = user_id WHERE id = $1`, [fcr.id])).toBe('23514');
    // Descartar exige notas; el descarte libera la clave y una nueva generación vuelve a proponer
    expect((await api(t.trainer).post(`/api/v1/training/recommendations/${reo.id}/dismiss`, {})).status).toBe(400);
    expect((await api(t.trainer).post(`/api/v1/training/recommendations/${reo.id}/dismiss`, { notes: 'Se aborda en coaching' })).status).toBe(201);
    expect((await api(t.trainer).post('/api/v1/training/recommendations/generate', params)).body.created).toHaveLength(1);
    // Flujo humano completo
    expect((await api(t.trainer).post(`/api/v1/training/recommendations/${fcr.id}/assign`, {})).status).toBe(409); // aún no aprobada
    expect((await api(t.trainer).post(`/api/v1/training/recommendations/${fcr.id}/approve`, { notes: 'Evidencia revisada', evidenceReviewed: true })).status).toBe(201);
    const asg = await api(t.trainer).post(`/api/v1/training/recommendations/${fcr.id}/assign`, {});
    expect(asg.status).toBe(201);
    const aId = asg.body.assignmentId;
    expect((await api(t.agent2).post(`/api/v1/training/assignments/${aId}/progress`, { progressPct: 100 })).status).toBe(404);
    expect((await api(t.agent).post(`/api/v1/training/assignments/${aId}/progress`, { progressPct: 100 })).status).toBe(201);
    expect((await api(t.agent).post(`/api/v1/training/recommendations/${fcr.id}/complete`)).status).toBe(409); // exige evaluación ≥ 80
    expect((await api(t.agent).post(`/api/v1/training/assignments/${aId}/progress`, { progressPct: 100, assessmentScore: 85, timeSpentSec: 1200 })).status).toBe(201);
    expect((await api(t.agent).post(`/api/v1/training/recommendations/${fcr.id}/complete`)).status).toBe(201);
    // Resultado: ventana abierta → WINDOW_OPEN; con la ventana cerrada y datos posteriores → MEASURED
    const open = await api(t.trainer).post(`/api/v1/training/recommendations/${fcr.id}/outcome`);
    expect(open.status).toBe(201);
    expect(open.body.status).toBe('WINDOW_OPEN');
    await q(`UPDATE training.training_assignments SET completed_at = now() - interval '40 days' WHERE id = $1`, [aId]);
    await ins('agent', 6, 5, 0, 20);
    const measured = await api(t.trainer).post(`/api/v1/training/recommendations/${fcr.id}/outcome`);
    expect(measured.body).toMatchObject({ status: 'MEASURED', post: { value: 0.8333, n: 6 }, delta: 0.5333, improved: true });
    const detail = await api(t.agent).get(`/api/v1/training/recommendations/${fcr.id}`);
    expect(detail.body.recommendation.status).toBe('COMPLETED');
    expect(detail.body.outcomes.map((o: { status: string }) => o.status)).toEqual(['WINDOW_OPEN', 'MEASURED']);
    // Sin decisiones laborales: roles del asesor intactos
    expect(await q(`SELECT role_id FROM iam.user_role_assignments WHERE user_id = $1 ORDER BY role_id`, [id.agent])).toEqual(before);
    const audit = await q<{ action: string }>(`SELECT action FROM audit.audit_events WHERE resource_id = $1 OR resource_id = $2`, [fcr.id, aId]);
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['TRAINING_RECOMMENDATION_APPROVED', 'TRAINING_ASSIGNED', 'TRAINING_COMPLETED']));
  });
});
