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
