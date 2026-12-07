-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x
-- Script 28: QA — evaluación automática de interacciones elegibles, cobertura con
--            excepciones, calibración humano vs evaluador y apelaciones (Fase 5, GAP-M18-001)
--
-- Reglas de la fase:
--  * Ningún scorecard real viene en este script: los pesos, errores críticos y nota mínima
--    son decisión de QA/negocio. Se configuran como versiones en borrador que aprueba otra
--    persona (cuatro ojos). Una versión publicada es inmutable.
--  * Los datos de QA existentes (sembrados) quedan data_origin = 'SEED_DEMO': no se borran,
--    se excluyen de indicadores y se muestran aparte como demostración.
--  * Cobertura separada: captura, evaluación automática (o excepción con motivo) y revisión
--    humana. Las interacciones no evaluadas permanecen en el denominador.
--  * Ninguna puntuación dispara sanciones ni decisiones laborales: un error crítico solo
--    pide revisión humana.
--  * Evaluaciones inmutables: una revisión humana o la resolución de una apelación crea una
--    evaluación nueva que reemplaza a la anterior y la conserva.
--
-- Idempotente y atómico. Reversión: 28_qa_automatic_evaluation.down.sql
-- Requiere los scripts 15, 18, 24 (Outbox) y 26 (auditoría firmada).
-- ============================================================================

BEGIN;

DO $$
BEGIN
    IF to_regprocedure('integration.enqueue_domain_event(uuid,text,text,text,text,text,uuid,jsonb,text,platform.data_classification,text,text)') IS NULL THEN
        RAISE EXCEPTION 'El script 28 requiere el 24 (Outbox)';
    END IF;
    IF to_regclass('audit.signing_keys') IS NULL THEN
        RAISE EXCEPTION 'El script 28 requiere el 26 (auditoría firmada)';
    END IF;
END
$$;

-- Las escrituras de un superusuario son cargas de datos (seeds/migraciones), no operación.
CREATE OR REPLACE FUNCTION qa.session_is_superuser()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path = pg_catalog
AS $$ SELECT COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), false) $$;

-- 1. Configuración del programa de QA por organización -------------------------------------------
CREATE TABLE IF NOT EXISTS qa.qa_program_settings (
    tenant_id               UUID NOT NULL PRIMARY KEY,
    -- Estados de conversación que hacen elegible una interacción (decisión del usuario 2026-12-06)
    eligible_statuses       conversation.conversation_status[] NOT NULL DEFAULT '{RESOLVED,CLOSED,ABANDONED}',
    -- Solo con participación de un asesor o agente IA (sin ella no hay sujeto evaluable)
    require_participation   BOOLEAN NOT NULL DEFAULT true,
    -- Apelación: sin plazo (NULL) hasta que exista la política laboral; una instancia
    dispute_window_days     INTEGER CHECK (dispute_window_days IS NULL OR dispute_window_days BETWEEN 1 AND 365),
    max_dispute_instances   SMALLINT NOT NULL DEFAULT 1 CHECK (max_dispute_instances BETWEEN 1 AND 3),
    -- Motor semántico: NONE hasta que se apruebe un proveedor (Fase 7)
    semantic_engine_code    TEXT NOT NULL DEFAULT 'NONE' CHECK (semantic_engine_code IN ('NONE')),
    updated_by              UUID,
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

-- 2. Origen de los datos y gobierno de scorecards -----------------------------------------------
ALTER TABLE qa.qa_scorecards
    ADD COLUMN IF NOT EXISTS data_origin TEXT NOT NULL DEFAULT 'OPERATIONAL';
ALTER TABLE qa.qa_scorecard_versions
    ADD COLUMN IF NOT EXISTS data_origin             TEXT NOT NULL DEFAULT 'OPERATIONAL',
    ADD COLUMN IF NOT EXISTS change_summary          TEXT,
    ADD COLUMN IF NOT EXISTS min_evidence_confidence NUMERIC(4,3) NOT NULL DEFAULT 0.600,
    ADD COLUMN IF NOT EXISTS supported_languages     TEXT[] NOT NULL DEFAULT '{es}',
    ADD COLUMN IF NOT EXISTS approved_by             UUID,
    ADD COLUMN IF NOT EXISTS approval_reference      TEXT,
    ADD COLUMN IF NOT EXISTS approved_at             TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS retired_at              TIMESTAMPTZ;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'qa_scorecards_origin_check') THEN
        -- Todo lo existente antes de este script proviene de los seeds: no hay código que lo cree.
        UPDATE qa.qa_scorecards SET data_origin = 'SEED_DEMO';
        ALTER TABLE qa.qa_scorecards ADD CONSTRAINT qa_scorecards_origin_check
            CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'qa_scorecard_versions_origin_check') THEN
        UPDATE qa.qa_scorecard_versions SET data_origin = 'SEED_DEMO';
        ALTER TABLE qa.qa_scorecard_versions ADD CONSTRAINT qa_scorecard_versions_origin_check
            CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV'));
        ALTER TABLE qa.qa_scorecard_versions ADD CONSTRAINT qa_scorecard_versions_conf_check
            CHECK (min_evidence_confidence BETWEEN 0 AND 1);
        ALTER TABLE qa.qa_scorecard_versions ADD CONSTRAINT qa_scorecard_versions_publish_check
            CHECK (status NOT IN ('PUBLISHED', 'RETIRED') OR data_origin = 'SEED_DEMO'
                   OR (approved_by IS NOT NULL AND approval_reference IS NOT NULL AND approved_at IS NOT NULL
                       AND approved_by <> created_by));
    END IF;
END
$$;

ALTER TABLE qa.qa_scorecard_versions DROP CONSTRAINT IF EXISTS qa_scorecard_versions_approver_fk;
ALTER TABLE qa.qa_scorecard_versions ADD CONSTRAINT qa_scorecard_versions_approver_fk
    FOREIGN KEY (tenant_id, approved_by) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT;

-- Una sola versión publicada (operativa) por scorecard
CREATE UNIQUE INDEX IF NOT EXISTS ux_qa_scorecard_one_published
    ON qa.qa_scorecard_versions (tenant_id, scorecard_id)
    WHERE status = 'PUBLISHED' AND data_origin = 'OPERATIONAL';

-- Criterios: método de evaluación, regla determinista y aplicabilidad
ALTER TABLE qa.qa_criteria
    ADD COLUMN IF NOT EXISTS evaluation_method TEXT NOT NULL DEFAULT 'SEMANTIC',
    ADD COLUMN IF NOT EXISTS rule_code         TEXT,
    ADD COLUMN IF NOT EXISTS rule_config       JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS applicability     JSONB NOT NULL DEFAULT '{}'::jsonb;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'qa_criteria_method_check') THEN
        ALTER TABLE qa.qa_criteria ADD CONSTRAINT qa_criteria_method_check
            CHECK (evaluation_method IN ('DETERMINISTIC', 'SEMANTIC', 'HUMAN_ONLY'));
        ALTER TABLE qa.qa_criteria ADD CONSTRAINT qa_criteria_rule_check
            CHECK ((evaluation_method = 'DETERMINISTIC') = (rule_code IS NOT NULL));
        ALTER TABLE qa.qa_criteria ADD CONSTRAINT qa_criteria_rule_code_check
            CHECK (rule_code IS NULL OR rule_code IN (
                'GREETING_PRESENT', 'CLOSING_PRESENT', 'IDENTITY_VERIFIED', 'NO_SENSITIVE_DATA_EXPOSED',
                'CONVERSATION_CLASSIFIED', 'KNOWLEDGE_CITED', 'HANDOFF_WHEN_REQUESTED'));
    END IF;
