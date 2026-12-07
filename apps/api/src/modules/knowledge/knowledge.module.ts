import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  GoneException,
  HttpCode,
  Inject,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Post,
  Query,
  Res,
  UnprocessableEntityException,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { createHash, randomBytes } from 'crypto';
import { Response } from 'express';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { AuthUser, CurrentUser } from '../../auth/auth.types';
import { hasPermission, PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { recordSensitiveRead } from '../../common/access-audit';
import { DatabaseService } from '../../database/database.service';
import { assessQuality, detectPiiKinds } from '../../knowledge/document-model';
import { deterministicVector, EmbeddingProvider, loadEmbeddingProvider, toPgVector } from '../../knowledge/embeddings';
import { extractMarkdown } from '../../knowledge/extractors';
import { DEFAULT_INSPECTION_LIMITS, inspectUpload, InspectionLimits } from '../../knowledge/inspection';
import { persistExtraction } from '../../knowledge/persist';
import { KnowledgeObjectStore, loadKnowledgeStoreFromEnv } from '../../knowledge/storage';

const CHANNELS = ['WHATSAPP', 'TELEPHONY', 'EMAIL', 'VOICEBOT', 'WEB_CHAT'] as const;
const DOC_TYPES = ['FAQ', 'POLICY', 'PROCEDURE', 'PRODUCT_MANUAL', 'SCRIPT', 'LEGAL', 'RUNBOOK', 'TROUBLESHOOTING', 'OTHER'] as const;
const CLASSIFICATIONS = ['PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'RESTRICTED', 'PII_SENSITIVE'] as const;
const roleCode = z.string().regex(/^[A-Z][A-Z0-9_]{1,39}$/, 'Código de rol inválido');
const uuid = z.string().uuid();

const createDocSchema = z.object({
  title: z.string().min(4),
  documentType: z.enum(DOC_TYPES).default('POLICY'),
  contentMarkdown: z.string().min(15),
  classification: z.enum(CLASSIFICATIONS).default('INTERNAL'),
  allowedRoles: z.array(roleCode).default(['AGENT', 'SUPERVISOR', 'AI_BOT']),
  allowedChannels: z.array(z.enum(CHANNELS)).default(['WHATSAPP', 'WEB_CHAT']),
});

const newVersionSchema = z.object({
  contentMarkdown: z.string().min(15),
  changeSummary: z.string().min(5).optional(),
});

const revokeSchema = z.object({
  reason: z.string().min(5).default('Documento reemplazado o fuera de vigencia'),
});

const approveSchema = z.object({
  acknowledgeQualityWarnings: z.boolean().optional(),
  reason: z.string().trim().min(10).max(500).optional(),
}).refine((b) => !b.acknowledgeQualityWarnings || Boolean(b.reason), 'Reconocer advertencias de calidad exige un motivo');

/** Metadatos de una carga (campo multipart `metadata`, JSON). La ACL es explícita y obligatoria. */
const uploadMetaSchema = z.object({
  title: z.string().trim().min(4).max(300).optional(),
  documentType: z.enum(DOC_TYPES).optional(),
  classification: z.enum(CLASSIFICATIONS).optional(),
  allowedRoles: z.array(roleCode).min(1, 'Indique al menos un rol permitido (ACL explícita)').max(30).optional(),
  allowedChannels: z.array(z.enum(CHANNELS)).max(10).optional(),
  allowedQueues: z.array(uuid).max(50).optional(),
  language: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/).optional(),
  jurisdiction: z.string().trim().min(2).max(40).optional(),
  validFrom: z.string().datetime({ offset: true }).optional(),
  validTo: z.string().datetime({ offset: true }).optional(),
  reviewDueAt: z.string().datetime({ offset: true }).optional(),
  changeSummary: z.string().trim().min(5).max(500).optional(),
}).refine((m) => !m.validFrom || !m.validTo || new Date(m.validTo) > new Date(m.validFrom), 'validTo debe ser posterior a validFrom');

type UploadMeta = z.infer<typeof uploadMetaSchema>;

/** Archivo recibido por multer (memoria). */
interface UploadedFileLike {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

export const KNOWLEDGE_STORE = Symbol('KNOWLEDGE_STORE');
export const KNOWLEDGE_EMBEDDINGS = Symbol('KNOWLEDGE_EMBEDDINGS');

const maxUploadBytes = () => Number(process.env.KNOWLEDGE_MAX_UPLOAD_BYTES ?? DEFAULT_INSPECTION_LIMITS.maxBytes);
const inspectionLimits = (): InspectionLimits => ({
  ...DEFAULT_INSPECTION_LIMITS,
  maxBytes: maxUploadBytes(),
  maxUncompressedBytes: Number(process.env.KNOWLEDGE_MAX_UNCOMPRESSED_BYTES ?? DEFAULT_INSPECTION_LIMITS.maxUncompressedBytes),
});
const downloadTtlSeconds = () => Math.min(Math.max(Number(process.env.KNOWLEDGE_DOWNLOAD_TTL_SECONDS ?? 300), 30), 900);

/** Compatibilidad: vector determinista de desarrollo (ver embeddings.ts; no es un modelo real). */
export function buildDeterministicQueryVector(queryText: string): string {
  return toPgVector(deterministicVector(queryText));
}

/** Chunking por encabezados Markdown (se conserva por compatibilidad; el pipeline usa chunkBlocks). */
export function chunkMarkdownBySections(title: string, markdown: string): Array<{ sectionTitle: string; content: string }> {
  const lines = markdown.split(/\r?\n/);
  const sections: Array<{ sectionTitle: string; content: string }> = [];
  let currentTitle = title;
  let buffer: string[] = [];
  const flush = () => {
    const content = buffer.join('\n').trim();
    if (content.length > 0) sections.push({ sectionTitle: currentTitle, content });
    buffer = [];
  };
  for (const line of lines) {
    const m = /^(#{1,4})\s+(.+)$/.exec(line);
    if (m) {
      flush();
      currentTitle = m[2].trim();
    } else {
      buffer.push(line);
    }
  }
  flush();
  return sections.length > 0 ? sections : [{ sectionTitle: title, content: markdown.trim() }];
}

/** Detección básica de datos personales antes de publicar (§7.2 paso 8). */
export function detectPii(text: string): string[] {
  return Object.keys(detectPiiKinds(text));
}

@Injectable()
export class KnowledgeService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(KNOWLEDGE_STORE) private readonly store: KnowledgeObjectStore,
    @Inject(KNOWLEDGE_EMBEDDINGS) private readonly embeddings: EmbeddingProvider,
  ) {}

  private ctx(user: AuthUser) {
    return { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId };
  }

  async listDocuments(user: AuthUser, search?: string, status?: string, limit = 25, offset = 0, origin?: string) {
    const safeLimit = Math.min(Math.max(limit, 1), 100);
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      const params: unknown[] = [];
      const where: string[] = [];
      if (search) {
        params.push(`%${search}%`);
        where.push(`(d.title ILIKE $${params.length} OR d.document_code ILIKE $${params.length})`);
      }
      if (status) {
        params.push(status);
        where.push(`lv.status::text = $${params.length}`);
      }
      if (origin === 'OPERATIONAL' || origin === 'SEED_DEMO') {
        params.push(origin);
        where.push(`d.data_origin = $${params.length}`);
      }
      const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
      const latest = `LEFT JOIN LATERAL (
             SELECT * FROM knowledge.knowledge_document_versions v
             WHERE v.tenant_id = d.tenant_id AND v.document_id = d.id
             ORDER BY v.version_number DESC LIMIT 1
           ) lv ON true`;
      const countRes = await client.query<{ total: string }>(`SELECT count(*) AS total FROM knowledge.knowledge_documents d ${latest} ${whereSql}`, params);
      params.push(safeLimit, Math.max(offset, 0));
      const res = await client.query(
        `SELECT
           d.id, d.document_code, d.title, d.document_type, d.classification, d.current_published_version_id,
           d.created_at, d.updated_at, d.data_origin, (d.data_origin <> 'OPERATIONAL') AS is_demo,
           lv.id AS latest_version_id, lv.version_number, lv.status AS version_status,
           lv.approval_status, lv.created_by, lv.approved_by, lv.published_at,
           lv.source_kind, lv.extraction_mode, lv.quality_status, lv.valid_to, lv.allowed_roles,
           sf.status AS source_file_status, sf.av_result, sf.detected_format,
           (SELECT j.status FROM knowledge.document_ingestion_jobs j WHERE j.tenant_id = lv.tenant_id AND j.document_version_id = lv.id
             ORDER BY j.created_at DESC LIMIT 1) AS ingestion_status,
           u_cre.full_name AS created_by_name, u_app.full_name AS approved_by_name,
           (SELECT count(*) FROM knowledge.document_chunks ch
            WHERE ch.tenant_id = d.tenant_id AND ch.document_version_id = lv.id AND ch.is_active = true)::int AS active_chunks
         FROM knowledge.knowledge_documents d
         ${latest}
         LEFT JOIN knowledge.knowledge_source_files sf ON sf.tenant_id = lv.tenant_id AND sf.id = lv.source_file_id
         LEFT JOIN iam.users u_cre ON u_cre.id = lv.created_by
         LEFT JOIN iam.users u_app ON u_app.id = lv.approved_by
         ${whereSql}
         ORDER BY d.updated_at DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      );
      return { items: res.rows, total: Number(countRes.rows[0]?.total ?? 0), limit: safeLimit, offset: Math.max(offset, 0) };
    });
  }

  async getDocumentById(user: AuthUser, documentId: string) {
    assertUuid(documentId, 'Documento');
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      const doc = await client.query(`SELECT * FROM knowledge.knowledge_documents WHERE id = $1`, [documentId]);
      if (!doc.rows[0]) throw new NotFoundException(`Documento ${documentId} no encontrado`);
      await recordSensitiveRead(client, user, 'KNOWLEDGE_DOCUMENT_VIEWED', 'knowledge.knowledge_documents', documentId, { classification: doc.rows[0].classification ?? null });
      const versions = await client.query(
        `SELECT v.*, (v.data_origin <> 'OPERATIONAL') AS is_demo, sf.status AS source_file_status, sf.av_result, sf.detected_format,
                sf.size_bytes AS source_size_bytes
           FROM knowledge.knowledge_document_versions v
           LEFT JOIN knowledge.knowledge_source_files sf ON sf.tenant_id = v.tenant_id AND sf.id = v.source_file_id
          WHERE v.document_id = $1 ORDER BY v.version_number DESC`,
        [documentId],
      );
      const events = await client.query(
        `SELECT * FROM knowledge.knowledge_publication_events WHERE document_id = $1 ORDER BY occurred_at DESC LIMIT 20`,
        [documentId],
      );
      const chunks = await client.query(
        `SELECT id, document_version_id, chunk_index, section_title, content_text, token_count, page_number, sheet_name, cell_range,
                slide_number, table_identifier, locator_metadata, is_active
           FROM knowledge.document_chunks WHERE document_id = $1 ORDER BY document_version_id, chunk_index ASC LIMIT 100`,
        [documentId],
      );
      return { document: doc.rows[0], versions: versions.rows, publicationEvents: events.rows, chunks: chunks.rows };
    });
  }

  /** Markdown escrito en Knowledge Studio: se guarda el original cifrado, se normaliza y se evalúa su calidad. */
  async createDocument(user: AuthUser, body: z.infer<typeof createDocSchema>) {
    const original = await this.store.put(user.tenantId, 'original', Buffer.from(body.contentMarkdown, 'utf8'));
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      const docCode = `DOC-${Date.now().toString(36).toUpperCase()}${randomBytes(2).toString('hex').toUpperCase()}`;
      const docRes = await client.query<{ id: string }>(
        `INSERT INTO knowledge.knowledge_documents (tenant_id, document_code, title, document_type, owner_id, classification, created_by)
         VALUES ($1, $2, $3, $4, $5, $6::platform.data_classification, $5) RETURNING *`,
        [user.tenantId, docCode, body.title, body.documentType, user.userId, body.classification],
      );
      const docId = docRes.rows[0].id;
      const verRes = await client.query<{ id: string }>(
        `INSERT INTO knowledge.knowledge_document_versions (
           tenant_id, document_id, version_number, original_file_name, original_mime_type, original_storage_uri, original_sha256,
           title, document_type, owner_id, classification, allowed_roles, allowed_channels, status, approval_status,
           content_markdown, embedding_model_version, created_by, source_kind
         ) VALUES ($1, $2, 1, $3, 'text/markdown', $4, $5, $6, $7, $8, $9::platform.data_classification,
                   $10::text[], $11::channel.channel_type[], 'DRAFT', 'PENDING', $12, $13, $8, 'MANUAL_MARKDOWN')
         RETURNING id`,
        [user.tenantId, docId, `${docCode.toLowerCase()}.md`, original.uri, original.sha256, body.title, body.documentType,
          user.userId, body.classification, body.allowedRoles, body.allowedChannels, body.contentMarkdown, this.embeddings.modelCode],
      );
      const versionId = verRes.rows[0].id;
      const { quality, chunkIds } = await this.processManual(client, user.tenantId, docId, versionId, body.title, body.contentMarkdown);
      const piiWarnings = detectPii(body.contentMarkdown);
      await this.audit(client, user, 'KNOWLEDGE_DOCUMENT_CREATED', versionId, { docId, chunks: chunkIds.length, piiWarnings, quality: quality.status, sha256: original.sha256 });
      const version = (await client.query(`SELECT * FROM knowledge.knowledge_document_versions WHERE id = $1`, [versionId])).rows[0];
      return { document: docRes.rows[0], version, chunkId: chunkIds[0], chunkCount: chunkIds.length, piiWarnings, quality };
    });
  }

  private async processManual(client: PoolClient, tenantId: string, documentId: string, versionId: string, title: string, markdown: string) {
    const result = extractMarkdown(markdown);
    const quality = assessQuality(result, true);
    const saved = await persistExtraction(client, this.store, this.embeddings, { tenantId, documentId, versionId, title }, result, quality);
    return { quality, chunkIds: saved.chunkIds };
  }

  private audit(client: PoolClient, user: AuthUser, action: string, resourceId: string, after: Record<string, unknown>, reason?: string) {
    return client.query(
      `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, correlation_id)
       VALUES ($1, 'USER', $2, $3, 'knowledge.knowledge_document_versions', $4, $5::jsonb, $6, $7)`,
      [user.tenantId, user.userId, action, resourceId, JSON.stringify(after), reason ?? null, user.correlationId],
    );
  }

  /**
   * Versión en curso: no se crea otra mientras la última esté en DRAFT/PROCESSING/IN_REVIEW/APPROVED.
   * Excepción: un borrador BLOQUEADO por calidad (o sin antivirus) se reemplaza y queda REVOCADO.
   */
  private async previousForNewVersion(client: PoolClient, documentId: string) {
    const prev = await client.query<{
      id: string; version_number: number; status: string; title: string; document_type: string; classification: string;
      allowed_roles: string[]; allowed_channels: string[]; allowed_queues: string[]; original_file_name: string; quality_status: string;
      language: string; jurisdiction: string; data_origin: string;
    }>(
      `SELECT id, version_number, status::text, title, document_type, classification::text, allowed_roles,
              allowed_channels::text[] AS allowed_channels, allowed_queues::text[] AS allowed_queues, original_file_name,
              quality_status, language, jurisdiction, data_origin
         FROM knowledge.knowledge_document_versions WHERE document_id = $1 ORDER BY version_number DESC LIMIT 1 FOR UPDATE`,
      [documentId],
    );
    const p = prev.rows[0];
    if (!p) throw new NotFoundException(`Documento ${documentId} no encontrado`);
    if (p.status === 'DRAFT' && p.quality_status === 'BLOCKED') {
      await client.query(`UPDATE knowledge.knowledge_document_versions SET status = 'REVOKED', revocation_reason = $2 WHERE id = $1`,
        [p.id, 'Reemplazada por una nueva carga (extracción bloqueada)']);
      return p;
    }
    if (['DRAFT', 'PROCESSING', 'IN_REVIEW', 'APPROVED'].includes(p.status)) {
      throw new BadRequestException('Ya existe una versión en curso; termina su revisión antes de crear otra');
    }
    return p;
  }

  /** Nueva versión en borrador (Markdown): la historia publicada no se sobrescribe (§7.6). */
  async createNewVersion(user: AuthUser, documentId: string, body: z.infer<typeof newVersionSchema>) {
    assertUuid(documentId, 'Documento');
    const original = await this.store.put(user.tenantId, 'original', Buffer.from(body.contentMarkdown, 'utf8'));
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      const p = await this.previousForNewVersion(client, documentId);
      const nextNo = p.version_number + 1;
      const verRes = await client.query<{ id: string }>(
        `INSERT INTO knowledge.knowledge_document_versions (
           tenant_id, document_id, version_number, original_file_name, original_mime_type, original_storage_uri, original_sha256,
           title, document_type, owner_id, classification, allowed_roles, allowed_channels, status, approval_status, content_markdown,
           embedding_model_version, supersedes_version_id, created_by, source_kind
         ) VALUES ($1, $2, $3, $4, 'text/markdown', $5, $6, $7, $8, $9, $10::platform.data_classification,
                   $11::text[], $12::channel.channel_type[], 'DRAFT', 'PENDING', $13, $14, $15, $9, 'MANUAL_MARKDOWN')
         RETURNING id`,
        [user.tenantId, documentId, nextNo, p.original_file_name.replace(/\.[^.]+$/, '.md'), original.uri, original.sha256, p.title,
          p.document_type, user.userId, p.classification, p.allowed_roles, p.allowed_channels, body.contentMarkdown, this.embeddings.modelCode, p.id],
      );
      const versionId = verRes.rows[0].id;
      const { quality, chunkIds } = await this.processManual(client, user.tenantId, documentId, versionId, p.title, body.contentMarkdown);
      await this.audit(client, user, 'KNOWLEDGE_VERSION_CREATED', versionId, { documentId, versionNumber: nextNo, chunks: chunkIds.length, quality: quality.status }, body.changeSummary);
      const version = (await client.query(`SELECT * FROM knowledge.knowledge_document_versions WHERE id = $1`, [versionId])).rows[0];
      return { version, chunkCount: chunkIds.length, piiWarnings: detectPii(body.contentMarkdown), quality };
    });
  }

  /**
   * Carga de un archivo (Fase 6). Validación estructural síncrona; si pasa, el original se guarda
   * cifrado y la versión queda en PROCESSING con una tarea para el worker (antivirus, extracción).
   * Un archivo rechazado NO se almacena, pero queda registrado (hash, formato y motivo).
   */
  async upload(user: AuthUser, file: UploadedFileLike | undefined, rawMeta: string | undefined, documentId?: string) {
    if (!file?.buffer) throw new BadRequestException('Adjunte el archivo en el campo «file»');
    if (documentId) assertUuid(documentId, 'Documento');
    let meta: UploadMeta;
    try {
      const parsed = uploadMetaSchema.safeParse(rawMeta ? JSON.parse(rawMeta) : {});
      if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
      meta = parsed.data;
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      throw new BadRequestException('El campo «metadata» debe ser JSON válido');
    }
    if (!documentId && (!meta.title || !meta.allowedRoles)) {
      throw new BadRequestException('Un documento nuevo requiere título y roles permitidos (ACL explícita)');
    }
    const sha256 = createHash('sha256').update(file.buffer).digest('hex');
    const inspection = inspectUpload(file.buffer, file.originalname, file.mimetype, inspectionLimits());

    if (!inspection.accepted) {
      const rejected = await this.db.withTenantTx(this.ctx(user), async (client) => {
        if (documentId && !(await client.query(`SELECT 1 FROM knowledge.knowledge_documents WHERE id = $1`, [documentId])).rows[0]) {
          throw new NotFoundException(`Documento ${documentId} no encontrado`);
        }
        const r = await client.query<{ id: string }>(
          `INSERT INTO knowledge.knowledge_source_files (tenant_id, document_id, uploaded_by, original_file_name, extension, declared_mime,
             detected_mime, detected_format, size_bytes, sha256, status, rejection_code, av_result, active_content, container_stats, correlation_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'REJECTED', $11, 'NOT_SCANNED', $12::jsonb, $13::jsonb, $14) RETURNING id`,
          [user.tenantId, documentId ?? null, user.userId, inspection.safeFileName, inspection.extension, file.mimetype || null,
            inspection.detectedMime, inspection.format, file.size, sha256, inspection.rejection!.code,
            JSON.stringify(inspection.activeContent), JSON.stringify(inspection.containerStats), user.correlationId],
        );
        return r.rows[0].id;
      });
      throw new UnprocessableEntityException({
        message: `Archivo rechazado: ${inspection.rejection!.detail}`,
        code: inspection.rejection!.code,
        extensions: { sourceFileId: rejected, sha256, format: inspection.format },
      });
    }

    const stored = await this.store.put(user.tenantId, 'original', file.buffer);
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      let docId = documentId;
      let base: Awaited<ReturnType<KnowledgeService['previousForNewVersion']>> | null = null;
      if (docId) {
        const d = (await client.query<{ data_origin: string }>(`SELECT data_origin FROM knowledge.knowledge_documents WHERE id = $1`, [docId])).rows[0];
        if (!d) throw new NotFoundException(`Documento ${docId} no encontrado`);
        if (d.data_origin !== 'OPERATIONAL') throw new ConflictException('Un documento de demostración no admite versiones nuevas: cree un documento operativo');
        base = await this.previousForNewVersion(client, docId);
      } else {
        const code = `DOC-${Date.now().toString(36).toUpperCase()}${randomBytes(2).toString('hex').toUpperCase()}`;
        docId = (await client.query<{ id: string }>(
          `INSERT INTO knowledge.knowledge_documents (tenant_id, document_code, title, document_type, owner_id, classification, created_by,
             language, jurisdiction) VALUES ($1, $2, $3, $4, $5, $6::platform.data_classification, $5, $7, $8) RETURNING id`,
          [user.tenantId, code, meta.title, meta.documentType ?? 'POLICY', user.userId, meta.classification ?? 'INTERNAL',
            meta.language ?? 'es', meta.jurisdiction ?? 'DEFAULT'],
        )).rows[0].id;
      }
      const sf = (await client.query<{ id: string }>(
        `INSERT INTO knowledge.knowledge_source_files (tenant_id, document_id, uploaded_by, original_file_name, extension, declared_mime,
           detected_mime, detected_format, size_bytes, sha256, storage_uri, storage_kind, encryption_key_id, status, active_content,
           container_stats, correlation_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'RECEIVED', $14::jsonb, $15::jsonb, $16) RETURNING id`,
        [user.tenantId, docId, user.userId, inspection.safeFileName, inspection.extension, file.mimetype || null, inspection.detectedMime,
          inspection.format, file.size, stored.sha256, stored.uri, stored.kind, stored.keyId, JSON.stringify(inspection.activeContent),
          JSON.stringify(inspection.containerStats), user.correlationId],
      )).rows[0].id;
      const version = (await client.query<{ id: string; version_number: number }>(
        `INSERT INTO knowledge.knowledge_document_versions (
           tenant_id, document_id, version_number, source_file_id, original_file_name, original_mime_type, original_storage_uri,
           original_sha256, title, document_type, owner_id, classification, language, jurisdiction, allowed_roles, allowed_queues,
           allowed_channels, valid_from, valid_to, review_due_at, status, approval_status, embedding_model_version,
           supersedes_version_id, created_by, source_kind)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::platform.data_classification, $13, $14, $15::text[], $16::uuid[],
                 $17::channel.channel_type[], COALESCE($18::timestamptz, now()), $19, $20, 'PROCESSING', 'PENDING', $21, $22, $11, 'FILE_UPLOAD')
         RETURNING id, version_number`,
        [user.tenantId, docId, (base?.version_number ?? 0) + 1, sf, inspection.safeFileName, inspection.detectedMime, stored.uri, stored.sha256,
          meta.title ?? base?.title, meta.documentType ?? base?.document_type ?? 'POLICY', user.userId,
          meta.classification ?? base?.classification ?? 'INTERNAL', meta.language ?? base?.language ?? 'es',
          meta.jurisdiction ?? base?.jurisdiction ?? 'DEFAULT', meta.allowedRoles ?? base?.allowed_roles,
          meta.allowedQueues ?? base?.allowed_queues ?? [], meta.allowedChannels ?? base?.allowed_channels ?? ['WHATSAPP', 'WEB_CHAT'],
          meta.validFrom ?? null, meta.validTo ?? null, meta.reviewDueAt ?? null, this.embeddings.modelCode, base?.id ?? null],
      )).rows[0];
      const job = (await client.query<{ id: string }>(
        `INSERT INTO knowledge.document_ingestion_jobs (tenant_id, document_version_id, source_file_id, stage, status, correlation_id)
         VALUES ($1, $2, $3, 'AV_SCAN', 'QUEUED', $4) RETURNING id`,
        [user.tenantId, version.id, sf, user.correlationId],
      )).rows[0].id;
      await this.audit(client, user, base ? 'KNOWLEDGE_VERSION_UPLOADED' : 'KNOWLEDGE_DOCUMENT_UPLOADED', version.id,
        { documentId: docId, versionNumber: version.version_number, sourceFileId: sf, format: inspection.format, sizeBytes: file.size, sha256: stored.sha256 },
        meta.changeSummary);
      return { documentId: docId, versionId: version.id, versionNumber: version.version_number, sourceFileId: sf, jobId: job,
        status: 'PROCESSING', format: inspection.format, sha256: stored.sha256, sizeBytes: file.size, activeContent: inspection.activeContent };
    });
  }

  /** Revisión: original (metadatos, antivirus, unidades por página/hoja/diapositiva) frente al Markdown normalizado. */
  async review(user: AuthUser, versionId: string) {
    assertUuid(versionId, 'Versión');
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      const v = (await client.query(
        `SELECT v.id, v.document_id, v.version_number, v.title, v.document_type, v.classification, v.language, v.jurisdiction, v.status,
                v.approval_status, v.source_kind, v.extraction_mode, v.quality_status, v.quality_findings, v.quality_acknowledged_by,
                v.quality_acknowledged_at, v.quality_ack_reason, v.allowed_roles, v.allowed_queues, v.allowed_channels, v.valid_from,
                v.valid_to, v.review_due_at, v.parser_version, v.ingestion_version, v.ocr_applied, v.ocr_confidence,
                v.embedding_model_version, v.original_file_name, v.original_mime_type, v.original_sha256, v.content_markdown,
                v.created_by, v.approved_by, v.published_at, v.revoked_at, v.revocation_reason, v.supersedes_version_id,
                v.data_origin, (v.data_origin <> 'OPERATIONAL') AS is_demo, v.owner_id,
                m.is_production AS embedding_is_production, m.description AS embedding_description
           FROM knowledge.knowledge_document_versions v
           LEFT JOIN knowledge.embedding_models m ON m.code = v.embedding_model_version
          WHERE v.id = $1`, [versionId])).rows[0];
      if (!v) throw new NotFoundException(`Versión ${versionId} no encontrada`);
      await recordSensitiveRead(client, user, 'KNOWLEDGE_VERSION_REVIEWED', 'knowledge.knowledge_document_versions', versionId, { classification: v.classification });
      const file = v.source_kind === 'FILE_UPLOAD' ? (await client.query(
        `SELECT id, original_file_name, extension, declared_mime, detected_mime, detected_format, size_bytes, sha256, storage_kind,
                status, rejection_code, av_engine, av_engine_version, av_result, av_signature, av_scanned_at, active_content, container_stats, created_at
           FROM knowledge.knowledge_source_files WHERE id = (SELECT source_file_id FROM knowledge.knowledge_document_versions WHERE id = $1)`,
        [versionId])).rows[0] ?? null : null;
      const jobs = (await client.query(
        `SELECT id, stage, status, attempts, av_scan_result, parser_version, pii_entities_detected, quality_warnings, metrics, error_message,
                started_at, completed_at, next_attempt_at FROM knowledge.document_ingestion_jobs WHERE document_version_id = $1 ORDER BY created_at DESC`,
        [versionId])).rows;
      const artifacts = (await client.query<{ artifact_type: string; storage_uri: string; sha256_hash: string; size_bytes: string }>(
        `SELECT artifact_type, storage_uri, sha256_hash, size_bytes, created_at FROM knowledge.document_extraction_artifacts
          WHERE document_version_id = $1 ORDER BY created_at`, [versionId])).rows;
      let units: unknown[] = [];
      const structure = artifacts.find((a) => a.artifact_type === 'STRUCTURE_JSON' && a.storage_uri.startsWith('dev-local-encrypted://'));
      if (structure) {
        const parsed = JSON.parse((await this.store.get(user.tenantId, structure.storage_uri, structure.sha256_hash)).toString('utf8'));
        units = (parsed.units ?? []).slice(0, 300);
      }
      const chunks = (await client.query(
        `SELECT id, chunk_index, section_title, section_path, left(content_text, 400) AS content_preview, token_count, page_number, sheet_name,
                cell_range, slide_number, table_identifier, locator_metadata, is_active
           FROM knowledge.document_chunks WHERE document_version_id = $1 ORDER BY chunk_index LIMIT 300`, [versionId])).rows;
      return {
        version: v,
        sourceFile: file,
        jobs,
        artifacts: artifacts.map((a) => ({ type: a.artifact_type, sha256: a.sha256_hash, sizeBytes: a.size_bytes })),
        originalUnits: units,
        markdown: v.content_markdown,
        chunks,
        embeddings: { model: v.embedding_model_version, isProduction: Boolean(v.embedding_is_production),
          notice: v.embedding_is_production ? null : 'Vectores deterministas de desarrollo: integración con un proveedor de embeddings pendiente (Fase 7)' },
      };
    });
  }

  /** Concesión de descarga del original: un solo uso, corta duración y auditada. */
  async createDownloadGrant(user: AuthUser, versionId: string) {
    assertUuid(versionId, 'Versión');
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      const v = (await client.query<{
        id: string; created_by: string; owner_id: string; classification: string; allowed_roles: string[]; source_file_id: string | null;
        original_storage_uri: string; original_sha256: string; original_file_name: string; data_origin: string;
      }>(
        `SELECT id, created_by, owner_id, classification::text, allowed_roles, source_file_id, original_storage_uri, original_sha256,
                original_file_name, data_origin FROM knowledge.knowledge_document_versions WHERE id = $1`, [versionId])).rows[0];
      if (!v) throw new NotFoundException(`Versión ${versionId} no encontrada`);
      const isAuthor = v.created_by === user.userId || v.owner_id === user.userId;
      const roleAllowed = v.allowed_roles.some((r) => user.roles.includes(r)) && ['PUBLIC', 'INTERNAL'].includes(v.classification);
      if (!isAuthor && !hasPermission(user, PERMISSIONS.KNOWLEDGE_PUBLISH) && !roleAllowed) {
        throw new ForbiddenException('No está autorizado a descargar el original de este documento');
      }
      let uri = v.original_storage_uri;
      let sha = v.original_sha256;
      let size: number | null = null;
      let fileName = v.original_file_name;
      if (v.source_file_id) {
        const f = (await client.query<{ status: string; storage_uri: string; sha256: string; size_bytes: string; original_file_name: string }>(
          `SELECT status, storage_uri, sha256, size_bytes, original_file_name FROM knowledge.knowledge_source_files WHERE id = $1`, [v.source_file_id])).rows[0];
        if (!f || f.status !== 'CLEAN') throw new ConflictException('El original está en cuarentena o pendiente de antivirus: no se puede descargar');
        ({ storage_uri: uri, sha256: sha, original_file_name: fileName } = f);
        size = Number(f.size_bytes);
      }
      if (!uri?.startsWith('dev-local-encrypted://')) {
        throw new NotFoundException('Esta versión no tiene un original almacenado (dato heredado o de demostración)');
      }
      const token = randomBytes(32).toString('base64url');
      const ttl = downloadTtlSeconds();
      const g = (await client.query<{ id: string; expires_at: string }>(
        `INSERT INTO knowledge.knowledge_download_grants (tenant_id, document_version_id, source_file_id, object_kind, storage_uri, file_name,
           sha256, size_bytes, granted_to, token_sha256, expires_at, correlation_id)
         VALUES ($1, $2, $3, 'ORIGINAL', $4, $5, $6, $7, $8, $9, now() + make_interval(secs => $10), $11) RETURNING id, expires_at`,
        [user.tenantId, versionId, v.source_file_id, uri, fileName, sha, size, user.userId, createHash('sha256').update(token).digest('hex'),
          ttl, user.correlationId])).rows[0];
      return { grantId: g.id, url: `/api/v1/knowledge/downloads/${token}`, expiresAt: g.expires_at, sha256: sha, fileName, singleUse: true };
    });
  }

  /** Consumo del token (sin JWT): la base lo marca usado de forma atómica y audita la descarga. */
  async consumeDownload(token: string) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new NotFoundException('Enlace de descarga inválido');
    const r = (await this.db.authQuery<{ result: string; tenant_id: string; storage_uri: string; file_name: string; sha256: string }>(
      `SELECT * FROM knowledge.consume_download_grant($1)`, [createHash('sha256').update(token).digest('hex')])).rows[0];
    if (!r || r.result === 'NOT_FOUND') throw new NotFoundException('Enlace de descarga inválido');
    if (r.result !== 'OK') throw new GoneException(r.result === 'CONSUMED' ? 'El enlace ya se usó' : 'El enlace venció');
    const content = await this.store.get(r.tenant_id, r.storage_uri, r.sha256);
    return { content, fileName: r.file_name, sha256: r.sha256 };
  }

  async transitionLatestVersion(
    user: AuthUser,
    documentId: string,
    targetStatus: 'IN_REVIEW' | 'APPROVED' | 'PUBLISHED' | 'REVOKED',
    reason?: string,
    acknowledgeQualityWarnings = false,
  ) {
    assertUuid(documentId, 'Documento');
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      const latest = await client.query<{ id: string; quality_status: string }>(
        `SELECT id, quality_status FROM knowledge.knowledge_document_versions WHERE document_id = $1 ORDER BY version_number DESC LIMIT 1`,
        [documentId],
      );
      if (!latest.rows[0]) throw new NotFoundException(`Versión para documento ${documentId} no encontrada`);
      const versionId = latest.rows[0].id;
      let res;
      if (targetStatus === 'IN_REVIEW') {
        res = await client.query(
          `UPDATE knowledge.knowledge_document_versions SET status = 'IN_REVIEW', approval_status = 'SUBMITTED' WHERE id = $1 RETURNING *`,
          [versionId],
        );
      } else if (targetStatus === 'APPROVED') {
        // Dispara SoD (created_by <> approved_by) y las compuertas de calidad/ACL/antivirus (script 29)
        const ack = acknowledgeQualityWarnings && latest.rows[0].quality_status === 'WARNINGS';
        res = await client.query(
          `UPDATE knowledge.knowledge_document_versions
              SET status = 'APPROVED', approved_by = $2, approval_status = 'APPROVED',
                  quality_acknowledged_by = CASE WHEN $3 THEN $2::uuid END, quality_acknowledged_at = CASE WHEN $3 THEN now() END,
                  quality_ack_reason = CASE WHEN $3 THEN $4 END
            WHERE id = $1 RETURNING *`,
          [versionId, user.userId, ack, reason ?? null],
        );
      } else if (targetStatus === 'PUBLISHED') {
        // Solo una versión vigente: la publicada anterior pasa a EXPIRED (sus fragmentos dejan de recuperarse)
        await client.query(
          `UPDATE knowledge.knowledge_document_versions SET status = 'EXPIRED' WHERE document_id = $1 AND status = 'PUBLISHED' AND id <> $2`,
          [documentId, versionId],
        );
        res = await client.query(
          `UPDATE knowledge.knowledge_document_versions SET status = 'PUBLISHED', published_by = $2 WHERE id = $1 RETURNING *`,
          [versionId, user.userId],
        );
      } else {
        res = await client.query(
          `UPDATE knowledge.knowledge_document_versions SET status = 'REVOKED', revoked_by = $2, revocation_reason = $3 WHERE id = $1 RETURNING *`,
          [versionId, user.userId, reason ?? 'Revocado desde Knowledge Studio'],
        );
      }
      await this.audit(client, user, `KNOWLEDGE_VERSION_${targetStatus}`, versionId,
        { documentId, status: targetStatus, qualityAcknowledged: targetStatus === 'APPROVED' ? Boolean(res.rows[0]?.quality_acknowledged_by) : undefined }, reason);
      return res.rows[0];
    });
  }

  async searchHybrid(user: AuthUser, q: string, channelType?: string, limit = 6) {
    if (!q || q.trim().length < 2) {
      throw new BadRequestException('El parámetro de búsqueda q debe tener al menos 2 caracteres');
    }
    const [queryVec] = await this.embeddings.embed([q]);
    // GAP-M09-001: antes se añadían AGENT y AI_BOT a todo usuario, ampliando su acceso documental.
    const actorRoles = Array.from(new Set(user.roles));
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      const res = await client.query(
        `SELECT * FROM knowledge.search_chunks_hybrid(
           p_tenant_id       => $1::uuid,
           p_query_text      => $2::text,
           p_query_embedding => $3::vector(1536),
           p_embedding_model => $4::text,
           p_actor_roles     => $5::text[],
           p_queue_id        => NULL,
           p_channel_type    => $6::channel.channel_type,
           p_limit           => $7::integer
         )`,
        [user.tenantId, q.trim(), toPgVector(queryVec), this.embeddings.modelCode, actorRoles, channelType ?? null, Math.min(Math.max(limit, 1), 20)],
      );
      return {
        query: q.trim(),
        embeddingModel: this.embeddings.modelCode,
        embeddingIsProduction: this.embeddings.isProduction,
        aclRolesApplied: actorRoles,
        results: res.rows,
      };
    });
  }
}

function assertUuid(v: string, label: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) throw new NotFoundException(`${label} ${v} no encontrado`);
}

@ApiTags('Knowledge Studio & Hybrid RAG')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1/knowledge')
export class KnowledgeController {
  constructor(@Inject(KnowledgeService) private readonly service: KnowledgeService) {}

  @Get('documents')
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE, PERMISSIONS.KNOWLEDGE_EDIT, PERMISSIONS.KNOWLEDGE_PUBLISH, PERMISSIONS.CONVERSATION_MONITOR)
  @ApiOperation({ summary: 'Lista documentos de Knowledge Studio con versión vigente, calidad, antivirus y estado SoD' })
  list(
    @CurrentUser() user: AuthUser,
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('origin') origin?: string,
  ) {
    return this.service.listDocuments(user, search, status, limit ? Number(limit) : 25, offset ? Number(offset) : 0, origin);
  }

  @Get('search')
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE, PERMISSIONS.KNOWLEDGE_EDIT, PERMISSIONS.KNOWLEDGE_PUBLISH, PERMISSIONS.CONVERSATION_MONITOR)
  @ApiOperation({ summary: 'Búsqueda RAG híbrida (pgvector + tsvector español + filtro ACL previo)' })
  search(@CurrentUser() user: AuthUser, @Query('q') q: string, @Query('channelType') channelType?: string, @Query('limit') limit?: string) {
    return this.service.searchHybrid(user, q, channelType, limit ? Number(limit) : 6);
  }

  @Get('documents/:id')
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE, PERMISSIONS.KNOWLEDGE_EDIT, PERMISSIONS.KNOWLEDGE_PUBLISH, PERMISSIONS.CONVERSATION_MONITOR)
  getOne(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.getDocumentById(user, id);
  }

  @Post('documents')
  @RequirePermissions(PERMISSIONS.KNOWLEDGE_EDIT)
  @ApiOperation({ summary: 'Crea documento en borrador desde Markdown: original cifrado, normalización, calidad y fragmentos' })
  create(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const parsed = createDocSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.createDocument(user, parsed.data);
  }

  @Post('uploads')
  @HttpCode(202)
  @RequirePermissions(PERMISSIONS.KNOWLEDGE_EDIT)
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Carga un archivo (PDF, DOCX, XLSX, PPTX, CSV, TXT, Markdown, HTML): validación, original privado cifrado y tarea de ingestión' })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: maxUploadBytes(), files: 1, fields: 5, fieldSize: 20_000 } }))
  upload(@CurrentUser() user: AuthUser, @UploadedFile() file: UploadedFileLike | undefined, @Body('metadata') metadata?: string) {
    return this.service.upload(user, file, metadata);
  }

  @Post('documents/:id/uploads')
  @HttpCode(202)
  @RequirePermissions(PERMISSIONS.KNOWLEDGE_EDIT)
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Nueva versión desde un archivo (hereda ACL y metadatos salvo que se indiquen)' })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: maxUploadBytes(), files: 1, fields: 5, fieldSize: 20_000 } }))
  uploadVersion(@CurrentUser() user: AuthUser, @Param('id') id: string, @UploadedFile() file: UploadedFileLike | undefined,
    @Body('metadata') metadata?: string) {
    return this.service.upload(user, file, metadata, id);
  }

  @Get('versions/:versionId/review')
  @RequirePermissions(PERMISSIONS.KNOWLEDGE_EDIT, PERMISSIONS.KNOWLEDGE_PUBLISH)
  @ApiOperation({ summary: 'Original frente a Markdown normalizado: antivirus, calidad, unidades del original, fragmentos y localizadores' })
  review(@CurrentUser() user: AuthUser, @Param('versionId') versionId: string) {
    return this.service.review(user, versionId);
  }

  @Post('versions/:versionId/original/download-grant')
  @RequirePermissions(PERMISSIONS.KNOWLEDGE_EDIT, PERMISSIONS.KNOWLEDGE_PUBLISH)
  @ApiOperation({ summary: 'Enlace de descarga del original: un solo uso, corta duración, auditado' })
  downloadGrant(@CurrentUser() user: AuthUser, @Param('versionId') versionId: string) {
    return this.service.createDownloadGrant(user, versionId);
  }

  @Post('documents/:id/versions')
  @RequirePermissions(PERMISSIONS.KNOWLEDGE_EDIT)
  @ApiOperation({ summary: 'Crea una nueva versión en borrador (Markdown) sin alterar la historia publicada' })
  newVersion(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    const parsed = newVersionSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.createNewVersion(user, id, parsed.data);
  }

  @Post('documents/:id/submit-review')
  @RequirePermissions(PERMISSIONS.KNOWLEDGE_EDIT)
  submitReview(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.transitionLatestVersion(user, id, 'IN_REVIEW');
  }

  @Post('documents/:id/approve')
  @RequirePermissions(PERMISSIONS.KNOWLEDGE_PUBLISH)
  @ApiOperation({ summary: 'Aprueba (SoD, calidad verificada, antivirus limpio, ACL explícita); las advertencias de calidad se reconocen con motivo' })
  approve(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    const parsed = approveSchema.safeParse(body ?? {});
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.transitionLatestVersion(user, id, 'APPROVED', parsed.data.reason, parsed.data.acknowledgeQualityWarnings ?? false);
  }

  @Post('documents/:id/publish')
  @RequirePermissions(PERMISSIONS.KNOWLEDGE_PUBLISH)
  @ApiOperation({ summary: 'Publica versión inmutable y habilita chunks en búsqueda RAG' })
  publish(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.transitionLatestVersion(user, id, 'PUBLISHED');
  }

  @Post('documents/:id/revoke')
  @RequirePermissions(PERMISSIONS.KNOWLEDGE_PUBLISH)
  @ApiOperation({ summary: 'Revoca la versión e invalida chunks/embeddings en cascada (no hay caché de recuperación)' })
  revoke(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    const parsed = revokeSchema.safeParse(body ?? {});
    return this.service.transitionLatestVersion(user, id, 'REVOKED', parsed.success ? parsed.data.reason : 'Revocado por administrador');
  }
}

/**
 * Descarga con token (sin JWT): el enlace es la credencial, de un solo uso y corta duración.
 * Siempre como adjunto, sin interpretación del navegador (nosniff, CSP sandbox) y sin caché.
 */
@ApiTags('Knowledge Studio & Hybrid RAG')
@Controller('api/v1/knowledge/downloads')
export class KnowledgeDownloadController {
  constructor(@Inject(KnowledgeService) private readonly service: KnowledgeService) {}

  @Get(':token')
  @ApiOperation({ summary: 'Descarga el original con un enlace de un solo uso' })
  async download(@Param('token') token: string, @Res() res: Response) {
    const { content, fileName, sha256 } = await this.service.consumeDownload(token);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName.replace(/[^\w.\- ]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-SHA256', sha256);
    res.status(200).end(content);
  }
}

@Module({
  controllers: [KnowledgeController, KnowledgeDownloadController],
  providers: [
    KnowledgeService,
    { provide: KNOWLEDGE_STORE, useFactory: () => loadKnowledgeStoreFromEnv() },
    { provide: KNOWLEDGE_EMBEDDINGS, useFactory: () => loadEmbeddingProvider() },
  ],
  exports: [KnowledgeService],
})
export class KnowledgeModule {}
