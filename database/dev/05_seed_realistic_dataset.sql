-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER — SET DE DATOS SINTÉTICOS REALISTAS (DESARROLLO)
-- Script idempotente para desarrollo y pruebas de aplicación (paginación,
-- búsqueda, RAG híbrido pgvector, KPIs, WFM, QA, PQRS, RLS y auditoría).
--
-- Cobertura (cierre Fase 1, 2026-12-05: antes "100 filas por tabla"):
--   - v_n filas (20) por tabla operativa con nombres y catálogos verosímiles
--     en lugar de etiquetas secuenciales ("Cola #001", "param_001"...).
--   - Volumen principal en Tenant A (Acme Telecomunicaciones: 11111111-1111-1111-1111-111111111111)
--     + registros aislados en Tenant B (NovaHealth MX: 22222222-2222-2222-2222-222222222222)
--     + 3 organizaciones adicionales (sin usuarios) para el selector de tenants.
--   - Cada persona tiene UN solo rol (decisión D-4 de la Fase 1).
--   - TODOS los nombres, documentos, teléfonos y correos son FICTICIOS.
-- ============================================================================

SET client_min_messages = notice;
SET timezone = 'UTC';

DO $$
DECLARE
    v_ta          UUID := '11111111-1111-1111-1111-111111111111';
    v_tb          UUID := '22222222-2222-2222-2222-222222222222';
    v_u_admin     UUID := '11111111-0001-0001-0001-000000000001';
    v_u_sup       UUID := '11111111-0001-0001-0001-000000000002';
    v_u_agent     UUID := '11111111-0001-0001-0001-000000000003';
    v_u_kb_ed     UUID := '11111111-0001-0001-0001-000000000004';
    v_u_qa_lead   UUID := '11111111-0001-0001-0001-000000000005';
    v_u_b_agent   UUID := '22222222-0001-0001-0001-000000000002';

    v_ch_wa       UUID;
    v_ch_web      UUID;
    v_ch_tel      UUID;
    v_ch_email    UUID;
    v_ch_voicebot UUID;

    v_acc_b_wa    UUID := '22222222-0004-0001-0001-000000000001';
    v_queue_b_wa  UUID := '22222222-0005-0002-0001-000000000001';
    v_kver_a1     UUID := '11111111-0007-0004-0001-000000000001';
    v_kdoc_a1     UUID := '11111111-0007-0003-0001-000000000001';
    v_kchk_a1_1   UUID := '11111111-0007-0005-0001-000000000001';
    v_prov_a      UUID := '11111111-0008-0001-0001-000000000001';
    v_dep_a_llm   UUID := '11111111-0008-0002-0001-000000000001';
    v_ai_agent_a  UUID := '11111111-0008-0003-0001-000000000001';
    v_ai_ag_v1_a  UUID := '11111111-0008-0005-0001-000000000001';
    v_ai_pr_v1_a  UUID := '11111111-0008-0004-0001-000000000002';
    v_rpol_v1_a   UUID := '11111111-0005-0003-0001-000000000002';
    v_sc_v1_a     UUID := '11111111-0011-0002-0001-000000000001';
    v_sla_a_co    UUID := '11111111-0010-0002-0001-000000000001';
    v_ccat_a_clm  UUID := '11111111-0010-0001-0001-000000000001';
    v_team_a_sup  UUID := '11111111-0003-0001-0001-000000000001';
    v_queue_a_wa  UUID := '11111111-0005-0002-0001-000000000001';
    v_skill_a_es  UUID := '11111111-0005-0001-0001-000000000001';
    v_frun_a_lgbm UUID := '11111111-0012-0003-0001-000000000001';

    v_n           CONSTANT INT := 20;   -- filas por tabla operativa
    v_now         TIMESTAMPTZ := date_trunc('hour', now());
    v_vec_tail    REAL[] := array_fill(0.001::real, ARRAY[1532]);
    v_first_names TEXT[] := ARRAY['Carlos','Sofía','Andrés','Camila','Mateo','Valentina','Sebastián','Lucía','Diego','Mariana','Alejandro','Paula','Daniel','Isabella','Nicolás','Gabriela','Juan','Natalia','Felipe','Laura'];
    v_last_names  TEXT[] := ARRAY['Gómez','Rodríguez','Martínez','López','García','Pérez','Sánchez','Ramírez','Torres','Flores','Rivera','Castro','Vargas','Mendoza','Rojas','Herrera','Morales','Ortiz','Silva','Delgado'];
    v_intents     TEXT[] := ARRAY['REFUND_POLICY_INQUIRY','SERVICE_OUTAGE_REPORT','TECHNICAL_VISIT_REQUEST','BILLING_INQUIRY','SIM_REPLACEMENT_REQUEST','CERTIFICATE_REQUEST','PLAN_CHANGE_REQUEST','PORTABILITY_REQUEST','PASSWORD_RESET','PLAN_UPGRADE'];
    v_intent_es   TEXT[] := ARRAY['devolución por cobro duplicado en la factura','falla del servicio de internet hogar','agendamiento de visita técnica','consulta de factura y consumo','reposición de SIM por pérdida','certificado de servicios contratados','cambio de plan móvil','portabilidad numérica','restablecimiento de clave de la app','mejora de velocidad del internet hogar'];
    v_cust_msgs   TEXT[] := ARRAY['Hola, en la factura de este mes me cobraron dos veces el plan, ¿me pueden devolver el cobro duplicado?','Desde ayer no tengo internet en la casa, el módem tiene la luz roja.','Necesito que un técnico venga a revisar el decodificador, no carga los canales.','Buenas tardes, ¿me pueden explicar por qué subió el valor de mi factura?','Perdí el celular esta mañana, necesito suspender la línea y pedir una SIM nueva.','Necesito un certificado de los servicios que tengo contratados para un trámite.','Quiero pasarme a un plan con más gigas, ¿qué opciones tengo?','Quiero traer mi número de otro operador, ¿cómo hago la portabilidad?','Bloqueé la clave de la app por intentos fallidos, ¿cómo la restablezco?','¿Qué necesito para subir la velocidad del internet de mi casa?'];
    v_agent_msgs  TEXT[] := ARRAY['Gracias por escribirnos. Validamos tu identidad y radicamos la devolución del cobro duplicado; se verá como saldo a favor en tu próxima factura.','Revisamos tu servicio y hay una falla reportada en tu sector. Te avisaremos por SMS cuando se restablezca.','Agendamos la visita técnica para mañana en la mañana. El técnico se identificará con su carné.','El valor cambió porque terminó el descuento de los primeros meses. Te comparto el detalle de tu factura.','Listo, tu línea quedó suspendida. Puedes reclamar la nueva SIM en un punto de atención con tu documento.','Te enviamos el certificado al correo registrado. Si no lo ves, revisa la carpeta de correo no deseado.','Te comparto los planes disponibles; el cambio se aplica desde tu próximo corte de facturación.','Te enviamos el enlace para iniciar la portabilidad; te avisaremos por SMS cuando quede activa.','Te enviamos un enlace seguro para restablecer la clave. Nunca te pediremos la clave por este medio.','Revisamos la cobertura de tu dirección y hay planes de mayor velocidad. ¿Deseas que te enviemos la oferta?'];
    v_lines       TEXT[] := ARRAY['Móvil','Hogar','Televisión','Empresas'];
    v_line_codes  TEXT[] := ARRAY['MOV','HOG','TV','EMP'];
    v_ch_names    TEXT[] := ARRAY['WhatsApp','Web Chat','Voz','Correo','Voicebot'];   -- mismo orden que (i % 5) de los canales
    v_ch_codes    TEXT[] := ARRAY['WA','WEB','VOZ','MAIL','VB'];
    v_topics      TEXT[] := ARRAY['Políticas','Procedimientos','Productos','Tarifas','Normativa'];
    v_topic_codes TEXT[] := ARRAY['POL','PROC','PROD','TARIF','NORM'];
    v_skill_codes TEXT[] := ARRAY['ESP_NEUTRO','INGLES_CONV','ATENCION_WA','ATENCION_VOZ','CORREO_FORMAL','PLANES_MOVILES','INTERNET_HOGAR','TELEVISION','SOPORTE_TECNICO','PORTABILIDAD','GESTION_PQRS','RETENCION','FACTURACION','EMPRESAS_PYME','CANALES_DIGITALES','HABEAS_DATA','CLIENTES_DIFICILES','VENTA_CRUZADA','AGENDA_VISITAS','NORMATIVA_TELCO'];
    v_skill_names TEXT[] := ARRAY['Español neutro','Inglés conversacional','Atención por WhatsApp','Atención telefónica','Redacción de correo formal','Planes móviles','Internet hogar','Televisión','Soporte técnico','Portabilidad numérica','Gestión de PQRS','Retención de clientes','Facturación','Empresas y PyME','Canales digitales (app y web)','Protección de datos personales','Manejo de clientes difíciles','Venta cruzada responsable','Agendamiento de visitas técnicas','Normativa de telecomunicaciones'];
    v_cat_codes   TEXT[] := ARRAY['CAT_QUE_01','CAT_REC_01','CAT_SUG_01','CAT_FEL_01','CAT_PET_01','CAT_QUE_02','CAT_REC_02','CAT_SUG_02','CAT_FEL_02','CAT_PET_02','CAT_QUE_03','CAT_REC_03','CAT_SUG_03','CAT_FEL_03','CAT_PET_03','CAT_QUE_04','CAT_REC_04','CAT_SUG_04','CAT_FEL_04','CAT_PET_04'];
    v_cat_names   TEXT[] := ARRAY['Queja por mala atención en punto de atención','Reclamo por cobro no reconocido en la factura','Sugerencia sobre la app móvil','Felicitación a un asesor','Solicitud de certificado de servicios','Queja por tiempo de espera en la línea','Reclamo por fallas reiteradas del internet','Sugerencia sobre horarios de visitas técnicas','Felicitación por solución oportuna','Solicitud de paz y salvo','Queja por fallas de la app','Reclamo por cobro de un equipo no entregado','Sugerencia sobre canales digitales','Felicitación por la app','Solicitud de facturas históricas','Queja por información incorrecta','Reclamo por suspensión del servicio','Sugerencia sobre planes','Felicitación por la visita técnica','Solicitud de cambio de fecha de pago'];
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
    -- Tres organizaciones FICTICIAS adicionales (sin usuarios) para el selector de tenants
    INSERT INTO platform.tenants (id, slug, legal_name, display_name, status, default_timezone, default_locale, country_code, industry, data_residency_region, encryption_key_ref)
    VALUES
        (md5('seed-tenant-cordillera')::uuid, 'cordillera-seguros-pe', 'Cordillera Seguros del Perú S.A.', 'Cordillera Seguros', 'ACTIVE',
         'America/Lima', 'es-PE', 'PE', 'INSURANCE', 'us-east-1', 'kms://projects/omnicontact/keys/tenant-cordillera'),
        (md5('seed-tenant-austral')::uuid, 'mercado-austral-cl', 'Mercado Austral SpA', 'Mercado Austral', 'TRIAL',
         'America/Santiago', 'es-CL', 'CL', 'RETAIL', 'us-east-1', 'kms://projects/omnicontact/keys/tenant-austral'),
        (md5('seed-tenant-conecta')::uuid, 'conecta-movil-co', 'Conecta Móvil Colombia S.A.S.', 'Conecta Móvil', 'ACTIVE',
         'America/Bogota', 'es-CO', 'CO', 'TELCO', 'us-east-1', 'kms://projects/omnicontact/keys/tenant-conecta')
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO platform.tenant_settings (tenant_id, id, setting_key, setting_value, version, is_active, updated_by)
    SELECT v_ta, md5('seed100-tsetting-' || t.ord)::uuid, t.k, t.v, 1, true, v_u_admin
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
    SELECT v_ta, md5('seed100-tdomain-' || t.ord)::uuid, t.d, false, t.ok,
           CASE WHEN t.ok THEN v_now - make_interval(days => t.ord) ELSE NULL END
    FROM (VALUES
        (1, 'clientes.acmefin.co', true), (2, 'pqrs.acmefin.co', true), (3, 'ayuda.acmefin.co', true),
        (4, 'empresas.acmefin.co', true), (5, 'hogar.acmefin.co', false)
    ) AS t(ord, d, ok)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO platform.subscriptions (tenant_id, id, plan_code, status, seat_limit, monthly_ai_token_quota, monthly_storage_gb_quota, starts_at)
    SELECT v_ta, md5('seed100-sub-' || t.ord)::uuid, t.plan, t.st, t.seats, t.tokens, t.gb, v_now - make_interval(days => t.days_ago)
    FROM (VALUES
        (1, 'COMPLIANCE_ADDON',   'ACTIVE',  150, 100000,   500,  120),
        (2, 'VOICE_ANALYTICS',    'ACTIVE',  120, 2000000,  800,  60),
        (3, 'GROWTH_OMNI_2025',   'EXPIRED', 80,  5000000,  300,  400)
    ) AS t(ord, plan, st, seats, tokens, gb, days_ago)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO platform.feature_flags (tenant_id, id, flag_key, is_enabled, rollout_percentage, conditions, updated_by)
    SELECT v_ta, md5('seed100-fflag-' || t.ord)::uuid, t.k, t.en, t.pct, t.cond, v_u_admin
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
    -- v_n personas adicionales en Acme y 6 en Nova (nombres ficticios, un rol por persona)
    INSERT INTO iam.users (id, email, full_name, locale, timezone, mfa_enabled, is_active, last_login_at)
    SELECT
        md5('seed100-user-a-' || i)::uuid,
        translate(lower(v_first_names[i] || '.' || v_last_names[1 + ((i * 7 + 3) % 20)]), 'áéíóúñü', 'aeiounu') || '@acmefin.co',
        v_first_names[i] || ' ' || v_last_names[1 + ((i * 7 + 3) % 20)],
        'es-CO', 'America/Bogota', false, true, v_now - make_interval(hours => i % 48)
    FROM generate_series(1, v_n) i
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO iam.users (id, email, full_name, locale, timezone, mfa_enabled, is_active)
    SELECT
        md5('seed100-user-b-' || i)::uuid,
        translate(lower(v_first_names[21 - i] || '.' || v_last_names[1 + ((i * 3 + 11) % 20)]), 'áéíóúñü', 'aeiounu') || '@novahealth.mx',
        v_first_names[21 - i] || ' ' || v_last_names[1 + ((i * 3 + 11) % 20)],
        'es-MX', 'America/Mexico_City', false, true
    FROM generate_series(1, 6) i
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO iam.user_tenant_memberships (tenant_id, id, user_id, membership_status, employee_code, job_title, abac_attributes)
    SELECT
        v_ta,
        md5('seed100-memb-a-' || i)::uuid,
        md5('seed100-user-a-' || i)::uuid,
        'ACTIVE',
        'ACME-' || lpad((100 + i)::text, 4, '0'),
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

    INSERT INTO iam.user_tenant_memberships (tenant_id, id, user_id, membership_status, employee_code, job_title)
    SELECT
        v_tb,
        md5('seed100-memb-b-' || i)::uuid,
        md5('seed100-user-b-' || i)::uuid,
        'ACTIVE',
        'NOVA-' || lpad((100 + i)::text, 4, '0'),
        'Asesor de Atención a Pacientes'
    FROM generate_series(1, 6) i
    ON CONFLICT (tenant_id, user_id) DO NOTHING;

    -- Roles personalizados de ejemplo (creados como lo haría un administrador: is_system_role = false)
    INSERT INTO iam.roles (tenant_id, id, code, name, description, is_system_role)
    VALUES
        (v_ta, md5('seed100-role-a-coord')::uuid, 'COORDINADOR_PQRS', 'Coordinador PQRS',
         'Coordina casos PQRS y tareas con las áreas responsables', false),
        (v_ta, md5('seed100-role-a-wfm')::uuid, 'ANALISTA_WFM', 'Analista WFM',
         'Pronóstico de demanda, dimensionamiento y lectura de indicadores', false)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO iam.role_permissions (tenant_id, id, role_id, permission_id)
    SELECT v_ta, md5('seed100-rperm-' || r.role_key || '-' || p.code)::uuid, md5('seed100-role-a-' || r.role_key)::uuid, p.id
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
    SELECT v_ta, md5('seed100-ura-' || i)::uuid, md5('seed100-user-a-' || i)::uuid, r.id, v_u_admin, false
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
    SELECT v_ta, md5('seed100-team-a-' || t.ord)::uuid, t.name, t.code, t.descr, v_u_sup
    FROM (VALUES
        (1, 'Célula WhatsApp Bogotá',       'CEL_WA_BOG',  'Atención digital por WhatsApp, sede Bogotá'),
        (2, 'Célula Voz Medellín',          'CEL_VOZ_MED', 'Línea nacional y devoluciones de llamada, sede Medellín'),
        (3, 'Retención y Fidelización',     'RETENCION',   'Clientes en riesgo de abandono y ofertas de retención'),
        (4, 'Empresas y PyME',              'EMPRESAS',    'Atención a clientes PyME y corporativos'),
        (5, 'Turno Nocturno',               'NOCTURNO',    'Cobertura 22:00-06:00 para fallas masivas y suspensiones')
    ) AS t(ord, name, code, descr)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO iam.team_members (tenant_id, id, team_id, user_id, team_role)
    SELECT
        v_ta,
        md5('seed100-tmem-' || i)::uuid,
        md5('seed100-team-a-' || (1 + ((i - 1) % 5)))::uuid,
        md5('seed100-user-a-' || i)::uuid,
        CASE WHEN i IN (14, 15) THEN 'LEAD' WHEN i = 17 THEN 'COORDINATOR' ELSE 'MEMBER' END
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, team_id, user_id) DO NOTHING;

    INSERT INTO iam.sessions (tenant_id, id, user_id, refresh_token_hash, ip_address, user_agent, mfa_verified_at, expires_at)
    SELECT
        v_ta,
        md5('seed100-sess-' || i)::uuid,
        md5('seed100-user-a-' || i)::uuid,
        encode(digest('refresh-token-acme-' || i, 'sha256'), 'hex'),
        ('10.20.' || (i / 256) || '.' || (1 + (i % 250)))::inet,
        'OmniContact-AgentDesktop/2.4 (Linux x86_64)',
        v_now - make_interval(hours => i % 24),
        v_now + interval '7 days'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO iam.api_clients (tenant_id, id, name, client_id, client_secret_ref, allowed_scopes, rate_limit_rpm, created_by)
    SELECT v_ta, md5('seed100-apicl-' || t.ord)::uuid, t.name, t.cid, 'sm://omnicontact/acme/api-client-' || t.cid, t.scopes, t.rpm, v_u_admin
    FROM (VALUES
        (1, 'Sistema de facturación — consulta de servicios', 'acme-facturacion',  ARRAY['crm:read'], 1200),
        (2, 'Portal de autogestión — radicación PQRS', 'acme-portal-pqrs',   ARRAY['cases:write','crm:read'], 600),
        (3, 'Data lake corporativo — extracción diaria', 'acme-datalake',   ARRAY['conversations:read'], 300)
    ) AS t(ord, name, cid, scopes, rpm)
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO iam.service_accounts (tenant_id, id, name, code, description, role_id, key_secret_ref)
    SELECT v_ta, md5('seed100-svcacc-' || t.ord)::uuid, t.name, t.code, t.descr, NULL, 'sm://omnicontact/acme/svc-' || lower(t.code)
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
        md5('seed100-chacc-' || i)::uuid,
        CASE i % 5 WHEN 0 THEN v_ch_wa WHEN 1 THEN v_ch_web WHEN 2 THEN v_ch_tel WHEN 3 THEN v_ch_email ELSE v_ch_voicebot END,
        (ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY','EMAIL','VOICEBOT'])[1 + (i % 5)]::channel.channel_type,
        (ARRAY['META_CLOUD_API','OMNICONTACT_SDK','TWILIO_SIP','MS_GRAPH','GOOGLE_CCAIP'])[1 + (i % 5)],
        v_ch_names[1 + (i % 5)] || ' — ' || v_lines[1 + ((i - 1) / 5)],
        'ext_acme_ch_' || lpad(i::text, 3, '0'),
        CASE i % 5
            WHEN 0 THEN '+57300' || lpad((1000000 + i)::text, 7, '0')
            WHEN 1 THEN 'widget-' || i || '.acmefin.co'
            WHEN 2 THEN '+57601' || lpad((5000000 + i)::text, 7, '0')
            WHEN 3 THEN 'canal' || i || '@acmefin.co'
            ELSE 'voicebot-' || i || '@sip.acmefin.co'
        END,
        'kms://secrets/acme/wh_' || lpad(i::text, 3, '0'),
        'ACTIVE', v_u_admin
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO channel.channel_account_secrets_refs (tenant_id, id, channel_account_id, secret_purpose, secret_manager_uri, kms_key_id, key_version)
    SELECT
        v_ta,
        md5('seed100-chsec-' || i)::uuid,
        md5('seed100-chacc-' || i)::uuid,
        (ARRAY['API_TOKEN','WEBHOOK_SIGNING','OAUTH_REFRESH','SIP_CREDENTIAL','SMTP_AUTH'])[1 + (i % 5)],
        'sm://omnicontact/acme/channel-secret-' || lpad(i::text, 3, '0'),
        'kms-acme-v1', 'v' || (1 + (i % 3))
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, channel_account_id, secret_purpose) DO NOTHING;

    IF (SELECT count(*) FROM channel.provider_webhook_events WHERE tenant_id = v_ta) < v_n THEN
        INSERT INTO channel.provider_webhook_events (tenant_id, id, channel_account_id, channel_type, provider, provider_event_id, event_type, signature_verified, processing_status, raw_payload_ref, normalized_envelope, correlation_id, received_at, processed_at, created_at)
        SELECT
            v_ta,
            md5('seed100-wh-' || i)::uuid,
            md5('seed100-chacc-' || i)::uuid,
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
        md5('seed100-skill-' || i)::uuid,
        v_skill_codes[i],
        v_skill_names[i],
        (ARRAY['LANGUAGE','CHANNEL','PRODUCT','TECHNICAL','COMPLIANCE','FUNCTIONAL'])[1 + (i % 6)]
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO workforce.user_skills (tenant_id, id, user_id, skill_id, proficiency_level, is_certified)
    SELECT
        v_ta,
        md5('seed100-uskill-' || i)::uuid,
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        md5('seed100-skill-' || i)::uuid,
        1 + (i % 5), true
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, user_id, skill_id) DO NOTHING;

    INSERT INTO workforce.queues (tenant_id, id, code, name, channel_types, required_skill_ids, sla_target_sec, max_wait_sec, priority_weight)
    SELECT
        v_ta,
        md5('seed100-queue-' || i)::uuid,
        'Q_' || v_ch_codes[1 + (i % 5)] || '_' || v_line_codes[1 + ((i - 1) / 5)],
        'Cola ' || v_ch_names[1 + (i % 5)] || ' — ' || v_lines[1 + ((i - 1) / 5)],
        ARRAY[(ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY','EMAIL','VOICEBOT'])[1 + (i % 5)]::channel.channel_type],
        ARRAY[md5('seed100-skill-' || i)::uuid],
        30 + (i % 60), 300 + (i % 300), 100 + (i % 50)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO workforce.queue_members (tenant_id, id, queue_id, user_id, max_concurrent_chats, max_concurrent_emails, max_concurrent_calls, priority_rank)
    SELECT
        v_ta,
        md5('seed100-qmem-' || i)::uuid,
        md5('seed100-queue-' || i)::uuid,
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        2 + (i % 4), 4 + (i % 4), 1, 1 + (i % 3)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, queue_id, user_id) DO NOTHING;

    IF (SELECT count(*) FROM workforce.agent_presence_events WHERE tenant_id = v_ta) < v_n THEN
        INSERT INTO workforce.agent_presence_events (tenant_id, id, user_id, presence_state, reason_code, started_at, ended_at, duration_sec, created_at)
        SELECT
            v_ta,
            md5('seed100-pres-' || i)::uuid,
            md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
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
        md5('seed100-capsnap-' || i)::uuid,
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        (ARRAY['AVAILABLE','BUSY','ACW'])[1 + (i % 3)],
        (i % 2), (i % 3), (i % 4),
        1.00, round((0.20 + (i % 8) * 0.10)::numeric, 2), (i % 3 <> 2),
        v_now - make_interval(mins => i * 5)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO routing.routing_policies (tenant_id, id, code, name, execution_mode, created_by)
    SELECT
        v_ta,
        md5('seed100-rpol-' || i)::uuid,
        'POL_' || v_ch_codes[1 + (i % 5)] || '_' || v_line_codes[1 + ((i - 1) / 5)],
        'Enrutamiento ' || v_ch_names[1 + (i % 5)] || ' — ' || v_lines[1 + ((i - 1) / 5)],
        (ARRAY['RULES_ONLY','SHADOW_ML','HYBRID_ML'])[1 + (i % 3)],
        v_u_admin
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO routing.routing_policy_versions (tenant_id, id, policy_id, version_number, status, hard_rules_config, scoring_weights, model_id, model_version, approved_by, published_at, created_by)
    SELECT
        v_ta,
        md5('seed100-rpolv-' || i)::uuid,
        md5('seed100-rpol-' || i)::uuid,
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
        md5('seed100-rrule-' || i)::uuid,
        md5('seed100-rpolv-' || i)::uuid,
        i,
        'Dirigir ' || v_intent_es[1 + (i % 10)] || ' a la cola ' || v_ch_names[1 + (i % 5)] || ' — ' || v_lines[1 + ((i - 1) / 5)],
        (ARRAY['HARD_FILTER','QUEUE_SELECTOR','PRIORITY_BOOST','FALLBACK'])[1 + (i % 4)],
        jsonb_build_object('intent', v_intents[1 + (i % 10)]),
        jsonb_build_object('targetQueue', md5('seed100-queue-' || i)::uuid)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 5. SCHEMA: crm (8 tablas -> v_n filas c/u)
    -- ========================================================================
    INSERT INTO crm.contacts (tenant_id, id, external_customer_id, full_name, first_name, last_name, organization_name, preferred_locale, preferred_channel, status, last_interaction_at)
    SELECT
        v_ta,
        md5('seed100-contact-a-' || i)::uuid,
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

    -- 15 contactos adicionales para Tenant B (pruebas multi-tenant)
    INSERT INTO crm.contacts (tenant_id, id, external_customer_id, full_name, first_name, last_name, preferred_locale, preferred_channel, status, last_interaction_at)
    SELECT
        v_tb,
        md5('seed100-contact-b-' || i)::uuid,
        'PAT-MX-' || lpad((9100 + i)::text, 5, '0'),
        v_c_first[1 + ((i + 9) % 20)] || ' ' || v_c_last[1 + ((i * 3 + 5) % 20)],
        v_c_first[1 + ((i + 9) % 20)],
        v_c_last[1 + ((i * 3 + 5) % 20)],
        'es-MX', 'WHATSAPP', 'ACTIVE', v_now - make_interval(hours => i)
    FROM generate_series(1, 6) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO crm.contact_identities (tenant_id, id, contact_id, identity_type, raw_value, normalized_value, source_channel, is_primary, is_verified, verified_at)
    SELECT
        v_ta,
        md5('seed100-cid-a-' || i)::uuid,
        md5('seed100-contact-a-' || i)::uuid,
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
        md5('seed100-cidver-' || i)::uuid,
        md5('seed100-contact-a-' || i)::uuid,
        md5('seed100-cid-a-' || i)::uuid,
        (ARRAY['OTP_WHATSAPP','OTP_SMS','OTP_EMAIL','AGENT_KBA','SSO_OIDC'])[1 + (i % 5)],
        (ARRAY['VERIFIED','VERIFIED','VERIFIED','PENDING','EXPIRED'])[1 + (i % 5)],
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        v_now - make_interval(days => i % 15)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO crm.contact_relationships (tenant_id, id, source_contact_id, target_contact_id, relationship_type, is_authorized_delegate)
    SELECT
        v_ta,
        md5('seed100-crel-' || i)::uuid,
        md5('seed100-contact-a-' || i)::uuid,
        md5('seed100-contact-a-' || ((i % v_n) + 1))::uuid,
        (ARRAY['AUTHORIZED_DELEGATE','LEGAL_REP','FAMILY_MEMBER','CORPORATE_ADMIN'])[1 + (i % 4)],
        (i % 2 = 0)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO crm.contact_segments (tenant_id, id, contact_id, segment_code, segment_name, source)
    SELECT
        v_ta,
        md5('seed100-cseg-' || i)::uuid,
        md5('seed100-contact-a-' || i)::uuid,
        (ARRAY['HOGAR_PREMIUM','POSPAGO_PLUS','PYME_CORP','PREPAGO_DIGITAL','PRIORITARIO'])[1 + (i % 5)],
        (ARRAY['Cliente Hogar Premium','Cliente Pospago Plus','Empresa PyME','Prepago Digital','Atención Prioritaria'])[1 + (i % 5)],
        'CRM_SYNC'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, contact_id, segment_code) DO NOTHING;

    INSERT INTO crm.consent_records (tenant_id, id, contact_id, consent_purpose, channel_type, status, legal_basis, policy_version, capture_source, granted_at)
    SELECT
        v_ta,
        md5('seed100-consent-' || i)::uuid,
        md5('seed100-contact-a-' || i)::uuid,
        (ARRAY['WHATSAPP_MESSAGING','AI_INTERACTION','CALL_RECORDING','DATA_PROCESSING','EMAIL_MESSAGING'])[1 + (i % 5)],
        (ARRAY['WHATSAPP','WHATSAPP','TELEPHONY','WEB_CHAT','EMAIL'])[1 + (i % 5)]::channel.channel_type,
        (ARRAY['GRANTED','GRANTED','GRANTED','GRANTED','REVOKED'])[1 + (i % 5)],
        'CONSENT_OPT_IN', 'v2026.1', 'DIGITAL_PORTAL', v_now - make_interval(days => i % 30)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO crm.contact_preferences (tenant_id, id, contact_id, preference_key, preference_value)
    SELECT
        v_ta,
        md5('seed100-cpref-' || i)::uuid,
        md5('seed100-contact-a-' || i)::uuid,
        'contact.preferred_window',
        jsonb_build_object('startHour', 8 + (i % 4), 'endHour', 17 + (i % 3), 'allowAiBot', (i % 5 <> 0))
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, contact_id, preference_key) DO NOTHING;

    INSERT INTO crm.data_subject_requests (tenant_id, id, contact_id, request_type, jurisdiction, status, requested_at, due_at, assigned_officer_id)
    SELECT
        v_ta,
        md5('seed100-dsr-' || i)::uuid,
        md5('seed100-contact-a-' || i)::uuid,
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
        md5('seed100-kcat-' || i)::uuid,
        'KC_' || v_line_codes[1 + ((i - 1) / 5)] || '_' || v_topic_codes[1 + (i % 5)],
        v_topics[1 + (i % 5)] || ' — ' || v_lines[1 + ((i - 1) / 5)],
        'Documentación de ' || lower(v_topics[1 + (i % 5)]) || ' para la línea ' || v_lines[1 + ((i - 1) / 5)]
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO knowledge.knowledge_collections (tenant_id, id, code, name, owner_user_id)
    SELECT
        v_ta,
        md5('seed100-kcol-' || i)::uuid,
        'COL_' || v_line_codes[1 + ((i - 1) / 5)] || '_' || v_topic_codes[1 + (i % 5)],
        'Base ' || v_lines[1 + ((i - 1) / 5)] || ' — ' || v_topics[1 + (i % 5)],
        v_u_sup
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO knowledge.knowledge_documents (tenant_id, id, collection_id, category_id, document_code, title, document_type, owner_id, created_by)
    SELECT
        v_ta,
        md5('seed100-kdoc-' || i)::uuid,
        md5('seed100-kcol-' || i)::uuid,
        md5('seed100-kcat-' || i)::uuid,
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
        md5('seed100-kver-' || i)::uuid,
        md5('seed100-kdoc-' || i)::uuid,
        1,
        'manual_kb_' || lpad(i::text, 3, '0') || '.md',
        'text/markdown',
        's3://acme-kb/manual_kb_' || lpad(i::text, 3, '0') || '.md',
        encode(digest('manual_kb_v1_' || i, 'sha256'), 'hex'),
        (CASE WHEN i <= 10 THEN 'Procedimiento: ' ELSE 'Preguntas frecuentes: ' END) || v_intent_es[1 + (i % 10)],
        (ARRAY['FAQ','POLICY','PROCEDURE','PRODUCT_MANUAL','SCRIPT','RUNBOOK'])[1 + (i % 6)],
        v_u_sup,
        md5('seed100-kcat-' || i)::uuid,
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
        md5('seed100-kacl-' || i)::uuid,
        md5('seed100-kver-' || i)::uuid,
        'ROLE', 'AGENT', 'READ_RAG', v_u_sup
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, document_version_id, subject_type, subject_identifier, access_level) DO NOTHING;

    INSERT INTO knowledge.document_ingestion_jobs (tenant_id, id, document_version_id, stage, status, av_scan_result, parser_version, started_at, completed_at)
    SELECT
        v_ta,
        md5('seed100-king-' || i)::uuid,
        md5('seed100-kver-' || i)::uuid,
        'COMPLETED', 'SUCCEEDED', 'CLEAN', 'docling-2.1',
        v_now - interval '9 days', v_now - interval '9 days' + interval '45 seconds'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO knowledge.document_extraction_artifacts (tenant_id, id, document_version_id, artifact_type, storage_uri, sha256_hash)
    SELECT
        v_ta,
        md5('seed100-kart-' || i)::uuid,
        md5('seed100-kver-' || i)::uuid,
        (ARRAY['MARKDOWN','PAGE_JSON','PII_REPORT'])[1 + (i % 3)],
        's3://acme-kb-artifacts/doc_' || lpad(i::text, 3, '0') || '.json',
        encode(digest('artifact-' || i, 'sha256'), 'hex')
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO knowledge.document_chunks (tenant_id, id, document_id, document_version_id, chunk_index, section_title, content_text, token_count, page_number, allowed_roles, allowed_channels)
    SELECT
        v_ta,
        md5('seed100-kchk-' || i)::uuid,
        md5('seed100-kdoc-' || i)::uuid,
        md5('seed100-kver-' || i)::uuid,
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
        md5('seed100-kemb-' || i)::uuid,
        md5('seed100-kchk-' || i)::uuid,
        md5('seed100-kver-' || i)::uuid,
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
        md5('seed100-kgold-' || i)::uuid,
        md5('seed100-kcol-' || i)::uuid,
        '¿Cuál es el procedimiento para ' || v_intent_es[1 + (i % 10)] || CASE WHEN i > 10 THEN ' por canales digitales' ELSE '' END || '?',
        md5('seed100-kdoc-' || i)::uuid,
        ARRAY[md5('seed100-kchk-' || i)::uuid],
        false, 0.9400, 0.9500, v_now - interval '1 day', v_u_qa_lead
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- ========================================================================
    -- 7. SCHEMA: ai (configuración base: 6 tablas -> v_n filas c/u)
    -- ========================================================================
    INSERT INTO ai.ai_model_providers (tenant_id, id, provider_code, display_name, region, no_training_contract, zero_data_retention, credentials_secret_ref, is_approved)
    SELECT
        v_ta,
        md5('seed100-aiprov-' || i)::uuid,
        'VERTEX_' || (ARRAY['PROD','DR','QA','EVAL','LAB'])[1 + (i % 5)],
        'Vertex AI — ' || (ARRAY['producción','contingencia','pruebas','evaluación','laboratorio'])[1 + (i % 5)] || ' (' || (ARRAY['us-central1','us-east1','europe-west4','southamerica-east1'])[1 + (i % 4)] || ')',
        (ARRAY['us-central1','us-east1','europe-west4','southamerica-east1'])[1 + (i % 4)],
        true, true, 'sm://omnicontact/acme/ai-prov-' || lpad(i::text, 3, '0'), true
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_model_deployments (tenant_id, id, provider_id, model_name, model_version, capability_type, input_cost_per_1k_usd, output_cost_per_1k_usd, activated_by, activated_at)
    SELECT
        v_ta,
        md5('seed100-aidep-' || i)::uuid,
        md5('seed100-aiprov-' || i)::uuid,
        (ARRAY['gemini-2.5-pro','gemini-2.5-flash','text-embedding-004','reranker-v2','chirp-2'])[1 + (i % 5)],
        '2026-' || lpad((1 + (i % 12))::text, 2, '0') || '-r' || i,
        (ARRAY['CHAT_LLM','CHAT_LLM','EMBEDDING','RERANKER','ASR'])[1 + (i % 5)],
        0.001000, 0.004000, v_u_admin, v_now - interval '5 days'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_agents (tenant_id, id, code, name, agent_type, channel_type, max_automation_level, allowed_collection_ids, created_by)
    SELECT
        v_ta,
        md5('seed100-aiag-' || i)::uuid,
        'AIA_' || (ARRAY['WA','WEB','VB','MAIL','COPILOT','QA','ACW'])[1 + (i % 7)] || '_' || v_line_codes[1 + ((i - 1) / 5)],
        (ARRAY['Asistente WhatsApp','Asistente Web Chat','Voicebot','Asistente de correo','Copiloto del asesor','Evaluador de calidad','Resumen post-llamada'])[1 + (i % 7)] || ' — ' || v_lines[1 + ((i - 1) / 5)],
        (ARRAY['WHATSAPP_AGENT','WEB_CHATBOT_AGENT','VOICEBOT_AGENT','EMAIL_AGENT','AGENT_COPILOT','QA_EVALUATOR','ACW_SUMMARIZER'])[1 + (i % 7)],
        (ARRAY['WHATSAPP','WEB_CHAT','VOICEBOT','EMAIL','WHATSAPP','TELEPHONY','WEB_CHAT'])[1 + (i % 7)]::channel.channel_type,
        (ARRAY['LEVEL_A_AUTO_SEND','LEVEL_B_ASSISTED','LEVEL_C_HUMAN_ONLY'])[1 + (i % 3)]::ai.automation_level,
        ARRAY[md5('seed100-kcol-' || i)::uuid],
        v_u_admin
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_prompts (tenant_id, id, code, name, purpose, owner_user_id)
    SELECT
        v_ta,
        md5('seed100-aipr-' || i)::uuid,
        'PR_' || v_ch_codes[1 + (i % 5)] || '_' || v_line_codes[1 + ((i - 1) / 5)],
        'Instrucciones ' || v_ch_names[1 + (i % 5)] || ' — ' || v_lines[1 + ((i - 1) / 5)],
        'Respuestas con citas verificables para ' || v_lines[1 + ((i - 1) / 5)] || ' en ' || v_ch_names[1 + (i % 5)],
        v_u_sup
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_prompt_versions (tenant_id, id, prompt_id, version_number, system_instructions, temperature, status, created_by, approved_by, published_at)
    SELECT
        v_ta,
        md5('seed100-aiprv-' || i)::uuid,
        md5('seed100-aipr-' || i)::uuid,
        1,
        'Responde estrictamente con soporte en chunks publicados. Si falta evidencia, abstente y escala a humano.',
        0.10, 'ACTIVE', v_u_kb_ed, v_u_sup, v_now - interval '4 days'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_agent_versions (tenant_id, id, ai_agent_id, version_number, model_deployment_id, prompt_version_id, policy_version, confidence_thresholds, status, approved_by, published_at, created_by)
    SELECT
        v_ta,
        md5('seed100-aiagv-' || i)::uuid,
        md5('seed100-aiag-' || i)::uuid,
        1,
        md5('seed100-aidep-' || i)::uuid,
        md5('seed100-aiprv-' || i)::uuid,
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
        md5('seed100-conv-a-' || i)::uuid,
        md5('seed100-contact-a-' || i)::uuid,
        md5('seed100-chacc-' || i)::uuid,
        (ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY','EMAIL','VOICEBOT'])[1 + (i % 5)]::channel.channel_type,
        (ARRAY['CLOSED','CLOSED','RESOLVED','IN_PROGRESS','ABANDONED'])[1 + (i % 5)]::conversation.conversation_status,
        (ARRAY['LOW','MEDIUM','HIGH','URGENT'])[1 + (i % 4)]::cases.priority_level,
        md5('seed100-queue-' || i)::uuid,
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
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

    -- 6 conversaciones aisladas para Tenant B
    INSERT INTO conversation.conversations (
        tenant_id, id, contact_id, channel_account_id, channel_type, status, priority, queue_id,
        assigned_user_id, detected_intent, is_fcr_eligible, is_resolved_first_contact,
        talk_duration_sec, acw_duration_sec, wait_duration_sec, sla_target_sec, sla_met, started_at, resolved_at
    )
    SELECT
        v_tb,
        md5('seed100-conv-b-' || i)::uuid,
        md5('seed100-contact-b-' || i)::uuid,
        v_acc_b_wa, 'WHATSAPP', 'RESOLVED', 'MEDIUM', v_queue_b_wa,
        md5('seed100-user-b-' || i)::uuid,
        'APPOINTMENT_RESCHEDULE', true, true,
        150 + i * 5, 25, 12, 60, true,
        v_now - make_interval(hours => i * 2),
        v_now - make_interval(hours => i * 2) + interval '6 minutes'
    FROM generate_series(1, 6) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO conversation.conversation_participants (tenant_id, id, conversation_id, participant_type, contact_id, user_id, role_in_conversation)
    SELECT
        v_ta,
        md5('seed100-cpart-' || i)::uuid,
        md5('seed100-conv-a-' || i)::uuid,
        'HUMAN_AGENT',
        md5('seed100-contact-a-' || i)::uuid,
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        'PRIMARY_AGENT'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO routing.routing_decisions (tenant_id, id, conversation_id, policy_version_id, selected_queue_id, selected_agent_id, model_id, model_version, winning_score, estimated_wait_sec, reason_codes, latency_ms)
    SELECT
        v_ta,
        md5('seed100-rdec-' || i)::uuid,
        md5('seed100-conv-a-' || i)::uuid,
        md5('seed100-rpolv-' || i)::uuid,
        md5('seed100-queue-' || i)::uuid,
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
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
        md5('seed100-rcand-' || i)::uuid,
        md5('seed100-rdec-' || i)::uuid,
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        md5('seed100-queue-' || i)::uuid,
        true, round((0.75 + (i % 20) * 0.01)::numeric, 5),
        jsonb_build_object('skillMatch', 0.45, 'waitScore', 0.35)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO routing.routing_overrides (tenant_id, id, routing_decision_id, conversation_id, override_by_user_id, new_queue_id, new_agent_id, override_reason)
    SELECT
        v_ta,
        md5('seed100-rover-' || i)::uuid,
        md5('seed100-rdec-' || i)::uuid,
        md5('seed100-conv-a-' || i)::uuid,
        v_u_sup,
        md5('seed100-queue-' || ((i % v_n) + 1))::uuid,
        md5('seed100-user-a-' || ((i % v_n) + 1))::uuid,
        'Balanceo manual de carga por el supervisor'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO conversation.conversation_assignments (tenant_id, id, conversation_id, queue_id, assigned_user_id, assigned_by_user_id, routing_decision_id, assignment_source)
    SELECT
        v_ta,
        md5('seed100-cassign-' || i)::uuid,
        md5('seed100-conv-a-' || i)::uuid,
        md5('seed100-queue-' || i)::uuid,
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        v_u_sup,
        md5('seed100-rdec-' || i)::uuid,
        (ARRAY['SMART_ROUTING','BOT_HANDOFF','MANUAL_CLAIM','SUPERVISOR_ASSIGN'])[1 + (i % 4)]
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO conversation.conversation_transfers (tenant_id, id, conversation_id, from_user_id, to_user_id, to_queue_id, transfer_type, reason_code, handoff_context_summary)
    SELECT
        v_ta,
        md5('seed100-ctrans-' || i)::uuid,
        md5('seed100-conv-a-' || i)::uuid,
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        md5('seed100-user-a-' || ((i % v_n) + 1))::uuid,
        md5('seed100-queue-' || ((i % v_n) + 1))::uuid,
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
            md5('seed100-msg-in-' || i)::uuid,
            md5('seed100-conv-a-' || i)::uuid,
            md5('seed100-chacc-' || i)::uuid,
            (ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY','EMAIL','VOICEBOT'])[1 + (i % 5)]::channel.channel_type,
            'INBOUND', 'CONTACT',
            md5('seed100-contact-a-' || i)::uuid,
            v_cust_msgs[1 + (i % 10)],
            v_now - make_interval(hours => (i % 360)),
            v_now - make_interval(hours => (i % 360))
        FROM generate_series(1, v_n) i
        ON CONFLICT DO NOTHING;

        INSERT INTO conversation.messages (tenant_id, id, conversation_id, channel_account_id, channel_type, direction, sender_type, sender_user_id, body_text, sent_at, created_at)
        SELECT
            v_ta,
            md5('seed100-msg-out-' || i)::uuid,
            md5('seed100-conv-a-' || i)::uuid,
            md5('seed100-chacc-' || i)::uuid,
            (ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY','EMAIL','VOICEBOT'])[1 + (i % 5)]::channel.channel_type,
            'OUTBOUND', 'HUMAN_AGENT',
            md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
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
        md5('seed100-matt-' || m.id::text)::uuid,
        m.id, m.created_at,
        'comprobante_' || row_number() OVER (ORDER BY m.id) || '.pdf',
        'application/pdf', 45200 + (row_number() OVER (ORDER BY m.id) * 120),
        encode(digest('att-' || m.id::text, 'sha256'), 'hex'),
        's3://omnicontact-media/acme/att_' || m.id::text || '.pdf',
        'CLEAN', m.created_at + interval '10 seconds'
    FROM (SELECT tenant_id, id, created_at FROM conversation.messages WHERE tenant_id = v_ta ORDER BY created_at DESC LIMIT 100) m
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO conversation.message_delivery_statuses (tenant_id, id, message_id, message_created_at, provider_message_id, status, status_at)
    SELECT
        m.tenant_id,
        md5('seed100-mdel-' || m.id::text)::uuid,
        m.id, m.created_at,
        'wamid.' || left(md5(m.id::text), 16),
        'DELIVERED', m.created_at + interval '3 seconds'
    FROM (SELECT tenant_id, id, created_at FROM conversation.messages WHERE tenant_id = v_ta ORDER BY created_at DESC LIMIT 100) m
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO channel.channel_delivery_attempts (tenant_id, id, channel_account_id, conversation_id, message_id, message_created_at, attempt_number, idempotency_key, provider_message_id, http_status_code, delivery_status, latency_ms)
    SELECT
        m.tenant_id,
        md5('seed100-cdel-' || m.id::text)::uuid,
        m.channel_account_id, m.conversation_id, m.id, m.created_at,
        1, 'idem-del-' || m.id::text, 'prov-' || left(md5(m.id::text), 12),
        200, 'DELIVERED', 120
    FROM (SELECT tenant_id, id, created_at, channel_account_id, conversation_id FROM conversation.messages WHERE tenant_id = v_ta ORDER BY created_at DESC LIMIT 100) m
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO conversation.call_sessions (tenant_id, id, conversation_id, channel_account_id, provider_call_id, direction, caller_number, callee_number, call_status, recording_consent_status, talk_duration_sec, mos_score, started_at, answered_at, ended_at)
    SELECT
        v_ta,
        md5('seed100-call-' || i)::uuid,
        md5('seed100-conv-a-' || i)::uuid,
        md5('seed100-chacc-' || i)::uuid,
        'CA-TWILIO-SEED-' || lpad(i::text, 5, '0'),
        'INBOUND',
        '+57315' || lpad((4000000 + i)::text, 7, '0'),
        '+576015550100',
        'COMPLETED', 'GRANTED', 120 + (i % 240), round((3.80 + (i % 12) * 0.10)::numeric, 2),
        v_now - make_interval(hours => (i % 360)),
        v_now - make_interval(hours => (i % 360)) + interval '12 seconds',
        v_now - make_interval(hours => (i % 360)) + interval '4 minutes'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO conversation.call_recordings (tenant_id, id, call_session_id, storage_uri, sha256_hash, duration_sec, file_size_bytes, kms_key_id)
    SELECT
        v_ta,
        md5('seed100-rec-' || i)::uuid,
        md5('seed100-call-' || i)::uuid,
        's3://omnicontact-recordings/acme/call_' || lpad(i::text, 4, '0') || '.ogg',
        encode(digest('rec-' || i, 'sha256'), 'hex'),
        120 + (i % 240), 250000 + i * 1024, 'kms-acme-v1'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO conversation.call_transcripts (tenant_id, id, call_session_id, conversation_id, asr_provider, asr_model_version, full_text, avg_confidence)
    SELECT
        v_ta,
        md5('seed100-tr-' || i)::uuid,
        md5('seed100-call-' || i)::uuid,
        md5('seed100-conv-a-' || i)::uuid,
        'GOOGLE_STT', 'chirp-2',
        'Cliente solicita ayuda con ' || v_intent_es[1 + (i % 10)] || '. El asesor verifica identidad y resuelve en línea.',
        round((0.91 + (i % 8) * 0.01)::numeric, 4)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO conversation.transcript_segments (tenant_id, id, call_transcript_id, segment_index, speaker_label, speaker_type, start_ms, end_ms, text_content, confidence)
    SELECT
        v_ta,
        md5('seed100-tseg-' || i)::uuid,
        md5('seed100-tr-' || i)::uuid,
        0, 'SPEAKER_CUSTOMER', 'CONTACT', 0, 8500,
        'Buenos días, llamo por ' || v_intent_es[1 + (i % 10)] || '.',
        0.9500
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, call_transcript_id, segment_index) DO NOTHING;

    INSERT INTO conversation.conversation_tags (tenant_id, id, conversation_id, tag_name, tag_source, added_by_user_id)
    SELECT
        v_ta,
        md5('seed100-ctag-' || i)::uuid,
        md5('seed100-conv-a-' || i)::uuid,
        lower(v_intents[1 + (i % 10)]),
        (ARRAY['HUMAN','AI','RULE'])[1 + (i % 3)],
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, conversation_id, tag_name) DO NOTHING;

    INSERT INTO conversation.conversation_dispositions (tenant_id, id, conversation_id, reason_code, outcome_code, notes, suggested_by_ai, confirmed_by_user_id, confirmed_at)
    SELECT
        v_ta,
        md5('seed100-cdisp-' || i)::uuid,
        md5('seed100-conv-a-' || i)::uuid,
        v_intents[1 + (i % 10)],
        (ARRAY['RESOLVED_FCR','ESCALATED_PQRS','CALLBACK_SCHEDULED','INFO_PROVIDED'])[1 + (i % 4)],
        'Tipificación confirmada por el asesor',
        true, md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid, v_now - make_interval(hours => (i % 240))
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    -- Feedback sobre documentos de conocimiento (requiere conversations)
    INSERT INTO knowledge.knowledge_feedback (tenant_id, id, document_version_id, chunk_id, conversation_id, submitted_by_user_id, feedback_type, comment)
    SELECT
        v_ta,
        md5('seed100-kfb-' || i)::uuid,
        md5('seed100-kver-' || i)::uuid,
        md5('seed100-kchk-' || i)::uuid,
        md5('seed100-conv-a-' || i)::uuid,
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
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
        md5('seed100-aiint-' || i)::uuid,
        md5('seed100-conv-a-' || i)::uuid,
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
        md5('seed100-aicit-' || i)::uuid,
        md5('seed100-aiint-' || i)::uuid,
        md5('seed100-kdoc-' || i)::uuid,
        md5('seed100-kver-' || i)::uuid,
        md5('seed100-kchk-' || i)::uuid,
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
        md5('seed100-aitool-' || i)::uuid,
        md5('seed100-aiint-' || i)::uuid,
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
        md5('seed100-aipold-' || i)::uuid,
        md5('seed100-aiint-' || i)::uuid,
        (ARRAY['GROUNDED_CITATION_CHECK','PII_OUTPUT_FILTER','PROMPT_INJECTION_SHIELD'])[1 + (i % 3)],
        'policy-v2.0',
        CASE WHEN i % 5 = 0 THEN 'REQUIRE_HUMAN' ELSE 'PASS' END,
        ARRAY['VERIFIED_PUBLISHED_CITATION']
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_feedback (tenant_id, id, ai_interaction_id, submitted_by_user_id, feedback_source, rating, verdict, notes)
    SELECT
        v_ta,
        md5('seed100-aifb-' || i)::uuid,
        md5('seed100-aiint-' || i)::uuid,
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
        md5('seed100-aierun-' || i)::uuid,
        md5('seed100-aiagv-' || i)::uuid,
        'Regresión semanal ' || v_lines[1 + ((i - 1) / 5)] || ' — corrida ' || (1 + ((i - 1) % 5)),
        'golden_acme_es_co', 'v2026.' || i,
        'COMPLETED', 100, 0.9400, 0.9100, 0.9300, 0.9600, 0.9800, 0.0050, 1.0000,
        v_u_qa_lead, v_now - make_interval(hours => i)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_evaluation_results (tenant_id, id, evaluation_run_id, golden_query_id, test_case_ref, expected_outcome, actual_outcome, passed, groundedness_score, citation_correct)
    SELECT
        v_ta,
        md5('seed100-aieres-' || i)::uuid,
        md5('seed100-aierun-' || i)::uuid,
        md5('seed100-kgold-' || i)::uuid,
        'TC-GOLDEN-' || lpad(i::text, 4, '0'),
        'AUTO_SEND_WITH_CITATION', 'AUTO_SEND_WITH_CITATION',
        (i % 20 <> 0), 0.9500, true
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.ai_cost_records (tenant_id, id, ai_interaction_id, model_deployment_id, usage_category, input_units, output_units, unit_type, cost_usd, recorded_at)
    SELECT
        v_ta,
        md5('seed100-aicost-' || i)::uuid,
        md5('seed100-aiint-' || i)::uuid,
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
        md5('seed100-acw-' || i)::uuid,
        md5('seed100-conv-a-' || i)::uuid,
        md5('seed100-aiint-' || i)::uuid,
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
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
        md5('seed100-acwfs-' || i)::uuid,
        md5('seed100-acw-' || i)::uuid,
        'CRM', 'reason_code', v_intents[1 + (i % 10)], v_intents[1 + (i % 10)],
        0.9300, (ARRAY['ACCEPTED','MODIFIED','PENDING'])[1 + (i % 3)]
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.copilot_sessions (tenant_id, id, conversation_id, agent_user_id, status, suggestions_generated, suggestions_accepted, started_at, ended_at)
    SELECT
        v_ta,
        md5('seed100-cops-' || i)::uuid,
        md5('seed100-conv-a-' || i)::uuid,
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        'ENDED', 4, 3,
        v_now - make_interval(hours => (i % 240)),
        v_now - make_interval(hours => (i % 240)) + interval '6 minutes'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.copilot_suggestions (tenant_id, id, copilot_session_id, ai_interaction_id, suggestion_type, title, content_text, cited_document_version_ids, confidence_score, latency_ms, agent_decision, decided_at)
    SELECT
        v_ta,
        md5('seed100-copsug-' || i)::uuid,
        md5('seed100-cops-' || i)::uuid,
        md5('seed100-aiint-' || i)::uuid,
        (ARRAY['REPLY_DRAFT','KNOWLEDGE_CARD','NEXT_BEST_ACTION','COMPLIANCE_ALERT'])[1 + (i % 4)],
        (ARRAY['Borrador de respuesta','Artículo recomendado','Siguiente mejor acción','Alerta de cumplimiento'])[1 + (i % 4)],
        'Recuerda validar la identidad del titular y citar la política vigente para ' || v_intent_es[1 + (i % 10)],
        ARRAY[md5('seed100-kver-' || i)::uuid],
        0.9200, 210 + (i % 150),
        (ARRAY['ACCEPTED','EDITED_SENT','SHOWN','DISMISSED'])[1 + (i % 4)],
        v_now - make_interval(hours => (i % 240)) + interval '1 minute'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO ai.copilot_feedback (tenant_id, id, copilot_suggestion_id, agent_user_id, helpful, reason_code, comment)
    SELECT
        v_ta,
        md5('seed100-copfb-' || i)::uuid,
        md5('seed100-copsug-' || i)::uuid,
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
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
        md5('seed100-ccat-' || i)::uuid,
        v_cat_codes[i],
        v_cat_names[i],
        (ARRAY['PETITION','COMPLAINT','CLAIM','SUGGESTION','CONGRATULATION'])[1 + (i % 5)]::cases.pqrs_type,
        (ARRAY['Operaciones Clientes','Soporte Técnico','Facturación','Gestión de Red','Experiencia'])[1 + (i % 5)],
        (ARRAY['LOW','MEDIUM','HIGH','URGENT'])[1 + (i % 4)]::cases.priority_level,
        md5('seed100-team-a-' || (1 + ((i - 1) % 5)))::uuid
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO cases.sla_policies (tenant_id, id, name, jurisdiction, pqrs_type, category_id, priority, first_response_minutes, resolution_minutes, legal_reference)
    SELECT
        v_ta,
        md5('seed100-slap-' || i)::uuid,
        'SLA SINTÉTICO ' || (ARRAY['petición','queja','reclamo','sugerencia','felicitación'])[1 + (i % 5)] || ' — prioridad ' || (ARRAY['baja','media','alta','urgente'])[1 + (i % 4)],
        'CO',
        (ARRAY['PETITION','COMPLAINT','CLAIM','SUGGESTION','CONGRATULATION'])[1 + (i % 5)]::cases.pqrs_type,
        md5('seed100-ccat-' || i)::uuid,
        (ARRAY['LOW','MEDIUM','HIGH','URGENT'])[1 + (i % 4)]::cases.priority_level,
        30 + (i % 90), 1440 + (i % 15) * 1440,
        'SINTÉTICO — plazo de ejemplo sin validar por legal'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO cases.escalation_policies (tenant_id, id, name, sla_policy_id, escalation_level, trigger_pct_elapsed, target_team_id, target_user_id)
    SELECT
        v_ta,
        md5('seed100-escp-' || i)::uuid,
        'Escalamiento nivel ' || (1 + (i % 3)) || ' — ' || v_cat_names[i],
        md5('seed100-slap-' || i)::uuid,
        1 + (i % 3), 75 + (i % 25),
        md5('seed100-team-a-' || (1 + ((i - 1) % 5)))::uuid, v_u_sup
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
            md5('seed100-case-' || i)::uuid,
            '',
            md5('seed100-contact-a-' || i)::uuid,
            md5('seed100-conv-a-' || i)::uuid,
            (ARRAY['PETITION','COMPLAINT','CLAIM','SUGGESTION','CONGRATULATION'])[1 + (i % 5)]::cases.pqrs_type,
            md5('seed100-ccat-' || i)::uuid,
            md5('seed100-slap-' || i)::uuid,
            (ARRAY['LOW','MEDIUM','HIGH','URGENT'])[1 + (i % 4)]::cases.priority_level,
            (ARRAY['OPEN','TRIAGED','IN_PROGRESS','WAITING_CUSTOMER','RESOLVED','CLOSED'])[1 + (i % 6)]::cases.case_status,
            v_cat_names[i],
            v_case_desc[1 + (i % 5)],
            'RC_' || lpad((1 + (i % 12))::text, 2, '0'),
            (ARRAY['MOVIL_POSPAGO','INTERNET_FIJO_HOGAR','TV_HOGAR','SOLUCIONES_EMPRESA'])[1 + (i % 4)],
            (ARRAY['Operaciones Clientes','Soporte Técnico','Facturación','Gestión de Red'])[1 + (i % 4)],
            'CO',
            md5('seed100-team-a-' || (1 + ((i - 1) % 5)))::uuid,
            md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
            v_u_agent,
            v_now - make_interval(hours => (i % 300))
        FROM generate_series(1, v_n) i
        ON CONFLICT (tenant_id, id) DO NOTHING;
    END IF;

    INSERT INTO cases.case_communications (tenant_id, id, case_id, conversation_id, channel_type, direction, subject, body_text, sent_by_user_id)
    SELECT
        v_ta,
        md5('seed100-ccomm-' || i)::uuid,
        md5('seed100-case-' || i)::uuid,
        md5('seed100-conv-a-' || i)::uuid,
        (ARRAY['EMAIL','WHATSAPP','TELEPHONY'])[1 + (i % 3)]::channel.channel_type,
        'OUTBOUND',
        'Actualización de su radicado',
        'Estimado cliente: confirmamos la recepción de su solicitud y le informaremos el resultado dentro del plazo legal.',
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO cases.case_attachments (tenant_id, id, case_id, file_name, mime_type, file_size_bytes, sha256_hash, storage_uri, av_scan_status, uploaded_by_user_id)
    SELECT
        v_ta,
        md5('seed100-catt-' || i)::uuid,
        md5('seed100-case-' || i)::uuid,
        'soporte_pqrs_' || lpad(i::text, 3, '0') || '.pdf',
        'application/pdf', 64000 + i * 250,
        encode(digest('case-att-' || i, 'sha256'), 'hex'),
        's3://omnicontact-cases/acme/soporte_' || lpad(i::text, 3, '0') || '.pdf',
        'CLEAN', md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO cases.work_items (tenant_id, id, source_type, conversation_id, case_id, title, description, process_area, priority, is_blocking_closure, status, assigned_coordinator_id, assigned_team_id, created_by_user_id)
    SELECT
        v_ta,
        md5('seed100-wi-' || i)::uuid,
        'PQRS_CASE',
        md5('seed100-conv-a-' || i)::uuid,
        md5('seed100-case-' || i)::uuid,
        (ARRAY['Confirmar suspensión preventiva de la línea y revisar el consumo','Solicitar ajuste del cobro duplicado en la factura','Actualizar datos del cliente en el sistema de facturación','Revisar falla reportada en la app móvil'])[1 + (i % 4)],
        'Requerido para dar respuesta de fondo al caso PQRS asociado.',
        (ARRAY['Soporte Técnico','Facturación','Operaciones Clientes','Tecnología'])[1 + (i % 4)],
        (ARRAY['LOW','MEDIUM','HIGH'])[1 + (i % 3)]::cases.priority_level,
        false,
        (ARRAY['OPEN','ASSIGNED','IN_PROGRESS','RESOLVED','CLOSED'])[1 + (i % 5)]::cases.work_item_status,
        v_u_sup, md5('seed100-team-a-' || (1 + ((i - 1) % 5)))::uuid, md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO cases.work_item_assignments (tenant_id, id, work_item_id, assigned_to_user_id, assigned_by_user_id, reason)
    SELECT
        v_ta,
        md5('seed100-wia-' || i)::uuid,
        md5('seed100-wi-' || i)::uuid,
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        v_u_sup, 'Asignado al analista del área responsable'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO cases.work_item_comments (tenant_id, id, work_item_id, author_user_id, is_internal, body_text)
    SELECT
        v_ta,
        md5('seed100-wic-' || i)::uuid,
        md5('seed100-wi-' || i)::uuid,
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        true, 'Se solicitó el soporte al área; pendiente de respuesta.'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO cases.work_item_decisions (tenant_id, id, work_item_id, decision_type, decision_summary, action_plan, decided_by_user_id)
    SELECT
        v_ta,
        md5('seed100-wid-' || i)::uuid,
        md5('seed100-wi-' || i)::uuid,
        (ARRAY['APPROVED','ACTION_PLAN','ESCALATED','CLOSED'])[1 + (i % 4)],
        (ARRAY['Se aprueba el ajuste','Plan de acción acordado con el área','Escalado al jefe de proceso','Cerrado con respuesta de fondo'])[1 + (i % 4)],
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
        md5('seed100-sc-' || i)::uuid,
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
        md5('seed100-scv-' || i)::uuid,
        md5('seed100-sc-' || i)::uuid,
        1, 85.00, 'PUBLISHED', v_u_qa_lead, v_u_sup, v_now - interval '10 days'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.qa_criteria (tenant_id, id, scorecard_version_id, criterion_code, category, description, weight_pct, is_critical_fail, display_order)
    SELECT
        v_ta,
        md5('seed100-crit-' || i)::uuid,
        md5('seed100-scv-' || i)::uuid,
        (ARRAY['VALIDA_IDENTIDAD','INFO_CORRECTA','EMPATIA','CIERRE_PROTOCOLO'])[1 + (i % 4)],
        (ARRAY['COMPLIANCE','ACCURACY','EXPERIENCE','PROCESS'])[1 + (i % 4)],
        (ARRAY['Valida la identidad del cliente antes de dar información','Brinda información correcta y completa','Muestra empatía y usa lenguaje claro','Cierra con el protocolo y confirma la solución'])[1 + (i % 4)],
        25.00, (i % 4 = 0), 1
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.qa_evaluations (tenant_id, id, conversation_id, scorecard_version_id, evaluated_subject_type, evaluated_user_id, evaluated_ai_agent_id, evaluator_type, evaluation_status, total_score, passed, critical_fail_triggered, summary_notes, evaluated_at)
    SELECT
        v_ta,
        md5('seed100-qaeval-' || i)::uuid,
        md5('seed100-conv-a-' || i)::uuid,
        md5('seed100-scv-' || i)::uuid,
        CASE WHEN i % 3 = 0 THEN 'AI_AGENT' ELSE 'HUMAN_AGENT' END,
        CASE WHEN i % 3 = 0 THEN NULL ELSE md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid END,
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
        md5('seed100-qaitem-' || i)::uuid,
        md5('seed100-qaeval-' || i)::uuid,
        md5('seed100-crit-' || i)::uuid,
        round((20.0 + (i % 6))::numeric, 2), 25.00, true, false,
        'El asesor validó la identidad del titular antes de entregar información.',
        'Cumple con la rúbrica oficial.'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, evaluation_id, criterion_id) DO NOTHING;

    INSERT INTO qa.qa_calibrations (tenant_id, id, evaluation_id, reviewer_user_id, is_independent_calibration, calibrated_score, score_delta, agreement_status, disagreement_notes)
    SELECT
        v_ta,
        md5('seed100-qacal-' || i)::uuid,
        md5('seed100-qaeval-' || i)::uuid,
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
        md5('seed100-qadisp-' || i)::uuid,
        md5('seed100-qaeval-' || i)::uuid,
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        'Solicito revisar el puntaje de empatía: el cliente agradeció la atención al final.',
        (ARRAY['OPEN','UNDER_REVIEW','UPHELD','PARTIALLY_ADJUSTED','REJECTED'])[1 + (i % 5)],
        v_u_qa_lead,
        'Revisado por el comité de calidad'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.sentiment_events (tenant_id, id, conversation_id, modality, sentiment_label, sentiment_score, frustration_score, urgency_score, escalation_risk_score, model_version, evidence_excerpt, detected_at)
    SELECT
        v_ta,
        md5('seed100-sent-' || i)::uuid,
        md5('seed100-conv-a-' || i)::uuid,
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
        md5('seed100-alert-' || i)::uuid,
        (ARRAY['SENTIMENT_ESCALATION','SLA_WARNING','QA_CRITICAL_FAIL','AI_ABSTENTION_SPIKE','QUEUE_OVERFLOW'])[1 + (i % 5)],
        (ARRAY['LOW','MEDIUM','HIGH','CRITICAL'])[1 + (i % 4)]::qa.alert_severity,
        (ARRAY['OPEN','ACKNOWLEDGED','IN_PROGRESS','RESOLVED'])[1 + (i % 4)],
        md5('seed100-conv-a-' || i)::uuid,
        md5('seed100-case-' || i)::uuid,
        md5('seed100-queue-' || i)::uuid,
        v_u_sup,
        (ARRAY['Cliente con alta frustración','Caso próximo a vencer SLA','Falla crítica en evaluación de calidad','Aumento de abstenciones del asistente IA','Desborde de cola'])[1 + (i % 5)],
        (ARRAY['El análisis de sentimiento detectó riesgo de escalamiento','Se consumió más del 80 % del plazo de respuesta','No se validó la identidad antes de entregar información','El asistente se abstuvo en más del 30 % de las consultas de la última hora','El tiempo de espera supera el umbral configurado'])[1 + (i % 5)]
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO qa.alert_acknowledgements (tenant_id, id, alert_id, user_id, action_taken, notes)
    SELECT
        v_ta,
        md5('seed100-aack-' || i)::uuid,
        md5('seed100-alert-' || i)::uuid,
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
        md5('seed100-comp-' || i)::uuid,
        'COMP_' || v_skill_codes[i],
        v_skill_names[i],
        (ARRAY['COMMUNICATION','COMPLIANCE','PRODUCT','SYSTEMS','NEGOTIATION'])[1 + (i % 5)],
        md5('seed100-skill-' || i)::uuid
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO training.training_modules (tenant_id, id, competency_id, code, title, module_type, estimated_duration_min, content_uri, linked_document_id, created_by)
    SELECT
        v_ta,
        md5('seed100-tmod-' || i)::uuid,
        md5('seed100-comp-' || i)::uuid,
        'MOD_' || v_skill_codes[i],
        (ARRAY['Microcurso: ','Lectura: ','Simulación: ','Evaluación: ','Laboratorio: ','Guía de coaching: '])[1 + (i % 6)] || v_skill_names[i],
        (ARRAY['MICROLEARNING','READING','SIMULATION','QUIZ','PRACTICE_LAB','COACHING_GUIDE'])[1 + (i % 6)],
        10 + (i % 35),
        'https://lms.acmefin.co/modules/' || lpad(i::text, 3, '0'),
        md5('seed100-kdoc-' || i)::uuid, v_u_qa_lead
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO training.training_recommendations (tenant_id, id, user_id, competency_id, training_module_id, trigger_source, evidence_evaluation_ids, rationale, baseline_metric_value, post_training_metric_value, status, reviewed_by_user_id)
    SELECT
        v_ta,
        md5('seed100-trec-' || i)::uuid,
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        md5('seed100-comp-' || i)::uuid,
        md5('seed100-tmod-' || i)::uuid,
        (ARRAY['QA_GAP','FCR_GAP','REOPEN_PATTERN','SUPERVISOR_FEEDBACK','POLICY_UPDATE'])[1 + (i % 5)],
        ARRAY[md5('seed100-qaeval-' || i)::uuid],
        'Brecha detectada en evaluaciones de calidad recientes',
        81.5000, 91.2000,
        (ARRAY['RECOMMENDED','APPROVED_BY_TRAINER','ASSIGNED','COMPLETED'])[1 + (i % 4)],
        v_u_qa_lead
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO training.training_assignments (tenant_id, id, recommendation_id, user_id, training_module_id, assigned_by_user_id, due_at, status)
    SELECT
        v_ta,
        md5('seed100-tass-' || i)::uuid,
        md5('seed100-trec-' || i)::uuid,
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        md5('seed100-tmod-' || i)::uuid,
        v_u_sup,
        v_now + make_interval(days => 7 + (i % 14)),
        (ARRAY['ASSIGNED','IN_PROGRESS','COMPLETED'])[1 + (i % 3)]
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO training.training_progress (tenant_id, id, assignment_id, user_id, progress_pct, assessment_score, attempts_count, time_spent_sec)
    SELECT
        v_ta,
        md5('seed100-tprog-' || i)::uuid,
        md5('seed100-tass-' || i)::uuid,
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        CASE i % 3 WHEN 2 THEN 100.00 WHEN 1 THEN 55.00 ELSE 15.00 END,
        CASE WHEN i % 3 = 2 THEN round((84.0 + (i % 16))::numeric, 2) ELSE NULL END,
        1 + (i % 2), 300 + (i * 15)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, assignment_id) DO NOTHING;

    INSERT INTO training.coaching_sessions (tenant_id, id, agent_user_id, coach_user_id, competency_id, linked_evaluation_id, scheduled_at, status, agenda, commitments_summary)
    SELECT
        v_ta,
        md5('seed100-coach-' || i)::uuid,
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        v_u_sup,
        md5('seed100-comp-' || i)::uuid,
        md5('seed100-qaeval-' || i)::uuid,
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
    SELECT md5('seed100-mdef-' || k.ord)::uuid, v_ta, k.code, k.name, k.domain, 'Gerencia de Operaciones', k.unit
    FROM (VALUES
        (1, 'ACME_AHT_VOZ', 'Tiempo medio de atención en voz', 'OPERATIONAL', 'seconds'),
        (2, 'ACME_ASA', 'Tiempo medio de respuesta (ASA)', 'OPERATIONAL', 'seconds'),
        (3, 'ACME_ABANDONO', 'Tasa de abandono', 'OPERATIONAL', 'ratio'),
        (4, 'ACME_NS_20S', 'Nivel de servicio a 20 s', 'OPERATIONAL', 'ratio'),
        (5, 'ACME_FCR_7D', 'Resolución en primer contacto (7 días)', 'HUMAN_PERFORMANCE', 'ratio'),
        (6, 'ACME_OCUPACION', 'Ocupación de asesores', 'WFM', 'ratio'),
        (7, 'ACME_ADHERENCIA', 'Adherencia al horario', 'WFM', 'ratio'),
        (8, 'ACME_WAPE_PRONOSTICO', 'Error del pronóstico (WAPE)', 'WFM', 'ratio'),
        (9, 'ACME_CONTENCION_BOT', 'Contención del asistente virtual', 'AI_PERFORMANCE', 'ratio'),
        (10, 'ACME_GROUNDEDNESS', 'Respuestas IA con sustento verificado', 'AI_PERFORMANCE', 'ratio'),
        (11, 'ACME_ABSTENCION_IA', 'Tasa de abstención de la IA', 'AI_PERFORMANCE', 'ratio'),
        (12, 'ACME_QA_PROMEDIO', 'Puntaje promedio de calidad', 'QA', 'ratio'),
        (13, 'ACME_QA_FALLAS_CRIT', 'Fallas críticas de calidad', 'QA', 'count'),
        (14, 'ACME_PQRS_VENCIDAS', 'PQRS vencidas', 'PQRS', 'count'),
        (15, 'ACME_PQRS_TMR', 'Tiempo medio de respuesta PQRS', 'PQRS', 'seconds'),
        (16, 'ACME_REAPERTURAS', 'Casos reabiertos', 'PQRS', 'ratio'),
        (17, 'ACME_KB_USO', 'Consultas resueltas con la base de conocimiento', 'KNOWLEDGE', 'ratio'),
        (18, 'ACME_KB_SIN_REVISAR', 'Artículos sin revisar en 90 días', 'KNOWLEDGE', 'count'),
        (19, 'ACME_COSTO_CONTACTO', 'Costo por contacto', 'COST', 'usd'),
        (20, 'ACME_COSTO_IA', 'Costo de IA por conversación', 'COST', 'usd')
    ) AS k(ord, code, name, domain, unit)
    WHERE k.ord <= v_n
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO analytics.metric_definition_versions (id, metric_definition_id, version_number, formula_expression, denominator_definition, inclusions_exclusions, observation_window, granularity, allowed_dimensions)
    SELECT
        md5('seed100-mdefv-' || i)::uuid,
        md5('seed100-mdef-' || i)::uuid,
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
            md5('seed100-mfact-' || i)::uuid,
            md5('seed100-mdef-' || i)::uuid,
            md5('seed100-mdefv-' || i)::uuid,
            v_now - make_interval(hours => (i % 240)),
            v_now - make_interval(hours => (i % 240)) + interval '1 hour',
            'HOURLY',
            (ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY','EMAIL','VOICEBOT'])[1 + (i % 5)]::channel.channel_type,
            md5('seed100-queue-' || i)::uuid,
            80 + (i % 20), 100, round(((80 + (i % 20))::numeric / 100.0), 6),
            v_now - make_interval(hours => (i % 240))
        FROM generate_series(1, v_n) i
        ON CONFLICT DO NOTHING;
    END IF;

    INSERT INTO analytics.metric_snapshots (tenant_id, id, snapshot_type, snapshot_at, timezone_used, payload, reconciliation_status)
    SELECT
        v_ta,
        md5('seed100-msnap-' || i)::uuid,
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
        md5('seed100-fm-' || i)::uuid,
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
        md5('seed100-fmv-' || i)::uuid,
        md5('seed100-fm-' || i)::uuid,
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
        md5('seed100-frun-' || i)::uuid,
        md5('seed100-fmv-' || i)::uuid,
        (ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY','EMAIL','VOICEBOT'])[1 + (i % 5)]::channel.channel_type,
        md5('seed100-queue-' || i)::uuid,
        v_now - interval '24 hours', v_now,
        'COMPLETED', v_u_sup, v_now - interval '25 hours'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO wfm.forecast_points (tenant_id, id, forecast_run_id, interval_start, interval_end, predicted_volume, lower_bound_p10, upper_bound_p90, predicted_aht_sec, required_agents_net, required_agents_gross)
    SELECT
        v_ta,
        md5('seed100-fpt-' || i)::uuid,
        md5('seed100-frun-' || i)::uuid,
        v_now - make_interval(mins => (i * 30)),
        v_now - make_interval(mins => ((i - 1) * 30)),
        40 + (i % 35), 32 + (i % 35), 48 + (i % 35), 210, 6.0, 8.5
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, forecast_run_id, interval_start) DO NOTHING;

    INSERT INTO wfm.forecast_actuals (tenant_id, id, channel_type, queue_id, interval_start, interval_end, actual_volume, actual_handled, actual_abandoned, actual_aht_sec, actual_sla_pct)
    SELECT
        v_ta,
        md5('seed100-fact-' || i)::uuid,
        (ARRAY['WHATSAPP','WEB_CHAT','TELEPHONY','EMAIL','VOICEBOT'])[1 + (i % 5)]::channel.channel_type,
        md5('seed100-queue-' || i)::uuid,
        v_now - make_interval(mins => (i * 30)),
        v_now - make_interval(mins => ((i - 1) * 30)),
        42 + (i % 35), 40 + (i % 35), 2, 205, 89.00
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO wfm.workforce_schedules (tenant_id, id, user_id, team_id, queue_id, shift_date, shift_start, shift_end, activity_type, is_published, created_by)
    SELECT
        v_ta,
        md5('seed100-sched-' || i)::uuid,
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        md5('seed100-team-a-' || (1 + ((i - 1) % 5)))::uuid,
        md5('seed100-queue-' || i)::uuid,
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
        md5('seed100-scen-' || i)::uuid,
        md5('seed100-frun-' || i)::uuid,
        'Escenario ' || (ARRAY['base','temporada alta','campaña de portabilidad','contingencia','mayor contención del bot'])[1 + (i % 5)] || ' — semana ' || (1 + (i - 1) / 5),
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
            md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
            (ARRAY['CONVERSATION_VIEWED','CASE_UPDATED','KB_SEARCHED','AI_RESPONSE_SENT','EXPORT_REQUESTED'])[1 + (i % 5)],
            'conversation.conversations',
            md5('seed100-conv-a-' || i)::text,
            jsonb_build_object('seq', i, 'ok', true),
            'Operación registrada por el sistema',
            'seed100-audit-a-' || lpad(i::text, 4, '0')
        FROM generate_series(1, v_n) i;
    END IF;

    -- Fase 3: el seed ya NO siembra checkpoints «firmados» ni exportaciones «WORM» ficticias
    -- (no tenían firma y apuntaban a rutas inexistentes). Los checkpoints reales los firma el
    -- worker (npm run audit:checkpoint) y las exportaciones se solicitan por la API.

    -- Política de retención de Acme (Colombia) y regla por defecto. Plazos y bases legales
    -- SINTÉTICOS: deben validarse con el área legal antes de usarse en un entorno real.
    INSERT INTO audit.retention_policies (tenant_id, id, data_category, jurisdiction, retention_days, disposition_action, legal_basis, approved_by_legal_user_id)
    SELECT
        v_ta,
        md5('seed100-rpol-' || c.cat || '-' || j.jur)::uuid,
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
        md5('seed100-lh-' || i)::uuid,
        'LH-HIST-2026-' || lpad(i::text, 4, '0'),
        'CONVERSATION',
        md5('seed100-conv-a-' || i)::text,
        'MESSAGES',
        'EXP-HIST-2026-' || lpad(i::text, 4, '0'),
        'Retención legal cerrada al finalizar el expediente',
        v_u_admin, v_u_admin, false, v_now - make_interval(days => i % 20)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    INSERT INTO audit.deletion_jobs (tenant_id, id, dsr_id, data_category, target_resource_type, target_resource_id, disposition_action, status, records_affected, disposition_certificate_uri, requested_by_user_id, executed_at)
    SELECT
        v_ta,
        md5('seed100-djob-' || i)::uuid,
        md5('seed100-dsr-' || i)::uuid,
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
        md5('seed100-sync-' || i)::uuid,
        md5('seed100-chacc-' || i)::uuid,
        'messages_inbound_v1',
        'cursor_' || lpad(i::text, 6, '0'),
        (ARRAY['OK','OK','OK','LAGGING'])[1 + (i % 4)]
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, channel_account_id, stream_name) DO NOTHING;

    INSERT INTO integration.integration_health_checks (tenant_id, id, channel_account_id, integration_name, status, latency_ms, error_rate_pct, checked_at)
    SELECT
        v_ta,
        md5('seed100-ihc-' || i)::uuid,
        md5('seed100-chacc-' || i)::uuid,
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
        md5('seed100-extmap-' || i)::uuid,
        (ARRAY['SALESFORCE','SAP_CRM','ZENDESK','HUBSPOT'])[1 + (i % 4)],
        'CONTACT',
        md5('seed100-contact-a-' || i)::uuid,
        'EXT-CONT-' || lpad(i::text, 6, '0'),
        'BIDIRECTIONAL', v_now - make_interval(hours => i % 48)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, external_system, entity_type, external_entity_id) DO NOTHING;

    -- Fase 2: sin eventos de Outbox ni registros de Inbox sembrados. Antes se marcaban eventos
    -- como PUBLISHED sin que existiera un broker (dato falso). Los eventos nacen de acciones reales.

    INSERT INTO integration.idempotency_keys (tenant_id, id, idempotency_key, request_method, request_path, request_hash, response_status_code, response_body, status)
    SELECT
        v_ta,
        md5('seed100-idem-' || i)::uuid,
        'req-idem-2026-' || lpad(i::text, 5, '0'),
        'POST', '/api/v1/conversations',
        encode(digest('req-' || i, 'sha256'), 'hex'),
        201, jsonb_build_object('conversationId', md5('seed100-conv-a-' || i)::uuid), 'COMPLETED'
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, idempotency_key, request_path) DO NOTHING;

    -- Avisos internos (IN_APP) sintéticos y coherentes: no hay proveedor de correo, Slack/Teams
    -- ni webhook aprobado, así que no se siembran envíos por esos canales. payload.synthetic = true.
    INSERT INTO integration.notification_jobs (tenant_id, id, recipient_user_id, notification_channel, template_code, payload, priority, status, sent_at)
    SELECT
        v_ta,
        md5('seed100-notif-' || i)::uuid,
        md5('seed100-user-a-' || (1 + ((i - 1) % 13)))::uuid,
        'IN_APP',
        (ARRAY['CONVERSATION_ASSIGNED','WORK_ITEM_ASSIGNED','CONVERSATION_TRANSFERRED','WORK_ITEM_ESCALATED'])[1 + (i % 4)],
        jsonb_build_object('synthetic', true, 'ref', i),
        (ARRAY['LOW','MEDIUM','HIGH'])[1 + (i % 3)]::cases.priority_level,
        'SENT',
        v_now - make_interval(mins => i * 3)
    FROM generate_series(1, v_n) i
    ON CONFLICT (tenant_id, id) DO NOTHING;

    RAISE NOTICE 'Set de datos realista (% filas por tabla operativa) cargado en los 16 schemas.', v_n;
END
$$;

-- Refrescar vista materializada ejecutiva con todo el volumen nuevo
SELECT analytics.refresh_executive_views(false);
