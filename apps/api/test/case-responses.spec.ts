import { INestApplication } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fetchNewEmails, readEmailConfig } from '../src/channels/adapters/smtp-imap';
import type { OutboundAdapter } from '../src/channels/adapters/types';
import { OutboundDeliveryWorker } from '../src/channels/delivery-worker';
import { EmailPoller } from '../src/channels/email-poller';
import { ClamdScanner } from '../src/knowledge/antivirus';
import { createConfiguredApp } from '../src/main';
import { WorkerDb } from '../src/messaging/worker-db';
import { adminTokens, bearer } from './helpers/auth';
import { createGenericSandboxAccount } from './helpers/channels';
import { newPerson } from './helpers/people';

/**
 * F13-07 — Respuesta PQRS: propuesta, revisión por otra persona, envío real por el worker de entregas,
 * estado visible, reintento y primera respuesta al aceptarse el envío. PostgreSQL, API y correo
 * (GreenMail local, SMTP 53025 / IMAP 53143) reales; los fallos del proveedor usan un adaptador de prueba
 * identificado. Datos sintéticos; nada sale de la máquina.
 */
const TENANT = '11111111-1111-1111-1111-111111111111';
const NOVA = '22222222-2222-2222-2222-222222222222';
const GM = { smtp: 53025, imap: 53143 };
const run = Date.now().toString().slice(-8);
const quiet = { log: () => undefined };
const sha = (s: string, b: string) => createHash('sha256').update(`${s}\n${b}`).digest('hex');

