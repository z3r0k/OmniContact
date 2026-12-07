-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x ENTERPRISE DATABASE
-- Script 08: Dominios WORKFORCE y SMART ROUTING (12 Tablas, 1 Particionada)
-- Autoría: Arquitecto PostgreSQL
-- ============================================================================

CREATE TABLE IF NOT EXISTS workforce.skills (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    code                    TEXT NOT NULL,
    name                    TEXT NOT NULL,
    category                TEXT NOT NULL DEFAULT 'FUNCTIONAL' CHECK (category IN ('LANGUAGE', 'CHANNEL', 'PRODUCT', 'TECHNICAL', 'COMPLIANCE', 'FUNCTIONAL')),
    description             TEXT,
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, code),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS workforce.user_skills (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    user_id                 UUID NOT NULL,
    skill_id                UUID NOT NULL,
    proficiency_level       SMALLINT NOT NULL DEFAULT 3 CHECK (proficiency_level BETWEEN 1 AND 5),
    is_certified            BOOLEAN NOT NULL DEFAULT true,
    certified_until         TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, user_id, skill_id),
    FOREIGN KEY (tenant_id, user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, skill_id) REFERENCES workforce.skills (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS workforce.queues (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    code                    TEXT NOT NULL,
    name                    TEXT NOT NULL,
    description             TEXT,
    channel_types           channel.channel_type[] NOT NULL DEFAULT '{}',
    required_skill_ids      UUID[] NOT NULL DEFAULT '{}',
    sla_target_sec          INTEGER NOT NULL DEFAULT 60 CHECK (sla_target_sec > 0),
    max_wait_sec            INTEGER NOT NULL DEFAULT 600 CHECK (max_wait_sec > 0),
    overflow_queue_id       UUID,
    priority_weight         SMALLINT NOT NULL DEFAULT 100 CHECK (priority_weight > 0),
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, code),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, overflow_queue_id) REFERENCES workforce.queues (tenant_id, id) ON DELETE SET NULL
);

-- FK diferida desde conversation.conversations hacia workforce.queues
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'fk_conversations_queue_tenant'
    ) THEN
        ALTER TABLE conversation.conversations
            ADD CONSTRAINT fk_conversations_queue_tenant
            FOREIGN KEY (tenant_id, queue_id)
            REFERENCES workforce.queues (tenant_id, id) ON DELETE SET NULL;
    END IF;
END
$$;

CREATE TABLE IF NOT EXISTS workforce.queue_members (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    queue_id                UUID NOT NULL,
    user_id                 UUID NOT NULL,
    max_concurrent_chats    SMALLINT NOT NULL DEFAULT 3 CHECK (max_concurrent_chats >= 0),
    max_concurrent_emails   SMALLINT NOT NULL DEFAULT 5 CHECK (max_concurrent_emails >= 0),
    max_concurrent_calls    SMALLINT NOT NULL DEFAULT 1 CHECK (max_concurrent_calls BETWEEN 0 AND 2),
    priority_rank           SMALLINT NOT NULL DEFAULT 1,
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, queue_id, user_id),
    FOREIGN KEY (tenant_id, queue_id) REFERENCES workforce.queues (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE CASCADE
);

-- Eventos de presencia de agentes (PARTICIONADA por RANGE created_at)
CREATE TABLE IF NOT EXISTS workforce.agent_presence_events (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    user_id                 UUID NOT NULL,
    presence_state          TEXT NOT NULL CHECK (presence_state IN ('OFFLINE', 'AVAILABLE', 'BUSY', 'ACW', 'BREAK', 'LUNCH', 'TRAINING', 'MEETING', 'AWAY')),
    reason_code             TEXT,
    source                  TEXT NOT NULL DEFAULT 'AGENT_DESKTOP',
    started_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    ended_at                TIMESTAMPTZ,
    duration_sec            INTEGER CHECK (duration_sec IS NULL OR duration_sec >= 0),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id, created_at),
    FOREIGN KEY (tenant_id, user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE CASCADE
) PARTITION BY RANGE (created_at);

