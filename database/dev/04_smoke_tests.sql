-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER — SUITE DE PRUEBAS FUNCIONALES Y SEGURIDAD
-- Valida aislamiento RLS, máquina de estados, SoD/inmutabilidad KB, RAG
-- híbrido (pgvector + tsvector), guardrails IA, auditoría append-only + hash
-- chain, Legal Hold y capa analítica sin contaminar los datos de prueba.
-- ============================================================================

\set ON_ERROR_STOP on
SET client_min_messages = notice;

-- ============================================================================
-- BLOQUE 1: AISLAMIENTO MULTI-TENANT RLS (EJECUTADO COMO omnicontact_app_user)
-- ============================================================================
BEGIN;
SET LOCAL ROLE omnicontact_app_user;

DO $$
DECLARE
    v_tenant_a UUID := '11111111-1111-1111-1111-111111111111';
    v_tenant_b UUID := '22222222-2222-2222-2222-222222222222';
    v_cnt      BIGINT;
    v_blocked  BOOLEAN := false;
BEGIN
    -- 1.1 Sin contexto de tenant -> 0 filas visibles
    PERFORM platform.clear_tenant_context();
    SELECT count(*) INTO v_cnt FROM crm.contacts;
    IF v_cnt <> 0 THEN
        RAISE EXCEPTION 'TEST 1.1 FAIL: sin contexto RLS se vieron % contactos', v_cnt;
    END IF;
    RAISE NOTICE '[PASS] Test 1.1 - RLS sin contexto devuelve 0 filas';

    -- 1.2 Con contexto Tenant A -> solo datos de Tenant A (0 fugas hacia Tenant B)
    PERFORM platform.set_tenant_context(v_tenant_a, '11111111-0001-0001-0001-000000000003'::uuid, 'smoke-rls-a');
    SELECT count(*) INTO v_cnt FROM crm.contacts;
    IF v_cnt < 3 THEN
        RAISE EXCEPTION 'TEST 1.2 FAIL: Tenant A esperaba >= 3 contactos, vio %', v_cnt;
    END IF;
    IF EXISTS (SELECT 1 FROM crm.contacts WHERE tenant_id <> v_tenant_a) THEN
        RAISE EXCEPTION 'TEST 1.2 FAIL: fuga cross-tenant detectada desde Tenant A';
    END IF;
    RAISE NOTICE '[PASS] Test 1.2 - RLS Tenant A aislado (% contactos propios, 0 de otros tenants)', v_cnt;

    -- 1.3 Con contexto Tenant B -> solo datos de Tenant B (0 fugas hacia Tenant A)
    PERFORM platform.set_tenant_context(v_tenant_b, '22222222-0001-0001-0001-000000000002'::uuid, 'smoke-rls-b');
    SELECT count(*) INTO v_cnt FROM crm.contacts;
    IF v_cnt < 1 THEN
        RAISE EXCEPTION 'TEST 1.3 FAIL: Tenant B esperaba >= 1 contacto, vio %', v_cnt;
    END IF;
    IF EXISTS (SELECT 1 FROM crm.contacts WHERE tenant_id <> v_tenant_b) THEN
        RAISE EXCEPTION 'TEST 1.3 FAIL: fuga cross-tenant detectada desde Tenant B';
    END IF;
    RAISE NOTICE '[PASS] Test 1.3 - RLS Tenant B aislado (% contactos propios, 0 de otros tenants)', v_cnt;

    -- 1.4 Intento de INSERT cross-tenant (contexto Tenant B insertando en Tenant A) -> BLOQUEADO
    BEGIN
        INSERT INTO crm.contacts (tenant_id, full_name) VALUES (v_tenant_a, 'Intruso Cross-Tenant');
    EXCEPTION WHEN insufficient_privilege THEN
        v_blocked := true;
    END;
    IF NOT v_blocked THEN
        RAISE EXCEPTION 'TEST 1.4 FAIL: RLS permitió INSERT cross-tenant';
    END IF;
    RAISE NOTICE '[PASS] Test 1.4 - RLS bloqueó intento de escritura cross-tenant';

    -- 1.5 Auditoría append-only: omnicontact_app_user NO puede hacer UPDATE ni DELETE en audit_events
    PERFORM platform.set_tenant_context(v_tenant_a, '11111111-0001-0001-0001-000000000003'::uuid, 'smoke-audit-ro');
    v_blocked := false;
    BEGIN
        DELETE FROM audit.audit_events WHERE tenant_id = v_tenant_a;
    EXCEPTION WHEN insufficient_privilege THEN
        v_blocked := true;
    END;
    IF NOT v_blocked THEN
        RAISE EXCEPTION 'TEST 1.5 FAIL: omnicontact_app_user pudo ejecutar DELETE en audit.audit_events';
    END IF;
    RAISE NOTICE '[PASS] Test 1.5 - Privilegios append-only bloquean DELETE en audit.audit_events';
