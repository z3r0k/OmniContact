import { PoolClient } from 'pg';
import { MessagingLogger } from '../messaging/log';
import { WorkerDb } from '../messaging/worker-db';
import { AntivirusScanner } from './antivirus';
import { assessQuality, ExtractionResult, Finding } from './document-model';
import { EmbeddingProvider } from './embeddings';
import { DEFAULT_EXTRACT_OPTIONS, ExtractOptions } from './extractors';
import { DocFormat } from './inspection';
import { DEFAULT_ISOLATION, IsolationLimits, runExtractionIsolated } from './isolate';
import { persistExtraction } from './persist';
import { KnowledgeObjectStore, StorageIntegrityError } from './storage';

export interface IngestionRunResult {
  processed: number;
  ready: number;
  blocked: number;
  quarantined: number;
  avUnavailable: number;
  failed: number;
  expired: number;
}

export interface IngestionOptions {
  isolation?: IsolationLimits;
  extract?: ExtractOptions;
  maxJobsPerTenant?: number;
  /** Espera base entre reintentos cuando el antivirus no responde (se multiplica por intento). */
  avRetryBaseMs?: number;
  lockMs?: number;
}

interface ClaimedJob {
  id: string;
  attempts: number;
  max_attempts: number;
  version_id: string;
  document_id: string;
  title: string;
  file_id: string;
  storage_uri: string;
  sha256: string;
  detected_format: DocFormat;
  file_status: string;
  correlation_id: string | null;
}

/**
 * Pipeline de ingestión documental del worker (Fase 6, Blueprint §7.2):
 *   archivo validado y cifrado (API) → antivirus (clamd, falla cerrado) → extracción en proceso
 *   aislado → Markdown normalizado + calidad + PII → fragmentos con localizador + embeddings
 *   (modelo registrado; hoy determinista de desarrollo) → versión en BORRADOR para revisión.
 * Además vence las versiones publicadas cuya vigencia terminó (sus fragmentos se desactivan).
 * Nada se publica aquí: revisar, aprobar y publicar siguen siendo acciones humanas con SoD.
 */
export class KnowledgeIngestionPipeline {
  private schemaWarned = false;

  constructor(
    private readonly db: WorkerDb,
    private readonly logger: MessagingLogger,
    private readonly store: KnowledgeObjectStore,
    private readonly scanner: AntivirusScanner,
    private readonly embeddings: EmbeddingProvider,
    private readonly options: IngestionOptions = {},
  ) {}

  async runOnce(): Promise<IngestionRunResult> {
    const total: IngestionRunResult = { processed: 0, ready: 0, blocked: 0, quarantined: 0, avUnavailable: 0, failed: 0, expired: 0 };
    let tenants: { rows: Array<{ t: string }> };
    try {
      tenants = await this.db.query<{ t: string }>('SELECT t FROM knowledge.ingestion_pending_tenants() AS t');
    } catch (err) {
      // Código desplegado antes que el script 29: se avisa una vez y no se procesa nada (falla cerrado, sin ruido)
      if ((err as { code?: string }).code === '42883') {
        if (!this.schemaWarned) this.logger.log('warn', 'knowledge.ingestion.schema_missing', { detail: 'Aplique database/scripts/29_knowledge_ingestion_pipeline.sql' });
        this.schemaWarned = true;
        return total;
      }
      throw err;
    }
    this.schemaWarned = false;
    for (const { t } of tenants.rows) {
      total.expired += await this.expire(t);
      for (let i = 0; i < (this.options.maxJobsPerTenant ?? 10); i += 1) {
        const job = await this.claim(t);
        if (!job) break;
        total.processed += 1;
        try {
          total[await this.process(t, job)] += 1;
        } catch (err) {
          total.failed += 1;
          await this.fail(t, job, 'PIPELINE_ERROR', err instanceof Error ? err.message : String(err));
        }
      }
    }
    if (total.processed || total.expired) this.logger.log('info', 'knowledge.ingestion.run', { ...total });
    return total;
  }

  /** Vigencia: PUBLISHED con valid_to vencido → EXPIRED (la base desactiva fragmentos y embeddings). */
  private async expire(tenantId: string): Promise<number> {
    return this.db.withTenantTx(tenantId, 'knowledge-expiry', async (c) => {
      const r = await c.query(
        `UPDATE knowledge.knowledge_document_versions SET status = 'EXPIRED'
          WHERE status = 'PUBLISHED' AND valid_to IS NOT NULL AND valid_to <= now() RETURNING id`);
      return r.rowCount ?? 0;
    });
  }