END
$$;

-- Guardas: nacimiento en DRAFT, cuatro ojos al publicar, inmutable una vez publicada.
CREATE OR REPLACE FUNCTION qa.guard_scorecard_version()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    v_actor   UUID := platform.current_actor_id();
    v_weights NUMERIC;
    v_count   INTEGER;
BEGIN
    IF qa.session_is_superuser() THEN
        -- Carga de datos: lo que no nace en borrador es demostración, nunca operación
        IF TG_OP = 'INSERT' AND NEW.status <> 'DRAFT' AND NEW.data_origin = 'OPERATIONAL' THEN
            NEW.data_origin := 'SEED_DEMO';
        END IF;
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    END IF;
    IF TG_OP = 'DELETE' THEN
        IF OLD.status <> 'DRAFT' THEN
            RAISE EXCEPTION 'Una versión de scorecard % no se borra (solo borradores)', OLD.status USING ERRCODE = '42501';
        END IF;
        RETURN OLD;
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'DRAFT' OR NEW.data_origin <> 'OPERATIONAL' THEN
            RAISE EXCEPTION 'Una versión de scorecard nace en DRAFT y operativa' USING ERRCODE = '42501';
        END IF;
        RETURN NEW;
    END IF;
    -- UPDATE
    IF OLD.status = 'DRAFT' THEN
        IF NEW.status = 'PUBLISHED' THEN
            IF OLD.data_origin <> 'OPERATIONAL' THEN
                RAISE EXCEPTION 'Un scorecard % no se publica: cree una versión operativa y apruébela', OLD.data_origin
                    USING ERRCODE = '42501';
            END IF;
            IF v_actor IS NULL OR NEW.approved_by IS DISTINCT FROM v_actor THEN
                RAISE EXCEPTION 'La aprobación debe registrarla la persona que aprueba' USING ERRCODE = '42501';
            END IF;
            IF NEW.approved_by = OLD.created_by THEN
                RAISE EXCEPTION 'Cuatro ojos: quien diseñó el scorecard no puede aprobarlo' USING ERRCODE = '42501';
            END IF;
            SELECT COALESCE(sum(weight_pct), 0), count(*) INTO v_weights, v_count
              FROM qa.qa_criteria WHERE tenant_id = OLD.tenant_id AND scorecard_version_id = OLD.id;
            IF v_count = 0 OR v_weights <> 100 THEN
                RAISE EXCEPTION 'Los pesos de los criterios deben sumar 100 (suman %)', v_weights USING ERRCODE = '23514';
            END IF;
        ELSIF NEW.status NOT IN ('DRAFT', 'CALIBRATING') THEN
            RAISE EXCEPTION 'Transición de scorecard no permitida: % -> %', OLD.status, NEW.status USING ERRCODE = '42501';
        END IF;
        IF NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.data_origin IS DISTINCT FROM OLD.data_origin
           OR NEW.scorecard_id IS DISTINCT FROM OLD.scorecard_id OR NEW.version_number IS DISTINCT FROM OLD.version_number THEN
            RAISE EXCEPTION 'Autor, origen y número de versión no se modifican' USING ERRCODE = '42501';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.status IN ('DRAFT', 'CALIBRATING') AND NEW.status IN ('DRAFT', 'CALIBRATING', 'PUBLISHED') THEN
        RETURN NEW;
    END IF;
    IF OLD.status = 'PUBLISHED' AND NEW.status = 'RETIRED'
       AND (to_jsonb(NEW) - 'status' - 'retired_at') = (to_jsonb(OLD) - 'status' - 'retired_at') THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Una versión de scorecard % es inmutable (cree una versión nueva)', OLD.status USING ERRCODE = '42501';
END;
$$;
DROP TRIGGER IF EXISTS trg_qa_scorecard_version_guard ON qa.qa_scorecard_versions;
CREATE TRIGGER trg_qa_scorecard_version_guard BEFORE INSERT OR UPDATE OR DELETE ON qa.qa_scorecard_versions
    FOR EACH ROW EXECUTE FUNCTION qa.guard_scorecard_version();

CREATE OR REPLACE FUNCTION qa.guard_criteria()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    v_status TEXT;
BEGIN
    IF qa.session_is_superuser() THEN
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    END IF;
    SELECT status INTO v_status FROM qa.qa_scorecard_versions
     WHERE tenant_id = COALESCE(NEW.tenant_id, OLD.tenant_id)
       AND id = COALESCE(NEW.scorecard_version_id, OLD.scorecard_version_id);
    IF v_status IS DISTINCT FROM 'DRAFT' THEN
        RAISE EXCEPTION 'Los criterios de una versión % no se modifican', v_status USING ERRCODE = '42501';
    END IF;
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;
DROP TRIGGER IF EXISTS trg_qa_criteria_guard ON qa.qa_criteria;
CREATE TRIGGER trg_qa_criteria_guard BEFORE INSERT OR UPDATE OR DELETE ON qa.qa_criteria
    FOR EACH ROW EXECUTE FUNCTION qa.guard_criteria();

-- 3. Evaluaciones: trazabilidad completa e inmutabilidad ----------------------------------------
ALTER TABLE qa.qa_evaluations
    ADD COLUMN IF NOT EXISTS data_origin                 TEXT NOT NULL DEFAULT 'OPERATIONAL',
    ADD COLUMN IF NOT EXISTS engine_code                 TEXT,
    ADD COLUMN IF NOT EXISTS engine_version              TEXT,
    ADD COLUMN IF NOT EXISTS confidence                  NUMERIC(4,3) CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
    ADD COLUMN IF NOT EXISTS limitations                 JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS evidence_manifest           JSONB,
    ADD COLUMN IF NOT EXISTS evidence_sha256             TEXT CHECK (evidence_sha256 IS NULL OR evidence_sha256 ~ '^[0-9a-f]{64}$'),
    ADD COLUMN IF NOT EXISTS scored_weight_pct           NUMERIC(5,2),
    ADD COLUMN IF NOT EXISTS calibration_state           TEXT,
    ADD COLUMN IF NOT EXISTS review_reasons              TEXT[] NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS supersedes_evaluation_id    UUID,
    ADD COLUMN IF NOT EXISTS superseded_by_evaluation_id UUID,
    ADD COLUMN IF NOT EXISTS correlation_id              TEXT;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'qa_evaluations_origin_check') THEN
        UPDATE qa.qa_evaluations SET data_origin = 'SEED_DEMO';
        ALTER TABLE qa.qa_evaluations ADD CONSTRAINT qa_evaluations_origin_check
            CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV'));
        ALTER TABLE qa.qa_evaluations ADD CONSTRAINT qa_evaluations_calibration_state_check
            CHECK (calibration_state IS NULL OR calibration_state IN ('CALIBRATED', 'UNCALIBRATED', 'NOT_APPLICABLE'));
        -- Una evaluación operativa automática identifica su motor y su evidencia
        ALTER TABLE qa.qa_evaluations ADD CONSTRAINT qa_evaluations_traceability_check
            CHECK (data_origin <> 'OPERATIONAL' OR (engine_code IS NOT NULL AND engine_version IS NOT NULL
                   AND evidence_sha256 IS NOT NULL AND evidence_manifest IS NOT NULL));
    END IF;
