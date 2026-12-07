-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x
-- Script 29: Knowledge Studio — pipeline documental seguro (Fase 6, GAP-M08-002 / P06)
--
--  * Archivos fuente: carga autenticada, MIME real, tamaño, SHA-256, antivirus y contenido
--    activo. El original se guarda cifrado en almacenamiento privado; nunca hay URL pública.
--  * Extracción aislada (worker), Markdown normalizado, control de calidad y localizadores
--    (página, hoja, rango, diapositiva, tabla) en cada fragmento.
--  * Compuertas en la base: no se revisa, aprueba ni publica sin calidad verificada, sin
--    antivirus limpio, sin ACL explícita o fuera de vigencia. Una advertencia de calidad la
--    reconoce quien aprueba (distinto de quien redacta).
--  * Descarga del original: concesión de un solo uso y corta duración, auditada.
--  * Embeddings: registro de modelos. Los vectores actuales son DETERMINISTAS de desarrollo
--    (no productivos); se re-etiquetan sin borrar nada. El proveedor real llega en la Fase 7.
--  * Datos del seed: data_origin = 'SEED_DEMO' (sin original verificable). Nada se borra.
--
-- Idempotente y atómico. Reversión: 29_knowledge_ingestion_pipeline.down.sql
-- ============================================================================

BEGIN;

DO $$
BEGIN
    IF to_regprocedure('knowledge.search_chunks_hybrid(uuid,text,vector,text,text[],uuid,channel.channel_type,integer,integer)') IS NULL THEN
        RAISE EXCEPTION 'El script 29 requiere el esquema knowledge con search_chunks_hybrid';
    END IF;
    IF to_regprocedure('platform.current_actor_id()') IS NULL THEN
        RAISE EXCEPTION 'El script 29 requiere platform.current_actor_id()';
    END IF;
END
$$;

CREATE OR REPLACE FUNCTION knowledge.session_is_superuser()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path = pg_catalog
AS $$ SELECT COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), false) $$;

-- 1. Registro de modelos de embeddings ----------------------------------------------------------
CREATE TABLE IF NOT EXISTS knowledge.embedding_models (
    code            TEXT PRIMARY KEY CHECK (code ~ '^[A-Za-z0-9_.:-]{3,80}$'),
    dimensions      SMALLINT NOT NULL CHECK (dimensions > 0),
    is_production   BOOLEAN NOT NULL DEFAULT false,
    provider_ref    TEXT,
    description     TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Un modelo productivo exige un proveedor aprobado (Fase 7)
    CHECK (NOT is_production OR provider_ref IS NOT NULL)
);
INSERT INTO knowledge.embedding_models (code, dimensions, is_production, description)
VALUES ('DEV_DETERMINISTIC_1536_V0', 1536, false,
        'Vectores deterministas por palabras clave, SOLO desarrollo. No son embeddings de un modelo; integración real pendiente (Fase 7).')
ON CONFLICT (code) DO NOTHING;

