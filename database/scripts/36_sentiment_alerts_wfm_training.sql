-- =====================================================================================================
-- Script 36 — Fase 10: sentimiento, alertas, forecasting/WFM y capacitación sobre datos reales
-- -----------------------------------------------------------------------------------------------------
--  0. Procedencia (`data_origin`): todo lo existente en sentimiento, alertas, WFM y capacitación venía
--     del seed y queda SEED_DEMO (no se borra; se excluye de indicadores y vistas operativas).
--  1. Sentimiento: detector versionado, modo SOMBRA/ACTIVO, evaluaciones etiquetadas inmutables y
--     políticas de umbrales con aprobación de cuatro ojos. Evidencia solo por referencia (sin texto).
--  2. Alertas: ciclo de vida con transiciones válidas, deduplicación, prioridad, responsable,
--     vencimiento de reconocimiento, escalamiento e historial inmutable.
--  3. WFM: dataset temporal por tipo de trabajo/canal/cola/intervalo en la zona horaria del tenant,
--     backtesting fuera de muestra con puntos registrados, umbrales de aceptación declarados y
--     estado HISTORIA_INSUFICIENTE.
--  4. Capacitación: mapa competencia↔señal, recomendaciones con evidencia estructurada y
--     deduplicación, y resultados posteriores comparables.
-- Idempotente. Reversión: 36_sentiment_alerts_wfm_training.down.sql (se niega si hay datos de la fase).
-- =====================================================================================================
BEGIN;

DO $$
BEGIN
    IF to_regclass('qa.alerts') IS NULL OR to_regclass('wfm.forecast_runs') IS NULL
       OR to_regclass('training.training_recommendations') IS NULL OR to_regclass('ai.acw_record_versions') IS NULL THEN
        RAISE EXCEPTION 'El script 36 requiere los esquemas qa, wfm y training y la migración 35';
    END IF;
END
$$;

-- 0. Procedencia -----------------------------------------------------------------------------------
DO $$
DECLARE
    t TEXT;
    cname TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY[
        'qa.sentiment_events', 'qa.alerts', 'qa.alert_acknowledgements',
        'wfm.forecast_models', 'wfm.forecast_model_versions', 'wfm.forecast_runs', 'wfm.forecast_points',
        'wfm.forecast_actuals', 'wfm.staffing_scenarios', 'wfm.workforce_schedules',
        'training.competencies', 'training.training_modules', 'training.training_recommendations',
        'training.training_assignments', 'training.training_progress', 'training.coaching_sessions']
    LOOP
        cname := 'ck_' || replace(t, '.', '_') || '_origin';
        EXECUTE format('ALTER TABLE %s ADD COLUMN IF NOT EXISTS data_origin TEXT', t);
        EXECUTE format('UPDATE %s SET data_origin = ''SEED_DEMO'' WHERE data_origin IS NULL', t);
        EXECUTE format('ALTER TABLE %s ALTER COLUMN data_origin SET DEFAULT ''OPERATIONAL'', ALTER COLUMN data_origin SET NOT NULL', t);
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = cname) THEN
            EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I CHECK (data_origin IN (''OPERATIONAL'', ''SEED_DEMO'', ''SYNTHETIC_DEV''))', t, cname);
        END IF;
    END LOOP;
END
$$;

-- 1. Sentimiento -----------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS qa.sentiment_evaluation_runs (
    tenant_id        UUID NOT NULL,
    id               UUID NOT NULL DEFAULT gen_random_uuid(),
    detector_code    TEXT NOT NULL,
    detector_version TEXT NOT NULL,
    dataset_code     TEXT NOT NULL,
    dataset_version  TEXT NOT NULL,
    dataset_origin   TEXT NOT NULL,
    dataset_sha256   TEXT NOT NULL,
    sample_count     INTEGER NOT NULL CHECK (sample_count > 0),
    probe_thresholds JSONB NOT NULL,
    metrics          JSONB NOT NULL,
    created_by       UUID NOT NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    CONSTRAINT ck_sevr_origin CHECK (dataset_origin IN ('SYNTHETIC_DEV', 'LABELED_OPERATIONAL'))
);
COMMENT ON TABLE qa.sentiment_evaluation_runs IS
    'Fase 10: evaluación del detector contra un set etiquetado (precisión/recall por idioma, canal y señal). Inmutable.';

