import { PoolClient } from 'pg';
import { blocksToMarkdown, chunkBlocks, ExtractionResult, INGESTION_VERSION, QualityReport } from './document-model';
import { EmbeddingProvider, toPgVector } from './embeddings';
import { KnowledgeObjectStore } from './storage';

export interface VersionTarget {
  tenantId: string;
  documentId: string;
  versionId: string;
  title: string;
}

export interface PersistedExtraction {
  markdown: string;
  markdownUri: string;
  chunkIds: string[];
  artifacts: Record<string, { uri: string; sha256: string }>;
}

/**
 * Guarda el resultado de una extracción (Fase 6): artefactos cifrados (Markdown normalizado,
 * estructura con localizadores, informe de calidad y de datos personales), fragmentos con su
 * localizador y embeddings con el modelo registrado. La ACL de cada fragmento la copia la base
 * desde la versión. Si la calidad es BLOCKED no se generan fragmentos (no hay qué publicar).
 */
export async function persistExtraction(
  client: PoolClient,
  store: KnowledgeObjectStore,
  embeddings: EmbeddingProvider,
  target: VersionTarget,
  result: ExtractionResult,
  quality: QualityReport,
): Promise<PersistedExtraction> {
  const markdown = blocksToMarkdown(result.blocks);
  const artifacts: Record<string, { uri: string; sha256: string }> = {};
  const save = async (type: string, content: string, metadata: Record<string, unknown>) => {
    const obj = await store.put(target.tenantId, 'artifact', Buffer.from(content, 'utf8'));
    await client.query(
      `INSERT INTO knowledge.document_extraction_artifacts (tenant_id, document_version_id, artifact_type, storage_uri, sha256_hash, size_bytes, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [target.tenantId, target.versionId, type, obj.uri, obj.sha256, obj.sizeBytes, JSON.stringify({ ...metadata, storageKind: obj.kind })],
    );
    artifacts[type] = { uri: obj.uri, sha256: obj.sha256 };
  };
  await save('MARKDOWN', markdown, { parser: result.parser, parserVersion: result.parserVersion });
  await save('STRUCTURE_JSON', JSON.stringify({ format: result.format, blocks: result.blocks, units: result.units, metadata: result.metadata }),
    { blocks: result.blocks.length, units: result.units.length });
  await save('QUALITY_REPORT', JSON.stringify(quality), { status: quality.status, findings: quality.findings.length });
  // Solo conteos por tipo: nunca los valores detectados
  await save('PII_REPORT', JSON.stringify({ entities: quality.stats.pii }), { kinds: Object.keys(quality.stats.pii) });

  const chunkIds: string[] = [];
  if (quality.status !== 'BLOCKED') {
    const drafts = chunkBlocks(target.title, result.blocks);
    const vectors = await embeddings.embed(drafts.map((d) => `${d.sectionTitle} ${d.content}`));
    for (const [i, d] of drafts.entries()) {
      const c = await client.query<{ id: string }>(
        `INSERT INTO knowledge.document_chunks (tenant_id, document_id, document_version_id, chunk_index, section_title, section_path,
           content_text, token_count, page_number, sheet_name, cell_range, slide_number, table_identifier, locator_metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb) RETURNING id`,
        [target.tenantId, target.documentId, target.versionId, d.index, d.sectionTitle.slice(0, 500), d.sectionPath.map((s) => s.slice(0, 200)),
          d.content, d.tokenCount, d.pageNumber, d.sheetName, d.cellRange, d.slideNumber, d.tableIdentifier,
          JSON.stringify({ ...d.locator, format: result.format, parser: result.parser, parserVersion: result.parserVersion })],
      );
      await client.query(
        `INSERT INTO knowledge.document_chunk_embeddings (tenant_id, chunk_id, document_version_id, embedding_model_version, dimensions, embedding)
         VALUES ($1, $2, $3, $4, $5, $6::vector)`,
        [target.tenantId, c.rows[0].id, target.versionId, embeddings.modelCode, embeddings.dimensions, toPgVector(vectors[i])],
      );
      chunkIds.push(c.rows[0].id);
    }
  }
  await client.query(
    `UPDATE knowledge.knowledge_document_versions
        SET content_markdown = $2, markdown_uri = $3, extraction_mode = $4, quality_status = $5, quality_findings = $6::jsonb,
            parser_version = $7, ingestion_version = $8, embedding_model_version = $9, ocr_applied = false, ocr_confidence = NULL
      WHERE id = $1`,
    [target.versionId, markdown, artifacts.MARKDOWN.uri, quality.extractionMode, quality.status, JSON.stringify(quality.findings),
      `${result.parser}@${result.parserVersion}`, INGESTION_VERSION, embeddings.modelCode],
  );
  return { markdown, markdownUri: artifacts.MARKDOWN.uri, chunkIds, artifacts };
}