-- 2. Archivos fuente ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS knowledge.knowledge_source_files (
    tenant_id           UUID NOT NULL,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    document_id         UUID,
    uploaded_by         UUID NOT NULL,
    original_file_name  TEXT NOT NULL CHECK (length(original_file_name) BETWEEN 1 AND 255),
    extension           TEXT NOT NULL,
    declared_mime       TEXT,
    detected_mime       TEXT,
    detected_format     TEXT NOT NULL CHECK (detected_format IN
                        ('PDF', 'DOCX', 'XLSX', 'PPTX', 'CSV', 'TXT', 'MARKDOWN', 'HTML', 'UNKNOWN')),
    size_bytes          BIGINT NOT NULL CHECK (size_bytes >= 0),
    sha256              TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    -- Rechazados en la validación: no se almacenan (storage_uri NULL)
    storage_uri         TEXT,
    storage_kind        TEXT,
    encryption_key_id   TEXT,
    status              TEXT NOT NULL CHECK (status IN ('RECEIVED', 'SCANNING', 'CLEAN', 'QUARANTINED', 'REJECTED')),
    rejection_code      TEXT,
    av_engine           TEXT,
    av_engine_version   TEXT,
    av_result           TEXT NOT NULL DEFAULT 'PENDING' CHECK (av_result IN ('PENDING', 'CLEAN', 'INFECTED', 'ERROR', 'UNAVAILABLE', 'NOT_SCANNED')),
    av_signature        TEXT,
    av_scanned_at       TIMESTAMPTZ,
    active_content      JSONB NOT NULL DEFAULT '[]',
    container_stats     JSONB NOT NULL DEFAULT '{}',
    data_origin         TEXT NOT NULL DEFAULT 'OPERATIONAL' CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV')),
    correlation_id      TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (id),
    FOREIGN KEY (tenant_id, document_id) REFERENCES knowledge.knowledge_documents (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, uploaded_by) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    CHECK ((status = 'REJECTED') = (rejection_code IS NOT NULL AND storage_uri IS NULL)),
    CHECK (status = 'REJECTED' OR (storage_uri IS NOT NULL AND storage_kind IS NOT NULL)),
    CHECK (status <> 'CLEAN' OR av_result = 'CLEAN')
);
CREATE INDEX IF NOT EXISTS ix_knowledge_source_files_doc ON knowledge.knowledge_source_files (tenant_id, document_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_knowledge_source_files_sha ON knowledge.knowledge_source_files (tenant_id, sha256);

CREATE OR REPLACE FUNCTION knowledge.guard_source_file()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Los archivos fuente no se eliminan (trazabilidad)' USING ERRCODE = '55000';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF knowledge.session_is_superuser() THEN
            IF NEW.data_origin = 'OPERATIONAL' THEN NEW.data_origin := 'SEED_DEMO'; END IF;
            RETURN NEW;
        END IF;
        IF NEW.data_origin <> 'OPERATIONAL' THEN
            RAISE EXCEPTION 'La aplicación solo registra archivos operativos' USING ERRCODE = '55000';
        END IF;
        IF NEW.status NOT IN ('RECEIVED', 'REJECTED') OR NEW.av_result NOT IN ('PENDING', 'NOT_SCANNED') THEN
            RAISE EXCEPTION 'Un archivo nace RECEIVED (o REJECTED en la validación) y sin resultado de antivirus' USING ERRCODE = '55000';
        END IF;
        RETURN NEW;
    END IF;
    -- UPDATE: identidad del archivo inmutable
    IF NEW.sha256 IS DISTINCT FROM OLD.sha256 OR NEW.storage_uri IS DISTINCT FROM OLD.storage_uri
       OR NEW.size_bytes IS DISTINCT FROM OLD.size_bytes OR NEW.original_file_name IS DISTINCT FROM OLD.original_file_name
       OR NEW.detected_format IS DISTINCT FROM OLD.detected_format OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.uploaded_by IS DISTINCT FROM OLD.uploaded_by OR NEW.data_origin IS DISTINCT FROM OLD.data_origin
       OR NEW.document_id IS DISTINCT FROM OLD.document_id THEN
        RAISE EXCEPTION 'La identidad de un archivo fuente (hash, ubicación, tamaño, documento) es inmutable' USING ERRCODE = '55000';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
           (OLD.status = 'RECEIVED' AND NEW.status IN ('SCANNING', 'CLEAN', 'QUARANTINED'))
        OR (OLD.status = 'SCANNING' AND NEW.status IN ('CLEAN', 'QUARANTINED'))
        OR (OLD.status = 'CLEAN' AND NEW.status = 'QUARANTINED')) THEN
        RAISE EXCEPTION 'Transición inválida del archivo fuente: % -> %', OLD.status, NEW.status USING ERRCODE = '55000';
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_knowledge_source_file_guard ON knowledge.knowledge_source_files;
CREATE TRIGGER trg_knowledge_source_file_guard
    BEFORE INSERT OR UPDATE OR DELETE ON knowledge.knowledge_source_files
    FOR EACH ROW EXECUTE FUNCTION knowledge.guard_source_file();

-- 3. Documentos y versiones: origen, calidad, modo de extracción ---------------------------------
-- El re-etiquetado de datos existentes no dispara triggers (no altera updated_at ni el ciclo de vida)
SET LOCAL session_replication_role = replica;

ALTER TABLE knowledge.knowledge_documents
    ADD COLUMN IF NOT EXISTS data_origin TEXT NOT NULL DEFAULT 'OPERATIONAL';