END
$$;
ALTER TABLE qa.qa_evaluations DROP CONSTRAINT IF EXISTS qa_evaluations_evaluator_type_check;
ALTER TABLE qa.qa_evaluations ADD CONSTRAINT qa_evaluations_evaluator_type_check
    CHECK (evaluator_type IN ('AI_AUTOMATED', 'AUTOMATED_RULES', 'HUMAN_QA', 'CALIBRATION_PANEL', 'APPEAL_REVIEW'));
ALTER TABLE qa.qa_evaluations DROP CONSTRAINT IF EXISTS qa_evaluations_evaluation_status_check;
ALTER TABLE qa.qa_evaluations ADD CONSTRAINT qa_evaluations_evaluation_status_check
    CHECK (evaluation_status IN ('PENDING', 'COMPLETED', 'NEEDS_HUMAN_REVIEW', 'EXCEPTION_SKIPPED', 'DISPUTED',
                                 'CALIBRATED', 'OVERTURNED', 'SUPERSEDED'));
ALTER TABLE qa.qa_evaluations DROP CONSTRAINT IF EXISTS qa_evaluations_supersedes_fk;
ALTER TABLE qa.qa_evaluations ADD CONSTRAINT qa_evaluations_supersedes_fk
    FOREIGN KEY (tenant_id, supersedes_evaluation_id) REFERENCES qa.qa_evaluations (tenant_id, id) ON DELETE RESTRICT;

-- Una evaluación automática operativa por interacción (idempotencia del pipeline)
CREATE UNIQUE INDEX IF NOT EXISTS ux_qa_auto_evaluation_once
    ON qa.qa_evaluations (tenant_id, conversation_id)
    WHERE data_origin = 'OPERATIONAL' AND evaluator_type IN ('AUTOMATED_RULES', 'AI_AUTOMATED');
CREATE INDEX IF NOT EXISTS idx_qa_evaluations_origin_status
    ON qa.qa_evaluations (tenant_id, data_origin, evaluation_status, evaluated_at DESC);

ALTER TABLE qa.qa_evaluation_items
    ADD COLUMN IF NOT EXISTS result            TEXT,
    ADD COLUMN IF NOT EXISTS evaluation_method TEXT,
    ADD COLUMN IF NOT EXISTS evidence_locator  JSONB,
    ADD COLUMN IF NOT EXISTS confidence        NUMERIC(4,3) CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1),
    ADD COLUMN IF NOT EXISTS limitation        TEXT;
ALTER TABLE qa.qa_evaluation_items ALTER COLUMN passed DROP NOT NULL;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'qa_evaluation_items_result_check') THEN
        ALTER TABLE qa.qa_evaluation_items ADD CONSTRAINT qa_evaluation_items_result_check
            CHECK (result IS NULL OR result IN ('PASS', 'FAIL', 'NOT_APPLICABLE', 'NOT_EVALUATED'));
        ALTER TABLE qa.qa_evaluation_items ADD CONSTRAINT qa_evaluation_items_limitation_check
            CHECK (result IS DISTINCT FROM 'NOT_EVALUATED' OR limitation IS NOT NULL);
    END IF;
END
$$;

-- Inmutabilidad de evaluaciones operativas: solo cambian su estado y el enlace a su reemplazo.
CREATE OR REPLACE FUNCTION qa.guard_evaluation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
    IF qa.session_is_superuser() THEN
        IF TG_OP = 'INSERT' AND NEW.data_origin = 'OPERATIONAL' THEN
            NEW.data_origin := 'SEED_DEMO';
        END IF;
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    END IF;
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Las evaluaciones de QA no se borran' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.data_origin <> 'OPERATIONAL' THEN
            RAISE EXCEPTION 'Solo una carga de datos puede crear evaluaciones de demostración' USING ERRCODE = '42501';
        END IF;
        IF NEW.evaluation_status NOT IN ('COMPLETED', 'NEEDS_HUMAN_REVIEW') THEN
            RAISE EXCEPTION 'Una evaluación nace COMPLETED o NEEDS_HUMAN_REVIEW' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.data_origin <> 'OPERATIONAL' THEN
        RAISE EXCEPTION 'Los datos de demostración no se modifican' USING ERRCODE = '42501';
    END IF;
    IF (to_jsonb(NEW) - 'evaluation_status' - 'superseded_by_evaluation_id' - 'updated_at')
       IS DISTINCT FROM (to_jsonb(OLD) - 'evaluation_status' - 'superseded_by_evaluation_id' - 'updated_at') THEN
        RAISE EXCEPTION 'El resultado de una evaluación es inmutable (la revisión crea una evaluación nueva)'
            USING ERRCODE = '42501';
    END IF;
    IF OLD.evaluation_status IN ('SUPERSEDED', 'OVERTURNED') THEN
        RAISE EXCEPTION 'La evaluación ya fue reemplazada' USING ERRCODE = '42501';
    END IF;
    IF NEW.evaluation_status IN ('SUPERSEDED', 'OVERTURNED') AND NEW.superseded_by_evaluation_id IS NULL THEN
        RAISE EXCEPTION 'Reemplazar una evaluación exige enlazar la nueva' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_qa_evaluation_guard ON qa.qa_evaluations;
CREATE TRIGGER trg_qa_evaluation_guard BEFORE INSERT OR UPDATE OR DELETE ON qa.qa_evaluations
    FOR EACH ROW EXECUTE FUNCTION qa.guard_evaluation();

CREATE OR REPLACE FUNCTION qa.guard_evaluation_item()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    v_origin TEXT;
    v_age    INTERVAL;
BEGIN
    IF qa.session_is_superuser() THEN
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    END IF;
    IF TG_OP <> 'INSERT' THEN
        RAISE EXCEPTION 'Los resultados por criterio son inmutables' USING ERRCODE = '42501';
    END IF;
    -- Solo dentro de la transacción que creó la evaluación
    SELECT data_origin, now() - created_at INTO v_origin, v_age
      FROM qa.qa_evaluations WHERE tenant_id = NEW.tenant_id AND id = NEW.evaluation_id;
    IF v_origin IS DISTINCT FROM 'OPERATIONAL' OR v_age > interval '0' THEN
        RAISE EXCEPTION 'Los criterios se registran junto con su evaluación' USING ERRCODE = '42501';
    END IF;
    IF NEW.result IS NULL OR NEW.evaluation_method IS NULL THEN
        RAISE EXCEPTION 'Cada criterio registra su resultado y método' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_qa_evaluation_item_guard ON qa.qa_evaluation_items;
CREATE TRIGGER trg_qa_evaluation_item_guard BEFORE INSERT OR UPDATE OR DELETE ON qa.qa_evaluation_items
    FOR EACH ROW EXECUTE FUNCTION qa.guard_evaluation_item();

