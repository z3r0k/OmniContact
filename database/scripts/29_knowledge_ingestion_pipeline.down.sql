-- ============================================================================
-- Reversión del script 29 (Knowledge Studio — pipeline documental, Fase 6).
--
-- Se NIEGA a revertir si ya hay información operativa de la Fase 6 (archivos cargados,
-- concesiones de descarga o versiones creadas con el pipeline): perderla rompería la
-- trazabilidad. En ese caso, restaure el respaldo previo (pg_restore).
-- Restaura: etiquetas de embeddings, source_file_id original, resultado de antivirus del seed,
-- restricciones previas y permisos DELETE. No borra versiones, fragmentos ni documentos.
-- ============================================================================

BEGIN;

DO $$
DECLARE
    n_files INT; n_grants INT; n_versions INT;
BEGIN
    IF to_regclass('knowledge.knowledge_source_files') IS NULL THEN
        RAISE EXCEPTION 'El script 29 no está aplicado';
    END IF;
    SELECT count(*) INTO n_files FROM knowledge.knowledge_source_files WHERE data_origin = 'OPERATIONAL';
    SELECT count(*) INTO n_grants FROM knowledge.knowledge_download_grants;
    SELECT count(*) INTO n_versions FROM knowledge.knowledge_document_versions
     WHERE data_origin = 'OPERATIONAL' AND source_kind IN ('MANUAL_MARKDOWN', 'FILE_UPLOAD');
    IF n_files + n_grants + n_versions > 0 THEN
        RAISE EXCEPTION 'Reversión bloqueada: hay información de la Fase 6 (% archivo(s); % concesión(es) de descarga; % versión(es) del pipeline). Respáldela y restaure el respaldo previo.',
            n_files, n_grants, n_versions;
    END IF;
END
$$;

-- Disparadores y funciones nuevas
DROP TRIGGER IF EXISTS trg_knowledge_version_gates ON knowledge.knowledge_document_versions;
DROP TRIGGER IF EXISTS trg_knowledge_chunk_guard ON knowledge.document_chunks;
DROP TRIGGER IF EXISTS trg_knowledge_embedding_guard ON knowledge.document_chunk_embeddings;
DO $$
DECLARE
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['knowledge_source_files', 'document_ingestion_jobs', 'knowledge_document_versions', 'knowledge_download_grants']
    LOOP
        IF to_regclass('knowledge.' || t) IS NOT NULL THEN
            EXECUTE format('DROP TRIGGER IF EXISTS trg_%s_audit ON knowledge.%I', t, t);
        END IF;
    END LOOP;
    FOREACH t IN ARRAY ARRAY['knowledge_documents', 'document_ingestion_jobs', 'document_extraction_artifacts']
    LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS trg_%s_seed_origin ON knowledge.%I', t, t);
    END LOOP;
END
$$;

-- Restaurar datos sin disparar triggers (no altera updated_at)
SET LOCAL session_replication_role = replica;

-- Embeddings: etiqueta original
ALTER TABLE knowledge.document_chunk_embeddings DROP CONSTRAINT IF EXISTS fk_kemb_model;
ALTER TABLE knowledge.knowledge_document_versions DROP CONSTRAINT IF EXISTS fk_kver_embedding_model;
UPDATE knowledge.document_chunk_embeddings SET embedding_model_version = legacy_model_label WHERE legacy_model_label IS NOT NULL;
UPDATE knowledge.knowledge_document_versions SET embedding_model_version = legacy_embedding_model_version
 WHERE legacy_embedding_model_version IS NOT NULL;
ALTER TABLE knowledge.document_chunk_embeddings DROP COLUMN IF EXISTS legacy_model_label;

-- Versiones: source_file_id original (identificador NOT NULL con valor por defecto)
ALTER TABLE knowledge.knowledge_document_versions
    DROP CONSTRAINT IF EXISTS fk_kver_source_file,
    DROP CONSTRAINT IF EXISTS fk_kver_quality_ack,
    DROP CONSTRAINT IF EXISTS ck_kver_data_origin,
    DROP CONSTRAINT IF EXISTS ck_kver_source_kind,
    DROP CONSTRAINT IF EXISTS ck_kver_extraction_mode,
    DROP CONSTRAINT IF EXISTS ck_kver_quality_status,
    DROP CONSTRAINT IF EXISTS ck_kver_upload_has_file;