CREATE TABLE IF NOT EXISTS qa.sentiment_policies (
    tenant_id          UUID NOT NULL,
    id                 UUID NOT NULL DEFAULT gen_random_uuid(),
    version_number     INTEGER NOT NULL CHECK (version_number > 0),
    detector_code      TEXT NOT NULL,
    detector_version   TEXT NOT NULL,
    thresholds         JSONB NOT NULL,
    languages          TEXT[] NOT NULL,
    channels           channel.channel_type[] NOT NULL DEFAULT '{}',
    evaluation_run_id  UUID NOT NULL,
    rationale          TEXT NOT NULL CHECK (length(rationale) >= 10),
    status             TEXT NOT NULL DEFAULT 'PROPOSED',
    proposed_by        UUID NOT NULL,
    proposed_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    decided_by         UUID,
    decided_at         TIMESTAMPTZ,
    decision_notes     TEXT,
    retired_by         UUID,
    retired_at         TIMESTAMPTZ,
    data_origin        TEXT NOT NULL DEFAULT 'OPERATIONAL',
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, version_number),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, evaluation_run_id) REFERENCES qa.sentiment_evaluation_runs (tenant_id, id) ON DELETE RESTRICT,
    CONSTRAINT ck_sp_status CHECK (status IN ('PROPOSED', 'APPROVED', 'REJECTED', 'RETIRED')),
    CONSTRAINT ck_sp_four_eyes CHECK (decided_by IS NULL OR decided_by <> proposed_by),
    CONSTRAINT ck_sp_origin CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV')),
    CONSTRAINT ck_sp_langs CHECK (cardinality(languages) > 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_sp_one_approved ON qa.sentiment_policies (tenant_id) WHERE status = 'APPROVED';
COMMENT ON TABLE qa.sentiment_policies IS
    'Fase 10: umbrales por idioma/canal. Sin política APPROVED el detector corre en SOMBRA (no levanta alertas).';

-- Contenido de la política inmutable; solo transiciones de estado válidas
CREATE OR REPLACE FUNCTION qa.guard_sentiment_policy()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF ROW(NEW.tenant_id, NEW.version_number, NEW.detector_code, NEW.detector_version, NEW.thresholds, NEW.languages,
           NEW.channels, NEW.evaluation_run_id, NEW.rationale, NEW.proposed_by, NEW.proposed_at, NEW.data_origin)
       IS DISTINCT FROM ROW(OLD.tenant_id, OLD.version_number, OLD.detector_code, OLD.detector_version, OLD.thresholds, OLD.languages,
           OLD.channels, OLD.evaluation_run_id, OLD.rationale, OLD.proposed_by, OLD.proposed_at, OLD.data_origin) THEN
        RAISE EXCEPTION 'El contenido de una política de sentimiento no se modifica: cree una versión nueva' USING ERRCODE = '23514';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
        (OLD.status = 'PROPOSED' AND NEW.status IN ('APPROVED', 'REJECTED')) OR (OLD.status = 'APPROVED' AND NEW.status = 'RETIRED')) THEN
        RAISE EXCEPTION 'Transición de política no permitida: % → %', OLD.status, NEW.status USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS trg_sentiment_policy_guard ON qa.sentiment_policies;
CREATE TRIGGER trg_sentiment_policy_guard BEFORE UPDATE ON qa.sentiment_policies
    FOR EACH ROW EXECUTE FUNCTION qa.guard_sentiment_policy();

ALTER TABLE qa.sentiment_events
    ADD COLUMN IF NOT EXISTS detector_code TEXT,
    ADD COLUMN IF NOT EXISTS detector_version TEXT,
    ADD COLUMN IF NOT EXISTS policy_version_id UUID,
    ADD COLUMN IF NOT EXISTS mode TEXT,
    ADD COLUMN IF NOT EXISTS channel_type channel.channel_type,
    ADD COLUMN IF NOT EXISTS signals JSONB,
    ADD COLUMN IF NOT EXISTS alert_id UUID;