END
$$;
ROLLBACK;

-- ============================================================================
-- BLOQUE 2: REGLAS DE NEGOCIO PL/pgSQL (MÁQUINA DE ESTADOS, SoD, RAG, IA, LEGAL HOLD)
-- ============================================================================
BEGIN;
SET LOCAL ROLE omnicontact_app_user;

DO $$
DECLARE
    v_tenant_a      UUID := '11111111-1111-1111-1111-111111111111';
    v_u_kb_editor   UUID := '11111111-0001-0001-0001-000000000004';
    v_u_supervisor  UUID := '11111111-0001-0001-0001-000000000002';
    v_conv_a3       UUID := '11111111-0009-0001-0001-000000000003';
    v_kdoc_a1       UUID := '11111111-0007-0003-0001-000000000001';
    v_kver_a1       UUID := '11111111-0007-0004-0001-000000000001';
    v_case_a1       UUID := '11111111-0010-0003-0001-000000000001';
    v_ai_agent_a    UUID := '11111111-0008-0003-0001-000000000001';
    v_ai_ag_v1_a    UUID := '11111111-0008-0005-0001-000000000001';
    v_dep_a_llm     UUID := '11111111-0008-0002-0001-000000000001';
    v_ai_prompt_v1  UUID := '11111111-0008-0004-0001-000000000002';

    v_tmp_ver_id    UUID;
    v_query_vec     vector(1536);
    v_rag_title     TEXT;
    v_rag_score     NUMERIC;
    v_blocked       BOOLEAN;
