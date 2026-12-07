-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x ENTERPRISE DATABASE
-- Script 09: Dominio KNOWLEDGE STUDIO, INGESTA DOCUMENTAL Y RAG (12 Tablas)
-- Autoría: Arquitecto PostgreSQL
-- ============================================================================

CREATE TABLE IF NOT EXISTS knowledge.knowledge_categories (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    parent_category_id      UUID,
    code                    TEXT NOT NULL,
    name                    TEXT NOT NULL,
    description             TEXT,
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, code),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, parent_category_id) REFERENCES knowledge.knowledge_categories (tenant_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS knowledge.knowledge_collections (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    code                    TEXT NOT NULL,
    name                    TEXT NOT NULL,
    description             TEXT,
    owner_user_id           UUID,
    default_classification  platform.data_classification NOT NULL DEFAULT 'INTERNAL',
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, code),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, owner_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS knowledge.knowledge_documents (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    collection_id           UUID,
    category_id             UUID,
    document_code           TEXT NOT NULL,
    title                   TEXT NOT NULL,
    document_type           TEXT NOT NULL CHECK (document_type IN ('FAQ', 'POLICY', 'PROCEDURE', 'PRODUCT_MANUAL', 'SCRIPT', 'LEGAL', 'RUNBOOK', 'TROUBLESHOOTING', 'OTHER')),
    owner_id                UUID NOT NULL,
    language                TEXT NOT NULL DEFAULT 'es',
    jurisdiction            TEXT NOT NULL DEFAULT 'DEFAULT',
    classification          platform.data_classification NOT NULL DEFAULT 'INTERNAL',
    current_published_version_id UUID,
    is_archived             BOOLEAN NOT NULL DEFAULT false,
    created_by              UUID NOT NULL,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, document_code),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, collection_id) REFERENCES knowledge.knowledge_collections (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, category_id) REFERENCES knowledge.knowledge_categories (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, owner_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, created_by) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT
);

-- Versiones inmutables post-publicación (Blueprint Sección 7.4 y 7.6)
CREATE TABLE IF NOT EXISTS knowledge.knowledge_document_versions (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    document_id             UUID NOT NULL,
    version_number          INTEGER NOT NULL CHECK (version_number > 0),
    source_file_id          UUID NOT NULL DEFAULT gen_random_uuid(),
    original_file_name      TEXT NOT NULL,
    original_mime_type      TEXT NOT NULL,
    original_storage_uri    TEXT NOT NULL,
    original_sha256         TEXT NOT NULL,
    title                   TEXT NOT NULL,
    document_type           TEXT NOT NULL,
    owner_id                UUID NOT NULL,
    category_id             UUID,
    language                TEXT NOT NULL DEFAULT 'es',
    jurisdiction            TEXT NOT NULL DEFAULT 'DEFAULT',
    classification          platform.data_classification NOT NULL DEFAULT 'INTERNAL',
    allowed_roles           TEXT[] NOT NULL DEFAULT '{}',
    allowed_queues          UUID[] NOT NULL DEFAULT '{}',
    allowed_channels        channel.channel_type[] NOT NULL DEFAULT '{}',
    valid_from              TIMESTAMPTZ NOT NULL DEFAULT now(),
    valid_to                TIMESTAMPTZ,
    review_due_at           TIMESTAMPTZ,
    status                  knowledge.document_status NOT NULL DEFAULT 'DRAFT',
    approval_status         TEXT NOT NULL DEFAULT 'PENDING' CHECK (approval_status IN ('PENDING', 'SUBMITTED', 'APPROVED', 'REJECTED')),
    ingestion_version       TEXT,
    parser_version          TEXT,
    markdown_uri            TEXT,
    content_markdown        TEXT,
    ocr_applied             BOOLEAN NOT NULL DEFAULT false,
    ocr_confidence          NUMERIC(5,4) CHECK (ocr_confidence IS NULL OR ocr_confidence BETWEEN 0 AND 1),
    embedding_model_version TEXT,
    supersedes_version_id   UUID,
    created_by              UUID NOT NULL,
    approved_by             UUID,
    published_by            UUID,
    published_at            TIMESTAMPTZ,
    revoked_by              UUID,
    revoked_at              TIMESTAMPTZ,
    revocation_reason       TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, document_id, version_number),
    CHECK (valid_to IS NULL OR valid_to > valid_from),
    FOREIGN KEY (tenant_id, document_id) REFERENCES knowledge.knowledge_documents (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, owner_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, category_id) REFERENCES knowledge.knowledge_categories (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, supersedes_version_id) REFERENCES knowledge.knowledge_document_versions (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, created_by) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, approved_by) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, published_by) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, revoked_by) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT
);

