-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x ENTERPRISE DATABASE
-- Script 14: Dominios AUDIT (Append-Only Hash Chain), RETENTION Y OPS (10 Tablas)
-- Autoría: Arquitecto PostgreSQL + Ingeniero Cloud PostgreSQL
-- ============================================================================

-- Estado de cabeza de cadena criptográfica por tenant (O(1) serializado por transacción)
CREATE TABLE IF NOT EXISTS audit.tenant_hash_chain_heads (
    tenant_id               UUID PRIMARY KEY,
    last_sequence_no        BIGINT NOT NULL DEFAULT 0,
    last_event_hash         TEXT NOT NULL DEFAULT 'GENESIS',
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

-- Registro de auditoría append-only con encadenamiento SHA-256 (PARTICIONADA)
CREATE TABLE IF NOT EXISTS audit.audit_events (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    chain_sequence_no       BIGINT NOT NULL,
    actor_type              TEXT NOT NULL CHECK (actor_type IN ('USER', 'SERVICE_ACCOUNT', 'AI_AGENT', 'SYSTEM', 'PLATFORM_BREAK_GLASS')),
    actor_id                UUID,
    action                  TEXT NOT NULL,
    resource_type           TEXT NOT NULL,
    resource_id             TEXT NOT NULL,
    before_redacted         JSONB,
    after_redacted          JSONB,
    reason                  TEXT,
    ip_address              INET,
    user_agent              TEXT,
    correlation_id          TEXT,
    trace_id                TEXT,
    data_classification     platform.data_classification NOT NULL DEFAULT 'CONFIDENTIAL',
    prev_event_hash         TEXT NOT NULL,
    event_hash              TEXT NOT NULL,
    occurred_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id, created_at),
    UNIQUE (tenant_id, chain_sequence_no, created_at),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
) PARTITION BY RANGE (created_at);

