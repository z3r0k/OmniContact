-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER — SCRIPT MAESTRO CONSOLIDADO DE BASE DE DATOS
-- Motor objetivo : PostgreSQL 18.x (compatible con PostgreSQL 16.x - 18.x)
-- Extensiones    : pgcrypto, pg_trgm, citext, pgvector (>= 0.8.x)
-- Generado por   : Equipo Multidisciplinario PostgreSQL
--                  (Arquitecto PG + Ingeniero Cloud PG + Analista de Datos PG)
-- Base           : OmniContact AI Contact Center Blueprint Integral v2.0
-- ============================================================================
-- INSTRUCCIONES DE EJECUCIÓN:
--   psql -v ON_ERROR_STOP=1 -h <host> -U <migrator_or_admin> -d <db> \
--        -f omnicontact_full_database.sql
-- ============================================================================


-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
-- PARTE 01/19: 01_extensions_schemas_roles.sql
-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>

-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x ENTERPRISE DATABASE
-- Script 01: Extensiones, Schemas y Roles Cloud de Mínimo Privilegio
-- Autoría: Equipo Multidisciplinario PostgreSQL (Arquitecto + Ing. Cloud)
-- ============================================================================

SET client_min_messages = warning;
SET standard_conforming_strings = on;

-- ----------------------------------------------------------------------------
-- 1. EXTENSIONES REQUERIDAS (Blueprint Sección 13.1 y 17.2)
-- ----------------------------------------------------------------------------
-- Nota Cloud: Verificar compatibilidad de versión de pgvector (>= 0.8.x) con
-- PostgreSQL 18.x en el proveedor gestionado (RDS, Cloud SQL, AlloyDB, CNPG).
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS vector;

-- ----------------------------------------------------------------------------
-- 2. HARDENING DEL SCHEMA PUBLIC (Estándar PostgreSQL 15+)
-- ----------------------------------------------------------------------------
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- ----------------------------------------------------------------------------
-- 3. ROLES SEGREGADOS DE MÍNIMO PRIVILEGIO (Blueprint Sección 3.2 y 17.5)
-- ----------------------------------------------------------------------------
-- Nota: Las contraseñas y usuarios de LOGIN se gestionan en KMS/Secrets Manager
-- y heredan de estos roles funcionales (NOLOGIN).
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'omnicontact_migrator') THEN
        CREATE ROLE omnicontact_migrator NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'omnicontact_app') THEN
        CREATE ROLE omnicontact_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'omnicontact_worker') THEN
        CREATE ROLE omnicontact_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'omnicontact_analytics_ro') THEN
        CREATE ROLE omnicontact_analytics_ro NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'omnicontact_auditor_ro') THEN
        CREATE ROLE omnicontact_auditor_ro NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
    END IF;
END
$$;

-- Guardrails de sesión por rol (compatibles con PgBouncer transaction pooling)
ALTER ROLE omnicontact_app SET statement_timeout = '15s';
ALTER ROLE omnicontact_app SET lock_timeout = '3s';
ALTER ROLE omnicontact_app SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE omnicontact_app SET timezone = 'UTC';

ALTER ROLE omnicontact_worker SET statement_timeout = '120s';
ALTER ROLE omnicontact_worker SET lock_timeout = '5s';
ALTER ROLE omnicontact_worker SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE omnicontact_worker SET timezone = 'UTC';

ALTER ROLE omnicontact_analytics_ro SET default_transaction_read_only = on;
ALTER ROLE omnicontact_analytics_ro SET statement_timeout = '60s';
ALTER ROLE omnicontact_analytics_ro SET lock_timeout = '3s';
ALTER ROLE omnicontact_analytics_ro SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE omnicontact_analytics_ro SET timezone = 'UTC';

ALTER ROLE omnicontact_auditor_ro SET default_transaction_read_only = on;
ALTER ROLE omnicontact_auditor_ro SET statement_timeout = '60s';
ALTER ROLE omnicontact_auditor_ro SET lock_timeout = '3s';
ALTER ROLE omnicontact_auditor_ro SET timezone = 'UTC';

ALTER ROLE omnicontact_migrator SET lock_timeout = '5s';
ALTER ROLE omnicontact_migrator SET statement_timeout = '300s';
ALTER ROLE omnicontact_migrator SET timezone = 'UTC';

-- ----------------------------------------------------------------------------
-- 4. SCHEMAS LÓGICOS POR DOMINIO (Blueprint Sección 17.3 - 16 Schemas)
-- ----------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS platform;
CREATE SCHEMA IF NOT EXISTS iam;
CREATE SCHEMA IF NOT EXISTS channel;
CREATE SCHEMA IF NOT EXISTS crm;
CREATE SCHEMA IF NOT EXISTS conversation;
CREATE SCHEMA IF NOT EXISTS cases;
CREATE SCHEMA IF NOT EXISTS workforce;
CREATE SCHEMA IF NOT EXISTS routing;
CREATE SCHEMA IF NOT EXISTS knowledge;
CREATE SCHEMA IF NOT EXISTS ai;
CREATE SCHEMA IF NOT EXISTS qa;
CREATE SCHEMA IF NOT EXISTS analytics;
CREATE SCHEMA IF NOT EXISTS wfm;
CREATE SCHEMA IF NOT EXISTS training;
CREATE SCHEMA IF NOT EXISTS audit;
CREATE SCHEMA IF NOT EXISTS integration;

COMMENT ON SCHEMA platform IS 'Tenants, configuración SaaS, suscripciones, feature flags y utilidades de plataforma';
COMMENT ON SCHEMA iam IS 'Identidad, usuarios, membresías multi-tenant, RBAC/ABAC, equipos, sesiones y cuentas de servicio';
COMMENT ON SCHEMA channel IS 'Catálogo de canales, cuentas de proveedor, referencias de secretos, webhooks y entregas';
COMMENT ON SCHEMA crm IS 'Contact 360, identidades multicanal, verificaciones, relaciones, consentimientos y derechos ARCO/DSR';
COMMENT ON SCHEMA conversation IS 'Conversaciones omnicanal, mensajes particionados, llamadas, grabaciones, transcripciones y disposiciones';
COMMENT ON SCHEMA cases IS 'Gestión de PQRS, categorías, SLAs, escalamientos y work items de coordinación';
COMMENT ON SCHEMA workforce IS 'Skills, colas, disponibilidad/presencia de agentes y snapshots de capacidad';
COMMENT ON SCHEMA routing IS 'Políticas de Smart Routing, reglas duras, decisiones explicables, candidatos y overrides';
COMMENT ON SCHEMA knowledge IS 'Knowledge Studio, versiones inmutables, ACL documental, chunks, embeddings pgvector y golden queries';
COMMENT ON SCHEMA ai IS 'Orquestador IA, agentes, prompts, modelos, interacciones, citas obligatorias, ACW y copiloto';
COMMENT ON SCHEMA qa IS 'Auditoría QA 100%, scorecards, calibraciones, disputas, análisis de sentimiento y alertas';
COMMENT ON SCHEMA analytics IS 'Diccionario KPI versionado, hechos particionados, snapshots y capa semántica BI';
COMMENT ON SCHEMA wfm IS 'Pronóstico de demanda, modelos WFM, corridas, actuals, turnos y escenarios de dotación';
COMMENT ON SCHEMA training IS 'Competencias, módulos formativos, recomendaciones personalizadas, progreso y coaching';
COMMENT ON SCHEMA audit IS 'Auditoría append-only con hash encadenado, checkpoints, exportaciones WORM, retención y legal holds';
COMMENT ON SCHEMA integration IS 'Outbox transaccional, inbox deduplication, idempotency keys, sync cursors y notificaciones';

-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
-- PARTE 02/19: 02_types_and_core_functions.sql
-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>

-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x ENTERPRISE DATABASE
-- Script 02: Tipos ENUM, Dominios y Funciones Core de Contexto Multi-Tenant
-- Autoría: Arquitecto PostgreSQL + Ingeniero Cloud PostgreSQL
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. TIPOS ENUMERADOS DE DOMINIO
-- ----------------------------------------------------------------------------
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'platform' AND t.typname = 'tenant_status') THEN
        CREATE TYPE platform.tenant_status AS ENUM ('TRIAL', 'ACTIVE', 'SUSPENDED', 'ARCHIVED');
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'platform' AND t.typname = 'data_classification') THEN
        CREATE TYPE platform.data_classification AS ENUM ('PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'RESTRICTED', 'PII_SENSITIVE');
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'channel' AND t.typname = 'channel_type') THEN
        CREATE TYPE channel.channel_type AS ENUM (
            'WHATSAPP', 'TELEPHONY', 'EMAIL', 'VOICEBOT', 'WEB_CHAT',
            'SOCIAL_FACEBOOK', 'SOCIAL_INSTAGRAM', 'SOCIAL_X', 'OTHER'
        );
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'channel' AND t.typname = 'message_direction') THEN
        CREATE TYPE channel.message_direction AS ENUM ('INBOUND', 'OUTBOUND', 'INTERNAL');
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'channel' AND t.typname = 'sender_type') THEN
        CREATE TYPE channel.sender_type AS ENUM ('CONTACT', 'HUMAN_AGENT', 'AI_AGENT', 'SYSTEM', 'SUPERVISOR');
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'conversation' AND t.typname = 'conversation_status') THEN
        CREATE TYPE conversation.conversation_status AS ENUM (
            'NEW', 'CLASSIFYING', 'BOT_ACTIVE', 'WAITING_HUMAN', 'QUEUED',
            'ASSIGNED', 'IN_PROGRESS', 'PENDING_CUSTOMER', 'RESOLVED', 'CLOSED',
            'FAILED', 'ABANDONED', 'REOPENED', 'TRANSFERRED'
        );
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'cases' AND t.typname = 'pqrs_type') THEN
        CREATE TYPE cases.pqrs_type AS ENUM ('PETITION', 'COMPLAINT', 'CLAIM', 'SUGGESTION', 'CONGRATULATION', 'OTHER');
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'cases' AND t.typname = 'case_status') THEN
        CREATE TYPE cases.case_status AS ENUM (
            'OPEN', 'TRIAGED', 'IN_PROGRESS', 'WAITING_CUSTOMER',
            'ESCALATED', 'RESOLVED', 'CLOSED', 'REOPENED', 'CANCELLED'
        );
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'cases' AND t.typname = 'priority_level') THEN
        CREATE TYPE cases.priority_level AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'URGENT', 'CRITICAL');
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'cases' AND t.typname = 'work_item_status') THEN
        CREATE TYPE cases.work_item_status AS ENUM (
            'OPEN', 'ASSIGNED', 'IN_PROGRESS', 'PENDING_APPROVAL',
            'ESCALATED', 'RESOLVED', 'CLOSED', 'CANCELLED'
        );
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'knowledge' AND t.typname = 'document_status') THEN
        CREATE TYPE knowledge.document_status AS ENUM (
            'DRAFT', 'PROCESSING', 'IN_REVIEW', 'APPROVED', 'PUBLISHED', 'EXPIRED', 'REVOKED'
        );
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'ai' AND t.typname = 'automation_level') THEN
        CREATE TYPE ai.automation_level AS ENUM (
            'LEVEL_A_AUTO_SEND', 'LEVEL_B_ASSISTED', 'LEVEL_C_HUMAN_ONLY', 'LEVEL_D_BLOCKED'
        );
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'ai' AND t.typname = 'risk_level') THEN
        CREATE TYPE ai.risk_level AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL');
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'qa' AND t.typname = 'alert_severity') THEN
        CREATE TYPE qa.alert_severity AS ENUM ('INFO', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL');
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'audit' AND t.typname = 'deletion_status') THEN
        CREATE TYPE audit.deletion_status AS ENUM (
            'REQUESTED', 'VALIDATING', 'BLOCKED_LEGAL_HOLD', 'IN_PROGRESS', 'COMPLETED', 'FAILED', 'CANCELLED'
        );
    END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 2. FUNCIONES CORE DE CONTEXTO MULTI-TENANT (COMPATIBLE CON PGBOUNCER)
-- ----------------------------------------------------------------------------

-- Obtiene el tenant_id actual de la transacción de forma segura (sin fallar en '')
CREATE OR REPLACE FUNCTION platform.current_tenant_id()
RETURNS UUID
LANGUAGE sql
STABLE
AS $$
    SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid;
$$;

-- Obtiene el actor_id actual (usuario o service account autenticado)
CREATE OR REPLACE FUNCTION platform.current_actor_id()
RETURNS UUID
LANGUAGE sql
STABLE
AS $$
    SELECT NULLIF(current_setting('app.actor_id', true), '')::uuid;
$$;

-- Obtiene el correlation_id de trazabilidad distribuida (OpenTelemetry / API)
CREATE OR REPLACE FUNCTION platform.current_correlation_id()
RETURNS TEXT
LANGUAGE sql
STABLE
AS $$
    SELECT NULLIF(current_setting('app.correlation_id', true), '');
$$;

-- Establece el contexto de tenant EXCLUSIVAMENTE para la transacción actual (is_local = true)
-- Obligatorio cuando se opera detrás de PgBouncer en modo transaction pooling.
CREATE OR REPLACE FUNCTION platform.set_tenant_context(
    p_tenant_id      UUID,
    p_actor_id       UUID DEFAULT NULL,
    p_correlation_id TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
    IF p_tenant_id IS NULL THEN
        RAISE EXCEPTION 'app.tenant_id no puede ser NULL al establecer contexto multi-tenant'
            USING ERRCODE = '22004';
    END IF;

    PERFORM set_config('app.tenant_id', p_tenant_id::text, true);

    IF p_actor_id IS NOT NULL THEN
        PERFORM set_config('app.actor_id', p_actor_id::text, true);
    ELSE
        PERFORM set_config('app.actor_id', '', true);
    END IF;

    IF p_correlation_id IS NOT NULL THEN
        PERFORM set_config('app.correlation_id', p_correlation_id, true);
    END IF;
END;
$$;

-- Limpia el contexto local de tenant dentro de la transacción
CREATE OR REPLACE FUNCTION platform.clear_tenant_context()
RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
    PERFORM set_config('app.tenant_id', '', true);
    PERFORM set_config('app.actor_id', '', true);
    PERFORM set_config('app.correlation_id', '', true);
END;
$$;

-- Trigger genérico para mantener updated_at en UTC
CREATE OR REPLACE FUNCTION platform.touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.updated_at := now();
    RETURN NEW;
END;
$$;

-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
-- PARTE 03/19: 03_platform_and_iam.sql
-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>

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

-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
-- PARTE 04/19: 04_channel_and_integration.sql
-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>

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

-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
-- PARTE 05/19: 05_crm_contacts.sql
-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>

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

-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
-- PARTE 06/19: 06_conversation_and_messages.sql
-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>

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

-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
-- PARTE 07/19: 07_cases_and_work_management.sql
-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>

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

-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
-- PARTE 08/19: 08_workforce_and_routing.sql
-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>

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

-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
-- PARTE 09/19: 09_knowledge_and_rag.sql
-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>

-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x ENTERPRISE DATABASE
-- Script 09: Dominio KNOWLEDGE STUDIO, INGESTA DOCUMENTAL Y RAG (12 Tablas)
-- Autoría: Arquitecto PostgreSQL
-- ============================================================================

CREATE TABLE IF NOT EXISTS knowledge.knowledge_categories (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    parent_category_id      UUID,
    code                    TEXT NOT NULL,
    name                    TEXT NOT NULL,
    description             TEXT,
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, code),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, parent_category_id) REFERENCES knowledge.knowledge_categories (tenant_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS knowledge.knowledge_collections (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    code                    TEXT NOT NULL,
    name                    TEXT NOT NULL,
    description             TEXT,
    owner_user_id           UUID,
    default_classification  platform.data_classification NOT NULL DEFAULT 'INTERNAL',
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, code),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, owner_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS knowledge.knowledge_documents (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    collection_id           UUID,
    category_id             UUID,
    document_code           TEXT NOT NULL,
    title                   TEXT NOT NULL,
    document_type           TEXT NOT NULL CHECK (document_type IN ('FAQ', 'POLICY', 'PROCEDURE', 'PRODUCT_MANUAL', 'SCRIPT', 'LEGAL', 'RUNBOOK', 'TROUBLESHOOTING', 'OTHER')),
    owner_id                UUID NOT NULL,
    language                TEXT NOT NULL DEFAULT 'es',
    jurisdiction            TEXT NOT NULL DEFAULT 'DEFAULT',
    classification          platform.data_classification NOT NULL DEFAULT 'INTERNAL',
    current_published_version_id UUID,
    is_archived             BOOLEAN NOT NULL DEFAULT false,
    created_by              UUID NOT NULL,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, document_code),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, collection_id) REFERENCES knowledge.knowledge_collections (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, category_id) REFERENCES knowledge.knowledge_categories (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, owner_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, created_by) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT
);