UPDATE knowledge.knowledge_document_versions SET source_file_id = legacy_source_file_id WHERE legacy_source_file_id IS NOT NULL;
UPDATE knowledge.knowledge_document_versions SET source_file_id = gen_random_uuid() WHERE source_file_id IS NULL;
ALTER TABLE knowledge.knowledge_document_versions
    ALTER COLUMN source_file_id SET DEFAULT gen_random_uuid(),
    ALTER COLUMN source_file_id SET NOT NULL,
    DROP COLUMN IF EXISTS data_origin,
    DROP COLUMN IF EXISTS source_kind,
    DROP COLUMN IF EXISTS extraction_mode,
    DROP COLUMN IF EXISTS quality_status,
    DROP COLUMN IF EXISTS quality_findings,
    DROP COLUMN IF EXISTS quality_acknowledged_by,
    DROP COLUMN IF EXISTS quality_acknowledged_at,
    DROP COLUMN IF EXISTS quality_ack_reason,
    DROP COLUMN IF EXISTS legacy_source_file_id,
    DROP COLUMN IF EXISTS legacy_embedding_model_version;
ALTER TABLE knowledge.knowledge_documents DROP CONSTRAINT IF EXISTS ck_kdoc_data_origin, DROP COLUMN IF EXISTS data_origin;

-- Tareas y artefactos: resultado declarado por el seed y restricciones previas
UPDATE knowledge.document_ingestion_jobs SET av_scan_result = legacy_av_scan_result WHERE legacy_av_scan_result IS NOT NULL;
ALTER TABLE knowledge.document_ingestion_jobs
    DROP CONSTRAINT IF EXISTS fk_kjob_source_file,
    DROP CONSTRAINT IF EXISTS ck_kjob_data_origin,
    DROP CONSTRAINT IF EXISTS document_ingestion_jobs_stage_check,
    DROP CONSTRAINT IF EXISTS document_ingestion_jobs_status_check,
    DROP COLUMN IF EXISTS source_file_id,
    DROP COLUMN IF EXISTS attempts,
    DROP COLUMN IF EXISTS max_attempts,
    DROP COLUMN IF EXISTS next_attempt_at,
    DROP COLUMN IF EXISTS locked_until,
    DROP COLUMN IF EXISTS metrics,
    DROP COLUMN IF EXISTS data_origin,
    DROP COLUMN IF EXISTS correlation_id,
    DROP COLUMN IF EXISTS legacy_av_scan_result;
DROP INDEX IF EXISTS knowledge.ix_kjob_queue;
ALTER TABLE knowledge.document_ingestion_jobs ADD CONSTRAINT document_ingestion_jobs_stage_check CHECK (stage = ANY (ARRAY[
    'AV_SCAN'::text, 'EXTRACT'::text, 'OCR'::text, 'MARKDOWN_CONVERT'::text, 'PII_SCAN'::text, 'CHUNK'::text, 'EMBED'::text,
    'GOLDEN_TEST'::text, 'COMPLETED'::text]));
ALTER TABLE knowledge.document_ingestion_jobs ADD CONSTRAINT document_ingestion_jobs_status_check CHECK (status = ANY (ARRAY[
    'QUEUED'::text, 'RUNNING'::text, 'SUCCEEDED'::text, 'FAILED'::text, 'QUARANTINED'::text]));
ALTER TABLE knowledge.document_extraction_artifacts
    DROP CONSTRAINT IF EXISTS ck_kart_data_origin,
    DROP CONSTRAINT IF EXISTS document_extraction_artifacts_artifact_type_check,
    DROP COLUMN IF EXISTS data_origin,
    DROP COLUMN IF EXISTS size_bytes;
ALTER TABLE knowledge.document_extraction_artifacts ADD CONSTRAINT document_extraction_artifacts_artifact_type_check CHECK (artifact_type = ANY (ARRAY[
    'MARKDOWN'::text, 'PAGE_JSON'::text, 'SHEET_TABLE'::text, 'SLIDE_TEXT'::text, 'OCR_REPORT'::text, 'PII_REPORT'::text]));

SET LOCAL session_replication_role = origin;

-- Tablas y funciones nuevas
DROP TABLE IF EXISTS knowledge.knowledge_download_grants;
DROP TABLE IF EXISTS knowledge.knowledge_source_files;
DROP TABLE IF EXISTS knowledge.embedding_models;
DROP FUNCTION IF EXISTS knowledge.consume_download_grant(TEXT);
DROP FUNCTION IF EXISTS knowledge.ingestion_pending_tenants();
DROP FUNCTION IF EXISTS knowledge.log_knowledge_change();
DROP FUNCTION IF EXISTS knowledge.enforce_ingestion_gates();
DROP FUNCTION IF EXISTS knowledge.guard_chunk();
DROP FUNCTION IF EXISTS knowledge.guard_source_file();
DROP FUNCTION IF EXISTS knowledge.guard_download_grant();
DROP FUNCTION IF EXISTS knowledge.mark_seed_origin();
DROP FUNCTION IF EXISTS knowledge.session_is_superuser();

-- Permisos previos
GRANT DELETE ON knowledge.document_ingestion_jobs, knowledge.document_extraction_artifacts, knowledge.knowledge_document_versions,
    knowledge.document_chunks, knowledge.document_chunk_embeddings, knowledge.knowledge_publication_events
    TO omnicontact_app, omnicontact_worker;

COMMIT;
