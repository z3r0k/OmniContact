-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER — SET DE DATOS DE PRUEBA MULTI-TENANT (IDEMPOTENTE)
-- Crea 2 tenants aislados (Acme Telecomunicaciones Colombia + NovaHealth México) con
-- datos realistas en los 16 schemas de dominio para exploración en DBeaver
-- y validación de reglas de negocio, RAG híbrido (pgvector), RLS y KPIs.
-- ============================================================================

SET client_min_messages = notice;
SET timezone = 'UTC';

DO $$
DECLARE
    -- Tenants fijos deterministas
    v_tenant_a UUID := '11111111-1111-1111-1111-111111111111';
    v_tenant_b UUID := '22222222-2222-2222-2222-222222222222';

    -- Usuarios Tenant A
    v_u_a_admin      UUID := '11111111-0001-0001-0001-000000000001';
    v_u_a_supervisor UUID := '11111111-0001-0001-0001-000000000002';
    v_u_a_agent      UUID := '11111111-0001-0001-0001-000000000003';
    v_u_a_kb_editor  UUID := '11111111-0001-0001-0001-000000000004';
    v_u_a_qa_lead    UUID := '11111111-0001-0001-0001-000000000005';

    -- Usuarios Tenant B
    v_u_b_admin      UUID := '22222222-0001-0001-0001-000000000001';
    v_u_b_agent      UUID := '22222222-0001-0001-0001-000000000002';

    -- Roles & Equipos Tenant A
    v_role_a_admin   UUID := '11111111-0002-0001-0001-000000000001';
    v_role_a_sup     UUID := '11111111-0002-0001-0001-000000000002';
    v_role_a_agent   UUID := '11111111-0002-0001-0001-000000000003';
    v_role_a_kb_ed   UUID := '11111111-0002-0001-0001-000000000004';
    v_role_a_qa      UUID := '11111111-0002-0001-0001-000000000005';

    v_team_a_support UUID := '11111111-0003-0001-0001-000000000001';
    v_team_a_pqrs    UUID := '11111111-0003-0001-0001-000000000002';

    -- Canales catálogo
    v_ch_wa          UUID;
    v_ch_web         UUID;
    v_ch_tel         UUID;

    -- Cuentas de canal
    v_acc_a_wa       UUID := '11111111-0004-0001-0001-000000000001';
    v_acc_a_web      UUID := '11111111-0004-0001-0001-000000000002';
    v_acc_a_tel      UUID := '11111111-0004-0001-0001-000000000003';
    v_acc_b_wa       UUID := '22222222-0004-0001-0001-000000000001';

    -- Workforce & Routing
    v_skill_a_es     UUID := '11111111-0005-0001-0001-000000000001';
    v_skill_a_pqrs   UUID := '11111111-0005-0001-0001-000000000002';
    v_queue_a_wa     UUID := '11111111-0005-0002-0001-000000000001';
    v_queue_a_pqrs   UUID := '11111111-0005-0002-0001-000000000002';
    v_queue_b_wa     UUID := '22222222-0005-0002-0001-000000000001';
    v_rpol_a         UUID := '11111111-0005-0003-0001-000000000001';
    v_rpol_v1_a      UUID := '11111111-0005-0003-0001-000000000002';

    -- Contactos CRM
    v_contact_a1     UUID := '11111111-0006-0001-0001-000000000001';
    v_contact_a2     UUID := '11111111-0006-0001-0001-000000000002';
    v_contact_a3     UUID := '11111111-0006-0001-0001-000000000003';
    v_contact_b1     UUID := '22222222-0006-0001-0001-000000000001';
    v_cid_a1_wa      UUID := '11111111-0006-0002-0001-000000000001';

    -- Knowledge Studio & RAG
    v_kcat_a_pol     UUID := '11111111-0007-0001-0001-000000000001';
    v_kcol_a_sop     UUID := '11111111-0007-0002-0001-000000000001';
    v_kdoc_a1        UUID := '11111111-0007-0003-0001-000000000001';
    v_kdoc_a2        UUID := '11111111-0007-0003-0001-000000000002';
    v_kver_a1        UUID := '11111111-0007-0004-0001-000000000001';
    v_kver_a2        UUID := '11111111-0007-0004-0001-000000000002';
    v_kchk_a1_1      UUID := '11111111-0007-0005-0001-000000000001';
    v_kchk_a1_2      UUID := '11111111-0007-0005-0001-000000000002';
    v_kchk_a2_1      UUID := '11111111-0007-0005-0001-000000000003';

    v_vec_refund     vector(1536);
    v_vec_dispute    vector(1536);
    v_vec_token      vector(1536);

    -- AI Agents & Governance
    v_prov_a         UUID := '11111111-0008-0001-0001-000000000001';
    v_dep_a_llm      UUID := '11111111-0008-0002-0001-000000000001';
    v_dep_a_emb      UUID := '11111111-0008-0002-0001-000000000002';
    v_ai_agent_a     UUID := '11111111-0008-0003-0001-000000000001';
    v_ai_prompt_a    UUID := '11111111-0008-0004-0001-000000000001';
    v_ai_prompt_v1_a UUID := '11111111-0008-0004-0001-000000000002';
    v_ai_ag_v1_a     UUID := '11111111-0008-0005-0001-000000000001';
    v_ai_int_a1      UUID := '11111111-0008-0006-0001-000000000001';
    v_ai_int_a2      UUID := '11111111-0008-0006-0001-000000000002';

    -- Conversaciones
    v_conv_a1        UUID := '11111111-0009-0001-0001-000000000001';
    v_conv_a2        UUID := '11111111-0009-0001-0001-000000000002';
    v_conv_a3        UUID := '11111111-0009-0001-0001-000000000003';
    v_conv_a4        UUID := '11111111-0009-0001-0001-000000000004';
    v_conv_b1        UUID := '22222222-0009-0001-0001-000000000001';

    v_call_a3        UUID := '11111111-0009-0002-0001-000000000001';
    v_tr_a3          UUID := '11111111-0009-0002-0001-000000000002';

    -- Cases / PQRS / Work Items
    v_ccat_a_claim   UUID := '11111111-0010-0001-0001-000000000001';
    v_ccat_a_pet     UUID := '11111111-0010-0001-0001-000000000002';
    v_sla_a_co       UUID := '11111111-0010-0002-0001-000000000001';
    v_case_a1        UUID := '11111111-0010-0003-0001-000000000001';
    v_case_a2        UUID := '11111111-0010-0003-0001-000000000002';
    v_wi_a1_blocking UUID := '11111111-0010-0004-0001-000000000001';

    -- QA
    v_sc_a           UUID := '11111111-0011-0001-0001-000000000001';
    v_sc_v1_a        UUID := '11111111-0011-0002-0001-000000000001';
    v_crit_a1        UUID := '11111111-0011-0003-0001-000000000001';
    v_crit_a2        UUID := '11111111-0011-0003-0001-000000000002';
    v_crit_a3        UUID := '11111111-0011-0003-0001-000000000003';
    v_qaeval_a1      UUID := '11111111-0011-0004-0001-000000000001';
    v_qaeval_a2      UUID := '11111111-0011-0004-0001-000000000002';

    -- WFM
    v_fm_a_lgbm      UUID := '11111111-0012-0001-0001-000000000001';
    v_fm_a_base      UUID := '11111111-0012-0001-0001-000000000002';
    v_fmv_a_lgbm     UUID := '11111111-0012-0002-0001-000000000001';
    v_fmv_a_base     UUID := '11111111-0012-0002-0001-000000000002';
    v_frun_a_lgbm    UUID := '11111111-0012-0003-0001-000000000001';
    v_frun_a_base    UUID := '11111111-0012-0003-0001-000000000002';

    -- Audit / Legal Hold
    v_lh_a1          UUID := '11111111-0014-0001-0001-000000000001';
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
        (v_tenant_a, 'acme-fin-co',    'Acme Telecomunicaciones Colombia S.A.S.', 'Acme Telecomunicaciones', 'ACTIVE', 'America/Bogota', 'es-CO', 'CO', 'TELCO',    'us-east-1', 'kms://projects/omnicontact/keys/tenant-acme-co'),
        (v_tenant_b, 'nova-health-mx', 'NovaHealth México S.A. de C.V.', 'NovaHealth MX',     'ACTIVE', 'America/Mexico_City', 'es-MX', 'MX', 'HEALTHCARE', 'us-east-1', 'kms://projects/omnicontact/keys/tenant-nova-mx')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO platform.tenant_settings (tenant_id, setting_key, setting_value, version)
    VALUES
        (v_tenant_a, 'ai.autosend_min_groundedness', '{"threshold": 0.85, "requireVerifiedCitation": true}'::jsonb, 1),
        (v_tenant_a, 'fcr.recontact_window_hours',   '{"hours": 72}'::jsonb, 1),
        (v_tenant_b, 'ai.autosend_min_groundedness', '{"threshold": 0.90, "requireVerifiedCitation": true}'::jsonb, 1)
    ON CONFLICT (tenant_id, setting_key, version) DO NOTHING;

    INSERT INTO platform.tenant_domains (tenant_id, domain_name, is_primary, is_verified, verified_at)
    VALUES
        (v_tenant_a, 'soporte.acmefin.co',    true, true, now() - interval '30 days'),
        (v_tenant_b, 'ayuda.novahealth.mx',   true, true, now() - interval '15 days')
    ON CONFLICT (domain_name) DO NOTHING;

    IF NOT EXISTS (SELECT 1 FROM platform.subscriptions WHERE tenant_id = v_tenant_a) THEN
        INSERT INTO platform.subscriptions (tenant_id, plan_code, status, seat_limit, monthly_ai_token_quota, monthly_storage_gb_quota)
        VALUES (v_tenant_a, 'ENTERPRISE_AI_PRO', 'ACTIVE', 120, 50000000, 500);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM platform.subscriptions WHERE tenant_id = v_tenant_b) THEN
        INSERT INTO platform.subscriptions (tenant_id, plan_code, status, seat_limit, monthly_ai_token_quota, monthly_storage_gb_quota)
        VALUES (v_tenant_b, 'GROWTH_OMNI', 'ACTIVE', 40, 15000000, 200);
    END IF;

    INSERT INTO platform.feature_flags (tenant_id, flag_key, is_enabled, rollout_percentage)
    VALUES
        (v_tenant_a, 'ai.whatsapp_autosend_v2', true,  100),
        (v_tenant_a, 'routing.hybrid_ml',       true,  50),
        (v_tenant_b, 'ai.whatsapp_autosend_v2', false, 0)
    ON CONFLICT (tenant_id, flag_key) DO NOTHING;

    -- ========================================================================
    -- 2. IAM: USUARIOS, MEMBRESÍAS, ROLES, PERMISOS Y EQUIPOS
    -- ========================================================================
    INSERT INTO iam.users (id, email, full_name, locale, timezone, mfa_enabled)
    VALUES
        (v_u_a_admin,      'admin@acmefin.co',      'Laura Gómez',      'es-CO', 'America/Bogota',      true),
        (v_u_a_supervisor, 'supervisor@acmefin.co', 'Diego Pardo',      'es-CO', 'America/Bogota',      true),
        (v_u_a_agent,      'agente1@acmefin.co',    'Camila Rojas',     'es-CO', 'America/Bogota',      true),
        (v_u_a_kb_editor,  'kb.editor@acmefin.co',  'Mateo Herrera',    'es-CO', 'America/Bogota',      true),
        (v_u_a_qa_lead,    'qa.lead@acmefin.co',    'Valentina Castro', 'es-CO', 'America/Bogota',      true),
        (v_u_b_admin,      'admin@novahealth.mx',   'Roberto Silva',    'es-MX', 'America/Mexico_City', true),
        (v_u_b_agent,      'agente@novahealth.mx',  'Fernanda Vega',    'es-MX', 'America/Mexico_City', true)
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO iam.user_tenant_memberships (tenant_id, user_id, membership_status, employee_code, job_title)
    VALUES
        (v_tenant_a, v_u_a_admin,      'ACTIVE', 'ACME-001', 'Tenant Administrator'),
        (v_tenant_a, v_u_a_supervisor, 'ACTIVE', 'ACME-002', 'Operations Supervisor & KB Publisher'),
        (v_tenant_a, v_u_a_agent,      'ACTIVE', 'ACME-003', 'Senior Omnichannel Advisor'),
        (v_tenant_a, v_u_a_kb_editor,  'ACTIVE', 'ACME-004', 'Knowledge Specialist'),
        (v_tenant_a, v_u_a_qa_lead,    'ACTIVE', 'ACME-005', 'QA Calibration Lead'),
        (v_tenant_b, v_u_b_admin,      'ACTIVE', 'NOVA-001', 'Tenant Administrator'),
        (v_tenant_b, v_u_b_agent,      'ACTIVE', 'NOVA-002', 'Patient Care Advisor')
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
        (v_tenant_a, v_team_a_pqrs,    'Gestión PQRS y Reclamos de Servicio', 'PQRS_TEL', v_u_a_supervisor)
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
        (v_tenant_a, v_acc_a_wa,  v_ch_wa,  'WHATSAPP',  'META_CLOUD_API', 'WhatsApp Oficial Acme CO', 'wa_acme_co_001',  '+573001112233', 'kms://secrets/acme/wa_webhook',  'ACTIVE'),
        (v_tenant_a, v_acc_a_web, v_ch_web, 'WEB_CHAT',  'OMNICONTACT_SDK','Widget Portal Clientes',   'web_acme_co_001', 'soporte.acmefin.co', 'kms://secrets/acme/web_sdk', 'ACTIVE'),
        (v_tenant_a, v_acc_a_tel, v_ch_tel, 'TELEPHONY', 'TWILIO_SIP',     'Línea Nacional 018000',    'sip_acme_co_001', '+576015550100', 'kms://secrets/acme/sip_trunk',   'ACTIVE'),
        (v_tenant_b, v_acc_b_wa,  v_ch_wa,  'WHATSAPP',  'META_CLOUD_API', 'WhatsApp NovaHealth MX',   'wa_nova_mx_001',  '+525511223344', 'kms://secrets/nova/wa_webhook',  'ACTIVE')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO channel.channel_account_secrets_refs (tenant_id, channel_account_id, secret_purpose, secret_manager_uri, kms_key_id)
    VALUES
        (v_tenant_a, v_acc_a_wa, 'API_TOKEN', 'sm://omnicontact/acme/meta-wa-token', 'kms-acme-v1'),
        (v_tenant_b, v_acc_b_wa, 'API_TOKEN', 'sm://omnicontact/nova/meta-wa-token', 'kms-nova-v1')
    ON CONFLICT (tenant_id, channel_account_id, secret_purpose) DO NOTHING;

    -- ========================================================================
    -- 4. WORKFORCE & SMART ROUTING
    -- ========================================================================
    INSERT INTO workforce.skills (tenant_id, id, code, name, category)
    VALUES
        (v_tenant_a, v_skill_a_es,   'LANG_ES_CO', 'Español Colombia',    'LANGUAGE'),
        (v_tenant_a, v_skill_a_pqrs, 'TEL_PQRS',   'PQRS de Servicios Móviles y Hogar', 'COMPLIANCE')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO workforce.user_skills (tenant_id, user_id, skill_id, proficiency_level, is_certified)
    VALUES
        (v_tenant_a, v_u_a_agent, v_skill_a_es,   5, true),
        (v_tenant_a, v_u_a_agent, v_skill_a_pqrs, 4, true)
    ON CONFLICT (tenant_id, user_id, skill_id) DO NOTHING;

    INSERT INTO workforce.queues (tenant_id, id, code, name, channel_types, required_skill_ids, sla_target_sec, max_wait_sec)
    VALUES
        (v_tenant_a, v_queue_a_wa,   'Q_WA_SUPPORT', 'Cola WhatsApp Soporte',     ARRAY['WHATSAPP','WEB_CHAT']::channel.channel_type[], ARRAY[v_skill_a_es], 45, 300),
        (v_tenant_a, v_queue_a_pqrs, 'Q_PQRS_REG',   'Cola PQRS Regulatorio',     ARRAY['TELEPHONY','WHATSAPP','EMAIL']::channel.channel_type[], ARRAY[v_skill_a_pqrs], 30, 240),
        (v_tenant_b, v_queue_b_wa,   'Q_NOVA_WA',    'Cola Pacientes WhatsApp',   ARRAY['WHATSAPP']::channel.channel_type[], '{}', 60, 360)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO workforce.queue_members (tenant_id, queue_id, user_id, max_concurrent_chats, max_concurrent_calls)
    VALUES
        (v_tenant_a, v_queue_a_wa,   v_u_a_agent, 3, 1),
        (v_tenant_a, v_queue_a_pqrs, v_u_a_agent, 2, 1),
        (v_tenant_b, v_queue_b_wa,   v_u_b_agent, 3, 1)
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
        (v_tenant_a, v_contact_a3, 'CUST-CO-1003', 'Andrés Torres',   'Andrés',  'Torres',   'Comercial Bogotá',  'es-CO', 'TELEPHONY', v_now - interval '10 minutes'),
        (v_tenant_b, v_contact_b1, 'PAT-MX-9001',  'Mariana López',   'Mariana', 'López',    NULL,                'es-MX', 'WHATSAPP',  v_now - interval '20 minutes')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO crm.contact_identities (tenant_id, id, contact_id, identity_type, raw_value, normalized_value, source_channel, is_primary, is_verified, verified_at)
    VALUES
        (v_tenant_a, v_cid_a1_wa, v_contact_a1, 'WHATSAPP_ID', '+57 310 555 0101', '+573105550101', 'WHATSAPP', true, true, v_now - interval '10 days')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO crm.contact_identities (tenant_id, contact_id, identity_type, raw_value, normalized_value, source_channel, is_primary, is_verified, verified_at)
    VALUES
        (v_tenant_a, v_contact_a1, 'EMAIL',       'carlos.mendoza@andes.co', 'carlos.mendoza@andes.co', 'EMAIL',     false, true,  v_now - interval '10 days'),
        (v_tenant_a, v_contact_a2, 'EMAIL',       'sofia.ramirez@mail.co',   'sofia.ramirez@mail.co',   'WEB_CHAT',  true,  true,  v_now - interval '5 days'),
        (v_tenant_a, v_contact_a3, 'PHONE_E164',  '+573155550303',           '+573155550303',           'TELEPHONY', true,  true,  v_now - interval '2 days'),
        (v_tenant_b, v_contact_b1, 'WHATSAPP_ID', '+525555550909',           '+525555550909',           'WHATSAPP',  true,  true,  v_now - interval '3 days')
    ON CONFLICT (tenant_id, contact_id, identity_type, normalized_value) DO NOTHING;

    INSERT INTO crm.contact_segments (tenant_id, contact_id, segment_code, segment_name)
    VALUES
        (v_tenant_a, v_contact_a1, 'HOGAR_PREMIUM', 'Cliente Hogar Premium'),
        (v_tenant_a, v_contact_a3, 'PYME_CORP',  'Empresa PyME'),
        (v_tenant_b, v_contact_b1, 'PLAN_PLUS',  'Plan Salud Plus')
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
    VALUES (v_tenant_a, v_kcat_a_pol, 'POL_FACTURACION', 'Políticas de Facturación y Devoluciones')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO knowledge.knowledge_collections (tenant_id, id, code, name, owner_user_id)
    VALUES (v_tenant_a, v_kcol_a_sop, 'COL_SOPORTE_TEL', 'Base Oficial Soporte Móvil y Hogar', v_u_a_supervisor)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO knowledge.knowledge_documents (tenant_id, id, collection_id, category_id, document_code, title, document_type, owner_id, created_by)
    VALUES
        (v_tenant_a, v_kdoc_a1, v_kcol_a_sop, v_kcat_a_pol, 'DOC-POL-DEVOLUCION-01', 'Política Oficial de Devoluciones y Reclamos de Facturación', 'POLICY',    v_u_a_supervisor, v_u_a_kb_editor),
        (v_tenant_a, v_kdoc_a2, v_kcol_a_sop, v_kcat_a_pol, 'DOC-PROC-INTERNET-02',    'Procedimiento de Diagnóstico de Fallas de Internet Hogar',         'PROCEDURE', v_u_a_supervisor, v_u_a_kb_editor)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Versión 1 del Doc 1: creada por kb_editor, aprobada y publicada por supervisor (SoD)
    IF NOT EXISTS (SELECT 1 FROM knowledge.knowledge_document_versions WHERE tenant_id = v_tenant_a AND id = v_kver_a1) THEN
        INSERT INTO knowledge.knowledge_document_versions (
            tenant_id, id, document_id, version_number, original_file_name, original_mime_type,
            original_storage_uri, original_sha256, title, document_type, owner_id, category_id,
            allowed_roles, allowed_channels, valid_from, status, approval_status,
            content_markdown, embedding_model_version, created_by
        ) VALUES (
            v_tenant_a, v_kver_a1, v_kdoc_a1, 1, 'politica_devoluciones_facturacion_2026.pdf', 'application/pdf',
            's3://acme-kb/politica_devoluciones_facturacion_2026.pdf', encode(digest('politica_devoluciones_facturacion_2026_v1', 'sha256'), 'hex'),
            'Política Oficial de Devoluciones y Reclamos de Facturación', 'POLICY', v_u_a_supervisor, v_kcat_a_pol,
            ARRAY['AGENT', 'SUPERVISOR', 'AI_BOT'], ARRAY['WHATSAPP', 'WEB_CHAT', 'TELEPHONY']::channel.channel_type[],
            v_now - interval '5 days', 'DRAFT', 'SUBMITTED',
            '# Política de Devoluciones\nLos cobros duplicados en la factura se devuelven como saldo a favor en un plazo máximo de 5 días hábiles tras validar el soporte. Si el cliente desconoce un cargo, se suspende el cobro en disputa mientras se revisa.',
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
            v_tenant_a, v_kver_a2, v_kdoc_a2, 1, 'guia_diagnostico_internet_hogar.md', 'text/markdown',
            's3://acme-kb/guia_diagnostico_internet_hogar.md', encode(digest('guia_diagnostico_internet_hogar_v1', 'sha256'), 'hex'),
            'Procedimiento de Diagnóstico de Fallas de Internet Hogar', 'PROCEDURE', v_u_a_supervisor, v_kcat_a_pol,
            ARRAY['AGENT', 'SUPERVISOR', 'AI_BOT'], ARRAY['WHATSAPP', 'WEB_CHAT']::channel.channel_type[],
            v_now - interval '5 days', 'DRAFT', 'SUBMITTED',
            '# Diagnóstico de Internet Hogar\nEn la App Móvil, sección Mis Servicios > Diagnóstico, revisa el estado del módem; si la luz de internet está en rojo, reinícialo y, si la falla continúa, agenda una visita técnica.',
            'text-embedding-004', v_u_a_kb_editor
        );

        UPDATE knowledge.knowledge_document_versions SET status = 'IN_REVIEW' WHERE tenant_id = v_tenant_a AND id = v_kver_a2;
        UPDATE knowledge.knowledge_document_versions SET status = 'APPROVED', approved_by = v_u_a_supervisor, approval_status = 'APPROVED' WHERE tenant_id = v_tenant_a AND id = v_kver_a2;
        UPDATE knowledge.knowledge_document_versions SET status = 'PUBLISHED', published_by = v_u_a_supervisor WHERE tenant_id = v_tenant_a AND id = v_kver_a2;
    END IF;

    -- Chunks semánticos + embeddings 1536d deterministas
    INSERT INTO knowledge.document_chunks (tenant_id, id, document_id, document_version_id, chunk_index, section_title, content_text, token_count, page_number, allowed_roles, allowed_channels)
    VALUES
        (v_tenant_a, v_kchk_a1_1, v_kdoc_a1, v_kver_a1, 0, 'Plazos de Devolución por Cobro Duplicado',
         'Los cobros duplicados en la factura de servicios móviles u hogar se devuelven como saldo a favor en un plazo máximo de 5 días hábiles una vez validado el soporte de pago.',
         42, 1, ARRAY['AGENT', 'SUPERVISOR', 'AI_BOT'], ARRAY['WHATSAPP', 'WEB_CHAT', 'TELEPHONY']::channel.channel_type[]),
        (v_tenant_a, v_kchk_a1_2, v_kdoc_a1, v_kver_a1, 1, 'Reclamos por Cargos No Reconocidos en la Factura',
         'Ante cualquier cargo no reconocido en la factura, se suspende el cobro en disputa y se radica reclamo formal PQRS; el plazo de respuesta lo fija la política SLA vigente.',
         45, 2, ARRAY['AGENT', 'SUPERVISOR', 'AI_BOT'], ARRAY['WHATSAPP', 'WEB_CHAT', 'TELEPHONY']::channel.channel_type[]),
        (v_tenant_a, v_kchk_a2_1, v_kdoc_a2, v_kver_a2, 0, 'Pasos para Diagnosticar el Internet Hogar',
         'Para diagnosticar el internet hogar ingresa a la App Móvil Acme, ve a Mis Servicios, elige Diagnóstico y sigue los pasos de reinicio del módem antes de agendar una visita técnica.',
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
    VALUES (v_tenant_a, v_prov_a, 'GOOGLE_VERTEX', 'Google Cloud Vertex AI', 'us-central1', true, true, 'sm://omnicontact/acme/vertex-sa', true)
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

    -- Conv A2: Web Chat iniciada por Bot con handoff a agente humano Camila (resuelta FCR)
    INSERT INTO conversation.conversations (
        tenant_id, id, contact_id, channel_account_id, channel_type, status, priority, queue_id,
        assigned_user_id, active_ai_agent_id, detected_intent, intent_complexity, is_bot_handled,
        had_human_handoff, is_recontact, is_fcr_eligible, is_resolved_first_contact, transfer_count,
        talk_duration_sec, hold_duration_sec, acw_duration_sec, wait_duration_sec, sla_target_sec, sla_met,
        started_at, first_response_at, queued_at, assigned_at, resolved_at, closed_at, last_message_at
    ) VALUES (
        v_tenant_a, v_conv_a2, v_contact_a2, v_acc_a_web, 'WEB_CHAT', 'CLOSED', 'MEDIUM', v_queue_a_wa,
        v_u_a_agent, v_ai_agent_a, 'SERVICE_OUTAGE_REPORT', 'STANDARD', true,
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
        'BILLING_INQUIRY', 'SIMPLE', 190, 45, false, v_now - interval '1 hour'
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Conv B1: Tenant B (aislada)
    INSERT INTO conversation.conversations (
        tenant_id, id, contact_id, channel_account_id, channel_type, status, priority, queue_id,
        assigned_user_id, detected_intent, intent_complexity, is_fcr_eligible, is_resolved_first_contact,
        talk_duration_sec, acw_duration_sec, wait_duration_sec, sla_target_sec, sla_met,
        started_at, first_response_at, resolved_at, last_message_at
    ) VALUES (
        v_tenant_b, v_conv_b1, v_contact_b1, v_acc_b_wa, 'WHATSAPP', 'RESOLVED', 'MEDIUM', v_queue_b_wa,
        v_u_b_agent, 'APPOINTMENT_RESCHEDULE', 'STANDARD', true, true,
        180, 30, 15, 60, true,
        v_now - interval '1 hour', v_now - interval '59 minutes', v_now - interval '50 minutes', v_now - interval '50 minutes'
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
            'De acuerdo con nuestra Política Oficial de Devoluciones, el cobro duplicado en la factura se devuelve como saldo a favor en un máximo de 5 días hábiles tras validar el soporte.',
            '{"retrievalTop1": 0.94, "lexicalMatch": true}'::jsonb, 0.9600, true,
            false, true, false, 620, 110, 480, 0.001325
        );

        INSERT INTO ai.ai_source_citations (
            tenant_id, ai_interaction_id, document_id, document_version_id, chunk_id,
            citation_rank, section_locator, page_or_sheet_locator, supporting_snippet,
            retrieval_score, rerank_score, grounding_verified, acl_verified
        ) VALUES (
            v_tenant_a, v_ai_int_a1, v_kdoc_a1, v_kver_a1, v_kchk_a1_1,
            1, 'Plazos de Devolución por Cobro Duplicado', 'Página 1',
            'Los cobros duplicados en la factura de servicios móviles u hogar se devuelven como saldo a favor en un plazo máximo de 5 días hábiles...',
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
            v_ai_prompt_v1_a, 'policy-v2.0', 'SERVICE_OUTAGE_REPORT', 'MEDIUM', 'LEVEL_B_ASSISTED', 'HANDOFF_HUMAN',
            true,
            'El cliente reporta que el internet hogar no funciona tras reiniciar el módem; se recomienda transferir a soporte técnico para agendar visita.',
            0.8800, true, true, false, false, 780, 95, 530, 0.001450
        );
    END IF;

    -- Mensajes particionados (Tenant A y Tenant B)
    IF NOT EXISTS (SELECT 1 FROM conversation.messages WHERE tenant_id = v_tenant_a AND conversation_id = v_conv_a1) THEN
        INSERT INTO conversation.messages (tenant_id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_contact_id, body_text, sent_at, created_at)
        VALUES (v_tenant_a, v_conv_a1, v_acc_a_wa, 'WHATSAPP', 'INBOUND', 'CONTACT', v_contact_a1, 'Hola, en mi factura me cobraron dos veces el plan. ¿Cuánto demora la devolución?', v_now - interval '3 hours', v_now - interval '3 hours');

        INSERT INTO conversation.messages (tenant_id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_ai_agent_id, ai_interaction_id, body_text, sent_at, created_at)
        VALUES (v_tenant_a, v_conv_a1, v_acc_a_wa, 'WHATSAPP', 'OUTBOUND', 'AI_AGENT', v_ai_agent_a, v_ai_int_a1, 'De acuerdo con nuestra Política Oficial de Devoluciones, el cobro duplicado en la factura se devuelve como saldo a favor en un máximo de 5 días hábiles tras validar el soporte.', v_now - interval '2 hours 59 minutes', v_now - interval '2 hours 59 minutes');
    END IF;

    IF NOT EXISTS (SELECT 1 FROM conversation.messages WHERE tenant_id = v_tenant_a AND conversation_id = v_conv_a2) THEN
        INSERT INTO conversation.messages (tenant_id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_contact_id, body_text, sent_at, created_at)
        VALUES (v_tenant_a, v_conv_a2, v_acc_a_web, 'WEB_CHAT', 'INBOUND', 'CONTACT', v_contact_a2, 'No tengo internet en la casa desde ayer, ya reinicié el módem y sigue la luz roja.', v_now - interval '2 hours', v_now - interval '2 hours');

        INSERT INTO conversation.messages (tenant_id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_user_id, body_text, sent_at, created_at)
        VALUES (v_tenant_a, v_conv_a2, v_acc_a_web, 'WEB_CHAT', 'OUTBOUND', 'HUMAN_AGENT', v_u_a_agent, 'Hola Sofía, soy Camila. Revisé tu servicio y agendé una visita técnica para mañana en la mañana.', v_now - interval '1 hour 55 minutes', v_now - interval '1 hour 55 minutes');
    END IF;

    IF NOT EXISTS (SELECT 1 FROM conversation.messages WHERE tenant_id = v_tenant_b AND conversation_id = v_conv_b1) THEN
        INSERT INTO conversation.messages (tenant_id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_contact_id, body_text, sent_at, created_at)
        VALUES (v_tenant_b, v_conv_b1, v_acc_b_wa, 'WHATSAPP', 'INBOUND', 'CONTACT', v_contact_b1, 'Necesito reprogramar mi cita médica del viernes.', v_now - interval '1 hour', v_now - interval '1 hour');

        INSERT INTO conversation.messages (tenant_id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_user_id, body_text, sent_at, created_at)
        VALUES (v_tenant_b, v_conv_b1, v_acc_b_wa, 'WHATSAPP', 'OUTBOUND', 'HUMAN_AGENT', v_u_b_agent, 'Con gusto Mariana, tu cita quedó reprogramada para el lunes a las 10:00 AM.', v_now - interval '55 minutes', v_now - interval '55 minutes');
    END IF;

    -- Sesión telefónica + transcripción para Conv A3
    INSERT INTO conversation.call_sessions (tenant_id, id, conversation_id, channel_account_id, provider_call_id, direction, caller_number, callee_number, call_status, recording_consent_status, talk_duration_sec, mos_score, started_at, answered_at)
    VALUES (v_tenant_a, v_call_a3, v_conv_a3, v_acc_a_tel, 'CA-TWILIO-2026-0001', 'INBOUND', '+573155550303', '+576015550100', 'CONNECTED', 'GRANTED', 310, 4.35, v_now - interval '25 minutes', v_now - interval '24 minutes')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO conversation.call_transcripts (tenant_id, id, call_session_id, conversation_id, asr_provider, asr_model_version, full_text, avg_confidence)
    VALUES (v_tenant_a, v_tr_a3, v_call_a3, v_conv_a3, 'GOOGLE_STT', 'chirp-2', 'Cliente: Aparece un cargo de larga distancia internacional que no reconozco en mi factura, necesito que lo suspendan y radicar reclamo.', 0.9620)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 9. CASES / PQRS (RADICADO SECUENCIAL + SLA AUTOMÁTICO) Y WORK ITEM BLOQUEANTE
    -- ========================================================================
    INSERT INTO cases.case_categories (tenant_id, id, code, name, pqrs_type, responsible_process, default_priority, default_owner_team_id, requires_human_review)
    VALUES
        (v_tenant_a, v_ccat_a_claim, 'CAT_CARGO_FACTURA', 'Reclamo por Cargo No Reconocido en la Factura', 'CLAIM',    'Facturación y Cartera', 'HIGH',   v_team_a_pqrs, true),
        (v_tenant_a, v_ccat_a_pet,   'CAT_CERT_SERVICIOS', 'Petición de Certificado de Servicios',    'PETITION', 'Operaciones Clientes', 'MEDIUM', v_team_a_support, false)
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
            'Cargo no reconocido en la factura móvil',
            'El titular reporta un cargo de larga distancia internacional no autorizado y solicita suspender el cobro y ajustarlo.',
            'UNRECOGNIZED_INTL_CALLS', 'MOVIL_POSPAGO', 'Facturación y Cartera', 'CO',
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
            'Solicitud de certificado de servicios contratados',
            'Cliente solicita envío del certificado de servicios por correo verificado.',
            'Operaciones Clientes', 'CO', v_team_a_support, v_u_a_agent, v_u_a_agent
        );
    END IF;

    -- Work Item crítico/bloqueante abierto vinculado a Conv A3 (impide cerrar Conv A3 hasta resolverlo)
    INSERT INTO cases.work_items (
        tenant_id, id, source_type, conversation_id, case_id, title, description,
        process_area, priority, is_blocking_closure, status, assigned_coordinator_id, assigned_team_id, created_by_user_id
    ) VALUES (
        v_tenant_a, v_wi_a1_blocking, 'PQRS_CASE', v_conv_a3, v_case_a1,
        'Confirmar ajuste del cargo y bloqueo de larga distancia internacional',
        'Requiere confirmación de Facturación y Cartera antes de cerrar la interacción.',
        'Facturación y Cartera', 'CRITICAL', true, 'IN_PROGRESS', v_u_a_supervisor, v_team_a_pqrs, v_u_a_agent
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
    VALUES (v_tenant_a, v_qaeval_a2, v_conv_a2, v_sc_v1_a, 'HUMAN_AGENT', v_u_a_agent, 'AI_AUTOMATED', 'CALIBRATED', 92.50, true, 'Asesora resolvió en primer contacto y agendó la visita técnica.')
    ON CONFLICT (tenant_id, id) DO NOTHING;

    IF NOT EXISTS (SELECT 1 FROM qa.qa_calibrations WHERE tenant_id = v_tenant_a AND evaluation_id = v_qaeval_a2) THEN
        INSERT INTO qa.qa_calibrations (tenant_id, evaluation_id, reviewer_user_id, is_independent_calibration, calibrated_score, score_delta, agreement_status, disagreement_notes)
        VALUES (v_tenant_a, v_qaeval_a2, v_u_a_qa_lead, true, 94.00, 1.50, 'FULL_AGREEMENT', 'Calibración independiente conforme.');
    END IF;

    IF NOT EXISTS (SELECT 1 FROM qa.sentiment_events WHERE tenant_id = v_tenant_a AND conversation_id = v_conv_a3) THEN
        INSERT INTO qa.sentiment_events (tenant_id, conversation_id, modality, sentiment_label, sentiment_score, frustration_score, urgency_score, escalation_risk_score, model_version, evidence_excerpt)
        VALUES (v_tenant_a, v_conv_a3, 'VOICE_TONE', 'NEGATIVE', -0.7400, 0.8200, 0.9100, 0.8600, 'sentiment-es-v3', 'cargo no reconocido, necesito que lo suspendan');

        INSERT INTO qa.alerts (tenant_id, alert_type, severity, status, conversation_id, case_id, queue_id, assigned_supervisor_id, title, reason_summary)
        VALUES (v_tenant_a, 'SENTIMENT_ESCALATION', 'HIGH', 'OPEN', v_conv_a3, v_case_a1, v_queue_a_pqrs, v_u_a_supervisor, 'Alto riesgo de escalamiento en reclamo por facturación', 'Frustración 0.82 y urgencia 0.91 detectadas en llamada activa.');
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
            (v_tenant_a, 'USER',     v_u_a_admin,      'TENANT_ONBOARDED',       'platform.tenants', v_tenant_a::text, '{"status":"ACTIVE"}'::jsonb, 'Alta inicial tenant de pruebas', 'seed-acme-001'),
            (v_tenant_a, 'USER',     v_u_a_supervisor, 'KNOWLEDGE_PUBLISHED',    'knowledge.knowledge_document_versions', v_kver_a1::text, '{"status":"PUBLISHED","version":1}'::jsonb, 'Publicación aprobada con SoD', 'seed-acme-002'),
            (v_tenant_a, 'AI_AGENT', v_ai_agent_a,     'AI_AUTOSEND_EXECUTED',   'ai.ai_interactions', v_ai_int_a1::text, '{"auto_sent":true,"groundedness":0.96}'::jsonb, 'Respuesta grounded con cita verificada', 'seed-acme-003');
    END IF;

    IF NOT EXISTS (SELECT 1 FROM audit.audit_events WHERE tenant_id = v_tenant_b) THEN
        INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, correlation_id)
        VALUES
            (v_tenant_b, 'USER', v_u_b_admin, 'TENANT_ONBOARDED', 'platform.tenants', v_tenant_b::text, '{"status":"ACTIVE"}'::jsonb, 'Alta inicial NovaHealth MX', 'seed-nova-001');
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
        v_tenant_a, v_lh_a1, 'LH-2026-FACTURA-001', 'PQRS_CASE', v_case_a1::text, 'MESSAGES',
        'EXP-SINT-2026-8891', 'Preservación obligatoria de evidencia por reclamo de facturación en curso',
        v_u_a_admin, true
    )
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Fase 2: el seed ya no escribe eventos en la Outbox. Los eventos nacen de acciones reales
    -- (API) y los publica el worker; un evento sembrado quedaría como pendiente sin origen real.

    RAISE NOTICE 'Set de pruebas multi-tenant cargado correctamente (Acme Telecomunicaciones + NovaHealth MX).';
END
$$;

-- Refrescar vista materializada ejecutiva con los nuevos datos de prueba
SELECT analytics.refresh_executive_views(false);
