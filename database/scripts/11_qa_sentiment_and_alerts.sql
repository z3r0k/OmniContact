-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x ENTERPRISE DATABASE
-- Script 11: Dominio QA (100% AUDITORÍA), SENTIMIENTO Y ALERTAS (10 Tablas)
-- Autoría: Arquitecto PostgreSQL
-- ============================================================================

CREATE TABLE IF NOT EXISTS qa.qa_scorecards (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    code                    TEXT NOT NULL,
    name                    TEXT NOT NULL,
    description             TEXT,
    target_subject_type     TEXT NOT NULL CHECK (target_subject_type IN ('HUMAN_AGENT', 'AI_AGENT', 'HYBRID')),
    channel_types           channel.channel_type[] NOT NULL DEFAULT '{}',
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_by              UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, code),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS qa.qa_scorecard_versions (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    scorecard_id            UUID NOT NULL,
    version_number          INTEGER NOT NULL CHECK (version_number > 0),
    passing_score           NUMERIC(5,2) NOT NULL DEFAULT 85.00 CHECK (passing_score BETWEEN 0 AND 100),
    status                  TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'CALIBRATING', 'PUBLISHED', 'RETIRED')),
    created_by              UUID NOT NULL,
    calibrated_by           UUID,
    published_at            TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, scorecard_id, version_number),
    FOREIGN KEY (tenant_id, scorecard_id) REFERENCES qa.qa_scorecards (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, created_by) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, calibrated_by) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS qa.qa_criteria (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    scorecard_version_id    UUID NOT NULL,
    criterion_code          TEXT NOT NULL,
    category                TEXT NOT NULL,
    description             TEXT NOT NULL,
    weight_pct              NUMERIC(5,2) NOT NULL CHECK (weight_pct >= 0 AND weight_pct <= 100),
    is_critical_fail        BOOLEAN NOT NULL DEFAULT false,
    rubric_guidelines       JSONB NOT NULL DEFAULT '{}'::jsonb,
    display_order           SMALLINT NOT NULL DEFAULT 1,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, scorecard_version_id, criterion_code),
    FOREIGN KEY (tenant_id, scorecard_version_id) REFERENCES qa.qa_scorecard_versions (tenant_id, id) ON DELETE CASCADE
);