COMMENT ON COLUMN qa.sentiment_events.signals IS
    'Fase 10: [{signal, score, threshold, rules:[{code, start, end, negated}]}]. Posiciones sobre el mensaje; sin copiar texto.';
COMMENT ON COLUMN qa.sentiment_events.escalation_risk_score IS 'Fase 10: riesgo de reclamo/escalamiento (COMPLAINT_RISK)';
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_se_mode') THEN
        ALTER TABLE qa.sentiment_events ADD CONSTRAINT ck_se_mode CHECK (mode IS NULL OR mode IN ('SHADOW', 'ACTIVE'));
    END IF;
    -- Lo nuevo: evidencia por referencia (mensaje + reglas + posiciones), nunca un extracto del texto
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_se_operational_shape') THEN
        ALTER TABLE qa.sentiment_events ADD CONSTRAINT ck_se_operational_shape CHECK (
            data_origin = 'SEED_DEMO' OR (evidence_excerpt IS NULL AND message_id IS NOT NULL AND detector_version IS NOT NULL
                                          AND mode IS NOT NULL AND signals IS NOT NULL));
    END IF;
END
$$;
CREATE UNIQUE INDEX IF NOT EXISTS ux_se_message_detector ON qa.sentiment_events (tenant_id, message_id, detector_version)
    WHERE detector_version IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_se_conv ON qa.sentiment_events (tenant_id, conversation_id, detected_at DESC);

-- Mensajes que el detector no analiza (idioma no soportado, sin texto útil): cobertura explícita
CREATE TABLE IF NOT EXISTS qa.sentiment_skips (
    tenant_id        UUID NOT NULL,
    message_id       UUID NOT NULL,
    conversation_id  UUID NOT NULL,
    detector_version TEXT NOT NULL,
    reason           TEXT NOT NULL,
    language         TEXT,
    channel_type     channel.channel_type,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, message_id, detector_version),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    CONSTRAINT ck_ssk_reason CHECK (reason IN ('UNSUPPORTED_LANGUAGE', 'EMPTY_TEXT'))
);

-- Organizaciones con mensajes entrantes de clientes sin analizar con la versión vigente del detector
CREATE OR REPLACE FUNCTION qa.sentiment_pending_tenants(p_detector_version TEXT, p_since TIMESTAMPTZ)
RETURNS SETOF UUID
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$
    SELECT DISTINCT m.tenant_id
      FROM conversation.messages m
     WHERE m.direction = 'INBOUND' AND m.sender_type = 'CONTACT' AND m.body_text IS NOT NULL
       AND m.created_at >= p_since
       AND NOT EXISTS (SELECT 1 FROM qa.sentiment_events se
                        WHERE se.tenant_id = m.tenant_id AND se.message_id = m.id AND se.detector_version = p_detector_version)
       AND NOT EXISTS (SELECT 1 FROM qa.sentiment_skips sk
                        WHERE sk.tenant_id = m.tenant_id AND sk.message_id = m.id AND sk.detector_version = p_detector_version)
$$;