-- Checkpoints firmados periódicamente (para verificación externa / WORM)
CREATE TABLE IF NOT EXISTS audit.audit_hash_checkpoints (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    from_sequence_no        BIGINT NOT NULL,
    to_sequence_no          BIGINT NOT NULL,
    event_count             BIGINT NOT NULL CHECK (event_count >= 0),
    head_event_hash         TEXT NOT NULL,
    merkle_or_batch_hash    TEXT NOT NULL,
    kms_signature           TEXT,
    signing_key_id          TEXT,
    worm_storage_uri        TEXT,
    verified_externally_at  TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    CHECK (to_sequence_no >= from_sequence_no),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS audit.audit_export_jobs (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    requested_by_user_id    UUID NOT NULL,
    filter_criteria         JSONB NOT NULL DEFAULT '{}'::jsonb,
    from_timestamp          TIMESTAMPTZ NOT NULL,
    to_timestamp            TIMESTAMPTZ NOT NULL,
    export_format           TEXT NOT NULL DEFAULT 'JSONL_ZSTD' CHECK (export_format IN ('JSONL_ZSTD', 'PARQUET', 'CSV_SIGNED')),
    status                  TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED')),
    destination_worm_uri    TEXT,
    export_sha256           TEXT,
    row_count               BIGINT,
    completed_at            TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    CHECK (to_timestamp >= from_timestamp),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

-- Políticas de retención por tipo de dato y jurisdicción (Blueprint Sección 17.8)
CREATE TABLE IF NOT EXISTS audit.retention_policies (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    data_category           TEXT NOT NULL CHECK (data_category IN (
        'MESSAGES', 'CALL_RECORDINGS', 'TRANSCRIPTS', 'KNOWLEDGE_DOCUMENTS',
        'AI_INTERACTIONS', 'EMBEDDINGS', 'AUDIT_EVENTS', 'CONTACT_PII',
        'METRICS_AGGREGATES', 'EXPORTS_TEMP'
    )),
    jurisdiction            TEXT NOT NULL DEFAULT 'DEFAULT',
    retention_days          INTEGER NOT NULL CHECK (retention_days > 0),
    disposition_action      TEXT NOT NULL CHECK (disposition_action IN ('ARCHIVE_WORM', 'ANONYMIZE', 'HARD_DELETE', 'CRYPTO_SHRED')),
    legal_basis             TEXT NOT NULL,
    approved_by_legal_user_id UUID,
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, data_category, jurisdiction),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

-- Retención legal (Legal Hold): bloquea eliminación y detach de particiones
CREATE TABLE IF NOT EXISTS audit.legal_holds (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    hold_code               TEXT NOT NULL,
    scope_type              TEXT NOT NULL CHECK (scope_type IN ('TENANT_WIDE', 'CONTACT', 'CONVERSATION', 'PQRS_CASE', 'DATA_CATEGORY')),
    target_resource_id      TEXT,
    data_category           TEXT,
    legal_matter_ref        TEXT NOT NULL,
    reason                  TEXT NOT NULL,
    placed_by_user_id       UUID NOT NULL,
    released_by_user_id     UUID,
    is_active               BOOLEAN NOT NULL DEFAULT true,
    placed_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    released_at             TIMESTAMPTZ,
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, hold_code),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

-- Trabajos controlados de eliminación / anonimización con evidencia de disposición
CREATE TABLE IF NOT EXISTS audit.deletion_jobs (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    retention_policy_id     UUID,
    dsr_id                  UUID,
    data_category           TEXT NOT NULL,
    target_resource_type    TEXT NOT NULL,
    target_resource_id      TEXT,
    disposition_action      TEXT NOT NULL CHECK (disposition_action IN ('ANONYMIZE', 'HARD_DELETE', 'CRYPTO_SHRED', 'PARTITION_ARCHIVE_DROP')),
    status                  audit.deletion_status NOT NULL DEFAULT 'REQUESTED',
    blocked_by_legal_hold_id UUID,
    records_affected        BIGINT NOT NULL DEFAULT 0 CHECK (records_affected >= 0),
    disposition_certificate_uri TEXT,
    requested_by_user_id    UUID,
    executed_at             TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, retention_policy_id) REFERENCES audit.retention_policies (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, dsr_id) REFERENCES crm.data_subject_requests (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, blocked_by_legal_hold_id) REFERENCES audit.legal_holds (tenant_id, id) ON DELETE SET NULL
);

-- ----------------------------------------------------------------------------
-- SCHEMA: integration (Outbox Transaccional, Inbox Dedup, Idempotency, Notifs)
-- ----------------------------------------------------------------------------

-- Patrón Transactional Outbox hacia RabbitMQ (Blueprint Sección 15.5 y 16)
CREATE TABLE IF NOT EXISTS integration.outbox_events (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    exchange_name           TEXT NOT NULL,
    routing_key             TEXT NOT NULL,
    event_type              TEXT NOT NULL,
    schema_version          TEXT NOT NULL DEFAULT '1.0.0',
    aggregate_type          TEXT NOT NULL,
    aggregate_id            UUID NOT NULL,
    aggregate_version       INTEGER NOT NULL DEFAULT 1,
    correlation_id          TEXT,
    causation_id            TEXT,
    traceparent             TEXT,
    producer                TEXT NOT NULL DEFAULT 'postgres-core',
    data_classification     platform.data_classification NOT NULL DEFAULT 'INTERNAL',
    payload                 JSONB NOT NULL,
    publish_status          TEXT NOT NULL DEFAULT 'PENDING' CHECK (publish_status IN ('PENDING', 'PUBLISHING', 'PUBLISHED', 'FAILED', 'DLQ')),
    retry_count             SMALLINT NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
    next_attempt_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_at            TIMESTAMPTZ,
    last_error              TEXT,
    occurred_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

-- Patrón Inbox Deduplication para consumers idempotentes de RabbitMQ
CREATE TABLE IF NOT EXISTS integration.inbox_deduplication (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    consumer_name           TEXT NOT NULL,
    event_id                UUID NOT NULL,
    event_type              TEXT NOT NULL,
    processing_status       TEXT NOT NULL DEFAULT 'PROCESSING' CHECK (processing_status IN ('PROCESSING', 'PROCESSED', 'FAILED')),
    processed_at            TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, consumer_name, event_id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

-- Control de Idempotency-Key para comandos REST API (Blueprint Sección 15.4)
CREATE TABLE IF NOT EXISTS integration.idempotency_keys (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    idempotency_key         TEXT NOT NULL,
    request_method          TEXT NOT NULL,
    request_path            TEXT NOT NULL,
    request_hash            TEXT NOT NULL,
    response_status_code    SMALLINT,
    response_body           JSONB,
    status                  TEXT NOT NULL DEFAULT 'IN_PROGRESS' CHECK (status IN ('IN_PROGRESS', 'COMPLETED', 'FAILED')),
    expires_at              TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '24 hours'),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, idempotency_key, request_path),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS integration.notification_jobs (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    recipient_user_id       UUID,
    recipient_address       TEXT,
    notification_channel    TEXT NOT NULL CHECK (notification_channel IN ('IN_APP', 'EMAIL', 'WEBHOOK', 'SMS', 'SLACK_TEAMS')),
    template_code           TEXT NOT NULL,
    payload                 JSONB NOT NULL DEFAULT '{}'::jsonb,
    priority                cases.priority_level NOT NULL DEFAULT 'MEDIUM',
    status                  TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'SENT', 'DELIVERED', 'FAILED', 'CANCELLED')),
    retry_count             SMALLINT NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
    scheduled_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    sent_at                 TIMESTAMPTZ,
    last_error              TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, recipient_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);
