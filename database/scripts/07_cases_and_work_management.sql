-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x ENTERPRISE DATABASE
-- Script 07: Dominio CASES / PQRS y WORK MANAGEMENT (12 Tablas + Secuencias)
-- Autoría: Arquitecto PostgreSQL
-- ============================================================================

-- Contador atómico por tenant/año para radicados PQRS legibles (ej. PQRS-2026-000001)
CREATE TABLE IF NOT EXISTS cases.case_number_sequences (
    tenant_id               UUID NOT NULL,
    fiscal_year             SMALLINT NOT NULL,
    last_value              BIGINT NOT NULL DEFAULT 0,
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, fiscal_year),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS cases.case_categories (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    parent_category_id      UUID,
    code                    TEXT NOT NULL,
    name                    TEXT NOT NULL,
    pqrs_type               cases.pqrs_type NOT NULL,
    responsible_process     TEXT NOT NULL,
    default_priority        cases.priority_level NOT NULL DEFAULT 'MEDIUM',
    default_owner_team_id   UUID,
    requires_human_review   BOOLEAN NOT NULL DEFAULT false,
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, code),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, parent_category_id) REFERENCES cases.case_categories (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, default_owner_team_id) REFERENCES iam.teams (tenant_id, id) ON DELETE SET NULL
);

