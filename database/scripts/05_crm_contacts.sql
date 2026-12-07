-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x ENTERPRISE DATABASE
-- Script 05: Dominio CRM / Contact 360 (8 Tablas)
-- Autoría: Arquitecto PostgreSQL
-- ============================================================================

-- Perfil maestro Contact 360 por tenant
CREATE TABLE IF NOT EXISTS crm.contacts (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    external_customer_id    TEXT,
    full_name               TEXT,
    first_name              TEXT,
    last_name               TEXT,
    organization_name       TEXT,
    preferred_locale        TEXT NOT NULL DEFAULT 'es-CO',
    preferred_channel       channel.channel_type,
    status                  TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'MERGED', 'ANONYMIZED', 'BLOCKED', 'DELETED')),
    merged_into_contact_id  UUID,
    data_classification     platform.data_classification NOT NULL DEFAULT 'PII_SENSITIVE',
    risk_flags              TEXT[] NOT NULL DEFAULT '{}',
    custom_attributes       JSONB NOT NULL DEFAULT '{}'::jsonb,
    last_interaction_at     TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    CHECK (merged_into_contact_id IS NULL OR merged_into_contact_id <> id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, merged_into_contact_id) REFERENCES crm.contacts (tenant_id, id) ON DELETE SET NULL
);

-- Identidades multicanal del contacto (teléfono, correo, WhatsApp ID, social ID, etc.)
CREATE TABLE IF NOT EXISTS crm.contact_identities (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    contact_id              UUID NOT NULL,
    identity_type           TEXT NOT NULL CHECK (identity_type IN (
        'PHONE_E164', 'EMAIL', 'WHATSAPP_ID', 'FACEBOOK_PSID', 'INSTAGRAM_ID',
        'X_USER_ID', 'WEB_SESSION_ID', 'CUSTOMER_ID', 'NATIONAL_ID_HASH', 'USERNAME'
    )),
    raw_value               TEXT NOT NULL,
    normalized_value        TEXT NOT NULL,
    source_channel          channel.channel_type,
    is_primary              BOOLEAN NOT NULL DEFAULT false,
    is_verified             BOOLEAN NOT NULL DEFAULT false,
    match_method            TEXT NOT NULL DEFAULT 'DETERMINISTIC' CHECK (match_method IN ('DETERMINISTIC', 'PROBABILISTIC_APPROVED', 'MANUAL')),
    confidence_score        NUMERIC(5,4) NOT NULL DEFAULT 1.0000 CHECK (confidence_score BETWEEN 0 AND 1),
    verified_at             TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, contact_id, identity_type, normalized_value),
    FOREIGN KEY (tenant_id, contact_id) REFERENCES crm.contacts (tenant_id, id) ON DELETE CASCADE
);