CREATE TABLE IF NOT EXISTS workforce.agent_capacity_snapshots (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    user_id                 UUID NOT NULL,
    presence_state          TEXT NOT NULL,
    active_voice_count      SMALLINT NOT NULL DEFAULT 0 CHECK (active_voice_count >= 0),
    active_chat_count       SMALLINT NOT NULL DEFAULT 0 CHECK (active_chat_count >= 0),
    active_email_count      SMALLINT NOT NULL DEFAULT 0 CHECK (active_email_count >= 0),
    max_capacity_score      NUMERIC(5,2) NOT NULL DEFAULT 1.00,
    used_capacity_score     NUMERIC(5,2) NOT NULL DEFAULT 0.00,
    is_routable             BOOLEAN NOT NULL DEFAULT false,
    captured_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE CASCADE
);

-- ----------------------------------------------------------------------------
-- SCHEMA: routing (Smart Routing Híbrido: Reglas Duras + Scoring Explicable)
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS routing.routing_policies (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    code                    TEXT NOT NULL,
    name                    TEXT NOT NULL,
    description             TEXT,
    execution_mode          TEXT NOT NULL DEFAULT 'RULES_ONLY' CHECK (execution_mode IN ('RULES_ONLY', 'SHADOW_ML', 'HYBRID_ML')),
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_by              UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, code),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS routing.routing_policy_versions (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    policy_id               UUID NOT NULL,
    version_number          INTEGER NOT NULL CHECK (version_number > 0),
    status                  TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'SHADOW', 'PUBLISHED', 'RETIRED')),
    hard_rules_config       JSONB NOT NULL DEFAULT '{}'::jsonb,
    scoring_weights         JSONB NOT NULL DEFAULT '{}'::jsonb,
    model_id                TEXT,
    model_version           TEXT,
    approved_by             UUID,
    published_at            TIMESTAMPTZ,
    created_by              UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, policy_id, version_number),
    FOREIGN KEY (tenant_id, policy_id) REFERENCES routing.routing_policies (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS routing.routing_rules (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    policy_version_id       UUID NOT NULL,
    rule_order              INTEGER NOT NULL,
    rule_name               TEXT NOT NULL,
    rule_type               TEXT NOT NULL CHECK (rule_type IN ('HARD_FILTER', 'QUEUE_SELECTOR', 'PRIORITY_BOOST', 'FALLBACK')),
    condition_expression    JSONB NOT NULL,
    action_definition       JSONB NOT NULL,
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, policy_version_id) REFERENCES routing.routing_policy_versions (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS routing.routing_decisions (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    conversation_id         UUID NOT NULL,
    policy_version_id       UUID NOT NULL,
    selected_queue_id       UUID,
    selected_agent_id       UUID,
    model_id                TEXT,
    model_version           TEXT,
    winning_score           NUMERIC(8,5),
    estimated_wait_sec      INTEGER CHECK (estimated_wait_sec IS NULL OR estimated_wait_sec >= 0),
    allowed_features_used   JSONB NOT NULL DEFAULT '{}'::jsonb,
    reason_codes            TEXT[] NOT NULL DEFAULT '{}',
    fallback_used           BOOLEAN NOT NULL DEFAULT false,
    fallback_reason         TEXT,
    is_shadow_evaluation    BOOLEAN NOT NULL DEFAULT false,
    latency_ms              INTEGER NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
    decided_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, policy_version_id) REFERENCES routing.routing_policy_versions (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, selected_queue_id) REFERENCES workforce.queues (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, selected_agent_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS routing.routing_candidates (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    routing_decision_id     UUID NOT NULL,
    candidate_user_id       UUID NOT NULL,
    candidate_queue_id      UUID,
    is_eligible             BOOLEAN NOT NULL,
    exclusion_reasons       TEXT[] NOT NULL DEFAULT '{}',
    predicted_score         NUMERIC(8,5),
    feature_contributions   JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, routing_decision_id) REFERENCES routing.routing_decisions (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, candidate_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, candidate_queue_id) REFERENCES workforce.queues (tenant_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS routing.routing_overrides (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    routing_decision_id     UUID NOT NULL,
    conversation_id         UUID NOT NULL,
    override_by_user_id     UUID NOT NULL,
    new_queue_id            UUID,
    new_agent_id            UUID,
    override_reason         TEXT NOT NULL,
    overridden_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, routing_decision_id) REFERENCES routing.routing_decisions (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, override_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, new_queue_id) REFERENCES workforce.queues (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, new_agent_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);
