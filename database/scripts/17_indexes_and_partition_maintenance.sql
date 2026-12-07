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
