-- ============================================================================
-- OMNICONTACT — ORGANIZACIONES DE DEMOSTRACIÓN POR VERTICAL (SOLO DESARROLLO)
-- Generado a partir de la versión bancaria de 03/05 (antes de que Acme pasara a telecomunicaciones):
--   * Banco Andino (banco-andino-co): TODO el contenido bancario que tenía Acme (base 03 + volumen 05).
--   * Banco de la Sabana (banco-sabana-co): base 03 con cuentas, CDT, transferencias y bloqueos.
--   * Recaudos del Pacífico (recaudos-pacifico-co): base 03 con cobranza por cuenta de terceros. Franjas y
--     frecuencia de contacto PENDIENTES de definición por el área legal (Ley 2300 de 2023): no se fijan valores.
-- Nombres, correos (.test), teléfonos y documentos FICTICIOS. Se monta antes de las migraciones 20+ para que
-- estas traten a las organizaciones nuevas igual que a Acme (roles de seguridad, re-etiquetado demo, etc.).
-- Idempotente (ON CONFLICT / IF NOT EXISTS). No usar en producción.
-- ============================================================================
SET client_min_messages = notice;
SET timezone = 'UTC';

-- ---------------------------------------------------------------------------
-- Banco Andino (banco-andino-co) — base
-- ---------------------------------------------------------------------------

DO $$
DECLARE
    -- Tenants fijos deterministas
    v_tenant_a UUID := '33333333-1111-1111-1111-111111111111';
    v_tenant_b UUID := '22222222-2222-2222-2222-222222222222';

    -- Usuarios Tenant A
    v_u_a_admin      UUID := '33333333-0001-0001-0001-000000000001';
    v_u_a_supervisor UUID := '33333333-0001-0001-0001-000000000002';
    v_u_a_agent      UUID := '33333333-0001-0001-0001-000000000003';
    v_u_a_kb_editor  UUID := '33333333-0001-0001-0001-000000000004';
    v_u_a_qa_lead    UUID := '33333333-0001-0001-0001-000000000005';

    -- Usuarios Tenant B
    v_u_b_admin      UUID := '22222222-0001-0001-0001-000000000001';
    v_u_b_agent      UUID := '22222222-0001-0001-0001-000000000002';

    -- Roles & Equipos Tenant A
    v_role_a_admin   UUID := '33333333-0002-0001-0001-000000000001';
    v_role_a_sup     UUID := '33333333-0002-0001-0001-000000000002';
    v_role_a_agent   UUID := '33333333-0002-0001-0001-000000000003';
    v_role_a_kb_ed   UUID := '33333333-0002-0001-0001-000000000004';
    v_role_a_qa      UUID := '33333333-0002-0001-0001-000000000005';

    v_team_a_support UUID := '33333333-0003-0001-0001-000000000001';
    v_team_a_pqrs    UUID := '33333333-0003-0001-0001-000000000002';

    -- Canales catálogo
    v_ch_wa          UUID;
    v_ch_web         UUID;
    v_ch_tel         UUID;

    -- Cuentas de canal
    v_acc_a_wa       UUID := '33333333-0004-0001-0001-000000000001';
    v_acc_a_web      UUID := '33333333-0004-0001-0001-000000000002';
    v_acc_a_tel      UUID := '33333333-0004-0001-0001-000000000003';
    v_acc_b_wa       UUID := '22222222-0004-0001-0001-000000000001';

    -- Workforce & Routing
    v_skill_a_es     UUID := '33333333-0005-0001-0001-000000000001';
    v_skill_a_pqrs   UUID := '33333333-0005-0001-0001-000000000002';
    v_queue_a_wa     UUID := '33333333-0005-0002-0001-000000000001';
    v_queue_a_pqrs   UUID := '33333333-0005-0002-0001-000000000002';
    v_queue_b_wa     UUID := '22222222-0005-0002-0001-000000000001';
    v_rpol_a         UUID := '33333333-0005-0003-0001-000000000001';
    v_rpol_v1_a      UUID := '33333333-0005-0003-0001-000000000002';

    -- Contactos CRM
    v_contact_a1     UUID := '33333333-0006-0001-0001-000000000001';
    v_contact_a2     UUID := '33333333-0006-0001-0001-000000000002';
    v_contact_a3     UUID := '33333333-0006-0001-0001-000000000003';
    v_contact_b1     UUID := '22222222-0006-0001-0001-000000000001';
    v_cid_a1_wa      UUID := '33333333-0006-0002-0001-000000000001';

    -- Knowledge Studio & RAG
    v_kcat_a_pol     UUID := '33333333-0007-0001-0001-000000000001';
    v_kcol_a_sop     UUID := '33333333-0007-0002-0001-000000000001';
    v_kdoc_a1        UUID := '33333333-0007-0003-0001-000000000001';
    v_kdoc_a2        UUID := '33333333-0007-0003-0001-000000000002';
    v_kver_a1        UUID := '33333333-0007-0004-0001-000000000001';
    v_kver_a2        UUID := '33333333-0007-0004-0001-000000000002';
    v_kchk_a1_1      UUID := '33333333-0007-0005-0001-000000000001';
    v_kchk_a1_2      UUID := '33333333-0007-0005-0001-000000000002';
    v_kchk_a2_1      UUID := '33333333-0007-0005-0001-000000000003';

    v_vec_refund     vector(1536);
    v_vec_dispute    vector(1536);
    v_vec_token      vector(1536);

    -- AI Agents & Governance
    v_prov_a         UUID := '33333333-0008-0001-0001-000000000001';
    v_dep_a_llm      UUID := '33333333-0008-0002-0001-000000000001';
    v_dep_a_emb      UUID := '33333333-0008-0002-0001-000000000002';
    v_ai_agent_a     UUID := '33333333-0008-0003-0001-000000000001';
    v_ai_prompt_a    UUID := '33333333-0008-0004-0001-000000000001';
    v_ai_prompt_v1_a UUID := '33333333-0008-0004-0001-000000000002';
    v_ai_ag_v1_a     UUID := '33333333-0008-0005-0001-000000000001';
    v_ai_int_a1      UUID := '33333333-0008-0006-0001-000000000001';
    v_ai_int_a2      UUID := '33333333-0008-0006-0001-000000000002';

    -- Conversaciones
    v_conv_a1        UUID := '33333333-0009-0001-0001-000000000001';
    v_conv_a2        UUID := '33333333-0009-0001-0001-000000000002';
    v_conv_a3        UUID := '33333333-0009-0001-0001-000000000003';
    v_conv_a4        UUID := '33333333-0009-0001-0001-000000000004';
    v_conv_b1        UUID := '22222222-0009-0001-0001-000000000001';

    v_call_a3        UUID := '33333333-0009-0002-0001-000000000001';
    v_tr_a3          UUID := '33333333-0009-0002-0001-000000000002';

    -- Cases / PQRS / Work Items
    v_ccat_a_claim   UUID := '33333333-0010-0001-0001-000000000001';
    v_ccat_a_pet     UUID := '33333333-0010-0001-0001-000000000002';
    v_sla_a_co       UUID := '33333333-0010-0002-0001-000000000001';
    v_case_a1        UUID := '33333333-0010-0003-0001-000000000001';
    v_case_a2        UUID := '33333333-0010-0003-0001-000000000002';
    v_wi_a1_blocking UUID := '33333333-0010-0004-0001-000000000001';

    -- QA
    v_sc_a           UUID := '33333333-0011-0001-0001-000000000001';
    v_sc_v1_a        UUID := '33333333-0011-0002-0001-000000000001';
    v_crit_a1        UUID := '33333333-0011-0003-0001-000000000001';
    v_crit_a2        UUID := '33333333-0011-0003-0001-000000000002';
    v_crit_a3        UUID := '33333333-0011-0003-0001-000000000003';
    v_qaeval_a1      UUID := '33333333-0011-0004-0001-000000000001';
    v_qaeval_a2      UUID := '33333333-0011-0004-0001-000000000002';

    -- WFM
    v_fm_a_lgbm      UUID := '33333333-0012-0001-0001-000000000001';
    v_fm_a_base      UUID := '33333333-0012-0001-0001-000000000002';
    v_fmv_a_lgbm     UUID := '33333333-0012-0002-0001-000000000001';
    v_fmv_a_base     UUID := '33333333-0012-0002-0001-000000000002';
    v_frun_a_lgbm    UUID := '33333333-0012-0003-0001-000000000001';
    v_frun_a_base    UUID := '33333333-0012-0003-0001-000000000002';

    -- Audit / Legal Hold
    v_lh_a1          UUID := '33333333-0014-0001-0001-000000000001';
    v_now            TIMESTAMPTZ := date_trunc('hour', now());
