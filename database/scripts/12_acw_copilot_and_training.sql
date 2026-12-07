-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x ENTERPRISE DATABASE
-- Script 12: ACW AUTOMÁTICO, COPILOTO EN TIEMPO REAL Y TRAINING (11 Tablas)
-- Autoría: Arquitecto PostgreSQL
-- ============================================================================

-- ----------------------------------------------------------------------------
-- ACW & COPILOT (en schema ai)
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ai.acw_records (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    conversation_id         UUID NOT NULL,
    ai_interaction_id       UUID,
    agent_user_id           UUID NOT NULL,
    ai_draft_summary        TEXT NOT NULL,
    human_final_summary     TEXT,
    suggested_disposition   TEXT,
    final_disposition       TEXT,
    commitments_json        JSONB NOT NULL DEFAULT '[]'::jsonb,
    followup_tasks_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
    followup_message_draft  TEXT,
    human_edit_distance_pct NUMERIC(5,2) CHECK (human_edit_distance_pct IS NULL OR human_edit_distance_pct BETWEEN 0 AND 100),
    approval_status         TEXT NOT NULL DEFAULT 'DRAFT' CHECK (approval_status IN ('DRAFT', 'ACCEPTED', 'EDITED_ACCEPTED', 'REJECTED')),
    acw_started_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    acw_completed_at        TIMESTAMPTZ,
    acw_duration_sec        INTEGER CHECK (acw_duration_sec IS NULL OR acw_duration_sec >= 0),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, conversation_id),
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, ai_interaction_id) REFERENCES ai.ai_interactions (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, agent_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS ai.acw_field_suggestions (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    acw_record_id           UUID NOT NULL,
    target_system           TEXT NOT NULL DEFAULT 'CRM',
    field_name              TEXT NOT NULL,
    suggested_value         TEXT,
    final_value             TEXT,
    confidence_score        NUMERIC(5,4) CHECK (confidence_score IS NULL OR confidence_score BETWEEN 0 AND 1),
    agent_action            TEXT NOT NULL DEFAULT 'PENDING' CHECK (agent_action IN ('PENDING', 'ACCEPTED', 'MODIFIED', 'REJECTED')),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, acw_record_id) REFERENCES ai.acw_records (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ai.copilot_sessions (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    conversation_id         UUID NOT NULL,
    agent_user_id           UUID NOT NULL,
    status                  TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'PAUSED', 'ENDED', 'ERROR')),
    suggestions_generated   INTEGER NOT NULL DEFAULT 0 CHECK (suggestions_generated >= 0),
    suggestions_accepted    INTEGER NOT NULL DEFAULT 0 CHECK (suggestions_accepted >= 0),
    started_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    ended_at                TIMESTAMPTZ,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, agent_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS ai.copilot_suggestions (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    copilot_session_id      UUID NOT NULL,
    ai_interaction_id       UUID,
    suggestion_type         TEXT NOT NULL CHECK (suggestion_type IN ('REPLY_DRAFT', 'KNOWLEDGE_CARD', 'COMPLIANCE_ALERT', 'NEXT_BEST_ACTION', 'CLARIFYING_QUESTION', 'TRANSFER_SUMMARY')),
    title                   TEXT,
    content_text            TEXT NOT NULL,
    cited_document_version_ids UUID[] NOT NULL DEFAULT '{}',
    confidence_score        NUMERIC(5,4) CHECK (confidence_score IS NULL OR confidence_score BETWEEN 0 AND 1),
    latency_ms              INTEGER CHECK (latency_ms IS NULL OR latency_ms >= 0),
    agent_decision          TEXT NOT NULL DEFAULT 'SHOWN' CHECK (agent_decision IN ('SHOWN', 'ACCEPTED', 'EDITED_SENT', 'DISMISSED', 'IGNORED')),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    decided_at              TIMESTAMPTZ,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, copilot_session_id) REFERENCES ai.copilot_sessions (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, ai_interaction_id) REFERENCES ai.ai_interactions (tenant_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS ai.copilot_feedback (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    copilot_suggestion_id   UUID NOT NULL,
    agent_user_id           UUID NOT NULL,
    helpful                 BOOLEAN NOT NULL,
    reason_code             TEXT,
    comment                 TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, copilot_suggestion_id) REFERENCES ai.copilot_suggestions (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, agent_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT
);

-- ----------------------------------------------------------------------------
-- SCHEMA: training (Capacitación Personalizada y Coaching - Blueprint 11.3)
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS training.competencies (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    code                    TEXT NOT NULL,
    name                    TEXT NOT NULL,
    category                TEXT NOT NULL,
    description             TEXT,
    linked_skill_id         UUID,
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, code),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, linked_skill_id) REFERENCES workforce.skills (tenant_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS training.training_modules (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    competency_id           UUID NOT NULL,
    code                    TEXT NOT NULL,
    title                   TEXT NOT NULL,
    module_type             TEXT NOT NULL CHECK (module_type IN ('MICROLEARNING', 'READING', 'SIMULATION', 'QUIZ', 'PRACTICE_LAB', 'COACHING_GUIDE')),
    estimated_duration_min  SMALLINT NOT NULL CHECK (estimated_duration_min > 0),
    content_uri             TEXT,
    linked_document_id      UUID,
    passing_score           NUMERIC(5,2) DEFAULT 80.00 CHECK (passing_score IS NULL OR passing_score BETWEEN 0 AND 100),
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_by              UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, code),
    FOREIGN KEY (tenant_id, competency_id) REFERENCES training.competencies (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, linked_document_id) REFERENCES knowledge.knowledge_documents (tenant_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS training.training_recommendations (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    user_id                 UUID NOT NULL,
    competency_id           UUID NOT NULL,
    training_module_id      UUID NOT NULL,
    trigger_source          TEXT NOT NULL CHECK (trigger_source IN ('QA_GAP', 'FCR_GAP', 'REOPEN_PATTERN', 'SUPERVISOR_FEEDBACK', 'POLICY_UPDATE', 'ONBOARDING')),
    evidence_evaluation_ids UUID[] NOT NULL DEFAULT '{}',
    rationale               TEXT NOT NULL,
    baseline_metric_value   NUMERIC(10,4),
    post_training_metric_value NUMERIC(10,4),
    status                  TEXT NOT NULL DEFAULT 'RECOMMENDED' CHECK (status IN ('RECOMMENDED', 'APPROVED_BY_TRAINER', 'ASSIGNED', 'COMPLETED', 'DISMISSED')),
    reviewed_by_user_id     UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, competency_id) REFERENCES training.competencies (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, training_module_id) REFERENCES training.training_modules (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, reviewed_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS training.training_assignments (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    recommendation_id       UUID,
    user_id                 UUID NOT NULL,
    training_module_id      UUID NOT NULL,
    assigned_by_user_id     UUID NOT NULL,
    due_at                  TIMESTAMPTZ,
    status                  TEXT NOT NULL DEFAULT 'ASSIGNED' CHECK (status IN ('ASSIGNED', 'IN_PROGRESS', 'COMPLETED', 'OVERDUE', 'CANCELLED')),
    assigned_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at            TIMESTAMPTZ,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, recommendation_id) REFERENCES training.training_recommendations (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, training_module_id) REFERENCES training.training_modules (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, assigned_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS training.training_progress (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    assignment_id           UUID NOT NULL,
    user_id                 UUID NOT NULL,
    progress_pct            NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK (progress_pct BETWEEN 0 AND 100),
    assessment_score        NUMERIC(5,2) CHECK (assessment_score IS NULL OR assessment_score BETWEEN 0 AND 100),
    attempts_count          SMALLINT NOT NULL DEFAULT 0 CHECK (attempts_count >= 0),
    time_spent_sec          INTEGER NOT NULL DEFAULT 0 CHECK (time_spent_sec >= 0),
    last_activity_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, assignment_id),
    FOREIGN KEY (tenant_id, assignment_id) REFERENCES training.training_assignments (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS training.coaching_sessions (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    agent_user_id           UUID NOT NULL,
    coach_user_id           UUID NOT NULL,
    competency_id           UUID,
    linked_evaluation_id    UUID,
    scheduled_at            TIMESTAMPTZ NOT NULL,
    completed_at            TIMESTAMPTZ,
    status                  TEXT NOT NULL DEFAULT 'SCHEDULED' CHECK (status IN ('SCHEDULED', 'COMPLETED', 'RESCHEDULED', 'CANCELLED')),
    agenda                  TEXT,
    commitments_summary     TEXT,
    agent_acknowledged_at   TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, agent_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, coach_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, competency_id) REFERENCES training.competencies (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, linked_evaluation_id) REFERENCES qa.qa_evaluations (tenant_id, id) ON DELETE SET NULL
);