-- Versiones inmutables post-publicación (Blueprint Sección 7.4 y 7.6)
CREATE TABLE IF NOT EXISTS knowledge.knowledge_document_versions (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    document_id             UUID NOT NULL,
    version_number          INTEGER NOT NULL CHECK (version_number > 0),
    source_file_id          UUID NOT NULL DEFAULT gen_random_uuid(),
    original_file_name      TEXT NOT NULL,
    original_mime_type      TEXT NOT NULL,
    original_storage_uri    TEXT NOT NULL,
    original_sha256         TEXT NOT NULL,
    title                   TEXT NOT NULL,
    document_type           TEXT NOT NULL,
    owner_id                UUID NOT NULL,
    category_id             UUID,
    language                TEXT NOT NULL DEFAULT 'es',
    jurisdiction            TEXT NOT NULL DEFAULT 'DEFAULT',
    classification          platform.data_classification NOT NULL DEFAULT 'INTERNAL',
    allowed_roles           TEXT[] NOT NULL DEFAULT '{}',
    allowed_queues          UUID[] NOT NULL DEFAULT '{}',
    allowed_channels        channel.channel_type[] NOT NULL DEFAULT '{}',
    valid_from              TIMESTAMPTZ NOT NULL DEFAULT now(),
    valid_to                TIMESTAMPTZ,
    review_due_at           TIMESTAMPTZ,
    status                  knowledge.document_status NOT NULL DEFAULT 'DRAFT',
    approval_status         TEXT NOT NULL DEFAULT 'PENDING' CHECK (approval_status IN ('PENDING', 'SUBMITTED', 'APPROVED', 'REJECTED')),
    ingestion_version       TEXT,
    parser_version          TEXT,
    markdown_uri            TEXT,
    content_markdown        TEXT,
    ocr_applied             BOOLEAN NOT NULL DEFAULT false,
    ocr_confidence          NUMERIC(5,4) CHECK (ocr_confidence IS NULL OR ocr_confidence BETWEEN 0 AND 1),
    embedding_model_version TEXT,
    supersedes_version_id   UUID,
    created_by              UUID NOT NULL,
    approved_by             UUID,
    published_by            UUID,
    published_at            TIMESTAMPTZ,
    revoked_by              UUID,
    revoked_at              TIMESTAMPTZ,
    revocation_reason       TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, document_id, version_number),
    CHECK (valid_to IS NULL OR valid_to > valid_from),
    FOREIGN KEY (tenant_id, document_id) REFERENCES knowledge.knowledge_documents (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, owner_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, category_id) REFERENCES knowledge.knowledge_categories (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, supersedes_version_id) REFERENCES knowledge.knowledge_document_versions (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, created_by) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, approved_by) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, published_by) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, revoked_by) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT
);

-- ACL documental granular (defensa adicional y auditoría por rol/equipo/cola/canal)
CREATE TABLE IF NOT EXISTS knowledge.knowledge_document_acl (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    document_version_id     UUID NOT NULL,
    subject_type            TEXT NOT NULL CHECK (subject_type IN ('ROLE', 'TEAM', 'QUEUE', 'CHANNEL', 'USER', 'PUBLIC_PORTAL')),
    subject_identifier      TEXT NOT NULL,
    access_level            TEXT NOT NULL DEFAULT 'READ_RAG' CHECK (access_level IN ('READ_RAG', 'READ_UI', 'DOWNLOAD_ORIGINAL', 'EDIT', 'PUBLISH')),
    granted_by              UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, document_version_id, subject_type, subject_identifier, access_level),
    FOREIGN KEY (tenant_id, document_version_id) REFERENCES knowledge.knowledge_document_versions (tenant_id, id) ON DELETE CASCADE
);

-- Pipeline de ingestión documental (AV scan -> parse -> markdown -> chunk -> embed)
CREATE TABLE IF NOT EXISTS knowledge.document_ingestion_jobs (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    document_version_id     UUID NOT NULL,
    stage                   TEXT NOT NULL CHECK (stage IN ('AV_SCAN', 'EXTRACT', 'OCR', 'MARKDOWN_CONVERT', 'PII_SCAN', 'CHUNK', 'EMBED', 'GOLDEN_TEST', 'COMPLETED')),
    status                  TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'QUARANTINED')),
    av_scan_result          TEXT,
    macros_detected         BOOLEAN NOT NULL DEFAULT false,
    pii_entities_detected   INTEGER NOT NULL DEFAULT 0 CHECK (pii_entities_detected >= 0),
    parser_version          TEXT,
    quality_warnings        JSONB NOT NULL DEFAULT '[]'::jsonb,
    error_message           TEXT,
    started_at              TIMESTAMPTZ,
    completed_at            TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, document_version_id) REFERENCES knowledge.knowledge_document_versions (tenant_id, id) ON DELETE CASCADE
);

-- Artefactos intermedios de extracción (páginas PDF, hojas XLSX, slides PPTX, tablas)
CREATE TABLE IF NOT EXISTS knowledge.document_extraction_artifacts (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    document_version_id     UUID NOT NULL,
    artifact_type           TEXT NOT NULL CHECK (artifact_type IN ('MARKDOWN', 'PAGE_JSON', 'SHEET_TABLE', 'SLIDE_TEXT', 'OCR_REPORT', 'PII_REPORT')),
    storage_uri             TEXT NOT NULL,
    sha256_hash             TEXT NOT NULL,
    metadata                JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, document_version_id) REFERENCES knowledge.knowledge_document_versions (tenant_id, id) ON DELETE CASCADE
);

-- Chunks semánticos con localizador exacto y columna tsvector para búsqueda híbrida
CREATE TABLE IF NOT EXISTS knowledge.document_chunks (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    document_id             UUID NOT NULL,
    document_version_id     UUID NOT NULL,
    chunk_index             INTEGER NOT NULL CHECK (chunk_index >= 0),
    section_title           TEXT,
    section_path            TEXT[],
    content_text            TEXT NOT NULL,
    content_tsv             TSVECTOR GENERATED ALWAYS AS (
                                to_tsvector('spanish', COALESCE(section_title, '') || ' ' || content_text)
                            ) STORED,
    token_count             INTEGER NOT NULL CHECK (token_count > 0),
    page_number             INTEGER,
    sheet_name              TEXT,
    cell_range              TEXT,
    slide_number            INTEGER,
    table_identifier        TEXT,
    locator_metadata        JSONB NOT NULL DEFAULT '{}'::jsonb,
    allowed_roles           TEXT[] NOT NULL DEFAULT '{}',
    allowed_queues          UUID[] NOT NULL DEFAULT '{}',
    allowed_channels        channel.channel_type[] NOT NULL DEFAULT '{}',
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, document_version_id, chunk_index),
    FOREIGN KEY (tenant_id, document_id) REFERENCES knowledge.knowledge_documents (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, document_version_id) REFERENCES knowledge.knowledge_document_versions (tenant_id, id) ON DELETE CASCADE
);

-- Embeddings vectoriales separados (pgvector 0.8.x, 1536 dims estándar; multi-modelo)
CREATE TABLE IF NOT EXISTS knowledge.document_chunk_embeddings (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    chunk_id                UUID NOT NULL,
    document_version_id     UUID NOT NULL,
    embedding_model_version TEXT NOT NULL,
    dimensions              SMALLINT NOT NULL DEFAULT 1536 CHECK (dimensions > 0),
    embedding               vector(1536) NOT NULL,
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, chunk_id, embedding_model_version),
    FOREIGN KEY (tenant_id, chunk_id) REFERENCES knowledge.document_chunks (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, document_version_id) REFERENCES knowledge.knowledge_document_versions (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS knowledge.knowledge_publication_events (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    document_id             UUID NOT NULL,
    document_version_id     UUID NOT NULL,
    event_type              TEXT NOT NULL CHECK (event_type IN ('SUBMITTED_REVIEW', 'APPROVED', 'REJECTED', 'PUBLISHED', 'EXPIRED', 'REVOKED', 'ACL_CHANGED')),
    actor_user_id           UUID,
    notes                   TEXT,
    snapshot_metadata       JSONB NOT NULL DEFAULT '{}'::jsonb,
    occurred_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, document_id) REFERENCES knowledge.knowledge_documents (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, document_version_id) REFERENCES knowledge.knowledge_document_versions (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS knowledge.knowledge_feedback (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    document_version_id     UUID NOT NULL,
    chunk_id                UUID,
    conversation_id         UUID,
    submitted_by_user_id    UUID NOT NULL,
    feedback_type           TEXT NOT NULL CHECK (feedback_type IN ('OUTDATED', 'INACCURATE', 'MISSING_INFO', 'HELPFUL', 'ACCESS_ISSUE')),
    comment                 TEXT,
    resolved_status         TEXT NOT NULL DEFAULT 'OPEN' CHECK (resolved_status IN ('OPEN', 'ACKNOWLEDGED', 'RESOLVED', 'DISMISSED')),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, document_version_id) REFERENCES knowledge.knowledge_document_versions (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, chunk_id) REFERENCES knowledge.document_chunks (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, submitted_by_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT
);

-- Golden set de consultas de prueba para habilitar auto-respuesta (Blueprint 7.2 paso 16)
CREATE TABLE IF NOT EXISTS knowledge.knowledge_golden_queries (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    collection_id           UUID,
    query_text              TEXT NOT NULL,
    expected_document_id    UUID,
    expected_chunk_ids      UUID[] NOT NULL DEFAULT '{}',
    expected_abstention     BOOLEAN NOT NULL DEFAULT false,
    expected_answer_points  JSONB NOT NULL DEFAULT '[]'::jsonb,
    last_eval_recall_at_k   NUMERIC(5,4),
    last_eval_groundedness  NUMERIC(5,4),
    last_evaluated_at       TIMESTAMPTZ,
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_by              UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, collection_id) REFERENCES knowledge.knowledge_collections (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, expected_document_id) REFERENCES knowledge.knowledge_documents (tenant_id, id) ON DELETE SET NULL
);

-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
-- PARTE 10/19: 10_ai_agents_and_governance.sql
-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>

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

-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
-- PARTE 11/19: 11_qa_sentiment_and_alerts.sql
-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>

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

-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
-- PARTE 12/19: 12_acw_copilot_and_training.sql
-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>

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

-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
-- PARTE 13/19: 13_metrics_and_wfm.sql
-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>

-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x ENTERPRISE DATABASE
-- Script 13: Dominios ANALYTICS (KPIs) y WFM / FORECASTING (11 Tablas)
-- Autoría: Arquitecto PostgreSQL + Ingeniero Analista de Datos PostgreSQL
-- ============================================================================

-- ----------------------------------------------------------------------------
-- SCHEMA: analytics (Diccionario KPI, Hechos Particionados y Snapshots)
-- ----------------------------------------------------------------------------

-- Diccionario gobernado de KPIs (tenant_id NULL = estándar global de plataforma)
CREATE TABLE IF NOT EXISTS analytics.metric_definitions (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id               UUID,
    metric_code             TEXT NOT NULL,
    name                    TEXT NOT NULL,
    domain                  TEXT NOT NULL CHECK (domain IN ('OPERATIONAL', 'AI_PERFORMANCE', 'HUMAN_PERFORMANCE', 'QA', 'WFM', 'PQRS', 'KNOWLEDGE', 'COST')),
    owner_role              TEXT NOT NULL,
    unit                    TEXT NOT NULL,
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE CASCADE
);

-- Unicidad separada para definiciones globales y por tenant
CREATE UNIQUE INDEX IF NOT EXISTS uq_metric_definitions_global_code
    ON analytics.metric_definitions (metric_code)
    WHERE tenant_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_metric_definitions_tenant_code
    ON analytics.metric_definitions (tenant_id, metric_code)
    WHERE tenant_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS analytics.metric_definition_versions (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    metric_definition_id    UUID NOT NULL,
    version_number          INTEGER NOT NULL CHECK (version_number > 0),
    formula_expression      TEXT NOT NULL,
    denominator_definition  TEXT NOT NULL,
    inclusions_exclusions   TEXT NOT NULL,
    observation_window      TEXT,
    granularity             TEXT NOT NULL,
    allowed_dimensions      TEXT[] NOT NULL DEFAULT '{}',
    missing_data_policy     TEXT NOT NULL DEFAULT 'RETURN_NULL_ON_ZERO_DENOM',
    reconciliation_test_sql TEXT,
    effective_from          TIMESTAMPTZ NOT NULL DEFAULT now(),
    effective_to            TIMESTAMPTZ,
    approved_by             UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (metric_definition_id, version_number),
    FOREIGN KEY (metric_definition_id) REFERENCES analytics.metric_definitions (id) ON DELETE CASCADE
);

-- Tabla de hechos analíticos (PARTICIONADA por RANGE created_at)
CREATE TABLE IF NOT EXISTS analytics.metric_facts (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    metric_definition_id    UUID NOT NULL,
    metric_version_id       UUID NOT NULL,
    interval_start          TIMESTAMPTZ NOT NULL,
    interval_end            TIMESTAMPTZ NOT NULL,
    granularity             TEXT NOT NULL CHECK (granularity IN ('15M', '30M', 'HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY')),
    channel_type            channel.channel_type,
    queue_id                UUID,
    skill_id                UUID,
    team_id                 UUID,
    user_id                 UUID,
    ai_agent_id             UUID,
    model_deployment_id     UUID,
    intent                  TEXT,
    pqrs_type               cases.pqrs_type,
    priority                cases.priority_level,
    numerator_value         NUMERIC(18,6),
    denominator_value       NUMERIC(18,6),
    metric_value            NUMERIC(18,6),
    dimensions_extra        JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id, created_at),
    CHECK (interval_end > interval_start),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (metric_definition_id) REFERENCES analytics.metric_definitions (id) ON DELETE RESTRICT,
    FOREIGN KEY (metric_version_id) REFERENCES analytics.metric_definition_versions (id) ON DELETE RESTRICT
) PARTITION BY RANGE (created_at);