BEGIN
    -- Obtener IDs de catálogo base de canales
    SELECT id INTO v_ch_wa  FROM channel.channels WHERE channel_type = 'WHATSAPP';
    SELECT id INTO v_ch_web FROM channel.channels WHERE channel_type = 'WEB_CHAT';
    SELECT id INTO v_ch_tel FROM channel.channels WHERE channel_type = 'TELEPHONY';

    -- ========================================================================
    -- 1. PLATFORM: TENANTS, SETTINGS, DOMINIOS, SUSCRIPCIONES Y FLAGS
    -- ========================================================================
    INSERT INTO platform.tenants (id, slug, legal_name, display_name, status, default_timezone, default_locale, country_code, industry, data_residency_region, encryption_key_ref)
    VALUES
        (v_tenant_a, 'banco-andino-co',    'Banco Andino S.A.', 'Banco Andino', 'ACTIVE', 'America/Bogota',      'es-CO', 'CO', 'BANKING',    'us-east-1', 'kms://projects/omnicontact/keys/tenant-andino-co')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO platform.tenant_settings (tenant_id, setting_key, setting_value, version)
    VALUES
        (v_tenant_a, 'ai.autosend_min_groundedness', '{"threshold": 0.85, "requireVerifiedCitation": true}'::jsonb, 1),
        (v_tenant_a, 'fcr.recontact_window_hours',   '{"hours": 72}'::jsonb, 1)
    ON CONFLICT (tenant_id, setting_key, version) DO NOTHING;

    INSERT INTO platform.tenant_domains (tenant_id, domain_name, is_primary, is_verified, verified_at)
    VALUES
        (v_tenant_a, 'soporte.bancoandino.test',    true, true, now() - interval '30 days')
    ON CONFLICT (domain_name) DO NOTHING;

    IF NOT EXISTS (SELECT 1 FROM platform.subscriptions WHERE tenant_id = v_tenant_a) THEN
        INSERT INTO platform.subscriptions (tenant_id, plan_code, status, seat_limit, monthly_ai_token_quota, monthly_storage_gb_quota)
        VALUES (v_tenant_a, 'ENTERPRISE_AI_PRO', 'ACTIVE', 120, 50000000, 500);
    END IF;


    INSERT INTO platform.feature_flags (tenant_id, flag_key, is_enabled, rollout_percentage)
    VALUES
        (v_tenant_a, 'ai.whatsapp_autosend_v2', false, 0),
        (v_tenant_a, 'routing.hybrid_ml',       true,  50)
    ON CONFLICT (tenant_id, flag_key) DO NOTHING;

    -- ========================================================================
    -- 2. IAM: USUARIOS, MEMBRESÍAS, ROLES, PERMISOS Y EQUIPOS
    -- ========================================================================
    INSERT INTO iam.users (id, email, full_name, locale, timezone, mfa_enabled)
    VALUES
        (v_u_a_admin,      'admin@bancoandino.test',      'Natalia Ospina',      'es-CO', 'America/Bogota',      true),
        (v_u_a_supervisor, 'supervisor@bancoandino.test', 'Felipe Arango',      'es-CO', 'America/Bogota',      true),
        (v_u_a_agent,      'agente1@bancoandino.test',    'Juliana Mejía',     'es-CO', 'America/Bogota',      true),
        (v_u_a_kb_editor,  'kb.editor@bancoandino.test',  'Esteban Cárdenas',    'es-CO', 'America/Bogota',      true),
        (v_u_a_qa_lead,    'qa.lead@bancoandino.test',    'Paula Restrepo', 'es-CO', 'America/Bogota',      true)
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO iam.user_tenant_memberships (tenant_id, user_id, membership_status, employee_code, job_title)
    VALUES
        (v_tenant_a, v_u_a_admin,      'ACTIVE', 'BAND-001', 'Tenant Administrator'),
        (v_tenant_a, v_u_a_supervisor, 'ACTIVE', 'BAND-002', 'Operations Supervisor & KB Publisher'),
        (v_tenant_a, v_u_a_agent,      'ACTIVE', 'BAND-003', 'Senior Omnichannel Advisor'),
        (v_tenant_a, v_u_a_kb_editor,  'ACTIVE', 'BAND-004', 'Knowledge Specialist'),
        (v_tenant_a, v_u_a_qa_lead,    'ACTIVE', 'BAND-005', 'QA Calibration Lead')
    ON CONFLICT (tenant_id, user_id) DO NOTHING;

    INSERT INTO iam.roles (tenant_id, id, code, name, is_system_role)
    VALUES
        (v_tenant_a, v_role_a_admin, 'TENANT_ADMIN', 'Administrador del Tenant', true),
        (v_tenant_a, v_role_a_sup,   'SUPERVISOR',   'Supervisor y Publicador KB', true),
        (v_tenant_a, v_role_a_agent, 'AGENT',        'Asesor Omnicanal', true),
        (v_tenant_a, v_role_a_kb_ed, 'KB_EDITOR',    'Editor de Conocimiento', true),
        (v_tenant_a, v_role_a_qa,    'QA_LEAD',      'Líder de Calidad QA', true)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Asignar permisos clave al rol AGENT y SUPERVISOR
    INSERT INTO iam.role_permissions (tenant_id, role_id, permission_id)
    SELECT v_tenant_a, v_role_a_agent, p.id
    FROM iam.permissions p
    WHERE p.code IN ('crm.contacts.read', 'conversation.inbox.handle', 'cases.pqrs.manage', 'ai.answers.approve')
    ON CONFLICT (tenant_id, role_id, permission_id) DO NOTHING;

    INSERT INTO iam.role_permissions (tenant_id, role_id, permission_id)
    SELECT v_tenant_a, v_role_a_sup, p.id
    FROM iam.permissions p
    WHERE p.code IN ('conversation.monitor', 'knowledge.documents.publish', 'routing.decisions.override', 'cases.work_items.decide')
    ON CONFLICT (tenant_id, role_id, permission_id) DO NOTHING;

    IF NOT EXISTS (SELECT 1 FROM iam.user_role_assignments WHERE tenant_id = v_tenant_a) THEN
        INSERT INTO iam.user_role_assignments (tenant_id, user_id, role_id, granted_by)
        VALUES
            (v_tenant_a, v_u_a_admin,      v_role_a_admin, v_u_a_admin),
            (v_tenant_a, v_u_a_supervisor, v_role_a_sup,   v_u_a_admin),
            (v_tenant_a, v_u_a_agent,      v_role_a_agent, v_u_a_admin),
            (v_tenant_a, v_u_a_kb_editor,  v_role_a_kb_ed, v_u_a_admin),
            (v_tenant_a, v_u_a_qa_lead,    v_role_a_qa,    v_u_a_admin);
    END IF;

    INSERT INTO iam.teams (tenant_id, id, name, code, supervisor_user_id)
    VALUES
        (v_tenant_a, v_team_a_support, 'Soporte Omnicanal N1', 'SOPORTE_N1', v_u_a_supervisor),
        (v_tenant_a, v_team_a_pqrs,    'Gestión PQRS y Disputas', 'PQRS_FIN', v_u_a_supervisor)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO iam.team_members (tenant_id, team_id, user_id, team_role)
    VALUES
        (v_tenant_a, v_team_a_support, v_u_a_supervisor, 'SUPERVISOR'),
        (v_tenant_a, v_team_a_support, v_u_a_agent,      'MEMBER'),
        (v_tenant_a, v_team_a_pqrs,    v_u_a_supervisor, 'COORDINATOR'),
        (v_tenant_a, v_team_a_pqrs,    v_u_a_agent,      'MEMBER')
    ON CONFLICT (tenant_id, team_id, user_id) DO NOTHING;

    -- ========================================================================
    -- 3. CHANNEL ACCOUNTS & SECRETS REFS
    -- ========================================================================
    INSERT INTO channel.channel_accounts (tenant_id, id, channel_id, channel_type, provider, account_name, external_account_id, address_identifier, webhook_secret_ref, status)
    VALUES
        (v_tenant_a, v_acc_a_wa,  v_ch_wa,  'WHATSAPP',  'META_CLOUD_API', 'WhatsApp Oficial Banco Andino', 'wa_andino_co_001',  '+573001114401', 'kms://secrets/andino/wa_webhook',  'ACTIVE'),
        (v_tenant_a, v_acc_a_web, v_ch_web, 'WEB_CHAT',  'OMNICONTACT_SDK','Widget Portal Clientes',   'web_andino_co_001', 'soporte.bancoandino.test', 'kms://secrets/andino/web_sdk', 'ACTIVE'),
        (v_tenant_a, v_acc_a_tel, v_ch_tel, 'TELEPHONY', 'TWILIO_SIP',     'Línea Nacional 018000',    'sip_andino_co_001', '+576015554400', 'kms://secrets/andino/sip_trunk',   'ACTIVE')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO channel.channel_account_secrets_refs (tenant_id, channel_account_id, secret_purpose, secret_manager_uri, kms_key_id)
    VALUES
        (v_tenant_a, v_acc_a_wa, 'API_TOKEN', 'sm://omnicontact/andino/meta-wa-token', 'kms-andino-v1')
    ON CONFLICT (tenant_id, channel_account_id, secret_purpose) DO NOTHING;

    -- ========================================================================
    -- 4. WORKFORCE & SMART ROUTING
    -- ========================================================================
    INSERT INTO workforce.skills (tenant_id, id, code, name, category)
    VALUES
        (v_tenant_a, v_skill_a_es,   'LANG_ES_CO', 'Español Colombia',    'LANGUAGE'),
        (v_tenant_a, v_skill_a_pqrs, 'FIN_PQRS',   'PQRS y Disputas Tarjeta', 'COMPLIANCE')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO workforce.user_skills (tenant_id, user_id, skill_id, proficiency_level, is_certified)
    VALUES
        (v_tenant_a, v_u_a_agent, v_skill_a_es,   5, true),
        (v_tenant_a, v_u_a_agent, v_skill_a_pqrs, 4, true)
    ON CONFLICT (tenant_id, user_id, skill_id) DO NOTHING;

    INSERT INTO workforce.queues (tenant_id, id, code, name, channel_types, required_skill_ids, sla_target_sec, max_wait_sec)
    VALUES
        (v_tenant_a, v_queue_a_wa,   'Q_WA_SUPPORT', 'Cola WhatsApp Soporte',     ARRAY['WHATSAPP','WEB_CHAT']::channel.channel_type[], ARRAY[v_skill_a_es], 45, 300),
        (v_tenant_a, v_queue_a_pqrs, 'Q_PQRS_REG',   'Cola PQRS Regulatorio',     ARRAY['TELEPHONY','WHATSAPP','EMAIL']::channel.channel_type[], ARRAY[v_skill_a_pqrs], 30, 240)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO workforce.queue_members (tenant_id, queue_id, user_id, max_concurrent_chats, max_concurrent_calls)
    VALUES
        (v_tenant_a, v_queue_a_wa,   v_u_a_agent, 3, 1),
        (v_tenant_a, v_queue_a_pqrs, v_u_a_agent, 2, 1)
    ON CONFLICT (tenant_id, queue_id, user_id) DO NOTHING;

    IF NOT EXISTS (SELECT 1 FROM workforce.agent_presence_events WHERE tenant_id = v_tenant_a) THEN
        INSERT INTO workforce.agent_presence_events (tenant_id, user_id, presence_state, started_at, ended_at, duration_sec, created_at)
        VALUES
            (v_tenant_a, v_u_a_agent, 'AVAILABLE', v_now - interval '2 hours', v_now - interval '1 hour', 3600, v_now - interval '2 hours'),
            (v_tenant_a, v_u_a_agent, 'BUSY',      v_now - interval '1 hour',  NULL,                      NULL, v_now - interval '1 hour');
    END IF;

    INSERT INTO routing.routing_policies (tenant_id, id, code, name, execution_mode, created_by)
    VALUES (v_tenant_a, v_rpol_a, 'POL_HYBRID_MAIN', 'Política Híbrida Omnicanal', 'HYBRID_ML', v_u_a_admin)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO routing.routing_policy_versions (tenant_id, id, policy_id, version_number, status, hard_rules_config, scoring_weights, model_id, model_version, approved_by, published_at, created_by)
    VALUES (
        v_tenant_a, v_rpol_v1_a, v_rpol_a, 1, 'PUBLISHED',
        '{"requireCertifiedSkill": true, "respectMaxConcurrency": true}'::jsonb,
        '{"skillMatch": 0.45, "waitTime": 0.35, "fcrHistory": 0.20}'::jsonb,
        'routing-lgbm', '1.2.0', v_u_a_supervisor, v_now - interval '7 days', v_u_a_admin
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 5. CRM / CONTACT 360
    -- ========================================================================
    INSERT INTO crm.contacts (tenant_id, id, external_customer_id, full_name, first_name, last_name, organization_name, preferred_locale, preferred_channel, last_interaction_at)
    VALUES
        (v_tenant_a, v_contact_a1, 'CUST-CO-1001', 'Carlos Mendoza',  'Carlos',  'Mendoza',  'Inversiones Andes', 'es-CO', 'WHATSAPP',  v_now - interval '30 minutes'),
        (v_tenant_a, v_contact_a2, 'CUST-CO-1002', 'Sofía Ramírez',   'Sofía',   'Ramírez',  NULL,                'es-CO', 'WEB_CHAT',  v_now - interval '45 minutes'),
        (v_tenant_a, v_contact_a3, 'CUST-CO-1003', 'Andrés Torres',   'Andrés',  'Torres',   'Comercial Bogotá',  'es-CO', 'TELEPHONY', v_now - interval '10 minutes')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO crm.contact_identities (tenant_id, id, contact_id, identity_type, raw_value, normalized_value, source_channel, is_primary, is_verified, verified_at)
    VALUES
        (v_tenant_a, v_cid_a1_wa, v_contact_a1, 'WHATSAPP_ID', '+57 310 555 0101', '+573105550101', 'WHATSAPP', true, true, v_now - interval '10 days')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO crm.contact_identities (tenant_id, contact_id, identity_type, raw_value, normalized_value, source_channel, is_primary, is_verified, verified_at)
    VALUES
        (v_tenant_a, v_contact_a1, 'EMAIL',       'carlos.mendoza@andes.co', 'carlos.mendoza@andes.co', 'EMAIL',     false, true,  v_now - interval '10 days'),
        (v_tenant_a, v_contact_a2, 'EMAIL',       'sofia.ramirez@mail.co',   'sofia.ramirez@mail.co',   'WEB_CHAT',  true,  true,  v_now - interval '5 days'),
        (v_tenant_a, v_contact_a3, 'PHONE_E164',  '+573155550303',           '+573155550303',           'TELEPHONY', true,  true,  v_now - interval '2 days')
    ON CONFLICT (tenant_id, contact_id, identity_type, normalized_value) DO NOTHING;

    INSERT INTO crm.contact_segments (tenant_id, contact_id, segment_code, segment_name)
    VALUES
        (v_tenant_a, v_contact_a1, 'VIP_GOLD',   'Cliente VIP Oro'),
        (v_tenant_a, v_contact_a3, 'PYME_CORP',  'Empresa PyME')
    ON CONFLICT (tenant_id, contact_id, segment_code) DO NOTHING;

    IF NOT EXISTS (SELECT 1 FROM crm.consent_records WHERE tenant_id = v_tenant_a AND contact_id = v_contact_a1) THEN
        INSERT INTO crm.consent_records (tenant_id, contact_id, consent_purpose, channel_type, status, legal_basis, policy_version, capture_source, granted_at)
        VALUES
            (v_tenant_a, v_contact_a1, 'WHATSAPP_MESSAGING', 'WHATSAPP', 'GRANTED', 'CONSENT_OPT_IN', 'v2026.1', 'WHATSAPP_ONBOARDING', v_now - interval '10 days'),
            (v_tenant_a, v_contact_a1, 'AI_INTERACTION',     'WHATSAPP', 'GRANTED', 'CONSENT_OPT_IN', 'v2026.1', 'WHATSAPP_ONBOARDING', v_now - interval '10 days'),
            (v_tenant_a, v_contact_a3, 'CALL_RECORDING',     'TELEPHONY','GRANTED', 'REGULATORY_NOTICE','v2026.1','IVR_PROMPT',          v_now - interval '10 minutes');
    END IF;

    -- ========================================================================
    -- 6. KNOWLEDGE STUDIO, CICLO DE VIDA SoD Y EMBEDDINGS PGVECTOR
    -- ========================================================================
    INSERT INTO knowledge.knowledge_categories (tenant_id, id, code, name)
    VALUES (v_tenant_a, v_kcat_a_pol, 'POL_TARJETAS', 'Políticas de Tarjetas y Reembolsos')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO knowledge.knowledge_collections (tenant_id, id, code, name, owner_user_id)
    VALUES (v_tenant_a, v_kcol_a_sop, 'COL_SOPORTE_FIN', 'Base Oficial Soporte Financiero', v_u_a_supervisor)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO knowledge.knowledge_documents (tenant_id, id, collection_id, category_id, document_code, title, document_type, owner_id, created_by)
    VALUES
        (v_tenant_a, v_kdoc_a1, v_kcol_a_sop, v_kcat_a_pol, 'DOC-POL-REEMBOLSO-01', 'Política Oficial de Reembolsos y Disputas de Tarjeta', 'POLICY',    v_u_a_supervisor, v_u_a_kb_editor),
        (v_tenant_a, v_kdoc_a2, v_kcol_a_sop, v_kcat_a_pol, 'DOC-PROC-TOKEN-02',    'Procedimiento de Activación de Token Digital',         'PROCEDURE', v_u_a_supervisor, v_u_a_kb_editor)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Versión 1 del Doc 1: creada por kb_editor, aprobada y publicada por supervisor (SoD)
    IF NOT EXISTS (SELECT 1 FROM knowledge.knowledge_document_versions WHERE tenant_id = v_tenant_a AND id = v_kver_a1) THEN
        INSERT INTO knowledge.knowledge_document_versions (
            tenant_id, id, document_id, version_number, original_file_name, original_mime_type,
            original_storage_uri, original_sha256, title, document_type, owner_id, category_id,
            allowed_roles, allowed_channels, valid_from, status, approval_status,
            content_markdown, embedding_model_version, created_by
        ) VALUES (
            v_tenant_a, v_kver_a1, v_kdoc_a1, 1, 'politica_reembolsos_2026.pdf', 'application/pdf',
            's3://andino-kb/politica_reembolsos_2026.pdf', encode(digest('politica_reembolsos_2026_v1', 'sha256'), 'hex'),
            'Política Oficial de Reembolsos y Disputas de Tarjeta', 'POLICY', v_u_a_supervisor, v_kcat_a_pol,
            ARRAY['AGENT', 'SUPERVISOR', 'AI_BOT'], ARRAY['WHATSAPP', 'WEB_CHAT', 'TELEPHONY']::channel.channel_type[],
            v_now - interval '5 days', 'DRAFT', 'SUBMITTED',
            '# Política de Reembolsos\nLos reembolsos por cobro duplicado en tarjeta se abonan en un plazo máximo de 5 días hábiles tras validar el comprobante. Para disputas por fraude el bloqueo preventivo es inmediato.',
            'text-embedding-004', v_u_a_kb_editor
        );

        UPDATE knowledge.knowledge_document_versions
        SET status = 'IN_REVIEW'
        WHERE tenant_id = v_tenant_a AND id = v_kver_a1;

        UPDATE knowledge.knowledge_document_versions
        SET status = 'APPROVED', approved_by = v_u_a_supervisor, approval_status = 'APPROVED'
        WHERE tenant_id = v_tenant_a AND id = v_kver_a1;

        UPDATE knowledge.knowledge_document_versions
        SET status = 'PUBLISHED', published_by = v_u_a_supervisor
        WHERE tenant_id = v_tenant_a AND id = v_kver_a1;
    END IF;

    -- Versión 1 del Doc 2: publicada respetando SoD
    IF NOT EXISTS (SELECT 1 FROM knowledge.knowledge_document_versions WHERE tenant_id = v_tenant_a AND id = v_kver_a2) THEN
        INSERT INTO knowledge.knowledge_document_versions (
            tenant_id, id, document_id, version_number, original_file_name, original_mime_type,
            original_storage_uri, original_sha256, title, document_type, owner_id, category_id,
            allowed_roles, allowed_channels, valid_from, status, approval_status,
            content_markdown, embedding_model_version, created_by
        ) VALUES (
            v_tenant_a, v_kver_a2, v_kdoc_a2, 1, 'guia_token_digital.md', 'text/markdown',
            's3://andino-kb/guia_token_digital.md', encode(digest('guia_token_digital_v1', 'sha256'), 'hex'),
            'Procedimiento de Activación de Token Digital', 'PROCEDURE', v_u_a_supervisor, v_kcat_a_pol,
            ARRAY['AGENT', 'SUPERVISOR', 'AI_BOT'], ARRAY['WHATSAPP', 'WEB_CHAT']::channel.channel_type[],
            v_now - interval '5 days', 'DRAFT', 'SUBMITTED',
            '# Activación de Token Digital\nIngresa a la App Móvil, selecciona Seguridad > Token Digital y valida tu identidad con biometría o código OTP enviado a tu celular registrado.',
            'text-embedding-004', v_u_a_kb_editor
        );

        UPDATE knowledge.knowledge_document_versions SET status = 'IN_REVIEW' WHERE tenant_id = v_tenant_a AND id = v_kver_a2;
        UPDATE knowledge.knowledge_document_versions SET status = 'APPROVED', approved_by = v_u_a_supervisor, approval_status = 'APPROVED' WHERE tenant_id = v_tenant_a AND id = v_kver_a2;
        UPDATE knowledge.knowledge_document_versions SET status = 'PUBLISHED', published_by = v_u_a_supervisor WHERE tenant_id = v_tenant_a AND id = v_kver_a2;
    END IF;

    -- Chunks semánticos + embeddings 1536d deterministas
    INSERT INTO knowledge.document_chunks (tenant_id, id, document_id, document_version_id, chunk_index, section_title, content_text, token_count, page_number, allowed_roles, allowed_channels)
    VALUES
        (v_tenant_a, v_kchk_a1_1, v_kdoc_a1, v_kver_a1, 0, 'Plazos de Reembolso por Cobro Duplicado',
         'Los reembolsos por cobro duplicado en tarjeta de crédito o débito se procesan y abonan en un plazo máximo de 5 días hábiles una vez validado el comprobante de transacción.',
         42, 1, ARRAY['AGENT', 'SUPERVISOR', 'AI_BOT'], ARRAY['WHATSAPP', 'WEB_CHAT', 'TELEPHONY']::channel.channel_type[]),
        (v_tenant_a, v_kchk_a1_2, v_kdoc_a1, v_kver_a1, 1, 'Disputas por Transacciones No Reconocidas',
         'Ante cualquier disputa por fraude o transacción no reconocida con tarjeta, se debe realizar bloqueo preventivo inmediato y radicar reclamo formal PQRS con plazo legal de 15 días hábiles.',
         45, 2, ARRAY['AGENT', 'SUPERVISOR', 'AI_BOT'], ARRAY['WHATSAPP', 'WEB_CHAT', 'TELEPHONY']::channel.channel_type[]),
        (v_tenant_a, v_kchk_a2_1, v_kdoc_a2, v_kver_a2, 0, 'Pasos para Activar el Token Digital',
         'Para activar el token digital ingresa a la App Móvil Banco Andino, ve al menú Seguridad, elige Token Digital y confirma mediante código OTP o validación biométrica.',
         38, 1, ARRAY['AGENT', 'SUPERVISOR', 'AI_BOT'], ARRAY['WHATSAPP', 'WEB_CHAT']::channel.channel_type[])
    ON CONFLICT (tenant_id, id) DO NOTHING;

    SELECT array_agg(CASE WHEN g = 1 THEN 0.95 WHEN g = 2 THEN 0.25 WHEN g = 3 THEN 0.05 ELSE 0.001 END)::vector(1536) INTO v_vec_refund  FROM generate_series(1, 1536) g;
    SELECT array_agg(CASE WHEN g = 1 THEN 0.70 WHEN g = 2 THEN 0.65 WHEN g = 3 THEN 0.15 ELSE 0.001 END)::vector(1536) INTO v_vec_dispute FROM generate_series(1, 1536) g;
    SELECT array_agg(CASE WHEN g = 1 THEN 0.05 WHEN g = 2 THEN 0.10 WHEN g = 3 THEN 0.96 ELSE 0.001 END)::vector(1536) INTO v_vec_token   FROM generate_series(1, 1536) g;

    INSERT INTO knowledge.document_chunk_embeddings (tenant_id, chunk_id, document_version_id, embedding_model_version, dimensions, embedding)
    VALUES
        (v_tenant_a, v_kchk_a1_1, v_kver_a1, 'text-embedding-004', 1536, v_vec_refund),
        (v_tenant_a, v_kchk_a1_2, v_kver_a1, 'text-embedding-004', 1536, v_vec_dispute),
        (v_tenant_a, v_kchk_a2_1, v_kver_a2, 'text-embedding-004', 1536, v_vec_token)
    ON CONFLICT (tenant_id, chunk_id, embedding_model_version) DO NOTHING;

    -- ========================================================================
    -- 7. AI ORCHESTRATION: PROVEEDOR, MODELOS, AGENTE Y PROMPTS
    -- ========================================================================
    INSERT INTO ai.ai_model_providers (tenant_id, id, provider_code, display_name, region, no_training_contract, zero_data_retention, credentials_secret_ref, is_approved)
    VALUES (v_tenant_a, v_prov_a, 'GOOGLE_VERTEX', 'Google Cloud Vertex AI', 'us-central1', true, true, 'sm://omnicontact/andino/vertex-sa', true)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_model_deployments (tenant_id, id, provider_id, model_name, model_version, capability_type, input_cost_per_1k_usd, output_cost_per_1k_usd, activated_by, activated_at)
    VALUES
        (v_tenant_a, v_dep_a_llm, v_prov_a, 'gemini-2.5-pro',     '2026-09', 'CHAT_LLM',  0.001250, 0.005000, v_u_a_admin, v_now - interval '10 days'),
        (v_tenant_a, v_dep_a_emb, v_prov_a, 'text-embedding-004', '004',     'EMBEDDING', 0.000025, 0.000000, v_u_a_admin, v_now - interval '10 days')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_agents (tenant_id, id, code, name, agent_type, channel_type, max_automation_level, allowed_collection_ids, created_by)
    VALUES (v_tenant_a, v_ai_agent_a, 'OMNIBOT_WA_N1', 'OmniBot Soporte WhatsApp', 'WHATSAPP_AGENT', 'WHATSAPP', 'LEVEL_A_AUTO_SEND', ARRAY[v_kcol_a_sop], v_u_a_admin)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_prompts (tenant_id, id, code, name, purpose, owner_user_id)
    VALUES (v_tenant_a, v_ai_prompt_a, 'PROMPT_WA_SUPPORT', 'Prompt Soporte Grounded', 'Atención grounded con cita obligatoria', v_u_a_supervisor)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_prompt_versions (tenant_id, id, prompt_id, version_number, system_instructions, temperature, status, created_by, approved_by, published_at)
    VALUES (
        v_tenant_a, v_ai_prompt_v1_a, v_ai_prompt_a, 1,
        'Responde únicamente con base en chunks publicados verificados. Si no hay evidencia vigente, abstente y transfiere a un asesor humano.',
        0.10, 'ACTIVE', v_u_a_kb_editor, v_u_a_supervisor, v_now - interval '5 days'
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_agent_versions (tenant_id, id, ai_agent_id, version_number, model_deployment_id, prompt_version_id, policy_version, confidence_thresholds, status, approved_by, published_at, created_by)
    VALUES (
        v_tenant_a, v_ai_ag_v1_a, v_ai_agent_a, 1, v_dep_a_llm, v_ai_prompt_v1_a, 'policy-v2.0',
        '{"minGroundedness": 0.85, "minRetrievalScore": 0.70}'::jsonb, 'ACTIVE', v_u_a_supervisor, v_now - interval '5 days', v_u_a_admin
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 8. CONVERSACIONES, MENSAJES PARTICIONADOS E INTERACCIONES IA
    -- ========================================================================
    -- Conv A1: WhatsApp contenida 100% por Bot con autoenvío citado
    INSERT INTO conversation.conversations (
        tenant_id, id, contact_id, channel_account_id, channel_type, status, priority, queue_id,
        active_ai_agent_id, detected_intent, intent_complexity, is_bot_handled, had_human_handoff,
        is_recontact, is_fcr_eligible, is_resolved_first_contact, talk_duration_sec, acw_duration_sec,
        wait_duration_sec, sla_target_sec, sla_met, started_at, first_response_at, resolved_at, closed_at, last_message_at
    ) VALUES (
        v_tenant_a, v_conv_a1, v_contact_a1, v_acc_a_wa, 'WHATSAPP', 'CLOSED', 'LOW', v_queue_a_wa,
        v_ai_agent_a, 'REFUND_POLICY_INQUIRY', 'SIMPLE', true, false,
        false, true, true, 65, 0,
        3, 45, true, v_now - interval '3 hours', v_now - interval '2 hours 59 minutes', v_now - interval '2 hours 55 minutes', v_now - interval '2 hours 54 minutes', v_now - interval '2 hours 55 minutes'
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Conv A2: Web Chat iniciada por Bot con handoff a agente humano Juliana (resuelta FCR)
    INSERT INTO conversation.conversations (
        tenant_id, id, contact_id, channel_account_id, channel_type, status, priority, queue_id,
        assigned_user_id, active_ai_agent_id, detected_intent, intent_complexity, is_bot_handled,
        had_human_handoff, is_recontact, is_fcr_eligible, is_resolved_first_contact, transfer_count,
        talk_duration_sec, hold_duration_sec, acw_duration_sec, wait_duration_sec, sla_target_sec, sla_met,
        started_at, first_response_at, queued_at, assigned_at, resolved_at, closed_at, last_message_at
    ) VALUES (
        v_tenant_a, v_conv_a2, v_contact_a2, v_acc_a_web, 'WEB_CHAT', 'CLOSED', 'MEDIUM', v_queue_a_wa,
        v_u_a_agent, v_ai_agent_a, 'TOKEN_ACTIVATION_ISSUE', 'STANDARD', true,
        true, false, true, true, 1,
        240, 15, 45, 22, 45, true,
        v_now - interval '2 hours', v_now - interval '1 hour 59 minutes', v_now - interval '1 hour 58 minutes', v_now - interval '1 hour 57 minutes', v_now - interval '1 hour 50 minutes', v_now - interval '1 hour 49 minutes', v_now - interval '1 hour 50 minutes'
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Conv A3: Telefonía EN PROGRESO con caso PQRS y work item crítico bloqueante
    INSERT INTO conversation.conversations (
        tenant_id, id, contact_id, channel_account_id, channel_type, status, priority, queue_id,
        assigned_user_id, detected_intent, intent_complexity, pqrs_type_detected, is_bot_handled,
        had_human_handoff, talk_duration_sec, wait_duration_sec, sla_target_sec, sla_met,
        started_at, first_response_at, queued_at, assigned_at, last_message_at
    ) VALUES (
        v_tenant_a, v_conv_a3, v_contact_a3, v_acc_a_tel, 'TELEPHONY', 'IN_PROGRESS', 'HIGH', v_queue_a_pqrs,
        v_u_a_agent, 'UNAUTHORIZED_CARD_CHARGE', 'CRITICAL', 'CLAIM', false,
        false, 310, 18, 30, true,
        v_now - interval '25 minutes', v_now - interval '24 minutes', v_now - interval '25 minutes', v_now - interval '24 minutes', v_now - interval '12 minutes'
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Conv A4: WhatsApp abandonada en cola
    INSERT INTO conversation.conversations (
        tenant_id, id, contact_id, channel_account_id, channel_type, status, priority, queue_id,
        detected_intent, intent_complexity, wait_duration_sec, sla_target_sec, sla_met, started_at
    ) VALUES (
        v_tenant_a, v_conv_a4, v_contact_a1, v_acc_a_wa, 'WHATSAPP', 'ABANDONED', 'LOW', v_queue_a_wa,
        'BALANCE_INQUIRY', 'SIMPLE', 190, 45, false, v_now - interval '1 hour'
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;


    -- Interacción IA #1 (autoenvío permitido tras adjuntar cita publicada y verificada)
    IF NOT EXISTS (SELECT 1 FROM ai.ai_interactions WHERE tenant_id = v_tenant_a AND id = v_ai_int_a1) THEN
        INSERT INTO ai.ai_interactions (
            tenant_id, id, conversation_id, ai_agent_id, ai_agent_version_id, model_deployment_id,
            prompt_version_id, policy_version, intent, risk_level, automation_level, proposed_action,
            is_factual_response, answer_draft, confidence_signals, groundedness_score, groundedness_passed,
            human_approval_required, auto_send_allowed, auto_sent, input_tokens, output_tokens, latency_ms, cost_estimate_usd
        ) VALUES (
            v_tenant_a, v_ai_int_a1, v_conv_a1, v_ai_agent_a, v_ai_ag_v1_a, v_dep_a_llm,
            v_ai_prompt_v1_a, 'policy-v2.0', 'REFUND_POLICY_INQUIRY', 'LOW', 'LEVEL_A_AUTO_SEND', 'AUTO_SEND',
            true,
            'De acuerdo con nuestra Política Oficial de Reembolsos, el abono por cobro duplicado en tarjeta se realiza en un máximo de 5 días hábiles tras validar el comprobante.',
            '{"retrievalTop1": 0.94, "lexicalMatch": true}'::jsonb, 0.9600, true,
            false, true, false, 620, 110, 480, 0.001325
        );

        INSERT INTO ai.ai_source_citations (
            tenant_id, ai_interaction_id, document_id, document_version_id, chunk_id,
            citation_rank, section_locator, page_or_sheet_locator, supporting_snippet,
            retrieval_score, rerank_score, grounding_verified, acl_verified
        ) VALUES (
            v_tenant_a, v_ai_int_a1, v_kdoc_a1, v_kver_a1, v_kchk_a1_1,
            1, 'Plazos de Reembolso por Cobro Duplicado', 'Página 1',
            'Los reembolsos por cobro duplicado en tarjeta de crédito o débito se procesan y abonan en un plazo máximo de 5 días hábiles...',
            0.94500, 0.97200, true, true
        );

        -- Ahora el guardrail trg_ai_autosend_guardrail permite auto_sent = true!
        UPDATE ai.ai_interactions
        SET auto_sent = true,
            final_sent_text = answer_draft
        WHERE tenant_id = v_tenant_a AND id = v_ai_int_a1;

        INSERT INTO ai.ai_policy_decisions (tenant_id, ai_interaction_id, guardrail_name, policy_version, decision, reason_codes)
        VALUES (v_tenant_a, v_ai_int_a1, 'GROUNDED_CITATION_CHECK', 'policy-v2.0', 'PASS', ARRAY['VERIFIED_PUBLISHED_CITATION']);

        INSERT INTO ai.ai_feedback (tenant_id, ai_interaction_id, submitted_by_user_id, feedback_source, rating, verdict, notes)
        VALUES (v_tenant_a, v_ai_int_a1, v_u_a_qa_lead, 'QA_ANALYST', 5, 'ACCURATE', 'Respuesta precisa y citada correctamente.');
    END IF;

    -- Interacción IA #2 (handoff seguro a humano en Conv A2)
    IF NOT EXISTS (SELECT 1 FROM ai.ai_interactions WHERE tenant_id = v_tenant_a AND id = v_ai_int_a2) THEN
        INSERT INTO ai.ai_interactions (
            tenant_id, id, conversation_id, ai_agent_id, ai_agent_version_id, model_deployment_id,
            prompt_version_id, policy_version, intent, risk_level, automation_level, proposed_action,
            is_factual_response, answer_draft, groundedness_score, groundedness_passed,
            human_approval_required, auto_send_allowed, auto_sent, input_tokens, output_tokens, latency_ms, cost_estimate_usd
        ) VALUES (
            v_tenant_a, v_ai_int_a2, v_conv_a2, v_ai_agent_a, v_ai_ag_v1_a, v_dep_a_llm,
            v_ai_prompt_v1_a, 'policy-v2.0', 'TOKEN_ACTIVATION_ISSUE', 'MEDIUM', 'LEVEL_B_ASSISTED', 'HANDOFF_HUMAN',
            true,
            'El cliente reporta fallo biométrico al activar token digital; se recomienda transferencia a asesor con verificación OTP.',
            0.8800, true, true, false, false, 780, 95, 530, 0.001450
        );
    END IF;

    -- Mensajes particionados (Tenant A y Tenant B)
    IF NOT EXISTS (SELECT 1 FROM conversation.messages WHERE tenant_id = v_tenant_a AND conversation_id = v_conv_a1) THEN
        INSERT INTO conversation.messages (tenant_id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_contact_id, body_text, sent_at, created_at)
        VALUES (v_tenant_a, v_conv_a1, v_acc_a_wa, 'WHATSAPP', 'INBOUND', 'CONTACT', v_contact_a1, 'Hola, tuve un cobro duplicado en mi tarjeta. ¿Cuánto demora el reembolso?', v_now - interval '3 hours', v_now - interval '3 hours');

        INSERT INTO conversation.messages (tenant_id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_ai_agent_id, ai_interaction_id, body_text, sent_at, created_at)
        VALUES (v_tenant_a, v_conv_a1, v_acc_a_wa, 'WHATSAPP', 'OUTBOUND', 'AI_AGENT', v_ai_agent_a, v_ai_int_a1, 'De acuerdo con nuestra Política Oficial de Reembolsos, el abono por cobro duplicado en tarjeta se realiza en un máximo de 5 días hábiles tras validar el comprobante.', v_now - interval '2 hours 59 minutes', v_now - interval '2 hours 59 minutes');
    END IF;

    IF NOT EXISTS (SELECT 1 FROM conversation.messages WHERE tenant_id = v_tenant_a AND conversation_id = v_conv_a2) THEN
        INSERT INTO conversation.messages (tenant_id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_contact_id, body_text, sent_at, created_at)
        VALUES (v_tenant_a, v_conv_a2, v_acc_a_web, 'WEB_CHAT', 'INBOUND', 'CONTACT', v_contact_a2, 'No puedo activar mi token digital porque falla la biometría.', v_now - interval '2 hours', v_now - interval '2 hours');

        INSERT INTO conversation.messages (tenant_id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_user_id, body_text, sent_at, created_at)
        VALUES (v_tenant_a, v_conv_a2, v_acc_a_web, 'WEB_CHAT', 'OUTBOUND', 'HUMAN_AGENT', v_u_a_agent, 'Hola Sofía, soy Juliana. Ya envié un código OTP alternativo a tu celular para completar la activación del token.', v_now - interval '1 hour 55 minutes', v_now - interval '1 hour 55 minutes');
    END IF;


    -- Sesión telefónica + transcripción para Conv A3
    INSERT INTO conversation.call_sessions (tenant_id, id, conversation_id, channel_account_id, provider_call_id, direction, caller_number, callee_number, call_status, recording_consent_status, talk_duration_sec, mos_score, started_at, answered_at)
    VALUES (v_tenant_a, v_call_a3, v_conv_a3, v_acc_a_tel, 'CA-TWILIO-2026-0001', 'INBOUND', '+573155550303', '+576015554400', 'CONNECTED', 'GRANTED', 310, 4.35, v_now - interval '25 minutes', v_now - interval '24 minutes')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO conversation.call_transcripts (tenant_id, id, call_session_id, conversation_id, asr_provider, asr_model_version, full_text, avg_confidence)
    VALUES (v_tenant_a, v_tr_a3, v_call_a3, v_conv_a3, 'GOOGLE_STT', 'chirp-2', 'Cliente: Aparece un cargo no reconocido en mi tarjeta corporativa, necesito bloqueo inmediato y radicar reclamo.', 0.9620)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 9. CASES / PQRS (RADICADO SECUENCIAL + SLA AUTOMÁTICO) Y WORK ITEM BLOQUEANTE
    -- ========================================================================
    INSERT INTO cases.case_categories (tenant_id, id, code, name, pqrs_type, responsible_process, default_priority, default_owner_team_id, requires_human_review)
    VALUES
        (v_tenant_a, v_ccat_a_claim, 'CAT_FRAUDE_TARJETA', 'Reclamo por Transacción No Reconocida', 'CLAIM',    'Prevención de Fraude', 'HIGH',   v_team_a_pqrs, true),
        (v_tenant_a, v_ccat_a_pet,   'CAT_CERT_SALDO',     'Petición de Certificado Tributario',    'PETITION', 'Operaciones Clientes', 'MEDIUM', v_team_a_support, false)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO cases.sla_policies (tenant_id, id, name, jurisdiction, pqrs_type, category_id, first_response_minutes, resolution_minutes, legal_reference)
    VALUES (v_tenant_a, v_sla_a_co, 'SLA SINTÉTICO Reclamos (desarrollo)', 'CO', 'CLAIM', v_ccat_a_claim, 60, 21600, 'SINTÉTICO — plazo de ejemplo sin validar por legal')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Caso 1: Reclamo con radicado automático REC-2026-000001 y SLA automático
    IF NOT EXISTS (SELECT 1 FROM cases.pqrs_cases WHERE tenant_id = v_tenant_a AND id = v_case_a1) THEN
        INSERT INTO cases.pqrs_cases (
            tenant_id, id, case_number, contact_id, origin_conversation_id, pqrs_type,
            category_id, sla_policy_id, priority, status, subject, description,
            root_cause_code, product_code, responsible_process, jurisdiction,
            assigned_team_id, assigned_user_id, created_by_user_id
        ) VALUES (
            v_tenant_a, v_case_a1, '', v_contact_a3, v_conv_a3, 'CLAIM',
            v_ccat_a_claim, v_sla_a_co, 'HIGH', 'IN_PROGRESS',
            'Cargo no reconocido en tarjeta corporativa',
            'El titular reporta cargo internacional no autorizado y solicita bloqueo y reversión.',
            'CARD_NOT_PRESENT_FRAUD', 'CORP_VISA_GOLD', 'Prevención de Fraude', 'CO',
            v_team_a_pqrs, v_u_a_agent, v_u_a_agent
        );
    END IF;

    -- Caso 2: Petición con radicado automático PET-2026-000002
    IF NOT EXISTS (SELECT 1 FROM cases.pqrs_cases WHERE tenant_id = v_tenant_a AND id = v_case_a2) THEN
        INSERT INTO cases.pqrs_cases (
            tenant_id, id, case_number, contact_id, origin_conversation_id, pqrs_type,
            category_id, priority, status, subject, description,
            responsible_process, jurisdiction, assigned_team_id, assigned_user_id, created_by_user_id
        ) VALUES (
            v_tenant_a, v_case_a2, '', v_contact_a1, v_conv_a1, 'PETITION',
            v_ccat_a_pet, 'MEDIUM', 'OPEN',
            'Solicitud de certificado de retención anual',
            'Cliente solicita envío de certificado tributario por correo verificado.',
            'Operaciones Clientes', 'CO', v_team_a_support, v_u_a_agent, v_u_a_agent
        );
    END IF;

    -- Work Item crítico/bloqueante abierto vinculado a Conv A3 (impide cerrar Conv A3 hasta resolverlo)
    INSERT INTO cases.work_items (
        tenant_id, id, source_type, conversation_id, case_id, title, description,
        process_area, priority, is_blocking_closure, status, assigned_coordinator_id, assigned_team_id, created_by_user_id
    ) VALUES (
        v_tenant_a, v_wi_a1_blocking, 'PQRS_CASE', v_conv_a3, v_case_a1,
        'Confirmar bloqueo definitivo de plástico y contracargo',
        'Requiere confirmación de Prevención de Fraude antes de cerrar la interacción.',
        'Prevención de Fraude', 'CRITICAL', true, 'IN_PROGRESS', v_u_a_supervisor, v_team_a_pqrs, v_u_a_agent
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 10. QA 100%, CALIBRACIÓN INDEPENDIENTE, SENTIMIENTO Y ALERTAS
    -- ========================================================================
    INSERT INTO qa.qa_scorecards (tenant_id, id, code, name, target_subject_type, channel_types, created_by)
    VALUES (v_tenant_a, v_sc_a, 'SC_OMNI_2026', 'Scorecard Calidad Omnicanal 2026', 'HYBRID', ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY']::channel.channel_type[], v_u_a_qa_lead)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.qa_scorecard_versions (tenant_id, id, scorecard_id, version_number, passing_score, status, created_by, calibrated_by, published_at)
    VALUES (v_tenant_a, v_sc_v1_a, v_sc_a, 1, 85.00, 'PUBLISHED', v_u_a_qa_lead, v_u_a_supervisor, v_now - interval '15 days')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.qa_criteria (tenant_id, id, scorecard_version_id, criterion_code, category, description, weight_pct, is_critical_fail, display_order)
    VALUES
        (v_tenant_a, v_crit_a1, v_sc_v1_a, 'CRIT_ID_VERIFY', 'COMPLIANCE', 'Verificación de identidad y protección PII', 40.00, true,  1),
        (v_tenant_a, v_crit_a2, v_sc_v1_a, 'CRIT_ACCURACY',  'ACCURACY',   'Exactitud de información frente a KB oficial', 40.00, false, 2),
        (v_tenant_a, v_crit_a3, v_sc_v1_a, 'CRIT_EMPATHY',   'EXPERIENCE', 'Tono empático y claridad en la resolución',   20.00, false, 3)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.qa_evaluations (tenant_id, id, conversation_id, scorecard_version_id, evaluated_subject_type, evaluated_ai_agent_id, evaluator_type, evaluation_status, total_score, passed, summary_notes)
    VALUES (v_tenant_a, v_qaeval_a1, v_conv_a1, v_sc_v1_a, 'AI_AGENT', v_ai_agent_a, 'AI_AUTOMATED', 'COMPLETED', 96.00, true, 'Evaluación automática IA: cita exacta y tono adecuado.')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.qa_evaluations (tenant_id, id, conversation_id, scorecard_version_id, evaluated_subject_type, evaluated_user_id, evaluator_type, evaluation_status, total_score, passed, summary_notes)
    VALUES (v_tenant_a, v_qaeval_a2, v_conv_a2, v_sc_v1_a, 'HUMAN_AGENT', v_u_a_agent, 'AI_AUTOMATED', 'CALIBRATED', 92.50, true, 'Asesora resolvió en primer contacto con verificación OTP.')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    IF NOT EXISTS (SELECT 1 FROM qa.qa_calibrations WHERE tenant_id = v_tenant_a AND evaluation_id = v_qaeval_a2) THEN
        INSERT INTO qa.qa_calibrations (tenant_id, evaluation_id, reviewer_user_id, is_independent_calibration, calibrated_score, score_delta, agreement_status, disagreement_notes)
        VALUES (v_tenant_a, v_qaeval_a2, v_u_a_qa_lead, true, 94.00, 1.50, 'FULL_AGREEMENT', 'Calibración independiente conforme.');
    END IF;

    IF NOT EXISTS (SELECT 1 FROM qa.sentiment_events WHERE tenant_id = v_tenant_a AND conversation_id = v_conv_a3) THEN
        INSERT INTO qa.sentiment_events (tenant_id, conversation_id, modality, sentiment_label, sentiment_score, frustration_score, urgency_score, escalation_risk_score, model_version, evidence_excerpt)
        VALUES (v_tenant_a, v_conv_a3, 'VOICE_TONE', 'NEGATIVE', -0.7400, 0.8200, 0.9100, 0.8600, 'sentiment-es-v3', 'cargo no reconocido, necesito bloqueo inmediato');

        INSERT INTO qa.alerts (tenant_id, alert_type, severity, status, conversation_id, case_id, queue_id, assigned_supervisor_id, title, reason_summary)
        VALUES (v_tenant_a, 'SENTIMENT_ESCALATION', 'HIGH', 'OPEN', v_conv_a3, v_case_a1, v_queue_a_pqrs, v_u_a_supervisor, 'Alto riesgo de escalamiento en reclamo por fraude', 'Frustración 0.82 y urgencia 0.91 detectadas en llamada activa.');
    END IF;

    -- ========================================================================
    -- 11. WFM: FORECAST MODELS, RUNS, POINTS Y ACTUALS (PARA WAPE / BIAS / MAE)
    -- ========================================================================
    INSERT INTO wfm.forecast_models (tenant_id, id, code, name, algorithm_family, target_metric, interval_minutes, is_baseline, created_by)
    VALUES
        (v_tenant_a, v_fm_a_lgbm, 'WFM_LGBM_WA_30M',  'LightGBM Demanda WhatsApp 30m', 'LIGHTGBM',       'VOLUME', 30, false, v_u_a_admin),
        (v_tenant_a, v_fm_a_base, 'WFM_NAIVE_WA_30M', 'Baseline Estacional 30m',       'SEASONAL_NAIVE', 'VOLUME', 30, true,  v_u_a_admin)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO wfm.forecast_model_versions (tenant_id, id, forecast_model_id, version_number, backtest_wape, backtest_mase, backtest_bias, beats_baseline, status, approved_by_wfm_user_id)
    VALUES
        (v_tenant_a, v_fmv_a_lgbm, v_fm_a_lgbm, 1, 0.06800, 0.74000,  0.01200, true, 'PRODUCTION', v_u_a_supervisor),
        (v_tenant_a, v_fmv_a_base, v_fm_a_base, 1, 0.14500, 1.00000, -0.03500, false,'PRODUCTION', v_u_a_supervisor)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO wfm.forecast_runs (tenant_id, id, model_version_id, channel_type, queue_id, horizon_start, horizon_end, status, triggered_by_user_id, completed_at)
    VALUES
        (v_tenant_a, v_frun_a_lgbm, v_fmv_a_lgbm, 'WHATSAPP', v_queue_a_wa, v_now - interval '2 hours', v_now, 'COMPLETED', v_u_a_supervisor, v_now - interval '3 hours'),
        (v_tenant_a, v_frun_a_base, v_fmv_a_base, 'WHATSAPP', v_queue_a_wa, v_now - interval '2 hours', v_now, 'COMPLETED', v_u_a_supervisor, v_now - interval '3 hours')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO wfm.forecast_points (tenant_id, forecast_run_id, interval_start, interval_end, predicted_volume, lower_bound_p10, upper_bound_p90, predicted_aht_sec, required_agents_net, required_agents_gross)
    VALUES
        (v_tenant_a, v_frun_a_lgbm, v_now - interval '120 minutes', v_now - interval '90 minutes', 48.00, 40.00, 56.00, 210, 6.0, 8.6),
        (v_tenant_a, v_frun_a_lgbm, v_now - interval '90 minutes',  v_now - interval '60 minutes', 62.00, 52.00, 72.00, 215, 7.5, 10.7),
        (v_tenant_a, v_frun_a_lgbm, v_now - interval '60 minutes',  v_now - interval '30 minutes', 55.00, 46.00, 64.00, 205, 6.8, 9.7),
        (v_tenant_a, v_frun_a_lgbm, v_now - interval '30 minutes',  v_now,                         40.00, 32.00, 48.00, 200, 5.0, 7.1),
        (v_tenant_a, v_frun_a_base, v_now - interval '120 minutes', v_now - interval '90 minutes', 42.00, 34.00, 50.00, 220, 5.5, 7.8),
        (v_tenant_a, v_frun_a_base, v_now - interval '90 minutes',  v_now - interval '60 minutes', 54.00, 45.00, 63.00, 220, 6.8, 9.7),
        (v_tenant_a, v_frun_a_base, v_now - interval '60 minutes',  v_now - interval '30 minutes', 49.00, 40.00, 58.00, 220, 6.1, 8.7),
        (v_tenant_a, v_frun_a_base, v_now - interval '30 minutes',  v_now,                         46.00, 38.00, 54.00, 220, 5.8, 8.3)
    ON CONFLICT (tenant_id, forecast_run_id, interval_start) DO NOTHING;

    IF NOT EXISTS (SELECT 1 FROM wfm.forecast_actuals WHERE tenant_id = v_tenant_a AND queue_id = v_queue_a_wa) THEN
        INSERT INTO wfm.forecast_actuals (tenant_id, channel_type, queue_id, interval_start, interval_end, actual_volume, actual_handled, actual_abandoned, actual_aht_sec, actual_sla_pct)
        VALUES
            (v_tenant_a, 'WHATSAPP', v_queue_a_wa, v_now - interval '120 minutes', v_now - interval '90 minutes', 50, 48, 2, 208, 88.50),
            (v_tenant_a, 'WHATSAPP', v_queue_a_wa, v_now - interval '90 minutes',  v_now - interval '60 minutes', 60, 57, 3, 212, 85.00),
            (v_tenant_a, 'WHATSAPP', v_queue_a_wa, v_now - interval '60 minutes',  v_now - interval '30 minutes', 58, 56, 2, 204, 89.20),
            (v_tenant_a, 'WHATSAPP', v_queue_a_wa, v_now - interval '30 minutes',  v_now,                         38, 37, 1, 198, 92.10);
    END IF;

    -- ========================================================================
    -- 12. AUDIT (HASH-CHAINED SHA-256), RETENTION Y LEGAL HOLD
    -- ========================================================================
    IF NOT EXISTS (SELECT 1 FROM audit.audit_events WHERE tenant_id = v_tenant_a) THEN
        INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, correlation_id)
        VALUES
            (v_tenant_a, 'USER',     v_u_a_admin,      'TENANT_ONBOARDED',       'platform.tenants', v_tenant_a::text, '{"status":"ACTIVE"}'::jsonb, 'Alta inicial tenant de pruebas', 'seed-andino-001'),
            (v_tenant_a, 'USER',     v_u_a_supervisor, 'KNOWLEDGE_PUBLISHED',    'knowledge.knowledge_document_versions', v_kver_a1::text, '{"status":"PUBLISHED","version":1}'::jsonb, 'Publicación aprobada con SoD', 'seed-andino-002'),
            (v_tenant_a, 'AI_AGENT', v_ai_agent_a,     'AI_AUTOSEND_EXECUTED',   'ai.ai_interactions', v_ai_int_a1::text, '{"auto_sent":true,"groundedness":0.96}'::jsonb, 'Respuesta grounded con cita verificada', 'seed-andino-003');
    END IF;


    -- Fase 3: plazos SINTÉTICOS de desarrollo, sin base legal ni aprobación (no inventar normas).
    -- El script 26 los marca SYNTHETIC_PENDING_LEGAL; solo una política APROBADA habilita disposición.
    INSERT INTO audit.retention_policies (tenant_id, data_category, jurisdiction, retention_days, disposition_action, legal_basis, approved_by_legal_user_id)
    VALUES
        (v_tenant_a, 'MESSAGES',     'CO', 1825, 'ARCHIVE_WORM', 'Referencia sintética de desarrollo (CO) — validar con el área legal', NULL),
        (v_tenant_a, 'AUDIT_EVENTS', 'CO', 2555, 'ARCHIVE_WORM', 'Referencia sintética de desarrollo (CO) — validar con el área legal', NULL)
    ON CONFLICT (tenant_id, data_category, jurisdiction) DO NOTHING;

    INSERT INTO audit.legal_holds (tenant_id, id, hold_code, scope_type, target_resource_id, data_category, legal_matter_ref, reason, placed_by_user_id, is_active)
    VALUES (
        v_tenant_a, v_lh_a1, 'LH-2026-FRAUDE-001', 'PQRS_CASE', v_case_a1::text, 'MESSAGES',
        'EXP-SFC-2026-8891', 'Preservación obligatoria de evidencia por reclamo de fraude en curso',
        v_u_a_admin, true
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Fase 2: el seed ya no escribe eventos en la Outbox. Los eventos nacen de acciones reales
    -- (API) y los publica el worker; un evento sembrado quedaría como pendiente sin origen real.

END
$$;

-- Banco Andino — volumen realista (antes en Acme)

DO $$
DECLARE
    v_ta          UUID := '33333333-1111-1111-1111-111111111111';
    v_tb          UUID := '22222222-2222-2222-2222-222222222222';
    v_u_admin     UUID := '33333333-0001-0001-0001-000000000001';
    v_u_sup       UUID := '33333333-0001-0001-0001-000000000002';
    v_u_agent     UUID := '33333333-0001-0001-0001-000000000003';
    v_u_kb_ed     UUID := '33333333-0001-0001-0001-000000000004';
    v_u_qa_lead   UUID := '33333333-0001-0001-0001-000000000005';
    v_u_b_agent   UUID := '22222222-0001-0001-0001-000000000002';

    v_ch_wa       UUID;
    v_ch_web      UUID;
    v_ch_tel      UUID;
    v_ch_email    UUID;
    v_ch_voicebot UUID;

    v_acc_b_wa    UUID := '22222222-0004-0001-0001-000000000001';
    v_queue_b_wa  UUID := '22222222-0005-0002-0001-000000000001';
    v_kver_a1     UUID := '33333333-0007-0004-0001-000000000001';
    v_kdoc_a1     UUID := '33333333-0007-0003-0001-000000000001';
    v_kchk_a1_1   UUID := '33333333-0007-0005-0001-000000000001';
    v_prov_a      UUID := '33333333-0008-0001-0001-000000000001';
    v_dep_a_llm   UUID := '33333333-0008-0002-0001-000000000001';
    v_ai_agent_a  UUID := '33333333-0008-0003-0001-000000000001';
    v_ai_ag_v1_a  UUID := '33333333-0008-0005-0001-000000000001';
    v_ai_pr_v1_a  UUID := '33333333-0008-0004-0001-000000000002';
    v_rpol_v1_a   UUID := '33333333-0005-0003-0001-000000000002';
    v_sc_v1_a     UUID := '33333333-0011-0002-0001-000000000001';
    v_sla_a_co    UUID := '33333333-0010-0002-0001-000000000001';
    v_ccat_a_clm  UUID := '33333333-0010-0001-0001-000000000001';
    v_team_a_sup  UUID := '33333333-0003-0001-0001-000000000001';
    v_queue_a_wa  UUID := '33333333-0005-0002-0001-000000000001';
    v_skill_a_es  UUID := '33333333-0005-0001-0001-000000000001';
    v_frun_a_lgbm UUID := '33333333-0012-0003-0001-000000000001';

    v_n           CONSTANT INT := 20;   -- filas por tabla operativa
    v_now         TIMESTAMPTZ := date_trunc('hour', now());
    v_vec_tail    REAL[] := array_fill(0.001::real, ARRAY[1532]);
    v_first_names TEXT[] := ARRAY['Carlos','Sofía','Andrés','Camila','Mateo','Valentina','Sebastián','Lucía','Diego','Mariana','Alejandro','Paula','Daniel','Isabella','Nicolás','Gabriela','Juan','Natalia','Felipe','Laura'];
    v_last_names  TEXT[] := ARRAY['Gómez','Rodríguez','Martínez','López','García','Pérez','Sánchez','Ramírez','Torres','Flores','Rivera','Castro','Vargas','Mendoza','Rojas','Herrera','Morales','Ortiz','Silva','Delgado'];
    v_intents     TEXT[] := ARRAY['REFUND_POLICY_INQUIRY','TOKEN_ACTIVATION_ISSUE','CARD_BLOCK_REQUEST','BALANCE_INQUIRY','FRAUD_CLAIM','CERTIFICATE_REQUEST','LOAN_RATE_INFO','PAYMENT_ARRANGEMENT','PASSWORD_RESET','PLAN_UPGRADE'];
    v_intent_es   TEXT[] := ARRAY['devolución por cobro duplicado','activación del token digital','bloqueo de tarjeta por pérdida','consulta de saldo y movimientos','reclamo por transacción no reconocida','certificado tributario','tasa del crédito de libre inversión','acuerdo de pago de cuota vencida','restablecimiento de clave de la app','cambio a tarjeta Platino'];
    v_cust_msgs   TEXT[] := ARRAY['Hola, me cobraron dos veces la misma compra en el supermercado, ¿me pueden devolver uno de los cobros?','No me llega el código para activar el token en la app nueva.','Perdí mi tarjeta débito esta mañana, necesito bloquearla ya.','Buenas tardes, ¿me pueden decir el saldo disponible de mi cuenta de ahorros?','Aparece una compra en línea que yo no hice, quiero hacer el reclamo.','Necesito el certificado tributario del año pasado para la declaración de renta.','¿Qué tasa tiene hoy el crédito de libre inversión a 36 meses?','Estoy atrasado con la cuota del crédito, ¿puedo hacer un acuerdo de pago?','Bloqueé la clave de la app por intentos fallidos, ¿cómo la restablezco?','Quisiera saber qué necesito para pasar mi tarjeta a Platino.'];
    v_agent_msgs  TEXT[] := ARRAY['Gracias por escribirnos. Ya validamos tu identidad y radicamos la devolución; el abono se refleja en máximo 8 días hábiles.','Te enviamos un nuevo código de activación por SMS. Recuerda que vence en 5 minutos.','Listo, tu tarjeta quedó bloqueada. Puedes solicitar la reposición en la app o en cualquier oficina.','Validamos tu identidad. El saldo disponible ya aparece actualizado en la app, sección Cuentas.','Radicamos tu reclamo y bloqueamos preventivamente la tarjeta. Te daremos respuesta en máximo 15 días hábiles.','Te enviamos el certificado tributario al correo registrado. Si no lo ves, revisa la carpeta de correo no deseado.','La tasa vigente depende de tu perfil; te comparto la simulación y el enlace para solicitarlo en línea.','Podemos ofrecerte un acuerdo a 3 cuotas sin intereses de mora. ¿Deseas que lo dejemos registrado?','Te enviamos un enlace seguro para restablecer la clave. Nunca te pediremos la clave por este medio.','Revisamos tu perfil y cumples los requisitos; la nueva tarjeta llegará en 5 días hábiles.'];
    v_lines       TEXT[] := ARRAY['Tarjetas','Créditos','Cuentas','Seguros'];
    v_line_codes  TEXT[] := ARRAY['TAR','CRE','CTA','SEG'];
    v_ch_names    TEXT[] := ARRAY['WhatsApp','Web Chat','Voz','Correo','Voicebot'];   -- mismo orden que (i % 5) de los canales
    v_ch_codes    TEXT[] := ARRAY['WA','WEB','VOZ','MAIL','VB'];
    v_topics      TEXT[] := ARRAY['Políticas','Procedimientos','Productos','Tarifas','Normativa'];
    v_topic_codes TEXT[] := ARRAY['POL','PROC','PROD','TARIF','NORM'];
    v_skill_codes TEXT[] := ARRAY['ESP_NEUTRO','INGLES_CONV','ATENCION_WA','ATENCION_VOZ','CORREO_FORMAL','TARJETAS_CRED','CREDITO_CONSUMO','CUENTAS_AHORRO','SEGUROS_ASOC','PREV_FRAUDE','GESTION_PQRS','RETENCION','COBRANZA_PREV','BANCA_EMPRESAS','BANCA_DIGITAL','HABEAS_DATA','CLIENTES_DIFICILES','VENTA_CRUZADA','TOKEN_DIGITAL','NORMATIVA_SFC'];
    v_skill_names TEXT[] := ARRAY['Español neutro','Inglés conversacional','Atención por WhatsApp','Atención telefónica','Redacción de correo formal','Tarjetas de crédito','Créditos de consumo','Cuentas de ahorro','Seguros asociados','Prevención de fraude','Gestión de PQRS','Retención de clientes','Cobranza preventiva','Banca empresas','Banca digital (app y web)','Protección de datos personales','Manejo de clientes difíciles','Venta cruzada responsable','Soporte de token digital','Normativa financiera'];
    v_cat_codes   TEXT[] := ARRAY['CAT_QUE_01','CAT_REC_01','CAT_SUG_01','CAT_FEL_01','CAT_PET_01','CAT_QUE_02','CAT_REC_02','CAT_SUG_02','CAT_FEL_02','CAT_PET_02','CAT_QUE_03','CAT_REC_03','CAT_SUG_03','CAT_FEL_03','CAT_PET_03','CAT_QUE_04','CAT_REC_04','CAT_SUG_04','CAT_FEL_04','CAT_PET_04'];
    v_cat_names   TEXT[] := ARRAY['Queja por mala atención en oficina','Reclamo por cobro no reconocido','Sugerencia sobre la app móvil','Felicitación a un asesor','Solicitud de certificado bancario','Queja por tiempo de espera en la línea','Reclamo por cuota de manejo','Sugerencia sobre horarios de atención','Felicitación por solución oportuna','Solicitud de paz y salvo','Queja por fallas de la app','Reclamo por intereses mal liquidados','Sugerencia sobre canales digitales','Felicitación por la app','Solicitud de extractos históricos','Queja por información incorrecta','Reclamo por reporte en centrales de riesgo','Sugerencia sobre productos','Felicitación por atención en oficina','Solicitud de cambio de fecha de pago'];
    v_case_desc   TEXT[] := ARRAY['El cliente solicita el documento indicado y autoriza el envío al correo registrado.','El cliente manifiesta inconformidad con la atención recibida y pide una respuesta formal.','El cliente desconoce el cargo y solicita la revisión y el reverso si procede.','El cliente propone una mejora y pide que se tenga en cuenta.','El cliente agradece la atención y destaca la gestión del equipo.'];
    v_c_first     TEXT[] := ARRAY['Andrea','Jorge','Patricia','Luis','Claudia','Ricardo','Adriana','Héctor','Mónica','Óscar','Liliana','Fernando','Diana','Javier','Carolina','Mauricio','Ángela','Hernán','Juliana','Esteban'];
    v_c_last      TEXT[] := ARRAY['Quintero','Ospina','Cárdenas','Restrepo','Salazar','Arango','Mejía','Zapata','Londoño','Cifuentes','Duarte','Benítez','Acosta','Montoya','Guerrero','Valencia','Pineda','Bermúdez','Correa','Sarmiento'];
BEGIN
    -- ========================================================================
    -- 0. COMPLETAR CATÁLOGO DE CANALES (9/9 VALORES ENUM)
    -- ========================================================================
    INSERT INTO channel.channels (channel_type, display_name, supports_realtime, supports_audio, supports_attachments, default_capabilities)
    VALUES ('OTHER', 'Canal Personalizado / Webhook Genérico', false, false, true, '{"customWebhook": true}'::jsonb)
    ON CONFLICT (channel_type) DO NOTHING;

    SELECT id INTO v_ch_wa       FROM channel.channels WHERE channel_type = 'WHATSAPP';
    SELECT id INTO v_ch_web      FROM channel.channels WHERE channel_type = 'WEB_CHAT';
    SELECT id INTO v_ch_tel      FROM channel.channels WHERE channel_type = 'TELEPHONY';
    SELECT id INTO v_ch_email    FROM channel.channels WHERE channel_type = 'EMAIL';
    SELECT id INTO v_ch_voicebot FROM channel.channels WHERE channel_type = 'VOICEBOT';

    -- ========================================================================
    -- 1. SCHEMA: platform
    -- ========================================================================

    INSERT INTO platform.tenant_settings (tenant_id, id, setting_key, setting_value, version, is_active, updated_by)
    SELECT v_ta, md5('andino-seed100-tsetting-' || t.ord)::uuid, t.k, t.v, 1, true, v_u_admin
    FROM (VALUES
        (1,  'conversation.auto_close_minutes',       '{"minutes": 30}'::jsonb),
        (2,  'conversation.idle_reminder_minutes',    '{"minutes": 10}'::jsonb),
        (3,  'business_hours.weekdays',               '{"open": "07:00", "close": "19:00", "tz": "America/Bogota"}'::jsonb),
        (4,  'business_hours.saturday',               '{"open": "08:00", "close": "13:00", "tz": "America/Bogota"}'::jsonb),
        (5,  'routing.max_wait_seconds',              '{"seconds": 180}'::jsonb),
        (6,  'routing.overflow_queue',                '{"queueCode": "Q_PQRS_REG"}'::jsonb),
        (7,  'pqrs.legal_response_business_days',     '{"days": 15, "jurisdiction": "CO"}'::jsonb),
        (8,  'pqrs.acknowledgement_template',         '{"template": "PQRS_ACUSE_RECIBO_V3"}'::jsonb),
        (9,  'qa.sampling_rate_pct',                  '{"pct": 100}'::jsonb),
        (10, 'qa.dispute_window_days',                '{"days": 5}'::jsonb),
        (11, 'security.session_idle_minutes',         '{"minutes": 30}'::jsonb),
        (12, 'security.password_min_length',          '{"length": 12}'::jsonb),
        (13, 'privacy.call_recording_notice',         '{"enabled": true, "locale": "es-CO"}'::jsonb),
        (14, 'privacy.pii_redaction_in_transcripts',  '{"enabled": true}'::jsonb),
        (15, 'ai.copilot_enabled_channels',           '{"channels": ["WHATSAPP","WEB_CHAT","TELEPHONY"]}'::jsonb),
        (16, 'ai.max_tokens_per_answer',              '{"tokens": 600}'::jsonb),
        (17, 'wfm.target_service_level',              '{"pct": 80, "seconds": 20}'::jsonb),
        (18, 'wfm.shrinkage_pct',                     '{"pct": 32}'::jsonb),
        (19, 'notifications.sla_breach_email',        '{"enabled": true, "recipients": "coordinacion-pqrs"}'::jsonb),
        (20, 'csat.survey_after_close',               '{"enabled": true, "channel": "WHATSAPP"}'::jsonb)
    ) AS t(ord, k, v)
    WHERE t.ord <= v_n
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO platform.tenant_domains (tenant_id, id, domain_name, is_primary, is_verified, verified_at)
    SELECT v_ta, md5('andino-seed100-tdomain-' || t.ord)::uuid, t.d, false, t.ok,
           CASE WHEN t.ok THEN v_now - make_interval(days => t.ord) ELSE NULL END
    FROM (VALUES
        (1, 'clientes.bancoandino.test', true), (2, 'pqrs.bancoandino.test', true), (3, 'ayuda.bancoandino.test', true),
        (4, 'empresas.bancoandino.test', true), (5, 'tarjetas.bancoandino.test', false)
    ) AS t(ord, d, ok)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO platform.subscriptions (tenant_id, id, plan_code, status, seat_limit, monthly_ai_token_quota, monthly_storage_gb_quota, starts_at)
    SELECT v_ta, md5('andino-seed100-sub-' || t.ord)::uuid, t.plan, t.st, t.seats, t.tokens, t.gb, v_now - make_interval(days => t.days_ago)
    FROM (VALUES
        (1, 'COMPLIANCE_ADDON',   'ACTIVE',  150, 100000,   500,  120),
        (2, 'VOICE_ANALYTICS',    'ACTIVE',  120, 2000000,  800,  60),
        (3, 'GROWTH_OMNI_2025',   'EXPIRED', 80,  5000000,  300,  400)
    ) AS t(ord, plan, st, seats, tokens, gb, days_ago)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO platform.feature_flags (tenant_id, id, flag_key, is_enabled, rollout_percentage, conditions, updated_by)
    SELECT v_ta, md5('andino-seed100-fflag-' || t.ord)::uuid, t.k, t.en, t.pct, t.cond, v_u_admin
    FROM (VALUES
        (1,  'copilot.next_best_action',       true,  100, '{"channel": "WHATSAPP"}'::jsonb),
        (2,  'copilot.realtime_transcription', true,  50,  '{"channel": "TELEPHONY"}'::jsonb),
        (3,  'acw.auto_summary',               true,  100, '{}'::jsonb),
        (4,  'qa.auto_scoring',                true,  100, '{}'::jsonb),
        (5,  'sentiment.live_alerts',          true,  80,  '{"channel": "TELEPHONY"}'::jsonb),
        (6,  'voicebot.pqrs_intake',           false, 0,   '{"channel": "VOICEBOT"}'::jsonb),
        (7,  'email.ai_draft_replies',         true,  30,  '{"channel": "EMAIL"}'::jsonb),
        (8,  'webchat.cobrowsing',             false, 0,   '{"channel": "WEB_CHAT"}'::jsonb),
        (9,  'wfm.intraday_reforecast',        true,  100, '{}'::jsonb),
        (10, 'training.micro_learning',        true,  60,  '{}'::jsonb)
    ) AS t(ord, k, en, pct, cond)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 2. SCHEMA: iam
    -- ========================================================================
    -- v_n personas adicionales en Banco Andino (nombres ficticios, un rol por persona)
    INSERT INTO iam.users (id, email, full_name, locale, timezone, mfa_enabled, is_active, last_login_at)
    SELECT
        md5('andino-seed100-user-a-' || i)::uuid,
        translate(lower(v_first_names[i] || '.' || v_last_names[1 + ((i * 7 + 3) % 20)]), 'áéíóúñü', 'aeiounu') || '@bancoandino.test',
        v_first_names[i] || ' ' || v_last_names[1 + ((i * 7 + 3) % 20)],
        'es-CO', 'America/Bogota', false, true, v_now - make_interval(hours => i % 48)
    FROM generate_series(1, v_n) i
    ON CONFLICT (id) DO NOTHING;


    INSERT INTO iam.user_tenant_memberships (tenant_id, id, user_id, membership_status, employee_code, job_title, abac_attributes)
    SELECT
        v_ta,
        md5('andino-seed100-memb-a-' || i)::uuid,
        md5('andino-seed100-user-a-' || i)::uuid,
        'ACTIVE',
        'BAND-' || lpad((100 + i)::text, 4, '0'),
        CASE
            WHEN i <= 13 THEN (ARRAY['Asesor Omnicanal','Asesor Senior PQRS','Especialista en Retención'])[1 + (i % 3)]
            WHEN i <= 15 THEN 'Supervisor de Operaciones'
            WHEN i = 16 THEN 'Analista de Calidad'
            WHEN i = 17 THEN 'Coordinador PQRS'
            WHEN i = 18 THEN 'Analista WFM'
            WHEN i = 19 THEN 'Especialista de Conocimiento'
            ELSE 'Asesor Bilingüe'
        END,
        jsonb_build_object('site', (ARRAY['BOGOTA','MEDELLIN','CALI'])[1 + (i % 3)], 'shift', (ARRAY['AM','PM','NIGHT'])[1 + (i % 3)])
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, user_id) DO NOTHING;


    -- Roles personalizados de ejemplo (creados como lo haría un administrador: is_system_role = false)
    INSERT INTO iam.roles (tenant_id, id, code, name, description, is_system_role)
    VALUES
        (v_ta, md5('andino-seed100-role-a-coord')::uuid, 'COORDINADOR_PQRS', 'Coordinador PQRS',
         'Coordina casos PQRS y tareas con las áreas responsables', false),
        (v_ta, md5('andino-seed100-role-a-wfm')::uuid, 'ANALISTA_WFM', 'Analista WFM',
         'Pronóstico de demanda, dimensionamiento y lectura de indicadores', false)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO iam.role_permissions (tenant_id, id, role_id, permission_id)
    SELECT v_ta, md5('andino-seed100-rperm-' || r.role_key || '-' || p.code)::uuid, md5('andino-seed100-role-a-' || r.role_key)::uuid, p.id
    FROM (VALUES
        ('coord', 'crm.contacts.read'), ('coord', 'cases.pqrs.manage'), ('coord', 'cases.work_items.decide'),
        ('coord', 'conversation.monitor'), ('coord', 'analytics.metrics.read'),
        ('wfm', 'wfm.forecast.manage'), ('wfm', 'analytics.metrics.read')
    ) AS r(role_key, perm_code)
    JOIN iam.permissions p ON p.code = r.perm_code
    ON CONFLICT (tenant_id, role_id, permission_id) DO NOTHING;

    -- Un solo rol por persona (D-4). Las cuentas SECURITY_OFFICER/AUDITOR las crea
    -- database/dev/08_seed_security_users.sql, después del script 22 que crea esos roles.
    INSERT INTO iam.user_role_assignments (tenant_id, id, user_id, role_id, granted_by, is_break_glass)
    SELECT v_ta, md5('andino-seed100-ura-' || i)::uuid, md5('andino-seed100-user-a-' || i)::uuid, r.id, v_u_admin, false
    FROM generate_series(1, v_n) i
    JOIN iam.roles r ON r.tenant_id = v_ta AND r.code = CASE
            WHEN i <= 13 THEN 'AGENT'
            WHEN i <= 15 THEN 'SUPERVISOR'
            WHEN i = 16 THEN 'QA_LEAD'
            WHEN i = 17 THEN 'COORDINADOR_PQRS'
            WHEN i = 18 THEN 'ANALISTA_WFM'
            WHEN i = 19 THEN 'KB_EDITOR'
            ELSE 'AGENT'
        END
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO iam.teams (tenant_id, id, name, code, description, supervisor_user_id)
    SELECT v_ta, md5('andino-seed100-team-a-' || t.ord)::uuid, t.name, t.code, t.descr, v_u_sup
    FROM (VALUES
        (1, 'Célula WhatsApp Bogotá',       'CEL_WA_BOG',  'Atención digital por WhatsApp, sede Bogotá'),
        (2, 'Célula Voz Medellín',          'CEL_VOZ_MED', 'Línea nacional y devoluciones de llamada, sede Medellín'),
        (3, 'Retención y Fidelización',     'RETENCION',   'Clientes en riesgo de abandono y ofertas de retención'),
        (4, 'Banca Empresas',               'BANCA_EMP',   'Atención a clientes PyME y corporativos'),
        (5, 'Turno Nocturno',               'NOCTURNO',    'Cobertura 22:00-06:00 para fraude y bloqueos')
    ) AS t(ord, name, code, descr)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO iam.team_members (tenant_id, id, team_id, user_id, team_role)
    SELECT
        v_ta,
        md5('andino-seed100-tmem-' || i)::uuid,
        md5('andino-seed100-team-a-' || (1 + ((i - 1) % 5)))::uuid,
        md5('andino-seed100-user-a-' || i)::uuid,
        CASE WHEN i IN (14, 15) THEN 'LEAD' WHEN i = 17 THEN 'COORDINATOR' ELSE 'MEMBER' END
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, team_id, user_id) DO NOTHING;

    INSERT INTO iam.sessions (tenant_id, id, user_id, refresh_token_hash, ip_address, user_agent, mfa_verified_at, expires_at)
    SELECT
        v_ta,
        md5('andino-seed100-sess-' || i)::uuid,
        md5('andino-seed100-user-a-' || i)::uuid,
        encode(digest('refresh-token-andino-' || i, 'sha256'), 'hex'),
        ('10.20.' || (i / 256) || '.' || (1 + (i % 250)))::inet,
        'OmniContact-AgentDesktop/2.4 (Linux x86_64)',
        v_now - make_interval(hours => i % 24),
        v_now + interval '7 days'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO iam.api_clients (tenant_id, id, name, client_id, client_secret_ref, allowed_scopes, rate_limit_rpm, created_by)
    SELECT v_ta, md5('andino-seed100-apicl-' || t.ord)::uuid, t.name, t.cid, 'sm://omnicontact/andino/api-client-' || t.cid, t.scopes, t.rpm, v_u_admin
    FROM (VALUES
        (1, 'Core bancario — consulta de productos', 'andino-core-bancario',  ARRAY['crm:read'], 1200),
        (2, 'Portal transaccional — radicación PQRS', 'andino-portal-pqrs',   ARRAY['cases:write','crm:read'], 600),
        (3, 'Data lake corporativo — extracción diaria', 'andino-datalake',   ARRAY['conversations:read'], 300)
    ) AS t(ord, name, cid, scopes, rpm)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO iam.service_accounts (tenant_id, id, name, code, description, role_id, key_secret_ref)
    SELECT v_ta, md5('andino-seed100-svcacc-' || t.ord)::uuid, t.name, t.code, t.descr, NULL, 'sm://omnicontact/andino/svc-' || lower(t.code)
    FROM (VALUES
        (1, 'Worker de enrutamiento',        'SVC_ROUTING',      'Asigna conversaciones según la política publicada'),
        (2, 'Worker de ingesta documental',  'SVC_KB_INGESTION', 'Extrae, divide y vectoriza documentos aprobados'),
        (3, 'Worker de notificaciones',      'SVC_NOTIFY',       'Envía acuses de recibo y alertas de vencimiento SLA')
    ) AS t(ord, name, code, descr)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 3. SCHEMA: channel (4 tablas operativas -> v_n filas c/u)
    -- ========================================================================
    INSERT INTO channel.channel_accounts (tenant_id, id, channel_id, channel_type, provider, account_name, external_account_id, address_identifier, webhook_secret_ref, status, created_by)
    SELECT
        v_ta,
        md5('andino-seed100-chacc-' || i)::uuid,
        CASE i % 5 WHEN 0 THEN v_ch_wa WHEN 1 THEN v_ch_web WHEN 2 THEN v_ch_tel WHEN 3 THEN v_ch_email ELSE v_ch_voicebot END,
        (ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY','EMAIL','VOICEBOT'])[1 + (i % 5)]::channel.channel_type,
        (ARRAY['META_CLOUD_API','OMNICONTACT_SDK','TWILIO_SIP','MS_GRAPH','GOOGLE_CCAIP'])[1 + (i % 5)],
        v_ch_names[1 + (i % 5)] || ' — ' || v_lines[1 + ((i - 1) / 5)],
        'ext_andino_ch_' || lpad(i::text, 3, '0'),
        CASE i % 5
            WHEN 0 THEN '+57300' || lpad((1000000 + i)::text, 7, '0')
            WHEN 1 THEN 'widget-' || i || '.bancoandino.test'
            WHEN 2 THEN '+57601' || lpad((5000000 + i)::text, 7, '0')
            WHEN 3 THEN 'canal' || i || '@bancoandino.test'
            ELSE 'voicebot-' || i || '@sip.bancoandino.test'
        END,
        'kms://secrets/andino/wh_' || lpad(i::text, 3, '0'),
        'ACTIVE', v_u_admin
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO channel.channel_account_secrets_refs (tenant_id, id, channel_account_id, secret_purpose, secret_manager_uri, kms_key_id, key_version)
    SELECT
        v_ta,
        md5('andino-seed100-chsec-' || i)::uuid,
        md5('andino-seed100-chacc-' || i)::uuid,
        (ARRAY['API_TOKEN','WEBHOOK_SIGNING','OAUTH_REFRESH','SIP_CREDENTIAL','SMTP_AUTH'])[1 + (i % 5)],
        'sm://omnicontact/andino/channel-secret-' || lpad(i::text, 3, '0'),
        'kms-andino-v1', 'v' || (1 + (i % 3))
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, channel_account_id, secret_purpose) DO NOTHING;

    IF (SELECT count(*) FROM channel.provider_webhook_events WHERE tenant_id = v_ta) < v_n THEN
        INSERT INTO channel.provider_webhook_events (tenant_id, id, channel_account_id, channel_type, provider, provider_event_id, event_type, signature_verified, processing_status, raw_payload_ref, normalized_envelope, correlation_id, received_at, processed_at, created_at)
        SELECT
            v_ta,
            md5('andino-seed100-wh-' || i)::uuid,
            md5('andino-seed100-chacc-' || i)::uuid,
            (ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY','EMAIL','VOICEBOT'])[1 + (i % 5)]::channel.channel_type,
            (ARRAY['META_CLOUD_API','OMNICONTACT_SDK','TWILIO_SIP','MS_GRAPH','GOOGLE_CCAIP'])[1 + (i % 5)],
            'evt_prov_' || lpad(i::text, 5, '0'),
            (ARRAY['message.received','message.delivered','call.ringing','call.completed'])[1 + (i % 4)],
            true,
            (ARRAY['PROCESSED','PROCESSED','PROCESSED','NORMALIZED','DUPLICATE'])[1 + (i % 5)],
            's3://omnicontact-raw/webhooks/2026/11/evt_' || lpad(i::text, 5, '0') || '.json',
            jsonb_build_object('seq', i, 'source', 'seed100'),
            'corr-wh-' || lpad(i::text, 4, '0'),
            v_now - make_interval(hours => (i % 240)),
            v_now - make_interval(hours => (i % 240)) + interval '2 seconds',
            v_now - make_interval(hours => (i % 240))
        FROM generate_series(1, v_n) i
        ON CONFLICT DO NOTHING;
    END IF;

    -- ========================================================================
    -- 4. SCHEMA: workforce & routing (12 tablas -> v_n filas c/u)
    -- ========================================================================
    INSERT INTO workforce.skills (tenant_id, id, code, name, category)
    SELECT
        v_ta,
        md5('andino-seed100-skill-' || i)::uuid,
        v_skill_codes[i],
        v_skill_names[i],
        (ARRAY['LANGUAGE','CHANNEL','PRODUCT','TECHNICAL','COMPLIANCE','FUNCTIONAL'])[1 + (i % 6)]
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO workforce.user_skills (tenant_id, id, user_id, skill_id, proficiency_level, is_certified)
    SELECT
        v_ta,
        md5('andino-seed100-uskill-' || i)::uuid,
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        md5('andino-seed100-skill-' || i)::uuid,
        1 + (i % 5), true
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, user_id, skill_id) DO NOTHING;

    INSERT INTO workforce.queues (tenant_id, id, code, name, channel_types, required_skill_ids, sla_target_sec, max_wait_sec, priority_weight)
    SELECT
        v_ta,
        md5('andino-seed100-queue-' || i)::uuid,
        'Q_' || v_ch_codes[1 + (i % 5)] || '_' || v_line_codes[1 + ((i - 1) / 5)],
        'Cola ' || v_ch_names[1 + (i % 5)] || ' — ' || v_lines[1 + ((i - 1) / 5)],
        ARRAY[(ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY','EMAIL','VOICEBOT'])[1 + (i % 5)]::channel.channel_type],
        ARRAY[md5('andino-seed100-skill-' || i)::uuid],
        30 + (i % 60), 300 + (i % 300), 100 + (i % 50)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO workforce.queue_members (tenant_id, id, queue_id, user_id, max_concurrent_chats, max_concurrent_emails, max_concurrent_calls, priority_rank)
    SELECT
        v_ta,
        md5('andino-seed100-qmem-' || i)::uuid,
        md5('andino-seed100-queue-' || i)::uuid,
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        2 + (i % 4), 4 + (i % 4), 1, 1 + (i % 3)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, queue_id, user_id) DO NOTHING;

    IF (SELECT count(*) FROM workforce.agent_presence_events WHERE tenant_id = v_ta) < v_n THEN
        INSERT INTO workforce.agent_presence_events (tenant_id, id, user_id, presence_state, reason_code, started_at, ended_at, duration_sec, created_at)
        SELECT
            v_ta,
            md5('andino-seed100-pres-' || i)::uuid,
            md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
            (ARRAY['AVAILABLE','BUSY','ACW','BREAK','LUNCH','TRAINING','OFFLINE'])[1 + (i % 7)],
            'SHIFT_EVENT_' || (1 + (i % 5)),
            v_now - make_interval(hours => (i % 168)),
            v_now - make_interval(hours => (i % 168)) + interval '30 minutes',
            1800,
            v_now - make_interval(hours => (i % 168))
        FROM generate_series(1, v_n) i
        ON CONFLICT DO NOTHING;
    END IF;

    INSERT INTO workforce.agent_capacity_snapshots (tenant_id, id, user_id, presence_state, active_voice_count, active_chat_count, active_email_count, max_capacity_score, used_capacity_score, is_routable, captured_at)
    SELECT
        v_ta,
        md5('andino-seed100-capsnap-' || i)::uuid,
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        (ARRAY['AVAILABLE','BUSY','ACW'])[1 + (i % 3)],
        (i % 2), (i % 3), (i % 4),
        1.00, round((0.20 + (i % 8) * 0.10)::numeric, 2), (i % 3 <> 2),
        v_now - make_interval(mins => i * 5)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO routing.routing_policies (tenant_id, id, code, name, execution_mode, created_by)
    SELECT
        v_ta,
        md5('andino-seed100-rpol-' || i)::uuid,
        'POL_' || v_ch_codes[1 + (i % 5)] || '_' || v_line_codes[1 + ((i - 1) / 5)],
        'Enrutamiento ' || v_ch_names[1 + (i % 5)] || ' — ' || v_lines[1 + ((i - 1) / 5)],
        (ARRAY['RULES_ONLY','SHADOW_ML','HYBRID_ML'])[1 + (i % 3)],
        v_u_admin
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO routing.routing_policy_versions (tenant_id, id, policy_id, version_number, status, hard_rules_config, scoring_weights, model_id, model_version, approved_by, published_at, created_by)
    SELECT
        v_ta,
        md5('andino-seed100-rpolv-' || i)::uuid,
        md5('andino-seed100-rpol-' || i)::uuid,
        1,
        (ARRAY['PUBLISHED','PUBLISHED','SHADOW','DRAFT'])[1 + (i % 4)],
        '{"requireCertifiedSkill": true}'::jsonb,
        '{"skillMatch": 0.5, "waitTime": 0.3, "fcr": 0.2}'::jsonb,
        'routing-lgbm', '1.2.' || (i % 5), v_u_sup, v_now - make_interval(days => i % 15), v_u_admin
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO routing.routing_rules (tenant_id, id, policy_version_id, rule_order, rule_name, rule_type, condition_expression, action_definition)
    SELECT
        v_ta,
        md5('andino-seed100-rrule-' || i)::uuid,
        md5('andino-seed100-rpolv-' || i)::uuid,
        i,
        'Dirigir ' || v_intent_es[1 + (i % 10)] || ' a la cola ' || v_ch_names[1 + (i % 5)] || ' — ' || v_lines[1 + ((i - 1) / 5)],
        (ARRAY['HARD_FILTER','QUEUE_SELECTOR','PRIORITY_BOOST','FALLBACK'])[1 + (i % 4)],
        jsonb_build_object('intent', v_intents[1 + (i % 10)]),
        jsonb_build_object('targetQueue', md5('andino-seed100-queue-' || i)::uuid)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 5. SCHEMA: crm (8 tablas -> v_n filas c/u)
    -- ========================================================================
    INSERT INTO crm.contacts (tenant_id, id, external_customer_id, full_name, first_name, last_name, organization_name, preferred_locale, preferred_channel, status, last_interaction_at)
    SELECT
        v_ta,
        md5('andino-seed100-contact-a-' || i)::uuid,
        'CUST-CO-' || lpad((2000 + i)::text, 5, '0'),
        v_c_first[1 + (i % 20)] || ' ' || v_c_last[1 + ((i * 7 + 2) % 20)],
        v_c_first[1 + (i % 20)],
        v_c_last[1 + ((i * 7 + 2) % 20)],
        CASE WHEN i % 3 = 0 THEN (ARRAY['Inversiones El Roble S.A.S.','Distribuidora La Sabana Ltda.','Transportes Altamira S.A.S.','Agroindustrial Los Llanos S.A.','Confecciones Aurora S.A.S.','Constructora Horizonte Azul S.A.S.','Ferretería El Progreso Ltda.'])[1 + (i % 7)] ELSE NULL END,
        'es-CO',
        (ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY','EMAIL','VOICEBOT'])[1 + (i % 5)]::channel.channel_type,
        'ACTIVE',
        v_now - make_interval(hours => (i % 360))
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;


    INSERT INTO crm.contact_identities (tenant_id, id, contact_id, identity_type, raw_value, normalized_value, source_channel, is_primary, is_verified, verified_at)
    SELECT
        v_ta,
        md5('andino-seed100-cid-a-' || i)::uuid,
        md5('andino-seed100-contact-a-' || i)::uuid,
        (ARRAY['WHATSAPP_ID','EMAIL','PHONE_E164'])[1 + (i % 3)],
        CASE i % 3 WHEN 0 THEN '+57 310 ' || lpad((2000000 + i)::text, 7, '0') WHEN 1 THEN translate(lower(v_c_first[1 + (i % 20)] || '.' || v_c_last[1 + ((i * 7 + 2) % 20)]), 'áéíóúñü', 'aeiounu') || '@mail.example.com' ELSE '+57 315 ' || lpad((3000000 + i)::text, 7, '0') END,
        CASE i % 3 WHEN 0 THEN '+57310' || lpad((2000000 + i)::text, 7, '0') WHEN 1 THEN translate(lower(v_c_first[1 + (i % 20)] || '.' || v_c_last[1 + ((i * 7 + 2) % 20)]), 'áéíóúñü', 'aeiounu') || '@mail.example.com' ELSE '+57315' || lpad((3000000 + i)::text, 7, '0') END,
        (ARRAY['WHATSAPP','EMAIL','TELEPHONY'])[1 + (i % 3)]::channel.channel_type,
        true, (i % 6 <> 0),
        CASE WHEN i % 6 <> 0 THEN v_now - make_interval(days => i % 20) ELSE NULL END
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO crm.contact_identity_verifications (tenant_id, id, contact_id, contact_identity_id, verification_method, verification_status, verified_by_user_id, verified_at)
    SELECT
        v_ta,
        md5('andino-seed100-cidver-' || i)::uuid,
        md5('andino-seed100-contact-a-' || i)::uuid,
        md5('andino-seed100-cid-a-' || i)::uuid,
        (ARRAY['OTP_WHATSAPP','OTP_SMS','OTP_EMAIL','AGENT_KBA','SSO_OIDC'])[1 + (i % 5)],
        (ARRAY['VERIFIED','VERIFIED','VERIFIED','PENDING','EXPIRED'])[1 + (i % 5)],
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        v_now - make_interval(days => i % 15)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO crm.contact_relationships (tenant_id, id, source_contact_id, target_contact_id, relationship_type, is_authorized_delegate)
    SELECT
        v_ta,
        md5('andino-seed100-crel-' || i)::uuid,
        md5('andino-seed100-contact-a-' || i)::uuid,
        md5('andino-seed100-contact-a-' || ((i % v_n) + 1))::uuid,
        (ARRAY['AUTHORIZED_DELEGATE','LEGAL_REP','FAMILY_MEMBER','CORPORATE_ADMIN'])[1 + (i % 4)],
        (i % 2 = 0)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO crm.contact_segments (tenant_id, id, contact_id, segment_code, segment_name, source)
    SELECT
        v_ta,
        md5('andino-seed100-cseg-' || i)::uuid,
        md5('andino-seed100-contact-a-' || i)::uuid,
        (ARRAY['VIP_GOLD','VIP_PLATINUM','PYME_CORP','MASIVO_DIGITAL','PRIORITARIO'])[1 + (i % 5)],
        (ARRAY['Cliente VIP Oro','Cliente VIP Platino','Empresa PyME','Masivo Digital','Atención Prioritaria'])[1 + (i % 5)],
        'CRM_SYNC'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, contact_id, segment_code) DO NOTHING;

    INSERT INTO crm.consent_records (tenant_id, id, contact_id, consent_purpose, channel_type, status, legal_basis, policy_version, capture_source, granted_at)
    SELECT
        v_ta,
        md5('andino-seed100-consent-' || i)::uuid,
        md5('andino-seed100-contact-a-' || i)::uuid,
        (ARRAY['WHATSAPP_MESSAGING','AI_INTERACTION','CALL_RECORDING','DATA_PROCESSING','EMAIL_MESSAGING'])[1 + (i % 5)],
        (ARRAY['WHATSAPP','WHATSAPP','TELEPHONY','WEB_CHAT','EMAIL'])[1 + (i % 5)]::channel.channel_type,
        (ARRAY['GRANTED','GRANTED','GRANTED','GRANTED','REVOKED'])[1 + (i % 5)],
        'CONSENT_OPT_IN', 'v2026.1', 'DIGITAL_PORTAL', v_now - make_interval(days => i % 30)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO crm.contact_preferences (tenant_id, id, contact_id, preference_key, preference_value)
    SELECT
        v_ta,
        md5('andino-seed100-cpref-' || i)::uuid,
        md5('andino-seed100-contact-a-' || i)::uuid,
        'contact.preferred_window',
        jsonb_build_object('startHour', 8 + (i % 4), 'endHour', 17 + (i % 3), 'allowAiBot', (i % 5 <> 0))
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, contact_id, preference_key) DO NOTHING;

    INSERT INTO crm.data_subject_requests (tenant_id, id, contact_id, request_type, jurisdiction, status, requested_at, due_at, assigned_officer_id)
    SELECT
        v_ta,
        md5('andino-seed100-dsr-' || i)::uuid,
        md5('andino-seed100-contact-a-' || i)::uuid,
        (ARRAY['ACCESS','RECTIFICATION','ERASURE','PORTABILITY','RESTRICTION','OBJECTION'])[1 + (i % 6)],
        'CO',
        (ARRAY['RECEIVED','IDENTITY_VERIFYING','IN_PROGRESS','COMPLETED'])[1 + (i % 4)],
        v_now - make_interval(days => i % 20),
        v_now + make_interval(days => 15 - (i % 10)),
        v_u_admin
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 6. SCHEMA: knowledge (12 tablas -> v_n filas c/u, respetando SoD)
    -- ========================================================================
    INSERT INTO knowledge.knowledge_categories (tenant_id, id, code, name, description)
    SELECT
        v_ta,
        md5('andino-seed100-kcat-' || i)::uuid,
        'KC_' || v_line_codes[1 + ((i - 1) / 5)] || '_' || v_topic_codes[1 + (i % 5)],
        v_topics[1 + (i % 5)] || ' — ' || v_lines[1 + ((i - 1) / 5)],
        'Documentación de ' || lower(v_topics[1 + (i % 5)]) || ' para la línea ' || v_lines[1 + ((i - 1) / 5)]
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO knowledge.knowledge_collections (tenant_id, id, code, name, owner_user_id)
    SELECT
        v_ta,
        md5('andino-seed100-kcol-' || i)::uuid,
        'COL_' || v_line_codes[1 + ((i - 1) / 5)] || '_' || v_topic_codes[1 + (i % 5)],
        'Base ' || v_lines[1 + ((i - 1) / 5)] || ' — ' || v_topics[1 + (i % 5)],
        v_u_sup
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO knowledge.knowledge_documents (tenant_id, id, collection_id, category_id, document_code, title, document_type, owner_id, created_by)
    SELECT
        v_ta,
        md5('andino-seed100-kdoc-' || i)::uuid,
        md5('andino-seed100-kcol-' || i)::uuid,
        md5('andino-seed100-kcat-' || i)::uuid,
        'DOC-KB-' || lpad(i::text, 4, '0'),
        (CASE WHEN i <= 10 THEN 'Procedimiento: ' ELSE 'Preguntas frecuentes: ' END) || v_intent_es[1 + (i % 10)],
        (ARRAY['FAQ','POLICY','PROCEDURE','PRODUCT_MANUAL','SCRIPT','RUNBOOK'])[1 + (i % 6)],
        v_u_sup, v_u_kb_ed
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Versiones documentales creadas por kb_editor y publicadas por supervisor (SoD)
    -- Esto además dispara automáticamente v_n eventos en knowledge.knowledge_publication_events!
    INSERT INTO knowledge.knowledge_document_versions (
        tenant_id, id, document_id, version_number, original_file_name, original_mime_type,
        original_storage_uri, original_sha256, title, document_type, owner_id, category_id,
        allowed_roles, allowed_channels, valid_from, status, approval_status,
        content_markdown, embedding_model_version, created_by
    )
    SELECT
        v_ta,
        md5('andino-seed100-kver-' || i)::uuid,
        md5('andino-seed100-kdoc-' || i)::uuid,
        1,
        'manual_kb_' || lpad(i::text, 3, '0') || '.md',
        'text/markdown',
        's3://andino-kb/manual_kb_' || lpad(i::text, 3, '0') || '.md',
        encode(digest('manual_kb_v1_' || i, 'sha256'), 'hex'),
        (CASE WHEN i <= 10 THEN 'Procedimiento: ' ELSE 'Preguntas frecuentes: ' END) || v_intent_es[1 + (i % 10)],
        (ARRAY['FAQ','POLICY','PROCEDURE','PRODUCT_MANUAL','SCRIPT','RUNBOOK'])[1 + (i % 6)],
        v_u_sup,
        md5('andino-seed100-kcat-' || i)::uuid,
        ARRAY['AGENT','SUPERVISOR','AI_BOT'],
        ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY','EMAIL']::channel.channel_type[],
        v_now - interval '10 days',
        'DRAFT', 'SUBMITTED',
        '# ' || initcap(v_intent_es[1 + (i % 10)]) || E'\nLineamiento oficial para ' || v_intent_es[1 + (i % 10)] || ' con validación de identidad, tiempos SLA y respaldo documental.',
        'text-embedding-004', v_u_kb_ed
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    UPDATE knowledge.knowledge_document_versions
    SET status = 'IN_REVIEW'
    WHERE tenant_id = v_ta AND status = 'DRAFT' AND original_file_name LIKE 'manual_kb_%';

    UPDATE knowledge.knowledge_document_versions
    SET status = 'APPROVED', approved_by = v_u_sup, approval_status = 'APPROVED'
    WHERE tenant_id = v_ta AND status = 'IN_REVIEW' AND original_file_name LIKE 'manual_kb_%';

    UPDATE knowledge.knowledge_document_versions
    SET status = 'PUBLISHED', published_by = v_u_sup
    WHERE tenant_id = v_ta AND status = 'APPROVED' AND original_file_name LIKE 'manual_kb_%';

    INSERT INTO knowledge.knowledge_document_acl (tenant_id, id, document_version_id, subject_type, subject_identifier, access_level, granted_by)
    SELECT
        v_ta,
        md5('andino-seed100-kacl-' || i)::uuid,
        md5('andino-seed100-kver-' || i)::uuid,
        'ROLE', 'AGENT', 'READ_RAG', v_u_sup
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, document_version_id, subject_type, subject_identifier, access_level) DO NOTHING;

    INSERT INTO knowledge.document_ingestion_jobs (tenant_id, id, document_version_id, stage, status, av_scan_result, parser_version, started_at, completed_at)
    SELECT
        v_ta,
        md5('andino-seed100-king-' || i)::uuid,
        md5('andino-seed100-kver-' || i)::uuid,
        'COMPLETED', 'SUCCEEDED', 'CLEAN', 'docling-2.1',
        v_now - interval '9 days', v_now - interval '9 days' + interval '45 seconds'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO knowledge.document_extraction_artifacts (tenant_id, id, document_version_id, artifact_type, storage_uri, sha256_hash)
    SELECT
        v_ta,
        md5('andino-seed100-kart-' || i)::uuid,
        md5('andino-seed100-kver-' || i)::uuid,
        (ARRAY['MARKDOWN','PAGE_JSON','PII_REPORT'])[1 + (i % 3)],
        's3://andino-kb-artifacts/doc_' || lpad(i::text, 3, '0') || '.json',
        encode(digest('artifact-' || i, 'sha256'), 'hex')
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO knowledge.document_chunks (tenant_id, id, document_id, document_version_id, chunk_index, section_title, content_text, token_count, page_number, allowed_roles, allowed_channels)
    SELECT
        v_ta,
        md5('andino-seed100-kchk-' || i)::uuid,
        md5('andino-seed100-kdoc-' || i)::uuid,
        md5('andino-seed100-kver-' || i)::uuid,
        0,
        'Pasos para ' || v_intent_es[1 + (i % 10)],
        'Lineamiento oficial para gestionar ' || v_intent_es[1 + (i % 10)] || '. Verificar titularidad, registrar trazabilidad y responder dentro del SLA vigente.',
        36 + (i % 25), 1 + (i % 5),
        ARRAY['AGENT','SUPERVISOR','AI_BOT'],
        ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY','EMAIL']::channel.channel_type[]
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO knowledge.document_chunk_embeddings (tenant_id, id, chunk_id, document_version_id, embedding_model_version, dimensions, embedding)
    SELECT
        v_ta,
        md5('andino-seed100-kemb-' || i)::uuid,
        md5('andino-seed100-kchk-' || i)::uuid,
        md5('andino-seed100-kver-' || i)::uuid,
        'text-embedding-004', 1536,
        (ARRAY[
            (0.10 + ((i % 7) * 0.05))::real,
            (0.20 + ((i % 5) * 0.10))::real,
            (0.30 + ((i % 9) * 0.06))::real,
            (0.50 + ((i % 4) * 0.10))::real
        ] || v_vec_tail)::vector(1536)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, chunk_id, embedding_model_version) DO NOTHING;

    INSERT INTO knowledge.knowledge_golden_queries (tenant_id, id, collection_id, query_text, expected_document_id, expected_chunk_ids, expected_abstention, last_eval_recall_at_k, last_eval_groundedness, last_evaluated_at, created_by)
    SELECT
        v_ta,
        md5('andino-seed100-kgold-' || i)::uuid,
        md5('andino-seed100-kcol-' || i)::uuid,
        '¿Cuál es el procedimiento para ' || v_intent_es[1 + (i % 10)] || CASE WHEN i > 10 THEN ' por canales digitales' ELSE '' END || '?',
        md5('andino-seed100-kdoc-' || i)::uuid,
        ARRAY[md5('andino-seed100-kchk-' || i)::uuid],
        false, 0.9400, 0.9500, v_now - interval '1 day', v_u_qa_lead
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 7. SCHEMA: ai (configuración base: 6 tablas -> v_n filas c/u)
    -- ========================================================================
    INSERT INTO ai.ai_model_providers (tenant_id, id, provider_code, display_name, region, no_training_contract, zero_data_retention, credentials_secret_ref, is_approved)
    SELECT
        v_ta,
        md5('andino-seed100-aiprov-' || i)::uuid,
        'VERTEX_' || (ARRAY['PROD','DR','QA','EVAL','LAB'])[1 + (i % 5)],
        'Vertex AI — ' || (ARRAY['producción','contingencia','pruebas','evaluación','laboratorio'])[1 + (i % 5)] || ' (' || (ARRAY['us-central1','us-east1','europe-west4','southamerica-east1'])[1 + (i % 4)] || ')',
        (ARRAY['us-central1','us-east1','europe-west4','southamerica-east1'])[1 + (i % 4)],
        true, true, 'sm://omnicontact/andino/ai-prov-' || lpad(i::text, 3, '0'), true
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_model_deployments (tenant_id, id, provider_id, model_name, model_version, capability_type, input_cost_per_1k_usd, output_cost_per_1k_usd, activated_by, activated_at)
    SELECT
        v_ta,
        md5('andino-seed100-aidep-' || i)::uuid,
        md5('andino-seed100-aiprov-' || i)::uuid,
        (ARRAY['gemini-2.5-pro','gemini-2.5-flash','text-embedding-004','reranker-v2','chirp-2'])[1 + (i % 5)],
        '2026-' || lpad((1 + (i % 12))::text, 2, '0') || '-r' || i,
        (ARRAY['CHAT_LLM','CHAT_LLM','EMBEDDING','RERANKER','ASR'])[1 + (i % 5)],
        0.001000, 0.004000, v_u_admin, v_now - interval '5 days'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_agents (tenant_id, id, code, name, agent_type, channel_type, max_automation_level, allowed_collection_ids, created_by)
    SELECT
        v_ta,
        md5('andino-seed100-aiag-' || i)::uuid,
        'AIA_' || (ARRAY['WA','WEB','VB','MAIL','COPILOT','QA','ACW'])[1 + (i % 7)] || '_' || v_line_codes[1 + ((i - 1) / 5)],
        (ARRAY['Asistente WhatsApp','Asistente Web Chat','Voicebot','Asistente de correo','Copiloto del asesor','Evaluador de calidad','Resumen post-llamada'])[1 + (i % 7)] || ' — ' || v_lines[1 + ((i - 1) / 5)],
        (ARRAY['WHATSAPP_AGENT','WEB_CHATBOT_AGENT','VOICEBOT_AGENT','EMAIL_AGENT','AGENT_COPILOT','QA_EVALUATOR','ACW_SUMMARIZER'])[1 + (i % 7)],
        (ARRAY['WHATSAPP','WEB_CHAT','VOICEBOT','EMAIL','WHATSAPP','TELEPHONY','WEB_CHAT'])[1 + (i % 7)]::channel.channel_type,
        (ARRAY['LEVEL_A_AUTO_SEND','LEVEL_B_ASSISTED','LEVEL_C_HUMAN_ONLY'])[1 + (i % 3)]::ai.automation_level,
        ARRAY[md5('andino-seed100-kcol-' || i)::uuid],
        v_u_admin
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_prompts (tenant_id, id, code, name, purpose, owner_user_id)
    SELECT
        v_ta,
        md5('andino-seed100-aipr-' || i)::uuid,
        'PR_' || v_ch_codes[1 + (i % 5)] || '_' || v_line_codes[1 + ((i - 1) / 5)],
        'Instrucciones ' || v_ch_names[1 + (i % 5)] || ' — ' || v_lines[1 + ((i - 1) / 5)],
        'Respuestas con citas verificables para ' || v_lines[1 + ((i - 1) / 5)] || ' en ' || v_ch_names[1 + (i % 5)],
        v_u_sup
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_prompt_versions (tenant_id, id, prompt_id, version_number, system_instructions, temperature, status, created_by, approved_by, published_at)
    SELECT
        v_ta,
        md5('andino-seed100-aiprv-' || i)::uuid,
        md5('andino-seed100-aipr-' || i)::uuid,
        1,
        'Responde estrictamente con soporte en chunks publicados. Si falta evidencia, abstente y escala a humano.',
        0.10, 'ACTIVE', v_u_kb_ed, v_u_sup, v_now - interval '4 days'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_agent_versions (tenant_id, id, ai_agent_id, version_number, model_deployment_id, prompt_version_id, policy_version, confidence_thresholds, status, approved_by, published_at, created_by)
    SELECT
        v_ta,
        md5('andino-seed100-aiagv-' || i)::uuid,
        md5('andino-seed100-aiag-' || i)::uuid,
        1,
        md5('andino-seed100-aidep-' || i)::uuid,
        md5('andino-seed100-aiprv-' || i)::uuid,
        'policy-v2.' || (i % 5),
        '{"minGroundedness": 0.85}'::jsonb,
        'ACTIVE', v_u_sup, v_now - interval '3 days', v_u_admin
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 8. SCHEMA: conversation (13 tablas -> v_n filas c/u)
    -- ========================================================================
    INSERT INTO conversation.conversations (
        tenant_id, id, contact_id, channel_account_id, channel_type, status, priority, queue_id,
        assigned_user_id, active_ai_agent_id, detected_intent, intent_complexity, is_bot_handled,
        had_human_handoff, is_recontact, is_fcr_eligible, is_resolved_first_contact,
        talk_duration_sec, hold_duration_sec, acw_duration_sec, wait_duration_sec, sla_target_sec, sla_met,
        started_at, first_response_at, queued_at, assigned_at, resolved_at, closed_at, last_message_at
    )
    SELECT
        v_ta,
        md5('andino-seed100-conv-a-' || i)::uuid,
        md5('andino-seed100-contact-a-' || i)::uuid,
        md5('andino-seed100-chacc-' || i)::uuid,
        (ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY','EMAIL','VOICEBOT'])[1 + (i % 5)]::channel.channel_type,
        (ARRAY['CLOSED','CLOSED','RESOLVED','IN_PROGRESS','ABANDONED'])[1 + (i % 5)]::conversation.conversation_status,
        (ARRAY['LOW','MEDIUM','HIGH','URGENT'])[1 + (i % 4)]::cases.priority_level,
        md5('andino-seed100-queue-' || i)::uuid,
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        CASE WHEN i % 2 = 0 THEN v_ai_agent_a ELSE NULL END,
        v_intents[1 + (i % 10)],
        (ARRAY['SIMPLE','STANDARD','COMPLEX','CRITICAL'])[1 + (i % 4)],
        (i % 2 = 0),
        (i % 4 = 0),
        (i % 10 = 0),
        true,
        (i % 5 IN (0, 1, 2)),
        90 + (i % 320), (i % 40), 25 + (i % 65), 8 + (i % 75), 45, (i % 5 <> 4),
        v_now - make_interval(hours => (i % 360)),
        v_now - make_interval(hours => (i % 360)) + interval '30 seconds',
        v_now - make_interval(hours => (i % 360)) + interval '5 seconds',
        v_now - make_interval(hours => (i % 360)) + interval '20 seconds',
        CASE WHEN i % 5 IN (0, 1, 2) THEN v_now - make_interval(hours => (i % 360)) + interval '8 minutes' ELSE NULL END,
        CASE WHEN i % 5 IN (0, 1) THEN v_now - make_interval(hours => (i % 360)) + interval '9 minutes' ELSE NULL END,
        v_now - make_interval(hours => (i % 360)) + interval '7 minutes'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;


    INSERT INTO conversation.conversation_participants (tenant_id, id, conversation_id, participant_type, contact_id, user_id, role_in_conversation)
    SELECT
        v_ta,
        md5('andino-seed100-cpart-' || i)::uuid,
        md5('andino-seed100-conv-a-' || i)::uuid,
        'HUMAN_AGENT',
        md5('andino-seed100-contact-a-' || i)::uuid,
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        'PRIMARY_AGENT'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO routing.routing_decisions (tenant_id, id, conversation_id, policy_version_id, selected_queue_id, selected_agent_id, model_id, model_version, winning_score, estimated_wait_sec, reason_codes, latency_ms)
    SELECT
        v_ta,
        md5('andino-seed100-rdec-' || i)::uuid,
        md5('andino-seed100-conv-a-' || i)::uuid,
        md5('andino-seed100-rpolv-' || i)::uuid,
        md5('andino-seed100-queue-' || i)::uuid,
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        'routing-lgbm', '1.2.0',
        round((0.75 + (i % 20) * 0.01)::numeric, 5),
        10 + (i % 50),
        ARRAY['CERTIFIED_SKILL_MATCH','LOWEST_QUEUE_WAIT'],
        18 + (i % 35)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO routing.routing_candidates (tenant_id, id, routing_decision_id, candidate_user_id, candidate_queue_id, is_eligible, predicted_score, feature_contributions)
    SELECT
        v_ta,
        md5('andino-seed100-rcand-' || i)::uuid,
        md5('andino-seed100-rdec-' || i)::uuid,
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        md5('andino-seed100-queue-' || i)::uuid,
        true, round((0.75 + (i % 20) * 0.01)::numeric, 5),
        jsonb_build_object('skillMatch', 0.45, 'waitScore', 0.35)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO routing.routing_overrides (tenant_id, id, routing_decision_id, conversation_id, override_by_user_id, new_queue_id, new_agent_id, override_reason)
    SELECT
        v_ta,
        md5('andino-seed100-rover-' || i)::uuid,
        md5('andino-seed100-rdec-' || i)::uuid,
        md5('andino-seed100-conv-a-' || i)::uuid,
        v_u_sup,
        md5('andino-seed100-queue-' || ((i % v_n) + 1))::uuid,
        md5('andino-seed100-user-a-' || ((i % v_n) + 1))::uuid,
        'Balanceo manual de carga por el supervisor'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO conversation.conversation_assignments (tenant_id, id, conversation_id, queue_id, assigned_user_id, assigned_by_user_id, routing_decision_id, assignment_source)
    SELECT
        v_ta,
        md5('andino-seed100-cassign-' || i)::uuid,
        md5('andino-seed100-conv-a-' || i)::uuid,
        md5('andino-seed100-queue-' || i)::uuid,
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        v_u_sup,
        md5('andino-seed100-rdec-' || i)::uuid,
        (ARRAY['SMART_ROUTING','BOT_HANDOFF','MANUAL_CLAIM','SUPERVISOR_ASSIGN'])[1 + (i % 4)]
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO conversation.conversation_transfers (tenant_id, id, conversation_id, from_user_id, to_user_id, to_queue_id, transfer_type, reason_code, handoff_context_summary)
    SELECT
        v_ta,
        md5('andino-seed100-ctrans-' || i)::uuid,
        md5('andino-seed100-conv-a-' || i)::uuid,
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        md5('andino-seed100-user-a-' || ((i % v_n) + 1))::uuid,
        md5('andino-seed100-queue-' || ((i % v_n) + 1))::uuid,
        (ARRAY['BOT_TO_HUMAN','WARM_TRANSFER','QUEUE_ESCALATION','SUPERVISOR_TAKEOVER'])[1 + (i % 4)],
        'SPECIALIST_REQUIRED',
        'Resumen de contexto transferido al especialista para continuar el caso'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Mensajes particionados (200 en Tenant A + 30 en Tenant B)
    IF (SELECT count(*) FROM conversation.messages WHERE tenant_id = v_ta) < v_n THEN
        INSERT INTO conversation.messages (tenant_id, id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_contact_id, body_text, sent_at, created_at)
        SELECT
            v_ta,
            md5('andino-seed100-msg-in-' || i)::uuid,
            md5('andino-seed100-conv-a-' || i)::uuid,
            md5('andino-seed100-chacc-' || i)::uuid,
            (ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY','EMAIL','VOICEBOT'])[1 + (i % 5)]::channel.channel_type,
            'INBOUND', 'CONTACT',
            md5('andino-seed100-contact-a-' || i)::uuid,
            v_cust_msgs[1 + (i % 10)],
            v_now - make_interval(hours => (i % 360)),
            v_now - make_interval(hours => (i % 360))
        FROM generate_series(1, v_n) i
        ON CONFLICT DO NOTHING;

        INSERT INTO conversation.messages (tenant_id, id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_user_id, body_text, sent_at, created_at)
        SELECT
            v_ta,
            md5('andino-seed100-msg-out-' || i)::uuid,
            md5('andino-seed100-conv-a-' || i)::uuid,
            md5('andino-seed100-chacc-' || i)::uuid,
            (ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY','EMAIL','VOICEBOT'])[1 + (i % 5)]::channel.channel_type,
            'OUTBOUND', 'HUMAN_AGENT',
            md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
            v_agent_msgs[1 + (i % 10)],
            v_now - make_interval(hours => (i % 360)) + interval '2 minutes',
            v_now - make_interval(hours => (i % 360)) + interval '2 minutes'
        FROM generate_series(1, v_n) i
        ON CONFLICT DO NOTHING;
    END IF;

    -- Adjuntos, estados de entrega y delivery attempts referenciando messages existentes
    INSERT INTO conversation.message_attachments (tenant_id, id, message_id, message_created_at, file_name, mime_type, file_size_bytes, sha256_hash, storage_uri, av_scan_status, av_scanned_at)
    SELECT
        m.tenant_id,
        md5('andino-seed100-matt-' || m.id::text)::uuid,
        m.id, m.created_at,
        'comprobante_' || row_number() OVER (ORDER BY m.id) || '.pdf',
        'application/pdf', 45200 + (row_number() OVER (ORDER BY m.id) * 120),
        encode(digest('att-' || m.id::text, 'sha256'), 'hex'),
        's3://omnicontact-media/andino/att_' || m.id::text || '.pdf',
        'CLEAN', m.created_at + interval '10 seconds'
    FROM (SELECT tenant_id, id, created_at FROM conversation.messages WHERE tenant_id = v_ta ORDER BY created_at DESC LIMIT 100) m
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO conversation.message_delivery_statuses (tenant_id, id, message_id, message_created_at, provider_message_id, status, status_at)
    SELECT
        m.tenant_id,
        md5('andino-seed100-mdel-' || m.id::text)::uuid,
        m.id, m.created_at,
        'wamid.' || left(md5(m.id::text), 16),
        'DELIVERED', m.created_at + interval '3 seconds'
    FROM (SELECT tenant_id, id, created_at FROM conversation.messages WHERE tenant_id = v_ta ORDER BY created_at DESC LIMIT 100) m
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO channel.channel_delivery_attempts (tenant_id, id, channel_account_id, conversation_id, message_id, message_created_at, attempt_number, idempotency_key, provider_message_id, http_status_code, delivery_status, latency_ms)
    SELECT
        m.tenant_id,
        md5('andino-seed100-cdel-' || m.id::text)::uuid,
        m.channel_account_id, m.conversation_id, m.id, m.created_at,
        1, 'idem-del-' || m.id::text, 'prov-' || left(md5(m.id::text), 12),
        200, 'DELIVERED', 120
    FROM (SELECT tenant_id, id, created_at, channel_account_id, conversation_id FROM conversation.messages WHERE tenant_id = v_ta ORDER BY created_at DESC LIMIT 100) m
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO conversation.call_sessions (tenant_id, id, conversation_id, channel_account_id, provider_call_id, direction, caller_number, callee_number, call_status, recording_consent_status, talk_duration_sec, mos_score, started_at, answered_at, ended_at)
    SELECT
        v_ta,
        md5('andino-seed100-call-' || i)::uuid,
        md5('andino-seed100-conv-a-' || i)::uuid,
        md5('andino-seed100-chacc-' || i)::uuid,
        'CA-TWILIO-SEED-' || lpad(i::text, 5, '0'),
        'INBOUND',
        '+57315' || lpad((4000000 + i)::text, 7, '0'),
        '+576015554400',
        'COMPLETED', 'GRANTED', 120 + (i % 240), round((3.80 + (i % 12) * 0.10)::numeric, 2),
        v_now - make_interval(hours => (i % 360)),
        v_now - make_interval(hours => (i % 360)) + interval '12 seconds',
        v_now - make_interval(hours => (i % 360)) + interval '4 minutes'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO conversation.call_recordings (tenant_id, id, call_session_id, storage_uri, sha256_hash, duration_sec, file_size_bytes, kms_key_id)
    SELECT
        v_ta,
        md5('andino-seed100-rec-' || i)::uuid,
        md5('andino-seed100-call-' || i)::uuid,
        's3://omnicontact-recordings/andino/call_' || lpad(i::text, 4, '0') || '.ogg',
        encode(digest('rec-' || i, 'sha256'), 'hex'),
        120 + (i % 240), 250000 + i * 1024, 'kms-andino-v1'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO conversation.call_transcripts (tenant_id, id, call_session_id, conversation_id, asr_provider, asr_model_version, full_text, avg_confidence)
    SELECT
        v_ta,
        md5('andino-seed100-tr-' || i)::uuid,
        md5('andino-seed100-call-' || i)::uuid,
        md5('andino-seed100-conv-a-' || i)::uuid,
        'GOOGLE_STT', 'chirp-2',
        'Cliente solicita ayuda con ' || v_intent_es[1 + (i % 10)] || '. El asesor verifica identidad y resuelve en línea.',
        round((0.91 + (i % 8) * 0.01)::numeric, 4)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO conversation.transcript_segments (tenant_id, id, call_transcript_id, segment_index, speaker_label, speaker_type, start_ms, end_ms, text_content, confidence)
    SELECT
        v_ta,
        md5('andino-seed100-tseg-' || i)::uuid,
        md5('andino-seed100-tr-' || i)::uuid,
        0, 'SPEAKER_CUSTOMER', 'CONTACT', 0, 8500,
        'Buenos días, llamo por ' || v_intent_es[1 + (i % 10)] || '.',
        0.9500
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, call_transcript_id, segment_index) DO NOTHING;

    INSERT INTO conversation.conversation_tags (tenant_id, id, conversation_id, tag_name, tag_source, added_by_user_id)
    SELECT
        v_ta,
        md5('andino-seed100-ctag-' || i)::uuid,
        md5('andino-seed100-conv-a-' || i)::uuid,
        lower(v_intents[1 + (i % 10)]),
        (ARRAY['HUMAN','AI','RULE'])[1 + (i % 3)],
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, conversation_id, tag_name) DO NOTHING;

    INSERT INTO conversation.conversation_dispositions (tenant_id, id, conversation_id, reason_code, outcome_code, notes, suggested_by_ai, confirmed_by_user_id, confirmed_at)
    SELECT
        v_ta,
        md5('andino-seed100-cdisp-' || i)::uuid,
        md5('andino-seed100-conv-a-' || i)::uuid,
        v_intents[1 + (i % 10)],
        (ARRAY['RESOLVED_FCR','ESCALATED_PQRS','CALLBACK_SCHEDULED','INFO_PROVIDED'])[1 + (i % 4)],
        'Tipificación confirmada por el asesor',
        true, md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid, v_now - make_interval(hours => (i % 240))
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Feedback sobre documentos de conocimiento (requiere conversations)
    INSERT INTO knowledge.knowledge_feedback (tenant_id, id, document_version_id, chunk_id, conversation_id, submitted_by_user_id, feedback_type, comment)
    SELECT
        v_ta,
        md5('andino-seed100-kfb-' || i)::uuid,
        md5('andino-seed100-kver-' || i)::uuid,
        md5('andino-seed100-kchk-' || i)::uuid,
        md5('andino-seed100-conv-a-' || i)::uuid,
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        (ARRAY['HELPFUL','HELPFUL','OUTDATED','MISSING_INFO'])[1 + (i % 4)],
        'El artículo ayudó a resolver la consulta sin escalar'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 9. SCHEMA: ai (ejecución, citas verificadas, evaluaciones, ACW y Copilot -> 13 tablas)
    -- ========================================================================
    INSERT INTO ai.ai_interactions (
        tenant_id, id, conversation_id, ai_agent_id, ai_agent_version_id, model_deployment_id,
        prompt_version_id, policy_version, intent, risk_level, automation_level, proposed_action,
        is_factual_response, answer_draft, confidence_signals, groundedness_score, groundedness_passed,
        abstained, human_approval_required, auto_send_allowed, auto_sent, input_tokens, output_tokens, latency_ms, cost_estimate_usd, created_at
    )
    SELECT
        v_ta,
        md5('andino-seed100-aiint-' || i)::uuid,
        md5('andino-seed100-conv-a-' || i)::uuid,
        v_ai_agent_a, v_ai_ag_v1_a, v_dep_a_llm, v_ai_pr_v1_a, 'policy-v2.0',
        v_intents[1 + (i % 10)],
        CASE WHEN i % 5 = 0 THEN 'MEDIUM'::ai.risk_level ELSE 'LOW'::ai.risk_level END,
        CASE WHEN i % 5 = 0 THEN 'LEVEL_B_ASSISTED'::ai.automation_level ELSE 'LEVEL_A_AUTO_SEND'::ai.automation_level END,
        CASE WHEN i % 5 = 0 THEN 'SUGGEST_DRAFT' ELSE 'AUTO_SEND' END,
        true,
        'De acuerdo con la política vigente sobre ' || v_intent_es[1 + (i % 10)] || ', estos son los pasos a seguir.',
        jsonb_build_object('retrievalTop1', 0.91),
        round((0.86 + (i % 13) * 0.01)::numeric, 4), true,
        false,
        (i % 5 = 0),
        (i % 5 <> 0),
        false, -- se marca auto_sent=true tras adjuntar cita publicada y verificada
        450 + (i * 4), 85 + (i % 60), 320 + (i * 5), round((0.0009 + (i % 10) * 0.0002)::numeric, 6),
        v_now - make_interval(hours => (i % 360))
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_source_citations (tenant_id, id, ai_interaction_id, document_id, document_version_id, chunk_id, citation_rank, section_locator, page_or_sheet_locator, supporting_snippet, retrieval_score, rerank_score, grounding_verified, acl_verified)
    SELECT
        v_ta,
        md5('andino-seed100-aicit-' || i)::uuid,
        md5('andino-seed100-aiint-' || i)::uuid,
        md5('andino-seed100-kdoc-' || i)::uuid,
        md5('andino-seed100-kver-' || i)::uuid,
        md5('andino-seed100-kchk-' || i)::uuid,
        1, 'Sección 1', 'Página 1',
        'Fragmento verificado del manual publicado',
        0.92000, 0.95000, true, true
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Habilitar auto_sent = true tras citas verificadas (pasa trigger trg_ai_autosend_guardrail)
    UPDATE ai.ai_interactions
    SET auto_sent = true,
        final_sent_text = answer_draft
    WHERE tenant_id = v_ta
      AND auto_send_allowed = true
      AND auto_sent = false
      AND answer_draft LIKE 'Respuesta grounded #%';

    INSERT INTO ai.ai_tool_invocations (tenant_id, id, ai_interaction_id, tool_name, tool_scope, idempotency_key, input_redacted, output_redacted, execution_status, latency_ms)
    SELECT
        v_ta,
        md5('andino-seed100-aitool-' || i)::uuid,
        md5('andino-seed100-aiint-' || i)::uuid,
        (ARRAY['crm.getContact360','kb.searchHybrid','cases.checkSla','cards.getStatus'])[1 + (i % 4)],
        'read:scoped',
        'tool-idem-' || lpad(i::text, 5, '0'),
        jsonb_build_object('seq', i),
        jsonb_build_object('ok', true),
        'SUCCEEDED', 45 + (i % 90)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_policy_decisions (tenant_id, id, ai_interaction_id, guardrail_name, policy_version, decision, reason_codes)
    SELECT
        v_ta,
        md5('andino-seed100-aipold-' || i)::uuid,
        md5('andino-seed100-aiint-' || i)::uuid,
        (ARRAY['GROUNDED_CITATION_CHECK','PII_OUTPUT_FILTER','PROMPT_INJECTION_SHIELD'])[1 + (i % 3)],
        'policy-v2.0',
        CASE WHEN i % 5 = 0 THEN 'REQUIRE_HUMAN' ELSE 'PASS' END,
        ARRAY['VERIFIED_PUBLISHED_CITATION']
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_feedback (tenant_id, id, ai_interaction_id, submitted_by_user_id, feedback_source, rating, verdict, notes)
    SELECT
        v_ta,
        md5('andino-seed100-aifb-' || i)::uuid,
        md5('andino-seed100-aiint-' || i)::uuid,
        v_u_qa_lead,
        (ARRAY['AGENT','SUPERVISOR','QA_ANALYST','CUSTOMER'])[1 + (i % 4)],
        4 + (i % 2),
        (ARRAY['ACCURATE','ACCURATE','ACCURATE','EDITED_MINOR'])[1 + (i % 4)],
        'Revisión humana de la respuesta del asistente'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_evaluation_runs (tenant_id, id, ai_agent_version_id, run_name, dataset_name, dataset_version, status, total_cases, recall_at_k, precision_at_k, mrr_score, groundedness_pass_rate, abstention_accuracy, false_autosend_rate, prompt_injection_block_rate, triggered_by_user_id, completed_at)
    SELECT
        v_ta,
        md5('andino-seed100-aierun-' || i)::uuid,
        md5('andino-seed100-aiagv-' || i)::uuid,
        'Regresión semanal ' || v_lines[1 + ((i - 1) / 5)] || ' — corrida ' || (1 + ((i - 1) % 5)),
        'golden_andino_es_co', 'v2026.' || i,
        'COMPLETED', 100, 0.9400, 0.9100, 0.9300, 0.9600, 0.9800, 0.0050, 1.0000,
        v_u_qa_lead, v_now - make_interval(hours => i)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_evaluation_results (tenant_id, id, evaluation_run_id, golden_query_id, test_case_ref, expected_outcome, actual_outcome, passed, groundedness_score, citation_correct)
    SELECT
        v_ta,
        md5('andino-seed100-aieres-' || i)::uuid,
        md5('andino-seed100-aierun-' || i)::uuid,
        md5('andino-seed100-kgold-' || i)::uuid,
        'TC-GOLDEN-' || lpad(i::text, 4, '0'),
        'AUTO_SEND_WITH_CITATION', 'AUTO_SEND_WITH_CITATION',
        (i % 20 <> 0), 0.9500, true
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_cost_records (tenant_id, id, ai_interaction_id, model_deployment_id, usage_category, input_units, output_units, unit_type, cost_usd, recorded_at)
    SELECT
        v_ta,
        md5('andino-seed100-aicost-' || i)::uuid,
        md5('andino-seed100-aiint-' || i)::uuid,
        v_dep_a_llm,
        (ARRAY['CHAT_COMPLETION','EMBEDDING','RERANK','QA_EVAL','ACW','COPILOT'])[1 + (i % 6)],
        500 + i * 5, 100 + i * 2, 'TOKENS', round((0.0010 + (i % 10) * 0.0002)::numeric, 6),
        v_now - make_interval(hours => (i % 360))
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ACW & Copilot (5 tablas en schema ai)
    INSERT INTO ai.acw_records (tenant_id, id, conversation_id, ai_interaction_id, agent_user_id, ai_draft_summary, human_final_summary, suggested_disposition, final_disposition, human_edit_distance_pct, approval_status, acw_completed_at, acw_duration_sec)
    SELECT
        v_ta,
        md5('andino-seed100-acw-' || i)::uuid,
        md5('andino-seed100-conv-a-' || i)::uuid,
        md5('andino-seed100-aiint-' || i)::uuid,
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        'Cliente consultó por ' || v_intent_es[1 + (i % 10)] || '. Se validó identidad y se entregó la información solicitada.',
        'Cliente consultó por ' || v_intent_es[1 + (i % 10)] || '. Se validó identidad y se entregó la información solicitada. Sin compromisos pendientes.',
        v_intents[1 + (i % 10)], v_intents[1 + (i % 10)],
        round((5.0 + (i % 20))::numeric, 2),
        (ARRAY['ACCEPTED','EDITED_ACCEPTED','DRAFT'])[1 + (i % 3)],
        v_now - make_interval(hours => (i % 240)),
        25 + (i % 55)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, conversation_id) DO NOTHING;

    INSERT INTO ai.acw_field_suggestions (tenant_id, id, acw_record_id, target_system, field_name, suggested_value, final_value, confidence_score, agent_action)
    SELECT
        v_ta,
        md5('andino-seed100-acwfs-' || i)::uuid,
        md5('andino-seed100-acw-' || i)::uuid,
        'CRM', 'reason_code', v_intents[1 + (i % 10)], v_intents[1 + (i % 10)],
        0.9300, (ARRAY['ACCEPTED','MODIFIED','PENDING'])[1 + (i % 3)]
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.copilot_sessions (tenant_id, id, conversation_id, agent_user_id, status, suggestions_generated, suggestions_accepted, started_at, ended_at)
    SELECT
        v_ta,
        md5('andino-seed100-cops-' || i)::uuid,
        md5('andino-seed100-conv-a-' || i)::uuid,
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        'ENDED', 4, 3,
        v_now - make_interval(hours => (i % 240)),
        v_now - make_interval(hours => (i % 240)) + interval '6 minutes'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.copilot_suggestions (tenant_id, id, copilot_session_id, ai_interaction_id, suggestion_type, title, content_text, cited_document_version_ids, confidence_score, latency_ms, agent_decision, decided_at)
    SELECT
        v_ta,
        md5('andino-seed100-copsug-' || i)::uuid,
        md5('andino-seed100-cops-' || i)::uuid,
        md5('andino-seed100-aiint-' || i)::uuid,
        (ARRAY['REPLY_DRAFT','KNOWLEDGE_CARD','NEXT_BEST_ACTION','COMPLIANCE_ALERT'])[1 + (i % 4)],
        (ARRAY['Borrador de respuesta','Artículo recomendado','Siguiente mejor acción','Alerta de cumplimiento'])[1 + (i % 4)],
        'Recuerda confirmar el código OTP y citar la política vigente para ' || v_intent_es[1 + (i % 10)],
        ARRAY[md5('andino-seed100-kver-' || i)::uuid],
        0.9200, 210 + (i % 150),
        (ARRAY['ACCEPTED','EDITED_SENT','SHOWN','DISMISSED'])[1 + (i % 4)],
        v_now - make_interval(hours => (i % 240)) + interval '1 minute'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.copilot_feedback (tenant_id, id, copilot_suggestion_id, agent_user_id, helpful, reason_code, comment)
    SELECT
        v_ta,
        md5('andino-seed100-copfb-' || i)::uuid,
        md5('andino-seed100-copsug-' || i)::uuid,
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        (i % 8 <> 0), 'TIME_SAVED', 'Sugerencia útil durante la atención'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 10. SCHEMA: cases (13 tablas -> v_n filas c/u)
    -- ========================================================================
    -- 1 secuencia por cada uno de los 100 tenants -> 100 filas en case_number_sequences
    INSERT INTO cases.case_number_sequences (tenant_id, fiscal_year, last_value)
    SELECT id, 2026, 0 FROM platform.tenants
    ON CONFLICT (tenant_id, fiscal_year) DO NOTHING;

    INSERT INTO cases.case_categories (tenant_id, id, code, name, pqrs_type, responsible_process, default_priority, default_owner_team_id)
    SELECT
        v_ta,
        md5('andino-seed100-ccat-' || i)::uuid,
        v_cat_codes[i],
        v_cat_names[i],
        (ARRAY['PETITION','COMPLAINT','CLAIM','SUGGESTION','CONGRATULATION'])[1 + (i % 5)]::cases.pqrs_type,
        (ARRAY['Operaciones Clientes','Prevención de Fraude','Facturación','Medios de Pago','Experiencia'])[1 + (i % 5)],
        (ARRAY['LOW','MEDIUM','HIGH','URGENT'])[1 + (i % 4)]::cases.priority_level,
        md5('andino-seed100-team-a-' || (1 + ((i - 1) % 5)))::uuid
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO cases.sla_policies (tenant_id, id, name, jurisdiction, pqrs_type, category_id, priority, first_response_minutes, resolution_minutes, legal_reference)
    SELECT
        v_ta,
        md5('andino-seed100-slap-' || i)::uuid,
        'SLA SINTÉTICO ' || (ARRAY['petición','queja','reclamo','sugerencia','felicitación'])[1 + (i % 5)] || ' — prioridad ' || (ARRAY['baja','media','alta','urgente'])[1 + (i % 4)],
        'CO',
        (ARRAY['PETITION','COMPLAINT','CLAIM','SUGGESTION','CONGRATULATION'])[1 + (i % 5)]::cases.pqrs_type,
        md5('andino-seed100-ccat-' || i)::uuid,
        (ARRAY['LOW','MEDIUM','HIGH','URGENT'])[1 + (i % 4)]::cases.priority_level,
        30 + (i % 90), 1440 + (i % 15) * 1440,
        'SINTÉTICO — plazo de ejemplo sin validar por legal'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO cases.escalation_policies (tenant_id, id, name, sla_policy_id, escalation_level, trigger_pct_elapsed, target_team_id, target_user_id)
    SELECT
        v_ta,
        md5('andino-seed100-escp-' || i)::uuid,
        'Escalamiento nivel ' || (1 + (i % 3)) || ' — ' || v_cat_names[i],
        md5('andino-seed100-slap-' || i)::uuid,
        1 + (i % 3), 75 + (i % 25),
        md5('andino-seed100-team-a-' || (1 + ((i - 1) % 5)))::uuid, v_u_sup
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- v_n casos PQRS (dispara automáticamente case_number, case_status_history y sla_instances!)
    IF (SELECT count(*) FROM cases.pqrs_cases WHERE tenant_id = v_ta) < v_n THEN
        INSERT INTO cases.pqrs_cases (
            tenant_id, id, case_number, contact_id, origin_conversation_id, pqrs_type,
            category_id, sla_policy_id, priority, status, subject, description,
            root_cause_code, product_code, responsible_process, jurisdiction,
            assigned_team_id, assigned_user_id, created_by_user_id, received_at
        )
        SELECT
            v_ta,
            md5('andino-seed100-case-' || i)::uuid,
            '',
            md5('andino-seed100-contact-a-' || i)::uuid,
            md5('andino-seed100-conv-a-' || i)::uuid,
            (ARRAY['PETITION','COMPLAINT','CLAIM','SUGGESTION','CONGRATULATION'])[1 + (i % 5)]::cases.pqrs_type,
            md5('andino-seed100-ccat-' || i)::uuid,
            md5('andino-seed100-slap-' || i)::uuid,
            (ARRAY['LOW','MEDIUM','HIGH','URGENT'])[1 + (i % 4)]::cases.priority_level,
            (ARRAY['OPEN','TRIAGED','IN_PROGRESS','WAITING_CUSTOMER','RESOLVED','CLOSED'])[1 + (i % 6)]::cases.case_status,
            v_cat_names[i],
            v_case_desc[1 + (i % 5)],
            'RC_' || lpad((1 + (i % 12))::text, 2, '0'),
            (ARRAY['VISA_GOLD','MC_BLACK','CUENTA_AHORROS','CREDITO_LIBRE'])[1 + (i % 4)],
            (ARRAY['Operaciones Clientes','Prevención de Fraude','Facturación','Medios de Pago'])[1 + (i % 4)],
            'CO',
            md5('andino-seed100-team-a-' || (1 + ((i - 1) % 5)))::uuid,
            md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
            v_u_agent,
            v_now - make_interval(hours => (i % 300))
        FROM generate_series(1, v_n) i
        ON CONFLICT (tenant_id, id) DO NOTHING;
    END IF;

    INSERT INTO cases.case_communications (tenant_id, id, case_id, conversation_id, channel_type, direction, subject, body_text, sent_by_user_id)
    SELECT
        v_ta,
        md5('andino-seed100-ccomm-' || i)::uuid,
        md5('andino-seed100-case-' || i)::uuid,
        md5('andino-seed100-conv-a-' || i)::uuid,
        (ARRAY['EMAIL','WHATSAPP','TELEPHONY'])[1 + (i % 3)]::channel.channel_type,
        'OUTBOUND',
        'Actualización de su radicado',
        'Estimado cliente: confirmamos la recepción de su solicitud y le informaremos el resultado dentro del plazo legal.',
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO cases.case_attachments (tenant_id, id, case_id, file_name, mime_type, file_size_bytes, sha256_hash, storage_uri, av_scan_status, uploaded_by_user_id)
    SELECT
        v_ta,
        md5('andino-seed100-catt-' || i)::uuid,
        md5('andino-seed100-case-' || i)::uuid,
        'soporte_pqrs_' || lpad(i::text, 3, '0') || '.pdf',
        'application/pdf', 64000 + i * 250,
        encode(digest('case-att-' || i, 'sha256'), 'hex'),
        's3://omnicontact-cases/andino/soporte_' || lpad(i::text, 3, '0') || '.pdf',
        'CLEAN', md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO cases.work_items (tenant_id, id, source_type, conversation_id, case_id, title, description, process_area, priority, is_blocking_closure, status, assigned_coordinator_id, assigned_team_id, created_by_user_id)
    SELECT
        v_ta,
        md5('andino-seed100-wi-' || i)::uuid,
        'PQRS_CASE',
        md5('andino-seed100-conv-a-' || i)::uuid,
        md5('andino-seed100-case-' || i)::uuid,
        (ARRAY['Confirmar bloqueo preventivo y analizar la transacción','Solicitar reverso del cobro duplicado','Actualizar datos del cliente en el core bancario','Revisar falla reportada en la app móvil'])[1 + (i % 4)],
        'Requerido para dar respuesta de fondo al caso PQRS asociado.',
        (ARRAY['Prevención de Fraude','Facturación','Operaciones Clientes','Tecnología'])[1 + (i % 4)],
        (ARRAY['LOW','MEDIUM','HIGH'])[1 + (i % 3)]::cases.priority_level,
        false,
        (ARRAY['OPEN','ASSIGNED','IN_PROGRESS','RESOLVED','CLOSED'])[1 + (i % 5)]::cases.work_item_status,
        v_u_sup, md5('andino-seed100-team-a-' || (1 + ((i - 1) % 5)))::uuid, md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO cases.work_item_assignments (tenant_id, id, work_item_id, assigned_to_user_id, assigned_by_user_id, reason)
    SELECT
        v_ta,
        md5('andino-seed100-wia-' || i)::uuid,
        md5('andino-seed100-wi-' || i)::uuid,
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        v_u_sup, 'Asignado al analista del área responsable'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO cases.work_item_comments (tenant_id, id, work_item_id, author_user_id, is_internal, body_text)
    SELECT
        v_ta,
        md5('andino-seed100-wic-' || i)::uuid,
        md5('andino-seed100-wi-' || i)::uuid,
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        true, 'Se solicitó el soporte al área; pendiente de respuesta.'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO cases.work_item_decisions (tenant_id, id, work_item_id, decision_type, decision_summary, action_plan, decided_by_user_id)
    SELECT
        v_ta,
        md5('andino-seed100-wid-' || i)::uuid,
        md5('andino-seed100-wi-' || i)::uuid,
        (ARRAY['APPROVED','ACTION_PLAN','ESCALATED','CLOSED'])[1 + (i % 4)],
        (ARRAY['Se aprueba el reverso','Plan de acción acordado con el área','Escalado al jefe de proceso','Cerrado con respuesta de fondo'])[1 + (i % 4)],
        jsonb_build_object('etaHours', 24, 'owner', 'backoffice'),
        v_u_sup
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 11. SCHEMA: qa (10 tablas -> v_n filas c/u)
    -- ========================================================================
    INSERT INTO qa.qa_scorecards (tenant_id, id, code, name, target_subject_type, channel_types, created_by)
    SELECT
        v_ta,
        md5('andino-seed100-sc-' || i)::uuid,
        'SC_' || v_ch_codes[1 + (i % 5)] || '_' || v_line_codes[1 + ((i - 1) / 5)],
        'Calidad ' || v_ch_names[1 + (i % 5)] || ' — ' || v_lines[1 + ((i - 1) / 5)],
        (ARRAY['HUMAN_AGENT','AI_AGENT','HYBRID'])[1 + (i % 3)],
        ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY']::channel.channel_type[],
        v_u_qa_lead
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.qa_scorecard_versions (tenant_id, id, scorecard_id, version_number, passing_score, status, created_by, calibrated_by, published_at)
    SELECT
        v_ta,
        md5('andino-seed100-scv-' || i)::uuid,
        md5('andino-seed100-sc-' || i)::uuid,
        1, 85.00, 'PUBLISHED', v_u_qa_lead, v_u_sup, v_now - interval '10 days'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.qa_criteria (tenant_id, id, scorecard_version_id, criterion_code, category, description, weight_pct, is_critical_fail, display_order)
    SELECT
        v_ta,
        md5('andino-seed100-crit-' || i)::uuid,
        md5('andino-seed100-scv-' || i)::uuid,
        (ARRAY['VALIDA_IDENTIDAD','INFO_CORRECTA','EMPATIA','CIERRE_PROTOCOLO'])[1 + (i % 4)],
        (ARRAY['COMPLIANCE','ACCURACY','EXPERIENCE','PROCESS'])[1 + (i % 4)],
        (ARRAY['Valida la identidad del cliente antes de dar información','Brinda información correcta y completa','Muestra empatía y usa lenguaje claro','Cierra con el protocolo y confirma la solución'])[1 + (i % 4)],
        25.00, (i % 4 = 0), 1
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.qa_evaluations (tenant_id, id, conversation_id, scorecard_version_id, evaluated_subject_type, evaluated_user_id, evaluated_ai_agent_id, evaluator_type, evaluation_status, total_score, passed, critical_fail_triggered, summary_notes, evaluated_at)
    SELECT
        v_ta,
        md5('andino-seed100-qaeval-' || i)::uuid,
        md5('andino-seed100-conv-a-' || i)::uuid,
        md5('andino-seed100-scv-' || i)::uuid,
        CASE WHEN i % 3 = 0 THEN 'AI_AGENT' ELSE 'HUMAN_AGENT' END,
        CASE WHEN i % 3 = 0 THEN NULL ELSE md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid END,
        CASE WHEN i % 3 = 0 THEN v_ai_agent_a ELSE NULL END,
        'AI_AUTOMATED',
        (ARRAY['COMPLETED','COMPLETED','CALIBRATED','DISPUTED'])[1 + (i % 4)],
        round((78.0 + (i % 22))::numeric, 2),
        ((78 + (i % 22)) >= 85),
        (i % 25 = 0),
        'Evaluación automática (muestreo del 100 %)',
        v_now - make_interval(hours => (i % 240))
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.qa_evaluation_items (tenant_id, id, evaluation_id, criterion_id, score_awarded, max_score, passed, critical_failed, evidence_excerpt, rationale)
    SELECT
        v_ta,
        md5('andino-seed100-qaitem-' || i)::uuid,
        md5('andino-seed100-qaeval-' || i)::uuid,
        md5('andino-seed100-crit-' || i)::uuid,
        round((20.0 + (i % 6))::numeric, 2), 25.00, true, false,
        'El asesor validó la identidad con OTP antes de entregar información.',
        'Cumple con la rúbrica oficial.'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, evaluation_id, criterion_id) DO NOTHING;

    INSERT INTO qa.qa_calibrations (tenant_id, id, evaluation_id, reviewer_user_id, is_independent_calibration, calibrated_score, score_delta, agreement_status, disagreement_notes)
    SELECT
        v_ta,
        md5('andino-seed100-qacal-' || i)::uuid,
        md5('andino-seed100-qaeval-' || i)::uuid,
        v_u_qa_lead, true,
        round((80.0 + (i % 20))::numeric, 2),
        round(((i % 5) - 2)::numeric, 2),
        (ARRAY['FULL_AGREEMENT','FULL_AGREEMENT','MINOR_VARIANCE'])[1 + (i % 3)],
        'Calibración independiente del líder de calidad'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.qa_disputes (tenant_id, id, evaluation_id, raised_by_user_id, reason, status, reviewed_by_user_id, resolution_notes)
    SELECT
        v_ta,
        md5('andino-seed100-qadisp-' || i)::uuid,
        md5('andino-seed100-qaeval-' || i)::uuid,
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        'Solicito revisar el puntaje de empatía: el cliente agradeció la atención al final.',
        (ARRAY['OPEN','UNDER_REVIEW','UPHELD','PARTIALLY_ADJUSTED','REJECTED'])[1 + (i % 5)],
        v_u_qa_lead,
        'Revisado por el comité de calidad'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.sentiment_events (tenant_id, id, conversation_id, modality, sentiment_label, sentiment_score, frustration_score, urgency_score, escalation_risk_score, model_version, evidence_excerpt, detected_at)
    SELECT
        v_ta,
        md5('andino-seed100-sent-' || i)::uuid,
        md5('andino-seed100-conv-a-' || i)::uuid,
        (ARRAY['TEXT','VOICE_TONE','MULTIMODAL'])[1 + (i % 3)],
        (ARRAY['POSITIVE','NEUTRAL','NEGATIVE','VERY_NEGATIVE','VERY_POSITIVE'])[1 + (i % 5)],
        round(((i % 20 - 10) * 0.08)::numeric, 4),
        round(((i % 10) * 0.09)::numeric, 4),
        round(((i % 10) * 0.09)::numeric, 4),
        round(((i % 10) * 0.08)::numeric, 4),
        'sentiment-es-v3', (ARRAY['Gracias, muy amable','Quisiera confirmar el estado de mi solicitud','No puedo creer que sigan cobrándome','Ya es la tercera vez que llamo por esto y nadie me soluciona','Excelente servicio, quedé muy satisfecho'])[1 + (i % 5)],
        v_now - make_interval(hours => (i % 240))
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.alerts (tenant_id, id, alert_type, severity, status, conversation_id, case_id, queue_id, assigned_supervisor_id, title, reason_summary)
    SELECT
        v_ta,
        md5('andino-seed100-alert-' || i)::uuid,
        (ARRAY['SENTIMENT_ESCALATION','SLA_WARNING','QA_CRITICAL_FAIL','AI_ABSTENTION_SPIKE','QUEUE_OVERFLOW'])[1 + (i % 5)],
        (ARRAY['LOW','MEDIUM','HIGH','CRITICAL'])[1 + (i % 4)]::qa.alert_severity,
        (ARRAY['OPEN','ACKNOWLEDGED','IN_PROGRESS','RESOLVED'])[1 + (i % 4)],
        md5('andino-seed100-conv-a-' || i)::uuid,
        md5('andino-seed100-case-' || i)::uuid,
        md5('andino-seed100-queue-' || i)::uuid,
        v_u_sup,
        (ARRAY['Cliente con alta frustración','Caso próximo a vencer SLA','Falla crítica en evaluación de calidad','Aumento de abstenciones del asistente IA','Desborde de cola'])[1 + (i % 5)],
        (ARRAY['El análisis de sentimiento detectó riesgo de escalamiento','Se consumió más del 80 % del plazo de respuesta','No se validó la identidad antes de entregar información','El asistente se abstuvo en más del 30 % de las consultas de la última hora','El tiempo de espera supera el umbral configurado'])[1 + (i % 5)]
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.alert_acknowledgements (tenant_id, id, alert_id, user_id, action_taken, notes)
    SELECT
        v_ta,
        md5('andino-seed100-aack-' || i)::uuid,
        md5('andino-seed100-alert-' || i)::uuid,
        v_u_sup,
        (ARRAY['ACKNOWLEDGED','INTERVENED','REASSIGNED','RESOLVED'])[1 + (i % 4)],
        'El supervisor intervino y documentó la acción'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 12. SCHEMA: training (6 tablas -> v_n filas c/u)
    -- ========================================================================
    INSERT INTO training.competencies (tenant_id, id, code, name, category, linked_skill_id)
    SELECT
        v_ta,
        md5('andino-seed100-comp-' || i)::uuid,
        'COMP_' || v_skill_codes[i],
        v_skill_names[i],
        (ARRAY['COMMUNICATION','COMPLIANCE','PRODUCT','SYSTEMS','NEGOTIATION'])[1 + (i % 5)],
        md5('andino-seed100-skill-' || i)::uuid
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO training.training_modules (tenant_id, id, competency_id, code, title, module_type, estimated_duration_min, content_uri, linked_document_id, created_by)
    SELECT
        v_ta,
        md5('andino-seed100-tmod-' || i)::uuid,
        md5('andino-seed100-comp-' || i)::uuid,
        'MOD_' || v_skill_codes[i],
        (ARRAY['Microcurso: ','Lectura: ','Simulación: ','Evaluación: ','Laboratorio: ','Guía de coaching: '])[1 + (i % 6)] || v_skill_names[i],
        (ARRAY['MICROLEARNING','READING','SIMULATION','QUIZ','PRACTICE_LAB','COACHING_GUIDE'])[1 + (i % 6)],
        10 + (i % 35),
        'https://lms.bancoandino.test/modules/' || lpad(i::text, 3, '0'),
        md5('andino-seed100-kdoc-' || i)::uuid, v_u_qa_lead
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO training.training_recommendations (tenant_id, id, user_id, competency_id, training_module_id, trigger_source, evidence_evaluation_ids, rationale, baseline_metric_value, post_training_metric_value, status, reviewed_by_user_id)
    SELECT
        v_ta,
        md5('andino-seed100-trec-' || i)::uuid,
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        md5('andino-seed100-comp-' || i)::uuid,
        md5('andino-seed100-tmod-' || i)::uuid,
        (ARRAY['QA_GAP','FCR_GAP','REOPEN_PATTERN','SUPERVISOR_FEEDBACK','POLICY_UPDATE'])[1 + (i % 5)],
        ARRAY[md5('andino-seed100-qaeval-' || i)::uuid],
        'Brecha detectada en evaluaciones de calidad recientes',
        81.5000, 91.2000,
        (ARRAY['RECOMMENDED','APPROVED_BY_TRAINER','ASSIGNED','COMPLETED'])[1 + (i % 4)],
        v_u_qa_lead
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO training.training_assignments (tenant_id, id, recommendation_id, user_id, training_module_id, assigned_by_user_id, due_at, status)
    SELECT
        v_ta,
        md5('andino-seed100-tass-' || i)::uuid,
        md5('andino-seed100-trec-' || i)::uuid,
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        md5('andino-seed100-tmod-' || i)::uuid,
        v_u_sup,
        v_now + make_interval(days => 7 + (i % 14)),
        (ARRAY['ASSIGNED','IN_PROGRESS','COMPLETED'])[1 + (i % 3)]
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO training.training_progress (tenant_id, id, assignment_id, user_id, progress_pct, assessment_score, attempts_count, time_spent_sec)
    SELECT
        v_ta,
        md5('andino-seed100-tprog-' || i)::uuid,
        md5('andino-seed100-tass-' || i)::uuid,
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        CASE i % 3 WHEN 2 THEN 100.00 WHEN 1 THEN 55.00 ELSE 15.00 END,
        CASE WHEN i % 3 = 2 THEN round((84.0 + (i % 16))::numeric, 2) ELSE NULL END,
        1 + (i % 2), 300 + (i * 15)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, assignment_id) DO NOTHING;

    INSERT INTO training.coaching_sessions (tenant_id, id, agent_user_id, coach_user_id, competency_id, linked_evaluation_id, scheduled_at, status, agenda, commitments_summary)
    SELECT
        v_ta,
        md5('andino-seed100-coach-' || i)::uuid,
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        v_u_sup,
        md5('andino-seed100-comp-' || i)::uuid,
        md5('andino-seed100-qaeval-' || i)::uuid,
        v_now + make_interval(days => (i % 14) - 7),
        (ARRAY['SCHEDULED','COMPLETED','RESCHEDULED'])[1 + (i % 3)],
        'Sesión 1:1 de calibración y refuerzo de guiones',
        'Aplicar checklist de verificación y confirmar cierre FCR.'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 13. SCHEMA: analytics (4 tablas -> v_n filas c/u)
    -- ========================================================================
    INSERT INTO analytics.metric_definitions (id, tenant_id, metric_code, name, domain, owner_role, unit)
    SELECT md5('andino-seed100-mdef-' || k.ord)::uuid, v_ta, k.code, k.name, k.domain, 'Gerencia de Operaciones', k.unit
    FROM (VALUES
        (1, 'ANDINO_AHT_VOZ', 'Tiempo medio de atención en voz', 'OPERATIONAL', 'seconds'),
        (2, 'ANDINO_ASA', 'Tiempo medio de respuesta (ASA)', 'OPERATIONAL', 'seconds'),
        (3, 'ANDINO_ABANDONO', 'Tasa de abandono', 'OPERATIONAL', 'ratio'),
        (4, 'ANDINO_NS_20S', 'Nivel de servicio a 20 s', 'OPERATIONAL', 'ratio'),
        (5, 'ANDINO_FCR_7D', 'Resolución en primer contacto (7 días)', 'HUMAN_PERFORMANCE', 'ratio'),
        (6, 'ANDINO_OCUPACION', 'Ocupación de asesores', 'WFM', 'ratio'),
        (7, 'ANDINO_ADHERENCIA', 'Adherencia al horario', 'WFM', 'ratio'),
        (8, 'ANDINO_WAPE_PRONOSTICO', 'Error del pronóstico (WAPE)', 'WFM', 'ratio'),
        (9, 'ANDINO_CONTENCION_BOT', 'Contención del asistente virtual', 'AI_PERFORMANCE', 'ratio'),
        (10, 'ANDINO_GROUNDEDNESS', 'Respuestas IA con sustento verificado', 'AI_PERFORMANCE', 'ratio'),
        (11, 'ANDINO_ABSTENCION_IA', 'Tasa de abstención de la IA', 'AI_PERFORMANCE', 'ratio'),
        (12, 'ANDINO_QA_PROMEDIO', 'Puntaje promedio de calidad', 'QA', 'ratio'),
        (13, 'ANDINO_QA_FALLAS_CRIT', 'Fallas críticas de calidad', 'QA', 'count'),
        (14, 'ANDINO_PQRS_VENCIDAS', 'PQRS vencidas', 'PQRS', 'count'),
        (15, 'ANDINO_PQRS_TMR', 'Tiempo medio de respuesta PQRS', 'PQRS', 'seconds'),
        (16, 'ANDINO_REAPERTURAS', 'Casos reabiertos', 'PQRS', 'ratio'),
        (17, 'ANDINO_KB_USO', 'Consultas resueltas con la base de conocimiento', 'KNOWLEDGE', 'ratio'),
        (18, 'ANDINO_KB_SIN_REVISAR', 'Artículos sin revisar en 90 días', 'KNOWLEDGE', 'count'),
        (19, 'ANDINO_COSTO_CONTACTO', 'Costo por contacto', 'COST', 'usd'),
        (20, 'ANDINO_COSTO_IA', 'Costo de IA por conversación', 'COST', 'usd')
    ) AS k(ord, code, name, domain, unit)
    WHERE k.ord <= v_n
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO analytics.metric_definition_versions (id, metric_definition_id, version_number, formula_expression, denominator_definition, inclusions_exclusions, observation_window, granularity, allowed_dimensions)
    SELECT
        md5('andino-seed100-mdefv-' || i)::uuid,
        md5('andino-seed100-mdef-' || i)::uuid,
        1,
        'SUM(numerator) / NULLIF(SUM(denominator), 0)',
        'Interacciones elegibles del periodo',
        'Excluye pruebas internas y abandonos tempranos < 5s',
        'Rolling 24h', 'HOURLY', ARRAY['channel_type','queue_id','team_id']
    FROM generate_series(1, v_n) i
    ON CONFLICT (metric_definition_id, version_number) DO NOTHING;

    IF (SELECT count(*) FROM analytics.metric_facts WHERE tenant_id = v_ta) < v_n THEN
        INSERT INTO analytics.metric_facts (tenant_id, id, metric_definition_id, metric_version_id, interval_start, interval_end, granularity, channel_type, queue_id, numerator_value, denominator_value, metric_value, created_at)
        SELECT
            v_ta,
            md5('andino-seed100-mfact-' || i)::uuid,
            md5('andino-seed100-mdef-' || i)::uuid,
            md5('andino-seed100-mdefv-' || i)::uuid,
            v_now - make_interval(hours => (i % 240)),
            v_now - make_interval(hours => (i % 240)) + interval '1 hour',
            'HOURLY',
            (ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY','EMAIL','VOICEBOT'])[1 + (i % 5)]::channel.channel_type,
            md5('andino-seed100-queue-' || i)::uuid,
            80 + (i % 20), 100, round(((80 + (i % 20))::numeric / 100.0), 6),
            v_now - make_interval(hours => (i % 240))
        FROM generate_series(1, v_n) i
        ON CONFLICT DO NOTHING;
    END IF;

    INSERT INTO analytics.metric_snapshots (tenant_id, id, snapshot_type, snapshot_at, timezone_used, payload, reconciliation_status)
    SELECT
        v_ta,
        md5('andino-seed100-msnap-' || i)::uuid,
        (ARRAY['REALTIME_QUEUE','HOURLY_OPS','DAILY_EXEC','WEEKLY_QA','MONTHLY_AI_REVIEW'])[1 + (i % 5)],
        v_now - make_interval(hours => i),
        'America/Bogota',
        jsonb_build_object('offered', 120 + i, 'slaPct', 88.5, 'aiContainment', 0.42),
        'RECONCILED'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 14. SCHEMA: wfm (7 tablas -> v_n filas c/u)
    -- ========================================================================
    INSERT INTO wfm.forecast_models (tenant_id, id, code, name, algorithm_family, target_metric, interval_minutes, is_baseline, created_by)
    SELECT
        v_ta,
        md5('andino-seed100-fm-' || i)::uuid,
        'FM_' || (ARRAY['VOL','AHT','CONC','ABAND'])[1 + (i % 4)] || '_' || (ARRAY['LGBM','PROPHET','ETS','ENS','NAIVE'])[1 + (i % 5)],
        'Pronóstico de ' || (ARRAY['volumen','AHT','concurrencia','abandono'])[1 + (i % 4)] || ' (' || (ARRAY['LightGBM','Prophet','ARIMA/ETS','ensamble','ingenuo estacional'])[1 + (i % 5)] || ')',
        (ARRAY['LIGHTGBM','PROPHET','ARIMA_ETS','ENSEMBLE','SEASONAL_NAIVE'])[1 + (i % 5)],
        (ARRAY['VOLUME','AHT_SEC','CONCURRENCY','ABANDON_RATE'])[1 + (i % 4)],
        30, (i % 5 = 4), v_u_admin
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO wfm.forecast_model_versions (tenant_id, id, forecast_model_id, version_number, backtest_wape, backtest_mase, backtest_bias, beats_baseline, status, approved_by_wfm_user_id)
    SELECT
        v_ta,
        md5('andino-seed100-fmv-' || i)::uuid,
        md5('andino-seed100-fm-' || i)::uuid,
        1,
        round((0.05 + (i % 10) * 0.01)::numeric, 5),
        round((0.72 + (i % 10) * 0.03)::numeric, 5),
        round(((i % 7 - 3) * 0.008)::numeric, 5),
        (i % 5 <> 4), 'PRODUCTION', v_u_sup
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO wfm.forecast_runs (tenant_id, id, model_version_id, channel_type, queue_id, horizon_start, horizon_end, status, triggered_by_user_id, completed_at)
    SELECT
        v_ta,
        md5('andino-seed100-frun-' || i)::uuid,
        md5('andino-seed100-fmv-' || i)::uuid,
        (ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY','EMAIL','VOICEBOT'])[1 + (i % 5)]::channel.channel_type,
        md5('andino-seed100-queue-' || i)::uuid,
        v_now - interval '24 hours', v_now,
        'COMPLETED', v_u_sup, v_now - interval '25 hours'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO wfm.forecast_points (tenant_id, id, forecast_run_id, interval_start, interval_end, predicted_volume, lower_bound_p10, upper_bound_p90, predicted_aht_sec, required_agents_net, required_agents_gross)
    SELECT
        v_ta,
        md5('andino-seed100-fpt-' || i)::uuid,
        md5('andino-seed100-frun-' || i)::uuid,
        v_now - make_interval(mins => (i * 30)),
        v_now - make_interval(mins => ((i - 1) * 30)),
        40 + (i % 35), 32 + (i % 35), 48 + (i % 35), 210, 6.0, 8.5
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, forecast_run_id, interval_start) DO NOTHING;

    INSERT INTO wfm.forecast_actuals (tenant_id, id, channel_type, queue_id, interval_start, interval_end, actual_volume, actual_handled, actual_abandoned, actual_aht_sec, actual_sla_pct)
    SELECT
        v_ta,
        md5('andino-seed100-fact-' || i)::uuid,
        (ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY','EMAIL','VOICEBOT'])[1 + (i % 5)]::channel.channel_type,
        md5('andino-seed100-queue-' || i)::uuid,
        v_now - make_interval(mins => (i * 30)),
        v_now - make_interval(mins => ((i - 1) * 30)),
        42 + (i % 35), 40 + (i % 35), 2, 205, 89.00
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO wfm.workforce_schedules (tenant_id, id, user_id, team_id, queue_id, shift_date, shift_start, shift_end, activity_type, is_published, created_by)
    SELECT
        v_ta,
        md5('andino-seed100-sched-' || i)::uuid,
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        md5('andino-seed100-team-a-' || (1 + ((i - 1) % 5)))::uuid,
        md5('andino-seed100-queue-' || i)::uuid,
        (v_now::date + (i % 7)),
        date_trunc('day', v_now) + make_interval(days => (i % 7), hours => 13),
        date_trunc('day', v_now) + make_interval(days => (i % 7), hours => 21),
        (ARRAY['PRODUCTION','PRODUCTION','PRODUCTION','TRAINING','COACHING'])[1 + (i % 5)],
        true, v_u_sup
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO wfm.staffing_scenarios (tenant_id, id, forecast_run_id, scenario_name, target_sla_pct, target_answer_sec, shrinkage_pct, bot_containment_pct, simulated_headcount, simulated_abandon_pct, simulated_cost_usd, created_by)
    SELECT
        v_ta,
        md5('andino-seed100-scen-' || i)::uuid,
        md5('andino-seed100-frun-' || i)::uuid,
        'Escenario ' || (ARRAY['base','temporada alta','campaña de tarjetas','contingencia','mayor contención del bot'])[1 + (i % 5)] || ' — semana ' || (1 + (i - 1) / 5),
        85.00, 20, 30.00, 35.00 + (i % 20), 25.0 + (i % 15), 2.50, 48000.00 + i * 250, v_u_sup
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 15. SCHEMA: audit (7 tablas -> v_n filas c/u, respetando hash chain y Legal Hold)
    -- ========================================================================
    -- 1 evento inicial por cada tenant sandbox (lleva audit.tenant_hash_chain_heads a 100 filas!)
    INSERT INTO audit.audit_events (tenant_id, actor_type, action, resource_type, resource_id, after_redacted, reason, correlation_id)
    SELECT
        t.id, 'SYSTEM', 'TENANT_INITIALIZED', 'platform.tenants', t.id::text,
        jsonb_build_object('slug', t.slug::text, 'status', t.status::text),
        'Inicialización automática de cadena de auditoría', 'seed100-init-' || t.slug::text
    FROM platform.tenants t
    WHERE NOT EXISTS (SELECT 1 FROM audit.tenant_hash_chain_heads h WHERE h.tenant_id = t.id);

    -- +v_n eventos de auditoría hash-chained para Tenant A
    IF (SELECT count(*) FROM audit.audit_events WHERE tenant_id = v_ta) < v_n THEN
        INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, correlation_id)
        SELECT
            v_ta,
            (ARRAY['USER','AI_AGENT','SERVICE_ACCOUNT','SYSTEM'])[1 + (i % 4)],
            md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
            (ARRAY['CONVERSATION_VIEWED','CASE_UPDATED','KB_SEARCHED','AI_RESPONSE_SENT','EXPORT_REQUESTED'])[1 + (i % 5)],
            'conversation.conversations',
            md5('andino-seed100-conv-a-' || i)::text,
            jsonb_build_object('seq', i, 'ok', true),
            'Operación registrada por el sistema',
            'seed100-audit-a-' || lpad(i::text, 4, '0')
        FROM generate_series(1, v_n) i;
    END IF;

    -- Fase 3: el seed ya NO siembra checkpoints «firmados» ni exportaciones «WORM» ficticias
    -- (no tenían firma y apuntaban a rutas inexistentes). Los checkpoints reales los firma el
    -- worker (npm run audit:checkpoint) y las exportaciones se solicitan por la API.

    -- Política de retención de Banco Andino (Colombia) y regla por defecto. Plazos y bases legales
    -- SINTÉTICOS: deben validarse con el área legal antes de usarse en un entorno real.
    INSERT INTO audit.retention_policies (tenant_id, id, data_category, jurisdiction, retention_days, disposition_action, legal_basis, approved_by_legal_user_id)
    SELECT
        v_ta,
        md5('andino-seed100-rpol-' || c.cat || '-' || j.jur)::uuid,
        c.cat, j.jur, c.days, c.action,
        'Referencia sintética de desarrollo (' || j.jur || ') — validar con el área legal',
        NULL::uuid
    FROM (VALUES
        ('MESSAGES', 1825, 'ARCHIVE_WORM'),
        ('CALL_RECORDINGS', 1825, 'ARCHIVE_WORM'),
        ('TRANSCRIPTS', 1825, 'ANONYMIZE'),
        ('KNOWLEDGE_DOCUMENTS', 3650, 'ARCHIVE_WORM'),
        ('AI_INTERACTIONS', 730, 'ANONYMIZE'),
        ('EMBEDDINGS', 365, 'HARD_DELETE'),
        ('AUDIT_EVENTS', 3650, 'ARCHIVE_WORM'),
        ('CONTACT_PII', 1825, 'ANONYMIZE'),
        ('METRICS_AGGREGATES', 1825, 'ARCHIVE_WORM'),
        ('EXPORTS_TEMP', 7, 'HARD_DELETE')
    ) AS c(cat, days, action)
    CROSS JOIN (VALUES ('CO'), ('DEFAULT')) AS j(jur)
    ON CONFLICT (tenant_id, data_category, jurisdiction) DO NOTHING;

    -- v_n legal holds históricos (is_active = false para no interferir con deletion_jobs;
    -- el hold activo v_lh_a1 del seed 03 permanece intacto para validar bloqueo Legal Hold!)
    INSERT INTO audit.legal_holds (tenant_id, id, hold_code, scope_type, target_resource_id, data_category, legal_matter_ref, reason, placed_by_user_id, released_by_user_id, is_active, released_at)
    SELECT
        v_ta,
        md5('andino-seed100-lh-' || i)::uuid,
        'LH-HIST-2026-' || lpad(i::text, 4, '0'),
        'CONVERSATION',
        md5('andino-seed100-conv-a-' || i)::text,
        'MESSAGES',
        'EXP-HIST-2026-' || lpad(i::text, 4, '0'),
        'Retención legal cerrada al finalizar el expediente',
        v_u_admin, v_u_admin, false, v_now - make_interval(days => i % 20)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO audit.deletion_jobs (tenant_id, id, dsr_id, data_category, target_resource_type, target_resource_id, disposition_action, status, records_affected, disposition_certificate_uri, requested_by_user_id, executed_at)
    SELECT
        v_ta,
        md5('andino-seed100-djob-' || i)::uuid,
        md5('andino-seed100-dsr-' || i)::uuid,
        'EXPORTS_TEMP', 'TEMP_EXPORT', 'tmp-export-' || lpad(i::text, 4, '0'),
        (ARRAY['ANONYMIZE','HARD_DELETE','CRYPTO_SHRED'])[1 + (i % 3)],
        (ARRAY['REQUESTED','VALIDATING','COMPLETED'])[1 + (i % 3)]::audit.deletion_status,
        10 + i,
        NULL,  -- Fase 3: sin certificado de disposición ficticio
        v_u_admin,
        CASE WHEN i % 3 = 2 THEN v_now - make_interval(hours => i) ELSE NULL END
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 16. SCHEMA: integration (7 tablas -> v_n filas c/u)
    -- ========================================================================
    INSERT INTO integration.channel_sync_cursors (tenant_id, id, channel_account_id, stream_name, cursor_value, sync_status)
    SELECT
        v_ta,
        md5('andino-seed100-sync-' || i)::uuid,
        md5('andino-seed100-chacc-' || i)::uuid,
        'messages_inbound_v1',
        'cursor_' || lpad(i::text, 6, '0'),
        (ARRAY['OK','OK','OK','LAGGING'])[1 + (i % 4)]
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, channel_account_id, stream_name) DO NOTHING;

    INSERT INTO integration.integration_health_checks (tenant_id, id, channel_account_id, integration_name, status, latency_ms, error_rate_pct, checked_at)
    SELECT
        v_ta,
        md5('andino-seed100-ihc-' || i)::uuid,
        md5('andino-seed100-chacc-' || i)::uuid,
        'connector_' || lpad(i::text, 3, '0'),
        (ARRAY['HEALTHY','HEALTHY','HEALTHY','DEGRADED'])[1 + (i % 4)],
        85 + (i % 200),
        round(((i % 4) * 0.25)::numeric, 2),
        v_now - make_interval(mins => i * 5)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO integration.external_system_mappings (tenant_id, id, external_system, entity_type, internal_entity_id, external_entity_id, sync_direction, last_synced_at)
    SELECT
        v_ta,
        md5('andino-seed100-extmap-' || i)::uuid,
        (ARRAY['SALESFORCE','SAP_CRM','ZENDESK','HUBSPOT'])[1 + (i % 4)],
        'CONTACT',
        md5('andino-seed100-contact-a-' || i)::uuid,
        'EXT-CONT-' || lpad(i::text, 6, '0'),
        'BIDIRECTIONAL', v_now - make_interval(hours => i % 48)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, external_system, entity_type, external_entity_id) DO NOTHING;

    -- Fase 2: sin eventos de Outbox ni registros de Inbox sembrados. Antes se marcaban eventos
    -- como PUBLISHED sin que existiera un broker (dato falso). Los eventos nacen de acciones reales.

    INSERT INTO integration.idempotency_keys (tenant_id, id, idempotency_key, request_method, request_path, request_hash, response_status_code, response_body, status)
    SELECT
        v_ta,
        md5('andino-seed100-idem-' || i)::uuid,
        'req-idem-2026-' || lpad(i::text, 5, '0'),
        'POST', '/api/v1/conversations',
        encode(digest('req-' || i, 'sha256'), 'hex'),
        201, jsonb_build_object('conversationId', md5('andino-seed100-conv-a-' || i)::uuid), 'COMPLETED'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, idempotency_key, request_path) DO NOTHING;

    -- Avisos internos (IN_APP) sintéticos y coherentes: no hay proveedor de correo, Slack/Teams
    -- ni webhook aprobado, así que no se siembran envíos por esos canales. payload.synthetic = true.
    INSERT INTO integration.notification_jobs (tenant_id, id, recipient_user_id, notification_channel, template_code, payload, priority, status, sent_at)
    SELECT
        v_ta,
        md5('andino-seed100-notif-' || i)::uuid,
        md5('andino-seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        'IN_APP',
        (ARRAY['CONVERSATION_ASSIGNED','WORK_ITEM_ASSIGNED','CONVERSATION_TRANSFERRED','WORK_ITEM_ESCALATED'])[1 + (i % 4)],
        jsonb_build_object('synthetic', true, 'ref', i),
        (ARRAY['LOW','MEDIUM','HIGH'])[1 + (i % 3)]::cases.priority_level,
        'SENT',
        v_now - make_interval(mins => i * 3)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    RAISE NOTICE 'Banco Andino: volumen realista (% filas por tabla operativa).', v_n;
END
$$;

-- ---------------------------------------------------------------------------
-- Banco de la Sabana (banco-sabana-co) — base
-- ---------------------------------------------------------------------------

DO $$
DECLARE
    -- Tenants fijos deterministas
    v_tenant_a UUID := '44444444-1111-1111-1111-111111111111';
    v_tenant_b UUID := '22222222-2222-2222-2222-222222222222';

    -- Usuarios Tenant A
    v_u_a_admin      UUID := '44444444-0001-0001-0001-000000000001';
    v_u_a_supervisor UUID := '44444444-0001-0001-0001-000000000002';
    v_u_a_agent      UUID := '44444444-0001-0001-0001-000000000003';
    v_u_a_kb_editor  UUID := '44444444-0001-0001-0001-000000000004';
    v_u_a_qa_lead    UUID := '44444444-0001-0001-0001-000000000005';

    -- Usuarios Tenant B
    v_u_b_admin      UUID := '22222222-0001-0001-0001-000000000001';
    v_u_b_agent      UUID := '22222222-0001-0001-0001-000000000002';

    -- Roles & Equipos Tenant A
    v_role_a_admin   UUID := '44444444-0002-0001-0001-000000000001';
    v_role_a_sup     UUID := '44444444-0002-0001-0001-000000000002';
    v_role_a_agent   UUID := '44444444-0002-0001-0001-000000000003';
    v_role_a_kb_ed   UUID := '44444444-0002-0001-0001-000000000004';
    v_role_a_qa      UUID := '44444444-0002-0001-0001-000000000005';

    v_team_a_support UUID := '44444444-0003-0001-0001-000000000001';
    v_team_a_pqrs    UUID := '44444444-0003-0001-0001-000000000002';

    -- Canales catálogo
    v_ch_wa          UUID;
    v_ch_web         UUID;
    v_ch_tel         UUID;

    -- Cuentas de canal
    v_acc_a_wa       UUID := '44444444-0004-0001-0001-000000000001';
    v_acc_a_web      UUID := '44444444-0004-0001-0001-000000000002';
    v_acc_a_tel      UUID := '44444444-0004-0001-0001-000000000003';
    v_acc_b_wa       UUID := '22222222-0004-0001-0001-000000000001';

    -- Workforce & Routing
    v_skill_a_es     UUID := '44444444-0005-0001-0001-000000000001';
    v_skill_a_pqrs   UUID := '44444444-0005-0001-0001-000000000002';
    v_queue_a_wa     UUID := '44444444-0005-0002-0001-000000000001';
    v_queue_a_pqrs   UUID := '44444444-0005-0002-0001-000000000002';
    v_queue_b_wa     UUID := '22222222-0005-0002-0001-000000000001';
    v_rpol_a         UUID := '44444444-0005-0003-0001-000000000001';
    v_rpol_v1_a      UUID := '44444444-0005-0003-0001-000000000002';

    -- Contactos CRM
    v_contact_a1     UUID := '44444444-0006-0001-0001-000000000001';
    v_contact_a2     UUID := '44444444-0006-0001-0001-000000000002';
    v_contact_a3     UUID := '44444444-0006-0001-0001-000000000003';
    v_contact_b1     UUID := '22222222-0006-0001-0001-000000000001';
    v_cid_a1_wa      UUID := '44444444-0006-0002-0001-000000000001';

    -- Knowledge Studio & RAG
    v_kcat_a_pol     UUID := '44444444-0007-0001-0001-000000000001';
    v_kcol_a_sop     UUID := '44444444-0007-0002-0001-000000000001';
    v_kdoc_a1        UUID := '44444444-0007-0003-0001-000000000001';
    v_kdoc_a2        UUID := '44444444-0007-0003-0001-000000000002';
    v_kver_a1        UUID := '44444444-0007-0004-0001-000000000001';
    v_kver_a2        UUID := '44444444-0007-0004-0001-000000000002';
    v_kchk_a1_1      UUID := '44444444-0007-0005-0001-000000000001';
    v_kchk_a1_2      UUID := '44444444-0007-0005-0001-000000000002';
    v_kchk_a2_1      UUID := '44444444-0007-0005-0001-000000000003';

    v_vec_refund     vector(1536);
    v_vec_dispute    vector(1536);
    v_vec_token      vector(1536);

    -- AI Agents & Governance
    v_prov_a         UUID := '44444444-0008-0001-0001-000000000001';
    v_dep_a_llm      UUID := '44444444-0008-0002-0001-000000000001';
    v_dep_a_emb      UUID := '44444444-0008-0002-0001-000000000002';
    v_ai_agent_a     UUID := '44444444-0008-0003-0001-000000000001';
    v_ai_prompt_a    UUID := '44444444-0008-0004-0001-000000000001';
    v_ai_prompt_v1_a UUID := '44444444-0008-0004-0001-000000000002';
    v_ai_ag_v1_a     UUID := '44444444-0008-0005-0001-000000000001';
    v_ai_int_a1      UUID := '44444444-0008-0006-0001-000000000001';
    v_ai_int_a2      UUID := '44444444-0008-0006-0001-000000000002';

    -- Conversaciones
    v_conv_a1        UUID := '44444444-0009-0001-0001-000000000001';
    v_conv_a2        UUID := '44444444-0009-0001-0001-000000000002';
    v_conv_a3        UUID := '44444444-0009-0001-0001-000000000003';
    v_conv_a4        UUID := '44444444-0009-0001-0001-000000000004';
    v_conv_b1        UUID := '22222222-0009-0001-0001-000000000001';

    v_call_a3        UUID := '44444444-0009-0002-0001-000000000001';
    v_tr_a3          UUID := '44444444-0009-0002-0001-000000000002';

    -- Cases / PQRS / Work Items
    v_ccat_a_claim   UUID := '44444444-0010-0001-0001-000000000001';
    v_ccat_a_pet     UUID := '44444444-0010-0001-0001-000000000002';
    v_sla_a_co       UUID := '44444444-0010-0002-0001-000000000001';
    v_case_a1        UUID := '44444444-0010-0003-0001-000000000001';
    v_case_a2        UUID := '44444444-0010-0003-0001-000000000002';
    v_wi_a1_blocking UUID := '44444444-0010-0004-0001-000000000001';

    -- QA
    v_sc_a           UUID := '44444444-0011-0001-0001-000000000001';
    v_sc_v1_a        UUID := '44444444-0011-0002-0001-000000000001';
    v_crit_a1        UUID := '44444444-0011-0003-0001-000000000001';
    v_crit_a2        UUID := '44444444-0011-0003-0001-000000000002';
    v_crit_a3        UUID := '44444444-0011-0003-0001-000000000003';
    v_qaeval_a1      UUID := '44444444-0011-0004-0001-000000000001';
    v_qaeval_a2      UUID := '44444444-0011-0004-0001-000000000002';

    -- WFM
    v_fm_a_lgbm      UUID := '44444444-0012-0001-0001-000000000001';
    v_fm_a_base      UUID := '44444444-0012-0001-0001-000000000002';
    v_fmv_a_lgbm     UUID := '44444444-0012-0002-0001-000000000001';
    v_fmv_a_base     UUID := '44444444-0012-0002-0001-000000000002';
    v_frun_a_lgbm    UUID := '44444444-0012-0003-0001-000000000001';
    v_frun_a_base    UUID := '44444444-0012-0003-0001-000000000002';

    -- Audit / Legal Hold
    v_lh_a1          UUID := '44444444-0014-0001-0001-000000000001';
    v_now            TIMESTAMPTZ := date_trunc('hour', now());
BEGIN
    -- Obtener IDs de catálogo base de canales
    SELECT id INTO v_ch_wa  FROM channel.channels WHERE channel_type = 'WHATSAPP';
    SELECT id INTO v_ch_web FROM channel.channels WHERE channel_type = 'WEB_CHAT';
    SELECT id INTO v_ch_tel FROM channel.channels WHERE channel_type = 'TELEPHONY';

    -- ========================================================================
    -- 1. PLATFORM: TENANTS, SETTINGS, DOMINIOS, SUSCRIPCIONES Y FLAGS
    -- ========================================================================
    INSERT INTO platform.tenants (id, slug, legal_name, display_name, status, default_timezone, default_locale, country_code, industry, data_residency_region, encryption_key_ref)
    VALUES
        (v_tenant_a, 'banco-sabana-co',    'Banco de la Sabana S.A.', 'Banco de la Sabana', 'ACTIVE', 'America/Bogota',      'es-CO', 'CO', 'BANKING',    'us-east-1', 'kms://projects/omnicontact/keys/tenant-sabana-co')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO platform.tenant_settings (tenant_id, setting_key, setting_value, version)
    VALUES
        (v_tenant_a, 'ai.autosend_min_groundedness', '{"threshold": 0.85, "requireVerifiedCitation": true}'::jsonb, 1),
        (v_tenant_a, 'fcr.recontact_window_hours',   '{"hours": 72}'::jsonb, 1)
    ON CONFLICT (tenant_id, setting_key, version) DO NOTHING;

    INSERT INTO platform.tenant_domains (tenant_id, domain_name, is_primary, is_verified, verified_at)
    VALUES
        (v_tenant_a, 'soporte.bancosabana.test',    true, true, now() - interval '30 days')
    ON CONFLICT (domain_name) DO NOTHING;

    IF NOT EXISTS (SELECT 1 FROM platform.subscriptions WHERE tenant_id = v_tenant_a) THEN
        INSERT INTO platform.subscriptions (tenant_id, plan_code, status, seat_limit, monthly_ai_token_quota, monthly_storage_gb_quota)
        VALUES (v_tenant_a, 'ENTERPRISE_AI_PRO', 'ACTIVE', 120, 50000000, 500);
    END IF;


    INSERT INTO platform.feature_flags (tenant_id, flag_key, is_enabled, rollout_percentage)
    VALUES
        (v_tenant_a, 'ai.whatsapp_autosend_v2', false, 0),
        (v_tenant_a, 'routing.hybrid_ml',       true,  50)
    ON CONFLICT (tenant_id, flag_key) DO NOTHING;

    -- ========================================================================
    -- 2. IAM: USUARIOS, MEMBRESÍAS, ROLES, PERMISOS Y EQUIPOS
    -- ========================================================================
    INSERT INTO iam.users (id, email, full_name, locale, timezone, mfa_enabled)
    VALUES
        (v_u_a_admin,      'admin@bancosabana.test',      'Carolina Duarte',      'es-CO', 'America/Bogota',      true),
        (v_u_a_supervisor, 'supervisor@bancosabana.test', 'Mauricio Benítez',      'es-CO', 'America/Bogota',      true),
        (v_u_a_agent,      'agente1@bancosabana.test',    'Daniela Acosta',     'es-CO', 'America/Bogota',      true),
        (v_u_a_kb_editor,  'kb.editor@bancosabana.test',  'Hernán Montoya',    'es-CO', 'America/Bogota',      true),
        (v_u_a_qa_lead,    'qa.lead@bancosabana.test',    'Liliana Guerrero', 'es-CO', 'America/Bogota',      true)
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO iam.user_tenant_memberships (tenant_id, user_id, membership_status, employee_code, job_title)
    VALUES
        (v_tenant_a, v_u_a_admin,      'ACTIVE', 'BSAB-001', 'Tenant Administrator'),
        (v_tenant_a, v_u_a_supervisor, 'ACTIVE', 'BSAB-002', 'Operations Supervisor & KB Publisher'),
        (v_tenant_a, v_u_a_agent,      'ACTIVE', 'BSAB-003', 'Senior Omnichannel Advisor'),
        (v_tenant_a, v_u_a_kb_editor,  'ACTIVE', 'BSAB-004', 'Knowledge Specialist'),
        (v_tenant_a, v_u_a_qa_lead,    'ACTIVE', 'BSAB-005', 'QA Calibration Lead')
    ON CONFLICT (tenant_id, user_id) DO NOTHING;

    INSERT INTO iam.roles (tenant_id, id, code, name, is_system_role)
    VALUES
        (v_tenant_a, v_role_a_admin, 'TENANT_ADMIN', 'Administrador del Tenant', true),
        (v_tenant_a, v_role_a_sup,   'SUPERVISOR',   'Supervisor y Publicador KB', true),
        (v_tenant_a, v_role_a_agent, 'AGENT',        'Asesor Omnicanal', true),
        (v_tenant_a, v_role_a_kb_ed, 'KB_EDITOR',    'Editor de Conocimiento', true),
        (v_tenant_a, v_role_a_qa,    'QA_LEAD',      'Líder de Calidad QA', true)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Asignar permisos clave al rol AGENT y SUPERVISOR
    INSERT INTO iam.role_permissions (tenant_id, role_id, permission_id)
    SELECT v_tenant_a, v_role_a_agent, p.id
    FROM iam.permissions p
    WHERE p.code IN ('crm.contacts.read', 'conversation.inbox.handle', 'cases.pqrs.manage', 'ai.answers.approve')
    ON CONFLICT (tenant_id, role_id, permission_id) DO NOTHING;

    INSERT INTO iam.role_permissions (tenant_id, role_id, permission_id)
    SELECT v_tenant_a, v_role_a_sup, p.id
    FROM iam.permissions p
    WHERE p.code IN ('conversation.monitor', 'knowledge.documents.publish', 'routing.decisions.override', 'cases.work_items.decide')
    ON CONFLICT (tenant_id, role_id, permission_id) DO NOTHING;

    IF NOT EXISTS (SELECT 1 FROM iam.user_role_assignments WHERE tenant_id = v_tenant_a) THEN
        INSERT INTO iam.user_role_assignments (tenant_id, user_id, role_id, granted_by)
        VALUES
            (v_tenant_a, v_u_a_admin,      v_role_a_admin, v_u_a_admin),
            (v_tenant_a, v_u_a_supervisor, v_role_a_sup,   v_u_a_admin),
            (v_tenant_a, v_u_a_agent,      v_role_a_agent, v_u_a_admin),
            (v_tenant_a, v_u_a_kb_editor,  v_role_a_kb_ed, v_u_a_admin),
            (v_tenant_a, v_u_a_qa_lead,    v_role_a_qa,    v_u_a_admin);
    END IF;

    INSERT INTO iam.teams (tenant_id, id, name, code, supervisor_user_id)
    VALUES
        (v_tenant_a, v_team_a_support, 'Soporte Omnicanal N1', 'SOPORTE_N1', v_u_a_supervisor),
        (v_tenant_a, v_team_a_pqrs,    'Gestión PQRS y Reclamos de Cuentas', 'PQRS_CTA', v_u_a_supervisor)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO iam.team_members (tenant_id, team_id, user_id, team_role)
    VALUES
        (v_tenant_a, v_team_a_support, v_u_a_supervisor, 'SUPERVISOR'),
        (v_tenant_a, v_team_a_support, v_u_a_agent,      'MEMBER'),
        (v_tenant_a, v_team_a_pqrs,    v_u_a_supervisor, 'COORDINATOR'),
        (v_tenant_a, v_team_a_pqrs,    v_u_a_agent,      'MEMBER')
    ON CONFLICT (tenant_id, team_id, user_id) DO NOTHING;

    -- ========================================================================
    -- 3. CHANNEL ACCOUNTS & SECRETS REFS
    -- ========================================================================
    INSERT INTO channel.channel_accounts (tenant_id, id, channel_id, channel_type, provider, account_name, external_account_id, address_identifier, webhook_secret_ref, status)
    VALUES
        (v_tenant_a, v_acc_a_wa,  v_ch_wa,  'WHATSAPP',  'META_CLOUD_API', 'WhatsApp Oficial Banco de la Sabana', 'wa_sabana_co_001',  '+573001114402', 'kms://secrets/sabana/wa_webhook',  'ACTIVE'),
        (v_tenant_a, v_acc_a_web, v_ch_web, 'WEB_CHAT',  'OMNICONTACT_SDK','Widget Portal Clientes',   'web_sabana_co_001', 'soporte.bancosabana.test', 'kms://secrets/sabana/web_sdk', 'ACTIVE'),
        (v_tenant_a, v_acc_a_tel, v_ch_tel, 'TELEPHONY', 'TWILIO_SIP',     'Línea Nacional 018000',    'sip_sabana_co_001', '+576015554500', 'kms://secrets/sabana/sip_trunk',   'ACTIVE')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO channel.channel_account_secrets_refs (tenant_id, channel_account_id, secret_purpose, secret_manager_uri, kms_key_id)
    VALUES
        (v_tenant_a, v_acc_a_wa, 'API_TOKEN', 'sm://omnicontact/sabana/meta-wa-token', 'kms-sabana-v1')
    ON CONFLICT (tenant_id, channel_account_id, secret_purpose) DO NOTHING;

    -- ========================================================================
    -- 4. WORKFORCE & SMART ROUTING
    -- ========================================================================
    INSERT INTO workforce.skills (tenant_id, id, code, name, category)
    VALUES
        (v_tenant_a, v_skill_a_es,   'LANG_ES_CO', 'Español Colombia',    'LANGUAGE'),
        (v_tenant_a, v_skill_a_pqrs, 'CTA_PQRS',   'PQRS de Cuentas y Transferencias', 'COMPLIANCE')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO workforce.user_skills (tenant_id, user_id, skill_id, proficiency_level, is_certified)
    VALUES
        (v_tenant_a, v_u_a_agent, v_skill_a_es,   5, true),
        (v_tenant_a, v_u_a_agent, v_skill_a_pqrs, 4, true)
    ON CONFLICT (tenant_id, user_id, skill_id) DO NOTHING;

    INSERT INTO workforce.queues (tenant_id, id, code, name, channel_types, required_skill_ids, sla_target_sec, max_wait_sec)
    VALUES
        (v_tenant_a, v_queue_a_wa,   'Q_WA_SUPPORT', 'Cola WhatsApp Soporte',     ARRAY['WHATSAPP','WEB_CHAT']::channel.channel_type[], ARRAY[v_skill_a_es], 45, 300),
        (v_tenant_a, v_queue_a_pqrs, 'Q_PQRS_REG',   'Cola PQRS Regulatorio',     ARRAY['TELEPHONY','WHATSAPP','EMAIL']::channel.channel_type[], ARRAY[v_skill_a_pqrs], 30, 240)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO workforce.queue_members (tenant_id, queue_id, user_id, max_concurrent_chats, max_concurrent_calls)
    VALUES
        (v_tenant_a, v_queue_a_wa,   v_u_a_agent, 3, 1),
        (v_tenant_a, v_queue_a_pqrs, v_u_a_agent, 2, 1)
    ON CONFLICT (tenant_id, queue_id, user_id) DO NOTHING;

    IF NOT EXISTS (SELECT 1 FROM workforce.agent_presence_events WHERE tenant_id = v_tenant_a) THEN
        INSERT INTO workforce.agent_presence_events (tenant_id, user_id, presence_state, started_at, ended_at, duration_sec, created_at)
        VALUES
            (v_tenant_a, v_u_a_agent, 'AVAILABLE', v_now - interval '2 hours', v_now - interval '1 hour', 3600, v_now - interval '2 hours'),
            (v_tenant_a, v_u_a_agent, 'BUSY',      v_now - interval '1 hour',  NULL,                      NULL, v_now - interval '1 hour');
    END IF;

    INSERT INTO routing.routing_policies (tenant_id, id, code, name, execution_mode, created_by)
    VALUES (v_tenant_a, v_rpol_a, 'POL_HYBRID_MAIN', 'Política Híbrida Omnicanal', 'HYBRID_ML', v_u_a_admin)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO routing.routing_policy_versions (tenant_id, id, policy_id, version_number, status, hard_rules_config, scoring_weights, model_id, model_version, approved_by, published_at, created_by)
    VALUES (
        v_tenant_a, v_rpol_v1_a, v_rpol_a, 1, 'PUBLISHED',
        '{"requireCertifiedSkill": true, "respectMaxConcurrency": true}'::jsonb,
        '{"skillMatch": 0.45, "waitTime": 0.35, "fcrHistory": 0.20}'::jsonb,
        'routing-lgbm', '1.2.0', v_u_a_supervisor, v_now - interval '7 days', v_u_a_admin
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 5. CRM / CONTACT 360
    -- ========================================================================
    INSERT INTO crm.contacts (tenant_id, id, external_customer_id, full_name, first_name, last_name, organization_name, preferred_locale, preferred_channel, last_interaction_at)
    VALUES
        (v_tenant_a, v_contact_a1, 'CUST-CO-1001', 'Carlos Mendoza',  'Carlos',  'Mendoza',  'Inversiones Andes', 'es-CO', 'WHATSAPP',  v_now - interval '30 minutes'),
        (v_tenant_a, v_contact_a2, 'CUST-CO-1002', 'Sofía Ramírez',   'Sofía',   'Ramírez',  NULL,                'es-CO', 'WEB_CHAT',  v_now - interval '45 minutes'),
        (v_tenant_a, v_contact_a3, 'CUST-CO-1003', 'Andrés Torres',   'Andrés',  'Torres',   'Comercial Bogotá',  'es-CO', 'TELEPHONY', v_now - interval '10 minutes')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO crm.contact_identities (tenant_id, id, contact_id, identity_type, raw_value, normalized_value, source_channel, is_primary, is_verified, verified_at)
    VALUES
        (v_tenant_a, v_cid_a1_wa, v_contact_a1, 'WHATSAPP_ID', '+57 310 555 0101', '+573105550101', 'WHATSAPP', true, true, v_now - interval '10 days')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO crm.contact_identities (tenant_id, contact_id, identity_type, raw_value, normalized_value, source_channel, is_primary, is_verified, verified_at)
    VALUES
        (v_tenant_a, v_contact_a1, 'EMAIL',       'carlos.mendoza@andes.co', 'carlos.mendoza@andes.co', 'EMAIL',     false, true,  v_now - interval '10 days'),
        (v_tenant_a, v_contact_a2, 'EMAIL',       'sofia.ramirez@mail.co',   'sofia.ramirez@mail.co',   'WEB_CHAT',  true,  true,  v_now - interval '5 days'),
        (v_tenant_a, v_contact_a3, 'PHONE_E164',  '+573155550303',           '+573155550303',           'TELEPHONY', true,  true,  v_now - interval '2 days')
    ON CONFLICT (tenant_id, contact_id, identity_type, normalized_value) DO NOTHING;

    INSERT INTO crm.contact_segments (tenant_id, contact_id, segment_code, segment_name)
    VALUES
        (v_tenant_a, v_contact_a1, 'PREFERENTE', 'Cliente Preferente'),
        (v_tenant_a, v_contact_a3, 'PYME_CORP',  'Empresa PyME')
    ON CONFLICT (tenant_id, contact_id, segment_code) DO NOTHING;

    IF NOT EXISTS (SELECT 1 FROM crm.consent_records WHERE tenant_id = v_tenant_a AND contact_id = v_contact_a1) THEN
        INSERT INTO crm.consent_records (tenant_id, contact_id, consent_purpose, channel_type, status, legal_basis, policy_version, capture_source, granted_at)
        VALUES
            (v_tenant_a, v_contact_a1, 'WHATSAPP_MESSAGING', 'WHATSAPP', 'GRANTED', 'CONSENT_OPT_IN', 'v2026.1', 'WHATSAPP_ONBOARDING', v_now - interval '10 days'),
            (v_tenant_a, v_contact_a1, 'AI_INTERACTION',     'WHATSAPP', 'GRANTED', 'CONSENT_OPT_IN', 'v2026.1', 'WHATSAPP_ONBOARDING', v_now - interval '10 days'),
            (v_tenant_a, v_contact_a3, 'CALL_RECORDING',     'TELEPHONY','GRANTED', 'REGULATORY_NOTICE','v2026.1','IVR_PROMPT',          v_now - interval '10 minutes');
    END IF;

    -- ========================================================================
    -- 6. KNOWLEDGE STUDIO, CICLO DE VIDA SoD Y EMBEDDINGS PGVECTOR
    -- ========================================================================
    INSERT INTO knowledge.knowledge_categories (tenant_id, id, code, name)
    VALUES (v_tenant_a, v_kcat_a_pol, 'POL_CUENTAS', 'Políticas de Cuentas y Transferencias')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO knowledge.knowledge_collections (tenant_id, id, code, name, owner_user_id)
    VALUES (v_tenant_a, v_kcol_a_sop, 'COL_SOPORTE_CTA', 'Base Oficial Cuentas, CDT y Transferencias', v_u_a_supervisor)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO knowledge.knowledge_documents (tenant_id, id, collection_id, category_id, document_code, title, document_type, owner_id, created_by)
    VALUES
        (v_tenant_a, v_kdoc_a1, v_kcol_a_sop, v_kcat_a_pol, 'DOC-POL-TRANSFER-01', 'Política Oficial de Transferencias y Reversos', 'POLICY',    v_u_a_supervisor, v_u_a_kb_editor),
        (v_tenant_a, v_kdoc_a2, v_kcol_a_sop, v_kcat_a_pol, 'DOC-PROC-CDT-02',    'Procedimiento de Apertura y Renovación de CDT',         'PROCEDURE', v_u_a_supervisor, v_u_a_kb_editor)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Versión 1 del Doc 1: creada por kb_editor, aprobada y publicada por supervisor (SoD)
    IF NOT EXISTS (SELECT 1 FROM knowledge.knowledge_document_versions WHERE tenant_id = v_tenant_a AND id = v_kver_a1) THEN
        INSERT INTO knowledge.knowledge_document_versions (
            tenant_id, id, document_id, version_number, original_file_name, original_mime_type,
            original_storage_uri, original_sha256, title, document_type, owner_id, category_id,
            allowed_roles, allowed_channels, valid_from, status, approval_status,
            content_markdown, embedding_model_version, created_by
        ) VALUES (
            v_tenant_a, v_kver_a1, v_kdoc_a1, 1, 'politica_transferencias_2026.pdf', 'application/pdf',
            's3://sabana-kb/politica_transferencias_2026.pdf', encode(digest('politica_transferencias_2026_v1', 'sha256'), 'hex'),
            'Política Oficial de Transferencias y Reversos', 'POLICY', v_u_a_supervisor, v_kcat_a_pol,
            ARRAY['AGENT', 'SUPERVISOR', 'AI_BOT'], ARRAY['WHATSAPP', 'WEB_CHAT', 'TELEPHONY']::channel.channel_type[],
            v_now - interval '5 days', 'DRAFT', 'SUBMITTED',
            '# Política de Transferencias\nLas transferencias enviadas por error a otra entidad se gestionan en reverso con la entidad destino tras validar el comprobante. Ante un movimiento no reconocido, el bloqueo preventivo de la cuenta es inmediato.',
            'text-embedding-004', v_u_a_kb_editor
        );

        UPDATE knowledge.knowledge_document_versions
        SET status = 'IN_REVIEW'
        WHERE tenant_id = v_tenant_a AND id = v_kver_a1;

        UPDATE knowledge.knowledge_document_versions
        SET status = 'APPROVED', approved_by = v_u_a_supervisor, approval_status = 'APPROVED'
        WHERE tenant_id = v_tenant_a AND id = v_kver_a1;

        UPDATE knowledge.knowledge_document_versions
        SET status = 'PUBLISHED', published_by = v_u_a_supervisor
        WHERE tenant_id = v_tenant_a AND id = v_kver_a1;
    END IF;

    -- Versión 1 del Doc 2: publicada respetando SoD
    IF NOT EXISTS (SELECT 1 FROM knowledge.knowledge_document_versions WHERE tenant_id = v_tenant_a AND id = v_kver_a2) THEN
        INSERT INTO knowledge.knowledge_document_versions (
            tenant_id, id, document_id, version_number, original_file_name, original_mime_type,
            original_storage_uri, original_sha256, title, document_type, owner_id, category_id,
            allowed_roles, allowed_channels, valid_from, status, approval_status,
            content_markdown, embedding_model_version, created_by
        ) VALUES (
            v_tenant_a, v_kver_a2, v_kdoc_a2, 1, 'guia_apertura_cdt.md', 'text/markdown',
            's3://sabana-kb/guia_apertura_cdt.md', encode(digest('guia_apertura_cdt_v1', 'sha256'), 'hex'),
            'Procedimiento de Apertura y Renovación de CDT', 'PROCEDURE', v_u_a_supervisor, v_kcat_a_pol,
            ARRAY['AGENT', 'SUPERVISOR', 'AI_BOT'], ARRAY['WHATSAPP', 'WEB_CHAT']::channel.channel_type[],
            v_now - interval '5 days', 'DRAFT', 'SUBMITTED',
            '# Apertura y Renovación de CDT\nEl CDT se abre desde la App Móvil en Inversiones > CDT; al vencimiento se renueva por el mismo plazo salvo que el cliente indique otra instrucción antes de la fecha de vencimiento.',
            'text-embedding-004', v_u_a_kb_editor
        );

        UPDATE knowledge.knowledge_document_versions SET status = 'IN_REVIEW' WHERE tenant_id = v_tenant_a AND id = v_kver_a2;
        UPDATE knowledge.knowledge_document_versions SET status = 'APPROVED', approved_by = v_u_a_supervisor, approval_status = 'APPROVED' WHERE tenant_id = v_tenant_a AND id = v_kver_a2;
        UPDATE knowledge.knowledge_document_versions SET status = 'PUBLISHED', published_by = v_u_a_supervisor WHERE tenant_id = v_tenant_a AND id = v_kver_a2;
    END IF;

    -- Chunks semánticos + embeddings 1536d deterministas
    INSERT INTO knowledge.document_chunks (tenant_id, id, document_id, document_version_id, chunk_index, section_title, content_text, token_count, page_number, allowed_roles, allowed_channels)
    VALUES
        (v_tenant_a, v_kchk_a1_1, v_kdoc_a1, v_kver_a1, 0, 'Reverso de Transferencias Enviadas por Error',
         'Las transferencias enviadas por error a otra entidad se gestionan en reverso con la entidad destino una vez validado el comprobante; el reintegro depende de la aceptación del titular destino.',
         42, 1, ARRAY['AGENT', 'SUPERVISOR', 'AI_BOT'], ARRAY['WHATSAPP', 'WEB_CHAT', 'TELEPHONY']::channel.channel_type[]),
        (v_tenant_a, v_kchk_a1_2, v_kdoc_a1, v_kver_a1, 1, 'Bloqueo de Cuentas ante Movimientos No Reconocidos',
         'Ante cualquier movimiento no reconocido en la cuenta, se debe realizar bloqueo preventivo inmediato y radicar reclamo formal PQRS; el plazo de respuesta lo fija la política SLA vigente.',
         45, 2, ARRAY['AGENT', 'SUPERVISOR', 'AI_BOT'], ARRAY['WHATSAPP', 'WEB_CHAT', 'TELEPHONY']::channel.channel_type[]),
        (v_tenant_a, v_kchk_a2_1, v_kdoc_a2, v_kver_a2, 0, 'Pasos para Abrir o Renovar un CDT',
         'Para abrir un CDT ingresa a la App Móvil Banco de la Sabana, ve a Inversiones, elige CDT, define monto y plazo y confirma con tu clave dinámica.',
         38, 1, ARRAY['AGENT', 'SUPERVISOR', 'AI_BOT'], ARRAY['WHATSAPP', 'WEB_CHAT']::channel.channel_type[])
    ON CONFLICT (tenant_id, id) DO NOTHING;

    SELECT array_agg(CASE WHEN g = 1 THEN 0.95 WHEN g = 2 THEN 0.25 WHEN g = 3 THEN 0.05 ELSE 0.001 END)::vector(1536) INTO v_vec_refund  FROM generate_series(1, 1536) g;
    SELECT array_agg(CASE WHEN g = 1 THEN 0.70 WHEN g = 2 THEN 0.65 WHEN g = 3 THEN 0.15 ELSE 0.001 END)::vector(1536) INTO v_vec_dispute FROM generate_series(1, 1536) g;
    SELECT array_agg(CASE WHEN g = 1 THEN 0.05 WHEN g = 2 THEN 0.10 WHEN g = 3 THEN 0.96 ELSE 0.001 END)::vector(1536) INTO v_vec_token   FROM generate_series(1, 1536) g;

    INSERT INTO knowledge.document_chunk_embeddings (tenant_id, chunk_id, document_version_id, embedding_model_version, dimensions, embedding)
    VALUES
        (v_tenant_a, v_kchk_a1_1, v_kver_a1, 'text-embedding-004', 1536, v_vec_refund),
        (v_tenant_a, v_kchk_a1_2, v_kver_a1, 'text-embedding-004', 1536, v_vec_dispute),
        (v_tenant_a, v_kchk_a2_1, v_kver_a2, 'text-embedding-004', 1536, v_vec_token)
    ON CONFLICT (tenant_id, chunk_id, embedding_model_version) DO NOTHING;

    -- ========================================================================
    -- 7. AI ORCHESTRATION: PROVEEDOR, MODELOS, AGENTE Y PROMPTS
    -- ========================================================================
    INSERT INTO ai.ai_model_providers (tenant_id, id, provider_code, display_name, region, no_training_contract, zero_data_retention, credentials_secret_ref, is_approved)
    VALUES (v_tenant_a, v_prov_a, 'GOOGLE_VERTEX', 'Google Cloud Vertex AI', 'us-central1', true, true, 'sm://omnicontact/sabana/vertex-sa', true)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_model_deployments (tenant_id, id, provider_id, model_name, model_version, capability_type, input_cost_per_1k_usd, output_cost_per_1k_usd, activated_by, activated_at)
    VALUES
        (v_tenant_a, v_dep_a_llm, v_prov_a, 'gemini-2.5-pro',     '2026-09', 'CHAT_LLM',  0.001250, 0.005000, v_u_a_admin, v_now - interval '10 days'),
        (v_tenant_a, v_dep_a_emb, v_prov_a, 'text-embedding-004', '004',     'EMBEDDING', 0.000025, 0.000000, v_u_a_admin, v_now - interval '10 days')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_agents (tenant_id, id, code, name, agent_type, channel_type, max_automation_level, allowed_collection_ids, created_by)
    VALUES (v_tenant_a, v_ai_agent_a, 'OMNIBOT_WA_N1', 'OmniBot Soporte WhatsApp', 'WHATSAPP_AGENT', 'WHATSAPP', 'LEVEL_A_AUTO_SEND', ARRAY[v_kcol_a_sop], v_u_a_admin)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_prompts (tenant_id, id, code, name, purpose, owner_user_id)
    VALUES (v_tenant_a, v_ai_prompt_a, 'PROMPT_WA_SUPPORT', 'Prompt Soporte Grounded', 'Atención grounded con cita obligatoria', v_u_a_supervisor)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_prompt_versions (tenant_id, id, prompt_id, version_number, system_instructions, temperature, status, created_by, approved_by, published_at)
    VALUES (
        v_tenant_a, v_ai_prompt_v1_a, v_ai_prompt_a, 1,
        'Responde únicamente con base en chunks publicados verificados. Si no hay evidencia vigente, abstente y transfiere a un asesor humano.',
        0.10, 'ACTIVE', v_u_a_kb_editor, v_u_a_supervisor, v_now - interval '5 days'
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_agent_versions (tenant_id, id, ai_agent_id, version_number, model_deployment_id, prompt_version_id, policy_version, confidence_thresholds, status, approved_by, published_at, created_by)
    VALUES (
        v_tenant_a, v_ai_ag_v1_a, v_ai_agent_a, 1, v_dep_a_llm, v_ai_prompt_v1_a, 'policy-v2.0',
        '{"minGroundedness": 0.85, "minRetrievalScore": 0.70}'::jsonb, 'ACTIVE', v_u_a_supervisor, v_now - interval '5 days', v_u_a_admin
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 8. CONVERSACIONES, MENSAJES PARTICIONADOS E INTERACCIONES IA
    -- ========================================================================
    -- Conv A1: WhatsApp contenida 100% por Bot con autoenvío citado
    INSERT INTO conversation.conversations (
        tenant_id, id, contact_id, channel_account_id, channel_type, status, priority, queue_id,
        active_ai_agent_id, detected_intent, intent_complexity, is_bot_handled, had_human_handoff,
        is_recontact, is_fcr_eligible, is_resolved_first_contact, talk_duration_sec, acw_duration_sec,
        wait_duration_sec, sla_target_sec, sla_met, started_at, first_response_at, resolved_at, closed_at, last_message_at
    ) VALUES (
        v_tenant_a, v_conv_a1, v_contact_a1, v_acc_a_wa, 'WHATSAPP', 'CLOSED', 'LOW', v_queue_a_wa,
        v_ai_agent_a, 'REFUND_POLICY_INQUIRY', 'SIMPLE', true, false,
        false, true, true, 65, 0,
        3, 45, true, v_now - interval '3 hours', v_now - interval '2 hours 59 minutes', v_now - interval '2 hours 55 minutes', v_now - interval '2 hours 54 minutes', v_now - interval '2 hours 55 minutes'
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Conv A2: Web Chat iniciada por Bot con handoff a agente humano Daniela (resuelta FCR)
    INSERT INTO conversation.conversations (
        tenant_id, id, contact_id, channel_account_id, channel_type, status, priority, queue_id,
        assigned_user_id, active_ai_agent_id, detected_intent, intent_complexity, is_bot_handled,
        had_human_handoff, is_recontact, is_fcr_eligible, is_resolved_first_contact, transfer_count,
        talk_duration_sec, hold_duration_sec, acw_duration_sec, wait_duration_sec, sla_target_sec, sla_met,
        started_at, first_response_at, queued_at, assigned_at, resolved_at, closed_at, last_message_at
    ) VALUES (
        v_tenant_a, v_conv_a2, v_contact_a2, v_acc_a_web, 'WEB_CHAT', 'CLOSED', 'MEDIUM', v_queue_a_wa,
        v_u_a_agent, v_ai_agent_a, 'CDT_INQUIRY', 'STANDARD', true,
        true, false, true, true, 1,
        240, 15, 45, 22, 45, true,
        v_now - interval '2 hours', v_now - interval '1 hour 59 minutes', v_now - interval '1 hour 58 minutes', v_now - interval '1 hour 57 minutes', v_now - interval '1 hour 50 minutes', v_now - interval '1 hour 49 minutes', v_now - interval '1 hour 50 minutes'
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Conv A3: Telefonía EN PROGRESO con caso PQRS y work item crítico bloqueante
    INSERT INTO conversation.conversations (
        tenant_id, id, contact_id, channel_account_id, channel_type, status, priority, queue_id,
        assigned_user_id, detected_intent, intent_complexity, pqrs_type_detected, is_bot_handled,
        had_human_handoff, talk_duration_sec, wait_duration_sec, sla_target_sec, sla_met,
        started_at, first_response_at, queued_at, assigned_at, last_message_at
    ) VALUES (
        v_tenant_a, v_conv_a3, v_contact_a3, v_acc_a_tel, 'TELEPHONY', 'IN_PROGRESS', 'HIGH', v_queue_a_pqrs,
        v_u_a_agent, 'UNAUTHORIZED_CARD_CHARGE', 'CRITICAL', 'CLAIM', false,
        false, 310, 18, 30, true,
        v_now - interval '25 minutes', v_now - interval '24 minutes', v_now - interval '25 minutes', v_now - interval '24 minutes', v_now - interval '12 minutes'
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Conv A4: WhatsApp abandonada en cola
    INSERT INTO conversation.conversations (
        tenant_id, id, contact_id, channel_account_id, channel_type, status, priority, queue_id,
        detected_intent, intent_complexity, wait_duration_sec, sla_target_sec, sla_met, started_at
    ) VALUES (
        v_tenant_a, v_conv_a4, v_contact_a1, v_acc_a_wa, 'WHATSAPP', 'ABANDONED', 'LOW', v_queue_a_wa,
        'BALANCE_INQUIRY', 'SIMPLE', 190, 45, false, v_now - interval '1 hour'
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;


    -- Interacción IA #1 (autoenvío permitido tras adjuntar cita publicada y verificada)
    IF NOT EXISTS (SELECT 1 FROM ai.ai_interactions WHERE tenant_id = v_tenant_a AND id = v_ai_int_a1) THEN
        INSERT INTO ai.ai_interactions (
            tenant_id, id, conversation_id, ai_agent_id, ai_agent_version_id, model_deployment_id,
            prompt_version_id, policy_version, intent, risk_level, automation_level, proposed_action,
            is_factual_response, answer_draft, confidence_signals, groundedness_score, groundedness_passed,
            human_approval_required, auto_send_allowed, auto_sent, input_tokens, output_tokens, latency_ms, cost_estimate_usd
        ) VALUES (
            v_tenant_a, v_ai_int_a1, v_conv_a1, v_ai_agent_a, v_ai_ag_v1_a, v_dep_a_llm,
            v_ai_prompt_v1_a, 'policy-v2.0', 'REFUND_POLICY_INQUIRY', 'LOW', 'LEVEL_A_AUTO_SEND', 'AUTO_SEND',
            true,
            'De acuerdo con nuestra Política Oficial de Transferencias, el reverso de una transferencia enviada por error se gestiona con la entidad destino tras validar el comprobante.',
            '{"retrievalTop1": 0.94, "lexicalMatch": true}'::jsonb, 0.9600, true,
            false, true, false, 620, 110, 480, 0.001325
        );

        INSERT INTO ai.ai_source_citations (
            tenant_id, ai_interaction_id, document_id, document_version_id, chunk_id,
            citation_rank, section_locator, page_or_sheet_locator, supporting_snippet,
            retrieval_score, rerank_score, grounding_verified, acl_verified
        ) VALUES (
            v_tenant_a, v_ai_int_a1, v_kdoc_a1, v_kver_a1, v_kchk_a1_1,
            1, 'Reverso de Transferencias Enviadas por Error', 'Página 1',
            'Las transferencias enviadas por error a otra entidad se gestionan en reverso con la entidad destino...',
            0.94500, 0.97200, true, true
        );

        -- Ahora el guardrail trg_ai_autosend_guardrail permite auto_sent = true!
        UPDATE ai.ai_interactions
        SET auto_sent = true,
            final_sent_text = answer_draft
        WHERE tenant_id = v_tenant_a AND id = v_ai_int_a1;

        INSERT INTO ai.ai_policy_decisions (tenant_id, ai_interaction_id, guardrail_name, policy_version, decision, reason_codes)
        VALUES (v_tenant_a, v_ai_int_a1, 'GROUNDED_CITATION_CHECK', 'policy-v2.0', 'PASS', ARRAY['VERIFIED_PUBLISHED_CITATION']);

        INSERT INTO ai.ai_feedback (tenant_id, ai_interaction_id, submitted_by_user_id, feedback_source, rating, verdict, notes)
        VALUES (v_tenant_a, v_ai_int_a1, v_u_a_qa_lead, 'QA_ANALYST', 5, 'ACCURATE', 'Respuesta precisa y citada correctamente.');
    END IF;

    -- Interacción IA #2 (handoff seguro a humano en Conv A2)
    IF NOT EXISTS (SELECT 1 FROM ai.ai_interactions WHERE tenant_id = v_tenant_a AND id = v_ai_int_a2) THEN
        INSERT INTO ai.ai_interactions (
            tenant_id, id, conversation_id, ai_agent_id, ai_agent_version_id, model_deployment_id,
            prompt_version_id, policy_version, intent, risk_level, automation_level, proposed_action,
            is_factual_response, answer_draft, groundedness_score, groundedness_passed,
            human_approval_required, auto_send_allowed, auto_sent, input_tokens, output_tokens, latency_ms, cost_estimate_usd
        ) VALUES (
            v_tenant_a, v_ai_int_a2, v_conv_a2, v_ai_agent_a, v_ai_ag_v1_a, v_dep_a_llm,
            v_ai_prompt_v1_a, 'policy-v2.0', 'CDT_INQUIRY', 'MEDIUM', 'LEVEL_B_ASSISTED', 'HANDOFF_HUMAN',
            true,
            'El cliente pide renovar su CDT a un plazo diferente; se recomienda transferir a un asesor de inversiones.',
            0.8800, true, true, false, false, 780, 95, 530, 0.001450
        );
    END IF;

    -- Mensajes particionados (Tenant A y Tenant B)
    IF NOT EXISTS (SELECT 1 FROM conversation.messages WHERE tenant_id = v_tenant_a AND conversation_id = v_conv_a1) THEN
        INSERT INTO conversation.messages (tenant_id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_contact_id, body_text, sent_at, created_at)
        VALUES (v_tenant_a, v_conv_a1, v_acc_a_wa, 'WHATSAPP', 'INBOUND', 'CONTACT', v_contact_a1, 'Hola, envié una transferencia a una cuenta equivocada. ¿Cómo pido el reverso?', v_now - interval '3 hours', v_now - interval '3 hours');

        INSERT INTO conversation.messages (tenant_id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_ai_agent_id, ai_interaction_id, body_text, sent_at, created_at)
        VALUES (v_tenant_a, v_conv_a1, v_acc_a_wa, 'WHATSAPP', 'OUTBOUND', 'AI_AGENT', v_ai_agent_a, v_ai_int_a1, 'De acuerdo con nuestra Política Oficial de Transferencias, el reverso de una transferencia enviada por error se gestiona con la entidad destino tras validar el comprobante.', v_now - interval '2 hours 59 minutes', v_now - interval '2 hours 59 minutes');
    END IF;

    IF NOT EXISTS (SELECT 1 FROM conversation.messages WHERE tenant_id = v_tenant_a AND conversation_id = v_conv_a2) THEN
        INSERT INTO conversation.messages (tenant_id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_contact_id, body_text, sent_at, created_at)
        VALUES (v_tenant_a, v_conv_a2, v_acc_a_web, 'WEB_CHAT', 'INBOUND', 'CONTACT', v_contact_a2, 'Mi CDT vence la otra semana y quiero renovarlo a un plazo diferente.', v_now - interval '2 hours', v_now - interval '2 hours');

        INSERT INTO conversation.messages (tenant_id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_user_id, body_text, sent_at, created_at)
        VALUES (v_tenant_a, v_conv_a2, v_acc_a_web, 'WEB_CHAT', 'OUTBOUND', 'HUMAN_AGENT', v_u_a_agent, 'Hola Sofía, soy Daniela. Ya registré tu instrucción de renovación del CDT con el nuevo plazo.', v_now - interval '1 hour 55 minutes', v_now - interval '1 hour 55 minutes');
    END IF;


    -- Sesión telefónica + transcripción para Conv A3
    INSERT INTO conversation.call_sessions (tenant_id, id, conversation_id, channel_account_id, provider_call_id, direction, caller_number, callee_number, call_status, recording_consent_status, talk_duration_sec, mos_score, started_at, answered_at)
    VALUES (v_tenant_a, v_call_a3, v_conv_a3, v_acc_a_tel, 'CA-TWILIO-2026-0001', 'INBOUND', '+573155550303', '+576015554500', 'CONNECTED', 'GRANTED', 310, 4.35, v_now - interval '25 minutes', v_now - interval '24 minutes')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO conversation.call_transcripts (tenant_id, id, call_session_id, conversation_id, asr_provider, asr_model_version, full_text, avg_confidence)
    VALUES (v_tenant_a, v_tr_a3, v_call_a3, v_conv_a3, 'GOOGLE_STT', 'chirp-2', 'Cliente: Aparece un retiro que no reconozco en mi cuenta de ahorros, necesito bloquear la cuenta y radicar reclamo.', 0.9620)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 9. CASES / PQRS (RADICADO SECUENCIAL + SLA AUTOMÁTICO) Y WORK ITEM BLOQUEANTE
    -- ========================================================================
    INSERT INTO cases.case_categories (tenant_id, id, code, name, pqrs_type, responsible_process, default_priority, default_owner_team_id, requires_human_review)
    VALUES
        (v_tenant_a, v_ccat_a_claim, 'CAT_MOV_NO_RECONOCIDO', 'Reclamo por Movimiento No Reconocido', 'CLAIM',    'Seguridad de Cuentas', 'HIGH',   v_team_a_pqrs, true),
        (v_tenant_a, v_ccat_a_pet,   'CAT_CERT_CUENTA',    'Petición de Certificación Bancaria',    'PETITION', 'Operaciones Clientes', 'MEDIUM', v_team_a_support, false)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO cases.sla_policies (tenant_id, id, name, jurisdiction, pqrs_type, category_id, first_response_minutes, resolution_minutes, legal_reference)
    VALUES (v_tenant_a, v_sla_a_co, 'SLA SINTÉTICO Reclamos (desarrollo)', 'CO', 'CLAIM', v_ccat_a_claim, 60, 21600, 'SINTÉTICO — plazo de ejemplo sin validar por legal')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Caso 1: Reclamo con radicado automático REC-2026-000001 y SLA automático
    IF NOT EXISTS (SELECT 1 FROM cases.pqrs_cases WHERE tenant_id = v_tenant_a AND id = v_case_a1) THEN
        INSERT INTO cases.pqrs_cases (
            tenant_id, id, case_number, contact_id, origin_conversation_id, pqrs_type,
            category_id, sla_policy_id, priority, status, subject, description,
            root_cause_code, product_code, responsible_process, jurisdiction,
            assigned_team_id, assigned_user_id, created_by_user_id
        ) VALUES (
            v_tenant_a, v_case_a1, '', v_contact_a3, v_conv_a3, 'CLAIM',
            v_ccat_a_claim, v_sla_a_co, 'HIGH', 'IN_PROGRESS',
            'Retiro no reconocido en cuenta de ahorros',
            'El titular reporta un retiro no autorizado y solicita bloqueo de la cuenta y revisión.',
            'ACCOUNT_TAKEOVER_SUSPECTED', 'CUENTA_AHORROS', 'Seguridad de Cuentas', 'CO',
            v_team_a_pqrs, v_u_a_agent, v_u_a_agent
        );
    END IF;

    -- Caso 2: Petición con radicado automático PET-2026-000002
    IF NOT EXISTS (SELECT 1 FROM cases.pqrs_cases WHERE tenant_id = v_tenant_a AND id = v_case_a2) THEN
        INSERT INTO cases.pqrs_cases (
            tenant_id, id, case_number, contact_id, origin_conversation_id, pqrs_type,
            category_id, priority, status, subject, description,
            responsible_process, jurisdiction, assigned_team_id, assigned_user_id, created_by_user_id
        ) VALUES (
            v_tenant_a, v_case_a2, '', v_contact_a1, v_conv_a1, 'PETITION',
            v_ccat_a_pet, 'MEDIUM', 'OPEN',
            'Solicitud de certificación bancaria',
            'Cliente solicita envío de la certificación bancaria por correo verificado.',
            'Operaciones Clientes', 'CO', v_team_a_support, v_u_a_agent, v_u_a_agent
        );
    END IF;

    -- Work Item crítico/bloqueante abierto vinculado a Conv A3 (impide cerrar Conv A3 hasta resolverlo)
    INSERT INTO cases.work_items (
        tenant_id, id, source_type, conversation_id, case_id, title, description,
        process_area, priority, is_blocking_closure, status, assigned_coordinator_id, assigned_team_id, created_by_user_id
    ) VALUES (
        v_tenant_a, v_wi_a1_blocking, 'PQRS_CASE', v_conv_a3, v_case_a1,
        'Confirmar bloqueo de la cuenta y análisis del retiro',
        'Requiere confirmación de Seguridad de Cuentas antes de cerrar la interacción.',
        'Seguridad de Cuentas', 'CRITICAL', true, 'IN_PROGRESS', v_u_a_supervisor, v_team_a_pqrs, v_u_a_agent
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 10. QA 100%, CALIBRACIÓN INDEPENDIENTE, SENTIMIENTO Y ALERTAS
    -- ========================================================================
    INSERT INTO qa.qa_scorecards (tenant_id, id, code, name, target_subject_type, channel_types, created_by)
    VALUES (v_tenant_a, v_sc_a, 'SC_OMNI_2026', 'Scorecard Calidad Omnicanal 2026', 'HYBRID', ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY']::channel.channel_type[], v_u_a_qa_lead)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.qa_scorecard_versions (tenant_id, id, scorecard_id, version_number, passing_score, status, created_by, calibrated_by, published_at)
    VALUES (v_tenant_a, v_sc_v1_a, v_sc_a, 1, 85.00, 'PUBLISHED', v_u_a_qa_lead, v_u_a_supervisor, v_now - interval '15 days')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.qa_criteria (tenant_id, id, scorecard_version_id, criterion_code, category, description, weight_pct, is_critical_fail, display_order)
    VALUES
        (v_tenant_a, v_crit_a1, v_sc_v1_a, 'CRIT_ID_VERIFY', 'COMPLIANCE', 'Verificación de identidad y protección PII', 40.00, true,  1),
        (v_tenant_a, v_crit_a2, v_sc_v1_a, 'CRIT_ACCURACY',  'ACCURACY',   'Exactitud de información frente a KB oficial', 40.00, false, 2),
        (v_tenant_a, v_crit_a3, v_sc_v1_a, 'CRIT_EMPATHY',   'EXPERIENCE', 'Tono empático y claridad en la resolución',   20.00, false, 3)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.qa_evaluations (tenant_id, id, conversation_id, scorecard_version_id, evaluated_subject_type, evaluated_ai_agent_id, evaluator_type, evaluation_status, total_score, passed, summary_notes)
    VALUES (v_tenant_a, v_qaeval_a1, v_conv_a1, v_sc_v1_a, 'AI_AGENT', v_ai_agent_a, 'AI_AUTOMATED', 'COMPLETED', 96.00, true, 'Evaluación automática IA: cita exacta y tono adecuado.')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.qa_evaluations (tenant_id, id, conversation_id, scorecard_version_id, evaluated_subject_type, evaluated_user_id, evaluator_type, evaluation_status, total_score, passed, summary_notes)
    VALUES (v_tenant_a, v_qaeval_a2, v_conv_a2, v_sc_v1_a, 'HUMAN_AGENT', v_u_a_agent, 'AI_AUTOMATED', 'CALIBRATED', 92.50, true, 'Asesora resolvió en primer contacto y registró la renovación del CDT.')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    IF NOT EXISTS (SELECT 1 FROM qa.qa_calibrations WHERE tenant_id = v_tenant_a AND evaluation_id = v_qaeval_a2) THEN
        INSERT INTO qa.qa_calibrations (tenant_id, evaluation_id, reviewer_user_id, is_independent_calibration, calibrated_score, score_delta, agreement_status, disagreement_notes)
        VALUES (v_tenant_a, v_qaeval_a2, v_u_a_qa_lead, true, 94.00, 1.50, 'FULL_AGREEMENT', 'Calibración independiente conforme.');
    END IF;

    IF NOT EXISTS (SELECT 1 FROM qa.sentiment_events WHERE tenant_id = v_tenant_a AND conversation_id = v_conv_a3) THEN
        INSERT INTO qa.sentiment_events (tenant_id, conversation_id, modality, sentiment_label, sentiment_score, frustration_score, urgency_score, escalation_risk_score, model_version, evidence_excerpt)
        VALUES (v_tenant_a, v_conv_a3, 'VOICE_TONE', 'NEGATIVE', -0.7400, 0.8200, 0.9100, 0.8600, 'sentiment-es-v3', 'retiro no reconocido, necesito bloquear la cuenta');

        INSERT INTO qa.alerts (tenant_id, alert_type, severity, status, conversation_id, case_id, queue_id, assigned_supervisor_id, title, reason_summary)
        VALUES (v_tenant_a, 'SENTIMENT_ESCALATION', 'HIGH', 'OPEN', v_conv_a3, v_case_a1, v_queue_a_pqrs, v_u_a_supervisor, 'Alto riesgo de escalamiento en reclamo por movimiento no reconocido', 'Frustración 0.82 y urgencia 0.91 detectadas en llamada activa.');
    END IF;

    -- ========================================================================
    -- 11. WFM: FORECAST MODELS, RUNS, POINTS Y ACTUALS (PARA WAPE / BIAS / MAE)
    -- ========================================================================
    INSERT INTO wfm.forecast_models (tenant_id, id, code, name, algorithm_family, target_metric, interval_minutes, is_baseline, created_by)
    VALUES
        (v_tenant_a, v_fm_a_lgbm, 'WFM_LGBM_WA_30M',  'LightGBM Demanda WhatsApp 30m', 'LIGHTGBM',       'VOLUME', 30, false, v_u_a_admin),
        (v_tenant_a, v_fm_a_base, 'WFM_NAIVE_WA_30M', 'Baseline Estacional 30m',       'SEASONAL_NAIVE', 'VOLUME', 30, true,  v_u_a_admin)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO wfm.forecast_model_versions (tenant_id, id, forecast_model_id, version_number, backtest_wape, backtest_mase, backtest_bias, beats_baseline, status, approved_by_wfm_user_id)
    VALUES
        (v_tenant_a, v_fmv_a_lgbm, v_fm_a_lgbm, 1, 0.06800, 0.74000,  0.01200, true, 'PRODUCTION', v_u_a_supervisor),
        (v_tenant_a, v_fmv_a_base, v_fm_a_base, 1, 0.14500, 1.00000, -0.03500, false,'PRODUCTION', v_u_a_supervisor)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO wfm.forecast_runs (tenant_id, id, model_version_id, channel_type, queue_id, horizon_start, horizon_end, status, triggered_by_user_id, completed_at)
    VALUES
        (v_tenant_a, v_frun_a_lgbm, v_fmv_a_lgbm, 'WHATSAPP', v_queue_a_wa, v_now - interval '2 hours', v_now, 'COMPLETED', v_u_a_supervisor, v_now - interval '3 hours'),
        (v_tenant_a, v_frun_a_base, v_fmv_a_base, 'WHATSAPP', v_queue_a_wa, v_now - interval '2 hours', v_now, 'COMPLETED', v_u_a_supervisor, v_now - interval '3 hours')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO wfm.forecast_points (tenant_id, forecast_run_id, interval_start, interval_end, predicted_volume, lower_bound_p10, upper_bound_p90, predicted_aht_sec, required_agents_net, required_agents_gross)
    VALUES
        (v_tenant_a, v_frun_a_lgbm, v_now - interval '120 minutes', v_now - interval '90 minutes', 48.00, 40.00, 56.00, 210, 6.0, 8.6),
        (v_tenant_a, v_frun_a_lgbm, v_now - interval '90 minutes',  v_now - interval '60 minutes', 62.00, 52.00, 72.00, 215, 7.5, 10.7),
        (v_tenant_a, v_frun_a_lgbm, v_now - interval '60 minutes',  v_now - interval '30 minutes', 55.00, 46.00, 64.00, 205, 6.8, 9.7),
        (v_tenant_a, v_frun_a_lgbm, v_now - interval '30 minutes',  v_now,                         40.00, 32.00, 48.00, 200, 5.0, 7.1),
        (v_tenant_a, v_frun_a_base, v_now - interval '120 minutes', v_now - interval '90 minutes', 42.00, 34.00, 50.00, 220, 5.5, 7.8),
        (v_tenant_a, v_frun_a_base, v_now - interval '90 minutes',  v_now - interval '60 minutes', 54.00, 45.00, 63.00, 220, 6.8, 9.7),
        (v_tenant_a, v_frun_a_base, v_now - interval '60 minutes',  v_now - interval '30 minutes', 49.00, 40.00, 58.00, 220, 6.1, 8.7),
        (v_tenant_a, v_frun_a_base, v_now - interval '30 minutes',  v_now,                         46.00, 38.00, 54.00, 220, 5.8, 8.3)
    ON CONFLICT (tenant_id, forecast_run_id, interval_start) DO NOTHING;

    IF NOT EXISTS (SELECT 1 FROM wfm.forecast_actuals WHERE tenant_id = v_tenant_a AND queue_id = v_queue_a_wa) THEN
        INSERT INTO wfm.forecast_actuals (tenant_id, channel_type, queue_id, interval_start, interval_end, actual_volume, actual_handled, actual_abandoned, actual_aht_sec, actual_sla_pct)
        VALUES
            (v_tenant_a, 'WHATSAPP', v_queue_a_wa, v_now - interval '120 minutes', v_now - interval '90 minutes', 50, 48, 2, 208, 88.50),
            (v_tenant_a, 'WHATSAPP', v_queue_a_wa, v_now - interval '90 minutes',  v_now - interval '60 minutes', 60, 57, 3, 212, 85.00),
            (v_tenant_a, 'WHATSAPP', v_queue_a_wa, v_now - interval '60 minutes',  v_now - interval '30 minutes', 58, 56, 2, 204, 89.20),
            (v_tenant_a, 'WHATSAPP', v_queue_a_wa, v_now - interval '30 minutes',  v_now,                         38, 37, 1, 198, 92.10);
    END IF;

    -- ========================================================================
    -- 12. AUDIT (HASH-CHAINED SHA-256), RETENTION Y LEGAL HOLD
    -- ========================================================================
    IF NOT EXISTS (SELECT 1 FROM audit.audit_events WHERE tenant_id = v_tenant_a) THEN
        INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, correlation_id)
        VALUES
            (v_tenant_a, 'USER',     v_u_a_admin,      'TENANT_ONBOARDED',       'platform.tenants', v_tenant_a::text, '{"status":"ACTIVE"}'::jsonb, 'Alta inicial tenant de pruebas', 'seed-sabana-001'),
            (v_tenant_a, 'USER',     v_u_a_supervisor, 'KNOWLEDGE_PUBLISHED',    'knowledge.knowledge_document_versions', v_kver_a1::text, '{"status":"PUBLISHED","version":1}'::jsonb, 'Publicación aprobada con SoD', 'seed-sabana-002'),
            (v_tenant_a, 'AI_AGENT', v_ai_agent_a,     'AI_AUTOSEND_EXECUTED',   'ai.ai_interactions', v_ai_int_a1::text, '{"auto_sent":true,"groundedness":0.96}'::jsonb, 'Respuesta grounded con cita verificada', 'seed-sabana-003');
    END IF;


    -- Fase 3: plazos SINTÉTICOS de desarrollo, sin base legal ni aprobación (no inventar normas).
    -- El script 26 los marca SYNTHETIC_PENDING_LEGAL; solo una política APROBADA habilita disposición.
    INSERT INTO audit.retention_policies (tenant_id, data_category, jurisdiction, retention_days, disposition_action, legal_basis, approved_by_legal_user_id)
    VALUES
        (v_tenant_a, 'MESSAGES',     'CO', 1825, 'ARCHIVE_WORM', 'Referencia sintética de desarrollo (CO) — validar con el área legal', NULL),
        (v_tenant_a, 'AUDIT_EVENTS', 'CO', 2555, 'ARCHIVE_WORM', 'Referencia sintética de desarrollo (CO) — validar con el área legal', NULL)
    ON CONFLICT (tenant_id, data_category, jurisdiction) DO NOTHING;

    INSERT INTO audit.legal_holds (tenant_id, id, hold_code, scope_type, target_resource_id, data_category, legal_matter_ref, reason, placed_by_user_id, is_active)
    VALUES (
        v_tenant_a, v_lh_a1, 'LH-2026-CUENTA-001', 'PQRS_CASE', v_case_a1::text, 'MESSAGES',
        'EXP-SINT-2026-4410', 'Preservación obligatoria de evidencia por reclamo de movimiento no reconocido',
        v_u_a_admin, true
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Fase 2: el seed ya no escribe eventos en la Outbox. Los eventos nacen de acciones reales
    -- (API) y los publica el worker; un evento sembrado quedaría como pendiente sin origen real.

END
$$;

-- ---------------------------------------------------------------------------
-- Recaudos del Pacífico (recaudos-pacifico-co) — base
-- ---------------------------------------------------------------------------

DO $$
DECLARE
    -- Tenants fijos deterministas
    v_tenant_a UUID := '55555555-1111-1111-1111-111111111111';
    v_tenant_b UUID := '22222222-2222-2222-2222-222222222222';

    -- Usuarios Tenant A
    v_u_a_admin      UUID := '55555555-0001-0001-0001-000000000001';
    v_u_a_supervisor UUID := '55555555-0001-0001-0001-000000000002';
    v_u_a_agent      UUID := '55555555-0001-0001-0001-000000000003';
    v_u_a_kb_editor  UUID := '55555555-0001-0001-0001-000000000004';
    v_u_a_qa_lead    UUID := '55555555-0001-0001-0001-000000000005';

    -- Usuarios Tenant B
    v_u_b_admin      UUID := '22222222-0001-0001-0001-000000000001';
    v_u_b_agent      UUID := '22222222-0001-0001-0001-000000000002';

    -- Roles & Equipos Tenant A
    v_role_a_admin   UUID := '55555555-0002-0001-0001-000000000001';
    v_role_a_sup     UUID := '55555555-0002-0001-0001-000000000002';
    v_role_a_agent   UUID := '55555555-0002-0001-0001-000000000003';
    v_role_a_kb_ed   UUID := '55555555-0002-0001-0001-000000000004';
    v_role_a_qa      UUID := '55555555-0002-0001-0001-000000000005';

    v_team_a_support UUID := '55555555-0003-0001-0001-000000000001';
    v_team_a_pqrs    UUID := '55555555-0003-0001-0001-000000000002';

    -- Canales catálogo
    v_ch_wa          UUID;
    v_ch_web         UUID;
    v_ch_tel         UUID;

    -- Cuentas de canal
    v_acc_a_wa       UUID := '55555555-0004-0001-0001-000000000001';
    v_acc_a_web      UUID := '55555555-0004-0001-0001-000000000002';
    v_acc_a_tel      UUID := '55555555-0004-0001-0001-000000000003';
    v_acc_b_wa       UUID := '22222222-0004-0001-0001-000000000001';

    -- Workforce & Routing
    v_skill_a_es     UUID := '55555555-0005-0001-0001-000000000001';
    v_skill_a_pqrs   UUID := '55555555-0005-0001-0001-000000000002';
    v_queue_a_wa     UUID := '55555555-0005-0002-0001-000000000001';
    v_queue_a_pqrs   UUID := '55555555-0005-0002-0001-000000000002';
    v_queue_b_wa     UUID := '22222222-0005-0002-0001-000000000001';
    v_rpol_a         UUID := '55555555-0005-0003-0001-000000000001';
    v_rpol_v1_a      UUID := '55555555-0005-0003-0001-000000000002';

    -- Contactos CRM
    v_contact_a1     UUID := '55555555-0006-0001-0001-000000000001';
    v_contact_a2     UUID := '55555555-0006-0001-0001-000000000002';
    v_contact_a3     UUID := '55555555-0006-0001-0001-000000000003';
    v_contact_b1     UUID := '22222222-0006-0001-0001-000000000001';
    v_cid_a1_wa      UUID := '55555555-0006-0002-0001-000000000001';

    -- Knowledge Studio & RAG
    v_kcat_a_pol     UUID := '55555555-0007-0001-0001-000000000001';
    v_kcol_a_sop     UUID := '55555555-0007-0002-0001-000000000001';
    v_kdoc_a1        UUID := '55555555-0007-0003-0001-000000000001';
    v_kdoc_a2        UUID := '55555555-0007-0003-0001-000000000002';
    v_kver_a1        UUID := '55555555-0007-0004-0001-000000000001';
    v_kver_a2        UUID := '55555555-0007-0004-0001-000000000002';
    v_kchk_a1_1      UUID := '55555555-0007-0005-0001-000000000001';
    v_kchk_a1_2      UUID := '55555555-0007-0005-0001-000000000002';
    v_kchk_a2_1      UUID := '55555555-0007-0005-0001-000000000003';

    v_vec_refund     vector(1536);
    v_vec_dispute    vector(1536);
    v_vec_token      vector(1536);

    -- AI Agents & Governance
    v_prov_a         UUID := '55555555-0008-0001-0001-000000000001';
    v_dep_a_llm      UUID := '55555555-0008-0002-0001-000000000001';
    v_dep_a_emb      UUID := '55555555-0008-0002-0001-000000000002';
    v_ai_agent_a     UUID := '55555555-0008-0003-0001-000000000001';
    v_ai_prompt_a    UUID := '55555555-0008-0004-0001-000000000001';
    v_ai_prompt_v1_a UUID := '55555555-0008-0004-0001-000000000002';
    v_ai_ag_v1_a     UUID := '55555555-0008-0005-0001-000000000001';
    v_ai_int_a1      UUID := '55555555-0008-0006-0001-000000000001';
    v_ai_int_a2      UUID := '55555555-0008-0006-0001-000000000002';

    -- Conversaciones
    v_conv_a1        UUID := '55555555-0009-0001-0001-000000000001';
    v_conv_a2        UUID := '55555555-0009-0001-0001-000000000002';
    v_conv_a3        UUID := '55555555-0009-0001-0001-000000000003';
    v_conv_a4        UUID := '55555555-0009-0001-0001-000000000004';
    v_conv_b1        UUID := '22222222-0009-0001-0001-000000000001';

    v_call_a3        UUID := '55555555-0009-0002-0001-000000000001';
    v_tr_a3          UUID := '55555555-0009-0002-0001-000000000002';

    -- Cases / PQRS / Work Items
    v_ccat_a_claim   UUID := '55555555-0010-0001-0001-000000000001';
    v_ccat_a_pet     UUID := '55555555-0010-0001-0001-000000000002';
    v_sla_a_co       UUID := '55555555-0010-0002-0001-000000000001';
    v_case_a1        UUID := '55555555-0010-0003-0001-000000000001';
    v_case_a2        UUID := '55555555-0010-0003-0001-000000000002';
    v_wi_a1_blocking UUID := '55555555-0010-0004-0001-000000000001';

    -- QA
    v_sc_a           UUID := '55555555-0011-0001-0001-000000000001';
    v_sc_v1_a        UUID := '55555555-0011-0002-0001-000000000001';
    v_crit_a1        UUID := '55555555-0011-0003-0001-000000000001';
    v_crit_a2        UUID := '55555555-0011-0003-0001-000000000002';
    v_crit_a3        UUID := '55555555-0011-0003-0001-000000000003';
    v_qaeval_a1      UUID := '55555555-0011-0004-0001-000000000001';
    v_qaeval_a2      UUID := '55555555-0011-0004-0001-000000000002';

    -- WFM
    v_fm_a_lgbm      UUID := '55555555-0012-0001-0001-000000000001';
    v_fm_a_base      UUID := '55555555-0012-0001-0001-000000000002';
    v_fmv_a_lgbm     UUID := '55555555-0012-0002-0001-000000000001';
    v_fmv_a_base     UUID := '55555555-0012-0002-0001-000000000002';
    v_frun_a_lgbm    UUID := '55555555-0012-0003-0001-000000000001';
    v_frun_a_base    UUID := '55555555-0012-0003-0001-000000000002';

    -- Audit / Legal Hold
    v_lh_a1          UUID := '55555555-0014-0001-0001-000000000001';
    v_now            TIMESTAMPTZ := date_trunc('hour', now());
BEGIN
    -- Obtener IDs de catálogo base de canales
    SELECT id INTO v_ch_wa  FROM channel.channels WHERE channel_type = 'WHATSAPP';
    SELECT id INTO v_ch_web FROM channel.channels WHERE channel_type = 'WEB_CHAT';
    SELECT id INTO v_ch_tel FROM channel.channels WHERE channel_type = 'TELEPHONY';

    -- ========================================================================
    -- 1. PLATFORM: TENANTS, SETTINGS, DOMINIOS, SUSCRIPCIONES Y FLAGS
    -- ========================================================================
    INSERT INTO platform.tenants (id, slug, legal_name, display_name, status, default_timezone, default_locale, country_code, industry, data_residency_region, encryption_key_ref)
    VALUES
        (v_tenant_a, 'recaudos-pacifico-co',    'Recaudos del Pacífico S.A.S.', 'Recaudos del Pacífico', 'ACTIVE', 'America/Bogota',      'es-CO', 'CO', 'COLLECTIONS',    'us-east-1', 'kms://projects/omnicontact/keys/tenant-recaudos-co')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO platform.tenant_settings (tenant_id, setting_key, setting_value, version)
    VALUES
        (v_tenant_a, 'ai.autosend_min_groundedness', '{"threshold": 0.85, "requireVerifiedCitation": true}'::jsonb, 1),
        (v_tenant_a, 'fcr.recontact_window_hours',   '{"hours": 72}'::jsonb, 1)
    ON CONFLICT (tenant_id, setting_key, version) DO NOTHING;

    INSERT INTO platform.tenant_domains (tenant_id, domain_name, is_primary, is_verified, verified_at)
    VALUES
        (v_tenant_a, 'soporte.recaudospacifico.test',    true, true, now() - interval '30 days')
    ON CONFLICT (domain_name) DO NOTHING;

    IF NOT EXISTS (SELECT 1 FROM platform.subscriptions WHERE tenant_id = v_tenant_a) THEN
        INSERT INTO platform.subscriptions (tenant_id, plan_code, status, seat_limit, monthly_ai_token_quota, monthly_storage_gb_quota)
        VALUES (v_tenant_a, 'ENTERPRISE_AI_PRO', 'ACTIVE', 120, 50000000, 500);
    END IF;


    INSERT INTO platform.feature_flags (tenant_id, flag_key, is_enabled, rollout_percentage)
    VALUES
        (v_tenant_a, 'ai.whatsapp_autosend_v2', false, 0),
        (v_tenant_a, 'routing.hybrid_ml',       true,  50)
    ON CONFLICT (tenant_id, flag_key) DO NOTHING;

    -- ========================================================================
    -- 2. IAM: USUARIOS, MEMBRESÍAS, ROLES, PERMISOS Y EQUIPOS
    -- ========================================================================
    INSERT INTO iam.users (id, email, full_name, locale, timezone, mfa_enabled)
    VALUES
        (v_u_a_admin,      'admin@recaudospacifico.test',      'Adriana Valencia',      'es-CO', 'America/Bogota',      true),
        (v_u_a_supervisor, 'supervisor@recaudospacifico.test', 'Javier Pineda',      'es-CO', 'America/Bogota',      true),
        (v_u_a_agent,      'agente1@recaudospacifico.test',    'Mónica Bermúdez',     'es-CO', 'America/Bogota',      true),
        (v_u_a_kb_editor,  'kb.editor@recaudospacifico.test',  'Óscar Correa',    'es-CO', 'America/Bogota',      true),
        (v_u_a_qa_lead,    'qa.lead@recaudospacifico.test',    'Ángela Sarmiento', 'es-CO', 'America/Bogota',      true)
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO iam.user_tenant_memberships (tenant_id, user_id, membership_status, employee_code, job_title)
    VALUES
        (v_tenant_a, v_u_a_admin,      'ACTIVE', 'RPAC-001', 'Tenant Administrator'),
        (v_tenant_a, v_u_a_supervisor, 'ACTIVE', 'RPAC-002', 'Operations Supervisor & KB Publisher'),
        (v_tenant_a, v_u_a_agent,      'ACTIVE', 'RPAC-003', 'Senior Omnichannel Advisor'),
        (v_tenant_a, v_u_a_kb_editor,  'ACTIVE', 'RPAC-004', 'Knowledge Specialist'),
        (v_tenant_a, v_u_a_qa_lead,    'ACTIVE', 'RPAC-005', 'QA Calibration Lead')
    ON CONFLICT (tenant_id, user_id) DO NOTHING;

    INSERT INTO iam.roles (tenant_id, id, code, name, is_system_role)
    VALUES
        (v_tenant_a, v_role_a_admin, 'TENANT_ADMIN', 'Administrador del Tenant', true),
        (v_tenant_a, v_role_a_sup,   'SUPERVISOR',   'Supervisor y Publicador KB', true),
        (v_tenant_a, v_role_a_agent, 'AGENT',        'Asesor Omnicanal', true),
        (v_tenant_a, v_role_a_kb_ed, 'KB_EDITOR',    'Editor de Conocimiento', true),
        (v_tenant_a, v_role_a_qa,    'QA_LEAD',      'Líder de Calidad QA', true)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Asignar permisos clave al rol AGENT y SUPERVISOR
    INSERT INTO iam.role_permissions (tenant_id, role_id, permission_id)
    SELECT v_tenant_a, v_role_a_agent, p.id
    FROM iam.permissions p
    WHERE p.code IN ('crm.contacts.read', 'conversation.inbox.handle', 'cases.pqrs.manage', 'ai.answers.approve')
    ON CONFLICT (tenant_id, role_id, permission_id) DO NOTHING;

    INSERT INTO iam.role_permissions (tenant_id, role_id, permission_id)
    SELECT v_tenant_a, v_role_a_sup, p.id
    FROM iam.permissions p
    WHERE p.code IN ('conversation.monitor', 'knowledge.documents.publish', 'routing.decisions.override', 'cases.work_items.decide')
    ON CONFLICT (tenant_id, role_id, permission_id) DO NOTHING;

    IF NOT EXISTS (SELECT 1 FROM iam.user_role_assignments WHERE tenant_id = v_tenant_a) THEN
        INSERT INTO iam.user_role_assignments (tenant_id, user_id, role_id, granted_by)
        VALUES
            (v_tenant_a, v_u_a_admin,      v_role_a_admin, v_u_a_admin),
            (v_tenant_a, v_u_a_supervisor, v_role_a_sup,   v_u_a_admin),
            (v_tenant_a, v_u_a_agent,      v_role_a_agent, v_u_a_admin),
            (v_tenant_a, v_u_a_kb_editor,  v_role_a_kb_ed, v_u_a_admin),
            (v_tenant_a, v_u_a_qa_lead,    v_role_a_qa,    v_u_a_admin);
    END IF;

    INSERT INTO iam.teams (tenant_id, id, name, code, supervisor_user_id)
    VALUES
        (v_tenant_a, v_team_a_support, 'Soporte Omnicanal N1', 'SOPORTE_N1', v_u_a_supervisor),
        (v_tenant_a, v_team_a_pqrs,    'Gestión PQRS y Disputas de Cartera', 'PQRS_COB', v_u_a_supervisor)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO iam.team_members (tenant_id, team_id, user_id, team_role)
    VALUES
        (v_tenant_a, v_team_a_support, v_u_a_supervisor, 'SUPERVISOR'),
        (v_tenant_a, v_team_a_support, v_u_a_agent,      'MEMBER'),
        (v_tenant_a, v_team_a_pqrs,    v_u_a_supervisor, 'COORDINATOR'),
        (v_tenant_a, v_team_a_pqrs,    v_u_a_agent,      'MEMBER')
    ON CONFLICT (tenant_id, team_id, user_id) DO NOTHING;

    -- ========================================================================
    -- 3. CHANNEL ACCOUNTS & SECRETS REFS
    -- ========================================================================
    INSERT INTO channel.channel_accounts (tenant_id, id, channel_id, channel_type, provider, account_name, external_account_id, address_identifier, webhook_secret_ref, status)
    VALUES
        (v_tenant_a, v_acc_a_wa,  v_ch_wa,  'WHATSAPP',  'META_CLOUD_API', 'WhatsApp Oficial Recaudos del Pacífico', 'wa_recaudos_co_001',  '+573001114403', 'kms://secrets/recaudos/wa_webhook',  'ACTIVE'),
        (v_tenant_a, v_acc_a_web, v_ch_web, 'WEB_CHAT',  'OMNICONTACT_SDK','Widget Portal Clientes',   'web_recaudos_co_001', 'soporte.recaudospacifico.test', 'kms://secrets/recaudos/web_sdk', 'ACTIVE'),
        (v_tenant_a, v_acc_a_tel, v_ch_tel, 'TELEPHONY', 'TWILIO_SIP',     'Línea Nacional 018000',    'sip_recaudos_co_001', '+576015554600', 'kms://secrets/recaudos/sip_trunk',   'ACTIVE')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO channel.channel_account_secrets_refs (tenant_id, channel_account_id, secret_purpose, secret_manager_uri, kms_key_id)
    VALUES
        (v_tenant_a, v_acc_a_wa, 'API_TOKEN', 'sm://omnicontact/recaudos/meta-wa-token', 'kms-recaudos-v1')
    ON CONFLICT (tenant_id, channel_account_id, secret_purpose) DO NOTHING;

    -- ========================================================================
    -- 4. WORKFORCE & SMART ROUTING
    -- ========================================================================
    INSERT INTO workforce.skills (tenant_id, id, code, name, category)
    VALUES
        (v_tenant_a, v_skill_a_es,   'LANG_ES_CO', 'Español Colombia',    'LANGUAGE'),
        (v_tenant_a, v_skill_a_pqrs, 'COB_PQRS',   'PQRS de Cobranza y Habeas Data', 'COMPLIANCE')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO workforce.user_skills (tenant_id, user_id, skill_id, proficiency_level, is_certified)
    VALUES
        (v_tenant_a, v_u_a_agent, v_skill_a_es,   5, true),
        (v_tenant_a, v_u_a_agent, v_skill_a_pqrs, 4, true)
    ON CONFLICT (tenant_id, user_id, skill_id) DO NOTHING;

    INSERT INTO workforce.queues (tenant_id, id, code, name, channel_types, required_skill_ids, sla_target_sec, max_wait_sec)
    VALUES
        (v_tenant_a, v_queue_a_wa,   'Q_WA_SUPPORT', 'Cola WhatsApp Soporte',     ARRAY['WHATSAPP','WEB_CHAT']::channel.channel_type[], ARRAY[v_skill_a_es], 45, 300),
        (v_tenant_a, v_queue_a_pqrs, 'Q_PQRS_REG',   'Cola PQRS Regulatorio',     ARRAY['TELEPHONY','WHATSAPP','EMAIL']::channel.channel_type[], ARRAY[v_skill_a_pqrs], 30, 240)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO workforce.queue_members (tenant_id, queue_id, user_id, max_concurrent_chats, max_concurrent_calls)
    VALUES
        (v_tenant_a, v_queue_a_wa,   v_u_a_agent, 3, 1),
        (v_tenant_a, v_queue_a_pqrs, v_u_a_agent, 2, 1)
    ON CONFLICT (tenant_id, queue_id, user_id) DO NOTHING;

    IF NOT EXISTS (SELECT 1 FROM workforce.agent_presence_events WHERE tenant_id = v_tenant_a) THEN
        INSERT INTO workforce.agent_presence_events (tenant_id, user_id, presence_state, started_at, ended_at, duration_sec, created_at)
        VALUES
            (v_tenant_a, v_u_a_agent, 'AVAILABLE', v_now - interval '2 hours', v_now - interval '1 hour', 3600, v_now - interval '2 hours'),
            (v_tenant_a, v_u_a_agent, 'BUSY',      v_now - interval '1 hour',  NULL,                      NULL, v_now - interval '1 hour');
    END IF;

    INSERT INTO routing.routing_policies (tenant_id, id, code, name, execution_mode, created_by)
    VALUES (v_tenant_a, v_rpol_a, 'POL_HYBRID_MAIN', 'Política Híbrida Omnicanal', 'HYBRID_ML', v_u_a_admin)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO routing.routing_policy_versions (tenant_id, id, policy_id, version_number, status, hard_rules_config, scoring_weights, model_id, model_version, approved_by, published_at, created_by)
    VALUES (
        v_tenant_a, v_rpol_v1_a, v_rpol_a, 1, 'PUBLISHED',
        '{"requireCertifiedSkill": true, "respectMaxConcurrency": true}'::jsonb,
        '{"skillMatch": 0.45, "waitTime": 0.35, "fcrHistory": 0.20}'::jsonb,
        'routing-lgbm', '1.2.0', v_u_a_supervisor, v_now - interval '7 days', v_u_a_admin
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 5. CRM / CONTACT 360
    -- ========================================================================
    INSERT INTO crm.contacts (tenant_id, id, external_customer_id, full_name, first_name, last_name, organization_name, preferred_locale, preferred_channel, last_interaction_at)
    VALUES
        (v_tenant_a, v_contact_a1, 'CUST-CO-1001', 'Carlos Mendoza',  'Carlos',  'Mendoza',  'Inversiones Andes', 'es-CO', 'WHATSAPP',  v_now - interval '30 minutes'),
        (v_tenant_a, v_contact_a2, 'CUST-CO-1002', 'Sofía Ramírez',   'Sofía',   'Ramírez',  NULL,                'es-CO', 'WEB_CHAT',  v_now - interval '45 minutes'),
        (v_tenant_a, v_contact_a3, 'CUST-CO-1003', 'Andrés Torres',   'Andrés',  'Torres',   'Comercial Bogotá',  'es-CO', 'TELEPHONY', v_now - interval '10 minutes')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO crm.contact_identities (tenant_id, id, contact_id, identity_type, raw_value, normalized_value, source_channel, is_primary, is_verified, verified_at)
    VALUES
        (v_tenant_a, v_cid_a1_wa, v_contact_a1, 'WHATSAPP_ID', '+57 310 555 0101', '+573105550101', 'WHATSAPP', true, true, v_now - interval '10 days')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO crm.contact_identities (tenant_id, contact_id, identity_type, raw_value, normalized_value, source_channel, is_primary, is_verified, verified_at)
    VALUES
        (v_tenant_a, v_contact_a1, 'EMAIL',       'carlos.mendoza@andes.co', 'carlos.mendoza@andes.co', 'EMAIL',     false, true,  v_now - interval '10 days'),
        (v_tenant_a, v_contact_a2, 'EMAIL',       'sofia.ramirez@mail.co',   'sofia.ramirez@mail.co',   'WEB_CHAT',  true,  true,  v_now - interval '5 days'),
        (v_tenant_a, v_contact_a3, 'PHONE_E164',  '+573155550303',           '+573155550303',           'TELEPHONY', true,  true,  v_now - interval '2 days')
    ON CONFLICT (tenant_id, contact_id, identity_type, normalized_value) DO NOTHING;

    INSERT INTO crm.contact_segments (tenant_id, contact_id, segment_code, segment_name)
    VALUES
        (v_tenant_a, v_contact_a1, 'MORA_TEMPRANA', 'Mora temprana'),
        (v_tenant_a, v_contact_a3, 'PYME_CORP',  'Empresa PyME')
    ON CONFLICT (tenant_id, contact_id, segment_code) DO NOTHING;

    IF NOT EXISTS (SELECT 1 FROM crm.consent_records WHERE tenant_id = v_tenant_a AND contact_id = v_contact_a1) THEN
        INSERT INTO crm.consent_records (tenant_id, contact_id, consent_purpose, channel_type, status, legal_basis, policy_version, capture_source, granted_at)
        VALUES
            (v_tenant_a, v_contact_a1, 'WHATSAPP_MESSAGING', 'WHATSAPP', 'GRANTED', 'CONSENT_OPT_IN', 'v2026.1', 'WHATSAPP_ONBOARDING', v_now - interval '10 days'),
            (v_tenant_a, v_contact_a1, 'AI_INTERACTION',     'WHATSAPP', 'GRANTED', 'CONSENT_OPT_IN', 'v2026.1', 'WHATSAPP_ONBOARDING', v_now - interval '10 days'),
            (v_tenant_a, v_contact_a3, 'CALL_RECORDING',     'TELEPHONY','GRANTED', 'REGULATORY_NOTICE','v2026.1','IVR_PROMPT',          v_now - interval '10 minutes');
    END IF;

    -- ========================================================================
    -- 6. KNOWLEDGE STUDIO, CICLO DE VIDA SoD Y EMBEDDINGS PGVECTOR
    -- ========================================================================
    INSERT INTO knowledge.knowledge_categories (tenant_id, id, code, name)
    VALUES (v_tenant_a, v_kcat_a_pol, 'POL_COBRANZA', 'Políticas de Cobranza y Acuerdos de Pago')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO knowledge.knowledge_collections (tenant_id, id, code, name, owner_user_id)
    VALUES (v_tenant_a, v_kcol_a_sop, 'COL_SOPORTE_COB', 'Base Oficial Gestión de Cartera', v_u_a_supervisor)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO knowledge.knowledge_documents (tenant_id, id, collection_id, category_id, document_code, title, document_type, owner_id, created_by)
    VALUES
        (v_tenant_a, v_kdoc_a1, v_kcol_a_sop, v_kcat_a_pol, 'DOC-POL-ACUERDOS-01', 'Política Oficial de Acuerdos y Pagos de Cartera', 'POLICY',    v_u_a_supervisor, v_u_a_kb_editor),
        (v_tenant_a, v_kdoc_a2, v_kcol_a_sop, v_kcat_a_pol, 'DOC-PROC-CONTACTO-02',    'Procedimiento de Contacto Responsable con Deudores',         'PROCEDURE', v_u_a_supervisor, v_u_a_kb_editor)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Versión 1 del Doc 1: creada por kb_editor, aprobada y publicada por supervisor (SoD)
    IF NOT EXISTS (SELECT 1 FROM knowledge.knowledge_document_versions WHERE tenant_id = v_tenant_a AND id = v_kver_a1) THEN
        INSERT INTO knowledge.knowledge_document_versions (
            tenant_id, id, document_id, version_number, original_file_name, original_mime_type,
            original_storage_uri, original_sha256, title, document_type, owner_id, category_id,
            allowed_roles, allowed_channels, valid_from, status, approval_status,
            content_markdown, embedding_model_version, created_by
        ) VALUES (
            v_tenant_a, v_kver_a1, v_kdoc_a1, 1, 'politica_acuerdos_pago_2026.pdf', 'application/pdf',
            's3://recaudos-kb/politica_acuerdos_pago_2026.pdf', encode(digest('politica_acuerdos_pago_2026_v1', 'sha256'), 'hex'),
            'Política Oficial de Acuerdos y Pagos de Cartera', 'POLICY', v_u_a_supervisor, v_kcat_a_pol,
            ARRAY['AGENT', 'SUPERVISOR', 'AI_BOT'], ARRAY['WHATSAPP', 'WEB_CHAT', 'TELEPHONY']::channel.channel_type[],
            v_now - interval '5 days', 'DRAFT', 'SUBMITTED',
            '# Política de Acuerdos y Pagos\nLos pagos duplicados de una cuota se aplican como abono a la siguiente cuota o se devuelven, según lo autorice la entidad acreedora. Si el deudor disputa la deuda, se suspende la gestión de cobro y se radica la disputa.',
            'text-embedding-004', v_u_a_kb_editor
        );

        UPDATE knowledge.knowledge_document_versions
        SET status = 'IN_REVIEW'
        WHERE tenant_id = v_tenant_a AND id = v_kver_a1;

        UPDATE knowledge.knowledge_document_versions
        SET status = 'APPROVED', approved_by = v_u_a_supervisor, approval_status = 'APPROVED'
        WHERE tenant_id = v_tenant_a AND id = v_kver_a1;

        UPDATE knowledge.knowledge_document_versions
        SET status = 'PUBLISHED', published_by = v_u_a_supervisor
        WHERE tenant_id = v_tenant_a AND id = v_kver_a1;
    END IF;

    -- Versión 1 del Doc 2: publicada respetando SoD
    IF NOT EXISTS (SELECT 1 FROM knowledge.knowledge_document_versions WHERE tenant_id = v_tenant_a AND id = v_kver_a2) THEN
        INSERT INTO knowledge.knowledge_document_versions (
            tenant_id, id, document_id, version_number, original_file_name, original_mime_type,
            original_storage_uri, original_sha256, title, document_type, owner_id, category_id,
            allowed_roles, allowed_channels, valid_from, status, approval_status,
            content_markdown, embedding_model_version, created_by
        ) VALUES (
            v_tenant_a, v_kver_a2, v_kdoc_a2, 1, 'guia_contacto_responsable.md', 'text/markdown',
            's3://recaudos-kb/guia_contacto_responsable.md', encode(digest('guia_contacto_responsable_v1', 'sha256'), 'hex'),
            'Procedimiento de Contacto Responsable con Deudores', 'PROCEDURE', v_u_a_supervisor, v_kcat_a_pol,
            ARRAY['AGENT', 'SUPERVISOR', 'AI_BOT'], ARRAY['WHATSAPP', 'WEB_CHAT']::channel.channel_type[],
            v_now - interval '5 days', 'DRAFT', 'SUBMITTED',
            '# Contacto Responsable\nAntes de contactar a un deudor verifica la franja horaria y la frecuencia permitidas por la política de contacto vigente (pendiente de definición por el área legal). Nunca contactes a terceros ni al lugar de trabajo sin autorización.',
            'text-embedding-004', v_u_a_kb_editor
        );

        UPDATE knowledge.knowledge_document_versions SET status = 'IN_REVIEW' WHERE tenant_id = v_tenant_a AND id = v_kver_a2;
        UPDATE knowledge.knowledge_document_versions SET status = 'APPROVED', approved_by = v_u_a_supervisor, approval_status = 'APPROVED' WHERE tenant_id = v_tenant_a AND id = v_kver_a2;
        UPDATE knowledge.knowledge_document_versions SET status = 'PUBLISHED', published_by = v_u_a_supervisor WHERE tenant_id = v_tenant_a AND id = v_kver_a2;
    END IF;

    -- Chunks semánticos + embeddings 1536d deterministas
    INSERT INTO knowledge.document_chunks (tenant_id, id, document_id, document_version_id, chunk_index, section_title, content_text, token_count, page_number, allowed_roles, allowed_channels)
    VALUES
        (v_tenant_a, v_kchk_a1_1, v_kdoc_a1, v_kver_a1, 0, 'Pagos Duplicados de Cuotas',
         'Los pagos duplicados de una cuota del acuerdo se aplican como abono a la siguiente cuota o se devuelven, según lo autorice la entidad acreedora, una vez validado el comprobante.',
         42, 1, ARRAY['AGENT', 'SUPERVISOR', 'AI_BOT'], ARRAY['WHATSAPP', 'WEB_CHAT', 'TELEPHONY']::channel.channel_type[]),
        (v_tenant_a, v_kchk_a1_2, v_kdoc_a1, v_kver_a1, 1, 'Disputas de Deuda y Reportes en Centrales de Riesgo',
         'Si el deudor afirma no deber o haber pagado, se suspende la gestión de cobro, se solicita el soporte y se radica reclamo formal PQRS; el plazo de respuesta lo fija la política SLA vigente.',
         45, 2, ARRAY['AGENT', 'SUPERVISOR', 'AI_BOT'], ARRAY['WHATSAPP', 'WEB_CHAT', 'TELEPHONY']::channel.channel_type[]),
        (v_tenant_a, v_kchk_a2_1, v_kdoc_a2, v_kver_a2, 0, 'Franjas y Frecuencia de Contacto',
         'Las franjas horarias y la frecuencia máxima de contacto de cobranza están pendientes de definición por el área legal (Ley 2300 de 2023); mientras tanto, cada gestión requiere validación del supervisor.',
         38, 1, ARRAY['AGENT', 'SUPERVISOR', 'AI_BOT'], ARRAY['WHATSAPP', 'WEB_CHAT']::channel.channel_type[])
    ON CONFLICT (tenant_id, id) DO NOTHING;

    SELECT array_agg(CASE WHEN g = 1 THEN 0.95 WHEN g = 2 THEN 0.25 WHEN g = 3 THEN 0.05 ELSE 0.001 END)::vector(1536) INTO v_vec_refund  FROM generate_series(1, 1536) g;
    SELECT array_agg(CASE WHEN g = 1 THEN 0.70 WHEN g = 2 THEN 0.65 WHEN g = 3 THEN 0.15 ELSE 0.001 END)::vector(1536) INTO v_vec_dispute FROM generate_series(1, 1536) g;
    SELECT array_agg(CASE WHEN g = 1 THEN 0.05 WHEN g = 2 THEN 0.10 WHEN g = 3 THEN 0.96 ELSE 0.001 END)::vector(1536) INTO v_vec_token   FROM generate_series(1, 1536) g;

    INSERT INTO knowledge.document_chunk_embeddings (tenant_id, chunk_id, document_version_id, embedding_model_version, dimensions, embedding)
    VALUES
        (v_tenant_a, v_kchk_a1_1, v_kver_a1, 'text-embedding-004', 1536, v_vec_refund),
        (v_tenant_a, v_kchk_a1_2, v_kver_a1, 'text-embedding-004', 1536, v_vec_dispute),
        (v_tenant_a, v_kchk_a2_1, v_kver_a2, 'text-embedding-004', 1536, v_vec_token)
    ON CONFLICT (tenant_id, chunk_id, embedding_model_version) DO NOTHING;

    -- ========================================================================
    -- 7. AI ORCHESTRATION: PROVEEDOR, MODELOS, AGENTE Y PROMPTS
    -- ========================================================================
    INSERT INTO ai.ai_model_providers (tenant_id, id, provider_code, display_name, region, no_training_contract, zero_data_retention, credentials_secret_ref, is_approved)
    VALUES (v_tenant_a, v_prov_a, 'GOOGLE_VERTEX', 'Google Cloud Vertex AI', 'us-central1', true, true, 'sm://omnicontact/recaudos/vertex-sa', true)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_model_deployments (tenant_id, id, provider_id, model_name, model_version, capability_type, input_cost_per_1k_usd, output_cost_per_1k_usd, activated_by, activated_at)
    VALUES
        (v_tenant_a, v_dep_a_llm, v_prov_a, 'gemini-2.5-pro',     '2026-09', 'CHAT_LLM',  0.001250, 0.005000, v_u_a_admin, v_now - interval '10 days'),
        (v_tenant_a, v_dep_a_emb, v_prov_a, 'text-embedding-004', '004',     'EMBEDDING', 0.000025, 0.000000, v_u_a_admin, v_now - interval '10 days')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_agents (tenant_id, id, code, name, agent_type, channel_type, max_automation_level, allowed_collection_ids, created_by)
    VALUES (v_tenant_a, v_ai_agent_a, 'OMNIBOT_WA_N1', 'OmniBot Soporte WhatsApp', 'WHATSAPP_AGENT', 'WHATSAPP', 'LEVEL_A_AUTO_SEND', ARRAY[v_kcol_a_sop], v_u_a_admin)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_prompts (tenant_id, id, code, name, purpose, owner_user_id)
    VALUES (v_tenant_a, v_ai_prompt_a, 'PROMPT_WA_SUPPORT', 'Prompt Soporte Grounded', 'Atención grounded con cita obligatoria', v_u_a_supervisor)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_prompt_versions (tenant_id, id, prompt_id, version_number, system_instructions, temperature, status, created_by, approved_by, published_at)
    VALUES (
        v_tenant_a, v_ai_prompt_v1_a, v_ai_prompt_a, 1,
        'Responde únicamente con base en chunks publicados verificados. Si no hay evidencia vigente, abstente y transfiere a un asesor humano.',
        0.10, 'ACTIVE', v_u_a_kb_editor, v_u_a_supervisor, v_now - interval '5 days'
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_agent_versions (tenant_id, id, ai_agent_id, version_number, model_deployment_id, prompt_version_id, policy_version, confidence_thresholds, status, approved_by, published_at, created_by)
    VALUES (
        v_tenant_a, v_ai_ag_v1_a, v_ai_agent_a, 1, v_dep_a_llm, v_ai_prompt_v1_a, 'policy-v2.0',
        '{"minGroundedness": 0.85, "minRetrievalScore": 0.70}'::jsonb, 'ACTIVE', v_u_a_supervisor, v_now - interval '5 days', v_u_a_admin
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 8. CONVERSACIONES, MENSAJES PARTICIONADOS E INTERACCIONES IA
    -- ========================================================================
    -- Conv A1: WhatsApp contenida 100% por Bot con autoenvío citado
    INSERT INTO conversation.conversations (
        tenant_id, id, contact_id, channel_account_id, channel_type, status, priority, queue_id,
        active_ai_agent_id, detected_intent, intent_complexity, is_bot_handled, had_human_handoff,
        is_recontact, is_fcr_eligible, is_resolved_first_contact, talk_duration_sec, acw_duration_sec,
        wait_duration_sec, sla_target_sec, sla_met, started_at, first_response_at, resolved_at, closed_at, last_message_at
    ) VALUES (
        v_tenant_a, v_conv_a1, v_contact_a1, v_acc_a_wa, 'WHATSAPP', 'CLOSED', 'LOW', v_queue_a_wa,
        v_ai_agent_a, 'REFUND_POLICY_INQUIRY', 'SIMPLE', true, false,
        false, true, true, 65, 0,
        3, 45, true, v_now - interval '3 hours', v_now - interval '2 hours 59 minutes', v_now - interval '2 hours 55 minutes', v_now - interval '2 hours 54 minutes', v_now - interval '2 hours 55 minutes'
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Conv A2: Web Chat iniciada por Bot con handoff a agente humano Mónica (resuelta FCR)
    INSERT INTO conversation.conversations (
        tenant_id, id, contact_id, channel_account_id, channel_type, status, priority, queue_id,
        assigned_user_id, active_ai_agent_id, detected_intent, intent_complexity, is_bot_handled,
        had_human_handoff, is_recontact, is_fcr_eligible, is_resolved_first_contact, transfer_count,
        talk_duration_sec, hold_duration_sec, acw_duration_sec, wait_duration_sec, sla_target_sec, sla_met,
        started_at, first_response_at, queued_at, assigned_at, resolved_at, closed_at, last_message_at
    ) VALUES (
        v_tenant_a, v_conv_a2, v_contact_a2, v_acc_a_web, 'WEB_CHAT', 'CLOSED', 'MEDIUM', v_queue_a_wa,
        v_u_a_agent, v_ai_agent_a, 'DEBT_PAYMENT_AGREEMENT', 'STANDARD', true,
        true, false, true, true, 1,
        240, 15, 45, 22, 45, true,
        v_now - interval '2 hours', v_now - interval '1 hour 59 minutes', v_now - interval '1 hour 58 minutes', v_now - interval '1 hour 57 minutes', v_now - interval '1 hour 50 minutes', v_now - interval '1 hour 49 minutes', v_now - interval '1 hour 50 minutes'
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Conv A3: Telefonía EN PROGRESO con caso PQRS y work item crítico bloqueante
    INSERT INTO conversation.conversations (
        tenant_id, id, contact_id, channel_account_id, channel_type, status, priority, queue_id,
        assigned_user_id, detected_intent, intent_complexity, pqrs_type_detected, is_bot_handled,
        had_human_handoff, talk_duration_sec, wait_duration_sec, sla_target_sec, sla_met,
        started_at, first_response_at, queued_at, assigned_at, last_message_at
    ) VALUES (
        v_tenant_a, v_conv_a3, v_contact_a3, v_acc_a_tel, 'TELEPHONY', 'IN_PROGRESS', 'HIGH', v_queue_a_pqrs,
        v_u_a_agent, 'COLLECTION_DEBT_DISPUTE', 'CRITICAL', 'CLAIM', false,
        false, 310, 18, 30, true,
        v_now - interval '25 minutes', v_now - interval '24 minutes', v_now - interval '25 minutes', v_now - interval '24 minutes', v_now - interval '12 minutes'
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Conv A4: WhatsApp abandonada en cola
    INSERT INTO conversation.conversations (
        tenant_id, id, contact_id, channel_account_id, channel_type, status, priority, queue_id,
        detected_intent, intent_complexity, wait_duration_sec, sla_target_sec, sla_met, started_at
    ) VALUES (
        v_tenant_a, v_conv_a4, v_contact_a1, v_acc_a_wa, 'WHATSAPP', 'ABANDONED', 'LOW', v_queue_a_wa,
        'BALANCE_INQUIRY', 'SIMPLE', 190, 45, false, v_now - interval '1 hour'
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;


    -- Interacción IA #1 (autoenvío permitido tras adjuntar cita publicada y verificada)
    IF NOT EXISTS (SELECT 1 FROM ai.ai_interactions WHERE tenant_id = v_tenant_a AND id = v_ai_int_a1) THEN
        INSERT INTO ai.ai_interactions (
            tenant_id, id, conversation_id, ai_agent_id, ai_agent_version_id, model_deployment_id,
            prompt_version_id, policy_version, intent, risk_level, automation_level, proposed_action,
            is_factual_response, answer_draft, confidence_signals, groundedness_score, groundedness_passed,
            human_approval_required, auto_send_allowed, auto_sent, input_tokens, output_tokens, latency_ms, cost_estimate_usd
        ) VALUES (
            v_tenant_a, v_ai_int_a1, v_conv_a1, v_ai_agent_a, v_ai_ag_v1_a, v_dep_a_llm,
            v_ai_prompt_v1_a, 'policy-v2.0', 'REFUND_POLICY_INQUIRY', 'LOW', 'LEVEL_A_AUTO_SEND', 'AUTO_SEND',
            true,
            'De acuerdo con nuestra Política Oficial de Acuerdos y Pagos, el pago duplicado de una cuota se aplica como abono a la siguiente cuota o se devuelve, según lo autorice la entidad acreedora.',
            '{"retrievalTop1": 0.94, "lexicalMatch": true}'::jsonb, 0.9600, true,
            false, true, false, 620, 110, 480, 0.001325
        );

        INSERT INTO ai.ai_source_citations (
            tenant_id, ai_interaction_id, document_id, document_version_id, chunk_id,
            citation_rank, section_locator, page_or_sheet_locator, supporting_snippet,
            retrieval_score, rerank_score, grounding_verified, acl_verified
        ) VALUES (
            v_tenant_a, v_ai_int_a1, v_kdoc_a1, v_kver_a1, v_kchk_a1_1,
            1, 'Pagos Duplicados de Cuotas', 'Página 1',
            'Los pagos duplicados de una cuota del acuerdo se aplican como abono a la siguiente cuota o se devuelven...',
            0.94500, 0.97200, true, true
        );

        -- Ahora el guardrail trg_ai_autosend_guardrail permite auto_sent = true!
        UPDATE ai.ai_interactions
        SET auto_sent = true,
            final_sent_text = answer_draft
        WHERE tenant_id = v_tenant_a AND id = v_ai_int_a1;

        INSERT INTO ai.ai_policy_decisions (tenant_id, ai_interaction_id, guardrail_name, policy_version, decision, reason_codes)
        VALUES (v_tenant_a, v_ai_int_a1, 'GROUNDED_CITATION_CHECK', 'policy-v2.0', 'PASS', ARRAY['VERIFIED_PUBLISHED_CITATION']);

        INSERT INTO ai.ai_feedback (tenant_id, ai_interaction_id, submitted_by_user_id, feedback_source, rating, verdict, notes)
        VALUES (v_tenant_a, v_ai_int_a1, v_u_a_qa_lead, 'QA_ANALYST', 5, 'ACCURATE', 'Respuesta precisa y citada correctamente.');
    END IF;

    -- Interacción IA #2 (handoff seguro a humano en Conv A2)
    IF NOT EXISTS (SELECT 1 FROM ai.ai_interactions WHERE tenant_id = v_tenant_a AND id = v_ai_int_a2) THEN
        INSERT INTO ai.ai_interactions (
            tenant_id, id, conversation_id, ai_agent_id, ai_agent_version_id, model_deployment_id,
            prompt_version_id, policy_version, intent, risk_level, automation_level, proposed_action,
            is_factual_response, answer_draft, groundedness_score, groundedness_passed,
            human_approval_required, auto_send_allowed, auto_sent, input_tokens, output_tokens, latency_ms, cost_estimate_usd
        ) VALUES (
            v_tenant_a, v_ai_int_a2, v_conv_a2, v_ai_agent_a, v_ai_ag_v1_a, v_dep_a_llm,
            v_ai_prompt_v1_a, 'policy-v2.0', 'DEBT_PAYMENT_AGREEMENT', 'MEDIUM', 'LEVEL_B_ASSISTED', 'HANDOFF_HUMAN',
            true,
            'El deudor solicita un acuerdo de pago; se requiere un asesor para validar las condiciones autorizadas por la entidad acreedora.',
            0.8800, true, true, false, false, 780, 95, 530, 0.001450
        );
    END IF;

    -- Mensajes particionados (Tenant A y Tenant B)
    IF NOT EXISTS (SELECT 1 FROM conversation.messages WHERE tenant_id = v_tenant_a AND conversation_id = v_conv_a1) THEN
        INSERT INTO conversation.messages (tenant_id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_contact_id, body_text, sent_at, created_at)
        VALUES (v_tenant_a, v_conv_a1, v_acc_a_wa, 'WHATSAPP', 'INBOUND', 'CONTACT', v_contact_a1, 'Hola, pagué dos veces la cuota del acuerdo este mes. ¿Me devuelven el pago?', v_now - interval '3 hours', v_now - interval '3 hours');

        INSERT INTO conversation.messages (tenant_id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_ai_agent_id, ai_interaction_id, body_text, sent_at, created_at)
        VALUES (v_tenant_a, v_conv_a1, v_acc_a_wa, 'WHATSAPP', 'OUTBOUND', 'AI_AGENT', v_ai_agent_a, v_ai_int_a1, 'De acuerdo con nuestra Política Oficial de Acuerdos y Pagos, el pago duplicado de una cuota se aplica como abono a la siguiente cuota o se devuelve, según lo autorice la entidad acreedora.', v_now - interval '2 hours 59 minutes', v_now - interval '2 hours 59 minutes');
    END IF;

    IF NOT EXISTS (SELECT 1 FROM conversation.messages WHERE tenant_id = v_tenant_a AND conversation_id = v_conv_a2) THEN
        INSERT INTO conversation.messages (tenant_id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_contact_id, body_text, sent_at, created_at)
        VALUES (v_tenant_a, v_conv_a2, v_acc_a_web, 'WEB_CHAT', 'INBOUND', 'CONTACT', v_contact_a2, 'Quiero hacer un acuerdo de pago, estoy en mora con la deuda.', v_now - interval '2 hours', v_now - interval '2 hours');

        INSERT INTO conversation.messages (tenant_id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_user_id, body_text, sent_at, created_at)
        VALUES (v_tenant_a, v_conv_a2, v_acc_a_web, 'WEB_CHAT', 'OUTBOUND', 'HUMAN_AGENT', v_u_a_agent, 'Hola Sofía, soy Mónica. Te envié las opciones de acuerdo autorizadas por la entidad; solo quedan registradas si las aceptas.', v_now - interval '1 hour 55 minutes', v_now - interval '1 hour 55 minutes');
    END IF;


    -- Sesión telefónica + transcripción para Conv A3
    INSERT INTO conversation.call_sessions (tenant_id, id, conversation_id, channel_account_id, provider_call_id, direction, caller_number, callee_number, call_status, recording_consent_status, talk_duration_sec, mos_score, started_at, answered_at)
    VALUES (v_tenant_a, v_call_a3, v_conv_a3, v_acc_a_tel, 'CA-TWILIO-2026-0001', 'INBOUND', '+573155550303', '+576015554600', 'CONNECTED', 'GRANTED', 310, 4.35, v_now - interval '25 minutes', v_now - interval '24 minutes')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO conversation.call_transcripts (tenant_id, id, call_session_id, conversation_id, asr_provider, asr_model_version, full_text, avg_confidence)
    VALUES (v_tenant_a, v_tr_a3, v_call_a3, v_conv_a3, 'GOOGLE_STT', 'chirp-2', 'Cliente: Me están cobrando una deuda que ya pagué y aparezco reportado, necesito que revisen y radicar reclamo.', 0.9620)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 9. CASES / PQRS (RADICADO SECUENCIAL + SLA AUTOMÁTICO) Y WORK ITEM BLOQUEANTE
    -- ========================================================================
    INSERT INTO cases.case_categories (tenant_id, id, code, name, pqrs_type, responsible_process, default_priority, default_owner_team_id, requires_human_review)
    VALUES
        (v_tenant_a, v_ccat_a_claim, 'CAT_DISPUTA_DEUDA', 'Reclamo por Disputa de Deuda', 'CLAIM',    'Gestión de Disputas', 'HIGH',   v_team_a_pqrs, true),
        (v_tenant_a, v_ccat_a_pet,   'CAT_PAZ_SALVO',      'Petición de Paz y Salvo',    'PETITION', 'Operaciones Clientes', 'MEDIUM', v_team_a_support, false)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO cases.sla_policies (tenant_id, id, name, jurisdiction, pqrs_type, category_id, first_response_minutes, resolution_minutes, legal_reference)
    VALUES (v_tenant_a, v_sla_a_co, 'SLA SINTÉTICO Reclamos (desarrollo)', 'CO', 'CLAIM', v_ccat_a_claim, 60, 21600, 'SINTÉTICO — plazo de ejemplo sin validar por legal')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Caso 1: Reclamo con radicado automático REC-2026-000001 y SLA automático
    IF NOT EXISTS (SELECT 1 FROM cases.pqrs_cases WHERE tenant_id = v_tenant_a AND id = v_case_a1) THEN
        INSERT INTO cases.pqrs_cases (
            tenant_id, id, case_number, contact_id, origin_conversation_id, pqrs_type,
            category_id, sla_policy_id, priority, status, subject, description,
            root_cause_code, product_code, responsible_process, jurisdiction,
            assigned_team_id, assigned_user_id, created_by_user_id
        ) VALUES (
            v_tenant_a, v_case_a1, '', v_contact_a3, v_conv_a3, 'CLAIM',
            v_ccat_a_claim, v_sla_a_co, 'HIGH', 'IN_PROGRESS',
            'Cobro de una deuda ya pagada',
            'El titular afirma haber pagado la obligación y solicita suspender la gestión de cobro y corregir el reporte.',
            'DEBT_ALREADY_PAID', 'CARTERA_CONSUMO', 'Gestión de Disputas', 'CO',
            v_team_a_pqrs, v_u_a_agent, v_u_a_agent
        );
    END IF;

    -- Caso 2: Petición con radicado automático PET-2026-000002
    IF NOT EXISTS (SELECT 1 FROM cases.pqrs_cases WHERE tenant_id = v_tenant_a AND id = v_case_a2) THEN
        INSERT INTO cases.pqrs_cases (
            tenant_id, id, case_number, contact_id, origin_conversation_id, pqrs_type,
            category_id, priority, status, subject, description,
            responsible_process, jurisdiction, assigned_team_id, assigned_user_id, created_by_user_id
        ) VALUES (
            v_tenant_a, v_case_a2, '', v_contact_a1, v_conv_a1, 'PETITION',
            v_ccat_a_pet, 'MEDIUM', 'OPEN',
            'Solicitud de paz y salvo',
            'Cliente solicita envío del paz y salvo por correo verificado.',
            'Operaciones Clientes', 'CO', v_team_a_support, v_u_a_agent, v_u_a_agent
        );
    END IF;

    -- Work Item crítico/bloqueante abierto vinculado a Conv A3 (impide cerrar Conv A3 hasta resolverlo)
    INSERT INTO cases.work_items (
        tenant_id, id, source_type, conversation_id, case_id, title, description,
        process_area, priority, is_blocking_closure, status, assigned_coordinator_id, assigned_team_id, created_by_user_id
    ) VALUES (
        v_tenant_a, v_wi_a1_blocking, 'PQRS_CASE', v_conv_a3, v_case_a1,
        'Confirmar el soporte de pago con la entidad acreedora y suspender la gestión',
        'Requiere confirmación de Gestión de Disputas antes de cerrar la interacción.',
        'Gestión de Disputas', 'CRITICAL', true, 'IN_PROGRESS', v_u_a_supervisor, v_team_a_pqrs, v_u_a_agent
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 10. QA 100%, CALIBRACIÓN INDEPENDIENTE, SENTIMIENTO Y ALERTAS
    -- ========================================================================
    INSERT INTO qa.qa_scorecards (tenant_id, id, code, name, target_subject_type, channel_types, created_by)
    VALUES (v_tenant_a, v_sc_a, 'SC_OMNI_2026', 'Scorecard Calidad Omnicanal 2026', 'HYBRID', ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY']::channel.channel_type[], v_u_a_qa_lead)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.qa_scorecard_versions (tenant_id, id, scorecard_id, version_number, passing_score, status, created_by, calibrated_by, published_at)
    VALUES (v_tenant_a, v_sc_v1_a, v_sc_a, 1, 85.00, 'PUBLISHED', v_u_a_qa_lead, v_u_a_supervisor, v_now - interval '15 days')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.qa_criteria (tenant_id, id, scorecard_version_id, criterion_code, category, description, weight_pct, is_critical_fail, display_order)
    VALUES
        (v_tenant_a, v_crit_a1, v_sc_v1_a, 'CRIT_ID_VERIFY', 'COMPLIANCE', 'Verificación de identidad y protección PII', 40.00, true,  1),
        (v_tenant_a, v_crit_a2, v_sc_v1_a, 'CRIT_ACCURACY',  'ACCURACY',   'Exactitud de información frente a KB oficial', 40.00, false, 2),
        (v_tenant_a, v_crit_a3, v_sc_v1_a, 'CRIT_EMPATHY',   'EXPERIENCE', 'Tono empático y claridad en la resolución',   20.00, false, 3)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.qa_evaluations (tenant_id, id, conversation_id, scorecard_version_id, evaluated_subject_type, evaluated_ai_agent_id, evaluator_type, evaluation_status, total_score, passed, summary_notes)
    VALUES (v_tenant_a, v_qaeval_a1, v_conv_a1, v_sc_v1_a, 'AI_AGENT', v_ai_agent_a, 'AI_AUTOMATED', 'COMPLETED', 96.00, true, 'Evaluación automática IA: cita exacta y tono adecuado.')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.qa_evaluations (tenant_id, id, conversation_id, scorecard_version_id, evaluated_subject_type, evaluated_user_id, evaluator_type, evaluation_status, total_score, passed, summary_notes)
    VALUES (v_tenant_a, v_qaeval_a2, v_conv_a2, v_sc_v1_a, 'HUMAN_AGENT', v_u_a_agent, 'AI_AUTOMATED', 'CALIBRATED', 92.50, true, 'Asesora explicó las opciones de acuerdo sin presionar al deudor.')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    IF NOT EXISTS (SELECT 1 FROM qa.qa_calibrations WHERE tenant_id = v_tenant_a AND evaluation_id = v_qaeval_a2) THEN
        INSERT INTO qa.qa_calibrations (tenant_id, evaluation_id, reviewer_user_id, is_independent_calibration, calibrated_score, score_delta, agreement_status, disagreement_notes)
        VALUES (v_tenant_a, v_qaeval_a2, v_u_a_qa_lead, true, 94.00, 1.50, 'FULL_AGREEMENT', 'Calibración independiente conforme.');
    END IF;

    IF NOT EXISTS (SELECT 1 FROM qa.sentiment_events WHERE tenant_id = v_tenant_a AND conversation_id = v_conv_a3) THEN
        INSERT INTO qa.sentiment_events (tenant_id, conversation_id, modality, sentiment_label, sentiment_score, frustration_score, urgency_score, escalation_risk_score, model_version, evidence_excerpt)
        VALUES (v_tenant_a, v_conv_a3, 'VOICE_TONE', 'NEGATIVE', -0.7400, 0.8200, 0.9100, 0.8600, 'sentiment-es-v3', 'ya pagué, necesito que revisen');

        INSERT INTO qa.alerts (tenant_id, alert_type, severity, status, conversation_id, case_id, queue_id, assigned_supervisor_id, title, reason_summary)
        VALUES (v_tenant_a, 'SENTIMENT_ESCALATION', 'HIGH', 'OPEN', v_conv_a3, v_case_a1, v_queue_a_pqrs, v_u_a_supervisor, 'Alto riesgo de escalamiento en disputa de deuda', 'Frustración 0.82 y urgencia 0.91 detectadas en llamada activa.');
    END IF;

    -- ========================================================================
    -- 11. WFM: FORECAST MODELS, RUNS, POINTS Y ACTUALS (PARA WAPE / BIAS / MAE)
    -- ========================================================================
    INSERT INTO wfm.forecast_models (tenant_id, id, code, name, algorithm_family, target_metric, interval_minutes, is_baseline, created_by)
    VALUES
        (v_tenant_a, v_fm_a_lgbm, 'WFM_LGBM_WA_30M',  'LightGBM Demanda WhatsApp 30m', 'LIGHTGBM',       'VOLUME', 30, false, v_u_a_admin),
        (v_tenant_a, v_fm_a_base, 'WFM_NAIVE_WA_30M', 'Baseline Estacional 30m',       'SEASONAL_NAIVE', 'VOLUME', 30, true,  v_u_a_admin)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO wfm.forecast_model_versions (tenant_id, id, forecast_model_id, version_number, backtest_wape, backtest_mase, backtest_bias, beats_baseline, status, approved_by_wfm_user_id)
    VALUES
        (v_tenant_a, v_fmv_a_lgbm, v_fm_a_lgbm, 1, 0.06800, 0.74000,  0.01200, true, 'PRODUCTION', v_u_a_supervisor),
        (v_tenant_a, v_fmv_a_base, v_fm_a_base, 1, 0.14500, 1.00000, -0.03500, false,'PRODUCTION', v_u_a_supervisor)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO wfm.forecast_runs (tenant_id, id, model_version_id, channel_type, queue_id, horizon_start, horizon_end, status, triggered_by_user_id, completed_at)
    VALUES
        (v_tenant_a, v_frun_a_lgbm, v_fmv_a_lgbm, 'WHATSAPP', v_queue_a_wa, v_now - interval '2 hours', v_now, 'COMPLETED', v_u_a_supervisor, v_now - interval '3 hours'),
        (v_tenant_a, v_frun_a_base, v_fmv_a_base, 'WHATSAPP', v_queue_a_wa, v_now - interval '2 hours', v_now, 'COMPLETED', v_u_a_supervisor, v_now - interval '3 hours')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO wfm.forecast_points (tenant_id, forecast_run_id, interval_start, interval_end, predicted_volume, lower_bound_p10, upper_bound_p90, predicted_aht_sec, required_agents_net, required_agents_gross)
    VALUES
        (v_tenant_a, v_frun_a_lgbm, v_now - interval '120 minutes', v_now - interval '90 minutes', 48.00, 40.00, 56.00, 210, 6.0, 8.6),
        (v_tenant_a, v_frun_a_lgbm, v_now - interval '90 minutes',  v_now - interval '60 minutes', 62.00, 52.00, 72.00, 215, 7.5, 10.7),
        (v_tenant_a, v_frun_a_lgbm, v_now - interval '60 minutes',  v_now - interval '30 minutes', 55.00, 46.00, 64.00, 205, 6.8, 9.7),
        (v_tenant_a, v_frun_a_lgbm, v_now - interval '30 minutes',  v_now,                         40.00, 32.00, 48.00, 200, 5.0, 7.1),
        (v_tenant_a, v_frun_a_base, v_now - interval '120 minutes', v_now - interval '90 minutes', 42.00, 34.00, 50.00, 220, 5.5, 7.8),
        (v_tenant_a, v_frun_a_base, v_now - interval '90 minutes',  v_now - interval '60 minutes', 54.00, 45.00, 63.00, 220, 6.8, 9.7),
        (v_tenant_a, v_frun_a_base, v_now - interval '60 minutes',  v_now - interval '30 minutes', 49.00, 40.00, 58.00, 220, 6.1, 8.7),
        (v_tenant_a, v_frun_a_base, v_now - interval '30 minutes',  v_now,                         46.00, 38.00, 54.00, 220, 5.8, 8.3)
    ON CONFLICT (tenant_id, forecast_run_id, interval_start) DO NOTHING;

    IF NOT EXISTS (SELECT 1 FROM wfm.forecast_actuals WHERE tenant_id = v_tenant_a AND queue_id = v_queue_a_wa) THEN
        INSERT INTO wfm.forecast_actuals (tenant_id, channel_type, queue_id, interval_start, interval_end, actual_volume, actual_handled, actual_abandoned, actual_aht_sec, actual_sla_pct)
        VALUES
            (v_tenant_a, 'WHATSAPP', v_queue_a_wa, v_now - interval '120 minutes', v_now - interval '90 minutes', 50, 48, 2, 208, 88.50),
            (v_tenant_a, 'WHATSAPP', v_queue_a_wa, v_now - interval '90 minutes',  v_now - interval '60 minutes', 60, 57, 3, 212, 85.00),
            (v_tenant_a, 'WHATSAPP', v_queue_a_wa, v_now - interval '60 minutes',  v_now - interval '30 minutes', 58, 56, 2, 204, 89.20),
            (v_tenant_a, 'WHATSAPP', v_queue_a_wa, v_now - interval '30 minutes',  v_now,                         38, 37, 1, 198, 92.10);
    END IF;

    -- ========================================================================
    -- 12. AUDIT (HASH-CHAINED SHA-256), RETENTION Y LEGAL HOLD
    -- ========================================================================
    IF NOT EXISTS (SELECT 1 FROM audit.audit_events WHERE tenant_id = v_tenant_a) THEN
        INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, correlation_id)
        VALUES
            (v_tenant_a, 'USER',     v_u_a_admin,      'TENANT_ONBOARDED',       'platform.tenants', v_tenant_a::text, '{"status":"ACTIVE"}'::jsonb, 'Alta inicial tenant de pruebas', 'seed-recaudos-001'),
            (v_tenant_a, 'USER',     v_u_a_supervisor, 'KNOWLEDGE_PUBLISHED',    'knowledge.knowledge_document_versions', v_kver_a1::text, '{"status":"PUBLISHED","version":1}'::jsonb, 'Publicación aprobada con SoD', 'seed-recaudos-002'),
            (v_tenant_a, 'AI_AGENT', v_ai_agent_a,     'AI_AUTOSEND_EXECUTED',   'ai.ai_interactions', v_ai_int_a1::text, '{"auto_sent":true,"groundedness":0.96}'::jsonb, 'Respuesta grounded con cita verificada', 'seed-recaudos-003');
    END IF;


    -- Fase 3: plazos SINTÉTICOS de desarrollo, sin base legal ni aprobación (no inventar normas).
    -- El script 26 los marca SYNTHETIC_PENDING_LEGAL; solo una política APROBADA habilita disposición.
    INSERT INTO audit.retention_policies (tenant_id, data_category, jurisdiction, retention_days, disposition_action, legal_basis, approved_by_legal_user_id)
    VALUES
        (v_tenant_a, 'MESSAGES',     'CO', 1825, 'ARCHIVE_WORM', 'Referencia sintética de desarrollo (CO) — validar con el área legal', NULL),
        (v_tenant_a, 'AUDIT_EVENTS', 'CO', 2555, 'ARCHIVE_WORM', 'Referencia sintética de desarrollo (CO) — validar con el área legal', NULL)
    ON CONFLICT (tenant_id, data_category, jurisdiction) DO NOTHING;

    INSERT INTO audit.legal_holds (tenant_id, id, hold_code, scope_type, target_resource_id, data_category, legal_matter_ref, reason, placed_by_user_id, is_active)
    VALUES (
        v_tenant_a, v_lh_a1, 'LH-2026-DISPUTA-001', 'PQRS_CASE', v_case_a1::text, 'MESSAGES',
        'EXP-SINT-2026-5520', 'Preservación obligatoria de evidencia por disputa de deuda en curso',
        v_u_a_admin, true
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Fase 2: el seed ya no escribe eventos en la Outbox. Los eventos nacen de acciones reales
    -- (API) y los publica el worker; un evento sembrado quedaría como pendiente sin origen real.

END
$$;

SELECT analytics.refresh_executive_views(false);