BEGIN
    PERFORM platform.set_tenant_context(v_tenant_a, v_u_supervisor, 'smoke-biz-rules');

    -- 2.1 Máquina de estados: transición inválida IN_PROGRESS -> NEW bloqueada
    v_blocked := false;
    BEGIN
        UPDATE conversation.conversations SET status = 'NEW' WHERE tenant_id = v_tenant_a AND id = v_conv_a3;
    EXCEPTION WHEN invalid_parameter_value THEN
        v_blocked := true;
    END;
    IF NOT v_blocked THEN
        RAISE EXCEPTION 'TEST 2.1 FAIL: permitió transición inválida IN_PROGRESS -> NEW';
    END IF;
    RAISE NOTICE '[PASS] Test 2.1 - Máquina de estados bloqueó transición inválida (IN_PROGRESS -> NEW)';

    -- 2.2 Bloqueo de cierre por Work Item crítico/bloqueante abierto en Conv A3
    v_blocked := false;
    BEGIN
        UPDATE conversation.conversations SET status = 'CLOSED' WHERE tenant_id = v_tenant_a AND id = v_conv_a3;
    EXCEPTION WHEN raise_exception THEN
        v_blocked := true;
    END;
    IF NOT v_blocked THEN
        RAISE EXCEPTION 'TEST 2.2 FAIL: permitió cerrar conversación con work item bloqueante abierto';
    END IF;
    RAISE NOTICE '[PASS] Test 2.2 - Bloqueo de cierre con work item crítico abierto funcionando';

    -- 2.3 Inmutabilidad post-publicación en Knowledge Studio
    v_blocked := false;
    BEGIN
        UPDATE knowledge.knowledge_document_versions
        SET content_markdown = 'Texto alterado indebidamente'
        WHERE tenant_id = v_tenant_a AND id = v_kver_a1;
    EXCEPTION WHEN object_not_in_prerequisite_state THEN
        v_blocked := true;
    END;
    IF NOT v_blocked THEN
        RAISE EXCEPTION 'TEST 2.3 FAIL: permitió alterar contenido de versión PUBLISHED';
    END IF;
    RAISE NOTICE '[PASS] Test 2.3 - Inmutabilidad de versión documental PUBLISHED verificada';

    -- 2.4 Segregación de funciones (SoD): autor no puede auto-aprobar su propia versión
    INSERT INTO knowledge.knowledge_document_versions (
        tenant_id, document_id, version_number, original_file_name, original_mime_type,
        original_storage_uri, original_sha256, title, document_type, owner_id,
        status, content_markdown, created_by
    ) VALUES (
        v_tenant_a, v_kdoc_a1, 99, 'borrador_sod.md', 'text/markdown',
        's3://acme-kb/borrador_sod.md', encode(digest('sod_test', 'sha256'), 'hex'),
        'Borrador Prueba SoD', 'POLICY', v_u_supervisor,
        'DRAFT', 'Contenido borrador', v_u_kb_editor
    ) RETURNING id INTO v_tmp_ver_id;

    -- Fase 6 (script 29): enviar a revisión exige calidad de extracción verificada y ACL explícita.
    -- La fixture declara ambas para que esta prueba siga ejercitando la SoD.
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'knowledge'
                 AND table_name = 'knowledge_document_versions' AND column_name = 'quality_status') THEN
        EXECUTE $q$UPDATE knowledge.knowledge_document_versions
                      SET quality_status = 'PASSED', extraction_mode = 'MANUAL', allowed_roles = ARRAY['AGENT']
                    WHERE tenant_id = $1 AND id = $2$q$ USING v_tenant_a, v_tmp_ver_id;
    END IF;
    UPDATE knowledge.knowledge_document_versions SET status = 'IN_REVIEW' WHERE tenant_id = v_tenant_a AND id = v_tmp_ver_id;

    v_blocked := false;
    BEGIN
        UPDATE knowledge.knowledge_document_versions
        SET status = 'APPROVED', approved_by = v_u_kb_editor
        WHERE tenant_id = v_tenant_a AND id = v_tmp_ver_id;
    EXCEPTION WHEN insufficient_privilege THEN
        v_blocked := true;
    END;
    IF NOT v_blocked THEN
        RAISE EXCEPTION 'TEST 2.4 FAIL: permitió auto-aprobación violando SoD';
    END IF;
    RAISE NOTICE '[PASS] Test 2.4 - Segregación de funciones (SoD) bloqueó auto-aprobación';

    -- 2.5 Búsqueda RAG híbrida (pgvector + tsvector español + filtro ACL previo)
    SELECT array_agg(CASE WHEN g = 1 THEN 0.94 WHEN g = 2 THEN 0.26 WHEN g = 3 THEN 0.05 ELSE 0.001 END)::vector(1536)
    INTO v_query_vec
    FROM generate_series(1, 1536) g;

    SELECT section_title, rrf_score
    INTO v_rag_title, v_rag_score
    FROM knowledge.search_chunks_hybrid(
        p_tenant_id       => v_tenant_a,
        p_query_text      => 'reembolso cobro duplicado tarjeta',
        p_query_embedding => v_query_vec,
        -- Código del modelo de los vectores almacenados (Fase 6: DEV_DETERMINISTIC_1536_V0; antes text-embedding-004)
        p_embedding_model => (SELECT embedding_model_version FROM knowledge.document_chunk_embeddings
                               WHERE tenant_id = v_tenant_a ORDER BY created_at LIMIT 1),
        p_actor_roles     => ARRAY['AI_BOT'],
        p_channel_type    => 'WHATSAPP',
        p_limit           => 3
    )
    LIMIT 1;

    IF v_rag_title IS NULL OR v_rag_title NOT LIKE '%Reembolso%' THEN
        RAISE EXCEPTION 'TEST 2.5 FAIL: RAG híbrido no recuperó chunk esperado (got=%)', v_rag_title;
    END IF;
    RAISE NOTICE '[PASS] Test 2.5 - RAG híbrido (pgvector + tsvector + ACL) recuperó "%" (rrf_score=%)', v_rag_title, v_rag_score;

    -- 2.6 Guardrail IA: autoenvío factual SIN cita verificada -> BLOQUEADO
    v_blocked := false;
    BEGIN
        INSERT INTO ai.ai_interactions (
            tenant_id, conversation_id, ai_agent_id, ai_agent_version_id, model_deployment_id,
            prompt_version_id, policy_version, intent, risk_level, automation_level, proposed_action,
            is_factual_response, answer_draft, human_approval_required, auto_send_allowed, auto_sent
        ) VALUES (
            v_tenant_a, v_conv_a3, v_ai_agent_a, v_ai_ag_v1_a, v_dep_a_llm,
            v_ai_prompt_v1, 'policy-v2.0', 'UNGROUNDED_TEST', 'LOW', 'LEVEL_A_AUTO_SEND', 'AUTO_SEND',
            true, 'Respuesta inventada sin cita', false, true, true
        );
    EXCEPTION WHEN raise_exception THEN
        v_blocked := true;
    END;
    IF NOT v_blocked THEN
        RAISE EXCEPTION 'TEST 2.6 FAIL: permitió autoenvío factual IA sin cita verificada';
    END IF;
    RAISE NOTICE '[PASS] Test 2.6 - Guardrail IA bloqueó autoenvío factual sin cita publicada vigente';

    -- 2.7 Legal Hold: bloquea trabajo de eliminación sobre recurso protegido
    v_blocked := false;
    BEGIN
        INSERT INTO audit.deletion_jobs (
            tenant_id, data_category, target_resource_type, target_resource_id,
            disposition_action, status
        ) VALUES (
            v_tenant_a, 'MESSAGES', 'PQRS_CASE', v_case_a1::text,
            'HARD_DELETE', 'IN_PROGRESS'
        );
    EXCEPTION WHEN raise_exception THEN
        v_blocked := true;
    END;
    IF NOT v_blocked THEN
        RAISE EXCEPTION 'TEST 2.7 FAIL: permitió deletion_job sobre recurso bajo Legal Hold activo';
    END IF;
    RAISE NOTICE '[PASS] Test 2.7 - Legal Hold bloqueó trabajo de eliminación protegido';
