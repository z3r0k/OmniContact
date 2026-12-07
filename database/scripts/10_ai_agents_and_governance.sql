-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x ENTERPRISE DATABASE
-- Script 10: Dominio AI ORCHESTRATION, AGENTES Y GOBIERNO IA (14 Tablas)
-- Autoría: Arquitecto PostgreSQL
-- ============================================================================

CREATE TABLE IF NOT EXISTS ai.ai_model_providers (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    provider_code           TEXT NOT NULL,
    display_name            TEXT NOT NULL,
    region                  TEXT NOT NULL,
    no_training_contract    BOOLEAN NOT NULL DEFAULT true,
    zero_data_retention     BOOLEAN NOT NULL DEFAULT false,
    max_data_classification platform.data_classification NOT NULL DEFAULT 'CONFIDENTIAL',
    credentials_secret_ref  TEXT NOT NULL,
    is_approved             BOOLEAN NOT NULL DEFAULT false,
    is_active               BOOLEAN NOT NULL DEFAULT true,
    kill_switch_engaged     BOOLEAN NOT NULL DEFAULT false,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, provider_code, region),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS ai.ai_model_deployments (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    provider_id             UUID NOT NULL,
    model_name              TEXT NOT NULL,
    model_version           TEXT NOT NULL,
    capability_type         TEXT NOT NULL CHECK (capability_type IN ('CHAT_LLM', 'EMBEDDING', 'RERANKER', 'ASR', 'TTS', 'CLASSIFIER', 'MODERATION')),
    input_cost_per_1k_usd   NUMERIC(12,6) NOT NULL DEFAULT 0,
    output_cost_per_1k_usd  NUMERIC(12,6) NOT NULL DEFAULT 0,
    max_tokens              INTEGER NOT NULL DEFAULT 4096 CHECK (max_tokens > 0),
    rate_limit_tpm          INTEGER,
    is_active               BOOLEAN NOT NULL DEFAULT true,
    kill_switch_engaged     BOOLEAN NOT NULL DEFAULT false,
    activated_by            UUID,
    activated_at            TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, provider_id, model_name, model_version),
    FOREIGN KEY (tenant_id, provider_id) REFERENCES ai.ai_model_providers (tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS ai.ai_agents (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    code                    TEXT NOT NULL,
    name                    TEXT NOT NULL,
    agent_type              TEXT NOT NULL CHECK (agent_type IN (
        'WHATSAPP_AGENT', 'VOICEBOT_AGENT', 'EMAIL_AGENT', 'WEB_CHATBOT_AGENT',
        'SOCIAL_AGENT', 'AGENT_COPILOT', 'PQRS_CLASSIFIER', 'ACW_SUMMARIZER',
        'QA_EVALUATOR', 'ROUTING_RECOMMENDER', 'SENTIMENT_RISK', 'FORECAST_TRAINING'
    )),
    channel_type            channel.channel_type,
    max_automation_level    ai.automation_level NOT NULL DEFAULT 'LEVEL_B_ASSISTED',
    allowed_collection_ids  UUID[] NOT NULL DEFAULT '{}',
    allowed_tool_names      TEXT[] NOT NULL DEFAULT '{}',
    is_active               BOOLEAN NOT NULL DEFAULT true,
    kill_switch_engaged     BOOLEAN NOT NULL DEFAULT false,
    created_by              UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, code),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS ai.ai_prompts (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    code                    TEXT NOT NULL,
    name                    TEXT NOT NULL,
    purpose                 TEXT NOT NULL,
    owner_user_id           UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, code),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS ai.ai_prompt_versions (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    prompt_id               UUID NOT NULL,
    version_number          INTEGER NOT NULL CHECK (version_number > 0),
    system_instructions     TEXT NOT NULL,
    guardrail_policy        JSONB NOT NULL DEFAULT '{}'::jsonb,
    output_schema           JSONB NOT NULL DEFAULT '{}'::jsonb,
    temperature             NUMERIC(3,2) NOT NULL DEFAULT 0.10 CHECK (temperature BETWEEN 0 AND 2),
    status                  TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'IN_REVIEW', 'APPROVED', 'ACTIVE', 'RETIRED')),
    created_by              UUID NOT NULL,
    approved_by             UUID,
    published_at            TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, prompt_id, version_number),
    FOREIGN KEY (tenant_id, prompt_id) REFERENCES ai.ai_prompts (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ai.ai_agent_versions (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    ai_agent_id             UUID NOT NULL,
    version_number          INTEGER NOT NULL CHECK (version_number > 0),
    model_deployment_id     UUID NOT NULL,
    prompt_version_id       UUID NOT NULL,
    policy_version          TEXT NOT NULL,
    confidence_thresholds   JSONB NOT NULL DEFAULT '{}'::jsonb,
    status                  TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'SHADOW', 'APPROVED', 'ACTIVE', 'RETIRED')),
    approved_by             UUID,
    published_at            TIMESTAMPTZ,
    created_by              UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, ai_agent_id, version_number),
    FOREIGN KEY (tenant_id, ai_agent_id) REFERENCES ai.ai_agents (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, model_deployment_id) REFERENCES ai.ai_model_deployments (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, prompt_version_id) REFERENCES ai.ai_prompt_versions (tenant_id, id) ON DELETE RESTRICT
);

