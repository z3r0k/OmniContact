-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x ENTERPRISE DATABASE
-- Script 04: Dominios CHANNEL e INTEGRATION (8 Tablas, 1 Particionada)
-- Autoría: Arquitecto PostgreSQL + Ingeniero Cloud PostgreSQL
-- ============================================================================

-- Catálogo de canales soportados por la plataforma
CREATE TABLE IF NOT EXISTS channel.channels (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    channel_type        channel.channel_type NOT NULL UNIQUE,
    display_name        TEXT NOT NULL,
    supports_realtime   BOOLEAN NOT NULL DEFAULT false,
    supports_audio      BOOLEAN NOT NULL DEFAULT false,
    supports_attachments BOOLEAN NOT NULL DEFAULT true,
    default_capabilities JSONB NOT NULL DEFAULT '{}'::jsonb,
    is_active           BOOLEAN NOT NULL DEFAULT true,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Cuentas de canal configuradas por tenant (WhatsApp BSP, SIP/PBX, Graph/Gmail, Widget, Social)
CREATE TABLE IF NOT EXISTS channel.channel_accounts (
    tenant_id           UUID NOT NULL,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    channel_id          UUID NOT NULL,
    channel_type        channel.channel_type NOT NULL,
    provider            TEXT NOT NULL,
    account_name        TEXT NOT NULL,
    external_account_id TEXT NOT NULL,
    address_identifier  TEXT,
    webhook_secret_ref  TEXT,
    status              TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('CONFIGURING', 'ACTIVE', 'PAUSED', 'ERROR', 'DISCONNECTED')),
    config              JSONB NOT NULL DEFAULT '{}'::jsonb,
    business_hours      JSONB NOT NULL DEFAULT '{}'::jsonb,
    rate_limit_config   JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by          UUID,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, channel_type, provider, external_account_id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (channel_id) REFERENCES channel.channels (id) ON DELETE RESTRICT
);

-- Referencias exclusivas a KMS / Secrets Manager (nunca almacenar credenciales en texto claro)
CREATE TABLE IF NOT EXISTS channel.channel_account_secrets_refs (
    tenant_id           UUID NOT NULL,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    channel_account_id  UUID NOT NULL,
    secret_purpose      TEXT NOT NULL CHECK (secret_purpose IN ('API_TOKEN', 'WEBHOOK_SIGNING', 'OAUTH_REFRESH', 'SIP_CREDENTIAL', 'SMTP_AUTH', 'TLS_CERT')),
    secret_manager_uri  TEXT NOT NULL,
    kms_key_id          TEXT,
    key_version         TEXT,
    expires_at          TIMESTAMPTZ,
    rotated_at          TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, channel_account_id, secret_purpose),
    FOREIGN KEY (tenant_id, channel_account_id) REFERENCES channel.channel_accounts (tenant_id, id) ON DELETE CASCADE
);

-- Eventos entrantes de webhooks de proveedores (PARTICIONADA por RANGE created_at)
CREATE TABLE IF NOT EXISTS channel.provider_webhook_events (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    channel_account_id      UUID NOT NULL,
    channel_type            channel.channel_type NOT NULL,
    provider                TEXT NOT NULL,
    provider_event_id       TEXT NOT NULL,
    event_type              TEXT NOT NULL,
    signature_verified      BOOLEAN NOT NULL DEFAULT false,
    processing_status       TEXT NOT NULL DEFAULT 'RECEIVED' CHECK (processing_status IN ('RECEIVED', 'NORMALIZED', 'PROCESSED', 'DUPLICATE', 'FAILED', 'DLQ')),
    raw_payload_ref         TEXT NOT NULL,
    normalized_envelope     JSONB,
    correlation_id          TEXT,
    error_detail            TEXT,
    received_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    processed_at            TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id, created_at),
    UNIQUE (tenant_id, channel_account_id, provider_event_id, created_at),
    FOREIGN KEY (tenant_id, channel_account_id) REFERENCES channel.channel_accounts (tenant_id, id) ON DELETE RESTRICT
) PARTITION BY RANGE (created_at);

-- Intentos de entrega saliente hacia proveedores con control de retry/backpressure
CREATE TABLE IF NOT EXISTS channel.channel_delivery_attempts (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    channel_account_id      UUID NOT NULL,
    conversation_id         UUID,
    message_id              UUID,
    message_created_at      TIMESTAMPTZ,
    attempt_number          SMALLINT NOT NULL DEFAULT 1 CHECK (attempt_number > 0),
    idempotency_key         TEXT NOT NULL,
    provider_message_id     TEXT,
    http_status_code        SMALLINT,
    delivery_status         TEXT NOT NULL CHECK (delivery_status IN ('QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED_RETRYABLE', 'FAILED_PERMANENT', 'RATE_LIMITED')),
    error_code              TEXT,
    error_message           TEXT,
    latency_ms              INTEGER CHECK (latency_ms IS NULL OR latency_ms >= 0),
    next_retry_at           TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, idempotency_key, attempt_number),
    FOREIGN KEY (tenant_id, channel_account_id) REFERENCES channel.channel_accounts (tenant_id, id) ON DELETE RESTRICT
);

-- Cursores de sincronización / reconciliación para canales (email, social, BSP)
CREATE TABLE IF NOT EXISTS integration.channel_sync_cursors (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    channel_account_id      UUID NOT NULL,
    stream_name             TEXT NOT NULL,
    cursor_value            TEXT NOT NULL,
    last_synced_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    sync_status             TEXT NOT NULL DEFAULT 'OK' CHECK (sync_status IN ('OK', 'LAGGING', 'ERROR', 'PAUSED')),
    metadata                JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, channel_account_id, stream_name),
    FOREIGN KEY (tenant_id, channel_account_id) REFERENCES channel.channel_accounts (tenant_id, id) ON DELETE CASCADE
);

-- Monitoreo de salud de conectores por proveedor y cuenta de canal
CREATE TABLE IF NOT EXISTS integration.integration_health_checks (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    channel_account_id      UUID,
    integration_name        TEXT NOT NULL,
    status                  TEXT NOT NULL CHECK (status IN ('HEALTHY', 'DEGRADED', 'UNHEALTHY', 'UNKNOWN')),
    latency_ms              INTEGER CHECK (latency_ms IS NULL OR latency_ms >= 0),
    error_rate_pct          NUMERIC(5,2) CHECK (error_rate_pct IS NULL OR error_rate_pct BETWEEN 0 AND 100),
    details                 JSONB NOT NULL DEFAULT '{}'::jsonb,
    checked_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, channel_account_id) REFERENCES channel.channel_accounts (tenant_id, id) ON DELETE SET NULL
);

-- Mapeos hacia sistemas externos (CRM, ERP, Ticketing) sin acoplar el dominio interno
CREATE TABLE IF NOT EXISTS integration.external_system_mappings (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    external_system         TEXT NOT NULL,
    entity_type             TEXT NOT NULL,
    internal_entity_id      UUID NOT NULL,
    external_entity_id      TEXT NOT NULL,
    sync_direction          TEXT NOT NULL DEFAULT 'BIDIRECTIONAL' CHECK (sync_direction IN ('INBOUND', 'OUTBOUND', 'BIDIRECTIONAL')),
    last_synced_at          TIMESTAMPTZ,
    metadata                JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, external_system, entity_type, external_entity_id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);