END
$$;
ROLLBACK;

-- ============================================================================
-- BLOQUE 3: VERIFICACIÓN DE INTEGRIDAD HASH CHAIN (COMO omnicontact_auditor_user)
-- ============================================================================
BEGIN;
SET LOCAL ROLE omnicontact_auditor_user;

DO $$
DECLARE
    v_tenant_a UUID := '11111111-1111-1111-1111-111111111111';
    v_tenant_b UUID := '22222222-2222-2222-2222-222222222222';
    v_rec      RECORD;
BEGIN
    PERFORM platform.set_tenant_context(v_tenant_a, NULL, 'smoke-auditor-a');
    SELECT * INTO v_rec FROM audit.verify_hash_chain(v_tenant_a);
    IF NOT v_rec.is_valid OR v_rec.checked_events < 3 THEN
        RAISE EXCEPTION 'TEST 3.1 FAIL: hash chain Tenant A inválida (is_valid=%, checked=%, detail=%)', v_rec.is_valid, v_rec.checked_events, v_rec.failure_detail;
    END IF;
    RAISE NOTICE '[PASS] Test 3.1 - Hash chain SHA-256 Tenant A íntegra (% eventos verificados)', v_rec.checked_events;

    PERFORM platform.set_tenant_context(v_tenant_b, NULL, 'smoke-auditor-b');
    SELECT * INTO v_rec FROM audit.verify_hash_chain(v_tenant_b);
    IF NOT v_rec.is_valid OR v_rec.checked_events < 1 THEN
        RAISE EXCEPTION 'TEST 3.2 FAIL: hash chain Tenant B inválida';
    END IF;
    RAISE NOTICE '[PASS] Test 3.2 - Hash chain SHA-256 Tenant B íntegra (% evento verificado)', v_rec.checked_events;
END
$$;
ROLLBACK;

-- ============================================================================
-- BLOQUE 4: CAPA ANALÍTICA Y SEGURIDAD BI (COMO omnicontact_analytics_user)
-- ============================================================================
BEGIN;
SET LOCAL ROLE omnicontact_analytics_user;

DO $$
DECLARE
    v_tenant_a UUID := '11111111-1111-1111-1111-111111111111';
    v_cnt      BIGINT;
    v_wape     NUMERIC;
    v_blocked  BOOLEAN := false;