-- Contrato de ejecución del agente IA (Blueprint Sección 6.2)
CREATE TABLE IF NOT EXISTS ai.ai_interactions (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    conversation_id         UUID NOT NULL,
    ai_agent_id             UUID NOT NULL,
    ai_agent_version_id     UUID NOT NULL,
    model_deployment_id     UUID NOT NULL,
    prompt_version_id       UUID NOT NULL,
    policy_version          TEXT NOT NULL,
    intent                  TEXT,
    sub_intent              TEXT,
    language                TEXT NOT NULL DEFAULT 'es',
    pqrs_type               cases.pqrs_type,
    priority                cases.priority_level NOT NULL DEFAULT 'MEDIUM',
    risk_level              ai.risk_level NOT NULL DEFAULT 'LOW',
    automation_level        ai.automation_level NOT NULL,
    proposed_action         TEXT NOT NULL CHECK (proposed_action IN ('AUTO_SEND', 'SUGGEST_DRAFT', 'REQUIRE_AUTH', 'HANDOFF_HUMAN', 'ABSTAIN_BLOCK', 'CLASSIFY_ONLY')),
    is_factual_response     BOOLEAN NOT NULL DEFAULT true,
    answer_draft            TEXT,
    final_sent_text         TEXT,
    confidence_signals      JSONB NOT NULL DEFAULT '{}'::jsonb,
    groundedness_score      NUMERIC(5,4) CHECK (groundedness_score IS NULL OR groundedness_score BETWEEN 0 AND 1),
    groundedness_passed     BOOLEAN,
    abstained               BOOLEAN NOT NULL DEFAULT false,
    prompt_injection_detected BOOLEAN NOT NULL DEFAULT false,
    human_approval_required BOOLEAN NOT NULL DEFAULT true,
    auto_send_allowed       BOOLEAN NOT NULL DEFAULT false,
    auto_sent               BOOLEAN NOT NULL DEFAULT false,
    approved_by_user_id     UUID,
    approved_at             TIMESTAMPTZ,
    rejected_by_user_id     UUID,
    rejection_reason        TEXT,
    block_reasons           TEXT[] NOT NULL DEFAULT '{}',
    input_tokens            INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
    output_tokens           INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
    latency_ms              INTEGER NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
    cost_estimate_usd       NUMERIC(12,6) NOT NULL DEFAULT 0 CHECK (cost_estimate_usd >= 0),
    evaluation_tags         TEXT[] NOT NULL DEFAULT '{}',
    correlation_id          TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, ai_agent_id) REFERENCES ai.ai_agents (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, ai_agent_version_id) REFERENCES ai.ai_agent_versions (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, model_deployment_id) REFERENCES ai.ai_model_deployments (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, prompt_version_id) REFERENCES ai.ai_prompt_versions (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, approved_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, rejected_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS ai.ai_tool_invocations (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    ai_interaction_id       UUID NOT NULL,
    tool_name               TEXT NOT NULL,
    tool_scope              TEXT NOT NULL,
    idempotency_key         TEXT NOT NULL,
    input_redacted          JSONB NOT NULL DEFAULT '{}'::jsonb,
    output_redacted         JSONB NOT NULL DEFAULT '{}'::jsonb,
    execution_status        TEXT NOT NULL CHECK (execution_status IN ('ALLOWED', 'BLOCKED_POLICY', 'SUCCEEDED', 'FAILED', 'TIMEOUT')),
    latency_ms              INTEGER NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
    error_code              TEXT,
    invoked_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, idempotency_key),
    FOREIGN KEY (tenant_id, ai_interaction_id) REFERENCES ai.ai_interactions (tenant_id, id) ON DELETE CASCADE
);