-- Evaluaciones QA (cubre el 100% de elegibles o documenta excepción explícita)
CREATE TABLE IF NOT EXISTS qa.qa_evaluations (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    conversation_id         UUID NOT NULL,
    scorecard_version_id    UUID NOT NULL,
    evaluated_subject_type  TEXT NOT NULL CHECK (evaluated_subject_type IN ('HUMAN_AGENT', 'AI_AGENT')),
    evaluated_user_id       UUID,
    evaluated_ai_agent_id   UUID,
    evaluator_type          TEXT NOT NULL CHECK (evaluator_type IN ('AI_AUTOMATED', 'HUMAN_QA', 'CALIBRATION_PANEL')),
    evaluator_user_id       UUID,
    ai_interaction_id       UUID,
    evaluation_status       TEXT NOT NULL DEFAULT 'COMPLETED' CHECK (evaluation_status IN ('PENDING', 'COMPLETED', 'EXCEPTION_SKIPPED', 'DISPUTED', 'CALIBRATED', 'OVERTURNED')),
    exception_reason        TEXT,
    total_score             NUMERIC(5,2) CHECK (total_score IS NULL OR total_score BETWEEN 0 AND 100),
    passed                  BOOLEAN,
    critical_fail_triggered BOOLEAN NOT NULL DEFAULT false,
    summary_notes           TEXT,
    evaluated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    CHECK (evaluation_status <> 'EXCEPTION_SKIPPED' OR exception_reason IS NOT NULL),
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, scorecard_version_id) REFERENCES qa.qa_scorecard_versions (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, evaluated_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, evaluated_ai_agent_id) REFERENCES ai.ai_agents (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, evaluator_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, ai_interaction_id) REFERENCES ai.ai_interactions (tenant_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS qa.qa_evaluation_items (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    evaluation_id           UUID NOT NULL,
    criterion_id            UUID NOT NULL,
    score_awarded           NUMERIC(5,2) NOT NULL CHECK (score_awarded >= 0),
    max_score               NUMERIC(5,2) NOT NULL CHECK (max_score >= 0),
    passed                  BOOLEAN NOT NULL,
    critical_failed         BOOLEAN NOT NULL DEFAULT false,
    evidence_excerpt        TEXT,
    evidence_message_id     UUID,
    evidence_timestamp_ms   INTEGER,
    rationale               TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, evaluation_id, criterion_id),
    FOREIGN KEY (tenant_id, evaluation_id) REFERENCES qa.qa_evaluations (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, criterion_id) REFERENCES qa.qa_criteria (tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS qa.qa_calibrations (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    evaluation_id           UUID NOT NULL,
    reviewer_user_id        UUID NOT NULL,
    is_independent_calibration BOOLEAN NOT NULL DEFAULT true,
    calibrated_score        NUMERIC(5,2) NOT NULL CHECK (calibrated_score BETWEEN 0 AND 100),
    score_delta             NUMERIC(6,2) NOT NULL,
    agreement_status        TEXT NOT NULL CHECK (agreement_status IN ('FULL_AGREEMENT', 'MINOR_VARIANCE', 'MAJOR_DISCREPANCY', 'OVERTURNED')),
    disagreement_notes      TEXT,
    calibrated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, evaluation_id) REFERENCES qa.qa_evaluations (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, reviewer_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT
);

-- Derecho a apelación / disputa del agente (Blueprint Sección 10.4)
CREATE TABLE IF NOT EXISTS qa.qa_disputes (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    evaluation_id           UUID NOT NULL,
    raised_by_user_id       UUID NOT NULL,
    reason                  TEXT NOT NULL,
    supporting_evidence     TEXT,
    status                  TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'UNDER_REVIEW', 'UPHELD', 'REJECTED', 'PARTIALLY_ADJUSTED')),
    reviewed_by_user_id     UUID,
    adjusted_score          NUMERIC(5,2) CHECK (adjusted_score IS NULL OR adjusted_score BETWEEN 0 AND 100),
    resolution_notes        TEXT,
    raised_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at             TIMESTAMPTZ,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, evaluation_id) REFERENCES qa.qa_evaluations (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, raised_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, reviewed_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

-- Señales operativas de sentimiento y urgencia (apoyo, nunca sanción automática)
CREATE TABLE IF NOT EXISTS qa.sentiment_events (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    conversation_id         UUID NOT NULL,
    message_id              UUID,
    modality                TEXT NOT NULL CHECK (modality IN ('TEXT', 'VOICE_TONE', 'MULTIMODAL')),
    sentiment_label         TEXT NOT NULL CHECK (sentiment_label IN ('VERY_NEGATIVE', 'NEGATIVE', 'NEUTRAL', 'POSITIVE', 'VERY_POSITIVE')),
    sentiment_score         NUMERIC(5,4) NOT NULL CHECK (sentiment_score BETWEEN -1 AND 1),
    frustration_score       NUMERIC(5,4) CHECK (frustration_score IS NULL OR frustration_score BETWEEN 0 AND 1),
    urgency_score           NUMERIC(5,4) CHECK (urgency_score IS NULL OR urgency_score BETWEEN 0 AND 1),
    escalation_risk_score   NUMERIC(5,4) CHECK (escalation_risk_score IS NULL OR escalation_risk_score BETWEEN 0 AND 1),
    language                TEXT NOT NULL DEFAULT 'es',
    model_version           TEXT NOT NULL,
    evidence_excerpt        TEXT,
    detected_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS qa.alerts (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    alert_type              TEXT NOT NULL CHECK (alert_type IN (
        'SENTIMENT_ESCALATION', 'SLA_WARNING', 'SLA_BREACH', 'QA_CRITICAL_FAIL',
        'AI_PROMPT_INJECTION', 'AI_ABSTENTION_SPIKE', 'CONNECTOR_DEGRADED',
        'QUEUE_OVERFLOW', 'SECURITY_ANOMALY'
    )),
    severity                qa.alert_severity NOT NULL,
    status                  TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED', 'DISMISSED')),
    conversation_id         UUID,
    case_id                 UUID,
    queue_id                UUID,
    assigned_supervisor_id  UUID,
    title                   TEXT NOT NULL,
    reason_summary          TEXT NOT NULL,
    evidence_payload        JSONB NOT NULL DEFAULT '{}'::jsonb,
    raised_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at             TIMESTAMPTZ,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, case_id) REFERENCES cases.pqrs_cases (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, queue_id) REFERENCES workforce.queues (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, assigned_supervisor_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS qa.alert_acknowledgements (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    alert_id                UUID NOT NULL,
    user_id                 UUID NOT NULL,
    action_taken            TEXT NOT NULL CHECK (action_taken IN ('ACKNOWLEDGED', 'INTERVENED', 'REASSIGNED', 'ESCALATED', 'RESOLVED', 'FALSE_POSITIVE')),
    notes                   TEXT,
    acted_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, alert_id) REFERENCES qa.alerts (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT
);