BEGIN
    PERFORM platform.set_tenant_context(v_tenant_a, NULL, 'smoke-analytics');

    -- 4.1 Lectura directa de Materialized View debe estar bloqueada
    BEGIN
        PERFORM count(*) FROM analytics.mv_daily_executive_summary;
    EXCEPTION WHEN insufficient_privilege THEN
        v_blocked := true;
    END;
    IF NOT v_blocked THEN
        RAISE EXCEPTION 'TEST 4.1 FAIL: omnicontact_analytics_user accedió directamente a mv_daily_executive_summary';
    END IF;
    RAISE NOTICE '[PASS] Test 4.1 - Lectura directa a MV bloqueada para rol BI';

    -- 4.2 Vistas security_invoker devuelven datos reales aislados al Tenant A
    SELECT count(*) INTO v_cnt FROM analytics.v_contact_360;
    IF v_cnt < 3 THEN RAISE EXCEPTION 'TEST 4.2 FAIL: v_contact_360 esperaba >= 3 filas, devolvió %', v_cnt; END IF;

    SELECT count(*) INTO v_cnt FROM analytics.v_operational_kpis_hourly;
    IF v_cnt < 1 THEN RAISE EXCEPTION 'TEST 4.2 FAIL: v_operational_kpis_hourly vacía'; END IF;

    -- Fase 7: los KPIs de IA excluyen las interacciones de demostración (tokens/costos inventados del seed).
    -- Si el script 30 está aplicado, la vista debe responder y no contener filas SEED_DEMO.
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'ai' AND table_name = 'ai_interactions' AND column_name = 'data_origin') THEN
        SELECT count(*) INTO v_cnt FROM analytics.v_ai_performance_kpis k
         WHERE EXISTS (SELECT 1 FROM ai.ai_interactions i WHERE i.tenant_id = k.tenant_id AND i.ai_agent_id = k.ai_agent_id
                         AND i.data_origin = 'SEED_DEMO' AND date_trunc('day', i.created_at) = k.day_bucket_utc
                         AND NOT EXISTS (SELECT 1 FROM ai.ai_interactions o WHERE o.tenant_id = i.tenant_id AND o.ai_agent_id = i.ai_agent_id
                                           AND o.data_origin = 'OPERATIONAL' AND date_trunc('day', o.created_at) = k.day_bucket_utc));
        IF v_cnt > 0 THEN RAISE EXCEPTION 'TEST 4.2 FAIL: v_ai_performance_kpis incluye % grupos solo con datos de demostración', v_cnt; END IF;
    ELSE
        SELECT count(*) INTO v_cnt FROM analytics.v_ai_performance_kpis;
        IF v_cnt < 1 THEN RAISE EXCEPTION 'TEST 4.2 FAIL: v_ai_performance_kpis vacía'; END IF;
    END IF;

    SELECT count(*) INTO v_cnt FROM analytics.v_human_agent_kpis;
    IF v_cnt < 1 THEN RAISE EXCEPTION 'TEST 4.2 FAIL: v_human_agent_kpis vacía'; END IF;

    SELECT count(*) INTO v_cnt FROM analytics.v_pqrs_coordination_backlog;
    IF v_cnt < 2 THEN RAISE EXCEPTION 'TEST 4.2 FAIL: v_pqrs_coordination_backlog esperaba >= 2 casos, devolvió %', v_cnt; END IF;

    SELECT count(*) INTO v_cnt FROM analytics.v_qa_100_coverage;
    IF v_cnt < 1 THEN RAISE EXCEPTION 'TEST 4.2 FAIL: v_qa_100_coverage vacía'; END IF;

    SELECT wape INTO v_wape FROM analytics.v_wfm_forecast_accuracy WHERE forecast_model_code = 'WFM_LGBM_WA_30M';
    IF v_wape IS NULL THEN RAISE EXCEPTION 'TEST 4.2 FAIL: v_wfm_forecast_accuracy sin WAPE'; END IF;

    RAISE NOTICE '[PASS] Test 4.2 - 7 vistas analíticas security_invoker operativas (WFM LightGBM WAPE=%)', v_wape;

    -- 4.3 Wrapper tenant-safe v_daily_executive_summary
    SELECT count(*) INTO v_cnt FROM analytics.v_daily_executive_summary;
    IF v_cnt < 1 THEN RAISE EXCEPTION 'TEST 4.3 FAIL: v_daily_executive_summary vacía'; END IF;
    RAISE NOTICE '[PASS] Test 4.3 - Wrapper tenant-safe v_daily_executive_summary operativo (% filas)', v_cnt;
END
$$;
ROLLBACK;