-- Citas verificables obligatorias por respuesta factual IA (Blueprint Sección 6.5)
CREATE TABLE IF NOT EXISTS ai.ai_source_citations (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    ai_interaction_id       UUID NOT NULL,
    document_id             UUID NOT NULL,
    document_version_id     UUID NOT NULL,
    chunk_id                UUID NOT NULL,
    citation_rank           SMALLINT NOT NULL DEFAULT 1 CHECK (citation_rank > 0),
    section_locator         TEXT,
    page_or_sheet_locator   TEXT,
    supporting_snippet      TEXT NOT NULL,
    retrieval_score         NUMERIC(6,5) NOT NULL CHECK (retrieval_score BETWEEN 0 AND 1),
    rerank_score            NUMERIC(6,5),
    grounding_verified      BOOLEAN NOT NULL DEFAULT false,
    acl_verified            BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, ai_interaction_id) REFERENCES ai.ai_interactions (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, document_id) REFERENCES knowledge.knowledge_documents (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, document_version_id) REFERENCES knowledge.knowledge_document_versions (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, chunk_id) REFERENCES knowledge.document_chunks (tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS ai.ai_policy_decisions (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    ai_interaction_id       UUID NOT NULL,
    guardrail_name          TEXT NOT NULL,
    policy_version          TEXT NOT NULL,
    decision                TEXT NOT NULL CHECK (decision IN ('PASS', 'REQUIRE_HUMAN', 'BLOCK', 'REDACT', 'FALLBACK')),
    reason_codes            TEXT[] NOT NULL DEFAULT '{}',
    details                 JSONB NOT NULL DEFAULT '{}'::jsonb,
    evaluated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, ai_interaction_id) REFERENCES ai.ai_interactions (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ai.ai_feedback (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    ai_interaction_id       UUID NOT NULL,
    submitted_by_user_id    UUID,
    feedback_source         TEXT NOT NULL CHECK (feedback_source IN ('AGENT', 'SUPERVISOR', 'QA_ANALYST', 'CUSTOMER')),
    rating                  SMALLINT CHECK (rating IS NULL OR rating BETWEEN 1 AND 5),
    verdict                 TEXT NOT NULL CHECK (verdict IN ('ACCURATE', 'EDITED_MINOR', 'EDITED_MAJOR', 'INACCURATE', 'HALLUCINATION', 'WRONG_CITATION', 'POLICY_VIOLATION')),
    notes                   TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, ai_interaction_id) REFERENCES ai.ai_interactions (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, submitted_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS ai.ai_evaluation_runs (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    ai_agent_version_id     UUID NOT NULL,
    run_name                TEXT NOT NULL,
    dataset_name            TEXT NOT NULL,
    dataset_version         TEXT NOT NULL,
    status                  TEXT NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED')),
    total_cases             INTEGER NOT NULL DEFAULT 0 CHECK (total_cases >= 0),
    recall_at_k             NUMERIC(5,4),
    precision_at_k          NUMERIC(5,4),
    mrr_score               NUMERIC(5,4),
    groundedness_pass_rate  NUMERIC(5,4),
    abstention_accuracy     NUMERIC(5,4),
    false_autosend_rate     NUMERIC(5,4),
    prompt_injection_block_rate NUMERIC(5,4),
    triggered_by_user_id    UUID,
    started_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at            TIMESTAMPTZ,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, ai_agent_version_id) REFERENCES ai.ai_agent_versions (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ai.ai_evaluation_results (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    evaluation_run_id       UUID NOT NULL,
    golden_query_id         UUID,
    test_case_ref           TEXT NOT NULL,
    expected_outcome        TEXT NOT NULL,
    actual_outcome          TEXT NOT NULL,
    passed                  BOOLEAN NOT NULL,
    groundedness_score      NUMERIC(5,4),
    citation_correct        BOOLEAN,
    failure_category        TEXT,
    details                 JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, evaluation_run_id) REFERENCES ai.ai_evaluation_runs (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, golden_query_id) REFERENCES knowledge.knowledge_golden_queries (tenant_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS ai.ai_cost_records (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    ai_interaction_id       UUID,
    model_deployment_id     UUID NOT NULL,
    usage_category          TEXT NOT NULL CHECK (usage_category IN ('CHAT_COMPLETION', 'EMBEDDING', 'RERANK', 'ASR', 'TTS', 'QA_EVAL', 'ACW', 'COPILOT')),
    input_units             INTEGER NOT NULL DEFAULT 0 CHECK (input_units >= 0),
    output_units            INTEGER NOT NULL DEFAULT 0 CHECK (output_units >= 0),
    unit_type               TEXT NOT NULL DEFAULT 'TOKENS' CHECK (unit_type IN ('TOKENS', 'AUDIO_SECONDS', 'CHARACTERS', 'REQUESTS')),
    cost_usd                NUMERIC(12,6) NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
    recorded_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, ai_interaction_id) REFERENCES ai.ai_interactions (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, model_deployment_id) REFERENCES ai.ai_model_deployments (tenant_id, id) ON DELETE RESTRICT
);