-- 4. Registro de cobertura por interacción (captura, evaluación automática, revisión humana) -----
CREATE TABLE IF NOT EXISTS qa.qa_interaction_coverage (
    tenant_id               UUID NOT NULL,
    conversation_id         UUID NOT NULL,
    channel_type            channel.channel_type NOT NULL,
    conversation_status     conversation.conversation_status NOT NULL,
    interaction_ended_at    TIMESTAMPTZ NOT NULL,
    eligibility             TEXT NOT NULL CHECK (eligibility IN ('ELIGIBLE', 'NOT_ELIGIBLE')),
    ineligibility_reason    TEXT,
    capture_status          TEXT NOT NULL CHECK (capture_status IN ('CAPTURED', 'PARTIAL', 'MISSING')),
    capture_gaps            TEXT[] NOT NULL DEFAULT '{}',
    auto_status             TEXT NOT NULL CHECK (auto_status IN ('PENDING', 'EVALUATED', 'EXCEPTION', 'NOT_APPLICABLE')),
    exception_code          TEXT CHECK (exception_code IS NULL OR exception_code IN (
                                'NO_PUBLISHED_SCORECARD', 'NO_EVIDENCE', 'LOW_QUALITY_EVIDENCE',
                                'UNSUPPORTED_LANGUAGE', 'ENGINE_ERROR')),
    exception_detail        TEXT,
    exception_retryable     BOOLEAN NOT NULL DEFAULT false,
    evaluation_id           UUID,
    scorecard_version_id    UUID,
    attempts                INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    human_review_status     TEXT NOT NULL DEFAULT 'NOT_REQUIRED'
                                CHECK (human_review_status IN ('NOT_REQUIRED', 'REQUIRED', 'DONE')),
    human_review_reasons    TEXT[] NOT NULL DEFAULT '{}',
    first_seen_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_attempt_at         TIMESTAMPTZ,
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, conversation_id),
    CHECK ((eligibility = 'NOT_ELIGIBLE') = (ineligibility_reason IS NOT NULL)),
    CHECK ((auto_status = 'EXCEPTION') = (exception_code IS NOT NULL)),
    CHECK (auto_status <> 'EVALUATED' OR evaluation_id IS NOT NULL),
    CHECK (eligibility = 'ELIGIBLE' OR auto_status = 'NOT_APPLICABLE'),
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, evaluation_id) REFERENCES qa.qa_evaluations (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, scorecard_version_id) REFERENCES qa.qa_scorecard_versions (tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_qa_coverage_pending
    ON qa.qa_interaction_coverage (tenant_id, auto_status, last_attempt_at);
CREATE INDEX IF NOT EXISTS idx_qa_coverage_ended
    ON qa.qa_interaction_coverage (tenant_id, interaction_ended_at DESC);

-- 5. Calibración humano vs evaluador: dataset de referencia, ejecuciones y desacuerdos ----------
CREATE TABLE IF NOT EXISTS qa.qa_reference_sets (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    scorecard_id            UUID NOT NULL,
    code                    TEXT NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{1,63}$'),
    name                    TEXT NOT NULL,
    description             TEXT,
    created_by              UUID NOT NULL,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, code),
    FOREIGN KEY (tenant_id, scorecard_id) REFERENCES qa.qa_scorecards (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, created_by) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT
);

-- Etiquetas de especialistas por interacción y criterio. Una corrección es una etiqueta nueva
-- que desactiva la anterior (queda el historial).
CREATE TABLE IF NOT EXISTS qa.qa_reference_labels (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    reference_set_id        UUID NOT NULL,
    conversation_id         UUID NOT NULL,
    criterion_code          TEXT NOT NULL,
    expected_result         TEXT NOT NULL CHECK (expected_result IN ('PASS', 'FAIL', 'NOT_APPLICABLE')),
    labeled_by              UUID NOT NULL,
    notes                   TEXT,
    corrects_label_id       UUID,
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, reference_set_id) REFERENCES qa.qa_reference_sets (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, labeled_by) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, corrects_label_id) REFERENCES qa.qa_reference_labels (tenant_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_qa_reference_label_active
    ON qa.qa_reference_labels (tenant_id, reference_set_id, conversation_id, criterion_code) WHERE is_active;

CREATE TABLE IF NOT EXISTS qa.qa_calibration_runs (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    scorecard_version_id    UUID NOT NULL,
    reference_set_id        UUID NOT NULL,
    engine_code             TEXT NOT NULL,
    engine_version          TEXT NOT NULL,
    run_by                  UUID NOT NULL,
    status                  TEXT NOT NULL DEFAULT 'COMPLETED' CHECK (status IN ('COMPLETED', 'ACCEPTED', 'REJECTED')),
    interactions_compared   INTEGER NOT NULL CHECK (interactions_compared >= 0),
    criteria_compared       INTEGER NOT NULL CHECK (criteria_compared >= 0),
    agreements              INTEGER NOT NULL CHECK (agreements >= 0),
    not_evaluated           INTEGER NOT NULL CHECK (not_evaluated >= 0),
    agreement_rate          NUMERIC(5,4),
    critical_disagreements  INTEGER NOT NULL DEFAULT 0,
    major_disagreements     INTEGER NOT NULL DEFAULT 0,
    minor_disagreements     INTEGER NOT NULL DEFAULT 0,
    labelers                UUID[] NOT NULL DEFAULT '{}',
    decided_by              UUID,
    decided_at              TIMESTAMPTZ,
    decision_reason         TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    CHECK (status = 'COMPLETED' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL AND decision_reason IS NOT NULL)),
    FOREIGN KEY (tenant_id, scorecard_version_id) REFERENCES qa.qa_scorecard_versions (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, reference_set_id) REFERENCES qa.qa_reference_sets (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, run_by) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, decided_by) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS qa.qa_calibration_disagreements (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    calibration_run_id      UUID NOT NULL,
    conversation_id         UUID NOT NULL,
    criterion_code          TEXT NOT NULL,
    expected_result         TEXT NOT NULL,
    actual_result           TEXT NOT NULL,
    severity                TEXT NOT NULL CHECK (severity IN ('CRITICAL', 'MAJOR', 'MINOR')),
    resolution              TEXT CHECK (resolution IS NULL OR resolution IN ('LABEL_CORRECTED', 'RULE_TO_ADJUST', 'ACCEPTED_VARIANCE')),
    resolution_notes        TEXT,
    resolved_by             UUID,
    resolved_at             TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    CHECK ((resolution IS NULL) = (resolved_by IS NULL) AND (resolution IS NULL) = (resolved_at IS NULL)),
    FOREIGN KEY (tenant_id, calibration_run_id) REFERENCES qa.qa_calibration_runs (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, resolved_by) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE RESTRICT
);