-- ACL documental granular (defensa adicional y auditoría por rol/equipo/cola/canal)
CREATE TABLE IF NOT EXISTS knowledge.knowledge_document_acl (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    document_version_id     UUID NOT NULL,
    subject_type            TEXT NOT NULL CHECK (subject_type IN ('ROLE', 'TEAM', 'QUEUE', 'CHANNEL', 'USER', 'PUBLIC_PORTAL')),
    subject_identifier      TEXT NOT NULL,
    access_level            TEXT NOT NULL DEFAULT 'READ_RAG' CHECK (access_level IN ('READ_RAG', 'READ_UI', 'DOWNLOAD_ORIGINAL', 'EDIT', 'PUBLISH')),
    granted_by              UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, document_version_id, subject_type, subject_identifier, access_level),
    FOREIGN KEY (tenant_id, document_version_id) REFERENCES knowledge.knowledge_document_versions (tenant_id, id) ON DELETE CASCADE
);

-- Pipeline de ingestión documental (AV scan -> parse -> markdown -> chunk -> embed)
CREATE TABLE IF NOT EXISTS knowledge.document_ingestion_jobs (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    document_version_id     UUID NOT NULL,
    stage                   TEXT NOT NULL CHECK (stage IN ('AV_SCAN', 'EXTRACT', 'OCR', 'MARKDOWN_CONVERT', 'PII_SCAN', 'CHUNK', 'EMBED', 'GOLDEN_TEST', 'COMPLETED')),
    status                  TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'QUARANTINED')),
    av_scan_result          TEXT,
    macros_detected         BOOLEAN NOT NULL DEFAULT false,
    pii_entities_detected   INTEGER NOT NULL DEFAULT 0 CHECK (pii_entities_detected >= 0),
    parser_version          TEXT,
    quality_warnings        JSONB NOT NULL DEFAULT '[]'::jsonb,
    error_message           TEXT,
    started_at              TIMESTAMPTZ,
    completed_at            TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, document_version_id) REFERENCES knowledge.knowledge_document_versions (tenant_id, id) ON DELETE CASCADE
);

-- Artefactos intermedios de extracción (páginas PDF, hojas XLSX, slides PPTX, tablas)
CREATE TABLE IF NOT EXISTS knowledge.document_extraction_artifacts (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    document_version_id     UUID NOT NULL,
    artifact_type           TEXT NOT NULL CHECK (artifact_type IN ('MARKDOWN', 'PAGE_JSON', 'SHEET_TABLE', 'SLIDE_TEXT', 'OCR_REPORT', 'PII_REPORT')),
    storage_uri             TEXT NOT NULL,
    sha256_hash             TEXT NOT NULL,
    metadata                JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, document_version_id) REFERENCES knowledge.knowledge_document_versions (tenant_id, id) ON DELETE CASCADE
);