  private async claim(tenantId: string): Promise<ClaimedJob | null> {
    return this.db.withTenantTx(tenantId, 'knowledge-claim', async (c) => {
      const r = await c.query<ClaimedJob>(
        `WITH next AS (
           SELECT j.id FROM knowledge.document_ingestion_jobs j
            WHERE j.data_origin = 'OPERATIONAL' AND j.source_file_id IS NOT NULL
              AND ((j.status = 'QUEUED' AND j.next_attempt_at <= now()) OR (j.status = 'RUNNING' AND j.locked_until < now()))
            ORDER BY j.next_attempt_at
            LIMIT 1 FOR UPDATE SKIP LOCKED)
         UPDATE knowledge.document_ingestion_jobs j
            SET status = 'RUNNING', attempts = j.attempts + 1, locked_until = now() + make_interval(secs => $1),
                started_at = COALESCE(j.started_at, now()), stage = 'AV_SCAN'
           FROM next WHERE j.id = next.id
         RETURNING j.id, j.attempts, j.max_attempts, j.document_version_id AS version_id, j.source_file_id AS file_id, j.correlation_id`,
        [Math.ceil((this.options.lockMs ?? 600_000) / 1000)],
      );
      const job = r.rows[0];
      if (!job) return null;
      const meta = await c.query<Omit<ClaimedJob, 'id' | 'attempts' | 'max_attempts' | 'version_id' | 'file_id' | 'correlation_id'>>(
        `SELECT v.document_id, v.title, f.storage_uri, f.sha256, f.detected_format, f.status AS file_status
           FROM knowledge.knowledge_document_versions v
           JOIN knowledge.knowledge_source_files f ON f.tenant_id = v.tenant_id AND f.id = $2
          WHERE v.id = $1`, [job.version_id, job.file_id]);
      return { ...job, ...meta.rows[0] };
    });
  }