-- Segregación: quien diseñó la rúbrica no es el único calibrador ni decide la calibración.
CREATE OR REPLACE FUNCTION qa.guard_calibration_run()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    v_author   UUID;
    v_open     INTEGER;
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Las calibraciones no se borran' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'COMPLETED' THEN
            RAISE EXCEPTION 'Una calibración nace COMPLETED' USING ERRCODE = '42501';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.status <> 'COMPLETED' THEN
        RAISE EXCEPTION 'La calibración ya fue decidida' USING ERRCODE = '42501';
    END IF;
    IF (to_jsonb(NEW) - 'status' - 'decided_by' - 'decided_at' - 'decision_reason')
       IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'decided_by' - 'decided_at' - 'decision_reason') THEN
        RAISE EXCEPTION 'Los resultados de una calibración son inmutables' USING ERRCODE = '42501';
    END IF;
    SELECT created_by INTO v_author FROM qa.qa_scorecard_versions
     WHERE tenant_id = NEW.tenant_id AND id = NEW.scorecard_version_id;
    IF NEW.decided_by IS DISTINCT FROM platform.current_actor_id() THEN
        RAISE EXCEPTION 'La decisión debe registrarla quien decide' USING ERRCODE = '42501';
    END IF;
    IF NEW.decided_by = v_author THEN
        RAISE EXCEPTION 'Segregación: quien diseñó la rúbrica no decide su calibración' USING ERRCODE = '42501';
    END IF;
    IF NEW.status = 'ACCEPTED' THEN
        IF NOT EXISTS (SELECT 1 FROM unnest(NEW.labelers) l WHERE l <> v_author) THEN
            RAISE EXCEPTION 'Segregación: el dataset de referencia debe tener etiquetas de alguien distinto a quien diseñó la rúbrica'
                USING ERRCODE = '42501';
        END IF;
        SELECT count(*) INTO v_open FROM qa.qa_calibration_disagreements
         WHERE tenant_id = NEW.tenant_id AND calibration_run_id = NEW.id AND severity = 'CRITICAL' AND resolution IS NULL;
        IF v_open > 0 THEN
            RAISE EXCEPTION 'Hay % desacuerdo(s) crítico(s) sin resolver', v_open USING ERRCODE = '23514';
        END IF;
        IF NEW.criteria_compared = 0 THEN
            RAISE EXCEPTION 'No se puede aceptar una calibración sin criterios comparados' USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_qa_calibration_run_guard ON qa.qa_calibration_runs;
CREATE TRIGGER trg_qa_calibration_run_guard BEFORE INSERT OR UPDATE OR DELETE ON qa.qa_calibration_runs
    FOR EACH ROW EXECUTE FUNCTION qa.guard_calibration_run();

CREATE OR REPLACE FUNCTION qa.guard_calibration_disagreement()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Los desacuerdos de calibración no se borran' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF OLD.resolution IS NOT NULL THEN
            RAISE EXCEPTION 'El desacuerdo ya fue resuelto' USING ERRCODE = '42501';
        END IF;
        IF (to_jsonb(NEW) - 'resolution' - 'resolution_notes' - 'resolved_by' - 'resolved_at')
           IS DISTINCT FROM (to_jsonb(OLD) - 'resolution' - 'resolution_notes' - 'resolved_by' - 'resolved_at') THEN
            RAISE EXCEPTION 'Solo se registra la resolución del desacuerdo' USING ERRCODE = '42501';
        END IF;
        IF NEW.resolved_by IS DISTINCT FROM platform.current_actor_id() THEN
            RAISE EXCEPTION 'La resolución debe registrarla quien resuelve' USING ERRCODE = '42501';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_qa_calibration_disagreement_guard ON qa.qa_calibration_disagreements;
CREATE TRIGGER trg_qa_calibration_disagreement_guard BEFORE UPDATE OR DELETE ON qa.qa_calibration_disagreements
    FOR EACH ROW EXECUTE FUNCTION qa.guard_calibration_disagreement();

CREATE OR REPLACE FUNCTION qa.guard_reference_label()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Las etiquetas de referencia no se borran (una corrección es una etiqueta nueva)' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NOT (OLD.is_active AND NOT NEW.is_active
                AND (to_jsonb(NEW) - 'is_active') = (to_jsonb(OLD) - 'is_active')) THEN
            RAISE EXCEPTION 'Una etiqueta solo puede quedar reemplazada por una corrección' USING ERRCODE = '42501';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.labeled_by IS DISTINCT FROM platform.current_actor_id() THEN
        RAISE EXCEPTION 'La etiqueta la registra quien etiqueta' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_qa_reference_label_guard ON qa.qa_reference_labels;
CREATE TRIGGER trg_qa_reference_label_guard BEFORE INSERT OR UPDATE OR DELETE ON qa.qa_reference_labels
    FOR EACH ROW EXECUTE FUNCTION qa.guard_reference_label();

-- Estado de calibración del par (versión de rúbrica, motor y versión). Cambiar cualquiera de
-- los dos deja el par sin calibrar: hay que recalibrar.
CREATE OR REPLACE FUNCTION qa.calibration_state(p_version UUID, p_engine TEXT, p_engine_version TEXT)
RETURNS TEXT
LANGUAGE sql
STABLE
SET search_path = pg_catalog
AS $$
    SELECT CASE WHEN EXISTS (
        SELECT 1 FROM qa.qa_calibration_runs r
         WHERE r.tenant_id = platform.current_tenant_id() AND r.scorecard_version_id = p_version
           AND r.engine_code = p_engine AND r.engine_version = p_engine_version AND r.status = 'ACCEPTED')
    THEN 'CALIBRATED' ELSE 'UNCALIBRATED' END
$$;

-- 6. Calibraciones puntuales y apelaciones: datos de demostración, segregación e historial -------
ALTER TABLE qa.qa_calibrations ADD COLUMN IF NOT EXISTS data_origin TEXT NOT NULL DEFAULT 'OPERATIONAL';
ALTER TABLE qa.qa_disputes
    ADD COLUMN IF NOT EXISTS data_origin             TEXT NOT NULL DEFAULT 'OPERATIONAL',
    ADD COLUMN IF NOT EXISTS prior_evaluation_status TEXT,
    ADD COLUMN IF NOT EXISTS final_evaluation_id     UUID,
    ADD COLUMN IF NOT EXISTS instance_number         SMALLINT NOT NULL DEFAULT 1;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'qa_calibrations_origin_check') THEN
        UPDATE qa.qa_calibrations SET data_origin = 'SEED_DEMO';
        ALTER TABLE qa.qa_calibrations ADD CONSTRAINT qa_calibrations_origin_check
            CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'qa_disputes_origin_check') THEN
        UPDATE qa.qa_disputes SET data_origin = 'SEED_DEMO';
        ALTER TABLE qa.qa_disputes ADD CONSTRAINT qa_disputes_origin_check
            CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV'));
        ALTER TABLE qa.qa_disputes ADD CONSTRAINT qa_disputes_resolution_check
            CHECK (status IN ('OPEN', 'UNDER_REVIEW') OR data_origin <> 'OPERATIONAL'
                   OR (reviewed_by_user_id IS NOT NULL AND resolved_at IS NOT NULL AND resolution_notes IS NOT NULL
                       AND (status = 'REJECTED' OR final_evaluation_id IS NOT NULL)));
    END IF;
END
$$;
ALTER TABLE qa.qa_disputes DROP CONSTRAINT IF EXISTS qa_disputes_final_evaluation_fk;
ALTER TABLE qa.qa_disputes ADD CONSTRAINT qa_disputes_final_evaluation_fk
    FOREIGN KEY (tenant_id, final_evaluation_id) REFERENCES qa.qa_evaluations (tenant_id, id) ON DELETE RESTRICT;

-- Calibración puntual: independiente del evaluador original y de la persona evaluada.
CREATE OR REPLACE FUNCTION qa.enforce_calibration_independence()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_orig_evaluator UUID;
    v_evaluated      UUID;
    v_origin         TEXT;
