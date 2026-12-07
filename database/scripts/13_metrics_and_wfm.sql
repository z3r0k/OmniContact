-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x ENTERPRISE DATABASE
-- Script 13: Dominios ANALYTICS (KPIs) y WFM / FORECASTING (11 Tablas)
-- Autoría: Arquitecto PostgreSQL + Ingeniero Analista de Datos PostgreSQL
-- ============================================================================

-- ----------------------------------------------------------------------------
-- SCHEMA: analytics (Diccionario KPI, Hechos Particionados y Snapshots)
-- ----------------------------------------------------------------------------

-- Diccionario gobernado de KPIs (tenant_id NULL = estándar global de plataforma)
CREATE TABLE IF NOT EXISTS analytics.metric_definitions (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id               UUID,
    metric_code             TEXT NOT NULL,
    name                    TEXT NOT NULL,
    domain                  TEXT NOT NULL CHECK (domain IN ('OPERATIONAL', 'AI_PERFORMANCE', 'HUMAN_PERFORMANCE', 'QA', 'WFM', 'PQRS', 'KNOWLEDGE', 'COST')),
    owner_role              TEXT NOT NULL,
    unit                    TEXT NOT NULL,
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE CASCADE
);

-- Unicidad separada para definiciones globales y por tenant
CREATE UNIQUE INDEX IF NOT EXISTS uq_metric_definitions_global_code
    ON analytics.metric_definitions (metric_code)
    WHERE tenant_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_metric_definitions_tenant_code
    ON analytics.metric_definitions (tenant_id, metric_code)
    WHERE tenant_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS analytics.metric_definition_versions (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    metric_definition_id    UUID NOT NULL,
    version_number          INTEGER NOT NULL CHECK (version_number > 0),
    formula_expression      TEXT NOT NULL,
    denominator_definition  TEXT NOT NULL,
    inclusions_exclusions   TEXT NOT NULL,
    observation_window      TEXT,
    granularity             TEXT NOT NULL,
    allowed_dimensions      TEXT[] NOT NULL DEFAULT '{}',
    missing_data_policy     TEXT NOT NULL DEFAULT 'RETURN_NULL_ON_ZERO_DENOM',
    reconciliation_test_sql TEXT,
    effective_from          TIMESTAMPTZ NOT NULL DEFAULT now(),
    effective_to            TIMESTAMPTZ,
    approved_by             UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (metric_definition_id, version_number),
    FOREIGN KEY (metric_definition_id) REFERENCES analytics.metric_definitions (id) ON DELETE CASCADE
);

-- Tabla de hechos analíticos (PARTICIONADA por RANGE created_at)
CREATE TABLE IF NOT EXISTS analytics.metric_facts (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    metric_definition_id    UUID NOT NULL,
    metric_version_id       UUID NOT NULL,
    interval_start          TIMESTAMPTZ NOT NULL,
    interval_end            TIMESTAMPTZ NOT NULL,
    granularity             TEXT NOT NULL CHECK (granularity IN ('15M', '30M', 'HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY')),
    channel_type            channel.channel_type,
    queue_id                UUID,
    skill_id                UUID,
    team_id                 UUID,
    user_id                 UUID,
    ai_agent_id             UUID,
    model_deployment_id     UUID,
    intent                  TEXT,
    pqrs_type               cases.pqrs_type,
    priority                cases.priority_level,
    numerator_value         NUMERIC(18,6),
    denominator_value       NUMERIC(18,6),
    metric_value            NUMERIC(18,6),
    dimensions_extra        JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id, created_at),
    CHECK (interval_end > interval_start),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (metric_definition_id) REFERENCES analytics.metric_definitions (id) ON DELETE RESTRICT,
    FOREIGN KEY (metric_version_id) REFERENCES analytics.metric_definition_versions (id) ON DELETE RESTRICT
) PARTITION BY RANGE (created_at);