CREATE TABLE IF NOT EXISTS analytics.metric_snapshots (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    snapshot_type           TEXT NOT NULL CHECK (snapshot_type IN ('REALTIME_QUEUE', 'HOURLY_OPS', 'DAILY_EXEC', 'WEEKLY_QA', 'MONTHLY_AI_REVIEW')),
    snapshot_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    timezone_used           TEXT NOT NULL DEFAULT 'UTC',
    payload                 JSONB NOT NULL,
    reconciliation_status   TEXT NOT NULL DEFAULT 'UNVERIFIED' CHECK (reconciliation_status IN ('UNVERIFIED', 'RECONCILED', 'DISCREPANCY')),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

-- ----------------------------------------------------------------------------
-- SCHEMA: wfm (Pronóstico de Demanda, Turnos y Escenarios - Blueprint 11)
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS wfm.forecast_models (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    code                    TEXT NOT NULL,
    name                    TEXT NOT NULL,
    algorithm_family        TEXT NOT NULL CHECK (algorithm_family IN ('SEASONAL_NAIVE', 'PROPHET', 'LIGHTGBM', 'ARIMA_ETS', 'ENSEMBLE', 'ERLANG_C_SIM')),
    target_metric           TEXT NOT NULL CHECK (target_metric IN ('VOLUME', 'AHT_SEC', 'CONCURRENCY', 'ABANDON_RATE')),
    interval_minutes        SMALLINT NOT NULL DEFAULT 30 CHECK (interval_minutes IN (15, 30, 60)),
    is_baseline             BOOLEAN NOT NULL DEFAULT false,
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_by              UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, code),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS wfm.forecast_model_versions (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    forecast_model_id       UUID NOT NULL,
    version_number          INTEGER NOT NULL CHECK (version_number > 0),
    hyperparameters         JSONB NOT NULL DEFAULT '{}'::jsonb,
    feature_set             TEXT[] NOT NULL DEFAULT '{}',
    backtest_wape           NUMERIC(8,5),
    backtest_mase           NUMERIC(8,5),
    backtest_bias           NUMERIC(8,5),
    beats_baseline          BOOLEAN,
    status                  TEXT NOT NULL DEFAULT 'TRAINED' CHECK (status IN ('TRAINING', 'TRAINED', 'VALIDATED', 'APPROVED', 'PRODUCTION', 'RETIRED')),
    approved_by_wfm_user_id UUID,
    trained_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, forecast_model_id, version_number),
    FOREIGN KEY (tenant_id, forecast_model_id) REFERENCES wfm.forecast_models (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, approved_by_wfm_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS wfm.forecast_runs (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    model_version_id        UUID NOT NULL,
    channel_type            channel.channel_type NOT NULL,
    queue_id                UUID,
    skill_id                UUID,
    language                TEXT NOT NULL DEFAULT 'es',
    horizon_start           TIMESTAMPTZ NOT NULL,
    horizon_end             TIMESTAMPTZ NOT NULL,
    status                  TEXT NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED')),
    shrinkage_assumption_pct NUMERIC(5,2) NOT NULL DEFAULT 30.00 CHECK (shrinkage_assumption_pct BETWEEN 0 AND 95),
    triggered_by_user_id    UUID,
    started_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at            TIMESTAMPTZ,
    PRIMARY KEY (tenant_id, id),
    CHECK (horizon_end > horizon_start),
    FOREIGN KEY (tenant_id, model_version_id) REFERENCES wfm.forecast_model_versions (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, queue_id) REFERENCES workforce.queues (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, skill_id) REFERENCES workforce.skills (tenant_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS wfm.forecast_points (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    forecast_run_id         UUID NOT NULL,
    interval_start          TIMESTAMPTZ NOT NULL,
    interval_end            TIMESTAMPTZ NOT NULL,
    predicted_volume        NUMERIC(12,2) NOT NULL CHECK (predicted_volume >= 0),
    lower_bound_p10         NUMERIC(12,2),
    upper_bound_p90         NUMERIC(12,2),
    predicted_aht_sec       NUMERIC(10,2),
    predicted_concurrency   NUMERIC(5,2) DEFAULT 1.00,
    required_agents_net     NUMERIC(10,2),
    required_agents_gross   NUMERIC(10,2),
    confidence_level_pct    NUMERIC(5,2) NOT NULL DEFAULT 80.00,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, forecast_run_id, interval_start),
    FOREIGN KEY (tenant_id, forecast_run_id) REFERENCES wfm.forecast_runs (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS wfm.forecast_actuals (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    channel_type            channel.channel_type NOT NULL,
    queue_id                UUID,
    skill_id                UUID,
    language                TEXT NOT NULL DEFAULT 'es',
    interval_start          TIMESTAMPTZ NOT NULL,
    interval_end            TIMESTAMPTZ NOT NULL,
    actual_volume           INTEGER NOT NULL CHECK (actual_volume >= 0),
    actual_handled          INTEGER NOT NULL DEFAULT 0 CHECK (actual_handled >= 0),
    actual_abandoned        INTEGER NOT NULL DEFAULT 0 CHECK (actual_abandoned >= 0),
    actual_aht_sec          NUMERIC(10,2),
    actual_sla_pct          NUMERIC(5,2),
    recorded_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, queue_id) REFERENCES workforce.queues (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, skill_id) REFERENCES workforce.skills (tenant_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS wfm.workforce_schedules (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    user_id                 UUID NOT NULL,
    team_id                 UUID,
    queue_id                UUID,
    shift_date              DATE NOT NULL,
    shift_start             TIMESTAMPTZ NOT NULL,
    shift_end               TIMESTAMPTZ NOT NULL,
    activity_type           TEXT NOT NULL DEFAULT 'PRODUCTION' CHECK (activity_type IN ('PRODUCTION', 'BREAK', 'LUNCH', 'TRAINING', 'COACHING', 'MEETING', 'PTO', 'ABSENCE')),
    is_published            BOOLEAN NOT NULL DEFAULT false,
    created_by              UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    CHECK (shift_end > shift_start),
    FOREIGN KEY (tenant_id, user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, team_id) REFERENCES iam.teams (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, queue_id) REFERENCES workforce.queues (tenant_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS wfm.staffing_scenarios (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    forecast_run_id         UUID NOT NULL,
    scenario_name           TEXT NOT NULL,
    target_sla_pct          NUMERIC(5,2) NOT NULL DEFAULT 80.00,
    target_answer_sec       INTEGER NOT NULL DEFAULT 20,
    shrinkage_pct           NUMERIC(5,2) NOT NULL DEFAULT 30.00,
    bot_containment_pct     NUMERIC(5,2) NOT NULL DEFAULT 0.00,
    simulated_headcount     NUMERIC(10,2),
    simulated_abandon_pct   NUMERIC(5,2),
    simulated_cost_usd      NUMERIC(14,2),
    scenario_details        JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by              UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, forecast_run_id) REFERENCES wfm.forecast_runs (tenant_id, id) ON DELETE CASCADE
);

-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
-- PARTE 14/19: 14_audit_and_platform_ops.sql
-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>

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

-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
-- PARTE 15/19: 15_business_logic_and_triggers.sql
-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>

-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x ENTERPRISE DATABASE
-- Script 15: Lógica de Negocio PL/pgSQL, Triggers, Guardrails e Integridad
-- Autoría: Arquitecto PostgreSQL (+10 años de experiencia)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. TRIGGERS AUTOMÁTICOS DE updated_at EN TODAS LAS TABLAS MUTABLES
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT table_schema, table_name
        FROM information_schema.columns
        WHERE column_name = 'updated_at'
          AND table_schema IN (
              'platform','iam','channel','crm','conversation','cases',
              'workforce','routing','knowledge','ai','qa','analytics',
              'wfm','training','audit','integration'
          )
    LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS trg_touch_updated_at ON %I.%I;', r.table_schema, r.table_name);
        EXECUTE format(
            'CREATE TRIGGER trg_touch_updated_at BEFORE UPDATE ON %I.%I FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();',
            r.table_schema, r.table_name
        );
    END LOOP;
END
$$;

-- ----------------------------------------------------------------------------
-- 2. MÁQUINA DE ESTADOS DE CONVERSACIÓN + BLOQUEO POR TAREAS CRÍTICAS (5.2)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION conversation.enforce_conversation_state_transition()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_allowed BOOLEAN := false;
    v_blocking_items INTEGER := 0;
BEGIN
    IF TG_OP = 'INSERT' THEN
        RETURN NEW;
    END IF;

    IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
        RETURN NEW;
    END IF;

    -- Transiciones válidas según máquina de estados del Blueprint 5.2
    v_allowed := CASE OLD.status
        WHEN 'NEW' THEN NEW.status IN ('CLASSIFYING', 'BOT_ACTIVE', 'WAITING_HUMAN', 'QUEUED', 'ASSIGNED', 'FAILED', 'ABANDONED')
        WHEN 'CLASSIFYING' THEN NEW.status IN ('BOT_ACTIVE', 'WAITING_HUMAN', 'QUEUED', 'ASSIGNED', 'FAILED', 'ABANDONED')
        WHEN 'BOT_ACTIVE' THEN NEW.status IN ('WAITING_HUMAN', 'QUEUED', 'ASSIGNED', 'PENDING_CUSTOMER', 'RESOLVED', 'CLOSED', 'FAILED', 'ABANDONED', 'TRANSFERRED')
        WHEN 'WAITING_HUMAN' THEN NEW.status IN ('QUEUED', 'ASSIGNED', 'IN_PROGRESS', 'ABANDONED', 'FAILED', 'TRANSFERRED')
        WHEN 'QUEUED' THEN NEW.status IN ('ASSIGNED', 'IN_PROGRESS', 'ABANDONED', 'FAILED', 'TRANSFERRED')
        WHEN 'ASSIGNED' THEN NEW.status IN ('IN_PROGRESS', 'QUEUED', 'TRANSFERRED', 'PENDING_CUSTOMER', 'RESOLVED', 'ABANDONED')
        WHEN 'IN_PROGRESS' THEN NEW.status IN ('PENDING_CUSTOMER', 'TRANSFERRED', 'QUEUED', 'RESOLVED', 'CLOSED', 'FAILED')
        WHEN 'PENDING_CUSTOMER' THEN NEW.status IN ('IN_PROGRESS', 'BOT_ACTIVE', 'QUEUED', 'RESOLVED', 'CLOSED', 'ABANDONED')
        WHEN 'TRANSFERRED' THEN NEW.status IN ('QUEUED', 'ASSIGNED', 'IN_PROGRESS', 'BOT_ACTIVE', 'FAILED', 'ABANDONED')
        WHEN 'RESOLVED' THEN NEW.status IN ('CLOSED', 'REOPENED')
        WHEN 'CLOSED' THEN NEW.status IN ('REOPENED')
        WHEN 'REOPENED' THEN NEW.status IN ('CLASSIFYING', 'BOT_ACTIVE', 'WAITING_HUMAN', 'QUEUED', 'ASSIGNED', 'IN_PROGRESS')
        WHEN 'FAILED' THEN NEW.status IN ('REOPENED', 'QUEUED', 'CLOSED')
        WHEN 'ABANDONED' THEN NEW.status IN ('REOPENED', 'CLOSED')
        ELSE false
    END;

    IF NOT v_allowed THEN
        RAISE EXCEPTION 'Transición de estado de conversación no permitida: % -> % (conversation_id=%)',
            OLD.status, NEW.status, NEW.id
            USING ERRCODE = '22023';
    END IF;

    -- Regla Blueprint 5.2: No cerrar si existen tareas críticas o bloqueantes abiertas
    IF NEW.status = 'CLOSED' THEN
        SELECT COUNT(*)
        INTO v_blocking_items
        FROM cases.work_items wi
        WHERE wi.tenant_id = NEW.tenant_id
          AND wi.conversation_id = NEW.id
          AND wi.status NOT IN ('RESOLVED', 'CLOSED', 'CANCELLED')
          AND (wi.is_blocking_closure = true OR wi.priority = 'CRITICAL');

        IF v_blocking_items > 0 THEN
            RAISE EXCEPTION 'No se puede cerrar la conversación %: existen % work items críticos/bloqueantes pendientes',
                NEW.id, v_blocking_items
                USING ERRCODE = 'P0001';
        END IF;

        NEW.closed_at := COALESCE(NEW.closed_at, now());
    END IF;

    -- Marcas temporales automáticas de ciclo de vida
    IF NEW.status = 'QUEUED' AND OLD.queued_at IS NULL THEN
        NEW.queued_at := now();
    ELSIF NEW.status = 'ASSIGNED' THEN
        NEW.assigned_at := COALESCE(NEW.assigned_at, now());
    ELSIF NEW.status = 'RESOLVED' THEN
        NEW.resolved_at := COALESCE(NEW.resolved_at, now());
    ELSIF NEW.status = 'REOPENED' THEN
        NEW.reopened_count := OLD.reopened_count + 1;
        NEW.closed_at := NULL;
        NEW.resolved_at := NULL;
    ELSIF NEW.status = 'TRANSFERRED' THEN
        NEW.transfer_count := OLD.transfer_count + 1;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_conversation_state_machine ON conversation.conversations;
CREATE TRIGGER trg_conversation_state_machine
    BEFORE INSERT OR UPDATE OF status ON conversation.conversations
    FOR EACH ROW
    EXECUTE FUNCTION conversation.enforce_conversation_state_transition();

-- ----------------------------------------------------------------------------
-- 3. CICLO DE VIDA DE CONOCIMIENTO, SoD, INMUTABILIDAD Y REVOCACIÓN (3.3, 7.6)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION knowledge.enforce_version_lifecycle()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_valid_transition BOOLEAN := false;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        -- Inmutabilidad post-publicación (Blueprint 7.6)
        IF OLD.status = 'PUBLISHED' THEN
            IF NEW.original_sha256 IS DISTINCT FROM OLD.original_sha256
               OR NEW.original_storage_uri IS DISTINCT FROM OLD.original_storage_uri
               OR NEW.markdown_uri IS DISTINCT FROM OLD.markdown_uri
               OR NEW.content_markdown IS DISTINCT FROM OLD.content_markdown THEN
                RAISE EXCEPTION 'Una versión de documento PUBLISHED (%) es inmutable; cree una nueva versión', OLD.id
                    USING ERRCODE = '55000';
            END IF;
        END IF;

        -- Validación de transición de estado
        IF NEW.status IS DISTINCT FROM OLD.status THEN
            v_valid_transition := CASE OLD.status
                WHEN 'DRAFT' THEN NEW.status IN ('PROCESSING', 'IN_REVIEW', 'REVOKED')
                WHEN 'PROCESSING' THEN NEW.status IN ('IN_REVIEW', 'DRAFT', 'REVOKED')
                WHEN 'IN_REVIEW' THEN NEW.status IN ('APPROVED', 'DRAFT', 'REVOKED')
                WHEN 'APPROVED' THEN NEW.status IN ('PUBLISHED', 'IN_REVIEW', 'REVOKED')
                WHEN 'PUBLISHED' THEN NEW.status IN ('EXPIRED', 'REVOKED')
                WHEN 'EXPIRED' THEN NEW.status IN ('REVOKED')
                WHEN 'REVOKED' THEN false
                ELSE false
            END;

            IF NOT v_valid_transition THEN
                RAISE EXCEPTION 'Transición inválida en versión documental %: % -> %',
                    OLD.id, OLD.status, NEW.status
                    USING ERRCODE = '22023';
            END IF;
        END IF;

        -- Segregación de funciones (SoD - Blueprint 3.3): creador <> aprobador
        IF NEW.status IN ('APPROVED', 'PUBLISHED') THEN
            IF NEW.approved_by IS NULL THEN
                RAISE EXCEPTION 'La versión documental % requiere approved_by antes de pasar a %', NEW.id, NEW.status
                    USING ERRCODE = '22023';
            END IF;
            IF NEW.approved_by = NEW.created_by THEN
                RAISE EXCEPTION 'Violación de Segregación de Funciones (SoD): el creador (%) no puede auto-aprobar ni publicar la versión %',
                    NEW.created_by, NEW.id
                    USING ERRCODE = '42501';
            END IF;
        END IF;

        IF NEW.status = 'PUBLISHED' AND OLD.status <> 'PUBLISHED' THEN
            NEW.published_at := COALESCE(NEW.published_at, now());
            NEW.approval_status := 'APPROVED';
        END IF;

        IF NEW.status = 'REVOKED' AND OLD.status <> 'REVOKED' THEN
            NEW.revoked_at := COALESCE(NEW.revoked_at, now());
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION knowledge.sync_version_publication_effects()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status THEN
        -- Publicación: apuntar documento padre a esta versión vigente y auditar evento
        IF NEW.status = 'PUBLISHED' THEN
            UPDATE knowledge.knowledge_documents
            SET current_published_version_id = NEW.id,
                updated_at = now()
            WHERE tenant_id = NEW.tenant_id
              AND id = NEW.document_id;

            INSERT INTO knowledge.knowledge_publication_events (
                tenant_id, document_id, document_version_id, event_type, actor_user_id, notes
            ) VALUES (
                NEW.tenant_id, NEW.document_id, NEW.id, 'PUBLISHED',
                COALESCE(NEW.published_by, NEW.approved_by), 'Publicación versionada'
            );

        -- Revocación o Expiración: invalidar chunks y embeddings inmediatamente (Blueprint 7.6)
        ELSIF NEW.status IN ('REVOKED', 'EXPIRED') THEN
            UPDATE knowledge.document_chunks
            SET is_active = false
            WHERE tenant_id = NEW.tenant_id
              AND document_version_id = NEW.id
              AND is_active = true;

            UPDATE knowledge.document_chunk_embeddings
            SET is_active = false
            WHERE tenant_id = NEW.tenant_id
              AND document_version_id = NEW.id
              AND is_active = true;

            UPDATE knowledge.knowledge_documents
            SET current_published_version_id = NULL,
                updated_at = now()
            WHERE tenant_id = NEW.tenant_id
              AND id = NEW.document_id
              AND current_published_version_id = NEW.id;

            INSERT INTO knowledge.knowledge_publication_events (
                tenant_id, document_id, document_version_id, event_type, actor_user_id, notes
            ) VALUES (
                NEW.tenant_id, NEW.document_id, NEW.id, NEW.status::text,
                COALESCE(NEW.revoked_by, platform.current_actor_id()),
                COALESCE(NEW.revocation_reason, 'Versión invalidada por ciclo de vida')
            );
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_knowledge_version_lifecycle ON knowledge.knowledge_document_versions;
CREATE TRIGGER trg_knowledge_version_lifecycle
    BEFORE UPDATE ON knowledge.knowledge_document_versions
    FOR EACH ROW
    EXECUTE FUNCTION knowledge.enforce_version_lifecycle();

DROP TRIGGER IF EXISTS trg_knowledge_version_sync_effects ON knowledge.knowledge_document_versions;
CREATE TRIGGER trg_knowledge_version_sync_effects
    AFTER UPDATE OF status ON knowledge.knowledge_document_versions
    FOR EACH ROW
    EXECUTE FUNCTION knowledge.sync_version_publication_effects();

-- ----------------------------------------------------------------------------
-- 4. BÚSQUEDA RAG HÍBRIDA SEGURA CON FILTRO ACL PREVIO (Blueprint 6.4 y 7.5)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION knowledge.search_chunks_hybrid(
    p_tenant_id          UUID,
    p_query_text         TEXT,
    p_query_embedding    vector(1536),
    p_embedding_model    TEXT,
    p_actor_roles        TEXT[] DEFAULT '{}',
    p_queue_id           UUID DEFAULT NULL,
    p_channel_type       channel.channel_type DEFAULT NULL,
    p_limit              INTEGER DEFAULT 8,
    p_rrf_k              INTEGER DEFAULT 60
)
RETURNS TABLE (
    chunk_id             UUID,
    document_id          UUID,
    document_version_id  UUID,
    document_title       TEXT,
    version_number       INTEGER,
    section_title        TEXT,
    page_number          INTEGER,
    sheet_name           TEXT,
    cell_range           TEXT,
    content_text         TEXT,
    vector_similarity    NUMERIC,
    lexical_rank         NUMERIC,
    rrf_score            NUMERIC
)
LANGUAGE sql
STABLE
AS $$
    WITH eligible_chunks AS (
        -- Filtrado estricto de tenant, vigencia, estado PUBLISHED y ACL ANTES de rankear
        SELECT
            c.id AS chunk_id,
            c.document_id,
            c.document_version_id,
            v.title AS document_title,
            v.version_number,
            c.section_title,
            c.page_number,
            c.sheet_name,
            c.cell_range,
            c.content_text,
            c.content_tsv,
            e.embedding
        FROM knowledge.document_chunks c
        JOIN knowledge.document_chunk_embeddings e
          ON e.tenant_id = c.tenant_id
         AND e.chunk_id = c.id
         AND e.is_active = true
         AND e.embedding_model_version = p_embedding_model
        JOIN knowledge.knowledge_document_versions v
          ON v.tenant_id = c.tenant_id
         AND v.id = c.document_version_id
        WHERE c.tenant_id = p_tenant_id
          AND c.is_active = true
          AND v.status = 'PUBLISHED'
          AND v.valid_from <= now()
          AND (v.valid_to IS NULL OR v.valid_to > now())
          AND (cardinality(v.allowed_roles) = 0 OR v.allowed_roles && p_actor_roles)
          AND (p_queue_id IS NULL OR cardinality(v.allowed_queues) = 0 OR p_queue_id = ANY(v.allowed_queues))
          AND (p_channel_type IS NULL OR cardinality(v.allowed_channels) = 0 OR p_channel_type = ANY(v.allowed_channels))
    ),
    vector_ranked AS (
        SELECT
            ec.chunk_id,
            (1 - (ec.embedding <=> p_query_embedding))::numeric AS vec_sim,
            ROW_NUMBER() OVER (ORDER BY ec.embedding <=> p_query_embedding ASC) AS vec_rank
        FROM eligible_chunks ec
        ORDER BY ec.embedding <=> p_query_embedding ASC
        LIMIT GREATEST(p_limit * 4, 20)
    ),
    lexical_ranked AS (
        SELECT
            ec.chunk_id,
            ts_rank_cd(ec.content_tsv, websearch_to_tsquery('spanish', p_query_text))::numeric AS lex_sim,
            ROW_NUMBER() OVER (ORDER BY ts_rank_cd(ec.content_tsv, websearch_to_tsquery('spanish', p_query_text)) DESC) AS lex_rank
        FROM eligible_chunks ec
        WHERE ec.content_tsv @@ websearch_to_tsquery('spanish', p_query_text)
        ORDER BY lex_sim DESC
        LIMIT GREATEST(p_limit * 4, 20)
    ),
    fused AS (
        SELECT
            COALESCE(vr.chunk_id, lr.chunk_id) AS chunk_id,
            COALESCE(vr.vec_sim, 0)::numeric(8,5) AS vector_similarity,
            COALESCE(lr.lex_sim, 0)::numeric(8,5) AS lexical_rank,
            (
                COALESCE(1.0 / (p_rrf_k + vr.vec_rank), 0) +
                COALESCE(1.0 / (p_rrf_k + lr.lex_rank), 0)
            )::numeric(10,6) AS rrf_score
        FROM vector_ranked vr
        FULL OUTER JOIN lexical_ranked lr ON lr.chunk_id = vr.chunk_id
    )
    SELECT
        ec.chunk_id,
        ec.document_id,
        ec.document_version_id,
        ec.document_title,
        ec.version_number,
        ec.section_title,
        ec.page_number,
        ec.sheet_name,
        ec.cell_range,
        ec.content_text,
        f.vector_similarity,
        f.lexical_rank,
        f.rrf_score
    FROM fused f
    JOIN eligible_chunks ec ON ec.chunk_id = f.chunk_id
    ORDER BY f.rrf_score DESC, f.vector_similarity DESC
    LIMIT p_limit;
$$;

-- ----------------------------------------------------------------------------
-- 5. GUARDRAIL OBLIGATORIO DE AUTOENVÍO Y FUENTE VERIFICABLE IA (6.3, 6.4, 6.5)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ai.can_auto_send_interaction(
    p_tenant_id         UUID,
    p_ai_interaction_id UUID
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM ai.ai_source_citations sc
        JOIN knowledge.knowledge_document_versions v
          ON v.tenant_id = sc.tenant_id
         AND v.id = sc.document_version_id
        JOIN knowledge.document_chunks c
          ON c.tenant_id = sc.tenant_id
         AND c.id = sc.chunk_id
        WHERE sc.tenant_id = p_tenant_id
          AND sc.ai_interaction_id = p_ai_interaction_id
          AND sc.acl_verified = true
          AND sc.grounding_verified = true
          AND c.is_active = true
          AND v.status = 'PUBLISHED'
          AND v.valid_from <= now()
          AND (v.valid_to IS NULL OR v.valid_to > now())
    );
$$;

CREATE OR REPLACE FUNCTION ai.enforce_autosend_guardrail()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    -- Nivel C/D, riesgo alto/crítico, prompt injection o abstención JAMÁS permiten autoenvío
    IF NEW.auto_send_allowed = true OR NEW.auto_sent = true THEN
        IF NEW.automation_level IN ('LEVEL_C_HUMAN_ONLY', 'LEVEL_D_BLOCKED') THEN
            RAISE EXCEPTION 'Guardrail IA violado: autoenvío prohibido en nivel de automatización %', NEW.automation_level
                USING ERRCODE = 'P0001';
        END IF;

        IF NEW.risk_level IN ('HIGH', 'CRITICAL') THEN
            RAISE EXCEPTION 'Guardrail IA violado: autoenvío prohibido para nivel de riesgo %', NEW.risk_level
                USING ERRCODE = 'P0001';
        END IF;

        IF NEW.prompt_injection_detected = true OR NEW.abstained = true THEN
            RAISE EXCEPTION 'Guardrail IA violado: autoenvío bloqueado por prompt injection o abstención'
                USING ERRCODE = 'P0001';
        END IF;

        IF NEW.human_approval_required = true AND NEW.approved_by_user_id IS NULL THEN
            RAISE EXCEPTION 'Guardrail IA violado: la interacción % requiere aprobación humana previa', NEW.id
                USING ERRCODE = 'P0001';
        END IF;
    END IF;

    -- Al marcar auto_sent = true en respuesta factual, exigir al menos una cita publicada y vigente
    IF NEW.auto_sent = true AND NEW.is_factual_response = true THEN
        IF NOT ai.can_auto_send_interaction(NEW.tenant_id, NEW.id) THEN
            RAISE EXCEPTION 'Guardrail IA violado (Blueprint 6.5): no se permite autoenvío factual sin cita documental PUBLISHED, vigente y verificada (interaction_id=%)',
                NEW.id
                USING ERRCODE = 'P0001';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_ai_autosend_guardrail ON ai.ai_interactions;
CREATE TRIGGER trg_ai_autosend_guardrail
    BEFORE INSERT OR UPDATE ON ai.ai_interactions
    FOR EACH ROW
    EXECUTE FUNCTION ai.enforce_autosend_guardrail();

-- ----------------------------------------------------------------------------
-- 6. PQRS: RADICACIÓN SECUENCIAL POR TENANT, HISTORIAL Y SLA AUTOMÁTICO (5.3)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION cases.generate_pqrs_case_number()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_year SMALLINT := EXTRACT(YEAR FROM COALESCE(NEW.received_at, now()))::smallint;
    v_seq  BIGINT;
    v_prefix TEXT;
BEGIN
    IF NEW.case_number IS NULL OR btrim(NEW.case_number) = '' THEN
        INSERT INTO cases.case_number_sequences (tenant_id, fiscal_year, last_value)
        VALUES (NEW.tenant_id, v_year, 1)
        ON CONFLICT (tenant_id, fiscal_year)
        DO UPDATE SET
            last_value = cases.case_number_sequences.last_value + 1,
            updated_at = now()
        RETURNING last_value INTO v_seq;

        v_prefix := CASE NEW.pqrs_type
            WHEN 'PETITION' THEN 'PET'
            WHEN 'COMPLAINT' THEN 'QUE'
            WHEN 'CLAIM' THEN 'REC'
            WHEN 'SUGGESTION' THEN 'SUG'
            WHEN 'CONGRATULATION' THEN 'FEL'
            ELSE 'PQRS'
        END;

        NEW.case_number := format('%s-%s-%s', v_prefix, v_year, lpad(v_seq::text, 6, '0'));
    END IF;

    -- Si existe SLA policy y no se indicó due_at, calcular vencimiento base
    IF NEW.sla_policy_id IS NOT NULL AND NEW.due_at IS NULL THEN
        SELECT COALESCE(NEW.received_at, now()) + make_interval(mins => sp.resolution_minutes)
        INTO NEW.due_at
        FROM cases.sla_policies sp
        WHERE sp.tenant_id = NEW.tenant_id
          AND sp.id = NEW.sla_policy_id;
    END IF;

    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION cases.track_pqrs_status_and_sla()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_first_resp_min INTEGER;
    v_resolution_min INTEGER;
BEGIN
    IF TG_OP = 'INSERT' THEN
        INSERT INTO cases.case_status_history (
            tenant_id, case_id, from_status, to_status, changed_by_user_id, change_reason
        ) VALUES (
            NEW.tenant_id, NEW.id, NULL, NEW.status,
            COALESCE(NEW.created_by_user_id, platform.current_actor_id()), 'Radicación inicial de caso PQRS'
        );

        IF NEW.sla_policy_id IS NOT NULL THEN
            SELECT first_response_minutes, resolution_minutes
            INTO v_first_resp_min, v_resolution_min
            FROM cases.sla_policies
            WHERE tenant_id = NEW.tenant_id AND id = NEW.sla_policy_id;

            IF FOUND THEN
                INSERT INTO cases.sla_instances (
                    tenant_id, case_id, sla_policy_id, first_response_due_at, resolution_due_at
                ) VALUES (
                    NEW.tenant_id, NEW.id, NEW.sla_policy_id,
                    NEW.received_at + make_interval(mins => v_first_resp_min),
                    NEW.received_at + make_interval(mins => v_resolution_min)
                )
                ON CONFLICT (tenant_id, case_id) DO NOTHING;
            END IF;
        END IF;

    ELSIF TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status THEN
        INSERT INTO cases.case_status_history (
            tenant_id, case_id, from_status, to_status, changed_by_user_id, change_reason
        ) VALUES (
            NEW.tenant_id, NEW.id, OLD.status, NEW.status,
            platform.current_actor_id(), 'Cambio de estado de caso PQRS'
        );

        -- Evaluar cumplimiento SLA al resolver
        IF NEW.status IN ('RESOLVED', 'CLOSED') THEN
            UPDATE cases.sla_instances
            SET resolution_met = (COALESCE(NEW.resolved_at, now()) <= resolution_due_at),
                breached_at = CASE
                    WHEN COALESCE(NEW.resolved_at, now()) > resolution_due_at THEN COALESCE(breached_at, resolution_due_at)
                    ELSE breached_at
                END,
                updated_at = now()
            WHERE tenant_id = NEW.tenant_id AND case_id = NEW.id;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_pqrs_generate_number ON cases.pqrs_cases;
CREATE TRIGGER trg_pqrs_generate_number
    BEFORE INSERT ON cases.pqrs_cases
    FOR EACH ROW
    EXECUTE FUNCTION cases.generate_pqrs_case_number();

DROP TRIGGER IF EXISTS trg_pqrs_status_and_sla ON cases.pqrs_cases;
CREATE TRIGGER trg_pqrs_status_and_sla
    AFTER INSERT OR UPDATE OF status ON cases.pqrs_cases
    FOR EACH ROW
    EXECUTE FUNCTION cases.track_pqrs_status_and_sla();

-- ----------------------------------------------------------------------------
-- 7. AUDITORÍA APPEND-ONLY + HASH CHAIN SHA-256 + VERIFICACIÓN (17.7)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION audit.prevent_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'Operación % prohibida sobre %.%: los registros de auditoría son estrictamente append-only',
        TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME
        USING ERRCODE = '42501';
END;
$$;

CREATE OR REPLACE FUNCTION audit.compute_audit_event_hash()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_last_seq  BIGINT;
    v_prev_hash TEXT;
    v_canonical TEXT;
BEGIN
    -- Serializa la cadena del tenant dentro de la transacción en O(1)
    INSERT INTO audit.tenant_hash_chain_heads (tenant_id, last_sequence_no, last_event_hash)
    VALUES (NEW.tenant_id, 0, 'GENESIS')
    ON CONFLICT (tenant_id) DO NOTHING;

    SELECT last_sequence_no, last_event_hash
    INTO v_last_seq, v_prev_hash
    FROM audit.tenant_hash_chain_heads
    WHERE tenant_id = NEW.tenant_id
    FOR UPDATE;

    NEW.chain_sequence_no := v_last_seq + 1;
    NEW.prev_event_hash   := v_prev_hash;
    NEW.occurred_at       := COALESCE(NEW.occurred_at, now());
    NEW.created_at        := COALESCE(NEW.created_at, NEW.occurred_at);

    v_canonical := concat_ws(
        '|',
        NEW.tenant_id::text,
        NEW.id::text,
        NEW.chain_sequence_no::text,
        NEW.actor_type,
        COALESCE(NEW.actor_id::text, ''),
        NEW.action,
        NEW.resource_type,
        NEW.resource_id,
        COALESCE(NEW.before_redacted::text, ''),
        COALESCE(NEW.after_redacted::text, ''),
        to_char(NEW.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        NEW.prev_event_hash
    );

    NEW.event_hash := encode(digest(v_canonical, 'sha256'), 'hex');

    UPDATE audit.tenant_hash_chain_heads
    SET last_sequence_no = NEW.chain_sequence_no,
        last_event_hash  = NEW.event_hash,
        updated_at       = now()
    WHERE tenant_id = NEW.tenant_id;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_events_hash_chain ON audit.audit_events;
CREATE TRIGGER trg_audit_events_hash_chain
    BEFORE INSERT ON audit.audit_events
    FOR EACH ROW
    EXECUTE FUNCTION audit.compute_audit_event_hash();

DROP TRIGGER IF EXISTS trg_audit_events_no_mutation ON audit.audit_events;
CREATE TRIGGER trg_audit_events_no_mutation
    BEFORE UPDATE OR DELETE ON audit.audit_events
    FOR EACH ROW
    EXECUTE FUNCTION audit.prevent_audit_mutation();

DROP TRIGGER IF EXISTS trg_audit_checkpoints_no_mutation ON audit.audit_hash_checkpoints;
CREATE TRIGGER trg_audit_checkpoints_no_mutation
    BEFORE UPDATE OR DELETE ON audit.audit_hash_checkpoints
    FOR EACH ROW
    EXECUTE FUNCTION audit.prevent_audit_mutation();

-- Función de verificación independiente de integridad de cadena de hashes
CREATE OR REPLACE FUNCTION audit.verify_hash_chain(
    p_tenant_id UUID,
    p_from_seq  BIGINT DEFAULT 1,
    p_to_seq    BIGINT DEFAULT NULL
)
RETURNS TABLE (
    is_valid             BOOLEAN,
    checked_events       BIGINT,
    first_broken_seq     BIGINT,
    failure_detail       TEXT
)
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
    r               RECORD;
    v_expected_prev TEXT := 'GENESIS';
    v_canonical     TEXT;
    v_recomputed    TEXT;
    v_count         BIGINT := 0;
BEGIN
    IF p_from_seq > 1 THEN
        SELECT ae.event_hash
        INTO v_expected_prev
        FROM audit.audit_events ae
        WHERE ae.tenant_id = p_tenant_id
          AND ae.chain_sequence_no = p_from_seq - 1
        LIMIT 1;

        IF v_expected_prev IS NULL THEN
            RETURN QUERY SELECT false, 0::bigint, p_from_seq, 'No existe el evento previo para enlazar la cadena';
            RETURN;
        END IF;
    END IF;

    FOR r IN
        SELECT *
        FROM audit.audit_events ae
        WHERE ae.tenant_id = p_tenant_id
          AND ae.chain_sequence_no >= p_from_seq
          AND (p_to_seq IS NULL OR ae.chain_sequence_no <= p_to_seq)
        ORDER BY ae.chain_sequence_no ASC
    LOOP
        v_count := v_count + 1;

        IF r.prev_event_hash IS DISTINCT FROM v_expected_prev THEN
            RETURN QUERY SELECT false, v_count, r.chain_sequence_no,
                format('Ruptura de prev_event_hash en seq %s: esperado=%s, encontrado=%s',
                       r.chain_sequence_no, v_expected_prev, r.prev_event_hash);
            RETURN;
        END IF;

        v_canonical := concat_ws(
            '|',
            r.tenant_id::text,
            r.id::text,
            r.chain_sequence_no::text,
            r.actor_type,
            COALESCE(r.actor_id::text, ''),
            r.action,
            r.resource_type,
            r.resource_id,
            COALESCE(r.before_redacted::text, ''),
            COALESCE(r.after_redacted::text, ''),
            to_char(r.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
            r.prev_event_hash
        );
        v_recomputed := encode(digest(v_canonical, 'sha256'), 'hex');

        IF r.event_hash IS DISTINCT FROM v_recomputed THEN
            RETURN QUERY SELECT false, v_count, r.chain_sequence_no,
                format('Hash alterado en seq %s: recalculado=%s, almacenado=%s',
                       r.chain_sequence_no, v_recomputed, r.event_hash);
            RETURN;
        END IF;

        v_expected_prev := r.event_hash;
    END LOOP;

    RETURN QUERY SELECT true, v_count, NULL::bigint, 'Cadena criptográfica íntegra'::text;
END;
$$;

-- ----------------------------------------------------------------------------
-- 8. PROTECCIÓN LEGAL HOLD CONTRA TRABAJOS DE ELIMINACIÓN (Blueprint 17.8)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION audit.enforce_legal_hold_on_deletion()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_hold_id UUID;
BEGIN
    IF NEW.status IN ('IN_PROGRESS', 'COMPLETED') THEN
        SELECT lh.id
        INTO v_hold_id
        FROM audit.legal_holds lh
        WHERE lh.tenant_id = NEW.tenant_id
          AND lh.is_active = true
          AND (
              lh.scope_type = 'TENANT_WIDE'
              OR (lh.scope_type = 'DATA_CATEGORY' AND lh.data_category = NEW.data_category)
              OR (lh.target_resource_id IS NOT NULL AND lh.target_resource_id = NEW.target_resource_id)
          )
        LIMIT 1;

        IF v_hold_id IS NOT NULL THEN
            RAISE EXCEPTION 'Operación de borrado bloqueada por Legal Hold activo (legal_hold_id=%)', v_hold_id
                USING ERRCODE = 'P0001';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_deletion_jobs_legal_hold ON audit.deletion_jobs;
CREATE TRIGGER trg_deletion_jobs_legal_hold
    BEFORE INSERT OR UPDATE OF status ON audit.deletion_jobs
    FOR EACH ROW
    EXECUTE FUNCTION audit.enforce_legal_hold_on_deletion();

-- ----------------------------------------------------------------------------
-- 9. FUSIÓN AUDITADA DE CONTACTOS CONTACT 360 (Blueprint 5.5)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION crm.merge_contacts(
    p_tenant_id         UUID,
    p_source_contact_id UUID,
    p_target_contact_id UUID,
    p_actor_user_id     UUID,
    p_reason            TEXT
)
RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
    IF p_source_contact_id = p_target_contact_id THEN
        RAISE EXCEPTION 'No se puede fusionar un contacto consigo mismo (%)' , p_source_contact_id
            USING ERRCODE = '22023';
    END IF;

    IF p_reason IS NULL OR btrim(p_reason) = '' THEN
        RAISE EXCEPTION 'La fusión de contactos requiere una razón documentada'
            USING ERRCODE = '22023';
    END IF;

    -- Bloqueo determinista por UUID para prevenir deadlocks
    PERFORM 1
    FROM crm.contacts
    WHERE tenant_id = p_tenant_id
      AND id IN (p_source_contact_id, p_target_contact_id)
    ORDER BY id
    FOR UPDATE;

    -- Reasignar identidades no duplicadas
    UPDATE crm.contact_identities ci_src
    SET contact_id = p_target_contact_id,
        is_primary = false,
        updated_at = now()
    WHERE ci_src.tenant_id = p_tenant_id
      AND ci_src.contact_id = p_source_contact_id
      AND NOT EXISTS (
          SELECT 1 FROM crm.contact_identities ci_tgt
          WHERE ci_tgt.tenant_id = p_tenant_id
            AND ci_tgt.contact_id = p_target_contact_id
            AND ci_tgt.identity_type = ci_src.identity_type
            AND ci_tgt.normalized_value = ci_src.normalized_value
      );

    -- Reasignar conversaciones, casos y consentimientos al contacto destino
    UPDATE conversation.conversations
    SET contact_id = p_target_contact_id, updated_at = now()
    WHERE tenant_id = p_tenant_id AND contact_id = p_source_contact_id;

    UPDATE cases.pqrs_cases
    SET contact_id = p_target_contact_id, updated_at = now()
    WHERE tenant_id = p_tenant_id AND contact_id = p_source_contact_id;

    UPDATE crm.consent_records
    SET contact_id = p_target_contact_id
    WHERE tenant_id = p_tenant_id AND contact_id = p_source_contact_id;

    -- Marcar origen como MERGED conservando trazabilidad
    UPDATE crm.contacts
    SET status = 'MERGED',
        merged_into_contact_id = p_target_contact_id,
        updated_at = now()
    WHERE tenant_id = p_tenant_id
      AND id = p_source_contact_id;

    -- Registrar evento de auditoría inmutable
    INSERT INTO audit.audit_events (
        tenant_id, actor_type, actor_id, action, resource_type, resource_id,
        before_redacted, after_redacted, reason, correlation_id
    ) VALUES (
        p_tenant_id, 'USER', p_actor_user_id, 'CONTACT_MERGED', 'crm.contacts', p_target_contact_id::text,
        jsonb_build_object('source_contact_id', p_source_contact_id),
        jsonb_build_object('target_contact_id', p_target_contact_id, 'status', 'MERGED'),
        p_reason, platform.current_correlation_id()
    );

    -- Encolar evento Outbox para sincronización
    INSERT INTO integration.outbox_events (
        tenant_id, exchange_name, routing_key, event_type, aggregate_type, aggregate_id,
        correlation_id, payload
    ) VALUES (
        p_tenant_id, 'omnichannel.events', 'contact.merged', 'ContactIdentityResolved',
        'Contact', p_target_contact_id, platform.current_correlation_id(),
        jsonb_build_object('sourceContactId', p_source_contact_id, 'targetContactId', p_target_contact_id, 'reason', p_reason)
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 10. HELPERS TRANSACCIONALES OUTBOX / INBOX IDEMPOTENTE (Blueprint 15.5, 16.4)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION integration.enqueue_outbox_event(
    p_tenant_id         UUID,
    p_exchange_name     TEXT,
    p_routing_key       TEXT,
    p_event_type        TEXT,
    p_aggregate_type    TEXT,
    p_aggregate_id      UUID,
    p_payload           JSONB,
    p_schema_version    TEXT DEFAULT '1.0.0'
)
RETURNS UUID
LANGUAGE plpgsql
AS $$
DECLARE
    v_event_id UUID;
BEGIN
    INSERT INTO integration.outbox_events (
        tenant_id, exchange_name, routing_key, event_type, schema_version,
        aggregate_type, aggregate_id, correlation_id, payload
    ) VALUES (
        p_tenant_id, p_exchange_name, p_routing_key, p_event_type, p_schema_version,
        p_aggregate_type, p_aggregate_id, platform.current_correlation_id(), p_payload
    )
    RETURNING id INTO v_event_id;

    RETURN v_event_id;
END;
$$;

-- Retorna TRUE si el evento fue reclamado por primera vez; FALSE si ya existía (duplicado)
CREATE OR REPLACE FUNCTION integration.claim_inbox_event(
    p_tenant_id      UUID,
    p_consumer_name  TEXT,
    p_event_id       UUID,
    p_event_type     TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $$
DECLARE
    v_inserted UUID;
BEGIN
    INSERT INTO integration.inbox_deduplication (
        tenant_id, consumer_name, event_id, event_type, processing_status
    ) VALUES (
        p_tenant_id, p_consumer_name, p_event_id, p_event_type, 'PROCESSING'
    )
    ON CONFLICT (tenant_id, consumer_name, event_id) DO NOTHING
    RETURNING id INTO v_inserted;

    RETURN v_inserted IS NOT NULL;
END;
$$;

-- ----------------------------------------------------------------------------
-- 11. SEGREGACIÓN DE FUNCIONES EN CALIBRACIÓN QA (Blueprint 3.3, 10.4)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION qa.enforce_calibration_independence()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_orig_evaluator UUID;
BEGIN
    IF NEW.is_independent_calibration = true THEN
        SELECT evaluator_user_id
        INTO v_orig_evaluator
        FROM qa.qa_evaluations
        WHERE tenant_id = NEW.tenant_id
          AND id = NEW.evaluation_id;

        IF v_orig_evaluator IS NOT NULL AND v_orig_evaluator = NEW.reviewer_user_id THEN
            RAISE EXCEPTION 'Violación de segregación QA: el revisor de calibración (%) no puede ser el mismo evaluador original',
                NEW.reviewer_user_id
                USING ERRCODE = '42501';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_qa_calibration_independence ON qa.qa_calibrations;
CREATE TRIGGER trg_qa_calibration_independence
    BEFORE INSERT OR UPDATE ON qa.qa_calibrations
    FOR EACH ROW
    EXECUTE FUNCTION qa.enforce_calibration_independence();

-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
-- PARTE 16/19: 16_rls_and_security_policies.sql
-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>

-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x ENTERPRISE DATABASE
-- Script 16: Row Level Security (RLS) Multi-Tenant y Privilegios de Roles Cloud
-- Autoría: Arquitecto PostgreSQL + Ingeniero Cloud PostgreSQL
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. HABILITAR Y FORZAR RLS EN TODAS LAS TABLAS TENANT-SCOPED (Blueprint 17.5)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    r RECORD;
    v_policy_name TEXT;
BEGIN
    FOR r IN
        SELECT DISTINCT c.table_schema, c.table_name
        FROM information_schema.columns c
        JOIN pg_class cls
          ON cls.relname = c.table_name
         AND cls.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = c.table_schema)
        WHERE c.column_name = 'tenant_id'
          AND cls.relkind IN ('r', 'p')  -- tablas regulares y tablas particionadas padre
          AND cls.relispartition = false -- las políticas van en el padre particionado
          AND c.table_schema IN (
              'platform','iam','channel','crm','conversation','cases',
              'workforce','routing','knowledge','ai','qa','analytics',
              'wfm','training','audit','integration'
          )
          AND NOT (c.table_schema = 'analytics' AND c.table_name = 'metric_definitions')
    LOOP
        v_policy_name := format('tenant_isolation_%s_%s', r.table_schema, r.table_name);

        EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY;', r.table_schema, r.table_name);
        EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY;', r.table_schema, r.table_name);

        EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I;', v_policy_name, r.table_schema, r.table_name);
        EXECUTE format(
            'CREATE POLICY %I ON %I.%I FOR ALL USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());',
            v_policy_name, r.table_schema, r.table_name
        );
    END LOOP;
END
$$;

-- Política RLS especial para platform.tenants (clave es id = tenant_id)
ALTER TABLE platform.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform.tenants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_platform_tenants ON platform.tenants;
CREATE POLICY tenant_isolation_platform_tenants
    ON platform.tenants
    FOR ALL
    USING (id = platform.current_tenant_id())
    WITH CHECK (id = platform.current_tenant_id());

-- Política RLS especial para analytics.metric_definitions (permite leer catálogo global + propio)
ALTER TABLE analytics.metric_definitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE analytics.metric_definitions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS metric_definitions_select_policy ON analytics.metric_definitions;
CREATE POLICY metric_definitions_select_policy
    ON analytics.metric_definitions
    FOR SELECT
    USING (tenant_id IS NULL OR tenant_id = platform.current_tenant_id());

DROP POLICY IF EXISTS metric_definitions_write_policy ON analytics.metric_definitions;
CREATE POLICY metric_definitions_write_policy
    ON analytics.metric_definitions
    FOR INSERT
    WITH CHECK (
        tenant_id = platform.current_tenant_id()
        OR (tenant_id IS NULL AND pg_has_role(current_user, 'omnicontact_migrator', 'MEMBER'))
    );

DROP POLICY IF EXISTS metric_definitions_update_policy ON analytics.metric_definitions;
CREATE POLICY metric_definitions_update_policy
    ON analytics.metric_definitions
    FOR UPDATE
    USING (
        tenant_id = platform.current_tenant_id()
        OR (tenant_id IS NULL AND pg_has_role(current_user, 'omnicontact_migrator', 'MEMBER'))
    )
    WITH CHECK (
        tenant_id = platform.current_tenant_id()
        OR (tenant_id IS NULL AND pg_has_role(current_user, 'omnicontact_migrator', 'MEMBER'))
    );

DROP POLICY IF EXISTS metric_definitions_delete_policy ON analytics.metric_definitions;
CREATE POLICY metric_definitions_delete_policy
    ON analytics.metric_definitions
    FOR DELETE
    USING (
        tenant_id = platform.current_tenant_id()
        OR (tenant_id IS NULL AND pg_has_role(current_user, 'omnicontact_migrator', 'MEMBER'))
    );

-- ----------------------------------------------------------------------------
-- 2. PRIVILEGIOS DE MÍNIMO ACCESO POR ROL CLOUD (Blueprint 3.2 y 17.7)
-- ----------------------------------------------------------------------------

-- Revocar privilegios por defecto a PUBLIC en todos los schemas del dominio
DO $$
DECLARE
    s TEXT;
BEGIN
    FOREACH s IN ARRAY ARRAY[
        'platform','iam','channel','crm','conversation','cases',
        'workforce','routing','knowledge','ai','qa','analytics',
        'wfm','training','audit','integration'
    ]
    LOOP
        EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC;', s);
        EXECUTE format('GRANT USAGE ON SCHEMA %I TO omnicontact_app, omnicontact_worker;', s);
        EXECUTE format('GRANT ALL ON SCHEMA %I TO omnicontact_migrator;', s);
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO omnicontact_app, omnicontact_worker;', s);
        EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO omnicontact_app, omnicontact_worker;', s);
        EXECUTE format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA %I TO omnicontact_app, omnicontact_worker;', s);
    END LOOP;
END
$$;

-- Hardening estricto sobre audit: la aplicación y workers son APPEND-ONLY (sin UPDATE/DELETE/TRUNCATE)
REVOKE UPDATE, DELETE, TRUNCATE ON audit.audit_events FROM omnicontact_app, omnicontact_worker;
REVOKE UPDATE, DELETE, TRUNCATE ON audit.audit_hash_checkpoints FROM omnicontact_app, omnicontact_worker;
REVOKE DELETE, TRUNCATE ON audit.tenant_hash_chain_heads FROM omnicontact_app, omnicontact_worker;

-- Rol de analítica BI (solo lectura en dominios requeridos; operar idealmente contra réplica de lectura)
GRANT USAGE ON SCHEMA platform, analytics, conversation, cases, crm, ai, qa, wfm, workforce, knowledge, training, channel
    TO omnicontact_analytics_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA analytics, conversation, cases, crm, ai, qa, wfm, workforce, knowledge, training, channel
    TO omnicontact_analytics_ro;
GRANT EXECUTE ON FUNCTION platform.current_tenant_id(), platform.set_tenant_context(UUID, UUID, TEXT), platform.clear_tenant_context()
    TO omnicontact_analytics_ro;

-- Rol de auditor independiente (solo lectura sobre auditoría y verificación de cadena de hashes)
GRANT USAGE ON SCHEMA platform, audit TO omnicontact_auditor_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA audit TO omnicontact_auditor_ro;
GRANT EXECUTE ON FUNCTION platform.current_tenant_id(), platform.set_tenant_context(UUID, UUID, TEXT), platform.clear_tenant_context(),
    audit.verify_hash_chain(UUID, BIGINT, BIGINT)
    TO omnicontact_auditor_ro;

-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
-- PARTE 17/19: 17_indexes_and_partition_maintenance.sql
-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>

-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x ENTERPRISE DATABASE
-- Script 17: Particionamiento Automático, Índices Avanzados (HNSW/GIN/BRIN)
--            y Tuning de Almacenamiento/Autovacuum Cloud
-- Autoría: Ingeniero Cloud PostgreSQL + Arquitecto PostgreSQL
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. AUTOMATIZACIÓN DE PARTICIONES MENSUALES (Blueprint Sección 17.6)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION platform.ensure_monthly_partitions(
    p_start_month   DATE DEFAULT date_trunc('month', now())::date,
    p_months_ahead  INTEGER DEFAULT 6
)
RETURNS INTEGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_tables TEXT[][] := ARRAY[
        ARRAY['conversation', 'messages'],
        ARRAY['channel', 'provider_webhook_events'],
        ARRAY['workforce', 'agent_presence_events'],
        ARRAY['analytics', 'metric_facts'],
        ARRAY['audit', 'audit_events']
    ];
    v_pair       TEXT[];
    v_schema     TEXT;
    v_table      TEXT;
    v_month_date DATE;
    v_next_month DATE;
    v_part_name  TEXT;
    v_def_name   TEXT;
    v_created    INTEGER := 0;
    i            INTEGER;
BEGIN
    FOREACH v_pair SLICE 1 IN ARRAY v_tables
    LOOP
        v_schema := v_pair[1];
        v_table  := v_pair[2];

        -- Crear particiones mensuales desde p_start_month hasta +p_months_ahead
        FOR i IN 0..p_months_ahead LOOP
            v_month_date := (date_trunc('month', p_start_month) + make_interval(months => i))::date;
            v_next_month := (v_month_date + interval '1 month')::date;
            v_part_name  := format('%s_y%sm%s', v_table, to_char(v_month_date, 'YYYY'), to_char(v_month_date, 'MM'));

            IF to_regclass(format('%I.%I', v_schema, v_part_name)) IS NULL THEN
                EXECUTE format(
                    'CREATE TABLE %I.%I PARTITION OF %I.%I FOR VALUES FROM (%L) TO (%L);',
                    v_schema, v_part_name, v_schema, v_table,
                    (v_month_date::timestamptz AT TIME ZONE 'UTC'),
                    (v_next_month::timestamptz AT TIME ZONE 'UTC')
                );
                v_created := v_created + 1;
            END IF;
        END LOOP;

        -- Partición DEFAULT de seguridad (evita errores de inserción ante fechas fuera de rango)
        v_def_name := format('%s_default', v_table);
        IF to_regclass(format('%I.%I', v_schema, v_def_name)) IS NULL THEN
            EXECUTE format(
                'CREATE TABLE %I.%I PARTITION OF %I.%I DEFAULT;',
                v_schema, v_def_name, v_schema, v_table
            );
            v_created := v_created + 1;
        END IF;
    END LOOP;

    RETURN v_created;
END;
$$;

-- Aprovisionar particiones iniciales (mes actual + 6 meses adelante + DEFAULT)
SELECT platform.ensure_monthly_partitions(date_trunc('month', now())::date, 6);

-- Detach seguro de partición validando Legal Holds activos antes de archivar/retirar
CREATE OR REPLACE FUNCTION platform.safe_detach_partition(
    p_parent_schema    TEXT,
    p_parent_table     TEXT,
    p_partition_name   TEXT,
    p_data_category    TEXT
)
RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
    v_active_holds INTEGER := 0;
BEGIN
    SELECT COUNT(*)
    INTO v_active_holds
    FROM audit.legal_holds lh
    WHERE lh.is_active = true
      AND (lh.scope_type = 'TENANT_WIDE' OR lh.data_category = p_data_category);

    IF v_active_holds > 0 THEN
        RAISE EXCEPTION 'Detach bloqueado para %.%: existen % Legal Holds activos sobre la categoría %',
            p_parent_schema, p_partition_name, v_active_holds, p_data_category
            USING ERRCODE = 'P0001';
    END IF;

    -- Nota Cloud: En producción con tráfico activo ejecutar ALTER TABLE ... DETACH PARTITION ... CONCURRENTLY
    -- fuera de bloques de transacción explícitos.
    EXECUTE format(
        'ALTER TABLE %I.%I DETACH PARTITION %I.%I;',
        p_parent_schema, p_parent_table, p_parent_schema, p_partition_name
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 2. ÍNDICES OLTP COMPUESTOS Y PARCIALES (Blueprint Sección 17.6)
-- ----------------------------------------------------------------------------

-- CRM / Contact 360
CREATE UNIQUE INDEX IF NOT EXISTS uq_contact_identities_verified
    ON crm.contact_identities (tenant_id, identity_type, normalized_value)
    WHERE is_verified = true;

CREATE INDEX IF NOT EXISTS idx_contacts_full_name_trgm
    ON crm.contacts USING gin (full_name gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_contacts_tenant_status_last
    ON crm.contacts (tenant_id, status, last_interaction_at DESC);

CREATE INDEX IF NOT EXISTS idx_contact_identities_lookup
    ON crm.contact_identities (tenant_id, identity_type, normalized_value);

-- Conversations (bandeja omnicanal, colas activas, agente asignado, SLA)
CREATE INDEX IF NOT EXISTS idx_conversations_tenant_open_inbox
    ON conversation.conversations (tenant_id, status, priority, queued_at ASC)
    WHERE status NOT IN ('CLOSED', 'RESOLVED', 'ABANDONED', 'FAILED');

CREATE INDEX IF NOT EXISTS idx_conversations_tenant_agent_active
    ON conversation.conversations (tenant_id, assigned_user_id, last_message_at DESC)
    WHERE assigned_user_id IS NOT NULL AND status NOT IN ('CLOSED', 'RESOLVED');

CREATE INDEX IF NOT EXISTS idx_conversations_tenant_queue_created
    ON conversation.conversations (tenant_id, queue_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_conversations_tenant_contact
    ON conversation.conversations (tenant_id, contact_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_conversations_tenant_channel_started
    ON conversation.conversations (tenant_id, channel_type, started_at DESC);

-- Messages (particionada: timeline cursor-based + BRIN temporal)
CREATE INDEX IF NOT EXISTS idx_messages_tenant_conv_timeline
    ON conversation.messages (tenant_id, conversation_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_messages_created_at_brin
    ON conversation.messages USING brin (created_at);

-- Channel Webhooks & Delivery
CREATE INDEX IF NOT EXISTS idx_webhooks_pending_processing
    ON channel.provider_webhook_events (tenant_id, processing_status, received_at ASC)
    WHERE processing_status IN ('RECEIVED', 'NORMALIZED', 'FAILED');

CREATE INDEX IF NOT EXISTS idx_delivery_attempts_retry
    ON channel.channel_delivery_attempts (tenant_id, next_retry_at ASC)
    WHERE delivery_status IN ('QUEUED', 'FAILED_RETRYABLE', 'RATE_LIMITED');

-- Cases / PQRS y Panel de Coordinación
CREATE INDEX IF NOT EXISTS idx_pqrs_cases_tenant_open_due
    ON cases.pqrs_cases (tenant_id, status, priority, due_at ASC)
    WHERE status NOT IN ('CLOSED', 'CANCELLED');

CREATE INDEX IF NOT EXISTS idx_pqrs_cases_tenant_contact
    ON cases.pqrs_cases (tenant_id, contact_id, received_at DESC);

CREATE INDEX IF NOT EXISTS idx_work_items_coordinator_backlog
    ON cases.work_items (tenant_id, process_area, status, priority, due_at ASC)
    WHERE status NOT IN ('CLOSED', 'CANCELLED');

CREATE INDEX IF NOT EXISTS idx_work_items_blocking_conv
    ON cases.work_items (tenant_id, conversation_id)
    WHERE status NOT IN ('RESOLVED', 'CLOSED', 'CANCELLED')
      AND (is_blocking_closure = true OR priority = 'CRITICAL');

-- Knowledge Studio & RAG Híbrido (FTS GIN + ACL GIN + pgvector HNSW)
CREATE INDEX IF NOT EXISTS idx_knowledge_versions_active_rag
    ON knowledge.knowledge_document_versions (tenant_id, status, valid_from, valid_to)
    WHERE status = 'PUBLISHED';

CREATE INDEX IF NOT EXISTS idx_knowledge_versions_title_trgm
    ON knowledge.knowledge_document_versions USING gin (title gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_knowledge_versions_roles_gin
    ON knowledge.knowledge_document_versions USING gin (allowed_roles);

CREATE INDEX IF NOT EXISTS idx_knowledge_versions_queues_gin
    ON knowledge.knowledge_document_versions USING gin (allowed_queues);

CREATE INDEX IF NOT EXISTS idx_knowledge_versions_channels_gin
    ON knowledge.knowledge_document_versions USING gin (allowed_channels);

CREATE INDEX IF NOT EXISTS idx_document_chunks_tsv_gin
    ON knowledge.document_chunks USING gin (content_tsv)
    WHERE is_active = true;

CREATE INDEX IF NOT EXISTS idx_document_chunks_tenant_version
    ON knowledge.document_chunks (tenant_id, document_version_id, chunk_index)
    WHERE is_active = true;

-- Índice HNSW para búsqueda vectorial semántica de baja latencia (pgvector >= 0.8.x)
CREATE INDEX IF NOT EXISTS idx_chunk_embeddings_hnsw_cosine
    ON knowledge.document_chunk_embeddings
    USING hnsw (embedding vector_cosine_ops)
    WITH (m = 16, ef_construction = 128)
    WHERE is_active = true;

CREATE INDEX IF NOT EXISTS idx_chunk_embeddings_tenant_model
    ON knowledge.document_chunk_embeddings (tenant_id, embedding_model_version, document_version_id)
    WHERE is_active = true;

-- AI Interactions, Citations & Cost
CREATE INDEX IF NOT EXISTS idx_ai_interactions_tenant_conv
    ON ai.ai_interactions (tenant_id, conversation_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ai_interactions_tenant_agent_created
    ON ai.ai_interactions (tenant_id, ai_agent_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ai_source_citations_interaction
    ON ai.ai_source_citations (tenant_id, ai_interaction_id, citation_rank);

CREATE INDEX IF NOT EXISTS idx_ai_cost_records_tenant_recorded
    ON ai.ai_cost_records (tenant_id, recorded_at DESC, usage_category);

-- QA, Sentiment & Alerts
CREATE INDEX IF NOT EXISTS idx_qa_evaluations_tenant_conv
    ON qa.qa_evaluations (tenant_id, conversation_id, evaluated_at DESC);

CREATE INDEX IF NOT EXISTS idx_qa_evaluations_tenant_user
    ON qa.qa_evaluations (tenant_id, evaluated_user_id, evaluated_at DESC)
    WHERE evaluated_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_alerts_tenant_open
    ON qa.alerts (tenant_id, severity, raised_at DESC)
    WHERE status IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS');

-- Outbox / Inbox / Audit / Analytics
CREATE INDEX IF NOT EXISTS idx_outbox_pending_poll
    ON integration.outbox_events (publish_status, next_attempt_at ASC)
    WHERE publish_status IN ('PENDING', 'FAILED');

CREATE INDEX IF NOT EXISTS idx_audit_events_tenant_resource
    ON audit.audit_events (tenant_id, resource_type, resource_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_events_created_brin
    ON audit.audit_events USING brin (created_at);

CREATE INDEX IF NOT EXISTS idx_metric_facts_tenant_metric_interval
    ON analytics.metric_facts (tenant_id, metric_definition_id, interval_start DESC);

CREATE INDEX IF NOT EXISTS idx_metric_facts_created_brin
    ON analytics.metric_facts USING brin (created_at);

CREATE INDEX IF NOT EXISTS idx_presence_events_tenant_user_started
    ON workforce.agent_presence_events (tenant_id, user_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_forecast_points_run_interval
    ON wfm.forecast_points (tenant_id, forecast_run_id, interval_start);

CREATE INDEX IF NOT EXISTS idx_forecast_actuals_lookup
    ON wfm.forecast_actuals (tenant_id, channel_type, queue_id, interval_start);

-- ----------------------------------------------------------------------------
-- 3. TUNING CLOUD DE ALMACENAMIENTO Y AUTOVACUUM EN TABLAS CALIENTES
-- ----------------------------------------------------------------------------
-- Habilitar HOT updates en tablas con múltiples transiciones de estado
ALTER TABLE conversation.conversations SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.05);
ALTER TABLE cases.pqrs_cases SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.05);
ALTER TABLE cases.work_items SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.05);
ALTER TABLE integration.outbox_events SET (fillfactor = 80, autovacuum_vacuum_scale_factor = 0.01, autovacuum_analyze_scale_factor = 0.01);
ALTER TABLE integration.idempotency_keys SET (autovacuum_vacuum_scale_factor = 0.02);

-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
-- PARTE 18/19: 18_analytics_views_and_kpis.sql
-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>

-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x ENTERPRISE DATABASE
-- Script 18: Capa Semántica Analítica, KPIs Separados (IA vs Humano),
--            Contact 360, QA 100%, WFM Accuracy y Vistas Materializadas
-- Autoría: Ingeniero Analista de Datos PostgreSQL (+10 años de experiencia)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. VISTA CONTACT 360 UNIFICADA (Blueprint Sección 5.5)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.v_contact_360
WITH (security_invoker = true) AS
SELECT
    c.tenant_id,
    c.id AS contact_id,
    c.external_customer_id,
    c.full_name,
    c.organization_name,
    c.status AS contact_status,
    c.preferred_channel,
    c.preferred_locale,
    c.data_classification,
    c.last_interaction_at,
    COALESCE(id_agg.identities_count, 0) AS identities_count,
    COALESCE(id_agg.verified_identities_count, 0) AS verified_identities_count,
    COALESCE(id_agg.verified_channels, ARRAY[]::text[]) AS verified_identity_types,
    COALESCE(conv_agg.total_conversations, 0) AS total_conversations,
    COALESCE(conv_agg.open_conversations, 0) AS open_conversations,
    COALESCE(case_agg.total_pqrs_cases, 0) AS total_pqrs_cases,
    COALESCE(case_agg.open_pqrs_cases, 0) AS open_pqrs_cases,
    COALESCE(seg_agg.segments, ARRAY[]::text[]) AS active_segments,
    COALESCE(con_agg.granted_consents, ARRAY[]::text[]) AS granted_consents,
    c.created_at
FROM crm.contacts c
LEFT JOIN LATERAL (
    SELECT
        COUNT(*) AS identities_count,
        COUNT(*) FILTER (WHERE ci.is_verified) AS verified_identities_count,
        ARRAY_AGG(DISTINCT ci.identity_type) FILTER (WHERE ci.is_verified) AS verified_channels
    FROM crm.contact_identities ci
    WHERE ci.tenant_id = c.tenant_id AND ci.contact_id = c.id
) id_agg ON true
LEFT JOIN LATERAL (
    SELECT
        COUNT(*) AS total_conversations,
        COUNT(*) FILTER (WHERE cv.status NOT IN ('CLOSED', 'RESOLVED', 'ABANDONED', 'FAILED')) AS open_conversations
    FROM conversation.conversations cv
    WHERE cv.tenant_id = c.tenant_id AND cv.contact_id = c.id
) conv_agg ON true
LEFT JOIN LATERAL (
    SELECT
        COUNT(*) AS total_pqrs_cases,
        COUNT(*) FILTER (WHERE pc.status NOT IN ('CLOSED', 'CANCELLED')) AS open_pqrs_cases
    FROM cases.pqrs_cases pc
    WHERE pc.tenant_id = c.tenant_id AND pc.contact_id = c.id
) case_agg ON true
LEFT JOIN LATERAL (
    SELECT ARRAY_AGG(DISTINCT cs.segment_code) AS segments
    FROM crm.contact_segments cs
    WHERE cs.tenant_id = c.tenant_id
      AND cs.contact_id = c.id
      AND (cs.expires_at IS NULL OR cs.expires_at > now())
) seg_agg ON true
LEFT JOIN LATERAL (
    SELECT ARRAY_AGG(DISTINCT cr.consent_purpose) AS granted_consents
    FROM crm.consent_records cr
    WHERE cr.tenant_id = c.tenant_id
      AND cr.contact_id = c.id
      AND cr.status = 'GRANTED'
      AND (cr.expires_at IS NULL OR cr.expires_at > now())
) con_agg ON true;

-- ----------------------------------------------------------------------------
-- 2. KPIs OPERATIVOS POR HORA, CANAL Y COLA (Blueprint Sección 12.2)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.v_operational_kpis_hourly
WITH (security_invoker = true) AS
SELECT
    cv.tenant_id,
    date_trunc('hour', cv.started_at) AS hour_bucket_utc,
    cv.channel_type,
    cv.queue_id,
    COUNT(*) AS offered_volume,
    COUNT(*) FILTER (WHERE cv.status NOT IN ('ABANDONED', 'FAILED')) AS handled_volume,
    COUNT(*) FILTER (WHERE cv.status = 'ABANDONED') AS abandoned_volume,
    COUNT(*) FILTER (WHERE cv.status IN ('RESOLVED', 'CLOSED')) AS resolved_volume,
    ROUND(
        COUNT(*) FILTER (WHERE cv.status = 'ABANDONED')::numeric
        / NULLIF(COUNT(*), 0), 4
    ) AS abandon_rate,
    ROUND(
        COUNT(*) FILTER (WHERE cv.sla_met = true)::numeric
        / NULLIF(COUNT(*) FILTER (WHERE cv.sla_met IS NOT NULL), 0), 4
    ) AS sla_compliance_rate,
    ROUND(AVG(cv.wait_duration_sec) FILTER (WHERE cv.status <> 'ABANDONED'), 2) AS avg_wait_sec_asa,
    ROUND(
        AVG(cv.talk_duration_sec + cv.hold_duration_sec + cv.acw_duration_sec)
        FILTER (WHERE cv.status IN ('RESOLVED', 'CLOSED')), 2
    ) AS aht_avg_sec,
    ROUND(AVG(cv.acw_duration_sec) FILTER (WHERE cv.acw_duration_sec > 0), 2) AS acw_avg_sec,
    ROUND(
        (percentile_cont(0.95) WITHIN GROUP (ORDER BY cv.acw_duration_sec)
         FILTER (WHERE cv.acw_duration_sec > 0))::numeric, 2
    ) AS acw_p95_sec,
    ROUND(
        COUNT(*) FILTER (WHERE cv.is_fcr_eligible AND cv.is_resolved_first_contact = true)::numeric
        / NULLIF(COUNT(*) FILTER (WHERE cv.is_fcr_eligible AND cv.status IN ('RESOLVED', 'CLOSED')), 0), 4
    ) AS fcr_rate,
    ROUND(
        COUNT(*) FILTER (WHERE cv.transfer_count > 0)::numeric
        / NULLIF(COUNT(*) FILTER (WHERE cv.status NOT IN ('ABANDONED', 'FAILED')), 0), 4
    ) AS transfer_rate,
    ROUND(
        COUNT(*) FILTER (WHERE cv.is_recontact = true)::numeric
        / NULLIF(COUNT(*), 0), 4
    ) AS recontact_rate
FROM conversation.conversations cv
GROUP BY cv.tenant_id, date_trunc('hour', cv.started_at), cv.channel_type, cv.queue_id;

-- ----------------------------------------------------------------------------
-- 3. KPIs DE RENDIMIENTO IA (SEPARADOS DE HUMANOS - Blueprint 12.3 y 12.4)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.v_ai_performance_kpis
WITH (security_invoker = true) AS
SELECT
    i.tenant_id,
    date_trunc('day', i.created_at) AS day_bucket_utc,
    i.ai_agent_id,
    ag.agent_type,
    cv.channel_type,
    i.intent,
    COUNT(*) AS total_ai_interactions,
    -- Containment: resuelto por bot sin handoff ni recontacto / elegibles iniciadas en bot
    ROUND(
        COUNT(DISTINCT cv.id) FILTER (
            WHERE cv.is_bot_handled = true
              AND cv.had_human_handoff = false
              AND cv.is_recontact = false
              AND cv.status IN ('RESOLVED', 'CLOSED')
        )::numeric
        / NULLIF(COUNT(DISTINCT cv.id) FILTER (WHERE cv.is_bot_handled = true), 0), 4
    ) AS containment_rate,
    ROUND(
        COUNT(*) FILTER (WHERE i.proposed_action = 'HANDOFF_HUMAN')::numeric
        / NULLIF(COUNT(*), 0), 4
    ) AS handoff_rate,
    ROUND(
        COUNT(*) FILTER (WHERE i.abstained = true)::numeric
        / NULLIF(COUNT(*), 0), 4
    ) AS abstention_rate,
    COUNT(*) FILTER (WHERE i.auto_sent = true) AS total_autosent,
    -- Citation coverage = respuestas factuales con >= 1 cita verificada / respuestas factuales
    ROUND(
        COUNT(*) FILTER (
            WHERE i.is_factual_response = true
              AND EXISTS (
                  SELECT 1 FROM ai.ai_source_citations sc
                  WHERE sc.tenant_id = i.tenant_id
                    AND sc.ai_interaction_id = i.id
                    AND sc.acl_verified = true
              )
        )::numeric
        / NULLIF(COUNT(*) FILTER (WHERE i.is_factual_response = true AND i.abstained = false), 0), 4
    ) AS citation_coverage_rate,
    ROUND(
        COUNT(*) FILTER (WHERE i.groundedness_passed = true)::numeric
        / NULLIF(COUNT(*) FILTER (WHERE i.groundedness_passed IS NOT NULL), 0), 4
    ) AS groundedness_pass_rate,
    -- Auto-send precision basada en feedback QA/Humano sobre autoenvíos evaluados
    ROUND(
        COUNT(*) FILTER (
            WHERE i.auto_sent = true
              AND EXISTS (
                  SELECT 1 FROM ai.ai_feedback f
                  WHERE f.tenant_id = i.tenant_id
                    AND f.ai_interaction_id = i.id
                    AND f.verdict IN ('ACCURATE', 'EDITED_MINOR')
              )
        )::numeric
        / NULLIF(
            COUNT(*) FILTER (
                WHERE i.auto_sent = true
                  AND EXISTS (
                      SELECT 1 FROM ai.ai_feedback f
                      WHERE f.tenant_id = i.tenant_id AND f.ai_interaction_id = i.id
                  )
            ), 0
        ), 4
    ) AS autosend_precision_rate,
    ROUND(
        COUNT(*) FILTER (WHERE i.rejected_by_user_id IS NOT NULL)::numeric
        / NULLIF(COUNT(*) FILTER (WHERE i.proposed_action = 'SUGGEST_DRAFT'), 0), 4
    ) AS draft_rejection_rate,
    COUNT(*) FILTER (WHERE i.prompt_injection_detected = true) AS prompt_injection_blocks,
    ROUND((percentile_cont(0.50) WITHIN GROUP (ORDER BY i.latency_ms))::numeric, 2) AS latency_p50_ms,
    ROUND((percentile_cont(0.95) WITHIN GROUP (ORDER BY i.latency_ms))::numeric, 2) AS latency_p95_ms,
    ROUND((percentile_cont(0.99) WITHIN GROUP (ORDER BY i.latency_ms))::numeric, 2) AS latency_p99_ms,
    ROUND(SUM(i.cost_estimate_usd), 6) AS total_cost_usd,
    ROUND(AVG(i.cost_estimate_usd), 6) AS avg_cost_per_interaction_usd
FROM ai.ai_interactions i
JOIN ai.ai_agents ag
  ON ag.tenant_id = i.tenant_id AND ag.id = i.ai_agent_id
JOIN conversation.conversations cv
  ON cv.tenant_id = i.tenant_id AND cv.id = i.conversation_id
GROUP BY i.tenant_id, date_trunc('day', i.created_at), i.ai_agent_id, ag.agent_type, cv.channel_type, i.intent;

-- ----------------------------------------------------------------------------
-- 4. KPIs DE ASESORES HUMANOS ESTRATIFICADOS POR COMPLEJIDAD (Blueprint 12.4)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.v_human_agent_kpis
WITH (security_invoker = true) AS
SELECT
    cv.tenant_id,
    date_trunc('day', cv.started_at) AS day_bucket_utc,
    cv.assigned_user_id AS agent_user_id,
    cv.channel_type,
    cv.intent_complexity,
    COUNT(*) AS handled_conversations,
    COUNT(*) FILTER (WHERE cv.status IN ('RESOLVED', 'CLOSED')) AS resolved_conversations,
    ROUND(
        COUNT(*) FILTER (WHERE cv.is_fcr_eligible AND cv.is_resolved_first_contact = true)::numeric
        / NULLIF(COUNT(*) FILTER (WHERE cv.is_fcr_eligible AND cv.status IN ('RESOLVED', 'CLOSED')), 0), 4
    ) AS fcr_rate,
    ROUND(
        AVG(cv.talk_duration_sec + cv.hold_duration_sec + cv.acw_duration_sec)
        FILTER (WHERE cv.status IN ('RESOLVED', 'CLOSED')), 2
    ) AS aht_avg_sec,
    ROUND(AVG(cv.acw_duration_sec) FILTER (WHERE cv.acw_duration_sec > 0), 2) AS acw_avg_sec,
    ROUND(AVG(qe.total_score), 2) AS qa_avg_score,
    COUNT(qe.id) FILTER (WHERE qe.critical_fail_triggered = true) AS qa_critical_fails
FROM conversation.conversations cv
LEFT JOIN qa.qa_evaluations qe
  ON qe.tenant_id = cv.tenant_id
 AND qe.conversation_id = cv.id
 AND qe.evaluated_subject_type = 'HUMAN_AGENT'
 AND qe.evaluation_status IN ('COMPLETED', 'CALIBRATED')
WHERE cv.assigned_user_id IS NOT NULL
GROUP BY cv.tenant_id, date_trunc('day', cv.started_at), cv.assigned_user_id, cv.channel_type, cv.intent_complexity;

-- ----------------------------------------------------------------------------
-- 5. PANEL DE COORDINACIÓN PQRS Y BACKLOG CON SLA (Blueprint Sección 5.3 y 5.4)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.v_pqrs_coordination_backlog
WITH (security_invoker = true) AS
SELECT
    pc.tenant_id,
    pc.id AS case_id,
    pc.case_number,
    pc.pqrs_type,
    cc.name AS category_name,
    pc.responsible_process,
    pc.root_cause_code,
    pc.product_code,
    pc.priority,
    pc.status,
    pc.assigned_team_id,
    pc.assigned_user_id,
    pc.received_at,
    pc.due_at,
    ROUND(EXTRACT(EPOCH FROM (now() - pc.received_at)) / 3600.0, 2) AS aging_hours,
    ROUND(EXTRACT(EPOCH FROM (pc.due_at - now())) / 3600.0, 2) AS sla_hours_remaining,
    CASE
        WHEN pc.status IN ('RESOLVED', 'CLOSED', 'CANCELLED') THEN 'CLOSED_OR_RESOLVED'
        WHEN pc.due_at IS NULL THEN 'NO_SLA'
        WHEN now() > pc.due_at THEN 'BREACHED'
        WHEN now() >= pc.due_at - interval '4 hours' THEN 'AT_RISK'
        ELSE 'ON_TRACK'
    END AS sla_health_status,
    COALESCE(si.current_escalation_level, 0) AS escalation_level,
    COALESCE(wi_agg.open_work_items, 0) AS open_work_items
FROM cases.pqrs_cases pc
JOIN cases.case_categories cc
  ON cc.tenant_id = pc.tenant_id AND cc.id = pc.category_id
LEFT JOIN cases.sla_instances si
  ON si.tenant_id = pc.tenant_id AND si.case_id = pc.id
LEFT JOIN LATERAL (
    SELECT COUNT(*) AS open_work_items
    FROM cases.work_items wi
    WHERE wi.tenant_id = pc.tenant_id
      AND wi.case_id = pc.id
      AND wi.status NOT IN ('RESOLVED', 'CLOSED', 'CANCELLED')
) wi_agg ON true;

-- ----------------------------------------------------------------------------
-- 6. COBERTURA DE AUDITORÍA QA 100% (CAPTURA vs AUTOMÁTICA vs CALIBRACIÓN) (10.1)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.v_qa_100_coverage
WITH (security_invoker = true) AS
SELECT
    cv.tenant_id,
    date_trunc('day', cv.started_at) AS day_bucket_utc,
    cv.channel_type,
    COUNT(DISTINCT cv.id) AS eligible_closed_conversations,
    COUNT(DISTINCT qe.conversation_id) FILTER (
        WHERE qe.evaluator_type = 'AI_AUTOMATED' AND qe.evaluation_status IN ('COMPLETED', 'CALIBRATED', 'DISPUTED')
    ) AS auto_evaluated_count,
    COUNT(DISTINCT qe.conversation_id) FILTER (
        WHERE qe.evaluation_status = 'EXCEPTION_SKIPPED'
    ) AS documented_exceptions_count,
    COUNT(DISTINCT qc.evaluation_id) AS human_calibrated_count,
    COUNT(DISTINCT qd.evaluation_id) AS disputed_count,
    ROUND(
        (
            COUNT(DISTINCT qe.conversation_id) FILTER (
                WHERE qe.evaluator_type = 'AI_AUTOMATED' AND qe.evaluation_status IN ('COMPLETED', 'CALIBRATED', 'DISPUTED')
            )
            + COUNT(DISTINCT qe.conversation_id) FILTER (WHERE qe.evaluation_status = 'EXCEPTION_SKIPPED')
        )::numeric
        / NULLIF(COUNT(DISTINCT cv.id), 0), 4
    ) AS qa_100_accounted_coverage_rate,
    ROUND(
        COUNT(DISTINCT qc.evaluation_id)::numeric
        / NULLIF(COUNT(DISTINCT qe.id), 0), 4
    ) AS human_calibration_rate
FROM conversation.conversations cv
LEFT JOIN qa.qa_evaluations qe
  ON qe.tenant_id = cv.tenant_id AND qe.conversation_id = cv.id
LEFT JOIN qa.qa_calibrations qc
  ON qc.tenant_id = qe.tenant_id AND qc.evaluation_id = qe.id
LEFT JOIN qa.qa_disputes qd
  ON qd.tenant_id = qe.tenant_id AND qd.evaluation_id = qe.id
WHERE cv.status IN ('RESOLVED', 'CLOSED')
GROUP BY cv.tenant_id, date_trunc('day', cv.started_at), cv.channel_type;

-- ----------------------------------------------------------------------------
-- 7. PRECISIÓN DE FORECAST WFM: WAPE, BIAS, MAE E INTERVALOS (Blueprint 11.2)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.v_wfm_forecast_accuracy
WITH (security_invoker = true) AS
SELECT
    fr.tenant_id,
    fr.id AS forecast_run_id,
    fm.code AS forecast_model_code,
    fm.algorithm_family,
    fm.is_baseline,
    fr.channel_type,
    fr.queue_id,
    COUNT(*) AS evaluated_intervals,
    SUM(fa.actual_volume) AS total_actual_volume,
    ROUND(SUM(fp.predicted_volume), 2) AS total_predicted_volume,
    -- WAPE = SUM(|actual - predicted|) / SUM(actual)
    ROUND(
        SUM(ABS(fa.actual_volume - fp.predicted_volume))
        / NULLIF(SUM(fa.actual_volume), 0), 4
    ) AS wape,
    -- Bias = SUM(predicted - actual) / SUM(actual) (+ sobreestima, - subestima)
    ROUND(
        SUM(fp.predicted_volume - fa.actual_volume)
        / NULLIF(SUM(fa.actual_volume), 0), 4
    ) AS bias,
    ROUND(AVG(ABS(fa.actual_volume - fp.predicted_volume)), 2) AS mae,
    ROUND(
        COUNT(*) FILTER (
            WHERE fp.lower_bound_p10 IS NOT NULL
              AND fp.upper_bound_p90 IS NOT NULL
              AND fa.actual_volume BETWEEN fp.lower_bound_p10 AND fp.upper_bound_p90
        )::numeric
        / NULLIF(COUNT(*) FILTER (WHERE fp.lower_bound_p10 IS NOT NULL AND fp.upper_bound_p90 IS NOT NULL), 0), 4
    ) AS p10_p90_interval_coverage_rate
FROM wfm.forecast_runs fr
JOIN wfm.forecast_model_versions fmv
  ON fmv.tenant_id = fr.tenant_id AND fmv.id = fr.model_version_id
JOIN wfm.forecast_models fm
  ON fm.tenant_id = fmv.tenant_id AND fm.id = fmv.forecast_model_id
JOIN wfm.forecast_points fp
  ON fp.tenant_id = fr.tenant_id AND fp.forecast_run_id = fr.id
JOIN wfm.forecast_actuals fa
  ON fa.tenant_id = fr.tenant_id
 AND fa.channel_type = fr.channel_type
 AND fa.queue_id IS NOT DISTINCT FROM fr.queue_id
 AND fa.interval_start = fp.interval_start
GROUP BY fr.tenant_id, fr.id, fm.code, fm.algorithm_family, fm.is_baseline, fr.channel_type, fr.queue_id;

-- ----------------------------------------------------------------------------
-- 8. VISTA MATERIALIZADA EJECUTIVA + WRAPPER TENANT-SAFE (REFRESH CONCURRENTLY)
-- ----------------------------------------------------------------------------
CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.mv_daily_executive_summary AS
SELECT
    cv.tenant_id,
    date_trunc('day', cv.started_at)::date AS metric_date_utc,
    cv.channel_type,
    COUNT(*) AS total_conversations,
    COUNT(*) FILTER (WHERE cv.status IN ('RESOLVED', 'CLOSED')) AS resolved_conversations,
    COUNT(*) FILTER (WHERE cv.status = 'ABANDONED') AS abandoned_conversations,
    COUNT(*) FILTER (WHERE cv.is_bot_handled AND NOT cv.had_human_handoff AND NOT cv.is_recontact AND cv.status IN ('RESOLVED', 'CLOSED')) AS bot_contained_conversations,
    COUNT(*) FILTER (WHERE cv.is_bot_handled) AS bot_eligible_conversations,
    ROUND(AVG(cv.talk_duration_sec + cv.hold_duration_sec + cv.acw_duration_sec) FILTER (WHERE cv.status IN ('RESOLVED', 'CLOSED')), 2) AS avg_aht_sec,
    ROUND(AVG(cv.acw_duration_sec) FILTER (WHERE cv.acw_duration_sec > 0), 2) AS avg_acw_sec,
    COALESCE(SUM(ic.total_cost_usd), 0)::numeric(14,6) AS ai_total_cost_usd
FROM conversation.conversations cv
LEFT JOIN LATERAL (
    SELECT SUM(ai.cost_estimate_usd) AS total_cost_usd
    FROM ai.ai_interactions ai
    WHERE ai.tenant_id = cv.tenant_id AND ai.conversation_id = cv.id
) ic ON true
GROUP BY cv.tenant_id, date_trunc('day', cv.started_at)::date, cv.channel_type
WITH NO DATA;

CREATE UNIQUE INDEX IF NOT EXISTS uq_mv_daily_executive_summary
    ON analytics.mv_daily_executive_summary (tenant_id, metric_date_utc, channel_type);

-- Wrapper obligatorio tenant-safe (las MVs no ejecutan RLS por sí mismas;
-- security_invoker = false + security_barrier = true permite leer la MV encapsulada
-- manteniendo revocado el acceso directo a analytics.mv_daily_executive_summary)
CREATE OR REPLACE VIEW analytics.v_daily_executive_summary
WITH (security_invoker = false, security_barrier = true) AS
SELECT
    mv.*,
    ROUND(
        mv.bot_contained_conversations::numeric / NULLIF(mv.bot_eligible_conversations, 0), 4
    ) AS bot_containment_rate
FROM analytics.mv_daily_executive_summary mv
WHERE mv.tenant_id = platform.current_tenant_id();

-- Revocar lectura directa de la MV a roles no administradores; obligar uso del wrapper
REVOKE SELECT ON analytics.mv_daily_executive_summary FROM omnicontact_app, omnicontact_worker, omnicontact_analytics_ro;
GRANT SELECT ON
    analytics.v_contact_360,
    analytics.v_operational_kpis_hourly,
    analytics.v_ai_performance_kpis,
    analytics.v_human_agent_kpis,
    analytics.v_pqrs_coordination_backlog,
    analytics.v_qa_100_coverage,
    analytics.v_wfm_forecast_accuracy,
    analytics.v_daily_executive_summary
TO omnicontact_app, omnicontact_worker, omnicontact_analytics_ro;

-- Función operativa de refresco de vistas materializadas (ejecutable por analytics-worker)
CREATE OR REPLACE FUNCTION analytics.refresh_executive_views(p_concurrent BOOLEAN DEFAULT true)
RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
    IF p_concurrent THEN
        REFRESH MATERIALIZED VIEW CONCURRENTLY analytics.mv_daily_executive_summary;
    ELSE
        REFRESH MATERIALIZED VIEW analytics.mv_daily_executive_summary;
    END IF;
END;
$$;

-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>
-- PARTE 19/19: 19_cloud_ops_tuning_and_seed.sql
-- >>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>

-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x ENTERPRISE DATABASE
-- Script 19: Catálogos de Referencia (Seeds Idempotentes), Diccionario KPI
--            y Utilidades de Auditoría Operativa Cloud/SRE
-- Autoría: Ingeniero Cloud PostgreSQL + Ingeniero Analista de Datos PostgreSQL
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. CATÁLOGO BASE DE CANALES OMNICANAL (Blueprint Sección 4)
-- ----------------------------------------------------------------------------
INSERT INTO channel.channels (channel_type, display_name, supports_realtime, supports_audio, supports_attachments, default_capabilities)
VALUES
    ('WHATSAPP',         'WhatsApp Business Platform', true,  true,  true,  '{"templates": true, "optInRequired": true, "sessionWindowHours": 24}'::jsonb),
    ('TELEPHONY',        'Telefonía SIP / PBX / CTI',  true,  true,  false, '{"recording": true, "ivr": true, "dtmf": true, "asrStreaming": true}'::jsonb),
    ('EMAIL',            'Correo Electrónico',         false, false, true,  '{"threading": true, "antivirusRequired": true, "htmlBody": true}'::jsonb),
    ('VOICEBOT',         'Voicebot Conversacional IA', true,  true,  false, '{"asr": true, "tts": true, "dtmf": true, "handoffWithContext": true}'::jsonb),
    ('WEB_CHAT',         'Chatbot / Widget Web',       true,  false, true,  '{"streamingSseWs": true, "aiNoticeRequired": true}'::jsonb),
    ('SOCIAL_FACEBOOK',  'Facebook Messenger / Pages', true,  false, true,  '{"publicComments": true, "directMessages": true}'::jsonb),
    ('SOCIAL_INSTAGRAM', 'Instagram Messaging',        true,  false, true,  '{"directMessages": true, "mentions": true}'::jsonb),
    ('SOCIAL_X',         'X (Twitter) Official API',   false, false, true,  '{"publicMentions": true, "directMessages": true}'::jsonb)
ON CONFLICT (channel_type) DO NOTHING;

-- ----------------------------------------------------------------------------
-- 2. CATÁLOGO BASE DE PERMISOS RBAC/ABAC (Blueprint Sección 3.1)
-- ----------------------------------------------------------------------------
INSERT INTO iam.permissions (code, domain, action, description, is_sensitive)
VALUES
    ('tenant.settings.read',       'platform',     'read',      'Consultar configuración y políticas del tenant', false),
    ('tenant.settings.write',      'platform',     'write',     'Modificar configuración y políticas del tenant', true),
    ('iam.users.manage',           'iam',          'manage',    'Administrar usuarios, membresías y equipos', true),
    ('iam.roles.manage',           'iam',          'manage',    'Administrar roles y permisos RBAC/ABAC', true),
    ('channel.accounts.manage',    'channel',      'manage',    'Configurar y probar cuentas de canales', true),
    ('crm.contacts.read',          'crm',          'read',      'Consultar perfiles Contact 360', false),
    ('crm.contacts.merge',         'crm',          'merge',     'Ejecutar fusión auditada de contactos', true),
    ('crm.dsr.manage',             'crm',          'manage',    'Tramitar solicitudes de derechos de titulares (DSR)', true),
    ('conversation.inbox.handle',  'conversation', 'handle',    'Atender, responder y cerrar conversaciones asignadas', false),
    ('conversation.monitor',       'conversation', 'monitor',   'Monitorear colas, reasignar y supervisar conversaciones', false),
    ('cases.pqrs.manage',          'cases',        'manage',    'Crear, asignar y resolver casos PQRS', false),
    ('cases.work_items.decide',    'cases',        'decide',    'Tomar decisiones y escalar work items de coordinación', false),
    ('knowledge.documents.edit',   'knowledge',    'edit',      'Cargar y editar borradores de conocimiento', false),
    ('knowledge.documents.publish','knowledge',    'publish',   'Aprobar, publicar y revocar versiones documentales (SoD)', true),
    ('ai.policies.manage',         'ai',           'manage',    'Configurar agentes IA, prompts, modelos y kill switches', true),
    ('ai.answers.approve',         'ai',           'approve',   'Aprobar, editar o rechazar borradores IA', false),
    ('routing.policies.manage',    'routing',      'manage',    'Administrar reglas y políticas de Smart Routing', true),
    ('routing.decisions.override', 'routing',      'override',  'Realizar override auditado de enrutamiento', false),
    ('qa.evaluations.manage',      'qa',           'manage',    'Evaluar y calibrar scorecards QA', false),
    ('qa.disputes.raise',          'qa',           'raise',     'Impugnar o apelar evaluaciones QA', false),
    ('analytics.metrics.read',     'analytics',    'read',      'Consultar tableros y métricas BI autorizadas', false),
    ('analytics.metrics.export',   'analytics',    'export',    'Exportar reportes controlados con auditoría', true),
    ('wfm.forecast.manage',        'wfm',          'manage',    'Ejecutar pronósticos, escenarios y turnos WFM', false),
    ('training.plans.manage',      'training',     'manage',    'Aprobar y asignar planes de capacitación personalizada', false),
    ('audit.events.read',          'audit',        'read',      'Consultar evidencia de auditoría y verificar hashes', true),
    ('audit.retention.manage',     'audit',        'manage',    'Gestionar políticas de retención, legal holds y borrados', true)
ON CONFLICT (code) DO NOTHING;

-- ----------------------------------------------------------------------------
-- 3. DICCIONARIO GOBERNADO DE KPIs GLOBALES (Blueprint Sección 12.2 - 12.5)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    v_def_id UUID;
BEGIN
    -- Helper inline para insertar definición + versión 1 de forma idempotente
    -- 1) FCR
    SELECT id INTO v_def_id FROM analytics.metric_definitions WHERE tenant_id IS NULL AND metric_code = 'OPS_FCR_RATE';
    IF v_def_id IS NULL THEN
        INSERT INTO analytics.metric_definitions (tenant_id, metric_code, name, domain, owner_role, unit)
        VALUES (NULL, 'OPS_FCR_RATE', 'First Contact Resolution (FCR)', 'OPERATIONAL', 'Operations Manager', 'ratio')
        RETURNING id INTO v_def_id;

        INSERT INTO analytics.metric_definition_versions (
            metric_definition_id, version_number, formula_expression, denominator_definition,
            inclusions_exclusions, observation_window, granularity, allowed_dimensions
        ) VALUES (
            v_def_id, 1,
            'resolved_first_contact / NULLIF(eligible_resolved_conversations, 0)',
            'Conversaciones resueltas/cerradas marcadas como is_fcr_eligible = true',
            'Excluye abandonadas, fallidas y recontactos dentro de ventana configurable',
            '72h recontact window', 'HOURLY',
            ARRAY['channel_type','queue_id','team_id','user_id','intent']
        );
    END IF;

    -- 2) AHT
    SELECT id INTO v_def_id FROM analytics.metric_definitions WHERE tenant_id IS NULL AND metric_code = 'OPS_AHT_SEC';
    IF v_def_id IS NULL THEN
        INSERT INTO analytics.metric_definitions (tenant_id, metric_code, name, domain, owner_role, unit)
        VALUES (NULL, 'OPS_AHT_SEC', 'Average Handle Time (AHT)', 'OPERATIONAL', 'Operations Manager', 'seconds')
        RETURNING id INTO v_def_id;

        INSERT INTO analytics.metric_definition_versions (
            metric_definition_id, version_number, formula_expression, denominator_definition,
            inclusions_exclusions, observation_window, granularity, allowed_dimensions
        ) VALUES (
            v_def_id, 1,
            'AVG(talk_duration_sec + hold_duration_sec + acw_duration_sec)',
            'Conversaciones atendidas en estado RESOLVED o CLOSED',
            'Excluye abandonadas y tiempo de espera en cola (wait_duration_sec)',
            'Per interaction', 'HOURLY',
            ARRAY['channel_type','queue_id','team_id','user_id','intent_complexity']
        );
    END IF;

    -- 3) AI Containment Rate
    SELECT id INTO v_def_id FROM analytics.metric_definitions WHERE tenant_id IS NULL AND metric_code = 'AI_CONTAINMENT_RATE';
    IF v_def_id IS NULL THEN
        INSERT INTO analytics.metric_definitions (tenant_id, metric_code, name, domain, owner_role, unit)
        VALUES (NULL, 'AI_CONTAINMENT_RATE', 'AI Containment Rate', 'AI_PERFORMANCE', 'AI Committee', 'ratio')
        RETURNING id INTO v_def_id;

        INSERT INTO analytics.metric_definition_versions (
            metric_definition_id, version_number, formula_expression, denominator_definition,
            inclusions_exclusions, observation_window, granularity, allowed_dimensions
        ) VALUES (
            v_def_id, 1,
            'bot_resolved_no_handoff_no_recontact / NULLIF(bot_eligible_started, 0)',
            'Interacciones elegibles iniciadas en agente IA (is_bot_handled = true)',
            'Excluye interacciones con handoff humano o recontacto en ventana de observación',
            '72h recontact window', 'DAILY',
            ARRAY['channel_type','ai_agent_id','intent']
        );
    END IF;

    -- 4) AI Citation Coverage
    SELECT id INTO v_def_id FROM analytics.metric_definitions WHERE tenant_id IS NULL AND metric_code = 'AI_CITATION_COVERAGE';
    IF v_def_id IS NULL THEN
        INSERT INTO analytics.metric_definitions (tenant_id, metric_code, name, domain, owner_role, unit)
        VALUES (NULL, 'AI_CITATION_COVERAGE', 'AI Verifiable Citation Coverage', 'AI_PERFORMANCE', 'AI Committee', 'ratio')
        RETURNING id INTO v_def_id;

        INSERT INTO analytics.metric_definition_versions (
            metric_definition_id, version_number, formula_expression, denominator_definition,
            inclusions_exclusions, observation_window, granularity, allowed_dimensions
        ) VALUES (
            v_def_id, 1,
            'factual_answers_with_verified_citation / NULLIF(factual_answers_non_abstained, 0)',
            'Respuestas factuales generadas sin abstención',
            'Excluye saludos, cortesías y abstenciones seguras',
            'Per interaction', 'DAILY',
            ARRAY['channel_type','ai_agent_id','intent']
        );
    END IF;

    -- 5) QA 100% Accounted Coverage
    SELECT id INTO v_def_id FROM analytics.metric_definitions WHERE tenant_id IS NULL AND metric_code = 'QA_100_COVERAGE_RATE';
    IF v_def_id IS NULL THEN
        INSERT INTO analytics.metric_definitions (tenant_id, metric_code, name, domain, owner_role, unit)
        VALUES (NULL, 'QA_100_COVERAGE_RATE', 'QA 100% Automated + Exception Coverage', 'QA', 'QA Lead', 'ratio')
        RETURNING id INTO v_def_id;

        INSERT INTO analytics.metric_definition_versions (
            metric_definition_id, version_number, formula_expression, denominator_definition,
            inclusions_exclusions, observation_window, granularity, allowed_dimensions
        ) VALUES (
            v_def_id, 1,
            '(auto_evaluated_conversations + documented_exceptions) / NULLIF(eligible_closed_conversations, 0)',
            'Total de conversaciones elegibles cerradas/resueltas',
            'Diferencia explícitamente evaluación automática de calibración humana por muestreo',
            'Daily batch', 'DAILY',
            ARRAY['channel_type','queue_id','team_id']
        );
    END IF;

    -- 6) WFM Forecast WAPE
    SELECT id INTO v_def_id FROM analytics.metric_definitions WHERE tenant_id IS NULL AND metric_code = 'WFM_FORECAST_WAPE';
    IF v_def_id IS NULL THEN
        INSERT INTO analytics.metric_definitions (tenant_id, metric_code, name, domain, owner_role, unit)
        VALUES (NULL, 'WFM_FORECAST_WAPE', 'Forecast Weighted Absolute Percentage Error (WAPE)', 'WFM', 'WFM Analyst', 'ratio')
        RETURNING id INTO v_def_id;

        INSERT INTO analytics.metric_definition_versions (
            metric_definition_id, version_number, formula_expression, denominator_definition,
            inclusions_exclusions, observation_window, granularity, allowed_dimensions
        ) VALUES (
            v_def_id, 1,
            'SUM(ABS(actual_volume - predicted_volume)) / NULLIF(SUM(actual_volume), 0)',
            'Volumen real acumulado en los intervalos evaluados',
            'Comparar siempre contra modelo baseline estacional/naïve',
            '15m / 30m intervals', '30M',
            ARRAY['channel_type','queue_id','forecast_model_code']
        );
    END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 4. UTILIDADES DE AUDITORÍA Y SALUD CLOUD / SRE
-- ----------------------------------------------------------------------------

-- Inventario de particiones activas y su tamaño en disco para monitoreo SRE
CREATE OR REPLACE VIEW platform.v_db_partition_inventory AS
SELECT
    nmsp_parent.nspname AS parent_schema,
    parent.relname      AS parent_table,
    nmsp_child.nspname  AS partition_schema,
    child.relname       AS partition_name,
    pg_get_expr(child.relpartbound, child.oid) AS partition_bounds,
    pg_size_pretty(pg_total_relation_size(child.oid)) AS total_size,
    pg_total_relation_size(child.oid) AS total_size_bytes
FROM pg_inherits
JOIN pg_class parent            ON pg_inherits.inhparent = parent.oid
JOIN pg_class child             ON pg_inherits.inhrelid = child.oid
JOIN pg_namespace nmsp_parent   ON nmsp_parent.oid = parent.relnamespace
JOIN pg_namespace nmsp_child    ON nmsp_child.oid = child.relnamespace
WHERE nmsp_parent.nspname IN ('conversation', 'channel', 'workforce', 'analytics', 'audit')
ORDER BY parent_schema, parent_table, partition_name;

-- Verificador automático de seguridad RLS: retorna cualquier tabla con tenant_id
-- que NO tenga ENABLE + FORCE ROW LEVEL SECURITY o carezca de políticas activas.
CREATE OR REPLACE FUNCTION platform.run_rls_audit_check()
RETURNS TABLE (
    schema_name       TEXT,
    table_name        TEXT,
    rls_enabled       BOOLEAN,
    rls_forced        BOOLEAN,
    policy_count      BIGINT,
    audit_status      TEXT
)
LANGUAGE sql
STABLE
AS $$
    WITH tenant_tables AS (
        SELECT DISTINCT
            n.nspname::text AS schema_name,
            c.relname::text AS table_name,
            c.oid           AS table_oid,
            c.relrowsecurity      AS rls_enabled,
            c.relforcerowsecurity AS rls_forced
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid
        WHERE c.relkind IN ('r', 'p')
          AND c.relispartition = false
          AND n.nspname IN (
              'platform','iam','channel','crm','conversation','cases',
              'workforce','routing','knowledge','ai','qa','analytics',
              'wfm','training','audit','integration'
          )
          AND (a.attname = 'tenant_id' OR (n.nspname = 'platform' AND c.relname = 'tenants'))
    )
    SELECT
        tt.schema_name,
        tt.table_name,
        tt.rls_enabled,
        tt.rls_forced,
        COUNT(p.polname) AS policy_count,
        CASE
            WHEN tt.rls_enabled AND tt.rls_forced AND COUNT(p.polname) > 0 THEN 'PASS'
            ELSE 'FAIL_SECURITY_GAP'
        END AS audit_status
    FROM tenant_tables tt
    LEFT JOIN pg_policy p ON p.polrelid = tt.table_oid
    GROUP BY tt.schema_name, tt.table_name, tt.rls_enabled, tt.rls_forced
    ORDER BY audit_status DESC, tt.schema_name, tt.table_name;
$$;

GRANT SELECT ON platform.v_db_partition_inventory TO omnicontact_auditor_ro, omnicontact_analytics_ro;
GRANT EXECUTE ON FUNCTION platform.run_rls_audit_check() TO omnicontact_auditor_ro, omnicontact_app;
