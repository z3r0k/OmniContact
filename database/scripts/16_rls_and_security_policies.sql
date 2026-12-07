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