describe('F13-07 — respuesta PQRS enviada al cliente', () => {
  let app: INestApplication;
  let db: WorkerDb;
  let worker: OutboundDeliveryWorker;
  let poller: EmailPoller;
  let mailAccount = '';
  let waAccount = '';
  const p: Record<string, { id: string; token: string; name: string }> = {};
  const http = () => app.getHttpServer();
  const as = (who: string) => ({
    get: (u: string) => request(http()).get(u).set(bearer(p[who].token)),
    post: (u: string, b?: object) => request(http()).post(u).set(bearer(p[who].token)).send(b ?? {}),
  });
  const q = <T = Record<string, any>>(sql: string, params: unknown[] = [], tenant = TENANT) =>
    db.withTenantTx(tenant, 'test-f13-07', async (c) => (await c.query(sql, params)).rows as T[]);
  const admin = () => adminTokens().acmeAdmin;
  let n = 0;

  /** Cliente con correo propio, verificado o no. El permiso de verificar es de la API; aquí solo se prepara el dato. */
  async function contact(verified = true) {
    const email = `pqrs-${run}-${(n += 1)}@externo.test`;
    const id = (await q<{ id: string }>(`INSERT INTO crm.contacts (tenant_id, full_name, preferred_channel) VALUES ($1, $2, 'EMAIL') RETURNING id`, [TENANT, `Cliente F13 ${run}-${n}`]))[0].id;
    await q(`INSERT INTO crm.contact_identities (tenant_id, contact_id, identity_type, raw_value, normalized_value, source_channel, is_primary, is_verified, match_method, confidence_score)
             VALUES ($1, $2, 'EMAIL', $3, $3, 'EMAIL', true, $4, 'MANUAL', 1)`, [TENANT, id, email, verified]);
    return { id, email };
  }
  const conversation = async (contactId: string, account: string, type: string) =>
    (await q<{ id: string }>(`INSERT INTO conversation.conversations (tenant_id, contact_id, channel_account_id, channel_type, status) VALUES ($1, $2, $3, $4::channel.channel_type, 'WAITING_HUMAN') RETURNING id`,
      [TENANT, contactId, account, type]))[0].id;
  async function newCase(contactId: string, originConversationId?: string) {
    const r = await as('sup').post('/api/v1/cases', { contactId, originConversationId, pqrsType: 'CLAIM', priority: 'HIGH', subject: 'Cobro duplicado', description: 'Caso sintético para la respuesta al cliente.', channelType: 'EMAIL' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return { id: r.body.id as string, number: r.body.case_number as string };
  }
  const TEXT = { subject: 'Respuesta a su reclamo', body: 'Validamos el cobro duplicado y lo reversamos (sintético).' };
  const propose = (caseId: string, who = 'sup', extra: object = {}) => as(who).post(`/api/v1/cases/${caseId}/responses`, { ...TEXT, ...extra });
  const approve = (caseId: string, id: string, who = 'sup2') => as(who).post(`/api/v1/cases/${caseId}/responses/${id}/approve`, { contentSha256: sha(TEXT.subject, TEXT.body) });
  const retry = (caseId: string, id: string, b: object = {}) => as('sup').post(`/api/v1/cases/${caseId}/responses/${id}/retry`, b);
  const view = async (caseId: string) => (await as('sup').get(`/api/v1/cases/${caseId}/responses`)).body.items[0];
  const first = async (caseId: string) => (await q(
    `SELECT c.first_responded_at AS at, s.first_response_at AS sla_at, s.first_response_met AS met FROM cases.pqrs_cases c LEFT JOIN cases.sla_instances s ON s.case_id = c.id WHERE c.id = $1`, [caseId]))[0];
  const deliveriesOf = (caseId: string) => q<{ id: string; status: string; attempts: number; message_id: string; conversation_id: string; provider_message_id: string }>(
    `SELECT d.id, d.status, d.attempts, d.message_id, d.conversation_id, d.provider_message_id FROM channel.outbound_deliveries d JOIN cases.case_communications c ON c.id = d.case_communication_id WHERE c.case_id = $1 ORDER BY d.created_at`, [caseId]);
  async function inbox(email: string) {
    const cfg = readEmailConfig({ smtp: { host: '127.0.0.1', port: GM.smtp }, imap: { host: '127.0.0.1', port: GM.imap }, username: email, fromAddress: email }, false);
    if (!cfg.ok) throw new Error(cfg.reason);
    const box = await fetchNewEmails(cfg.cfg, email, { uidValidity: null, lastUid: 0 }, 50, 'ALL').catch(() => ({ items: [] as Array<{ source: Buffer }> }));
    return Promise.all(box.items.map((i) => simpleParser(i.source)));
  }
  /** Proveedor de prueba: devuelve el resultado indicado sin enviar nada. */
  const failing = (result: { code: string; retryable: boolean }) => new OutboundDeliveryWorker(db, quiet, { rand: () => 0, adapters: {
    SMTP_IMAP: { kind: 'SMTP_IMAP', sendSecrets: ['SMTP_AUTH'], send: async () => ({ ok: false, message: 'fallo de prueba', httpStatus: null, retryAfterMs: null, latencyMs: 1, ...result }) } as OutboundAdapter } });

  beforeAll(async () => {
    app = await createConfiguredApp();
    await app.init();
    db = new WorkerDb();
    worker = new OutboundDeliveryWorker(db, quiet, { rand: () => 0 });
    const acme = { slug: 'acme-fin-co', domain: 'acmefin.co' };
    p.sup = await newPerson(http(), admin(), acme, `f1307.sup.${run}`, 'SUPERVISOR');
    p.sup2 = await newPerson(http(), admin(), acme, `f1307.sup2.${run}`, 'SUPERVISOR');
    p.agent = await newPerson(http(), admin(), acme, `f1307.agent.${run}`, 'AGENT');
    p.nova = await newPerson(http(), adminTokens().novaAdmin, { slug: 'nova-health-mx', domain: 'novahealth.mx' }, `f1307.nova.${run}`,
      { code: `F1307_${run}`, permissions: ['cases.pqrs.manage', 'cases.work_items.decide', 'conversation.monitor'] });

    process.env.F1307_SMTP = 'clave-soporte-sintetica';
    const auth = bearer(admin());
    const c = await request(http()).post('/api/v1/channel-accounts').set(auth).send({
      channelType: 'EMAIL', adapterKind: 'SMTP_IMAP', integrationMode: 'LOCAL_SANDBOX', accountName: 'Correo PQRS sintético', externalAccountId: `pqrs-${run}`,
      config: { smtp: { host: '127.0.0.1', port: GM.smtp, secure: false }, imap: { host: '127.0.0.1', port: GM.imap, secure: false },
        username: 'soporte@omni.test', fromAddress: 'soporte@omni.test', fromName: 'PQRS Sintético', mailbox: 'INBOX', messageIdDomain: 'omni.test' } });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    mailAccount = c.body.id;
    for (const purpose of ['SMTP_AUTH', 'IMAP_AUTH']) await request(http()).post(`/api/v1/channel-accounts/${mailAccount}/secret-refs`).set(auth).send({ purpose, ref: 'env://F1307_SMTP' });
    const act = await request(http()).post(`/api/v1/channel-accounts/${mailAccount}/activate`).set(auth);
    expect(act.status, JSON.stringify(act.body)).toBe(201);
    // Otras suites dejan cuentas de correo activas en la base compartida: la de esta prueba es la primera
    await q(`UPDATE channel.channel_accounts SET created_at = '2000-01-01' WHERE id = $1`, [mailAccount]);
    waAccount = await createGenericSandboxAccount(app, admin(), { channelType: 'WHATSAPP', secretEnv: `F1307_WA_${run}`, secret: 'secreto-sintetico', label: 'f1307' });
    poller = new EmailPoller(db, quiet, new ClamdScanner('127.0.0.1', Number(process.env.CLAMAV_TEST_PORT ?? 3310), 20_000));
    await poller.pollAccount(TENANT, mailAccount);
  }, 120_000);

  afterAll(async () => {
    if (db) await q(`UPDATE channel.channel_accounts SET status = 'PAUSED' WHERE id = ANY($1::uuid[])`, [[mailAccount, waAccount].filter(Boolean)]);
    await db?.close();
    await app?.close();
  });

  it('CR-01: proponer no envía; aprueba otra persona; llega al correo y la primera respuesta cuenta al aceptarse el envío', async () => {
    const c = await contact();
    const k = await newCase(c.id);
    const prop = await propose(k.id);
    expect(prop.status, JSON.stringify(prop.body)).toBe(201);
    expect(prop.body.contentSha256).toBe(sha(TEXT.subject, TEXT.body));
    expect(await deliveriesOf(k.id)).toHaveLength(0);

    const self = await approve(k.id, prop.body.id, 'sup');
    expect([self.status, self.body.code]).toEqual([403, 'CASE_RESPONSE_SAME_PERSON']);
    const other = await as('sup2').post(`/api/v1/cases/${k.id}/responses/${prop.body.id}/approve`, { contentSha256: 'a'.repeat(64) });
    expect(other.status).toBe(409); // aprobó un texto distinto del que tiene la respuesta

    const ok = await approve(k.id, prop.body.id);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.deliveryStatus).toBe('QUEUED');
    expect((await view(k.id)).sends[0]).toMatchObject({ delivery_status: 'QUEUED', channel_type: 'EMAIL', recipient: `p***@externo.test` });
    expect((await first(k.id)).at).toBeNull(); // en cola no cumple el plazo

    await worker.runOnce();
    const v = await view(k.id);
    expect(v.sends[0].delivery_status).toBe('SENT');
    const f = await first(k.id);
    expect(f.at).not.toBeNull();
    if (f.sla_at) expect(f.sla_at).toEqual(f.at);
    const mails = await inbox(c.email);
    expect(mails).toHaveLength(1);
    expect(mails[0].subject).toBe(`[Radicado ${k.number}] ${TEXT.subject}`);
    expect(mails[0].text?.trim()).toBe(TEXT.body);
    // La conversación del envío no entra en colas ni en los KPI
    const [d] = await deliveriesOf(k.id);
    expect((await q(`SELECT status::text, data_origin, assigned_user_id, queue_id FROM conversation.conversations WHERE id = $1`, [d.conversation_id]))[0])
      .toEqual({ status: 'CLOSED', data_origin: 'CASE_OUTBOUND', assigned_user_id: null, queue_id: null });
    const audit = (await q(`SELECT action FROM audit.audit_events WHERE resource_id = $1 ORDER BY chain_sequence_no`, [prop.body.id])).map((a) => a.action);
    expect(audit).toEqual(['PQRS_RESPONSE_PROPOSED', 'PQRS_RESPONSE_APPROVED']);
    // El cliente contesta: abre una conversación nueva que sigue el reparto normal
    await nodemailer.createTransport({ host: '127.0.0.1', port: GM.smtp, secure: false }).sendMail({ from: c.email, to: 'soporte@omni.test', subject: mails[0].subject, inReplyTo: d.provider_message_id, messageId: `<r-${run}@externo.test>`, text: 'Gracias.' });
    await poller.pollAccount(TENANT, mailAccount);
    const back = await q(`SELECT status::text, data_origin FROM conversation.conversations WHERE contact_id = $1 AND id <> $2`, [c.id, d.conversation_id]);
    expect(back).toEqual([{ status: 'WAITING_HUMAN', data_origin: 'OPERATIONAL' }]);
  });

  it('CR-02: dobles clics y aprobaciones simultáneas producen una sola respuesta y un solo correo', async () => {
    const c = await contact();
    const k = await newCase(c.id);
    const props = await Promise.all(Array.from({ length: 5 }, () => propose(k.id)));
    expect(props.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
    const id = props.find((r) => r.status === 201)!.body.id;
    const oks = await Promise.all(Array.from({ length: 6 }, () => approve(k.id, id)));
    expect(oks.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409, 409]);
    const workers = [worker, new OutboundDeliveryWorker(db, quiet), new OutboundDeliveryWorker(db, quiet)];
    await Promise.all(workers.map((w) => w.runOnce()));
    expect(await deliveriesOf(k.id)).toHaveLength(1);
    expect(await inbox(c.email)).toHaveLength(1);
  });

  it('CR-03: usa el canal del caso si se puede; si no, el correo verificado, y lo dice', async () => {
    const c = await contact();
    const own = await newCase(c.id, await conversation(c.id, mailAccount, 'EMAIL'));
    const pv = await as('sup').post(`/api/v1/cases/${own.id}/responses/preview`, TEXT);
    expect(pv.body.chosen).toMatchObject({ route: 'CASE_CHANNEL', channelType: 'EMAIL' });
    expect(pv.body.message.subject).toContain(own.number);
    const wa = await newCase(c.id, await conversation(c.id, waAccount, 'WHATSAPP'));
    const pv2 = await as('sup').post(`/api/v1/cases/${wa.id}/responses/preview`, TEXT);
    expect(pv2.body).toMatchObject({ chosen: { route: 'VERIFIED_EMAIL', channelType: 'EMAIL' }, fallbackFrom: 'GENERIC_ADAPTER_INBOUND_ONLY' });
    for (const k of [own, wa]) expect(await view(k.id)).toBeUndefined(); // la vista previa no guarda
    // Una conversación de otro cliente nunca recibe la respuesta
    const stranger = await contact();
    const bad = await newCase(c.id, await conversation(stranger.id, mailAccount, 'EMAIL'));
    const pv3 = await as('sup').post(`/api/v1/cases/${bad.id}/responses/preview`, TEXT);
    expect(pv3.body).toMatchObject({ chosen: { route: 'VERIFIED_EMAIL' }, caseChannel: { usable: false, reason: 'CONVERSATION_OF_ANOTHER_CONTACT' } });
  });

  it('CR-04: cliente dado de baja del canal: no se envía ni se cambia de canal solo; una persona elige el otro medio', async () => {
    const c = await contact();
    const conv = await conversation(c.id, waAccount, 'WHATSAPP');
    await q(`INSERT INTO crm.consent_records (tenant_id, contact_id, consent_purpose, channel_type, status, legal_basis, policy_version, capture_source, evidence_ref, revoked_at)
             VALUES ($1, $2, 'WHATSAPP_MESSAGING', 'WHATSAPP', 'REVOKED', 'CONTACT_REQUEST', 'test-v1', 'CHANNEL_KEYWORD', 'test', now())`, [TENANT, c.id]);
    const k = await newCase(c.id, conv);
    const id = (await propose(k.id)).body.id;
    const ok = await approve(k.id, id);
    expect(ok.body).toMatchObject({ deliveryStatus: 'BLOCKED', reason: 'CONTACT_OPTED_OUT' });
    expect((await view(k.id)).sends[0]).toMatchObject({ delivery_status: 'BLOCKED', reason: 'CONTACT_OPTED_OUT' });
    expect(await q(`SELECT 1 FROM conversation.messages WHERE conversation_id = $1`, [conv])).toHaveLength(0);
    expect((await first(k.id)).at).toBeNull();
    const same = await retry(k.id, id);
    expect([same.status, same.body.code]).toEqual([409, 'CASE_RESPONSE_STILL_BLOCKED']);
    const mail = await retry(k.id, id, { route: 'VERIFIED_EMAIL' });
    expect(mail.status, JSON.stringify(mail.body)).toBe(201);
    await worker.runOnce();
    expect((await view(k.id)).sends.map((s: any) => [s.channel_type, s.delivery_status])).toEqual([['WHATSAPP', 'BLOCKED'], ['EMAIL', 'SENT']]);
    expect(await inbox(c.email)).toHaveLength(1);
  });

  it('CR-05: sin correo verificado queda bloqueada con motivo; al verificarlo se reintenta, una sola vez aunque se pulse varias', async () => {
    const c = await contact(false);
    const k = await newCase(c.id);
    const id = (await propose(k.id)).body.id;
    expect((await approve(k.id, id)).body).toMatchObject({ deliveryStatus: 'BLOCKED', reason: 'NO_VERIFIED_EMAIL' });
    expect((await retry(k.id, id)).status).toBe(409);
    await q(`UPDATE crm.contact_identities SET is_verified = true, verified_at = now() WHERE contact_id = $1`, [c.id]);
    const r = await Promise.all(Array.from({ length: 4 }, () => retry(k.id, id)));
    expect(r.map((x) => x.status).sort()).toEqual([201, 409, 409, 409]);
    await worker.runOnce();
    expect(await inbox(c.email)).toHaveLength(1);
  });

  it('CR-06: fallo del proveedor con motivo y reintento sobre la misma entrega; agotar reintentos también se ve', async () => {
    const c = await contact();
    const k = await newCase(c.id);
    const id = (await propose(k.id)).body.id;
    await approve(k.id, id);
    await failing({ code: 'SMTP_550', retryable: false }).runOnce();
    expect((await view(k.id)).sends[0]).toMatchObject({ delivery_status: 'FAILED', reason: 'SMTP_550' });
    expect((await first(k.id)).at).toBeNull();
    const before = await deliveriesOf(k.id);
    // El reintento genérico de canales no toca las respuestas de casos (evitaría el control de duplicados)
    const generic = await request(http()).post(`/api/v1/channel-deliveries/${before[0].id}/retry`).set(bearer(admin())).send({});
    expect(generic.status).toBe(409);
    expect((await retry(k.id, id)).body.deliveryStatus).toBe('QUEUED');
    await q(`UPDATE channel.outbound_deliveries SET max_attempts = attempts + 1 WHERE id = $1`, [before[0].id]);
    await failing({ code: 'PROVIDER_UNAVAILABLE', retryable: true }).runOnce();
    expect((await view(k.id)).sends[0]).toMatchObject({ delivery_status: 'FAILED', reason: 'RETRIES_EXHAUSTED PROVIDER_UNAVAILABLE' });
    await retry(k.id, id);
    await worker.runOnce();
    const after = await deliveriesOf(k.id);
    expect(after.map((d) => [d.id, d.status])).toEqual([[before[0].id, 'SENT']]);
    expect(await inbox(c.email)).toHaveLength(1);
    expect((await retry(k.id, id)).status).toBe(409); // enviada: no se reenvía
  });

  it('CR-07: resultado desconocido: no se reenvía a ciegas, hay que aceptar el riesgo de duplicar', async () => {
    const c = await contact();
    const k = await newCase(c.id);
    const id = (await propose(k.id)).body.id;
    await approve(k.id, id);
    const [d] = await deliveriesOf(k.id);
    // Simula que el proceso murió a mitad del envío
    await q(`UPDATE channel.outbound_deliveries SET status = 'SENDING', attempts = 1, locked_until = now() - interval '1 minute' WHERE id = $1`, [d.id]);
    await worker.runOnce();
    expect((await view(k.id)).sends[0]).toMatchObject({ delivery_status: 'UNCONFIRMED', reason: 'SEND_OUTCOME_UNKNOWN' });
    const no = await retry(k.id, id);
    expect([no.status, no.body.code]).toEqual([409, 'DUPLICATE_RISK']);
    expect((await retry(k.id, id, { acceptDuplicateRisk: true })).status).toBe(201);
    await worker.runOnce();
    expect((await view(k.id)).sends[0].delivery_status).toBe('SENT');
  });

  it('CR-08: rebote real (DSN) después de enviada: el caso pasa a fallida y la fecha de primera respuesta no se borra', async () => {
    const c = await contact();
    const k = await newCase(c.id);
    const id = (await propose(k.id)).body.id;
    await approve(k.id, id);
    await worker.runOnce();
    const at = (await first(k.id)).at;
    const [d] = await deliveriesOf(k.id);
    const dsn = ['From: MAILER-DAEMON@omni.test', 'To: soporte@omni.test', 'Subject: Undelivered', `Message-ID: <dsn-cr-${run}@omni.test>`, 'MIME-Version: 1.0',
      'Content-Type: multipart/report; report-type=delivery-status; boundary="b"', '', '--b', 'Content-Type: text/plain', '', 'No entregado.', '--b', 'Content-Type: message/delivery-status', '',
      'Reporting-MTA: dns; omni.test', '', `Final-Recipient: rfc822; ${c.email}`, 'Action: failed', 'Status: 5.1.1', '--b', 'Content-Type: text/rfc822-headers', '', `Message-ID: ${d.provider_message_id}`, '--b--', ''].join('\r\n');
    await nodemailer.createTransport({ host: '127.0.0.1', port: GM.smtp, secure: false }).sendMail({ envelope: { from: 'mailer-daemon@omni.test', to: 'soporte@omni.test' }, raw: dsn });
    expect((await poller.pollAccount(TENANT, mailAccount)).bounces).toBe(1);
    expect((await view(k.id)).sends[0]).toMatchObject({ delivery_status: 'FAILED', reason: 'BOUNCED' });
    expect((await first(k.id)).at).toEqual(at);
  });

  it('CR-09: plazo: enviada tarde no cumple; un caso que ya tenía primera respuesta no se recalcula', async () => {
    const late = await newCase((await contact()).id);
    const old = await newCase((await contact()).id);
    const has = (await q(`SELECT 1 FROM cases.sla_instances WHERE case_id = ANY($1::uuid[])`, [[late.id, old.id]])).length;
    expect(has).toBe(2);
    await q(`UPDATE cases.sla_instances SET first_response_due_at = now() - interval '1 hour' WHERE case_id = $1`, [late.id]);
    await q(`UPDATE cases.pqrs_cases SET first_responded_at = '2026-01-02T10:00:00Z' WHERE id = $1`, [old.id]);
    await q(`UPDATE cases.sla_instances SET first_response_at = '2026-01-02T10:00:00Z', first_response_met = true WHERE case_id = $1`, [old.id]);
    for (const k of [late, old]) await approve(k.id, (await propose(k.id)).body.id);
    await worker.runOnce();
    expect((await first(late.id)).met).toBe(false);
    const o = await first(old.id);
    expect([o.at.toISOString(), o.sla_at.toISOString(), o.met]).toEqual(['2026-01-02T10:00:00.000Z', '2026-01-02T10:00:00.000Z', true]);
  });

  it('CR-10: devolver y retirar no envían; el contenido es inmutable y nadie se aprueba a sí mismo ni por SQL', async () => {
    const k = await newCase((await contact()).id);
    const a = (await propose(k.id)).body.id;
    expect((await as('sup2').post(`/api/v1/cases/${k.id}/responses/${a}/return`, { note: 'no' })).status).toBe(400);
    expect((await as('sup2').post(`/api/v1/cases/${k.id}/responses/${a}/return`, { note: 'Falta citar la fecha del cobro' })).status).toBe(201);
    const b = (await propose(k.id)).body.id;
    expect((await as('sup2').post(`/api/v1/cases/${k.id}/responses/${b}/withdraw`)).status).toBe(403);
    expect((await as('sup').post(`/api/v1/cases/${k.id}/responses/${b}/withdraw`)).status).toBe(201);
    expect((await approve(k.id, b)).status).toBe(409);
    expect(await deliveriesOf(k.id)).toHaveLength(0);

    const d = (await propose(k.id)).body.id;
    const { DatabaseService } = await import('../src/database/database.service');
    const api = app.get(DatabaseService);
    const sql = (s: string, v: unknown[]) => api.withTenantTx({ tenantId: TENANT, actorId: p.sup.id, correlationId: 'test' }, (c) => c.query(s, v)).then(() => null, (e: { code?: string }) => e.code ?? 'ERR');
    expect(await sql(`UPDATE cases.case_responses SET body_text = 'otro' WHERE id = $1`, [d])).toBe('42501');
    expect(await sql(`UPDATE cases.case_responses SET status = 'APPROVED', reviewed_by_user_id = created_by_user_id, reviewed_at = now() WHERE id = $1`, [d])).toBe('23514');
    expect(await sql(`DELETE FROM cases.case_responses WHERE id = $1`, [d])).toBe('42501');
    // El estado de una respuesta enviada lo informa el sistema: no se registra a mano
    const ok = await approve(k.id, d);
    const manual = await as('sup').post(`/api/v1/cases/${k.id}/communications/${ok.body.communicationId}/delivery-events`, { status: 'DELIVERED' });
    expect(manual.status).toBe(409);
    expect((await first(k.id)).at).toBeNull();
    await worker.runOnce();
  });

  it('CR-11: otra organización y un asesor sin el caso reciben 404; el asesor asignado propone pero no aprueba', async () => {
    const k = await newCase((await contact()).id);
    for (const who of ['nova', 'agent']) {
      expect((await as(who).get(`/api/v1/cases/${k.id}/responses`)).status).toBe(404);
      expect((await propose(k.id, who)).status).toBe(404);
    }
    await as('sup').post(`/api/v1/cases/${k.id}/assign`, { assignedUserId: p.agent.id, reason: 'Prueba' });
    const r = await propose(k.id, 'agent');
    expect(r.status).toBe(201);
    expect((await approve(k.id, r.body.id, 'agent')).status).toBe(403);
    expect((await approve(k.id, r.body.id, 'nova')).status).toBe(404);
    expect(await q(`SELECT 1 FROM cases.case_responses WHERE id = $1`, [r.body.id], NOVA).catch((e) => e.code)).toBe('42501'); // el worker no lee respuestas
    expect((await propose(randomUUID())).status).toBe(404);
    expect((await approve(k.id, r.body.id, 'sup')).status).toBe(201);
    await worker.runOnce();
  });
});
