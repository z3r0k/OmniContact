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