-- 2. Alertas ---------------------------------------------------------------------------------------
ALTER TABLE qa.alerts
    ADD COLUMN IF NOT EXISTS source TEXT,
    ADD COLUMN IF NOT EXISTS dedupe_key TEXT,
    ADD COLUMN IF NOT EXISTS priority SMALLINT,
    ADD COLUMN IF NOT EXISTS ack_due_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS acknowledged_by UUID,
    ADD COLUMN IF NOT EXISTS escalation_level SMALLINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS escalated_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS occurrence_count INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS last_occurred_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS resolved_by UUID,
    ADD COLUMN IF NOT EXISTS resolution_notes TEXT,
    ADD COLUMN IF NOT EXISTS review_outcome TEXT;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_alert_operational_shape') THEN
        ALTER TABLE qa.alerts ADD CONSTRAINT ck_alert_operational_shape CHECK (
            data_origin = 'SEED_DEMO' OR (source IS NOT NULL AND dedupe_key IS NOT NULL AND priority BETWEEN 1 AND 4 AND ack_due_at IS NOT NULL));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_alert_review_outcome') THEN
        ALTER TABLE qa.alerts ADD CONSTRAINT ck_alert_review_outcome CHECK (
            review_outcome IS NULL OR review_outcome IN ('CONFIRMED', 'FALSE_POSITIVE', 'NOT_ACTIONABLE'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_alert_escalation') THEN
        ALTER TABLE qa.alerts ADD CONSTRAINT ck_alert_escalation CHECK (escalation_level BETWEEN 0 AND 10 AND occurrence_count >= 1);
    END IF;
END
$$;
-- Deduplicación: una sola alerta abierta por clave
CREATE UNIQUE INDEX IF NOT EXISTS ux_alert_open_dedupe ON qa.alerts (tenant_id, dedupe_key)
    WHERE dedupe_key IS NOT NULL AND status IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS');
CREATE INDEX IF NOT EXISTS ix_alert_ack_due ON qa.alerts (tenant_id, ack_due_at) WHERE status = 'OPEN';

CREATE OR REPLACE FUNCTION qa.guard_alert_lifecycle()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.data_origin = 'SEED_DEMO' THEN
        RAISE EXCEPTION 'Las alertas de demostración (SEED_DEMO) no se operan' USING ERRCODE = '23514';
    END IF;
    IF ROW(NEW.tenant_id, NEW.alert_type, NEW.source, NEW.dedupe_key, NEW.conversation_id, NEW.case_id, NEW.queue_id,
           NEW.raised_at, NEW.data_origin)
       IS DISTINCT FROM ROW(OLD.tenant_id, OLD.alert_type, OLD.source, OLD.dedupe_key, OLD.conversation_id, OLD.case_id, OLD.queue_id,
           OLD.raised_at, OLD.data_origin) THEN
        RAISE EXCEPTION 'El origen de una alerta no se modifica' USING ERRCODE = '23514';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
        (OLD.status = 'OPEN' AND NEW.status IN ('ACKNOWLEDGED', 'RESOLVED', 'DISMISSED')) OR
        (OLD.status = 'ACKNOWLEDGED' AND NEW.status IN ('IN_PROGRESS', 'RESOLVED', 'DISMISSED')) OR
        (OLD.status = 'IN_PROGRESS' AND NEW.status IN ('RESOLVED', 'DISMISSED'))) THEN
        RAISE EXCEPTION 'Transición de alerta no permitida: % → %', OLD.status, NEW.status USING ERRCODE = '23514';
    END IF;
    IF OLD.status IN ('RESOLVED', 'DISMISSED') THEN
        RAISE EXCEPTION 'Una alerta cerrada no se modifica' USING ERRCODE = '23514';
    END IF;
    IF NEW.status IN ('RESOLVED', 'DISMISSED') AND (NEW.resolved_by IS NULL OR coalesce(length(NEW.resolution_notes), 0) < 5) THEN
        RAISE EXCEPTION 'Cerrar una alerta exige responsable y notas' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS trg_alert_lifecycle ON qa.alerts;
CREATE TRIGGER trg_alert_lifecycle BEFORE UPDATE ON qa.alerts FOR EACH ROW EXECUTE FUNCTION qa.guard_alert_lifecycle();

CREATE TABLE IF NOT EXISTS qa.alert_events (
    tenant_id     UUID NOT NULL,
    id            UUID NOT NULL DEFAULT gen_random_uuid(),
    alert_id      UUID NOT NULL,
    event_type    TEXT NOT NULL,
    from_status   TEXT,
    to_status     TEXT,
    actor_type    TEXT NOT NULL,
    actor_user_id UUID,
    notes         TEXT,
    details       JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, alert_id) REFERENCES qa.alerts (tenant_id, id) ON DELETE RESTRICT,
    CONSTRAINT ck_ae_type CHECK (event_type IN ('RAISED', 'REOCCURRED', 'ACKNOWLEDGED', 'ASSIGNED', 'IN_PROGRESS',
                                                'ESCALATED', 'RESOLVED', 'DISMISSED')),
    CONSTRAINT ck_ae_actor CHECK (actor_type IN ('USER', 'SYSTEM') AND (actor_type = 'SYSTEM' OR actor_user_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS ix_ae_alert ON qa.alert_events (tenant_id, alert_id, created_at);

-- Organizaciones con alertas abiertas cuyo reconocimiento venció (worker, sin contexto)
CREATE OR REPLACE FUNCTION qa.alert_escalation_due_tenants(p_max_level SMALLINT)
RETURNS SETOF UUID
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$
    SELECT DISTINCT a.tenant_id FROM qa.alerts a
     WHERE a.status = 'OPEN' AND a.data_origin <> 'SEED_DEMO' AND a.ack_due_at < now() AND a.escalation_level < p_max_level
$$;

-- 3. WFM -------------------------------------------------------------------------------------------
ALTER TABLE wfm.forecast_actuals
    ADD COLUMN IF NOT EXISTS work_type TEXT,
    ADD COLUMN IF NOT EXISTS interval_minutes SMALLINT,
    ADD COLUMN IF NOT EXISTS timezone TEXT,
    ADD COLUMN IF NOT EXISTS local_start TIMESTAMP,
    ADD COLUMN IF NOT EXISTS is_holiday BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS aht_sample_size INTEGER,
    ADD COLUMN IF NOT EXISTS source TEXT,
    ADD COLUMN IF NOT EXISTS aggregated_at TIMESTAMPTZ;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_fa_work_type') THEN
        ALTER TABLE wfm.forecast_actuals ADD CONSTRAINT ck_fa_work_type CHECK (
            work_type IS NULL OR work_type IN ('VOICE_INBOUND', 'CHAT_CONCURRENT', 'EMAIL_BACKLOG', 'ASYNC_MESSAGING'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_fa_operational_shape') THEN
        ALTER TABLE wfm.forecast_actuals ADD CONSTRAINT ck_fa_operational_shape CHECK (
            data_origin = 'SEED_DEMO' OR (work_type IS NOT NULL AND interval_minutes IN (15, 30, 60) AND timezone IS NOT NULL
                                          AND local_start IS NOT NULL AND source IS NOT NULL));
    END IF;
END
$$;
CREATE UNIQUE INDEX IF NOT EXISTS ux_fa_segment_interval ON wfm.forecast_actuals (
    tenant_id, data_origin, work_type, channel_type, COALESCE(queue_id, '00000000-0000-0000-0000-000000000000'::uuid),
    interval_minutes, interval_start) WHERE work_type IS NOT NULL;

ALTER TABLE wfm.forecast_models DROP CONSTRAINT IF EXISTS forecast_models_algorithm_family_check;
ALTER TABLE wfm.forecast_models ADD CONSTRAINT forecast_models_algorithm_family_check CHECK (algorithm_family IN (
    'NAIVE', 'SEASONAL_NAIVE', 'SEASONAL_MEAN', 'PROPHET', 'LIGHTGBM', 'ARIMA_ETS', 'ENSEMBLE', 'ERLANG_C_SIM'));

ALTER TABLE wfm.forecast_runs
    ADD COLUMN IF NOT EXISTS work_type TEXT,
    ADD COLUMN IF NOT EXISTS interval_minutes SMALLINT,
    ADD COLUMN IF NOT EXISTS timezone TEXT,
    ADD COLUMN IF NOT EXISTS history_from TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS history_to TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS backtest_run_id UUID,
    ADD COLUMN IF NOT EXISTS selection JSONB,
    ADD COLUMN IF NOT EXISTS insufficiency JSONB,
    ADD COLUMN IF NOT EXISTS capacity JSONB;
-- El shrinkage era un 30 % inventado por defecto: ahora es un supuesto declarado o queda vacío
ALTER TABLE wfm.forecast_runs ALTER COLUMN shrinkage_assumption_pct DROP DEFAULT, ALTER COLUMN shrinkage_assumption_pct DROP NOT NULL;
ALTER TABLE wfm.forecast_runs ALTER COLUMN model_version_id DROP NOT NULL;
ALTER TABLE wfm.forecast_runs DROP CONSTRAINT IF EXISTS forecast_runs_status_check;
ALTER TABLE wfm.forecast_runs ADD CONSTRAINT forecast_runs_status_check
    CHECK (status IN ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'INSUFFICIENT_HISTORY'));
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_fr_model_or_insufficient') THEN
        ALTER TABLE wfm.forecast_runs ADD CONSTRAINT ck_fr_model_or_insufficient CHECK (
            model_version_id IS NOT NULL OR status IN ('INSUFFICIENT_HISTORY', 'FAILED'));
    END IF;
END
$$;

CREATE TABLE IF NOT EXISTS wfm.backtest_runs (
    tenant_id         UUID NOT NULL,
    id                UUID NOT NULL DEFAULT gen_random_uuid(),
    work_type         TEXT NOT NULL,
    channel_type      channel.channel_type NOT NULL,
    queue_id          UUID,
    interval_minutes  SMALLINT NOT NULL CHECK (interval_minutes IN (15, 30, 60)),
    timezone          TEXT NOT NULL,
    history_from      TIMESTAMPTZ,
    history_to        TIMESTAMPTZ,
    folds             SMALLINT NOT NULL,
    horizon_intervals INTEGER NOT NULL,
    engine_version    TEXT NOT NULL,
    status            TEXT NOT NULL CHECK (status IN ('COMPLETED', 'INSUFFICIENT_HISTORY')),
    insufficiency     JSONB,
    results           JSONB NOT NULL DEFAULT '[]'::jsonb,
    reference_model   TEXT,
    best_model        TEXT,
    best_beats_reference BOOLEAN,
    data_quality      JSONB NOT NULL DEFAULT '{}'::jsonb,
    threshold_check   JSONB,
    created_by        UUID NOT NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    data_origin       TEXT NOT NULL DEFAULT 'OPERATIONAL',
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    CONSTRAINT ck_btr_origin CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV'))
);
CREATE INDEX IF NOT EXISTS ix_btr_segment ON wfm.backtest_runs (tenant_id, work_type, channel_type, queue_id, created_at DESC);

CREATE TABLE IF NOT EXISTS wfm.backtest_points (
    tenant_id       UUID NOT NULL,
    backtest_run_id UUID NOT NULL,
    model_code      TEXT NOT NULL,
    fold            SMALLINT NOT NULL,
    interval_start  TIMESTAMPTZ NOT NULL,
    actual          NUMERIC(12,2) NOT NULL,
    predicted       NUMERIC(12,2),
    lower_p10       NUMERIC(12,2),
    upper_p90       NUMERIC(12,2),
    excluded_reason TEXT,
    PRIMARY KEY (tenant_id, backtest_run_id, model_code, interval_start),
    FOREIGN KEY (tenant_id, backtest_run_id) REFERENCES wfm.backtest_runs (tenant_id, id) ON DELETE RESTRICT
);

ALTER TABLE wfm.forecast_runs DROP CONSTRAINT IF EXISTS fk_fr_backtest;
ALTER TABLE wfm.forecast_runs ADD CONSTRAINT fk_fr_backtest
    FOREIGN KEY (tenant_id, backtest_run_id) REFERENCES wfm.backtest_runs (tenant_id, id) ON DELETE RESTRICT;

CREATE TABLE IF NOT EXISTS wfm.forecast_acceptance_thresholds (
    tenant_id     UUID NOT NULL,
    id            UUID NOT NULL DEFAULT gen_random_uuid(),
    metric        TEXT NOT NULL CHECK (metric IN ('WAPE_MAX', 'MASE_MAX', 'ABS_BIAS_MAX', 'INTERVAL_COVERAGE_MIN')),
    value         NUMERIC NOT NULL CHECK (value >= 0),
    work_type     TEXT,
    rationale     TEXT NOT NULL CHECK (length(rationale) >= 10),
    approved_role TEXT NOT NULL CHECK (approved_role IN ('WFM', 'OPERATIONS')),
    declared_by   UUID NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS ix_fat_metric ON wfm.forecast_acceptance_thresholds (tenant_id, metric, created_at DESC);

-- Vista de precisión ex post: solo compara datos de la misma procedencia y del mismo segmento
CREATE OR REPLACE VIEW analytics.v_wfm_forecast_accuracy AS
SELECT fr.tenant_id,
    fr.id AS forecast_run_id,
    fm.code AS forecast_model_code,
    fm.algorithm_family,
    fm.is_baseline,
    fr.channel_type,
    fr.queue_id,
    count(*) AS evaluated_intervals,
    sum(fa.actual_volume) AS total_actual_volume,
    round(sum(fp.predicted_volume), 2) AS total_predicted_volume,
    round(sum(abs(fa.actual_volume::numeric - fp.predicted_volume)) / NULLIF(sum(fa.actual_volume), 0)::numeric, 4) AS wape,
    round(sum(fp.predicted_volume - fa.actual_volume::numeric) / NULLIF(sum(fa.actual_volume), 0)::numeric, 4) AS bias,
    round(avg(abs(fa.actual_volume::numeric - fp.predicted_volume)), 2) AS mae,
    round(count(*) FILTER (WHERE fp.lower_bound_p10 IS NOT NULL AND fp.upper_bound_p90 IS NOT NULL
                             AND fa.actual_volume::numeric >= fp.lower_bound_p10 AND fa.actual_volume::numeric <= fp.upper_bound_p90)::numeric
          / NULLIF(count(*) FILTER (WHERE fp.lower_bound_p10 IS NOT NULL AND fp.upper_bound_p90 IS NOT NULL), 0)::numeric, 4)
        AS p10_p90_interval_coverage_rate,
    fr.data_origin
   FROM wfm.forecast_runs fr
     JOIN wfm.forecast_model_versions fmv ON fmv.tenant_id = fr.tenant_id AND fmv.id = fr.model_version_id
     JOIN wfm.forecast_models fm ON fm.tenant_id = fmv.tenant_id AND fm.id = fmv.forecast_model_id
     JOIN wfm.forecast_points fp ON fp.tenant_id = fr.tenant_id AND fp.forecast_run_id = fr.id
     JOIN wfm.forecast_actuals fa ON fa.tenant_id = fr.tenant_id AND fa.channel_type = fr.channel_type
          AND NOT (fa.queue_id IS DISTINCT FROM fr.queue_id) AND fa.interval_start = fp.interval_start
          AND fa.data_origin = fr.data_origin
          AND (fr.work_type IS NULL OR (fa.work_type = fr.work_type AND fa.interval_minutes = fr.interval_minutes))
  GROUP BY fr.tenant_id, fr.id, fm.code, fm.algorithm_family, fm.is_baseline, fr.channel_type, fr.queue_id, fr.data_origin;

-- 4. Capacitación ----------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS training.competency_signal_map (
    tenant_id      UUID NOT NULL,
    id             UUID NOT NULL DEFAULT gen_random_uuid(),
    competency_id  UUID NOT NULL,
    signal_type    TEXT NOT NULL CHECK (signal_type IN ('QA_CRITERION', 'FCR', 'REOPEN')),
    criterion_code TEXT,
    is_active      BOOLEAN NOT NULL DEFAULT true,
    created_by     UUID NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, competency_id) REFERENCES training.competencies (tenant_id, id) ON DELETE RESTRICT,
    CONSTRAINT ck_csm_criterion CHECK ((signal_type = 'QA_CRITERION') = (criterion_code IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_csm_signal ON training.competency_signal_map (tenant_id, signal_type, COALESCE(criterion_code, ''))
    WHERE is_active;

ALTER TABLE training.training_recommendations
    ADD COLUMN IF NOT EXISTS evidence JSONB,
    ADD COLUMN IF NOT EXISTS gap_metric TEXT,
    ADD COLUMN IF NOT EXISTS gap_key TEXT,
    ADD COLUMN IF NOT EXISTS generator_version TEXT,
    ADD COLUMN IF NOT EXISTS dedupe_key TEXT,
    ADD COLUMN IF NOT EXISTS window_from TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS window_to TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS decided_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS decision_notes TEXT;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_tr_operational_shape') THEN
        ALTER TABLE training.training_recommendations ADD CONSTRAINT ck_tr_operational_shape CHECK (
            data_origin = 'SEED_DEMO' OR (evidence IS NOT NULL AND gap_metric IN ('QA_CRITERION_PASS_RATE', 'FCR_RATE', 'REOPEN_RATE')
                                          AND generator_version IS NOT NULL AND dedupe_key IS NOT NULL
                                          AND window_from IS NOT NULL AND window_to IS NOT NULL));
    END IF;
    -- Nadie aprueba ni descarta su propia recomendación
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_tr_not_self_reviewed') THEN
        ALTER TABLE training.training_recommendations ADD CONSTRAINT ck_tr_not_self_reviewed CHECK (
            data_origin = 'SEED_DEMO' OR reviewed_by_user_id IS NULL OR reviewed_by_user_id <> user_id);
    END IF;
END
$$;
CREATE UNIQUE INDEX IF NOT EXISTS ux_tr_open_dedupe ON training.training_recommendations (tenant_id, dedupe_key)
    WHERE dedupe_key IS NOT NULL AND status IN ('RECOMMENDED', 'APPROVED_BY_TRAINER', 'ASSIGNED');

CREATE TABLE IF NOT EXISTS training.training_outcomes (
    tenant_id         UUID NOT NULL,
    id                UUID NOT NULL DEFAULT gen_random_uuid(),
    recommendation_id UUID NOT NULL,
    assignment_id     UUID NOT NULL,
    metric            TEXT NOT NULL,
    baseline          JSONB NOT NULL,
    post              JSONB,
    delta             NUMERIC,
    status            TEXT NOT NULL CHECK (status IN ('MEASURED', 'INSUFFICIENT_SAMPLE', 'WINDOW_OPEN')),
    measured_by       UUID NOT NULL,
    measured_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, recommendation_id) REFERENCES training.training_recommendations (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, assignment_id) REFERENCES training.training_assignments (tenant_id, id) ON DELETE RESTRICT,
    CONSTRAINT ck_to_measured CHECK (status <> 'MEASURED' OR (post IS NOT NULL AND delta IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS ix_to_rec ON training.training_outcomes (tenant_id, recommendation_id, measured_at DESC);

-- 5. RLS y privilegios -----------------------------------------------------------------------------
DO $$
DECLARE
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['qa.sentiment_evaluation_runs', 'qa.sentiment_policies', 'qa.sentiment_skips', 'qa.alert_events',
                             'wfm.backtest_runs', 'wfm.backtest_points', 'wfm.forecast_acceptance_thresholds',
                             'training.competency_signal_map', 'training.training_outcomes']
    LOOP
        EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
        EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', t);
        EXECUTE format('CREATE POLICY tenant_isolation ON %s FOR ALL '
                       'USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id())', t);
        EXECUTE format('REVOKE ALL ON %s FROM PUBLIC', t);
        EXECUTE format('GRANT SELECT ON %s TO omnicontact_analytics_ro', t);
    END LOOP;
END
$$;
-- Historiales y evaluaciones inmutables: solo INSERT y SELECT
GRANT SELECT, INSERT ON qa.sentiment_evaluation_runs, qa.alert_events, wfm.backtest_runs, wfm.backtest_points,
    wfm.forecast_acceptance_thresholds, training.training_outcomes TO omnicontact_app;
GRANT SELECT, INSERT, UPDATE ON qa.sentiment_policies, training.competency_signal_map TO omnicontact_app;
GRANT SELECT ON qa.sentiment_policies, qa.sentiment_evaluation_runs TO omnicontact_worker;
GRANT SELECT, INSERT ON qa.sentiment_skips, qa.alert_events TO omnicontact_worker;
GRANT SELECT ON qa.sentiment_skips TO omnicontact_app;
-- Las señales de sentimiento son inmutables una vez registradas
REVOKE UPDATE, DELETE ON qa.sentiment_events FROM omnicontact_app, omnicontact_worker;
GRANT UPDATE (alert_id) ON qa.sentiment_events TO omnicontact_worker;
-- Las alertas no se borran
REVOKE DELETE ON qa.alerts, qa.alert_acknowledgements FROM omnicontact_app, omnicontact_worker;
GRANT EXECUTE ON FUNCTION qa.sentiment_pending_tenants(TEXT, TIMESTAMPTZ), qa.alert_escalation_due_tenants(SMALLINT) TO omnicontact_worker;
REVOKE ALL ON FUNCTION qa.sentiment_pending_tenants(TEXT, TIMESTAMPTZ), qa.alert_escalation_due_tenants(SMALLINT) FROM PUBLIC;

COMMIT;