ALTER TABLE knowledge.knowledge_document_versions
    ADD COLUMN IF NOT EXISTS data_origin TEXT NOT NULL DEFAULT 'OPERATIONAL',
    ADD COLUMN IF NOT EXISTS source_kind TEXT NOT NULL DEFAULT 'MANUAL_MARKDOWN',
    ADD COLUMN IF NOT EXISTS extraction_mode TEXT NOT NULL DEFAULT 'PENDING',
    ADD COLUMN IF NOT EXISTS quality_status TEXT NOT NULL DEFAULT 'PENDING',
    ADD COLUMN IF NOT EXISTS quality_findings JSONB NOT NULL DEFAULT '[]',
    ADD COLUMN IF NOT EXISTS quality_acknowledged_by UUID,
    ADD COLUMN IF NOT EXISTS quality_acknowledged_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS quality_ack_reason TEXT,
    ADD COLUMN IF NOT EXISTS legacy_source_file_id UUID,
    ADD COLUMN IF NOT EXISTS legacy_embedding_model_version TEXT;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_kdoc_data_origin') THEN
        -- Seed: URIs de ejemplo del seed (s3://acme-kb/…, etc.). Lo creado antes por la API
        -- (s3://omnicontact-kb/… o vault://knowledge/…) es operativo pero sin original guardado.
        UPDATE knowledge.knowledge_document_versions
           SET data_origin = 'SEED_DEMO', source_kind = 'LEGACY_SEED', extraction_mode = 'LEGACY_UNVERIFIED',
               quality_status = 'NOT_VERIFIED'
         WHERE original_storage_uri NOT LIKE 's3://omnicontact-kb/%' AND original_storage_uri NOT LIKE 'vault://knowledge/%';
        -- source_file_id era un UUID aleatorio sin archivo detrás: pasa a ser la referencia real al
        -- archivo fuente (NULL si la versión no proviene de un archivo). El valor previo se conserva.
        ALTER TABLE knowledge.knowledge_document_versions ALTER COLUMN source_file_id DROP NOT NULL,
                                                          ALTER COLUMN source_file_id DROP DEFAULT;
        UPDATE knowledge.knowledge_document_versions
           SET legacy_source_file_id = source_file_id, source_file_id = NULL
         WHERE source_file_id IS NOT NULL;
        UPDATE knowledge.knowledge_document_versions
           SET source_kind = 'LEGACY_MANUAL', extraction_mode = 'LEGACY_UNVERIFIED', quality_status = 'NOT_VERIFIED'
         WHERE source_kind = 'MANUAL_MARKDOWN' AND data_origin = 'OPERATIONAL';
        UPDATE knowledge.knowledge_documents d
           SET data_origin = 'SEED_DEMO'
         WHERE NOT EXISTS (SELECT 1 FROM knowledge.knowledge_document_versions v
                            WHERE v.tenant_id = d.tenant_id AND v.document_id = d.id AND v.data_origin = 'OPERATIONAL');
        ALTER TABLE knowledge.knowledge_documents
            ADD CONSTRAINT ck_kdoc_data_origin CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV'));
        ALTER TABLE knowledge.knowledge_document_versions
            ADD CONSTRAINT ck_kver_data_origin CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV')),
            ADD CONSTRAINT ck_kver_source_kind CHECK (source_kind IN ('MANUAL_MARKDOWN', 'FILE_UPLOAD', 'LEGACY_SEED', 'LEGACY_MANUAL')),
            ADD CONSTRAINT ck_kver_extraction_mode CHECK (extraction_mode IN
                ('PENDING', 'MANUAL', 'TEXT_EXTRACTION', 'OCR', 'NOT_EXTRACTED', 'LEGACY_UNVERIFIED')),
            ADD CONSTRAINT ck_kver_quality_status CHECK (quality_status IN ('PENDING', 'PASSED', 'WARNINGS', 'BLOCKED', 'NOT_VERIFIED')),
            ADD CONSTRAINT ck_kver_upload_has_file CHECK (source_kind <> 'FILE_UPLOAD' OR source_file_id IS NOT NULL);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_kver_source_file') THEN
        ALTER TABLE knowledge.knowledge_document_versions
            ADD CONSTRAINT fk_kver_source_file FOREIGN KEY (tenant_id, source_file_id)
                REFERENCES knowledge.knowledge_source_files (tenant_id, id) ON DELETE RESTRICT,
            ADD CONSTRAINT fk_kver_quality_ack FOREIGN KEY (tenant_id, quality_acknowledged_by)
                REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT;
    END IF;
END
$$;

-- 4. Embeddings: re-etiquetar los vectores deterministas (no son de un modelo real) --------------
ALTER TABLE knowledge.document_chunk_embeddings ADD COLUMN IF NOT EXISTS legacy_model_label TEXT;
UPDATE knowledge.document_chunk_embeddings
   SET legacy_model_label = embedding_model_version, embedding_model_version = 'DEV_DETERMINISTIC_1536_V0'
 WHERE embedding_model_version = 'text-embedding-004';
UPDATE knowledge.knowledge_document_versions
   SET legacy_embedding_model_version = embedding_model_version, embedding_model_version = 'DEV_DETERMINISTIC_1536_V0'
 WHERE embedding_model_version = 'text-embedding-004';
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_kemb_model') THEN
        ALTER TABLE knowledge.document_chunk_embeddings
            ADD CONSTRAINT fk_kemb_model FOREIGN KEY (embedding_model_version) REFERENCES knowledge.embedding_models (code);
        ALTER TABLE knowledge.knowledge_document_versions
            ADD CONSTRAINT fk_kver_embedding_model FOREIGN KEY (embedding_model_version) REFERENCES knowledge.embedding_models (code);
    END IF;
END
$$;

-- 5. Tareas de ingestión y artefactos ------------------------------------------------------------
ALTER TABLE knowledge.document_ingestion_jobs
    ADD COLUMN IF NOT EXISTS source_file_id UUID,
    ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS max_attempts INTEGER NOT NULL DEFAULT 5,
    ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS metrics JSONB NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS data_origin TEXT NOT NULL DEFAULT 'OPERATIONAL',
    ADD COLUMN IF NOT EXISTS correlation_id TEXT,
    ADD COLUMN IF NOT EXISTS legacy_av_scan_result TEXT;
ALTER TABLE knowledge.document_extraction_artifacts
    ADD COLUMN IF NOT EXISTS data_origin TEXT NOT NULL DEFAULT 'OPERATIONAL',
    ADD COLUMN IF NOT EXISTS size_bytes BIGINT;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_kjob_data_origin') THEN
        -- Las tareas del seed declaraban «antivirus CLEAN» sin que exista antivirus: se marcan no ejecutadas
        UPDATE knowledge.document_ingestion_jobs
           SET data_origin = 'SEED_DEMO', legacy_av_scan_result = av_scan_result, av_scan_result = 'NOT_EXECUTED_SEED';
        UPDATE knowledge.document_extraction_artifacts SET data_origin = 'SEED_DEMO';
        ALTER TABLE knowledge.document_ingestion_jobs
            ADD CONSTRAINT ck_kjob_data_origin CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV')),
            ADD CONSTRAINT fk_kjob_source_file FOREIGN KEY (tenant_id, source_file_id)
                REFERENCES knowledge.knowledge_source_files (tenant_id, id) ON DELETE RESTRICT;
        ALTER TABLE knowledge.document_extraction_artifacts
            ADD CONSTRAINT ck_kart_data_origin CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV'));
        ALTER TABLE knowledge.document_ingestion_jobs DROP CONSTRAINT document_ingestion_jobs_stage_check;
        ALTER TABLE knowledge.document_ingestion_jobs ADD CONSTRAINT document_ingestion_jobs_stage_check CHECK (stage IN
            ('AV_SCAN', 'EXTRACT', 'OCR', 'MARKDOWN_CONVERT', 'PII_SCAN', 'CHUNK', 'EMBED', 'GOLDEN_TEST', 'COMPLETED', 'VALIDATE', 'QUALITY'));
        ALTER TABLE knowledge.document_ingestion_jobs DROP CONSTRAINT document_ingestion_jobs_status_check;
        ALTER TABLE knowledge.document_ingestion_jobs ADD CONSTRAINT document_ingestion_jobs_status_check CHECK (status IN
            ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'QUARANTINED', 'BLOCKED'));
        ALTER TABLE knowledge.document_extraction_artifacts DROP CONSTRAINT document_extraction_artifacts_artifact_type_check;
        ALTER TABLE knowledge.document_extraction_artifacts ADD CONSTRAINT document_extraction_artifacts_artifact_type_check CHECK (artifact_type IN
            ('MARKDOWN', 'PAGE_JSON', 'SHEET_TABLE', 'SLIDE_TEXT', 'OCR_REPORT', 'PII_REPORT', 'STRUCTURE_JSON', 'QUALITY_REPORT'));
    END IF;
END
$$;
SET LOCAL session_replication_role = origin;

CREATE INDEX IF NOT EXISTS ix_kjob_queue ON knowledge.document_ingestion_jobs (tenant_id, status, next_attempt_at)
    WHERE status IN ('QUEUED', 'RUNNING');

-- Origen de datos en inserciones de superusuario (seeds): nunca operativo
CREATE OR REPLACE FUNCTION knowledge.mark_seed_origin()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
    IF knowledge.session_is_superuser() AND NEW.data_origin = 'OPERATIONAL' THEN
        NEW.data_origin := 'SEED_DEMO';
    END IF;
    RETURN NEW;
END;
$$;
DO $$
DECLARE
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['knowledge_documents', 'document_ingestion_jobs', 'document_extraction_artifacts']
    LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS trg_%s_seed_origin ON knowledge.%I', t, t);
        EXECUTE format('CREATE TRIGGER trg_%s_seed_origin BEFORE INSERT ON knowledge.%I FOR EACH ROW EXECUTE FUNCTION knowledge.mark_seed_origin()', t, t);
    END LOOP;
END
$$;

-- 6. Compuertas del ciclo de vida (complementan enforce_version_lifecycle) -----------------------
CREATE OR REPLACE FUNCTION knowledge.enforce_ingestion_gates()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    v_file_status TEXT;
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.data_origin = 'OPERATIONAL' AND NOT knowledge.session_is_superuser() THEN
            RAISE EXCEPTION 'Las versiones documentales no se eliminan: revoque la versión' USING ERRCODE = '55000';
        END IF;
        RETURN OLD;
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF knowledge.session_is_superuser() THEN
            IF NEW.data_origin = 'OPERATIONAL' THEN NEW.data_origin := 'SEED_DEMO'; END IF;
            RETURN NEW;
        END IF;
        IF NEW.data_origin <> 'OPERATIONAL' OR NEW.source_kind NOT IN ('MANUAL_MARKDOWN', 'FILE_UPLOAD') THEN
            RAISE EXCEPTION 'La aplicación solo crea versiones operativas (Markdown o archivo)' USING ERRCODE = '55000';
        END IF;
        IF NEW.status NOT IN ('DRAFT', 'PROCESSING') THEN
            RAISE EXCEPTION 'Una versión nace en DRAFT o PROCESSING, nunca %', NEW.status USING ERRCODE = '55000';
        END IF;
        IF NEW.quality_acknowledged_by IS NOT NULL THEN
            RAISE EXCEPTION 'El reconocimiento de calidad solo se registra al aprobar' USING ERRCODE = '55000';
        END IF;
        RETURN NEW;
    END IF;

    -- UPDATE
    IF NEW.data_origin IS DISTINCT FROM OLD.data_origin OR NEW.source_kind IS DISTINCT FROM OLD.source_kind THEN
        IF NOT knowledge.session_is_superuser() THEN
            RAISE EXCEPTION 'El origen de una versión documental es inmutable' USING ERRCODE = '55000';
        END IF;
    END IF;
    IF NEW.data_origin <> 'OPERATIONAL' THEN
        RETURN NEW; -- demostración: se conserva tal cual (sin original verificable)
    END IF;

    -- Contenido, original, ACL y vigencia solo cambian mientras se procesa o es borrador
    IF OLD.status NOT IN ('DRAFT', 'PROCESSING') AND (
           NEW.content_markdown IS DISTINCT FROM OLD.content_markdown
        OR NEW.original_sha256 IS DISTINCT FROM OLD.original_sha256
        OR NEW.original_storage_uri IS DISTINCT FROM OLD.original_storage_uri
        OR NEW.source_file_id IS DISTINCT FROM OLD.source_file_id
        OR NEW.markdown_uri IS DISTINCT FROM OLD.markdown_uri
        OR NEW.allowed_roles IS DISTINCT FROM OLD.allowed_roles
        OR NEW.allowed_queues IS DISTINCT FROM OLD.allowed_queues
        OR NEW.allowed_channels IS DISTINCT FROM OLD.allowed_channels
        OR NEW.classification IS DISTINCT FROM OLD.classification
        OR NEW.valid_from IS DISTINCT FROM OLD.valid_from
        OR NEW.valid_to IS DISTINCT FROM OLD.valid_to
        OR NEW.quality_status IS DISTINCT FROM OLD.quality_status
        OR NEW.quality_findings IS DISTINCT FROM OLD.quality_findings
        OR NEW.extraction_mode IS DISTINCT FROM OLD.extraction_mode) THEN
        RAISE EXCEPTION 'La versión % ya salió de borrador: contenido, ACL, vigencia y calidad no cambian (cree una nueva versión)', OLD.id
            USING ERRCODE = '55000';
    END IF;
    IF (NEW.quality_acknowledged_by IS DISTINCT FROM OLD.quality_acknowledged_by)
       AND NOT (NEW.status = 'APPROVED' AND OLD.status = 'IN_REVIEW') THEN
        RAISE EXCEPTION 'El reconocimiento de advertencias de calidad solo se registra al aprobar' USING ERRCODE = '55000';
    END IF;

    IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status IN ('IN_REVIEW', 'APPROVED', 'PUBLISHED') THEN
        IF NEW.quality_status NOT IN ('PASSED', 'WARNINGS') THEN
            RAISE EXCEPTION 'La versión % no tiene una extracción con calidad verificada (estado de calidad %)', NEW.id, NEW.quality_status
                USING ERRCODE = '55000';
        END IF;
        IF NEW.extraction_mode NOT IN ('MANUAL', 'TEXT_EXTRACTION', 'OCR') THEN
            RAISE EXCEPTION 'La versión % no tiene contenido extraído (%)', NEW.id, NEW.extraction_mode USING ERRCODE = '55000';
        END IF;
        IF NEW.source_file_id IS NOT NULL THEN
            SELECT status INTO v_file_status FROM knowledge.knowledge_source_files
             WHERE tenant_id = NEW.tenant_id AND id = NEW.source_file_id;
            IF v_file_status IS DISTINCT FROM 'CLEAN' THEN
                RAISE EXCEPTION 'El archivo original de la versión % no está limpio (antivirus: %)', NEW.id, COALESCE(v_file_status, 'sin archivo')
                    USING ERRCODE = '55000';
            END IF;
        END IF;
        IF NEW.status IN ('APPROVED', 'PUBLISHED') THEN
            IF cardinality(NEW.allowed_roles) = 0 THEN
                RAISE EXCEPTION 'La versión % no tiene ACL explícita (roles permitidos)', NEW.id USING ERRCODE = '55000';
            END IF;
            IF NEW.quality_status = 'WARNINGS' AND NEW.quality_acknowledged_by IS NULL THEN
                RAISE EXCEPTION 'La versión % tiene advertencias de calidad: quien aprueba debe reconocerlas', NEW.id USING ERRCODE = '55000';
            END IF;
            IF NEW.quality_acknowledged_by IS NOT NULL AND NEW.quality_acknowledged_by = NEW.created_by THEN
                RAISE EXCEPTION 'Quien redactó no reconoce las advertencias de su propia versión' USING ERRCODE = '42501';
            END IF;
        END IF;
        IF NEW.status = 'PUBLISHED' AND NEW.valid_to IS NOT NULL AND NEW.valid_to <= now() THEN
            RAISE EXCEPTION 'La versión % está fuera de vigencia (valid_to %)', NEW.id, NEW.valid_to USING ERRCODE = '55000';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_knowledge_version_gates ON knowledge.knowledge_document_versions;
CREATE TRIGGER trg_knowledge_version_gates
    BEFORE INSERT OR UPDATE OR DELETE ON knowledge.knowledge_document_versions
    FOR EACH ROW EXECUTE FUNCTION knowledge.enforce_ingestion_gates();

-- 7. Fragmentos y embeddings: ACL copiada de la versión; inmutables salvo desactivación ----------
CREATE OR REPLACE FUNCTION knowledge.guard_chunk()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    v RECORD;
BEGIN
    IF knowledge.session_is_superuser() THEN
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    END IF;
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Los fragmentos no se eliminan: se desactivan con su versión' USING ERRCODE = '55000';
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NOT (OLD.is_active AND NOT NEW.is_active)
           OR (to_jsonb(NEW) - 'is_active' - 'content_tsv') IS DISTINCT FROM (to_jsonb(OLD) - 'is_active' - 'content_tsv') THEN
            RAISE EXCEPTION 'Un fragmento es inmutable; solo puede desactivarse' USING ERRCODE = '55000';
        END IF;
        RETURN NEW;
    END IF;
    SELECT status, data_origin, allowed_roles, allowed_queues, allowed_channels INTO v
      FROM knowledge.knowledge_document_versions WHERE tenant_id = NEW.tenant_id AND id = NEW.document_version_id;
    IF v.status NOT IN ('DRAFT', 'PROCESSING') THEN
        RAISE EXCEPTION 'Solo se fragmenta una versión en borrador o procesamiento (estado %)', v.status USING ERRCODE = '55000';
    END IF;
    IF TG_TABLE_NAME = 'document_chunks' THEN
        -- La ACL de cada fragmento es la de su versión (no se puede ampliar fragmento a fragmento)
        NEW.allowed_roles := v.allowed_roles;
        NEW.allowed_queues := v.allowed_queues;
        NEW.allowed_channels := v.allowed_channels;
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_knowledge_chunk_guard ON knowledge.document_chunks;
CREATE TRIGGER trg_knowledge_chunk_guard
    BEFORE INSERT OR UPDATE OR DELETE ON knowledge.document_chunks
    FOR EACH ROW EXECUTE FUNCTION knowledge.guard_chunk();
DROP TRIGGER IF EXISTS trg_knowledge_embedding_guard ON knowledge.document_chunk_embeddings;
CREATE TRIGGER trg_knowledge_embedding_guard
    BEFORE INSERT OR UPDATE OR DELETE ON knowledge.document_chunk_embeddings
    FOR EACH ROW EXECUTE FUNCTION knowledge.guard_chunk();

-- 8. Concesiones de descarga del original (un solo uso, corta duración) --------------------------
CREATE TABLE IF NOT EXISTS knowledge.knowledge_download_grants (
    tenant_id            UUID NOT NULL,
    id                   UUID NOT NULL DEFAULT gen_random_uuid(),
    document_version_id  UUID NOT NULL,
    source_file_id       UUID,
    object_kind          TEXT NOT NULL CHECK (object_kind IN ('ORIGINAL')),
    storage_uri          TEXT NOT NULL,
    file_name            TEXT NOT NULL,
    sha256               TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    size_bytes           BIGINT,
    granted_to           UUID NOT NULL,
    token_sha256         TEXT NOT NULL UNIQUE CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
    expires_at           TIMESTAMPTZ NOT NULL,
    consumed_at          TIMESTAMPTZ,
    correlation_id       TEXT,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, document_version_id) REFERENCES knowledge.knowledge_document_versions (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, source_file_id) REFERENCES knowledge.knowledge_source_files (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, granted_to) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    CHECK (expires_at > created_at AND expires_at <= created_at + interval '15 minutes')
);

