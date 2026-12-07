import { randomUUID } from 'crypto';
import { PoolClient } from 'pg';
import { PERMISSIONS } from '../auth/permissions';
import { MessagingLogger, safeErrorMessage } from '../messaging/log';
import { deterministicUuid } from '../messaging/monitors';
import { usersWithAnyPermission } from '../messaging/notification-dispatcher';
import { WorkerDb } from '../messaging/worker-db';
import {
  AuditEventText, batchHash, canonicalJson, CheckpointPayload, EVENT_TEXT_COLUMNS, eventsToJsonl,
  recomputeEventHash, sha256Hex, SignedEnvelope,
} from './canonical';
import { EvidenceStore } from './evidence-store';
import { CheckpointSigner, publicKeySha256 } from './signer';

export interface AuditJobOptions {
  checkpointIntervalMs: number;
  maxEventsPerCheckpoint: number;
  exportPollMs: number;
  maxExportEvents: number;
}

export function loadAuditJobOptions(env: NodeJS.ProcessEnv = process.env): AuditJobOptions {
  const int = (name: string, def: number, min: number) => {
    const v = Number(env[name] ?? def);
    return Number.isInteger(v) && v >= min ? v : def;
  };
  return {
    checkpointIntervalMs: int('AUDIT_CHECKPOINT_INTERVAL_MS', 300_000, 1_000),
    maxEventsPerCheckpoint: int('AUDIT_CHECKPOINT_MAX_EVENTS', 5_000, 1),
    exportPollMs: int('AUDIT_EXPORT_POLL_MS', 15_000, 1_000),
    maxExportEvents: int('AUDIT_EXPORT_MAX_EVENTS', 100_000, 1),
  };
}

export class AuditIntegrityError extends Error {
  constructor(readonly code: string, readonly seq: number) {
    super(`${code} en la secuencia ${seq}`);
    this.name = 'AuditIntegrityError';
  }
}

const pad = (n: number) => String(n).padStart(12, '0');

/**
 * Checkpoints firmados y exportación de lotes de auditoría (Fase 3). Corre en el worker con
 * el rol omnicontact_worker_user (RLS por organización).
 *
 * Por organización: toma los eventos nuevos, comprueba la cadena ANTES de firmar (nunca firma
 * datos alterados), escribe el lote JSONL y el checkpoint firmado en el almacenamiento de
 * evidencias y registra ambos en la base (validados por trigger). No escribe eventos de
 * auditoría propios: cada uno generaría otro checkpoint.
 */
export class AuditCheckpointService {
  constructor(
    private readonly db: WorkerDb,
    private readonly signer: CheckpointSigner,
    private readonly store: EvidenceStore,
    private readonly logger: MessagingLogger,
    readonly options: AuditJobOptions,
  ) {}

  /** Registra la clave pública (informativo). Falla si el id ya existe con otra clave. */
  async ensureSigningKey(): Promise<void> {
    const pem = this.signer.publicKeyPem();
    const fp = publicKeySha256(pem);
    await this.db.query(
      `INSERT INTO audit.signing_keys (key_id, algorithm, public_key_pem, public_key_sha256, key_custody)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (key_id) DO NOTHING`,
      [this.signer.keyId, this.signer.algorithm, pem, fp, this.signer.custody],
    );
    const r = await this.db.query<{ public_key_sha256: string; status: string }>(
      'SELECT public_key_sha256, status FROM audit.signing_keys WHERE key_id = $1', [this.signer.keyId]);
    if (r.rows[0]?.public_key_sha256 !== fp) throw new Error(`El id de clave ${this.signer.keyId} ya existe con otra clave pública`);
    if (r.rows[0]?.status !== 'ACTIVE') throw new Error(`La clave ${this.signer.keyId} está ${r.rows[0]?.status}: no se firma con ella`);
    this.logger.log('info', 'audit.signing_key.ready', {
      keyId: this.signer.keyId, algorithm: this.signer.algorithm, custody: this.signer.custody,
      publicKeySha256: fp, storageKind: this.store.kind,
    });
  }