CREATE TABLE IF NOT EXISTS analytics.metric_snapshots (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    snapshot_type           TEXT NOT NULL CHECK (snapshot_type IN ('REALTIME_QUEUE', 'HOURLY_OPS', 'DAILY_EXEC', 'WEEKLY_QA', 'MONTHLY_AI_REVIEW')),
    snapshot_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    timezone_used           TEXT NOT NULL DEFAULT 'UTC',
    payload                 JSONB NOT NULL,
    reconciliation_status   TEXT NOT NULL DEFAULT 'UNVERIFIED' CHECK (reconciliation_status IN ('UNVERIFIED', 'RECONCILED', 'DISCREPANCY')),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

-- ----------------------------------------------------------------------------
-- SCHEMA: wfm (Pronóstico de Demanda, Turnos y Escenarios - Blueprint 11)
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS wfm.forecast_models (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    code                    TEXT NOT NULL,
    name                    TEXT NOT NULL,
    algorithm_family        TEXT NOT NULL CHECK (algorithm_family IN ('SEASONAL_NAIVE', 'PROPHET', 'LIGHTGBM', 'ARIMA_ETS', 'ENSEMBLE', 'ERLANG_C_SIM')),
    target_metric           TEXT NOT NULL CHECK (target_metric IN ('VOLUME', 'AHT_SEC', 'CONCURRENCY', 'ABANDON_RATE')),
    interval_minutes        SMALLINT NOT NULL DEFAULT 30 CHECK (interval_minutes IN (15, 30, 60)),
    is_baseline             BOOLEAN NOT NULL DEFAULT false,
    is_active               BOOLEAN NOT NULL DEFAULT true,
    created_by              UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, code),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS wfm.forecast_model_versions (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    forecast_model_id       UUID NOT NULL,
    version_number          INTEGER NOT NULL CHECK (version_number > 0),
    hyperparameters         JSONB NOT NULL DEFAULT '{}'::jsonb,
    feature_set             TEXT[] NOT NULL DEFAULT '{}',
    backtest_wape           NUMERIC(8,5),
    backtest_mase           NUMERIC(8,5),
    backtest_bias           NUMERIC(8,5),
    beats_baseline          BOOLEAN,
    status                  TEXT NOT NULL DEFAULT 'TRAINED' CHECK (status IN ('TRAINING', 'TRAINED', 'VALIDATED', 'APPROVED', 'PRODUCTION', 'RETIRED')),
    approved_by_wfm_user_id UUID,
    trained_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, forecast_model_id, version_number),
    FOREIGN KEY (tenant_id, forecast_model_id) REFERENCES wfm.forecast_models (tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, approved_by_wfm_user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS wfm.forecast_runs (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    model_version_id        UUID NOT NULL,
    channel_type            channel.channel_type NOT NULL,
    queue_id                UUID,
    skill_id                UUID,
    language                TEXT NOT NULL DEFAULT 'es',
    horizon_start           TIMESTAMPTZ NOT NULL,
    horizon_end             TIMESTAMPTZ NOT NULL,
    status                  TEXT NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED')),
    shrinkage_assumption_pct NUMERIC(5,2) NOT NULL DEFAULT 30.00 CHECK (shrinkage_assumption_pct BETWEEN 0 AND 95),
    triggered_by_user_id    UUID,
    started_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at            TIMESTAMPTZ,
    PRIMARY KEY (tenant_id, id),
    CHECK (horizon_end > horizon_start),
    FOREIGN KEY (tenant_id, model_version_id) REFERENCES wfm.forecast_model_versions (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, queue_id) REFERENCES workforce.queues (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, skill_id) REFERENCES workforce.skills (tenant_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS wfm.forecast_points (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    forecast_run_id         UUID NOT NULL,
    interval_start          TIMESTAMPTZ NOT NULL,
    interval_end            TIMESTAMPTZ NOT NULL,
    predicted_volume        NUMERIC(12,2) NOT NULL CHECK (predicted_volume >= 0),
    lower_bound_p10         NUMERIC(12,2),
    upper_bound_p90         NUMERIC(12,2),
    predicted_aht_sec       NUMERIC(10,2),
    predicted_concurrency   NUMERIC(5,2) DEFAULT 1.00,
    required_agents_net     NUMERIC(10,2),
    required_agents_gross   NUMERIC(10,2),
    confidence_level_pct    NUMERIC(5,2) NOT NULL DEFAULT 80.00,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, forecast_run_id, interval_start),
    FOREIGN KEY (tenant_id, forecast_run_id) REFERENCES wfm.forecast_runs (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS wfm.forecast_actuals (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    channel_type            channel.channel_type NOT NULL,
    queue_id                UUID,
    skill_id                UUID,
    language                TEXT NOT NULL DEFAULT 'es',
    interval_start          TIMESTAMPTZ NOT NULL,
    interval_end            TIMESTAMPTZ NOT NULL,
    actual_volume           INTEGER NOT NULL CHECK (actual_volume >= 0),
    actual_handled          INTEGER NOT NULL DEFAULT 0 CHECK (actual_handled >= 0),
    actual_abandoned        INTEGER NOT NULL DEFAULT 0 CHECK (actual_abandoned >= 0),
    actual_aht_sec          NUMERIC(10,2),
    actual_sla_pct          NUMERIC(5,2),
    recorded_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, queue_id) REFERENCES workforce.queues (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, skill_id) REFERENCES workforce.skills (tenant_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS wfm.workforce_schedules (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    user_id                 UUID NOT NULL,
    team_id                 UUID,
    queue_id                UUID,
    shift_date              DATE NOT NULL,
    shift_start             TIMESTAMPTZ NOT NULL,
    shift_end               TIMESTAMPTZ NOT NULL,
    activity_type           TEXT NOT NULL DEFAULT 'PRODUCTION' CHECK (activity_type IN ('PRODUCTION', 'BREAK', 'LUNCH', 'TRAINING', 'COACHING', 'MEETING', 'PTO', 'ABSENCE')),
    is_published            BOOLEAN NOT NULL DEFAULT false,
    created_by              UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    CHECK (shift_end > shift_start),
    FOREIGN KEY (tenant_id, user_id) REFERENCES iam.user_tenant_memberships (tenant_id, user_id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, team_id) REFERENCES iam.teams (tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, queue_id) REFERENCES workforce.queues (tenant_id, id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS wfm.staffing_scenarios (
    tenant_id               UUID NOT NULL,
    id                      UUID NOT NULL DEFAULT gen_random_uuid(),
    forecast_run_id         UUID NOT NULL,
    scenario_name           TEXT NOT NULL,
    target_sla_pct          NUMERIC(5,2) NOT NULL DEFAULT 80.00,
    target_answer_sec       INTEGER NOT NULL DEFAULT 20,
    shrinkage_pct           NUMERIC(5,2) NOT NULL DEFAULT 30.00,
    bot_containment_pct     NUMERIC(5,2) NOT NULL DEFAULT 0.00,
    simulated_headcount     NUMERIC(10,2),
    simulated_abandon_pct   NUMERIC(5,2),
    simulated_cost_usd      NUMERIC(14,2),
    scenario_details        JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by              UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, forecast_run_id) REFERENCES wfm.forecast_runs (tenant_id, id) ON DELETE CASCADE
);
