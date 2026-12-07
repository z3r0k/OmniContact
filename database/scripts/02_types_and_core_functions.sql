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