  private async process(tenantId: string, job: ClaimedJob): Promise<keyof IngestionRunResult> {
    const corr = job.correlation_id ?? `knowledge-job-${job.id}`;
    // 1. Original: se descifra y se verifica su SHA-256 antes de cualquier análisis
    let original: Buffer;
    try {
      original = await this.store.get(tenantId, job.storage_uri, job.sha256);
    } catch (err) {
      const code = err instanceof StorageIntegrityError ? 'INTEGRITY_FAILURE' : 'STORAGE_UNAVAILABLE';
      if (code === 'INTEGRITY_FAILURE') return this.quarantine(tenantId, job, corr, { result: 'ERROR', engine: this.scanner.engine }, code, (err as Error).message);
      await this.fail(tenantId, job, code, (err as Error).message);
      return 'failed';
    }

    // 2. Antivirus (falla cerrado)
    if (job.file_status !== 'CLEAN') {
      if (job.file_status === 'RECEIVED') {
        await this.db.withTenantTx(tenantId, corr, (c) =>
          c.query(`UPDATE knowledge.knowledge_source_files SET status = 'SCANNING' WHERE id = $1 AND status = 'RECEIVED'`, [job.file_id]));
      }
      const av = await this.scanner.scan(original);
      if (av.result === 'INFECTED') return this.quarantine(tenantId, job, corr, av, 'MALWARE_DETECTED', `Firma: ${av.signature}`);
      if (av.result !== 'CLEAN') return this.avUnavailable(tenantId, job, corr, av);
      await this.db.withTenantTx(tenantId, corr, async (c) => {
        await c.query(
          `UPDATE knowledge.knowledge_source_files SET status = 'CLEAN', av_result = 'CLEAN', av_engine = $2, av_engine_version = $3,
                  av_signature = NULL, av_scanned_at = now() WHERE id = $1`, [job.file_id, av.engine, av.engineVersion ?? null]);
        await c.query(`UPDATE knowledge.document_ingestion_jobs SET av_scan_result = 'CLEAN', stage = 'EXTRACT' WHERE id = $1`, [job.id]);
      });
    }

    // 3. Extracción aislada
    const outcome = await runExtractionIsolated(job.detected_format, original, this.options.isolation ?? DEFAULT_ISOLATION,
      this.options.extract ?? DEFAULT_EXTRACT_OPTIONS);
    const result: ExtractionResult = outcome.ok ? outcome.result : {
      format: job.detected_format, parser: 'none', parserVersion: '0', mode: 'NOT_EXTRACTED', blocks: [], units: [], metadata: {},
      findings: [{ code: outcome.code, severity: 'BLOCKER', detail: outcome.message } as Finding],
    };
    const quality = assessQuality(result);

    // 4. Persistencia: la versión debe seguir en PROCESSING (pudo revocarse mientras tanto)
    return this.db.withTenantTx(tenantId, corr, async (c) => {
      const v = await c.query<{ status: string }>(`SELECT status FROM knowledge.knowledge_document_versions WHERE id = $1 FOR UPDATE`, [job.version_id]);
      if (v.rows[0]?.status !== 'PROCESSING') {
        await this.markJob(c, job.id, 'FAILED', 'COMPLETED', { error: `La versión ya no está en procesamiento (${v.rows[0]?.status ?? 'sin versión'})` });
        return 'failed' as const;
      }
      const saved = await persistExtraction(c, this.store, this.embeddings,
        { tenantId, documentId: job.document_id, versionId: job.version_id, title: job.title }, result, quality);
      await c.query(`UPDATE knowledge.knowledge_document_versions SET status = 'DRAFT' WHERE id = $1`, [job.version_id]);
      const piiTotal = Object.values(quality.stats.pii).reduce((a, b) => a + b, 0);
      await this.markJob(c, job.id, quality.status === 'BLOCKED' ? 'BLOCKED' : 'SUCCEEDED', 'COMPLETED', {
        parser: `${result.parser}@${result.parserVersion}`, findings: quality.findings, pii: piiTotal,
        metrics: { durationMs: outcome.durationMs, chunks: saved.chunkIds.length, blocks: result.blocks.length, units: result.units.length },
        error: outcome.ok ? null : `${outcome.code}: ${outcome.message}`,
      });
      this.logger.log('info', 'knowledge.ingestion.processed', { tenantId, jobId: job.id, versionId: job.version_id, format: job.detected_format,
        quality: quality.status, mode: quality.extractionMode, chunks: saved.chunkIds.length, durationMs: outcome.durationMs });
      return quality.status === 'BLOCKED' ? ('blocked' as const) : ('ready' as const);
    });
  }

  private async markJob(c: PoolClient, jobId: string, status: string, stage: string, o: {
    parser?: string; findings?: Finding[]; pii?: number; metrics?: Record<string, unknown>; error?: string | null;
  }): Promise<void> {
    await c.query(
      `UPDATE knowledge.document_ingestion_jobs
          SET status = $2, stage = $3, parser_version = COALESCE($4, parser_version), quality_warnings = COALESCE($5::jsonb, quality_warnings),
              pii_entities_detected = COALESCE($6, pii_entities_detected), metrics = COALESCE($7::jsonb, metrics), error_message = $8,
              macros_detected = false, completed_at = now(), locked_until = NULL
        WHERE id = $1`,
      [jobId, status, stage, o.parser ?? null, o.findings ? JSON.stringify(o.findings) : null, o.pii ?? null,
        o.metrics ? JSON.stringify(o.metrics) : null, o.error?.slice(0, 500) ?? null],
    );
  }