BEGIN
    SELECT evaluator_user_id, evaluated_user_id, data_origin
      INTO v_orig_evaluator, v_evaluated, v_origin
      FROM qa.qa_evaluations
     WHERE tenant_id = NEW.tenant_id AND id = NEW.evaluation_id;

    IF qa.session_is_superuser() THEN
        IF TG_OP = 'INSERT' AND NEW.data_origin = 'OPERATIONAL' THEN
            NEW.data_origin := 'SEED_DEMO';
        END IF;
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' THEN
        RAISE EXCEPTION 'Una calibración registrada no se modifica' USING ERRCODE = '42501';
    END IF;
    IF v_origin IS DISTINCT FROM 'OPERATIONAL' OR NEW.data_origin <> 'OPERATIONAL' THEN
        RAISE EXCEPTION 'Los datos de demostración no se calibran' USING ERRCODE = '42501';
    END IF;
    IF NEW.is_independent_calibration = true THEN
        IF v_orig_evaluator IS NOT NULL AND v_orig_evaluator = NEW.reviewer_user_id THEN
            RAISE EXCEPTION 'Violación de segregación QA: el revisor de calibración (%) no puede ser el mismo evaluador original',
                NEW.reviewer_user_id
                USING ERRCODE = '42501';
        END IF;
        IF v_evaluated IS NOT NULL AND v_evaluated = NEW.reviewer_user_id THEN
            RAISE EXCEPTION 'Violación de segregación QA: la persona evaluada no calibra su propia evaluación'
                USING ERRCODE = '42501';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

-- Apelación: la inicia solo la persona evaluada; la resuelve alguien independiente.
CREATE OR REPLACE FUNCTION qa.guard_dispute()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    v_eval      RECORD;
    v_settings  RECORD;
    v_count     INTEGER;
BEGIN
    IF qa.session_is_superuser() THEN
        IF TG_OP = 'INSERT' AND NEW.data_origin = 'OPERATIONAL' THEN
            NEW.data_origin := 'SEED_DEMO';
        END IF;
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    END IF;
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Las apelaciones no se borran' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v_eval FROM qa.qa_evaluations WHERE tenant_id = NEW.tenant_id AND id = NEW.evaluation_id;
    IF TG_OP = 'INSERT' THEN
        IF v_eval.data_origin IS DISTINCT FROM 'OPERATIONAL' OR NEW.data_origin <> 'OPERATIONAL' THEN
            RAISE EXCEPTION 'Los datos de demostración no se apelan' USING ERRCODE = '42501';
        END IF;
        IF NEW.raised_by_user_id IS DISTINCT FROM platform.current_actor_id()
           OR v_eval.evaluated_user_id IS DISTINCT FROM NEW.raised_by_user_id THEN
            RAISE EXCEPTION 'Solo la persona evaluada puede apelar su evaluación' USING ERRCODE = '42501';
        END IF;
        IF v_eval.evaluation_status NOT IN ('COMPLETED', 'NEEDS_HUMAN_REVIEW', 'CALIBRATED') THEN
            RAISE EXCEPTION 'La evaluación en estado % no admite apelación', v_eval.evaluation_status USING ERRCODE = '23514';
        END IF;
        SELECT * INTO v_settings FROM qa.qa_program_settings WHERE tenant_id = NEW.tenant_id;
        IF v_settings.dispute_window_days IS NOT NULL
           AND now() > v_eval.evaluated_at + make_interval(days => v_settings.dispute_window_days) THEN
            RAISE EXCEPTION 'El plazo de apelación (% días) venció', v_settings.dispute_window_days USING ERRCODE = '23514';
        END IF;
        -- Instancias: se cuentan sobre toda la cadena de la interacción y la persona
        SELECT count(*) INTO v_count FROM qa.qa_disputes d
          JOIN qa.qa_evaluations e ON e.tenant_id = d.tenant_id AND e.id = d.evaluation_id
         WHERE d.tenant_id = NEW.tenant_id AND d.data_origin = 'OPERATIONAL'
           AND e.conversation_id = v_eval.conversation_id AND d.raised_by_user_id = NEW.raised_by_user_id;
        IF v_count >= COALESCE(v_settings.max_dispute_instances, 1) THEN
            RAISE EXCEPTION 'Se alcanzó el número de instancias de apelación permitido (%)', COALESCE(v_settings.max_dispute_instances, 1)
                USING ERRCODE = '23514';
        END IF;
        NEW.instance_number := v_count + 1;
        NEW.prior_evaluation_status := v_eval.evaluation_status;
        NEW.status := 'OPEN';
        RETURN NEW;
    END IF;
    -- UPDATE
    IF OLD.data_origin <> 'OPERATIONAL' THEN
        RAISE EXCEPTION 'Los datos de demostración no se modifican' USING ERRCODE = '42501';
    END IF;
    IF OLD.status NOT IN ('OPEN', 'UNDER_REVIEW') THEN
        RAISE EXCEPTION 'La apelación ya fue resuelta' USING ERRCODE = '42501';
    END IF;
    IF NEW.evaluation_id <> OLD.evaluation_id OR NEW.raised_by_user_id <> OLD.raised_by_user_id
       OR NEW.reason <> OLD.reason OR NEW.raised_at <> OLD.raised_at THEN
        RAISE EXCEPTION 'Los datos de la apelación no se modifican' USING ERRCODE = '42501';
    END IF;
    IF NEW.reviewed_by_user_id IS NOT NULL THEN
        IF NEW.reviewed_by_user_id IS DISTINCT FROM platform.current_actor_id() THEN
            RAISE EXCEPTION 'La revisión debe registrarla quien revisa' USING ERRCODE = '42501';
        END IF;
        IF NEW.reviewed_by_user_id = OLD.raised_by_user_id
           OR NEW.reviewed_by_user_id IS NOT DISTINCT FROM v_eval.evaluated_user_id
           OR NEW.reviewed_by_user_id IS NOT DISTINCT FROM v_eval.evaluator_user_id THEN
            RAISE EXCEPTION 'Revisión independiente: no puede resolverla la persona evaluada ni quien evaluó' USING ERRCODE = '42501';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_qa_dispute_guard ON qa.qa_disputes;
CREATE TRIGGER trg_qa_dispute_guard BEFORE INSERT OR UPDATE OR DELETE ON qa.qa_disputes
    FOR EACH ROW EXECUTE FUNCTION qa.guard_dispute();

-- 7. Auditoría (motivo en app.audit_reason; sin contenido de la conversación) ---------------------
CREATE OR REPLACE FUNCTION qa.log_qa_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    v_actor  UUID := platform.current_actor_id();
    v_action TEXT;
    v_after  JSONB;
    v_before JSONB;
