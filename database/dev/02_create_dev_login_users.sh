#!/usr/bin/env bash
set -euo pipefail

# ============================================================================
# OmniContact AI Contact Center — Usuarios LOGIN de Desarrollo Local
# Crea 5 usuarios LOGIN mapeados a los 5 roles funcionales NOLOGIN y replica
# sus guardrails de sesión (statement_timeout, lock_timeout, read_only, etc.).
# ============================================================================

DB_NAME="${POSTGRES_DB:-omnicontact}"
DB_USER="${POSTGRES_USER:-postgres}"

psql -v ON_ERROR_STOP=1 --username "$DB_USER" --dbname "$DB_NAME" \
  -v migrator_pwd="${OMNICONTACT_MIGRATOR_PASSWORD:?defina OMNICONTACT_MIGRATOR_PASSWORD}" \
  -v app_pwd="${OMNICONTACT_APP_PASSWORD:?defina OMNICONTACT_APP_PASSWORD}" \
  -v worker_pwd="${OMNICONTACT_WORKER_PASSWORD:?defina OMNICONTACT_WORKER_PASSWORD}" \
  -v analytics_pwd="${OMNICONTACT_ANALYTICS_PASSWORD:?defina OMNICONTACT_ANALYTICS_PASSWORD}" \
  -v auditor_pwd="${OMNICONTACT_AUDITOR_PASSWORD:?defina OMNICONTACT_AUDITOR_PASSWORD}" \
  <<'EOSQL'
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;

SELECT set_config('omnicontact.migrator_pwd',  :'migrator_pwd',  false);
SELECT set_config('omnicontact.app_pwd',       :'app_pwd',       false);
SELECT set_config('omnicontact.worker_pwd',    :'worker_pwd',    false);
SELECT set_config('omnicontact.analytics_pwd', :'analytics_pwd', false);
SELECT set_config('omnicontact.auditor_pwd',   :'auditor_pwd',   false);

DO $$
BEGIN
    -- 1. Migrator LOGIN user
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'omnicontact_migrator_user') THEN
        EXECUTE format(
            'CREATE ROLE omnicontact_migrator_user LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L IN ROLE omnicontact_migrator',
            current_setting('omnicontact.migrator_pwd')
        );
    ELSE
        EXECUTE format(
            'ALTER ROLE omnicontact_migrator_user PASSWORD %L',
            current_setting('omnicontact.migrator_pwd')
        );
        GRANT omnicontact_migrator TO omnicontact_migrator_user;
    END IF;

    -- 2. Application LOGIN user
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'omnicontact_app_user') THEN
        EXECUTE format(
            'CREATE ROLE omnicontact_app_user LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L IN ROLE omnicontact_app',
            current_setting('omnicontact.app_pwd')
        );
    ELSE
        EXECUTE format(
            'ALTER ROLE omnicontact_app_user PASSWORD %L',
            current_setting('omnicontact.app_pwd')
        );
        GRANT omnicontact_app TO omnicontact_app_user;
    END IF;

    -- 3. Worker LOGIN user
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'omnicontact_worker_user') THEN
        EXECUTE format(
            'CREATE ROLE omnicontact_worker_user LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L IN ROLE omnicontact_worker',
            current_setting('omnicontact.worker_pwd')
        );
    ELSE
        EXECUTE format(
            'ALTER ROLE omnicontact_worker_user PASSWORD %L',
            current_setting('omnicontact.worker_pwd')
        );
        GRANT omnicontact_worker TO omnicontact_worker_user;
    END IF;

    -- 4. Analytics Read-Only LOGIN user
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'omnicontact_analytics_user') THEN
        EXECUTE format(
            'CREATE ROLE omnicontact_analytics_user LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L IN ROLE omnicontact_analytics_ro',
            current_setting('omnicontact.analytics_pwd')
        );
    ELSE
        EXECUTE format(
            'ALTER ROLE omnicontact_analytics_user PASSWORD %L',
            current_setting('omnicontact.analytics_pwd')
        );
        GRANT omnicontact_analytics_ro TO omnicontact_analytics_user;
    END IF;

    -- 5. Auditor Read-Only LOGIN user
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'omnicontact_auditor_user') THEN
        EXECUTE format(
            'CREATE ROLE omnicontact_auditor_user LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L IN ROLE omnicontact_auditor_ro',
            current_setting('omnicontact.auditor_pwd')
        );
    ELSE
        EXECUTE format(
            'ALTER ROLE omnicontact_auditor_user PASSWORD %L',
            current_setting('omnicontact.auditor_pwd')
        );
        GRANT omnicontact_auditor_ro TO omnicontact_auditor_user;
    END IF;
END
$$;

-- Replicar guardrails de sesión en cada usuario LOGIN (en PG los ALTER ROLE SET
-- de roles grupo no se heredan automáticamente al iniciar sesión).
ALTER ROLE omnicontact_migrator_user  SET lock_timeout = '5s';
ALTER ROLE omnicontact_migrator_user  SET statement_timeout = '300s';
ALTER ROLE omnicontact_migrator_user  SET timezone = 'UTC';

ALTER ROLE omnicontact_app_user       SET statement_timeout = '15s';
ALTER ROLE omnicontact_app_user       SET lock_timeout = '3s';
ALTER ROLE omnicontact_app_user       SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE omnicontact_app_user       SET timezone = 'UTC';

ALTER ROLE omnicontact_worker_user    SET statement_timeout = '120s';
ALTER ROLE omnicontact_worker_user    SET lock_timeout = '5s';
ALTER ROLE omnicontact_worker_user    SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE omnicontact_worker_user    SET timezone = 'UTC';

ALTER ROLE omnicontact_analytics_user SET default_transaction_read_only = on;
ALTER ROLE omnicontact_analytics_user SET statement_timeout = '60s';
ALTER ROLE omnicontact_analytics_user SET lock_timeout = '3s';
ALTER ROLE omnicontact_analytics_user SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE omnicontact_analytics_user SET timezone = 'UTC';

ALTER ROLE omnicontact_auditor_user   SET default_transaction_read_only = on;
ALTER ROLE omnicontact_auditor_user   SET statement_timeout = '60s';
ALTER ROLE omnicontact_auditor_user   SET lock_timeout = '3s';
ALTER ROLE omnicontact_auditor_user   SET timezone = 'UTC';
EOSQL