  async runOnce(): Promise<number> {
    const due = await this.db.query<{ t: string }>('SELECT t FROM audit.checkpoint_due_tenants(100) AS t');
    let created = 0;
    for (const { t } of due.rows) {
      try {
        if (await this.checkpointTenant(t)) created += 1;
      } catch (err) {
        if (err instanceof AuditIntegrityError) await this.raiseIntegrityAlert(t, err);
        else this.logger.log('error', 'audit.checkpoint.failed', { tenantId: t, error: safeErrorMessage(err, 300) });
      }
    }
    return created;
  }

  /** Crea UN checkpoint (hasta maxEventsPerCheckpoint eventos) si hay eventos sin anclar. */
  async checkpointTenant(tenantId: string): Promise<{ checkpointId: string; fromSeq: number; toSeq: number } | null> {
    return this.db.withTenantTx(tenantId, 'audit-checkpoint', async (client) => {
      const lock = await client.query<{ ok: boolean }>(
        `SELECT pg_try_advisory_xact_lock(hashtextextended('audit-checkpoint:' || $1, 0)) AS ok`, [tenantId]);
      if (!lock.rows[0]?.ok) return null;

      const last = await client.query<{ to_sequence_no: string; signed_payload: string; head_event_hash: string }>(
        `SELECT c.to_sequence_no::text AS to_sequence_no, c.signed_payload, c.head_event_hash FROM audit.audit_hash_checkpoints c
          WHERE c.integrity_status = 'SIGNED' ORDER BY c.to_sequence_no DESC LIMIT 1`); // orden numérico (no por el alias de texto)
      const head = await client.query<{ n: string }>('SELECT last_sequence_no::text AS n FROM audit.tenant_hash_chain_heads');
      const headSeq = Number(head.rows[0]?.n ?? 0);
      const prev = last.rows[0];
      const fromSeq = prev ? Number(prev.to_sequence_no) + 1 : 1;
      if (headSeq < fromSeq) return null;
      const toSeq = Math.min(headSeq, fromSeq + this.options.maxEventsPerCheckpoint - 1);

      const ev = await client.query<AuditEventText>(
        `SELECT ${EVENT_TEXT_COLUMNS} FROM audit.audit_events e
          WHERE e.chain_sequence_no BETWEEN $1 AND $2 ORDER BY e.chain_sequence_no`, [fromSeq, toSeq]);
      this.assertIntact(ev.rows, fromSeq, toSeq, prev ? prev.head_event_hash : 'GENESIS');

      const checkpointId = randomUUID();
      const jsonl = eventsToJsonl(ev.rows);
      const batchKey = `tenants/${tenantId}/batches/${pad(fromSeq)}-${pad(toSeq)}-${checkpointId}.jsonl`;
      const checkpointKey = `tenants/${tenantId}/checkpoints/${pad(toSeq)}-${checkpointId}.json`;
      const payload: CheckpointPayload = {
        v: 1,
        type: 'omnicontact.audit.checkpoint',
        checkpointId,
        tenantId,
        fromSeq,
        toSeq,
        eventCount: ev.rows.length,
        headEventHash: ev.rows[ev.rows.length - 1].event_hash,
        batchHash: batchHash(ev.rows.map((e) => e.event_hash)),
        batchObject: batchKey,
        batchSha256: sha256Hex(jsonl),
        prevCheckpointHash: prev ? sha256Hex(prev.signed_payload) : 'GENESIS',
        hashVersions: [...new Set(ev.rows.map((e) => Number(e.hash_version)))].sort(),
        createdAt: new Date().toISOString(),
        keyId: this.signer.keyId,
        algorithm: this.signer.algorithm,
        storageKind: this.store.kind,
      };
      const payloadText = canonicalJson(payload);
      const envelope: SignedEnvelope = {
        format: 'omnicontact.audit.checkpoint/1',
        payload: payloadText,
        signature: await this.signer.sign(Buffer.from(payloadText, 'utf8')),
        keyId: this.signer.keyId,
        algorithm: this.signer.algorithm,
      };

      // 1) La base valida el checkpoint contra los eventos reales (trigger) antes de escribir nada afuera.
      await client.query(
        `INSERT INTO audit.audit_hash_checkpoints (
           tenant_id, id, from_sequence_no, to_sequence_no, event_count, head_event_hash, merkle_or_batch_hash,
           kms_signature, signing_key_id, worm_storage_uri, integrity_status, checkpoint_version, signature_algorithm,
           signed_payload, prev_checkpoint_hash, storage_kind, batch_object_uri, batch_object_sha256
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'SIGNED', 1, $11, $12, $13, $14, $15, $16)`,
        [tenantId, checkpointId, fromSeq, toSeq, payload.eventCount, payload.headEventHash, payload.batchHash,
          envelope.signature, envelope.keyId, this.store.uriFor(checkpointKey), envelope.algorithm, payloadText,
          payload.prevCheckpointHash, this.store.kind, this.store.uriFor(batchKey), payload.batchSha256],
      );
      // 2) Evidencia externa (si falla, la transacción se revierte y el ciclo siguiente reintenta).
      const batchObj = await this.store.put(batchKey, jsonl, 'application/x-ndjson');
      await this.store.put(checkpointKey, Buffer.from(canonicalJson(envelope), 'utf8'), 'application/json');
      // 3) Registro del lote exportado
      await client.query(
        `INSERT INTO audit.audit_export_jobs (
           tenant_id, requested_by_user_id, from_timestamp, to_timestamp, export_format, status, destination_worm_uri,
           export_sha256, row_count, completed_at, integrity_status, export_kind, checkpoint_id, from_sequence_no,
           to_sequence_no, storage_kind, manifest_uri, manifest_signature, signing_key_id, signature_algorithm,
           retention_mode, retain_until
         ) VALUES ($1, NULL, $2::timestamptz, $3::timestamptz, 'JSONL', 'COMPLETED', $4, $5, $6, now(), 'SIGNED',
                   'CHECKPOINT_BATCH', $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
        [tenantId, ev.rows[0].created_at, ev.rows[ev.rows.length - 1].created_at, batchObj.uri, batchObj.sha256,
          ev.rows.length, checkpointId, fromSeq, toSeq, this.store.kind, this.store.uriFor(checkpointKey), envelope.signature,
          envelope.keyId, envelope.algorithm, batchObj.retention.mode, batchObj.retention.retainUntil],
      );
      this.logger.log('info', 'audit.checkpoint.signed', {
        tenantId, checkpointId, fromSeq, toSeq, events: ev.rows.length, keyId: envelope.keyId, storageKind: this.store.kind,
      });
      return { checkpointId, fromSeq, toSeq };
    });
  }

  /** Nunca se firma un rango con huecos, enlaces rotos o hashes que no cuadran. */
  private assertIntact(events: AuditEventText[], fromSeq: number, toSeq: number, expectedPrev: string): void {
    let seq = fromSeq;
    let prev = expectedPrev;
    for (const e of events) {
      const s = Number(e.chain_sequence_no);
      if (s !== seq) throw new AuditIntegrityError('EVENT_SEQUENCE_GAP', seq);
      if (e.prev_event_hash !== prev) throw new AuditIntegrityError('PREV_HASH_MISMATCH', s);
      if (recomputeEventHash(e) !== e.event_hash) throw new AuditIntegrityError('HASH_MISMATCH', s);
      prev = e.event_hash;
      seq += 1;
    }
    if (seq !== toSeq + 1) throw new AuditIntegrityError('EVENT_SEQUENCE_GAP', seq);
  }

  /** Alerta a quienes leen auditoría (una por hora y organización), sin datos del evento. */
  private async raiseIntegrityAlert(tenantId: string, err: AuditIntegrityError): Promise<void> {
    this.logger.log('error', 'audit.chain.integrity_failure', { tenantId, code: err.code, seq: err.seq });
    const hour = new Date().toISOString().slice(0, 13);
    try {
      await this.db.withTenantTx(tenantId, 'audit-checkpoint', async (client: PoolClient) => {
        const recipients = await usersWithAnyPermission(client, [PERMISSIONS.AUDIT_READ]);
        const sourceId = deterministicUuid(`${tenantId}:AUDIT_INTEGRITY:${hour}`);
        for (const userId of recipients) {
          await client.query(
            `INSERT INTO integration.notification_jobs (
               tenant_id, recipient_user_id, notification_channel, template_code, payload, priority, status, sent_at, source_event_id
             ) VALUES ($1, $2, 'IN_APP', 'AUDIT_INTEGRITY_ALERT', $3::jsonb, 'CRITICAL', 'SENT', now(), $4)
             ON CONFLICT (tenant_id, source_event_id, recipient_user_id, template_code) WHERE source_event_id IS NOT NULL DO NOTHING`,
            [tenantId, userId, JSON.stringify({ code: err.code, seq: err.seq, hour }), sourceId],
          );
        }
      });
    } catch (e) {
      this.logger.log('error', 'audit.alert_notification_failed', { tenantId, error: safeErrorMessage(e, 300) });
    }
  }

  // ---- Exportaciones bajo demanda ---------------------------------------------------------

  async processExports(): Promise<number> {
    const due = await this.db.query<{ t: string }>('SELECT t FROM audit.export_due_tenants(100) AS t');
    let done = 0;
    for (const { t } of due.rows) {
      // Primero se anclan los eventos pendientes, para que la exportación quede cubierta por checkpoints.
      try {
        while (await this.checkpointTenant(t)) { /* hasta alcanzar la cabeza */ }
      } catch (err) {
        if (err instanceof AuditIntegrityError) { await this.raiseIntegrityAlert(t, err); continue; }
        throw err;
      }
      const jobs = await this.db.withTenantTx(t, 'audit-export', (c) => c.query<{ id: string }>(
        `SELECT id FROM audit.audit_export_jobs WHERE status = 'QUEUED' AND export_kind = 'ON_DEMAND' ORDER BY created_at LIMIT 5`));
      for (const { id } of jobs.rows) {
        try {
          if (await this.exportJob(t, id)) done += 1;
        } catch (err) {
          const code = err instanceof AuditIntegrityError ? err.code : (err as Error).name === 'WormVerificationError' ? 'WORM_NOT_APPLIED' : 'EXPORT_FAILED';
          this.logger.log('error', 'audit.export.failed', { tenantId: t, exportId: id, code, error: safeErrorMessage(err, 300) });
          await this.db.withTenantTx(t, 'audit-export', (c) => c.query(
            `UPDATE audit.audit_export_jobs SET status = 'FAILED', integrity_status = 'FAILED', error_code = $2, completed_at = now()
              WHERE id = $1 AND status = 'QUEUED'`, [id, code])).catch(() => undefined);
        }
      }
    }
    return done;
  }

  private async exportJob(tenantId: string, jobId: string): Promise<boolean> {
    return this.db.withTenantTx(tenantId, 'audit-export', async (client) => {
      const job = await client.query<{ from_timestamp: string; to_timestamp: string }>(
        `SELECT from_timestamp::text, to_timestamp::text FROM audit.audit_export_jobs
          WHERE id = $1 AND status = 'QUEUED' FOR UPDATE SKIP LOCKED`, [jobId]);
      if (!job.rows[0]) return false;
      // Rango continuo de secuencias que cubre el intervalo pedido (sin huecos en los bordes)
      const range = await client.query<{ lo: string | null; hi: string | null }>(
        `SELECT min(chain_sequence_no)::text AS lo, max(chain_sequence_no)::text AS hi FROM audit.audit_events
          WHERE created_at >= $1::timestamptz AND created_at <= $2::timestamptz`,
        [job.rows[0].from_timestamp, job.rows[0].to_timestamp]);
      const lo = Number(range.rows[0]?.lo ?? 0);
      const hi = Number(range.rows[0]?.hi ?? 0);
      let events: AuditEventText[] = [];
      let prevHash = 'GENESIS';
      if (lo > 0) {
        if (hi - lo + 1 > this.options.maxExportEvents) throw new Error('EXPORT_TOO_LARGE');
        events = (await client.query<AuditEventText>(
          `SELECT ${EVENT_TEXT_COLUMNS} FROM audit.audit_events e WHERE e.chain_sequence_no BETWEEN $1 AND $2
            ORDER BY e.chain_sequence_no`, [lo, hi])).rows;
        if (lo > 1) {
          const p = await client.query<{ h: string }>('SELECT event_hash AS h FROM audit.audit_events WHERE chain_sequence_no = $1', [lo - 1]);
          prevHash = p.rows[0]?.h ?? 'MISSING';
        }
        this.assertIntact(events, lo, hi, prevHash);
      }
      const anchors = await client.query<{ id: string }>(
        `SELECT id::text FROM audit.audit_hash_checkpoints WHERE integrity_status = 'SIGNED'
            AND to_sequence_no >= $1 AND from_sequence_no <= $2 ORDER BY from_sequence_no`, [lo, hi]);

      const attempt = randomUUID().slice(0, 8);
      const fileKey = `tenants/${tenantId}/exports/${jobId}-${attempt}.jsonl`;
      const manifestKey = `tenants/${tenantId}/exports/${jobId}-${attempt}.manifest.json`;
      const jsonl = eventsToJsonl(events);
      const fileObj = await this.store.put(fileKey, jsonl, 'application/x-ndjson');
      const manifest = {
        v: 1,
        type: 'omnicontact.audit.export',
        exportId: jobId,
        tenantId,
        fromTimestamp: job.rows[0].from_timestamp,
        toTimestamp: job.rows[0].to_timestamp,
        firstSeq: lo,
        lastSeq: hi,
        prevEventHash: prevHash,
        rowCount: events.length,
        fileObject: fileKey,
        fileSha256: fileObj.sha256,
        anchoredBy: anchors.rows.map((r) => r.id),
        createdAt: new Date().toISOString(),
        keyId: this.signer.keyId,
        algorithm: this.signer.algorithm,
        storageKind: this.store.kind,
      };
      const payloadText = canonicalJson(manifest);
      const envelope: SignedEnvelope = {
        format: 'omnicontact.audit.export-manifest/1',
        payload: payloadText,
        signature: await this.signer.sign(Buffer.from(payloadText, 'utf8')),
        keyId: this.signer.keyId,
        algorithm: this.signer.algorithm,
      };
      const manObj = await this.store.put(manifestKey, Buffer.from(canonicalJson(envelope), 'utf8'), 'application/json');
      await client.query(
        `UPDATE audit.audit_export_jobs
            SET status = 'COMPLETED', integrity_status = 'SIGNED', destination_worm_uri = $2, export_sha256 = $3,
                row_count = $4, completed_at = now(), from_sequence_no = $5, to_sequence_no = $6, storage_kind = $7,
                manifest_uri = $8, manifest_signature = $9, signing_key_id = $10, signature_algorithm = $11,
                retention_mode = $12, retain_until = $13
          WHERE id = $1`,
        [jobId, fileObj.uri, fileObj.sha256, events.length, lo || null, hi || null, this.store.kind, manObj.uri,
          envelope.signature, envelope.keyId, envelope.algorithm, fileObj.retention.mode, fileObj.retention.retainUntil],
      );
      this.logger.log('info', 'audit.export.completed', { tenantId, exportId: jobId, rows: events.length, storageKind: this.store.kind });
      return true;
    });
  }
}
