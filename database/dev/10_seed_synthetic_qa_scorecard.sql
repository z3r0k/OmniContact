-- ============================================================================
-- SOLO DESARROLLO — Scorecard de QA SINTÉTICO (Fase 5, decisión del usuario 2026-12-06)
--
-- * Un scorecard por organización con los 11 criterios de la fase y pesos IGUALES.
-- * Queda en BORRADOR (DRAFT) y marcado SYNTHETIC_DEV: la base impide publicarlo. Los pesos,
--   errores críticos y la nota mínima reales son decisión de QA/negocio y deben proponerse como
--   un scorecard operativo nuevo y aprobarse con cuatro ojos.
-- * Mientras no haya un scorecard publicado, el pipeline registra cada interacción elegible
--   como excepción NO_PUBLISHED_SCORECARD (no desaparece del denominador).
-- Requiere el script 28. Idempotente (identificadores deterministas).
-- ============================================================================
BEGIN;

DO $$
DECLARE
    t        RECORD;
    v_author UUID;
    v_sc     UUID;
    v_ver    UUID;
BEGIN
    IF to_regclass('qa.qa_interaction_coverage') IS NULL THEN
        RAISE EXCEPTION 'El seed 10 requiere el script 28';
    END IF;
    FOR t IN SELECT id FROM platform.tenants ORDER BY id LOOP
        -- Autoría: liderazgo de QA si existe; si no, administración de la organización
        SELECT m.user_id INTO v_author
          FROM iam.user_tenant_memberships m
          JOIN iam.user_role_assignments ura ON ura.tenant_id = m.tenant_id AND ura.user_id = m.user_id
          JOIN iam.roles r ON r.tenant_id = ura.tenant_id AND r.id = ura.role_id
         WHERE m.tenant_id = t.id AND r.code IN ('QA_LEAD', 'TENANT_ADMIN')
         ORDER BY (r.code = 'QA_LEAD') DESC, m.user_id
         LIMIT 1;
        IF v_author IS NULL THEN
            SELECT user_id INTO v_author FROM iam.user_tenant_memberships WHERE tenant_id = t.id ORDER BY user_id LIMIT 1;
        END IF;
        CONTINUE WHEN v_author IS NULL;

        v_sc  := md5('qa-sintetico-scorecard:' || t.id)::uuid;
        v_ver := md5('qa-sintetico-version-1:' || t.id)::uuid;

        INSERT INTO qa.qa_scorecards (tenant_id, id, code, name, description, target_subject_type, channel_types, created_by, data_origin)
        VALUES (t.id, v_sc, 'QA-SINTETICO', 'SINTÉTICO — scorecard de ejemplo (sin aprobar por QA)',
                'Scorecard de desarrollo con los 11 criterios de la Fase 5 y pesos iguales. No es una rúbrica aprobada.',
                'HYBRID', '{}', v_author, 'SYNTHETIC_DEV')
        ON CONFLICT (tenant_id, code) DO NOTHING;

        INSERT INTO qa.qa_scorecard_versions (tenant_id, id, scorecard_id, version_number, passing_score, status, created_by,
                                              change_summary, min_evidence_confidence, supported_languages, data_origin)
        SELECT t.id, v_ver, s.id, 1, 80.00, 'DRAFT', v_author,
               'SINTÉTICO: estructura de ejemplo; pesos, críticos y nota mínima pendientes de decisión de QA', 0.600, '{es}', 'SYNTHETIC_DEV'
          FROM qa.qa_scorecards s WHERE s.tenant_id = t.id AND s.code = 'QA-SINTETICO'
        ON CONFLICT (tenant_id, scorecard_id, version_number) DO NOTHING;

        INSERT INTO qa.qa_criteria (tenant_id, id, scorecard_version_id, criterion_code, category, description, weight_pct,
                                    is_critical_fail, display_order, evaluation_method, rule_code, applicability)
        SELECT t.id, md5('qa-sintetico-criterio:' || t.id || ':' || c.code)::uuid, v.id, c.code, c.category, c.description,
               c.weight, c.critical, c.ord, c.method, c.rule, c.applicability::jsonb
          FROM qa.qa_scorecard_versions v
          JOIN qa.qa_scorecards s ON s.tenant_id = v.tenant_id AND s.id = v.scorecard_id AND s.code = 'QA-SINTETICO'
          CROSS JOIN (VALUES
            (1,  'SALUDO_AUTENTICACION', 'PROTOCOLO',  'Saluda e identifica el inicio de la atención',                         9.09, false, 'DETERMINISTIC', 'GREETING_PRESENT',          '{}'),
            (2,  'COMPRENSION',          'NECESIDAD',  'Comprende la necesidad del cliente',                                   9.09, false, 'SEMANTIC',      NULL,                        '{}'),
            (3,  'CLASIFICACION',        'NECESIDAD',  'La interacción queda clasificada (intención o tipificación)',          9.09, false, 'DETERMINISTIC', 'CONVERSATION_CLASSIFIED',   '{}'),
            (4,  'EXACTITUD',            'RESPUESTA',  'La respuesta es exacta y suficiente',                                  9.09, false, 'SEMANTIC',      NULL,                        '{}'),
            (5,  'PROCEDIMIENTO',        'CUMPLIMIENTO','Sigue el procedimiento y guion aplicables',                           9.09, false, 'HUMAN_ONLY',    NULL,                        '{}'),
            (6,  'CONOCIMIENTO_CITAS',   'CONOCIMIENTO','Las respuestas con conocimiento citan su fuente',                     9.09, false, 'DETERMINISTIC', 'KNOWLEDGE_CITED',           '{}'),
            (7,  'PRIVACIDAD',           'CUMPLIMIENTO','Verifica la identidad antes de tratar datos de la cuenta',            9.09, false, 'DETERMINISTIC', 'IDENTITY_VERIFIED',         '{}'),
            (8,  'CLARIDAD',             'COMUNICACION','Se comunica con claridad y empatía',                                  9.09, false, 'SEMANTIC',      NULL,                        '{}'),
            (9,  'RESOLUCION_CIERRE',    'RESOLUCION', 'Cierra la atención confirmando la resolución',                         9.09, false, 'DETERMINISTIC', 'CLOSING_PRESENT',           '{"requiresComplete": true}'),
            (10, 'ESCALAMIENTO',         'RESOLUCION', 'Escala a una persona cuando el cliente lo pide',                       9.09, false, 'DETERMINISTIC', 'HANDOFF_WHEN_REQUESTED',    '{}'),
            (11, 'ERRORES_CRITICOS',     'RIESGO',     'No expone datos sensibles (tarjetas, códigos de seguridad, claves)',   9.10, true,  'DETERMINISTIC', 'NO_SENSITIVE_DATA_EXPOSED', '{}')
          ) AS c(ord, code, category, description, weight, critical, method, rule, applicability)
         WHERE v.tenant_id = t.id AND v.version_number = 1
        ON CONFLICT (tenant_id, scorecard_version_id, criterion_code) DO NOTHING;
    END LOOP;
END
$$;

COMMIT;