CREATE OR REPLACE FUNCTION knowledge.guard_download_grant()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Las concesiones de descarga no se eliminan (trazabilidad)' USING ERRCODE = '55000';
    END IF;
    IF TG_OP = 'UPDATE' AND NOT knowledge.session_is_superuser()
       AND ((to_jsonb(NEW) - 'consumed_at') IS DISTINCT FROM (to_jsonb(OLD) - 'consumed_at') OR OLD.consumed_at IS NOT NULL) THEN
        RAISE EXCEPTION 'Una concesión de descarga solo se consume una vez' USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_knowledge_download_grant_guard ON knowledge.knowledge_download_grants;
CREATE TRIGGER trg_knowledge_download_grant_guard
    BEFORE UPDATE OR DELETE ON knowledge.knowledge_download_grants
    FOR EACH ROW EXECUTE FUNCTION knowledge.guard_download_grant();

-- Consumo atómico de un token (la descarga no lleva JWT: el token es la credencial, de un solo uso)
CREATE OR REPLACE FUNCTION knowledge.consume_download_grant(p_token_sha256 TEXT)
RETURNS TABLE (result TEXT, tenant_id UUID, grant_id UUID, document_version_id UUID, storage_uri TEXT,
               file_name TEXT, sha256 TEXT, size_bytes BIGINT, granted_to UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
    g knowledge.knowledge_download_grants%ROWTYPE;
BEGIN
    UPDATE knowledge.knowledge_download_grants d SET consumed_at = now()
     WHERE d.token_sha256 = p_token_sha256 AND d.consumed_at IS NULL AND d.expires_at > now()
    RETURNING d.* INTO g;
    IF FOUND THEN
        INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
        VALUES (g.tenant_id, 'USER', g.granted_to, 'KNOWLEDGE_ORIGINAL_DOWNLOADED', 'knowledge.knowledge_download_grants', g.id::text,
                jsonb_build_object('documentVersionId', g.document_version_id, 'sha256', g.sha256, 'sizeBytes', g.size_bytes),
                g.correlation_id);
        RETURN QUERY SELECT 'OK'::text, g.tenant_id, g.id, g.document_version_id, g.storage_uri, g.file_name, g.sha256, g.size_bytes, g.granted_to;
        RETURN;
    END IF;
    SELECT * INTO g FROM knowledge.knowledge_download_grants d WHERE d.token_sha256 = p_token_sha256;
    IF NOT FOUND THEN
        RETURN QUERY SELECT 'NOT_FOUND'::text, NULL::uuid, NULL::uuid, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::bigint, NULL::uuid;
    ELSE
        RETURN QUERY SELECT CASE WHEN g.consumed_at IS NOT NULL THEN 'CONSUMED' ELSE 'EXPIRED' END,
                            g.tenant_id, g.id, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::bigint, NULL::uuid;
    END IF;
END;
$$;

-- 9. Vencimiento por vigencia y organizaciones con trabajo (worker) ------------------------------
CREATE OR REPLACE FUNCTION knowledge.ingestion_pending_tenants()
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
    SELECT j.tenant_id FROM knowledge.document_ingestion_jobs j
     WHERE j.data_origin = 'OPERATIONAL'
       AND ((j.status = 'QUEUED' AND j.next_attempt_at <= now()) OR (j.status = 'RUNNING' AND j.locked_until < now()))
    UNION
    SELECT v.tenant_id FROM knowledge.knowledge_document_versions v
     WHERE v.status = 'PUBLISHED' AND v.valid_to IS NOT NULL AND v.valid_to <= now()
$$;

-- 10. Auditoría de cambios hechos por el sistema y del pipeline ----------------------------------
CREATE OR REPLACE FUNCTION knowledge.log_knowledge_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    v_actor  UUID := platform.current_actor_id();
    v_action TEXT;
    v_after  JSONB;
    v_id     TEXT := to_jsonb(NEW) ->> 'id';
BEGIN
    IF knowledge.session_is_superuser() OR COALESCE(to_jsonb(NEW) ->> 'data_origin', 'OPERATIONAL') <> 'OPERATIONAL' THEN
        RETURN NULL;
    END IF;
    CASE TG_TABLE_NAME
    WHEN 'knowledge_source_files' THEN
        IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NULL; END IF;
        v_action := 'KNOWLEDGE_FILE_' || CASE WHEN TG_OP = 'INSERT' THEN NEW.status ELSE NEW.status END;
        -- Sin nombre de archivo (puede contener datos personales): formato, tamaño y huella
        v_after := jsonb_build_object('documentId', NEW.document_id, 'format', NEW.detected_format, 'extension', NEW.extension,
            'sizeBytes', NEW.size_bytes, 'sha256', NEW.sha256, 'status', NEW.status, 'rejectionCode', NEW.rejection_code,
            'avEngine', NEW.av_engine, 'avResult', NEW.av_result, 'avSignature', NEW.av_signature,
            'activeContent', NEW.active_content);
    WHEN 'document_ingestion_jobs' THEN
        IF TG_OP = 'INSERT' OR NEW.status IS NOT DISTINCT FROM OLD.status
           OR NEW.status NOT IN ('SUCCEEDED', 'FAILED', 'QUARANTINED', 'BLOCKED') THEN RETURN NULL; END IF;
        v_action := 'KNOWLEDGE_INGESTION_' || NEW.status;
        v_after := jsonb_build_object('documentVersionId', NEW.document_version_id, 'sourceFileId', NEW.source_file_id,
            'stage', NEW.stage, 'attempts', NEW.attempts, 'avScanResult', NEW.av_scan_result, 'parserVersion', NEW.parser_version,
            'macros', NEW.macros_detected, 'piiEntities', NEW.pii_entities_detected, 'error', NEW.error_message);
    WHEN 'knowledge_document_versions' THEN
        -- Las transiciones de usuarios las audita la API; aquí, las del sistema (worker: procesado, vencimiento)
        IF v_actor IS NOT NULL OR NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NULL; END IF;
        v_action := 'KNOWLEDGE_VERSION_' || CASE WHEN OLD.status = 'PROCESSING' AND NEW.status = 'DRAFT' THEN 'PROCESSED' ELSE NEW.status::text END;
        v_after := jsonb_build_object('documentId', NEW.document_id, 'from', OLD.status, 'to', NEW.status,
            'qualityStatus', NEW.quality_status, 'extractionMode', NEW.extraction_mode, 'validTo', NEW.valid_to);
    WHEN 'knowledge_download_grants' THEN
        IF TG_OP <> 'INSERT' THEN RETURN NULL; END IF;
        v_action := 'KNOWLEDGE_ORIGINAL_DOWNLOAD_GRANTED';
        v_after := jsonb_build_object('documentVersionId', NEW.document_version_id, 'grantedTo', NEW.granted_to,
            'expiresAt', NEW.expires_at, 'sha256', NEW.sha256);
    ELSE
        RETURN NULL;
    END CASE;
    INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id,
                                    after_redacted, reason, correlation_id)
    VALUES (NEW.tenant_id, CASE WHEN v_actor IS NULL THEN 'SYSTEM' ELSE 'USER' END, v_actor, v_action,
            'knowledge.' || TG_TABLE_NAME, v_id, v_after, NULLIF(current_setting('app.audit_reason', true), ''),
            platform.current_correlation_id());
    RETURN NULL;
