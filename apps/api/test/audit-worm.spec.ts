import { INestApplication } from '@nestjs/common';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID } from 'crypto';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AuditEventText, batchHash, canonicalJson, canonicalV1, canonicalV2, CheckpointPayload, eventsToJsonl,
  recomputeEventHash, sha256Hex, SignedEnvelope,
} from '../src/audit/canonical';
import { AuditCheckpointService } from '../src/audit/checkpoint-service';
import { runVerification } from '../src/audit/cli/verify';
import {
  LocalDevEvidenceStore, loadEvidenceStoreFromEnv, S3LikeClient, S3ObjectLockEvidenceStore, WormVerificationError,
} from '../src/audit/evidence-store';
import { verifyExportManifests } from '../src/audit/sources';
import { AuditConfigError, LocalFileSigner, loadSignerFromEnv, TrustedKey, verifySignature } from '../src/audit/signer';
import { verifyTenant } from '../src/audit/verify';
import { WorkerDb } from '../src/messaging/worker-db';
import { createConfiguredApp } from '../src/main';
import { adminTokens, loginFull } from './helpers/auth';

/**
 * Fase 3 — auditoría inmutable, checkpoints firmados y evidencias (GAP-M23-001 / R15).
 * Datos sintéticos. La clave de prueba es una FIXTURE determinista (no es de ningún entorno).
 * Las pruebas de alteración inducida (AUD-T*) modifican la base como superusuario: solo corren
 * con AUDIT_DESTRUCTIVE_TESTS=1 y TEST_DB_SUPERUSER_PASSWORD, contra una base desechable.
 */
const ACME = '11111111-1111-1111-1111-111111111111';
const ACME_ADMIN = '11111111-0001-0001-0001-000000000001';
const PG = {
  host: process.env.POSTGRES_HOST ?? 'localhost',
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB ?? 'omnicontact',
};
const pool = (user: string, password: string) => new Pool({ ...PG, user, password, max: 3 });
const silent = { log: () => undefined };
const opts = { checkpointIntervalMs: 60_000, maxEventsPerCheckpoint: 5_000, exportPollMs: 60_000, maxExportEvents: 100_000 };

// Clave de prueba determinista: Ed25519 a partir de una semilla fija (solo pruebas).
const FIXTURE_KEY_ID = 'dev-audit-test-fixture';
const seed = createHash('sha256').update('omnicontact-audit-test-fixture-not-for-production').digest();
const fixturePrivate = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
const fixturePublicPem = createPublicKey(fixturePrivate).export({ type: 'spki', format: 'pem' }).toString();