-- Historial auditable de verificaciones de identidad (OTP, KBA, OAuth, agente)
CREATE TABLE IF NOT EXISTS crm.contact_identity_verifications (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    contact_id              UUID NOT NULL,
    contact_identity_id     UUID NOT NULL,
    verification_method     TEXT NOT NULL CHECK (verification_method IN ('OTP_SMS', 'OTP_EMAIL', 'OTP_WHATSAPP', 'SSO_OIDC', 'AGENT_KBA', 'DOCUMENT_KYC', 'PROVIDER_ASSERTION')),
    verification_status     TEXT NOT NULL CHECK (verification_status IN ('PENDING', 'VERIFIED', 'FAILED', 'EXPIRED', 'REVOKED')),
    verified_by_user_id     UUID,
    evidence_metadata       JSONB NOT NULL DEFAULT '{}'::jsonb,
    verified_at             TIMESTAMPTZ,
    expires_at              TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, contact_id) REFERENCES crm.contacts (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, contact_identity_id) REFERENCES crm.contact_identities (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, verified_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

-- Relaciones entre contactos (ej. titular/autorizado, representante legal, empresa/empleado)
CREATE TABLE IF NOT EXISTS crm.contact_relationships (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    source_contact_id       UUID NOT NULL,
    target_contact_id       UUID NOT NULL,
    relationship_type       TEXT NOT NULL,
    is_authorized_delegate  BOOLEAN NOT NULL DEFAULT false,
    valid_from              TIMESTAMPTZ NOT NULL DEFAULT now(),
    valid_to                TIMESTAMPTZ,
    metadata                JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    CHECK (source_contact_id <> target_contact_id),
    FOREIGN KEY (tenant_id, source_contact_id) REFERENCES crm.contacts (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, target_contact_id) REFERENCES crm.contacts (tenant_id, id) ON DELETE CASCADE
);

-- Segmentación de contactos (VIP, Enterprise, PyME, Prioritario, etc.)
CREATE TABLE IF NOT EXISTS crm.contact_segments (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    contact_id              UUID NOT NULL,
    segment_code            TEXT NOT NULL,
    segment_name            TEXT NOT NULL,
    source                  TEXT NOT NULL DEFAULT 'SYSTEM',
    assigned_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at              TIMESTAMPTZ,
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, contact_id, segment_code),
    FOREIGN KEY (tenant_id, contact_id) REFERENCES crm.contacts (tenant_id, id) ON DELETE CASCADE
);

-- Registro auditable de consentimientos (opt-in/opt-out, grabación, IA, tratamiento datos)
CREATE TABLE IF NOT EXISTS crm.consent_records (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    contact_id              UUID NOT NULL,
    consent_purpose         TEXT NOT NULL CHECK (consent_purpose IN (
        'WHATSAPP_MESSAGING', 'EMAIL_MESSAGING', 'CALL_RECORDING',
        'AI_INTERACTION', 'VOICE_ANALYTICS', 'DATA_PROCESSING', 'MARKETING'
    )),
    channel_type            channel.channel_type,
    status                  TEXT NOT NULL CHECK (status IN ('GRANTED', 'DENIED', 'REVOKED', 'EXPIRED')),
    legal_basis             TEXT NOT NULL,
    policy_version          TEXT NOT NULL,
    capture_source          TEXT NOT NULL,
    evidence_ref            TEXT,
    granted_at              TIMESTAMPTZ,
    revoked_at              TIMESTAMPTZ,
    expires_at              TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, contact_id) REFERENCES crm.contacts (tenant_id, id) ON DELETE CASCADE
);

-- Preferencias de atención y comunicación del contacto
CREATE TABLE IF NOT EXISTS crm.contact_preferences (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    contact_id              UUID NOT NULL,
    preference_key          TEXT NOT NULL,
    preference_value        JSONB NOT NULL,
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, contact_id, preference_key),
    FOREIGN KEY (tenant_id, contact_id) REFERENCES crm.contacts (tenant_id, id) ON DELETE CASCADE
);

-- Solicitudes de derechos de titulares (DSR / Habeas Data / ARCO / GDPR)
CREATE TABLE IF NOT EXISTS crm.data_subject_requests (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    contact_id              UUID,
    request_type            TEXT NOT NULL CHECK (request_type IN ('ACCESS', 'RECTIFICATION', 'ERASURE', 'PORTABILITY', 'RESTRICTION', 'OBJECTION')),
    jurisdiction            TEXT NOT NULL,
    status                  TEXT NOT NULL DEFAULT 'RECEIVED' CHECK (status IN ('RECEIVED', 'IDENTITY_VERIFYING', 'IN_PROGRESS', 'BLOCKED_LEGAL_HOLD', 'COMPLETED', 'REJECTED')),
    requested_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    due_at                  TIMESTAMPTZ NOT NULL,
    completed_at            TIMESTAMPTZ,
    assigned_officer_id     UUID,
    resolution_notes        TEXT,
    evidence_uri            TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, contact_id) REFERENCES crm.contacts (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, assigned_officer_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);
