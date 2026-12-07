-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x ENTERPRISE DATABASE
-- Script 06: Dominio CONVERSATION / MESSAGES (13 Tablas, 1 Particionada)
-- Autoría: Arquitecto PostgreSQL
-- ============================================================================

CREATE TABLE IF NOT EXISTS conversation.conversations (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    contact_id              UUID NOT NULL,
    channel_account_id      UUID NOT NULL,
    channel_type            channel.channel_type NOT NULL,
    external_conversation_id TEXT,
    parent_conversation_id  UUID,
    status                  conversation.conversation_status NOT NULL DEFAULT 'NEW',
    priority                cases.priority_level NOT NULL DEFAULT 'MEDIUM',
    queue_id                UUID,
    assigned_user_id        UUID,
    active_ai_agent_id      UUID,
    detected_language       TEXT NOT NULL DEFAULT 'es',
    detected_intent         TEXT,
    detected_sub_intent     TEXT,
    intent_complexity       TEXT NOT NULL DEFAULT 'STANDARD' CHECK (intent_complexity IN ('SIMPLE', 'STANDARD', 'COMPLEX', 'CRITICAL')),
    pqrs_type_detected      cases.pqrs_type,
    is_bot_handled          BOOLEAN NOT NULL DEFAULT false,
    had_human_handoff       BOOLEAN NOT NULL DEFAULT false,
    is_recontact            BOOLEAN NOT NULL DEFAULT false,
    is_fcr_eligible         BOOLEAN NOT NULL DEFAULT true,
    is_resolved_first_contact BOOLEAN,
    reopened_count          SMALLINT NOT NULL DEFAULT 0 CHECK (reopened_count >= 0),
    transfer_count          SMALLINT NOT NULL DEFAULT 0 CHECK (transfer_count >= 0),
    talk_duration_sec       INTEGER NOT NULL DEFAULT 0 CHECK (talk_duration_sec >= 0),
    hold_duration_sec       INTEGER NOT NULL DEFAULT 0 CHECK (hold_duration_sec >= 0),
    acw_duration_sec        INTEGER NOT NULL DEFAULT 0 CHECK (acw_duration_sec >= 0),
    wait_duration_sec       INTEGER NOT NULL DEFAULT 0 CHECK (wait_duration_sec >= 0),
    sla_target_sec          INTEGER CHECK (sla_target_sec IS NULL OR sla_target_sec > 0),
    sla_met                 BOOLEAN,
    data_classification     platform.data_classification NOT NULL DEFAULT 'CONFIDENTIAL',
    context_summary         TEXT,
    metadata                JSONB NOT NULL DEFAULT '{}'::jsonb,
    started_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    first_response_at       TIMESTAMPTZ,
    queued_at               TIMESTAMPTZ,
    assigned_at             TIMESTAMPTZ,
    resolved_at             TIMESTAMPTZ,
    closed_at               TIMESTAMPTZ,
    last_message_at         TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    CHECK (parent_conversation_id IS NULL OR parent_conversation_id <> id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, contact_id) REFERENCES crm.contacts (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, channel_account_id) REFERENCES channel.channel_accounts (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, parent_conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, assigned_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS conversation.conversation_participants (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    conversation_id         UUID NOT NULL,
    participant_type        channel.sender_type NOT NULL,
    contact_id              UUID,
    user_id                 UUID,
    ai_agent_id             UUID,
    role_in_conversation    TEXT NOT NULL DEFAULT 'PARTICIPANT' CHECK (role_in_conversation IN ('CUSTOMER', 'PRIMARY_AGENT', 'SECONDARY_AGENT', 'AI_BOT', 'SUPERVISOR_SILENT', 'SUPERVISOR_WHISPER', 'SUPERVISOR_BARGE')),
    joined_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    left_at                 TIMESTAMPTZ,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, contact_id) REFERENCES crm.contacts (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS conversation.conversation_assignments (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    conversation_id         UUID NOT NULL,
    queue_id                UUID,
    assigned_user_id        UUID,
    assigned_by_user_id     UUID,
    routing_decision_id     UUID,
    assignment_source       TEXT NOT NULL CHECK (assignment_source IN ('SMART_ROUTING', 'RULE_FALLBACK', 'MANUAL_CLAIM', 'SUPERVISOR_ASSIGN', 'TRANSFER', 'BOT_HANDOFF')),
    assigned_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    accepted_at             TIMESTAMPTZ,
    released_at             TIMESTAMPTZ,
    release_reason          TEXT,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, assigned_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, assigned_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS conversation.conversation_transfers (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    conversation_id         UUID NOT NULL,
    from_user_id            UUID,
    from_ai_agent_id        UUID,
    from_queue_id           UUID,
    to_user_id              UUID,
    to_queue_id             UUID,
    transfer_type           TEXT NOT NULL CHECK (transfer_type IN ('BOT_TO_HUMAN', 'WARM_TRANSFER', 'COLD_TRANSFER', 'QUEUE_ESCALATION', 'SUPERVISOR_TAKEOVER')),
    reason_code             TEXT NOT NULL,
    handoff_context_summary TEXT NOT NULL,
    preserved_sources       JSONB NOT NULL DEFAULT '[]'::jsonb,
    transferred_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, from_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, to_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

-- Mensajes omnicanal (PARTICIONADA por RANGE created_at)
CREATE TABLE IF NOT EXISTS conversation.messages (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    conversation_id         UUID NOT NULL,
    channel_account_id      UUID NOT NULL,
    channel_type            channel.channel_type NOT NULL,
    external_message_id     TEXT,
    reply_to_message_id     UUID,
    direction               channel.message_direction NOT NULL,
    sender_type             channel.sender_type NOT NULL,
    sender_contact_id       UUID,
    sender_user_id          UUID,
    sender_ai_agent_id      UUID,
    ai_interaction_id       UUID,
    content_type            TEXT NOT NULL DEFAULT 'TEXT' CHECK (content_type IN ('TEXT', 'HTML', 'MARKDOWN', 'TEMPLATE', 'AUDIO', 'IMAGE', 'DOCUMENT', 'EVENT', 'INTERNAL_NOTE')),
    body_text               TEXT,
    body_structured         JSONB,
    is_pii_redacted         BOOLEAN NOT NULL DEFAULT false,
    is_public_social        BOOLEAN NOT NULL DEFAULT false,
    locale                  TEXT,
    provider_metadata       JSONB NOT NULL DEFAULT '{}'::jsonb,
    correlation_id          TEXT,
    sent_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id, created_at),
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, channel_account_id) REFERENCES channel.channel_accounts (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, sender_contact_id) REFERENCES crm.contacts (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, sender_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
) PARTITION BY RANGE (created_at);

CREATE TABLE IF NOT EXISTS conversation.message_attachments (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    message_id              UUID NOT NULL,
    message_created_at      TIMESTAMPTZ NOT NULL,
    file_name               TEXT NOT NULL,
    mime_type               TEXT NOT NULL,
    file_size_bytes         BIGINT NOT NULL CHECK (file_size_bytes >= 0),
    sha256_hash             TEXT NOT NULL,
    storage_uri             TEXT NOT NULL,
    av_scan_status          TEXT NOT NULL DEFAULT 'PENDING' CHECK (av_scan_status IN ('PENDING', 'CLEAN', 'INFECTED', 'BLOCKED_POLICY', 'ERROR')),
    av_scanned_at           TIMESTAMPTZ,
    data_classification     platform.data_classification NOT NULL DEFAULT 'CONFIDENTIAL',
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, message_id, message_created_at) REFERENCES conversation.messages (tenant_id, id, created_at) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS conversation.message_delivery_statuses (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    message_id              UUID NOT NULL,
    message_created_at      TIMESTAMPTZ NOT NULL,
    provider_message_id     TEXT,
    status                  TEXT NOT NULL CHECK (status IN ('ACCEPTED', 'SENT', 'DELIVERED', 'READ', 'BOUNCED', 'FAILED')),
    provider_error_code     TEXT,
    provider_error_message  TEXT,
    status_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, message_id, message_created_at) REFERENCES conversation.messages (tenant_id, id, created_at) ON DELETE CASCADE
);

-- Telefonía / Voicebot (Blueprint Sección 4.2 y 4.4)
CREATE TABLE IF NOT EXISTS conversation.call_sessions (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    conversation_id         UUID NOT NULL,
    channel_account_id      UUID NOT NULL,
    provider_call_id        TEXT NOT NULL,
    sip_call_id             TEXT,
    direction               channel.message_direction NOT NULL,
    caller_number           TEXT,
    callee_number           TEXT,
    call_status             TEXT NOT NULL CHECK (call_status IN ('RINGING', 'IVR', 'VOICEBOT', 'QUEUED', 'CONNECTED', 'ON_HOLD', 'TRANSFERRED', 'COMPLETED', 'ABANDONED', 'FAILED')),
    ivr_path                TEXT[],
    dtmf_verified           BOOLEAN NOT NULL DEFAULT false,
    recording_consent_status TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK (recording_consent_status IN ('GRANTED', 'DENIED', 'NOT_REQUIRED', 'UNKNOWN')),
    ring_duration_sec       INTEGER NOT NULL DEFAULT 0 CHECK (ring_duration_sec >= 0),
    talk_duration_sec       INTEGER NOT NULL DEFAULT 0 CHECK (talk_duration_sec >= 0),
    hold_duration_sec       INTEGER NOT NULL DEFAULT 0 CHECK (hold_duration_sec >= 0),
    mos_score               NUMERIC(3,2) CHECK (mos_score IS NULL OR mos_score BETWEEN 1.00 AND 5.00),
    jitter_ms               NUMERIC(8,2),
    packet_loss_pct         NUMERIC(5,2),
    started_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    answered_at             TIMESTAMPTZ,
    ended_at                TIMESTAMPTZ,
    hangup_cause            TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, channel_account_id, provider_call_id),
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, channel_account_id) REFERENCES channel.channel_accounts (tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS conversation.call_recordings (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    call_session_id         UUID NOT NULL,
    storage_uri             TEXT NOT NULL,
    sha256_hash             TEXT NOT NULL,
    mime_type               TEXT NOT NULL DEFAULT 'audio/ogg',
    duration_sec            INTEGER NOT NULL CHECK (duration_sec >= 0),
    file_size_bytes         BIGINT NOT NULL CHECK (file_size_bytes >= 0),
    is_redacted             BOOLEAN NOT NULL DEFAULT false,
    kms_key_id              TEXT,
    retention_until         TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, call_session_id) REFERENCES conversation.call_sessions (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS conversation.call_transcripts (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    call_session_id         UUID NOT NULL,
    conversation_id         UUID NOT NULL,
    asr_provider            TEXT NOT NULL,
    asr_model_version       TEXT NOT NULL,
    language                TEXT NOT NULL DEFAULT 'es',
    full_text               TEXT NOT NULL,
    is_pii_redacted         BOOLEAN NOT NULL DEFAULT false,
    avg_confidence          NUMERIC(5,4) CHECK (avg_confidence IS NULL OR avg_confidence BETWEEN 0 AND 1),
    diarization_enabled     BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, call_session_id) REFERENCES conversation.call_sessions (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS conversation.transcript_segments (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    call_transcript_id      UUID NOT NULL,
    segment_index           INTEGER NOT NULL CHECK (segment_index >= 0),
    speaker_label           TEXT NOT NULL,
    speaker_type            channel.sender_type,
    start_ms                INTEGER NOT NULL CHECK (start_ms >= 0),
    end_ms                  INTEGER NOT NULL CHECK (end_ms >= start_ms),
    text_content            TEXT NOT NULL,
    confidence              NUMERIC(5,4) CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, call_transcript_id, segment_index),
    FOREIGN KEY (tenant_id, call_transcript_id) REFERENCES conversation.call_transcripts (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS conversation.conversation_tags (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    conversation_id         UUID NOT NULL,
    tag_name                TEXT NOT NULL,
    tag_source              TEXT NOT NULL DEFAULT 'HUMAN' CHECK (tag_source IN ('HUMAN', 'AI', 'RULE')),
    added_by_user_id        UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, conversation_id, tag_name),
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, added_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS conversation.conversation_dispositions (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    conversation_id         UUID NOT NULL,
    reason_code             TEXT NOT NULL,
    sub_reason_code         TEXT,
    product_code            TEXT,
    outcome_code            TEXT NOT NULL,
    notes                   TEXT,
    suggested_by_ai         BOOLEAN NOT NULL DEFAULT false,
    confirmed_by_user_id    UUID,
    confirmed_at            TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, confirmed_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);