END;
$$;
DO $$
DECLARE
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['knowledge_source_files', 'document_ingestion_jobs', 'knowledge_document_versions', 'knowledge_download_grants']
    LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS trg_%s_audit ON knowledge.%I', t, t);
        EXECUTE format('CREATE TRIGGER trg_%s_audit AFTER INSERT OR UPDATE ON knowledge.%I FOR EACH ROW EXECUTE FUNCTION knowledge.log_knowledge_change()', t, t);
    END LOOP;
END
$$;

-- 11. RLS y permisos -----------------------------------------------------------------------------
ALTER TABLE knowledge.knowledge_source_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge.knowledge_source_files FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge.knowledge_download_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge.knowledge_download_grants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_knowledge_source_files ON knowledge.knowledge_source_files;
CREATE POLICY tenant_isolation_knowledge_source_files ON knowledge.knowledge_source_files
    USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
DROP POLICY IF EXISTS tenant_isolation_knowledge_download_grants ON knowledge.knowledge_download_grants;
CREATE POLICY tenant_isolation_knowledge_download_grants ON knowledge.knowledge_download_grants
    USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());

GRANT SELECT ON knowledge.embedding_models TO omnicontact_app, omnicontact_worker, omnicontact_analytics_ro;
GRANT SELECT, INSERT ON knowledge.knowledge_source_files TO omnicontact_app;
GRANT SELECT ON knowledge.knowledge_source_files TO omnicontact_worker, omnicontact_analytics_ro;
GRANT UPDATE (status, av_engine, av_engine_version, av_result, av_signature, av_scanned_at, active_content, container_stats, updated_at)
    ON knowledge.knowledge_source_files TO omnicontact_worker;
GRANT SELECT, INSERT ON knowledge.knowledge_download_grants TO omnicontact_app;
-- Evidencia y trazabilidad: sin borrados desde la aplicación ni el worker
REVOKE DELETE ON knowledge.document_ingestion_jobs, knowledge.document_extraction_artifacts, knowledge.knowledge_document_versions,
    knowledge.document_chunks, knowledge.document_chunk_embeddings, knowledge.knowledge_publication_events
    FROM omnicontact_app, omnicontact_worker;
REVOKE ALL ON FUNCTION knowledge.consume_download_grant(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION knowledge.consume_download_grant(TEXT) TO omnicontact_app;
REVOKE ALL ON FUNCTION knowledge.ingestion_pending_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION knowledge.ingestion_pending_tenants() TO omnicontact_worker;

COMMIT;