-- Chunks semánticos con localizador exacto y columna tsvector para búsqueda híbrida
CREATE TABLE IF NOT EXISTS knowledge.document_chunks (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    document_id             UUID NOT NULL,
    document_version_id     UUID NOT NULL,
    chunk_index             INTEGER NOT NULL CHECK (chunk_index >= 0),
    section_title           TEXT,
    section_path            TEXT[],
    content_text            TEXT NOT NULL,
    content_tsv             TSVECTOR GENERATED ALWAYS AS (
                                to_tsvector('spanish', COALESCE(section_title, '') || ' ' || content_text)
                            ) STORED,
    token_count             INTEGER NOT NULL CHECK (token_count > 0),
    page_number             INTEGER,
    sheet_name              TEXT,
    cell_range              TEXT,
    slide_number            INTEGER,
    table_identifier        TEXT,
    locator_metadata        JSONB NOT NULL DEFAULT '{}'::jsonb,
    allowed_roles           TEXT[] NOT NULL DEFAULT '{}',
    allowed_queues          UUID[] NOT NULL DEFAULT '{}',
    allowed_channels        channel.channel_type[] NOT NULL DEFAULT '{}',
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, document_version_id, chunk_index),
    FOREIGN KEY (tenant_id, document_id) REFERENCES knowledge.knowledge_documents (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, document_version_id) REFERENCES knowledge.knowledge_document_versions (tenant_id, id) ON DELETE CASCADE
);

-- Embeddings vectoriales separados (pgvector 0.8.x, 1536 dims estándar; multi-modelo)
CREATE TABLE IF NOT EXISTS knowledge.document_chunk_embeddings (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    chunk_id                UUID NOT NULL,
    document_version_id     UUID NOT NULL,
    embedding_model_version TEXT NOT NULL,
    dimensions              SMALLINT NOT NULL DEFAULT 1536 CHECK (dimensions > 0),
    embedding               vector(1536) NOT NULL,
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, chunk_id, embedding_model_version),
    FOREIGN KEY (tenant_id, chunk_id) REFERENCES knowledge.document_chunks (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, document_version_id) REFERENCES knowledge.knowledge_document_versions (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS knowledge.knowledge_publication_events (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    document_id             UUID NOT NULL,
    document_version_id     UUID NOT NULL,
    event_type              TEXT NOT NULL CHECK (event_type IN ('SUBMITTED_REVIEW', 'APPROVED', 'REJECTED', 'PUBLISHED', 'EXPIRED', 'REVOKED', 'ACL_CHANGED')),
    actor_user_id           UUID,
    notes                   TEXT,
    snapshot_metadata       JSONB NOT NULL DEFAULT '{}'::jsonb,
    occurred_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, document_id) REFERENCES knowledge.knowledge_documents (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, document_version_id) REFERENCES knowledge.knowledge_document_versions (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS knowledge.knowledge_feedback (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    document_version_id     UUID NOT NULL,
    chunk_id                UUID,
    conversation_id         UUID,
    submitted_by_user_id    UUID NOT NULL,
    feedback_type           TEXT NOT NULL CHECK (feedback_type IN ('OUTDATED', 'INACCURATE', 'MISSING_INFO', 'HELPFUL', 'ACCESS_ISSUE')),
    comment                 TEXT,
    resolved_status         TEXT NOT NULL DEFAULT 'OPEN' CHECK (resolved_status IN ('OPEN', 'ACKNOWLEDGED', 'RESOLVED', 'DISMISSED')),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, document_version_id) REFERENCES knowledge.knowledge_document_versions (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, chunk_id) REFERENCES knowledge.document_chunks (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, submitted_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT
);

-- Golden set de consultas de prueba para habilitar auto-respuesta (Blueprint 7.2 paso 16)
CREATE TABLE IF NOT EXISTS knowledge.knowledge_golden_queries (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    collection_id           UUID,
    query_text              TEXT NOT NULL,
    expected_document_id    UUID,
    expected_chunk_ids      UUID[] NOT NULL DEFAULT '{}',
    expected_abstention     BOOLEAN NOT NULL DEFAULT false,
    expected_answer_points  JSONB NOT NULL DEFAULT '[]'::jsonb,
    last_eval_recall_at_k   NUMERIC(5,4),
    last_eval_groundedness  NUMERIC(5,4),
    last_evaluated_at       TIMESTAMPTZ,
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_by              UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, collection_id) REFERENCES knowledge.knowledge_collections (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, expected_document_id) REFERENCES knowledge.knowledge_documents (tenant_id, id) ON DELETE SET NULL
);