-- Políticas de SLA configurables por jurisdicción, contrato y categoría (Blueprint 5.3)
CREATE TABLE IF NOT EXISTS cases.sla_policies (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    name                    TEXT NOT NULL,
    jurisdiction            TEXT NOT NULL,
    pqrs_type               cases.pqrs_type,
    category_id             UUID,
    priority                cases.priority_level,
    first_response_minutes  INTEGER NOT NULL CHECK (first_response_minutes > 0),
    resolution_minutes      INTEGER NOT NULL CHECK (resolution_minutes >= first_response_minutes),
    warning_threshold_pct   SMALLINT NOT NULL DEFAULT 80 CHECK (warning_threshold_pct BETWEEN 1 AND 99),
    business_calendar       JSONB NOT NULL DEFAULT '{}'::jsonb,
    legal_reference         TEXT,
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, category_id) REFERENCES cases.case_categories (tenant_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS cases.escalation_policies (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    name                    TEXT NOT NULL,
    sla_policy_id           UUID,
    escalation_level        SMALLINT NOT NULL CHECK (escalation_level >= 1),
    trigger_pct_elapsed     SMALLINT NOT NULL CHECK (trigger_pct_elapsed BETWEEN 1 AND 500),
    target_team_id          UUID,
    target_user_id          UUID,
    notification_channels   TEXT[] NOT NULL DEFAULT ARRAY['IN_APP', 'EMAIL'],
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, sla_policy_id) REFERENCES cases.sla_policies (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, target_team_id) REFERENCES iam.teams (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, target_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

-- Casos PQRS (Petición, Queja, Reclamo, Sugerencia)
CREATE TABLE IF NOT EXISTS cases.pqrs_cases (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    case_number             TEXT NOT NULL,
    contact_id              UUID NOT NULL,
    origin_conversation_id  UUID,
    pqrs_type               cases.pqrs_type NOT NULL,
    category_id             UUID NOT NULL,
    sla_policy_id           UUID,
    priority                cases.priority_level NOT NULL DEFAULT 'MEDIUM',
    status                  cases.case_status NOT NULL DEFAULT 'OPEN',
    subject                 TEXT NOT NULL,
    description             TEXT NOT NULL,
    root_cause_code         TEXT,
    product_code            TEXT,
    responsible_process     TEXT,
    jurisdiction            TEXT NOT NULL DEFAULT 'DEFAULT',
    assigned_team_id        UUID,
    assigned_user_id        UUID,
    received_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    due_at                  TIMESTAMPTZ,
    first_responded_at      TIMESTAMPTZ,
    resolved_at             TIMESTAMPTZ,
    closed_at               TIMESTAMPTZ,
    resolution_summary      TEXT,
    notification_evidence_uri TEXT,
    created_by_user_id      UUID,
    metadata                JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, case_number),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, contact_id) REFERENCES crm.contacts (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, origin_conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, category_id) REFERENCES cases.case_categories (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, sla_policy_id) REFERENCES cases.sla_policies (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, assigned_team_id) REFERENCES iam.teams (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, assigned_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, created_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS cases.case_status_history (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    case_id                 UUID NOT NULL,
    from_status             cases.case_status,
    to_status               cases.case_status NOT NULL,
    changed_by_user_id      UUID,
    change_reason           TEXT,
    changed_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, case_id) REFERENCES cases.pqrs_cases (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, changed_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS cases.case_communications (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    case_id                 UUID NOT NULL,
    conversation_id         UUID,
    channel_type            channel.channel_type NOT NULL,
    direction               channel.message_direction NOT NULL,
    subject                 TEXT,
    body_text               TEXT NOT NULL,
    sent_by_user_id         UUID,
    delivery_evidence_ref   TEXT,
    communicated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, case_id) REFERENCES cases.pqrs_cases (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, sent_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS cases.case_attachments (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    case_id                 UUID NOT NULL,
    file_name               TEXT NOT NULL,
    mime_type               TEXT NOT NULL,
    file_size_bytes         BIGINT NOT NULL CHECK (file_size_bytes >= 0),
    sha256_hash             TEXT NOT NULL,
    storage_uri             TEXT NOT NULL,
    av_scan_status          TEXT NOT NULL DEFAULT 'PENDING' CHECK (av_scan_status IN ('PENDING', 'CLEAN', 'INFECTED', 'BLOCKED_POLICY', 'ERROR')),
    uploaded_by_user_id     UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, case_id) REFERENCES cases.pqrs_cases (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, uploaded_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS cases.sla_instances (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    case_id                 UUID NOT NULL,
    sla_policy_id           UUID NOT NULL,
    first_response_due_at   TIMESTAMPTZ NOT NULL,
    resolution_due_at       TIMESTAMPTZ NOT NULL,
    first_response_met      BOOLEAN,
    resolution_met          BOOLEAN,
    paused_duration_sec     INTEGER NOT NULL DEFAULT 0 CHECK (paused_duration_sec >= 0),
    is_paused               BOOLEAN NOT NULL DEFAULT false,
    paused_at               TIMESTAMPTZ,
    current_escalation_level SMALLINT NOT NULL DEFAULT 0,
    breached_at             TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, case_id),
    FOREIGN KEY (tenant_id, case_id) REFERENCES cases.pqrs_cases (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, sla_policy_id) REFERENCES cases.sla_policies (tenant_id, id) ON DELETE RESTRICT
);

-- Panel de coordinación / Jefes de proceso (Blueprint Sección 5.4)
CREATE TABLE IF NOT EXISTS cases.work_items (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    source_type             TEXT NOT NULL CHECK (source_type IN ('CONVERSATION', 'PQRS_CASE', 'QA_ALERT', 'SENTIMENT_ALERT', 'RULE', 'MANUAL')),
    conversation_id         UUID,
    case_id                 UUID,
    title                   TEXT NOT NULL,
    description             TEXT,
    process_area            TEXT NOT NULL,
    root_cause_cluster      TEXT,
    product_code            TEXT,
    region_code             TEXT,
    priority                cases.priority_level NOT NULL DEFAULT 'MEDIUM',
    is_blocking_closure     BOOLEAN NOT NULL DEFAULT false,
    status                  cases.work_item_status NOT NULL DEFAULT 'OPEN',
    assigned_coordinator_id UUID,
    assigned_team_id        UUID,
    escalation_level        SMALLINT NOT NULL DEFAULT 0,
    due_at                  TIMESTAMPTZ,
    resolved_at             TIMESTAMPTZ,
    closed_at               TIMESTAMPTZ,
    created_by_user_id      UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, case_id) REFERENCES cases.pqrs_cases (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, assigned_coordinator_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, assigned_team_id) REFERENCES iam.teams (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, created_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS cases.work_item_assignments (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    work_item_id            UUID NOT NULL,
    assigned_to_user_id     UUID NOT NULL,
    assigned_by_user_id     UUID,
    reason                  TEXT,
    assigned_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    unassigned_at           TIMESTAMPTZ,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, work_item_id) REFERENCES cases.work_items (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, assigned_to_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, assigned_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS cases.work_item_comments (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    work_item_id            UUID NOT NULL,
    author_user_id          UUID NOT NULL,
    is_internal             BOOLEAN NOT NULL DEFAULT true,
    body_text               TEXT NOT NULL,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, work_item_id) REFERENCES cases.work_items (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, author_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS cases.work_item_decisions (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    work_item_id            UUID NOT NULL,
    decision_type           TEXT NOT NULL CHECK (decision_type IN ('APPROVED', 'REJECTED', 'ESCALATED', 'ACTION_PLAN', 'POLICY_EXCEPTION', 'CLOSED')),
    decision_summary        TEXT NOT NULL,
    action_plan             JSONB NOT NULL DEFAULT '{}'::jsonb,
    decided_by_user_id      UUID NOT NULL,
    decided_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, work_item_id) REFERENCES cases.work_items (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, decided_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT
);