const work = mkdtempSync(join(tmpdir(), 'omnicontact-f3-'));
const keyFile = join(work, `${FIXTURE_KEY_ID}.private.pem`);
writeFileSync(keyFile, fixturePrivate.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
const trustedFile = join(work, `${FIXTURE_KEY_ID}.public.json`);
writeFileSync(trustedFile, JSON.stringify({ keyId: FIXTURE_KEY_ID, algorithm: 'Ed25519', publicKeyPem: fixturePublicPem }));
const trusted = new Map<string, TrustedKey>([[FIXTURE_KEY_ID, { keyId: FIXTURE_KEY_ID, algorithm: 'Ed25519', publicKeyPem: fixturePublicPem }]]);
const signer = new LocalFileSigner(FIXTURE_KEY_ID, keyFile);

// ---------------------------------------------------------------------------------------
// Construcción en memoria de una cadena sintética (para las pruebas unitarias del verificador)
function makeChain(tenantId: string, n: number): AuditEventText[] {
  const out: AuditEventText[] = [];
  let prev = 'GENESIS';
  for (let i = 1; i <= n; i += 1) {
    const e: AuditEventText = {
      tenant_id: tenantId, id: randomUUID(), chain_sequence_no: String(i), actor_type: 'SYSTEM', actor_id: null,
      action: 'PRUEBA_SINTETICA', resource_type: 'test', resource_id: `r-${i}`, before_redacted: null,
      after_redacted: `{"n": ${i}}`, reason: 'motivo sintético', ip_address: '10.0.0.1/32', user_agent: 'agente-prueba',
      correlation_id: `corr-${i}`, trace_id: null, data_classification: 'CONFIDENTIAL',
      occurred_at: `2026-12-06T10:00:0${i % 10}.000001Z`, created_at: `2026-12-06T10:00:0${i % 10}.000001Z`,
      prev_event_hash: prev, event_hash: '', hash_version: '2',
    };
    e.event_hash = sha256Hex(canonicalV2(e));
    prev = e.event_hash;
    out.push(e);
  }
  return out;
}

async function signCheckpoint(tenantId: string, events: AuditEventText[], from: number, to: number, prevPayload: string | null, s = signer): Promise<SignedEnvelope> {
  const range = events.filter((e) => Number(e.chain_sequence_no) >= from && Number(e.chain_sequence_no) <= to);
  const payload: CheckpointPayload = {
    v: 1, type: 'omnicontact.audit.checkpoint', checkpointId: randomUUID(), tenantId, fromSeq: from, toSeq: to,
    eventCount: range.length, headEventHash: range[range.length - 1].event_hash, batchHash: batchHash(range.map((e) => e.event_hash)),
    batchObject: `tenants/${tenantId}/batches/${from}-${to}.jsonl`, batchSha256: sha256Hex(eventsToJsonl(range)),
    prevCheckpointHash: prevPayload ? sha256Hex(prevPayload) : 'GENESIS', hashVersions: [2], createdAt: new Date().toISOString(),
    keyId: s.keyId, algorithm: s.algorithm, storageKind: 'DEV_LOCAL_NOT_WORM',
  };
  const text = canonicalJson(payload);
  return { format: 'omnicontact.audit.checkpoint/1', payload: text, signature: await s.sign(Buffer.from(text)), keyId: s.keyId, algorithm: s.algorithm };
}

const codes = (r: { findings: Array<{ code: string; severity: string }> }) => r.findings.filter((f) => f.severity === 'error').map((f) => f.code);

describe('Fase 3 — formato canónico, firma y verificador (unitarias, sin base)', () => {
  it('AUD-U1: el hash v2 cubre todos los campos; el v1 no cubre motivo, IP ni correlación (brecha original)', () => {
    const [e] = makeChain(ACME, 1);
    const changed = { ...e, reason: 'otro motivo' };
    expect(sha256Hex(canonicalV2(changed))).not.toBe(e.event_hash);
    expect(canonicalV1(changed)).toBe(canonicalV1(e)); // v1 no detecta este cambio: por eso v2
    expect(canonicalV2({ ...e, ip_address: null })).not.toBe(canonicalV2({ ...e, ip_address: '' })); // NULL ≠ vacío
    expect(recomputeEventHash(e)).toBe(e.event_hash);
    expect(recomputeEventHash({ ...e, hash_version: '9' })).toBeNull();
  });

  it('AUD-U2: firma Ed25519 y ECDSA P-256 verificables solo con la clave pública; cualquier cambio invalida', async () => {
    const data = Buffer.from('{"x":1}');
    const sig = await signer.sign(data);
    expect(verifySignature('Ed25519', fixturePublicPem, data, sig)).toBe(true);
    expect(verifySignature('Ed25519', fixturePublicPem, Buffer.from('{"x":2}'), sig)).toBe(false);
    const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(verifySignature('Ed25519', other, data, sig)).toBe(false);
    // P-256
    const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const ecFile = join(work, 'dev-audit-ec.pem');
    writeFileSync(ecFile, ec.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    const ecSigner = new LocalFileSigner('dev-audit-ec', ecFile);
    expect(ecSigner.algorithm).toBe('ECDSA_P256_SHA256');
    const ecSig = await ecSigner.sign(data);
    expect(verifySignature('ECDSA_P256_SHA256', ecSigner.publicKeyPem(), data, ecSig)).toBe(true);
    expect(verifySignature('Ed25519', ecSigner.publicKeyPem(), data, ecSig)).toBe(false); // algoritmo cruzado
  });

  it('AUD-U3: el verificador detecta alteración, eliminación, secuencia rota, rehash, firma inválida y clave no confiable', async () => {
    const t = randomUUID();
    const events = makeChain(t, 6);
    const cp1 = await signCheckpoint(t, events, 1, 4, null);
    const cp2 = await signCheckpoint(t, events, 5, 6, cp1.payload);
    const base = verifyTenant({ tenantId: t, events, checkpoints: [cp1, cp2], headSequence: 6 }, trusted);
    expect(base.ok).toBe(true);
    expect(base.checkpointsVerified).toBe(2);

    // Contenido alterado sin recalcular
    const altered = events.map((e) => (e.chain_sequence_no === '2' ? { ...e, reason: 'cambiado' } : e));
    expect(codes(verifyTenant({ tenantId: t, events: altered, checkpoints: [cp1, cp2] }, trusted))).toContain('HASH_MISMATCH');

    // Eliminación de un evento
    const deleted = events.filter((e) => e.chain_sequence_no !== '3');
    const del = codes(verifyTenant({ tenantId: t, events: deleted, checkpoints: [cp1, cp2] }, trusted));
    expect(del).toEqual(expect.arrayContaining(['EVENT_SEQUENCE_GAP', 'PREV_HASH_MISMATCH', 'CHECKPOINT_EVENTS_MISSING']));

    // Rehash completo (cadena internamente coherente): solo el checkpoint firmado lo delata
    const rehashed: AuditEventText[] = [];
    let prev = 'GENESIS';
    for (const e of events) {
      const x = { ...e, after_redacted: e.chain_sequence_no === '2' ? '{"alterado": true}' : e.after_redacted, prev_event_hash: prev };
      x.event_hash = sha256Hex(canonicalV2(x));
      prev = x.event_hash;
      rehashed.push(x);
    }
    const rh = codes(verifyTenant({ tenantId: t, events: rehashed, checkpoints: [cp1, cp2] }, trusted));
    expect(rh).toEqual(expect.arrayContaining(['CHECKPOINT_BATCH_MISMATCH', 'CHECKPOINT_HEAD_MISMATCH']));
    expect(rh).not.toContain('HASH_MISMATCH');

    // Firma alterada / clave no confiable / checkpoint eliminado / cola truncada
    const badSig = { ...cp1, signature: Buffer.from('x'.repeat(64)).toString('base64') };
    expect(codes(verifyTenant({ tenantId: t, events, checkpoints: [badSig, cp2] }, trusted))).toContain('SIGNATURE_INVALID');
    const atk = generateKeyPairSync('ed25519');
    const atkFile = join(work, 'dev-attacker.pem');
    writeFileSync(atkFile, atk.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    const forged = await signCheckpoint(t, rehashed, 1, 4, null, new LocalFileSigner('dev-attacker', atkFile));
    expect(codes(verifyTenant({ tenantId: t, events: rehashed, checkpoints: [forged] }, trusted))).toContain('UNTRUSTED_KEY');
    expect(codes(verifyTenant({ tenantId: t, events, checkpoints: [cp2] }, trusted))).toContain('CHECKPOINT_GAP');
    expect(codes(verifyTenant({ tenantId: t, events: events.slice(0, 5), checkpoints: [cp1], headSequence: 6 }, trusted))).toContain('TAIL_TRUNCATED');
    // Un checkpoint de otra organización no sirve
    expect(codes(verifyTenant({ tenantId: randomUUID(), events: [], checkpoints: [cp1] }, trusted))).toContain('CHECKPOINT_TENANT_MISMATCH');
  });

  it('AUD-U4 [MOCK S3]: el almacenamiento WORM falla si el bucket no tiene Object Lock o el proveedor no aplica la retención', async () => {
    // Cliente S3 SIMULADO (prueba aislada): no representa a ningún proveedor real.
    const mock = (lockEnabled: boolean, appliedMode: string | undefined): S3LikeClient => ({
      bucketObjectLockEnabled: async () => lockEnabled,
      putObject: async () => ({ versionId: 'v1' }),
      getObjectRetention: async () => ({ mode: appliedMode, retainUntil: new Date(Date.now() + 40 * 86_400_000) }),
      getObject: async () => Buffer.alloc(0),
      listKeys: async () => [],
    });
    const body = Buffer.from('x');
    await expect(new S3ObjectLockEvidenceStore(mock(false, 'COMPLIANCE'), { bucket: 'b', mode: 'COMPLIANCE', retentionDays: 30 })
      .put('tenants/x/a.json', body, 'application/json')).rejects.toBeInstanceOf(WormVerificationError);
    await expect(new S3ObjectLockEvidenceStore(mock(true, undefined), { bucket: 'b', mode: 'COMPLIANCE', retentionDays: 30 })
      .put('tenants/x/a.json', body, 'application/json')).rejects.toBeInstanceOf(WormVerificationError);
    await expect(new S3ObjectLockEvidenceStore(mock(true, 'GOVERNANCE'), { bucket: 'b', mode: 'COMPLIANCE', retentionDays: 30 })
      .put('tenants/x/a.json', body, 'application/json')).rejects.toBeInstanceOf(WormVerificationError);
    const ok = await new S3ObjectLockEvidenceStore(mock(true, 'COMPLIANCE'), { bucket: 'b', mode: 'COMPLIANCE', retentionDays: 30 })
      .put('tenants/x/a.json', body, 'application/json');
    expect(ok.retention.mode).toBe('COMPLIANCE');
    expect(() => new S3ObjectLockEvidenceStore(mock(true, 'COMPLIANCE'), { bucket: 'b', mode: 'COMPLIANCE', retentionDays: 0 })).toThrow(AuditConfigError);
  });

  it('AUD-U5: producción falla cerrada (sin clave en archivo, sin carpeta local, sin plazo WORM por defecto)', async () => {
    expect(() => loadSignerFromEnv({ NODE_ENV: 'production' })).toThrow(/KMS/);
    expect(() => loadSignerFromEnv({ NODE_ENV: 'production', AUDIT_SIGNER: 'dev-file' })).toThrow(/solo para desarrollo/);
    await expect(loadEvidenceStoreFromEnv({ NODE_ENV: 'production', AUDIT_EVIDENCE_STORE: 'dev-local', AUDIT_EVIDENCE_DIR: work })).rejects.toThrow(/no es WORM/);
    await expect(loadEvidenceStoreFromEnv({ NODE_ENV: 'production', AUDIT_S3_BUCKET: 'b', AUDIT_S3_REGION: 'r' })).rejects.toThrow(/AUDIT_WORM_MODE/);
    await expect(loadEvidenceStoreFromEnv({ NODE_ENV: 'production', AUDIT_S3_BUCKET: 'b', AUDIT_S3_REGION: 'r', AUDIT_WORM_MODE: 'COMPLIANCE' }))
      .rejects.toThrow(/AUDIT_WORM_RETENTION_DAYS/);
    await expect(loadEvidenceStoreFromEnv({ AUDIT_EVIDENCE_DIR: join(__dirname, 'evidencias') })).rejects.toThrow(/fuera del repositorio/);
    // Clave legible por otros usuarios o id sin prefijo dev-
    const loose = join(work, 'dev-loose.pem');
    writeFileSync(loose, readFileSync(keyFile), { mode: 0o600 });
    chmodSync(loose, 0o644);
    expect(() => new LocalFileSigner('dev-loose', loose)).toThrow(/chmod 600/);
    expect(() => new LocalFileSigner('prod-key', keyFile)).toThrow(/dev-/);
  });

  it('AUD-U6: la carpeta de desarrollo no sobrescribe ni permite salir de su raíz', async () => {
    const store = new LocalDevEvidenceStore(join(work, 'store-u6'));
    await store.put('tenants/t/a.json', Buffer.from('1'), 'application/json');
    await expect(store.put('tenants/t/a.json', Buffer.from('2'), 'application/json')).rejects.toThrow();
    expect((await store.get('tenants/t/a.json')).toString()).toBe('1');
    await expect(store.put('../fuera.json', Buffer.from('x'), 'application/json')).rejects.toThrow(/inválida/);
    expect(store.uriFor('tenants/t/a.json')).toMatch(/^dev-local-not-worm:\/\//);
  });
});

describe('Fase 3 — base de datos: append-only por privilegios y reglas de gobierno', () => {
  const app = pool(process.env.OMNICONTACT_APP_USER ?? 'omnicontact_app_user', process.env.OMNICONTACT_APP_PASSWORD ?? '');
  const worker = pool(process.env.OMNICONTACT_WORKER_USER ?? 'omnicontact_worker_user', process.env.OMNICONTACT_WORKER_PASSWORD ?? '');

  afterAll(async () => {
    await app.end();
    await worker.end();
  });

  async function inTenant<T>(p: Pool, actor: string | null, sql: string, params: unknown[] = []): Promise<{ ok: boolean; code?: string; rows?: T[] }> {
    const c = await p.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT platform.set_tenant_context($1, $2, $3)', [ACME, actor, 'f3-test']);
      const r = await c.query(sql, params);
      await c.query('COMMIT');
      return { ok: true, rows: r.rows as T[] };
    } catch (err) {
      await c.query('ROLLBACK').catch(() => undefined);
      return { ok: false, code: (err as { code?: string }).code };
    } finally {
      c.release();
    }
  }

  it('AUD-01: API y worker no pueden modificar, borrar ni truncar la auditoría ni la cabeza de la cadena', async () => {
    for (const p of [app, worker]) {
      for (const sql of [
        `UPDATE audit.audit_events SET reason = 'x' WHERE chain_sequence_no = 1`,
        `DELETE FROM audit.audit_events WHERE chain_sequence_no = 1`,
        `TRUNCATE audit.audit_events`,
        `UPDATE audit.tenant_hash_chain_heads SET last_sequence_no = 0`,
        `DELETE FROM audit.tenant_hash_chain_heads`,
        `UPDATE audit.audit_hash_checkpoints SET kms_signature = 'x'`,
        `DELETE FROM audit.audit_hash_checkpoints`,
        `DELETE FROM audit.legal_holds`,
        `DELETE FROM audit.retention_policies`,
        `DELETE FROM audit.deletion_jobs`,
        `DELETE FROM audit.audit_export_jobs`,
      ]) {
        const r = await inTenant(p, null, sql);
        expect(r.ok, sql).toBe(false);
        expect(r.code, sql).toBe('42501');
      }
    }
    // La API tampoco registra checkpoints (solo el worker, validado por trigger)
    const ins = await inTenant(app, null,
      `INSERT INTO audit.audit_hash_checkpoints (tenant_id, from_sequence_no, to_sequence_no, event_count, head_event_hash, merkle_or_batch_hash)
       VALUES ($1, 1, 1, 1, 'a', 'b')`, [ACME]);
    expect(ins.code).toBe('42501');
  });

  it('AUD-02: los eventos nuevos usan hash v2 y la cadena la fija el trigger (ignora valores enviados por la aplicación)', async () => {
    const r = await inTenant<{ chain_sequence_no: string; hash_version: number; event_hash: string; prev_event_hash: string }>(app, ACME_ADMIN,
      `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, chain_sequence_no,
                                       prev_event_hash, event_hash, hash_version, reason)
       VALUES ($1, 'USER', $2, 'PRUEBA_F3', 'test', 'aud-02', 999999, 'falso', 'falso', 1, 'motivo sintético')
       RETURNING chain_sequence_no::text, hash_version, event_hash, prev_event_hash`, [ACME, ACME_ADMIN]);
    expect(r.ok).toBe(true);
    const row = r.rows![0];
    expect(row.hash_version).toBe(2);
    expect(row.event_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.prev_event_hash).not.toBe('falso');
    expect(Number(row.chain_sequence_no)).not.toBe(999999);
    const v = await inTenant<{ is_valid: boolean }>(app, null, `SELECT is_valid FROM audit.verify_hash_chain($1)`, [ACME]);
    expect(v.rows![0].is_valid).toBe(true);
  });

  it('AUD-03: la base rechaza checkpoints sin firma, con hueco o que no coinciden con los eventos', async () => {
    const head = await inTenant<{ n: string }>(worker, null, `SELECT last_sequence_no::text AS n FROM audit.tenant_hash_chain_heads`);
    const last = await inTenant<{ to: string | null }>(worker, null,
      `SELECT max(to_sequence_no)::text AS to FROM audit.audit_hash_checkpoints WHERE integrity_status = 'SIGNED'`);
    const from = Number(last.rows![0].to ?? 0) + 1;
    const to = Number(head.rows![0].n);
    const unsigned = await inTenant(worker, null,
      `INSERT INTO audit.audit_hash_checkpoints (tenant_id, from_sequence_no, to_sequence_no, event_count, head_event_hash, merkle_or_batch_hash, integrity_status)
       VALUES ($1, $2, $3, $4, 'a', 'b', 'LEGACY_UNSIGNED')`, [ACME, from, to, to - from + 1]);
    expect(unsigned.ok).toBe(false);
    const payload = canonicalJson({ v: 1, type: 'omnicontact.audit.checkpoint', checkpointId: randomUUID(), tenantId: ACME, fromSeq: from + 1, toSeq: to });
    const gap = await inTenant(worker, null,
      `INSERT INTO audit.audit_hash_checkpoints (tenant_id, from_sequence_no, to_sequence_no, event_count, head_event_hash, merkle_or_batch_hash,
         kms_signature, signing_key_id, worm_storage_uri, checkpoint_version, signature_algorithm, signed_payload, prev_checkpoint_hash,
         storage_kind, batch_object_uri, batch_object_sha256)
       VALUES ($1, $2, $3, 1, 'a', 'b', 'sig', 'dev-x', 'u', 1, 'Ed25519', $4, 'GENESIS', 'DEV_LOCAL_NOT_WORM', 'u', $5)`,
      [ACME, from + 1, to, payload, 'a'.repeat(64)]);
    expect(gap.ok).toBe(false);
    expect(gap.code).toBe('23514');
  });

  it('AUD-04: retención con cuatro ojos y disposición solo con política APROBADA y sin legal hold', async () => {
    const jur = `T-${randomUUID().slice(0, 6).toUpperCase()}`;
    const proposer = ACME_ADMIN;
    const approver = '11111111-0001-0001-0001-000000000002';
    const draft = await inTenant<{ id: string }>(app, proposer,
      `INSERT INTO audit.retention_policies (tenant_id, data_category, jurisdiction, retention_days, disposition_action, legal_basis, purpose)
       VALUES ($1, 'EXPORTS_TEMP', $2, 7, 'HARD_DELETE', 'Base sintética de prueba', 'Prueba de gobierno') RETURNING id`, [ACME, jur]);
    expect(draft.ok).toBe(true);
    const id = draft.rows![0].id;
    // Nace como borrador aunque se intente aprobar al insertar
    const direct = await inTenant(app, proposer,
      `INSERT INTO audit.retention_policies (tenant_id, data_category, jurisdiction, retention_days, disposition_action, legal_basis, approval_status, approved_by_legal_user_id, approved_at)
       VALUES ($1, 'EXPORTS_TEMP', $2, 7, 'HARD_DELETE', 'x', 'APPROVED', $3, now())`, [ACME, `${jur}X`, approver]);
    expect(direct.ok).toBe(false);
    // Quien propone no aprueba
    const self = await inTenant(app, proposer,
      `UPDATE audit.retention_policies SET approval_status = 'APPROVED', approved_by_legal_user_id = $2, approval_reference = 'LEG-1' WHERE id = $1`, [id, proposer]);
    expect(self.ok).toBe(false);
    // Aprobar a nombre de otra persona tampoco
    const onBehalf = await inTenant(app, proposer,
      `UPDATE audit.retention_policies SET approval_status = 'APPROVED', approved_by_legal_user_id = $2, approval_reference = 'LEG-1' WHERE id = $1`, [id, approver]);
    expect(onBehalf.ok).toBe(false);
    // Disposición con política aún en borrador: bloqueada
    const early = await inTenant(app, approver,
      `INSERT INTO audit.deletion_jobs (tenant_id, retention_policy_id, data_category, target_resource_type, target_resource_id, disposition_action, status)
       VALUES ($1, $2, 'EXPORTS_TEMP', 'TEMP_EXPORT', $3, 'HARD_DELETE', 'IN_PROGRESS')`, [ACME, id, `tmp-${jur}`]);
    expect(early.ok).toBe(false);
    // Otra persona aprueba
    const ok = await inTenant(app, approver,
      `UPDATE audit.retention_policies SET approval_status = 'APPROVED', approved_by_legal_user_id = $2, approval_reference = 'LEG-SINTETICO-1' WHERE id = $1
       RETURNING approval_status, approved_at IS NOT NULL AS stamped`, [id, approver]);
    expect(ok.ok).toBe(true);
    // Aprobada: ya no se edita, solo se retira
    const edit = await inTenant(app, approver, `UPDATE audit.retention_policies SET retention_days = 1 WHERE id = $1`, [id]);
    expect(edit.ok).toBe(false);
    // Disposición con política aprobada: permitida, y COMPLETED exige evidencia con hash
    const job = await inTenant<{ id: string }>(app, approver,
      `INSERT INTO audit.deletion_jobs (tenant_id, retention_policy_id, data_category, target_resource_type, target_resource_id, disposition_action, status)
       VALUES ($1, $2, 'EXPORTS_TEMP', 'TEMP_EXPORT', $3, 'HARD_DELETE', 'IN_PROGRESS') RETURNING id`, [ACME, id, `tmp-${jur}`]);
    expect(job.ok).toBe(true);
    const noEvidence = await inTenant(app, approver, `UPDATE audit.deletion_jobs SET status = 'COMPLETED' WHERE id = $1`, [job.rows![0].id]);
    expect(noEvidence.ok).toBe(false);
    const done = await inTenant<{ evidence_status: string }>(app, approver,
      `UPDATE audit.deletion_jobs SET status = 'COMPLETED', disposition_certificate_uri = 'dev-local-not-worm://cert', disposition_evidence_sha256 = $2
        WHERE id = $1 RETURNING evidence_status`, [job.rows![0].id, 'b'.repeat(64)]);
    expect(done.rows![0].evidence_status).toBe('RECORDED');
    // Legal hold sobre el recurso: bloquea; no se borra; solo se libera
    const hold = await inTenant<{ id: string }>(app, approver,
      `INSERT INTO audit.legal_holds (tenant_id, hold_code, scope_type, target_resource_id, legal_matter_ref, reason, placed_by_user_id)
       VALUES ($1, $2, 'CONVERSATION', $3, 'EXP-SINT', 'Prueba sintética', $4) RETURNING id`, [ACME, `LH-${jur}`, `tmp2-${jur}`, approver]);
    const blocked = await inTenant(app, approver,
      `INSERT INTO audit.deletion_jobs (tenant_id, retention_policy_id, data_category, target_resource_type, target_resource_id, disposition_action, status)
       VALUES ($1, $2, 'EXPORTS_TEMP', 'TEMP_EXPORT', $3, 'HARD_DELETE', 'IN_PROGRESS')`, [ACME, id, `tmp2-${jur}`]);
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe('P0001');
    const tamper = await inTenant(app, approver, `UPDATE audit.legal_holds SET reason = 'otra' WHERE id = $1`, [hold.rows![0].id]);
    expect(tamper.ok).toBe(false);
    const release = await inTenant(app, approver,
      `UPDATE audit.legal_holds SET is_active = false, released_by_user_id = $2 WHERE id = $1 RETURNING released_at`, [hold.rows![0].id, approver]);
    expect(release.ok).toBe(true);
    // Todo quedó en la auditoría (trigger), con el actor correcto
    const trail = await inTenant<{ action: string }>(app, null,
      `SELECT action FROM audit.audit_events WHERE resource_id = ANY($1::text[]) ORDER BY chain_sequence_no`,
      [[id, job.rows![0].id, hold.rows![0].id]]);
    expect(trail.rows!.map((r) => r.action)).toEqual(expect.arrayContaining([
      'RETENTION_POLICY_PROPOSED', 'RETENTION_POLICY_APPROVED', 'DELETION_JOB_IN_PROGRESS', 'DELETION_JOB_COMPLETED',
      'LEGAL_HOLD_PLACED', 'LEGAL_HOLD_RELEASED',
    ]));
  });
});

describe('Fase 3 — checkpoints firmados, exportación y API (worker real, base real)', () => {
  let app: INestApplication;
  let tokens: Record<string, string> = {};
  const db = new WorkerDb();
  const store = new LocalDevEvidenceStore(join(work, 'evidence'));
  const svc = new AuditCheckpointService(db, signer, store, silent, opts);
  const auditor = pool(process.env.OMNICONTACT_AUDITOR_USER ?? 'omnicontact_auditor_user', process.env.OMNICONTACT_AUDITOR_PASSWORD ?? '');

  beforeAll(async () => {
    app = await createConfiguredApp();
    await app.init();
    const s = app.getHttpServer();
    tokens = {
      auditor: await loginFull(s, 'auditor@acmefin.co', 'acme-fin-co'),
      security: await loginFull(s, 'seguridad@acmefin.co', 'acme-fin-co'),
      agent: await loginFull(s, 'agente1@acmefin.co', 'acme-fin-co'),
    };
    await svc.ensureSigningKey();
  });

  afterAll(async () => {
    await app?.close();
    await db.close();
    await auditor.end();
  });

  const api = (token: string) => ({
    get: (url: string) => request(app.getHttpServer()).get(url).set('Authorization', `Bearer ${token}`),
    post: (url: string, body?: object) => request(app.getHttpServer()).post(url).set('Authorization', `Bearer ${token}`).send(body ?? {}),
  });

  it('AUD-05: el worker ancla los eventos con checkpoints firmados y el verificador independiente los valida con la clave pública', async () => {
    while (await svc.checkpointTenant(ACME)) { /* hasta la cabeza */ }
    const report = await runVerification({ source: 'db', store: null, trustedKeysPath: trustedFile, tenant: ACME, pool: auditor });
    const t = report.tenants[0];
    expect(t.findings.filter((f) => f.severity === 'error')).toEqual([]);
    expect(t.ok).toBe(true);
    expect(t.checkpointsVerified).toBeGreaterThan(0);
    expect(t.unanchoredEvents).toBe(0);
    // El objeto del checkpoint quedó en el almacenamiento con la misma firma que la base
    const keys = await store.list(`tenants/${ACME}/checkpoints`);
    expect(keys.length).toBeGreaterThan(0);
    const env = JSON.parse((await store.get(keys[keys.length - 1])).toString()) as SignedEnvelope;
    expect(verifySignature(env.algorithm, fixturePublicPem, Buffer.from(env.payload), env.signature)).toBe(true);
  });

  it('AUD-06: lectura de evidencias solo para auditoría (y queda auditada); el asesor recibe 403', async () => {
    const res = await api(tokens.auditor).get('/api/v1/audit/checkpoints?limit=5');
    expect(res.status).toBe(200);
    expect(res.body.signedCount).toBeGreaterThan(0);
    expect(res.body.storageNotice).toMatch(/no es WORM/);
    expect(res.body.items[0].integrity_status).toBe('SIGNED');
    expect((await api(tokens.agent).get('/api/v1/audit/checkpoints')).status).toBe(403);
    expect((await api(tokens.agent).post('/api/v1/audit/exports', {})).status).toBe(403);
    const ev = await api(tokens.auditor).get('/api/v1/audit/events?limit=10');
    expect(ev.body.events.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(['AUDIT_CHECKPOINTS_LISTED', 'AUDIT_EVENTS_LISTED']));
  });

  it('AUD-07: exportación bajo demanda con motivo: el worker la firma y el auditor la verifica fuera de la base', async () => {
    expect((await api(tokens.auditor).post('/api/v1/audit/exports', { fromTimestamp: '2026-01-01T00:00:00Z', toTimestamp: '2027-01-01T00:00:00Z' })).status).toBe(400);
    const req = await api(tokens.auditor).post('/api/v1/audit/exports', {
      fromTimestamp: '2026-01-01T00:00:00Z', toTimestamp: new Date(Date.now() + 60_000).toISOString(), reason: 'Revisión trimestral sintética',
    });
    expect(req.status).toBe(201);
    expect(req.body.status).toBe('QUEUED');
    expect(await svc.processExports()).toBeGreaterThan(0);
    const list = await api(tokens.auditor).get('/api/v1/audit/exports?limit=20');
    const job = list.body.items.find((j: { id: string }) => j.id === req.body.id);
    expect(job.status).toBe('COMPLETED');
    expect(job.integrity_status).toBe('SIGNED');
    expect(job.storage_kind).toBe('DEV_LOCAL_NOT_WORM');
    expect(job.retention_mode).toBe('NONE_DEV');
    const exp = await verifyExportManifests(store, ACME, trusted);
    expect(exp.checked).toBeGreaterThan(0);
    expect(exp.findings).toEqual([]);
  });

  it('AUD-08: lecturas sensibles auditadas (ficha 360) sin copiar el contenido leído', async () => {
    const reader = adminTokens().acmeAdmin;
    const list = await api(reader).get('/api/v1/contacts?limit=1');
    expect(list.status).toBe(200);
    const first = (list.body.items ?? list.body.data ?? list.body)[0];
    const id = first?.contact_id ?? first?.id;
    expect(id).toBeTruthy();
    expect((await api(reader).get(`/api/v1/contacts/${id}`)).status).toBe(200);
    const c = await auditor.connect();
    try {
      await c.query('BEGIN READ ONLY');
      await c.query('SELECT platform.set_tenant_context($1, NULL, NULL)', [ACME]);
      const r = await c.query(`SELECT after_redacted::text AS a FROM audit.audit_events WHERE action = 'CONTACT_360_VIEWED' AND resource_id = $1
                               ORDER BY chain_sequence_no DESC LIMIT 1`, [id]);
      await c.query('COMMIT');
      expect(r.rows[0]).toBeTruthy();
      expect(r.rows[0].a).toBe('{}');
    } finally {
      c.release();
    }
  });

  it('AUD-09: retención por API — borrador con MFA; quien propone no aprueba (409); legal hold se coloca y se libera', async () => {
    const jur = `CO-${randomUUID().replace(/[^0-9a-f]/g, '').slice(0, 3).toUpperCase()}`;
    const draft = await api(tokens.security).post('/api/v1/audit/retention-policies', {
      dataCategory: 'EXPORTS_TEMP', jurisdiction: jur, retentionDays: 7, dispositionAction: 'HARD_DELETE',
      legalBasis: 'Base sintética de prueba', purpose: 'Validar el flujo de aprobación', reason: 'Prueba sintética de gobierno',
    });
    expect(draft.status).toBe(201);
    expect(draft.body.approval_status).toBe('DRAFT');
    const self = await api(tokens.security).post(`/api/v1/audit/retention-policies/${draft.body.id}/approve`, {
      approvalReference: 'LEG-SINT-1', reason: 'Intento de autoaprobación',
    });
    expect(self.status).toBe(409);
    expect((await api(tokens.auditor).post('/api/v1/audit/retention-policies', {})).status).toBe(403);
    const hold = await api(tokens.security).post('/api/v1/audit/legal-holds', {
      holdCode: `LH-${jur}`, scopeType: 'DATA_CATEGORY', dataCategory: 'EXPORTS_TEMP', legalMatterRef: 'EXP-SINT-1', reason: 'Retención sintética de prueba',
    });
    expect(hold.status).toBe(201);
    const rel = await api(tokens.security).post(`/api/v1/audit/legal-holds/${hold.body.id}/release`, { reason: 'Fin de la prueba sintética' });
    expect(rel.status).toBe(201);
    expect((await api(tokens.security).post(`/api/v1/audit/legal-holds/${hold.body.id}/release`, { reason: 'Segunda liberación sintética' })).status).toBe(404);
    const policies = await api(tokens.auditor).get('/api/v1/audit/retention-policies');
    expect(policies.body.items.some((p: { approval_status: string }) => p.approval_status === 'SYNTHETIC_PENDING_LEGAL')).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------
// Alteración inducida (superusuario, base desechable). Cada prueba usa su propia organización sintética.
const destructive = process.env.AUDIT_DESTRUCTIVE_TESTS === '1' && Boolean(process.env.TEST_DB_SUPERUSER_PASSWORD);

describe.skipIf(!destructive)('Fase 3 — alteración inducida en base desechable (AUD-T*)', () => {
  const su = pool(process.env.TEST_DB_SUPERUSER ?? 'postgres', process.env.TEST_DB_SUPERUSER_PASSWORD ?? '');
  const app = pool(process.env.OMNICONTACT_APP_USER ?? 'omnicontact_app_user', process.env.OMNICONTACT_APP_PASSWORD ?? '');
  const auditor = pool(process.env.OMNICONTACT_AUDITOR_USER ?? 'omnicontact_auditor_user', process.env.OMNICONTACT_AUDITOR_PASSWORD ?? '');
  const db = new WorkerDb();
  const store = new LocalDevEvidenceStore(join(work, 'evidence-tamper'));
  const svc = new AuditCheckpointService(db, signer, store, silent, opts);

  beforeAll(async () => {
    const port = Number(process.env.POSTGRES_PORT ?? 5432);
    if (port === 5432 && process.env.AUDIT_DESTRUCTIVE_ALLOW_5432 !== '1') throw new Error('Las pruebas AUD-T* solo corren contra la base desechable (puerto distinto de 5432)');
    await svc.ensureSigningKey();
  });
  afterAll(async () => {
    await su.end();
    await app.end();
    await auditor.end();
    await db.close();
  });

  async function syntheticTenant(events = 5, checkpoint = true): Promise<string> {
    const id = randomUUID();
    const slug = `audit-test-${id.slice(0, 8)}`;
    await su.query(`INSERT INTO platform.tenants (id, slug, legal_name, display_name, status) VALUES ($1, $2, 'Organización sintética de prueba', 'Prueba F3', 'TRIAL')`, [id, slug]);
    const c = await app.connect();
    try {
      for (let i = 1; i <= events; i += 1) {
        await c.query('BEGIN');
        await c.query('SELECT platform.set_tenant_context($1, NULL, $2)', [id, `t-${i}`]);
        await c.query(`INSERT INTO audit.audit_events (tenant_id, actor_type, action, resource_type, resource_id, after_redacted, reason)
                       VALUES ($1, 'SYSTEM', 'PRUEBA_SINTETICA', 'test', $2, $3::jsonb, 'motivo sintético')`, [id, `r-${i}`, JSON.stringify({ n: i })]);
        await c.query('COMMIT');
      }
    } finally {
      c.release();
    }
    if (checkpoint) expect(await svc.checkpointTenant(id)).toBeTruthy();
    return id;
  }

  const verify = (tenant: string, source: 'db' | 'store' | 'both' = 'both') =>
    runVerification({ source, store, trustedKeysPath: trustedFile, tenant, pool: auditor });
  const allCodes = (r: Awaited<ReturnType<typeof verify>>) =>
    r.tenants.flatMap((t) => [...t.findings, ...t.crossCheck]).filter((f) => f.severity === 'error').map((f) => f.code);

  async function asSuperuser(sql: string, params: unknown[] = []): Promise<void> {
    const c = await su.connect();
    try {
      await c.query('BEGIN');
      await c.query('ALTER TABLE audit.audit_events DISABLE TRIGGER trg_audit_events_no_mutation');
      await c.query('ALTER TABLE audit.audit_hash_checkpoints DISABLE TRIGGER trg_audit_checkpoints_no_mutation');
      await c.query(sql, params);
      await c.query('ALTER TABLE audit.audit_events ENABLE TRIGGER trg_audit_events_no_mutation');
      await c.query('ALTER TABLE audit.audit_hash_checkpoints ENABLE TRIGGER trg_audit_checkpoints_no_mutation');
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }

  const dbChainValid = async (tenant: string) =>
    (await su.query<{ is_valid: boolean }>('SELECT is_valid FROM audit.verify_hash_chain($1)', [tenant])).rows[0].is_valid;

  it('AUD-T0: línea base — base y almacenamiento coinciden y la firma es válida', async () => {
    const t = await syntheticTenant();
    const r = await verify(t);
    expect(allCodes(r)).toEqual([]);
    expect(r.tenants[0].checkpointsVerified).toBe(1);
    expect(r.tenants[0].lastAnchoredSequence).toBe(5);
  });

  it('AUD-T1: cambiar el motivo de un evento (campo que v1 no cubría) se detecta', async () => {
    const t = await syntheticTenant();
    await asSuperuser(`UPDATE audit.audit_events SET reason = 'motivo cambiado' WHERE tenant_id = $1 AND chain_sequence_no = 2`, [t]);
    expect(await dbChainValid(t)).toBe(false);
    expect(allCodes(await verify(t))).toContain('HASH_MISMATCH');
  });

  it('AUD-T2: reescritura completa de la cadena — la verificación interna de la base NO lo ve; el checkpoint firmado sí', async () => {
    const t = await syntheticTenant();
    await asSuperuser(`
      DO $$
      DECLARE r RECORD; v_prev TEXT;
      BEGIN
        UPDATE audit.audit_events SET after_redacted = '{"alterado": true}' WHERE tenant_id = '${t}' AND chain_sequence_no = 2;
        SELECT event_hash INTO v_prev FROM audit.audit_events WHERE tenant_id = '${t}' AND chain_sequence_no = 1;
        FOR r IN SELECT chain_sequence_no FROM audit.audit_events WHERE tenant_id = '${t}' AND chain_sequence_no >= 2 ORDER BY 1 LOOP
          UPDATE audit.audit_events SET prev_event_hash = v_prev WHERE tenant_id = '${t}' AND chain_sequence_no = r.chain_sequence_no;
          UPDATE audit.audit_events e SET event_hash = audit.event_hash_of(e) WHERE tenant_id = '${t}' AND chain_sequence_no = r.chain_sequence_no
            RETURNING event_hash INTO v_prev;
        END LOOP;
        UPDATE audit.tenant_hash_chain_heads SET last_event_hash = v_prev WHERE tenant_id = '${t}';
      END $$`);
    expect(await dbChainValid(t)).toBe(true); // la cadena interna «parece» íntegra
    const c = allCodes(await verify(t));
    expect(c).toEqual(expect.arrayContaining(['CHECKPOINT_BATCH_MISMATCH', 'CHECKPOINT_HEAD_MISMATCH', 'CHECKPOINT_STORE_MISMATCH']));
    expect(c).not.toContain('HASH_MISMATCH');
  });

  it('AUD-T3: eliminar un evento anclado se detecta (hueco y checkpoint incompleto)', async () => {
    const t = await syntheticTenant();
    await asSuperuser(`DELETE FROM audit.audit_events WHERE tenant_id = $1 AND chain_sequence_no = 3`, [t]);
    expect(await dbChainValid(t)).toBe(false);
    expect(allCodes(await verify(t))).toEqual(expect.arrayContaining(['EVENT_SEQUENCE_GAP', 'CHECKPOINT_EVENTS_MISSING', 'CHECKPOINT_STORE_MISMATCH']));
  });

  it('AUD-T4: borrar el checkpoint de la base se detecta contra el almacenamiento externo', async () => {
    const t = await syntheticTenant();
    await asSuperuser(`DELETE FROM audit.audit_hash_checkpoints WHERE tenant_id = $1`, [t]);
    expect(allCodes(await verify(t))).toContain('CHECKPOINT_MISSING_IN_DB');
  });

  it('AUD-T5: modificar el archivo del lote en el almacenamiento se detecta', async () => {
    const t = await syntheticTenant();
    const [key] = await store.list(`tenants/${t}/batches`);
    const path = join(work, 'evidence-tamper', key);
    chmodSync(path, 0o644);
    writeFileSync(path, readFileSync(path, 'utf8').replace('"r-2"', '"r-X"'));
    expect(allCodes(await verify(t, 'store'))).toContain('BATCH_OBJECT_ALTERED');
  });

  it('AUD-T6: quien controla la base registra su propia clave y firma un checkpoint falso: el verificador no confía en ella', async () => {
    const t = await syntheticTenant(4, false);
    const atk = generateKeyPairSync('ed25519');
    const atkId = `dev-attacker-${randomUUID().slice(0, 8)}`; // id nuevo: reutilizar un id con otra clave se rechaza
    const atkFile = join(work, `${atkId}.pem`);
    writeFileSync(atkFile, atk.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    const atkSvc = new AuditCheckpointService(db, new LocalFileSigner(atkId, atkFile), store, silent, opts);
    await atkSvc.ensureSigningKey(); // la base acepta la clave pública: la tabla es solo informativa
    expect(await atkSvc.checkpointTenant(t)).toBeTruthy();
    expect(allCodes(await verify(t, 'db'))).toContain('UNTRUSTED_KEY');
  });

  it('AUD-T8 (regresión): varios checkpoints seguidos cruzando 9→10 se encadenan en orden numérico', async () => {
    const t = await syntheticTenant(12, false);
    const small = new AuditCheckpointService(db, signer, store, silent, { ...opts, maxEventsPerCheckpoint: 3 });
    const made: number[] = [];
    for (let r = await small.checkpointTenant(t); r; r = await small.checkpointTenant(t)) made.push(r.toSeq);
    expect(made).toEqual([3, 6, 9, 12]);
    const rep = await verify(t);
    expect(allCodes(rep)).toEqual([]);
    expect(rep.tenants[0].checkpointsVerified).toBe(4);
  });

  it('AUD-T7: truncar la cola sin checkpoint se detecta por la cabeza de la cadena', async () => {
    const t = await syntheticTenant(5, false);
    await asSuperuser(`DELETE FROM audit.audit_events WHERE tenant_id = $1 AND chain_sequence_no = 5`, [t]);
    expect(await dbChainValid(t)).toBe(false);
    expect(allCodes(await verify(t, 'db'))).toContain('TAIL_TRUNCATED');
  });
});
