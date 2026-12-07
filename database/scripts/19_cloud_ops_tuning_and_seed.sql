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