BEGIN
    IF qa.session_is_superuser() THEN
        RETURN NULL; -- carga de datos de demostración
    END IF;
    CASE TG_TABLE_NAME
    WHEN 'qa_scorecard_versions' THEN
        IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NULL; END IF;
        v_action := 'QA_SCORECARD_' || CASE WHEN TG_OP = 'INSERT' THEN 'PROPOSED' ELSE NEW.status END;
        v_after := jsonb_build_object('scorecardId', NEW.scorecard_id, 'version', NEW.version_number, 'status', NEW.status,
            'passingScore', NEW.passing_score, 'approvalReference', NEW.approval_reference, 'origin', NEW.data_origin);
        v_before := CASE WHEN TG_OP = 'UPDATE' THEN jsonb_build_object('status', OLD.status) END;
    WHEN 'qa_evaluations' THEN
        IF TG_OP = 'UPDATE' AND NEW.evaluation_status IS NOT DISTINCT FROM OLD.evaluation_status THEN RETURN NULL; END IF;
        v_action := CASE WHEN TG_OP = 'INSERT' THEN 'QA_EVALUATION_RECORDED' ELSE 'QA_EVALUATION_' || NEW.evaluation_status END;
        v_after := jsonb_build_object('conversationId', NEW.conversation_id, 'scorecardVersionId', NEW.scorecard_version_id,
            'evaluatorType', NEW.evaluator_type, 'engine', NEW.engine_code, 'engineVersion', NEW.engine_version,
            'status', NEW.evaluation_status, 'totalScore', NEW.total_score, 'criticalFail', NEW.critical_fail_triggered,
            'supersedes', NEW.supersedes_evaluation_id, 'supersededBy', NEW.superseded_by_evaluation_id,
            'evidenceSha256', NEW.evidence_sha256);
        v_before := CASE WHEN TG_OP = 'UPDATE' THEN jsonb_build_object('status', OLD.evaluation_status) END;
    WHEN 'qa_disputes' THEN
        IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NULL; END IF;
        v_action := CASE WHEN TG_OP = 'INSERT' THEN 'QA_APPEAL_RAISED' ELSE 'QA_APPEAL_' || NEW.status END;
        v_after := jsonb_build_object('evaluationId', NEW.evaluation_id, 'status', NEW.status, 'instance', NEW.instance_number,
            'finalEvaluationId', NEW.final_evaluation_id, 'adjustedScore', NEW.adjusted_score);
        v_before := CASE WHEN TG_OP = 'UPDATE' THEN jsonb_build_object('status', OLD.status) END;
    WHEN 'qa_calibrations' THEN
        v_action := 'QA_EVALUATION_SPOT_CALIBRATED';
        v_after := jsonb_build_object('evaluationId', NEW.evaluation_id, 'calibratedScore', NEW.calibrated_score,
            'delta', NEW.score_delta, 'agreement', NEW.agreement_status);
    WHEN 'qa_calibration_runs' THEN
        v_action := 'QA_CALIBRATION_' || CASE WHEN TG_OP = 'INSERT' THEN 'RUN' ELSE NEW.status END;
        v_after := jsonb_build_object('scorecardVersionId', NEW.scorecard_version_id, 'referenceSetId', NEW.reference_set_id,
            'engine', NEW.engine_code, 'engineVersion', NEW.engine_version, 'agreementRate', NEW.agreement_rate,
            'critical', NEW.critical_disagreements, 'major', NEW.major_disagreements, 'minor', NEW.minor_disagreements);
    WHEN 'qa_calibration_disagreements' THEN
        IF TG_OP = 'INSERT' THEN RETURN NULL; END IF;
        v_action := 'QA_CALIBRATION_DISAGREEMENT_RESOLVED';
        v_after := jsonb_build_object('runId', NEW.calibration_run_id, 'criterion', NEW.criterion_code,
            'severity', NEW.severity, 'resolution', NEW.resolution);
    WHEN 'qa_reference_labels' THEN
        IF TG_OP = 'UPDATE' THEN RETURN NULL; END IF;
        v_action := CASE WHEN NEW.corrects_label_id IS NULL THEN 'QA_REFERENCE_LABELED' ELSE 'QA_REFERENCE_LABEL_CORRECTED' END;
        v_after := jsonb_build_object('referenceSetId', NEW.reference_set_id, 'conversationId', NEW.conversation_id,
            'criterion', NEW.criterion_code, 'expected', NEW.expected_result, 'corrects', NEW.corrects_label_id);
    WHEN 'qa_program_settings' THEN
        v_action := 'QA_PROGRAM_SETTINGS_CHANGED';
        v_after := jsonb_build_object('eligibleStatuses', NEW.eligible_statuses, 'requireParticipation', NEW.require_participation,
            'disputeWindowDays', NEW.dispute_window_days, 'maxDisputeInstances', NEW.max_dispute_instances,
            'semanticEngine', NEW.semantic_engine_code);
    ELSE
        RETURN NULL;
    END CASE;
    -- Evaluaciones de datos no operativos no se auditan aquí (son demostración)
    IF COALESCE(to_jsonb(NEW) ->> 'data_origin', 'OPERATIONAL') <> 'OPERATIONAL' THEN
        RETURN NULL;
    END IF;
    INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id,
                                    before_redacted, after_redacted, reason, correlation_id)
    VALUES (NEW.tenant_id, CASE WHEN v_actor IS NULL THEN 'SYSTEM' ELSE 'USER' END, v_actor, v_action,
            'qa.' || TG_TABLE_NAME,
            CASE WHEN TG_TABLE_NAME = 'qa_program_settings' THEN NEW.tenant_id::text ELSE (to_jsonb(NEW) ->> 'id') END,
            v_before, v_after, NULLIF(current_setting('app.audit_reason', true), ''), platform.current_correlation_id());
    RETURN NULL;
END;
$$;
DO $$
DECLARE
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['qa_scorecard_versions', 'qa_evaluations', 'qa_disputes', 'qa_calibrations',
                             'qa_calibration_runs', 'qa_calibration_disagreements', 'qa_reference_labels', 'qa_program_settings']
    LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS trg_%s_audit ON qa.%I', t, t);
        EXECUTE format('CREATE TRIGGER trg_%s_audit AFTER INSERT OR UPDATE ON qa.%I FOR EACH ROW EXECUTE FUNCTION qa.log_qa_change()', t, t);
    END LOOP;
END
$$;

-- 8. Organizaciones con interacciones por procesar (worker, sin contexto de tenant) -------------
CREATE OR REPLACE FUNCTION qa.qa_pending_tenants()
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
    SELECT DISTINCT cv.tenant_id
      FROM conversation.conversations cv
      LEFT JOIN qa.qa_program_settings s ON s.tenant_id = cv.tenant_id
      LEFT JOIN qa.qa_interaction_coverage cov ON cov.tenant_id = cv.tenant_id AND cov.conversation_id = cv.id
     WHERE cv.status = ANY (COALESCE(s.eligible_statuses, '{RESOLVED,CLOSED,ABANDONED}'::conversation.conversation_status[]))
       AND (cov.conversation_id IS NULL OR cov.auto_status = 'PENDING' OR cov.exception_retryable)
$$;

