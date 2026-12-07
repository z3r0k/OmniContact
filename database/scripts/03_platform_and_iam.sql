-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x ENTERPRISE DATABASE
-- Script 03: Dominios PLATFORM e IAM (16 Tablas)
-- Autoría: Arquitecto PostgreSQL
-- ============================================================================

-- ----------------------------------------------------------------------------
-- SCHEMA: platform (5 tablas)
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS platform.tenants (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    slug                CITEXT NOT NULL UNIQUE,
    legal_name          TEXT NOT NULL,
    display_name        TEXT NOT NULL,
    status              platform.tenant_status NOT NULL DEFAULT 'TRIAL',
    default_timezone    TEXT NOT NULL DEFAULT 'UTC',
    default_locale      TEXT NOT NULL DEFAULT 'es-CO',
    country_code        CHAR(2),
    industry            TEXT,
    data_residency_region TEXT NOT NULL DEFAULT 'us-east-1',
    encryption_key_ref  TEXT,
    metadata            JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS platform.tenant_settings (
    tenant_id           UUID NOT NULL,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    setting_key         TEXT NOT NULL,
    setting_value       JSONB NOT NULL,
    version             INTEGER NOT NULL DEFAULT 1,
    is_active           BOOLEAN NOT NULL DEFAULT true,
    updated_by          UUID,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, setting_key, version),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS platform.tenant_domains (
    tenant_id           UUID NOT NULL,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    domain_name         CITEXT NOT NULL UNIQUE,
    is_primary          BOOLEAN NOT NULL DEFAULT false,
    is_verified         BOOLEAN NOT NULL DEFAULT false,
    verification_token  TEXT,
    verified_at         TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS platform.subscriptions (
    tenant_id           UUID NOT NULL,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    plan_code           TEXT NOT NULL,
    status              TEXT NOT NULL CHECK (status IN ('TRIAL', 'ACTIVE', 'PAST_DUE', 'CANCELLED', 'EXPIRED')),
    seat_limit          INTEGER NOT NULL DEFAULT 10 CHECK (seat_limit > 0),
    monthly_ai_token_quota BIGINT NOT NULL DEFAULT 10000000 CHECK (monthly_ai_token_quota >= 0),
    monthly_storage_gb_quota INTEGER NOT NULL DEFAULT 100 CHECK (monthly_storage_gb_quota >= 0),
    starts_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    ends_at             TIMESTAMPTZ,
    billing_metadata    JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS platform.feature_flags (
    tenant_id           UUID NOT NULL,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    flag_key            TEXT NOT NULL,
    is_enabled          BOOLEAN NOT NULL DEFAULT false,
    rollout_percentage  SMALLINT NOT NULL DEFAULT 0 CHECK (rollout_percentage BETWEEN 0 AND 100),
    conditions          JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_by          UUID,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, flag_key),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

-- ----------------------------------------------------------------------------
-- SCHEMA: iam (11 tablas)
-- ----------------------------------------------------------------------------

-- Identidad global de usuario (un usuario puede pertenecer a uno o más tenants)
CREATE TABLE IF NOT EXISTS iam.users (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email               CITEXT NOT NULL UNIQUE,
    external_idp_sub    TEXT UNIQUE,
    full_name           TEXT NOT NULL,
    avatar_uri          TEXT,
    locale              TEXT NOT NULL DEFAULT 'es-CO',
    timezone            TEXT NOT NULL DEFAULT 'UTC',
    mfa_enabled         BOOLEAN NOT NULL DEFAULT false,
    is_platform_super_admin BOOLEAN NOT NULL DEFAULT false,
    is_active           BOOLEAN NOT NULL DEFAULT true,
    last_login_at       TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Membresía por tenant: provee la clave compuesta (tenant_id, user_id) que
-- todas las tablas del sistema referencian para evitar asignaciones cross-tenant.
CREATE TABLE IF NOT EXISTS iam.user_tenant_memberships (
    tenant_id           UUID NOT NULL,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    user_id             UUID NOT NULL,
    membership_status   TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (membership_status IN ('INVITED', 'ACTIVE', 'SUSPENDED', 'REVOKED')),
    employee_code       TEXT,
    job_title           TEXT,
    abac_attributes     JSONB NOT NULL DEFAULT '{}'::jsonb,
    joined_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    deactivated_at      TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, user_id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (user_id) REFERENCES iam.users (id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS iam.roles (
    tenant_id           UUID NOT NULL,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    code                TEXT NOT NULL,
    name                TEXT NOT NULL,
    description         TEXT,
    is_system_role      BOOLEAN NOT NULL DEFAULT false,
    abac_scope_template JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, code),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

-- Catálogo de permisos de plataforma (compartido e inmutable por código)
CREATE TABLE IF NOT EXISTS iam.permissions (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code                TEXT NOT NULL UNIQUE,
    domain              TEXT NOT NULL,
    action              TEXT NOT NULL,
    description         TEXT NOT NULL,
    is_sensitive        BOOLEAN NOT NULL DEFAULT false,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS iam.role_permissions (
    tenant_id           UUID NOT NULL,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    role_id             UUID NOT NULL,
    permission_id       UUID NOT NULL,
    abac_constraint     JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, role_id, permission_id),
    FOREIGN KEY (tenant_id, role_id) REFERENCES iam.roles (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (permission_id) REFERENCES iam.permissions (id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS iam.user_role_assignments (
    tenant_id           UUID NOT NULL,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    user_id             UUID NOT NULL,
    role_id             UUID NOT NULL,
    scope_attributes    JSONB NOT NULL DEFAULT '{}'::jsonb,
    granted_by          UUID,
    valid_from          TIMESTAMPTZ NOT NULL DEFAULT now(),
    valid_to            TIMESTAMPTZ,
    is_break_glass      BOOLEAN NOT NULL DEFAULT false,
    break_glass_reason  TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    CHECK (valid_to IS NULL OR valid_to > valid_from),
    CHECK (NOT is_break_glass OR (break_glass_reason IS NOT NULL AND valid_to IS NOT NULL)),
    FOREIGN KEY (tenant_id, user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, role_id) REFERENCES iam.roles (tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS iam.teams (
    tenant_id           UUID NOT NULL,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    name                TEXT NOT NULL,
    code                TEXT NOT NULL,
    description         TEXT,
    supervisor_user_id  UUID,
    parent_team_id      UUID,
    is_active           BOOLEAN NOT NULL DEFAULT true,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, code),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, supervisor_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, parent_team_id) REFERENCES iam.teams (tenant_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS iam.team_members (
    tenant_id           UUID NOT NULL,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    team_id             UUID NOT NULL,
    user_id             UUID NOT NULL,
    team_role           TEXT NOT NULL DEFAULT 'MEMBER' CHECK (team_role IN ('MEMBER', 'LEAD', 'SUPERVISOR', 'COORDINATOR')),
    joined_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, team_id, user_id),
    FOREIGN KEY (tenant_id, team_id) REFERENCES iam.teams (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS iam.sessions (
    tenant_id           UUID NOT NULL,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    user_id             UUID NOT NULL,
    refresh_token_hash  TEXT NOT NULL UNIQUE,
    ip_address          INET,
    user_agent          TEXT,
    mfa_verified_at     TIMESTAMPTZ,
    expires_at          TIMESTAMPTZ NOT NULL,
    revoked_at          TIMESTAMPTZ,
    revoke_reason       TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS iam.api_clients (
    tenant_id           UUID NOT NULL,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    name                TEXT NOT NULL,
    client_id           TEXT NOT NULL UNIQUE,
    client_secret_ref   TEXT NOT NULL,
    allowed_scopes      TEXT[] NOT NULL DEFAULT '{}',
    allowed_ips         CIDR[],
    rate_limit_rpm      INTEGER NOT NULL DEFAULT 600 CHECK (rate_limit_rpm > 0),
    is_active           BOOLEAN NOT NULL DEFAULT true,
    created_by          UUID,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS iam.service_accounts (
    tenant_id           UUID NOT NULL,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    name                TEXT NOT NULL,
    code                TEXT NOT NULL,
    description         TEXT,
    role_id             UUID,
    key_secret_ref      TEXT NOT NULL,
    is_active           BOOLEAN NOT NULL DEFAULT true,
    last_used_at        TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, code),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, role_id) REFERENCES iam.roles (tenant_id, id) ON DELETE SET NULL
);