  /** Malware o integridad: archivo en cuarentena y versión revocada (nunca se extrae ni se publica). */
  private async quarantine(tenantId: string, job: ClaimedJob, corr: string, av: { result: string; signature?: string; engine: string; engineVersion?: string },
    code: string, detail: string): Promise<'quarantined'> {
    await this.db.withTenantTx(tenantId, corr, async (c) => {
      await c.query(
        `UPDATE knowledge.knowledge_source_files SET status = 'QUARANTINED', av_result = $2, av_signature = $3, av_engine = $4,
                av_engine_version = $5, av_scanned_at = now() WHERE id = $1`,
        [job.file_id, av.result === 'INFECTED' ? 'INFECTED' : 'ERROR', av.signature ?? null, av.engine, av.engineVersion ?? null]);
      const finding = [{ code, severity: 'BLOCKER', detail }];
      await c.query(
        `UPDATE knowledge.knowledge_document_versions SET quality_status = 'BLOCKED', extraction_mode = 'NOT_EXTRACTED', quality_findings = $2::jsonb
          WHERE id = $1 AND status = 'PROCESSING'`, [job.version_id, JSON.stringify(finding)]);
      await c.query(
        `UPDATE knowledge.knowledge_document_versions SET status = 'REVOKED', revocation_reason = $2 WHERE id = $1 AND status = 'PROCESSING'`,
        [job.version_id, `Archivo en cuarentena (${code})`]);
      await c.query(`UPDATE knowledge.document_ingestion_jobs SET av_scan_result = $2 WHERE id = $1`, [job.id, av.result === 'INFECTED' ? 'INFECTED' : code]);
      await this.markJob(c, job.id, 'QUARANTINED', 'AV_SCAN', { findings: finding as Finding[], error: `${code}: ${detail}` });
    });
    this.logger.log('warn', 'knowledge.ingestion.quarantined', { tenantId, jobId: job.id, versionId: job.version_id, code });
    return 'quarantined';
  }

  /** Antivirus no disponible: el archivo sigue en cuarentena; se reintenta con espera creciente. */
  private async avUnavailable(tenantId: string, job: ClaimedJob, corr: string, av: { result: string; engine: string; detail?: string }): Promise<'avUnavailable' | 'failed'> {
    const exhausted = job.attempts >= job.max_attempts;
    await this.db.withTenantTx(tenantId, corr, async (c) => {
      await c.query(`UPDATE knowledge.knowledge_source_files SET av_result = $2, av_engine = $3, av_scanned_at = now() WHERE id = $1`,
        [job.file_id, av.result === 'ERROR' ? 'ERROR' : 'UNAVAILABLE', av.engine]);
      if (exhausted) {
        const finding = [{ code: 'AV_UNAVAILABLE', severity: 'BLOCKER', detail: `Antivirus sin respuesta tras ${job.attempts} intentos` }];
        await c.query(
          `UPDATE knowledge.knowledge_document_versions SET quality_status = 'BLOCKED', extraction_mode = 'NOT_EXTRACTED', quality_findings = $2::jsonb
            WHERE id = $1 AND status = 'PROCESSING'`, [job.version_id, JSON.stringify(finding)]);
        await c.query(`UPDATE knowledge.knowledge_document_versions SET status = 'DRAFT' WHERE id = $1 AND status = 'PROCESSING'`, [job.version_id]);
        await c.query(`UPDATE knowledge.document_ingestion_jobs SET av_scan_result = 'UNAVAILABLE' WHERE id = $1`, [job.id]);
        await this.markJob(c, job.id, 'FAILED', 'AV_SCAN', { findings: finding as Finding[], error: `AV_UNAVAILABLE: ${av.detail ?? ''}` });
      } else {
        const wait = Math.min((this.options.avRetryBaseMs ?? 60_000) * job.attempts, 900_000);
        await c.query(
          `UPDATE knowledge.document_ingestion_jobs SET status = 'QUEUED', av_scan_result = 'UNAVAILABLE', locked_until = NULL,
                  next_attempt_at = now() + make_interval(secs => $2), error_message = $3 WHERE id = $1`,
          [job.id, wait / 1000, `Antivirus no disponible: ${(av.detail ?? '').slice(0, 200)}`]);
      }
    });
    this.logger.log('warn', 'knowledge.ingestion.av_unavailable', { tenantId, jobId: job.id, attempt: job.attempts, exhausted });
    return exhausted ? 'failed' : 'avUnavailable';
  }

  private async fail(tenantId: string, job: ClaimedJob, code: string, message: string): Promise<void> {
    this.logger.log('error', 'knowledge.ingestion.failed', { tenantId, jobId: job.id, code, error: message.slice(0, 200) });
    await this.db.withTenantTx(tenantId, job.correlation_id, async (c) => {
      const retry = job.attempts < job.max_attempts;
      await c.query(
        `UPDATE knowledge.document_ingestion_jobs SET status = $2, locked_until = NULL, error_message = $3,
                next_attempt_at = now() + interval '5 minutes', completed_at = CASE WHEN $2 = 'FAILED' THEN now() END WHERE id = $1`,
        [job.id, retry ? 'QUEUED' : 'FAILED', `${code}: ${message.slice(0, 400)}`]);
    }).catch(() => undefined);
  }
}