-- 9. Vistas analíticas: solo datos operativos; cobertura con denominadores explícitos ----------
DROP VIEW IF EXISTS analytics.v_qa_100_coverage;
CREATE VIEW analytics.v_qa_100_coverage
WITH (security_invoker = true) AS
WITH closed AS (
    SELECT cv.tenant_id, cv.id, cv.channel_type,
           date_trunc('day', COALESCE(cv.closed_at, cv.resolved_at, cv.last_message_at, cv.started_at)) AS day_bucket_utc
      FROM conversation.conversations cv
      LEFT JOIN qa.qa_program_settings s ON s.tenant_id = cv.tenant_id
     WHERE cv.status = ANY (COALESCE(s.eligible_statuses, '{RESOLVED,CLOSED,ABANDONED}'::conversation.conversation_status[]))
)
SELECT
    c.tenant_id,
    c.day_bucket_utc,
    c.channel_type,
    COUNT(*)                                                                           AS finished_interactions,
    COUNT(*) FILTER (WHERE cov.conversation_id IS NULL OR cov.auto_status = 'PENDING') AS not_yet_processed,
    COUNT(*) FILTER (WHERE cov.capture_status = 'CAPTURED')                            AS captured_complete,
    COUNT(*) FILTER (WHERE cov.capture_status IN ('PARTIAL', 'MISSING'))               AS capture_gaps,
    COUNT(*) FILTER (WHERE cov.eligibility = 'NOT_ELIGIBLE')                           AS not_eligible,
    COUNT(*) FILTER (WHERE cov.eligibility IS DISTINCT FROM 'NOT_ELIGIBLE')            AS eligible_closed_conversations,
    COUNT(*) FILTER (WHERE cov.auto_status = 'EVALUATED')                              AS auto_evaluated_count,
    COUNT(*) FILTER (WHERE cov.auto_status = 'EXCEPTION')                              AS documented_exceptions_count,
    COUNT(*) FILTER (WHERE cov.human_review_status = 'REQUIRED')                       AS human_review_required,
    COUNT(*) FILTER (WHERE cov.human_review_status = 'DONE')                           AS human_review_done,
    ROUND((COUNT(*) FILTER (WHERE cov.auto_status IN ('EVALUATED', 'EXCEPTION')))::numeric
          / NULLIF(COUNT(*) FILTER (WHERE cov.eligibility IS DISTINCT FROM 'NOT_ELIGIBLE'), 0), 4) AS qa_100_accounted_coverage_rate,
    ROUND((COUNT(*) FILTER (WHERE cov.auto_status = 'EVALUATED'))::numeric
          / NULLIF(COUNT(*) FILTER (WHERE cov.eligibility IS DISTINCT FROM 'NOT_ELIGIBLE'), 0), 4) AS auto_evaluated_rate,
    ROUND((COUNT(*) FILTER (WHERE cov.human_review_status = 'DONE'))::numeric
          / NULLIF(COUNT(*) FILTER (WHERE cov.auto_status = 'EVALUATED'), 0), 4)          AS human_calibration_rate
FROM closed c
LEFT JOIN qa.qa_interaction_coverage cov ON cov.tenant_id = c.tenant_id AND cov.conversation_id = c.id
GROUP BY c.tenant_id, c.day_bucket_utc, c.channel_type;

CREATE OR REPLACE VIEW analytics.v_human_agent_kpis
WITH (security_invoker = true) AS
SELECT
    cv.tenant_id,
    date_trunc('day', cv.started_at) AS day_bucket_utc,
    cv.assigned_user_id AS agent_user_id,
    cv.channel_type,
    cv.intent_complexity,
    COUNT(*) AS handled_conversations,
    COUNT(*) FILTER (WHERE cv.status IN ('RESOLVED', 'CLOSED')) AS resolved_conversations,
    ROUND(
        COUNT(*) FILTER (WHERE cv.is_fcr_eligible AND cv.is_resolved_first_contact = true)::numeric
        / NULLIF(COUNT(*) FILTER (WHERE cv.is_fcr_eligible AND cv.status IN ('RESOLVED', 'CLOSED')), 0), 4
    ) AS fcr_rate,
    ROUND(
        AVG(cv.talk_duration_sec + cv.hold_duration_sec + cv.acw_duration_sec)
        FILTER (WHERE cv.status IN ('RESOLVED', 'CLOSED')), 2
    ) AS aht_avg_sec,
    ROUND(AVG(cv.acw_duration_sec) FILTER (WHERE cv.acw_duration_sec > 0), 2) AS acw_avg_sec,
    ROUND(AVG(qe.total_score), 2) AS qa_avg_score,
    COUNT(qe.id) FILTER (WHERE qe.critical_fail_triggered = true) AS qa_critical_fails
FROM conversation.conversations cv
LEFT JOIN qa.qa_evaluations qe
  ON qe.tenant_id = cv.tenant_id
 AND qe.conversation_id = cv.id
 AND qe.evaluated_subject_type = 'HUMAN_AGENT'
 AND qe.data_origin = 'OPERATIONAL'
 AND qe.evaluation_status IN ('COMPLETED', 'CALIBRATED')
WHERE cv.assigned_user_id IS NOT NULL
GROUP BY cv.tenant_id, date_trunc('day', cv.started_at), cv.assigned_user_id, cv.channel_type, cv.intent_complexity;

-- 10. RLS y privilegios --------------------------------------------------------------------------
DO $$
DECLARE
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['qa_program_settings', 'qa_interaction_coverage', 'qa_reference_sets', 'qa_reference_labels',
                             'qa_calibration_runs', 'qa_calibration_disagreements']
    LOOP
        EXECUTE format('ALTER TABLE qa.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE qa.%I FORCE ROW LEVEL SECURITY', t);
        EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_%s ON qa.%I', t, t);
        EXECUTE format('CREATE POLICY tenant_isolation_%s ON qa.%I FOR ALL USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id())', t, t);
        EXECUTE format('GRANT SELECT ON qa.%I TO omnicontact_app, omnicontact_worker, omnicontact_analytics_ro', t);
    END LOOP;
END
$$;
GRANT SELECT ON analytics.v_qa_100_coverage TO omnicontact_app, omnicontact_analytics_ro;

-- API: configura scorecards, revisa, calibra y resuelve apelaciones
GRANT INSERT, UPDATE ON qa.qa_program_settings TO omnicontact_app;
GRANT INSERT ON qa.qa_reference_sets, qa.qa_calibration_runs, qa.qa_calibration_disagreements TO omnicontact_app;
GRANT INSERT, UPDATE ON qa.qa_reference_labels TO omnicontact_app;
GRANT UPDATE (status, decided_by, decided_at, decision_reason) ON qa.qa_calibration_runs TO omnicontact_app;
GRANT UPDATE (resolution, resolution_notes, resolved_by, resolved_at) ON qa.qa_calibration_disagreements TO omnicontact_app;
GRANT UPDATE (human_review_status, human_review_reasons, updated_at) ON qa.qa_interaction_coverage TO omnicontact_app;
-- Worker: registra cobertura y evaluaciones automáticas
GRANT INSERT, UPDATE ON qa.qa_interaction_coverage TO omnicontact_worker;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON qa.qa_program_settings, qa.qa_reference_sets, qa.qa_reference_labels,
    qa.qa_calibration_runs, qa.qa_calibration_disagreements FROM omnicontact_worker;
REVOKE DELETE, TRUNCATE ON qa.qa_interaction_coverage FROM omnicontact_app, omnicontact_worker;
-- Evidencia de QA: sin borrados; criterios evaluados sin modificación
REVOKE DELETE, TRUNCATE ON qa.qa_evaluations, qa.qa_evaluation_items, qa.qa_calibrations, qa.qa_disputes
    FROM omnicontact_app, omnicontact_worker;
REVOKE UPDATE ON qa.qa_evaluation_items, qa.qa_calibrations FROM omnicontact_app, omnicontact_worker;
-- El worker no gobierna scorecards ni apelaciones
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON qa.qa_scorecards, qa.qa_scorecard_versions, qa.qa_criteria,
    qa.qa_calibrations, qa.qa_disputes FROM omnicontact_worker;
REVOKE ALL ON FUNCTION qa.qa_pending_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION qa.qa_pending_tenants() TO omnicontact_worker;
GRANT EXECUTE ON FUNCTION qa.calibration_state(UUID, TEXT, TEXT) TO omnicontact_app, omnicontact_worker, omnicontact_analytics_ro;

COMMIT;
