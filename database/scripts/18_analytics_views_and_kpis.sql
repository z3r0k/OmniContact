-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x ENTERPRISE DATABASE
-- Script 18: Capa Semántica Analítica, KPIs Separados (IA vs Humano),
--            Contact 360, QA 100%, WFM Accuracy y Vistas Materializadas
-- Autoría: Ingeniero Analista de Datos PostgreSQL (+10 años de experiencia)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. VISTA CONTACT 360 UNIFICADA (Blueprint Sección 5.5)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.v_contact_360
WITH (security_invoker = true) AS
SELECT
    c.tenant_id,
    c.id AS contact_id,
    c.external_customer_id,
    c.full_name,
    c.organization_name,
    c.status AS contact_status,
    c.preferred_channel,
    c.preferred_locale,
    c.data_classification,
    c.last_interaction_at,
    COALESCE(id_agg.identities_count, 0) AS identities_count,
    COALESCE(id_agg.verified_identities_count, 0) AS verified_identities_count,
    COALESCE(id_agg.verified_channels, ARRAY[]::text[]) AS verified_identity_types,
    COALESCE(conv_agg.total_conversations, 0) AS total_conversations,
    COALESCE(conv_agg.open_conversations, 0) AS open_conversations,
    COALESCE(case_agg.total_pqrs_cases, 0) AS total_pqrs_cases,
    COALESCE(case_agg.open_pqrs_cases, 0) AS open_pqrs_cases,
    COALESCE(seg_agg.segments, ARRAY[]::text[]) AS active_segments,
    COALESCE(con_agg.granted_consents, ARRAY[]::text[]) AS granted_consents,
    c.created_at
FROM crm.contacts c
LEFT JOIN LATERAL (
    SELECT
        COUNT(*) AS identities_count,
        COUNT(*) FILTER (WHERE ci.is_verified) AS verified_identities_count,
        ARRAY_AGG(DISTINCT ci.identity_type) FILTER (WHERE ci.is_verified) AS verified_channels
    FROM crm.contact_identities ci
    WHERE ci.tenant_id = c.tenant_id AND ci.contact_id = c.id
) id_agg ON true
LEFT JOIN LATERAL (
    SELECT
        COUNT(*) AS total_conversations,
        COUNT(*) FILTER (WHERE cv.status NOT IN ('CLOSED', 'RESOLVED', 'ABANDONED', 'FAILED')) AS open_conversations
    FROM conversation.conversations cv
    WHERE cv.tenant_id = c.tenant_id AND cv.contact_id = c.id
) conv_agg ON true
LEFT JOIN LATERAL (
    SELECT
        COUNT(*) AS total_pqrs_cases,
        COUNT(*) FILTER (WHERE pc.status NOT IN ('CLOSED', 'CANCELLED')) AS open_pqrs_cases
    FROM cases.pqrs_cases pc
    WHERE pc.tenant_id = c.tenant_id AND pc.contact_id = c.id
) case_agg ON true
LEFT JOIN LATERAL (
    SELECT ARRAY_AGG(DISTINCT cs.segment_code) AS segments
    FROM crm.contact_segments cs
    WHERE cs.tenant_id = c.tenant_id
      AND cs.contact_id = c.id
      AND (cs.expires_at IS NULL OR cs.expires_at > now())
) seg_agg ON true
LEFT JOIN LATERAL (
    SELECT ARRAY_AGG(DISTINCT cr.consent_purpose) AS granted_consents
    FROM crm.consent_records cr
    WHERE cr.tenant_id = c.tenant_id
      AND cr.contact_id = c.id
      AND cr.status = 'GRANTED'
      AND (cr.expires_at IS NULL OR cr.expires_at > now())
) con_agg ON true;

-- ----------------------------------------------------------------------------
-- 2. KPIs OPERATIVOS POR HORA, CANAL Y COLA (Blueprint Sección 12.2)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.v_operational_kpis_hourly
WITH (security_invoker = true) AS
SELECT
    cv.tenant_id,
    date_trunc('hour', cv.started_at) AS hour_bucket_utc,
    cv.channel_type,
    cv.queue_id,
    COUNT(*) AS offered_volume,
    COUNT(*) FILTER (WHERE cv.status NOT IN ('ABANDONED', 'FAILED')) AS handled_volume,
    COUNT(*) FILTER (WHERE cv.status = 'ABANDONED') AS abandoned_volume,
    COUNT(*) FILTER (WHERE cv.status IN ('RESOLVED', 'CLOSED')) AS resolved_volume,
    ROUND(
        COUNT(*) FILTER (WHERE cv.status = 'ABANDONED')::numeric
        / NULLIF(COUNT(*), 0), 4
    ) AS abandon_rate,
    ROUND(
        COUNT(*) FILTER (WHERE cv.sla_met = true)::numeric
        / NULLIF(COUNT(*) FILTER (WHERE cv.sla_met IS NOT NULL), 0), 4
    ) AS sla_compliance_rate,
    ROUND(AVG(cv.wait_duration_sec) FILTER (WHERE cv.status <> 'ABANDONED'), 2) AS avg_wait_sec_asa,
    ROUND(
        AVG(cv.talk_duration_sec + cv.hold_duration_sec + cv.acw_duration_sec)
        FILTER (WHERE cv.status IN ('RESOLVED', 'CLOSED')), 2
    ) AS aht_avg_sec,
    ROUND(AVG(cv.acw_duration_sec) FILTER (WHERE cv.acw_duration_sec > 0), 2) AS acw_avg_sec,
    ROUND(
        (percentile_cont(0.95) WITHIN GROUP (ORDER BY cv.acw_duration_sec)
         FILTER (WHERE cv.acw_duration_sec > 0))::numeric, 2
    ) AS acw_p95_sec,
    ROUND(
        COUNT(*) FILTER (WHERE cv.is_fcr_eligible AND cv.is_resolved_first_contact = true)::numeric
        / NULLIF(COUNT(*) FILTER (WHERE cv.is_fcr_eligible AND cv.status IN ('RESOLVED', 'CLOSED')), 0), 4
    ) AS fcr_rate,
    ROUND(
        COUNT(*) FILTER (WHERE cv.transfer_count > 0)::numeric
        / NULLIF(COUNT(*) FILTER (WHERE cv.status NOT IN ('ABANDONED', 'FAILED')), 0), 4
    ) AS transfer_rate,
    ROUND(
        COUNT(*) FILTER (WHERE cv.is_recontact = true)::numeric
        / NULLIF(COUNT(*), 0), 4
    ) AS recontact_rate
FROM conversation.conversations cv
GROUP BY cv.tenant_id, date_trunc('hour', cv.started_at), cv.channel_type, cv.queue_id;

-- ----------------------------------------------------------------------------
-- 3. KPIs DE RENDIMIENTO IA (SEPARADOS DE HUMANOS - Blueprint 12.3 y 12.4)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.v_ai_performance_kpis
WITH (security_invoker = true) AS
SELECT
    i.tenant_id,
    date_trunc('day', i.created_at) AS day_bucket_utc,
    i.ai_agent_id,
    ag.agent_type,
    cv.channel_type,
    i.intent,
    COUNT(*) AS total_ai_interactions,
    -- Containment: resuelto por bot sin handoff ni recontacto / elegibles iniciadas en bot
    ROUND(
        COUNT(DISTINCT cv.id) FILTER (
            WHERE cv.is_bot_handled = true
              AND cv.had_human_handoff = false
              AND cv.is_recontact = false
              AND cv.status IN ('RESOLVED', 'CLOSED')
        )::numeric
        / NULLIF(COUNT(DISTINCT cv.id) FILTER (WHERE cv.is_bot_handled = true), 0), 4
    ) AS containment_rate,
    ROUND(
        COUNT(*) FILTER (WHERE i.proposed_action = 'HANDOFF_HUMAN')::numeric
        / NULLIF(COUNT(*), 0), 4
    ) AS handoff_rate,
    ROUND(
        COUNT(*) FILTER (WHERE i.abstained = true)::numeric
        / NULLIF(COUNT(*), 0), 4
    ) AS abstention_rate,
    COUNT(*) FILTER (WHERE i.auto_sent = true) AS total_autosent,
    -- Citation coverage = respuestas factuales con >= 1 cita verificada / respuestas factuales
    ROUND(
        COUNT(*) FILTER (
            WHERE i.is_factual_response = true
              AND EXISTS (
                  SELECT 1 FROM ai.ai_source_citations sc
                  WHERE sc.tenant_id = i.tenant_id
                    AND sc.ai_interaction_id = i.id
                    AND sc.acl_verified = true
              )
        )::numeric
        / NULLIF(COUNT(*) FILTER (WHERE i.is_factual_response = true AND i.abstained = false), 0), 4
    ) AS citation_coverage_rate,
    ROUND(
        COUNT(*) FILTER (WHERE i.groundedness_passed = true)::numeric
        / NULLIF(COUNT(*) FILTER (WHERE i.groundedness_passed IS NOT NULL), 0), 4
    ) AS groundedness_pass_rate,
    -- Auto-send precision basada en feedback QA/Humano sobre autoenvíos evaluados
    ROUND(
        COUNT(*) FILTER (
            WHERE i.auto_sent = true
              AND EXISTS (
                  SELECT 1 FROM ai.ai_feedback f
                  WHERE f.tenant_id = i.tenant_id
                    AND f.ai_interaction_id = i.id
                    AND f.verdict IN ('ACCURATE', 'EDITED_MINOR')
              )
        )::numeric
        / NULLIF(
            COUNT(*) FILTER (
                WHERE i.auto_sent = true
                  AND EXISTS (
                      SELECT 1 FROM ai.ai_feedback f
                      WHERE f.tenant_id = i.tenant_id AND f.ai_interaction_id = i.id
                  )
            ), 0
        ), 4
    ) AS autosend_precision_rate,
    ROUND(
        COUNT(*) FILTER (WHERE i.rejected_by_user_id IS NOT NULL)::numeric
        / NULLIF(COUNT(*) FILTER (WHERE i.proposed_action = 'SUGGEST_DRAFT'), 0), 4
    ) AS draft_rejection_rate,
    COUNT(*) FILTER (WHERE i.prompt_injection_detected = true) AS prompt_injection_blocks,
    ROUND((percentile_cont(0.50) WITHIN GROUP (ORDER BY i.latency_ms))::numeric, 2) AS latency_p50_ms,
    ROUND((percentile_cont(0.95) WITHIN GROUP (ORDER BY i.latency_ms))::numeric, 2) AS latency_p95_ms,
    ROUND((percentile_cont(0.99) WITHIN GROUP (ORDER BY i.latency_ms))::numeric, 2) AS latency_p99_ms,
    ROUND(SUM(i.cost_estimate_usd), 6) AS total_cost_usd,
    ROUND(AVG(i.cost_estimate_usd), 6) AS avg_cost_per_interaction_usd
FROM ai.ai_interactions i
JOIN ai.ai_agents ag
  ON ag.tenant_id = i.tenant_id AND ag.id = i.ai_agent_id
JOIN conversation.conversations cv
  ON cv.tenant_id = i.tenant_id AND cv.id = i.conversation_id
GROUP BY i.tenant_id, date_trunc('day', i.created_at), i.ai_agent_id, ag.agent_type, cv.channel_type, i.intent;

-- ----------------------------------------------------------------------------
-- 4. KPIs DE ASESORES HUMANOS ESTRATIFICADOS POR COMPLEJIDAD (Blueprint 12.4)
-- ----------------------------------------------------------------------------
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
 AND qe.evaluation_status IN ('COMPLETED', 'CALIBRATED')
WHERE cv.assigned_user_id IS NOT NULL
GROUP BY cv.tenant_id, date_trunc('day', cv.started_at), cv.assigned_user_id, cv.channel_type, cv.intent_complexity;

-- ----------------------------------------------------------------------------
-- 5. PANEL DE COORDINACIÓN PQRS Y BACKLOG CON SLA (Blueprint Sección 5.3 y 5.4)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.v_pqrs_coordination_backlog
WITH (security_invoker = true) AS
SELECT
    pc.tenant_id,
    pc.id AS case_id,
    pc.case_number,
    pc.pqrs_type,
    cc.name AS category_name,
    pc.responsible_process,
    pc.root_cause_code,
    pc.product_code,
    pc.priority,
    pc.status,
    pc.assigned_team_id,
    pc.assigned_user_id,
    pc.received_at,
    pc.due_at,
    ROUND(EXTRACT(EPOCH FROM (now() - pc.received_at)) / 3600.0, 2) AS aging_hours,
    ROUND(EXTRACT(EPOCH FROM (pc.due_at - now())) / 3600.0, 2) AS sla_hours_remaining,
    CASE
        WHEN pc.status IN ('RESOLVED', 'CLOSED', 'CANCELLED') THEN 'CLOSED_OR_RESOLVED'
        WHEN pc.due_at IS NULL THEN 'NO_SLA'
        WHEN now() > pc.due_at THEN 'BREACHED'
        WHEN now() >= pc.due_at - interval '4 hours' THEN 'AT_RISK'
        ELSE 'ON_TRACK'
    END AS sla_health_status,
    COALESCE(si.current_escalation_level, 0) AS escalation_level,
    COALESCE(wi_agg.open_work_items, 0) AS open_work_items
FROM cases.pqrs_cases pc
JOIN cases.case_categories cc
  ON cc.tenant_id = pc.tenant_id AND cc.id = pc.category_id
LEFT JOIN cases.sla_instances si
  ON si.tenant_id = pc.tenant_id AND si.case_id = pc.id
LEFT JOIN LATERAL (
    SELECT COUNT(*) AS open_work_items
    FROM cases.work_items wi
    WHERE wi.tenant_id = pc.tenant_id
      AND wi.case_id = pc.id
      AND wi.status NOT IN ('RESOLVED', 'CLOSED', 'CANCELLED')
) wi_agg ON true;

-- ----------------------------------------------------------------------------
-- 6. COBERTURA DE AUDITORÍA QA 100% (CAPTURA vs AUTOMÁTICA vs CALIBRACIÓN) (10.1)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.v_qa_100_coverage
WITH (security_invoker = true) AS
SELECT
    cv.tenant_id,
    date_trunc('day', cv.started_at) AS day_bucket_utc,
    cv.channel_type,
    COUNT(DISTINCT cv.id) AS eligible_closed_conversations,
    COUNT(DISTINCT qe.conversation_id) FILTER (
        WHERE qe.evaluator_type = 'AI_AUTOMATED' AND qe.evaluation_status IN ('COMPLETED', 'CALIBRATED', 'DISPUTED')
    ) AS auto_evaluated_count,
    COUNT(DISTINCT qe.conversation_id) FILTER (
        WHERE qe.evaluation_status = 'EXCEPTION_SKIPPED'
    ) AS documented_exceptions_count,
    COUNT(DISTINCT qc.evaluation_id) AS human_calibrated_count,
    COUNT(DISTINCT qd.evaluation_id) AS disputed_count,
    ROUND(
        (
            COUNT(DISTINCT qe.conversation_id) FILTER (
                WHERE qe.evaluator_type = 'AI_AUTOMATED' AND qe.evaluation_status IN ('COMPLETED', 'CALIBRATED', 'DISPUTED')
            )
            + COUNT(DISTINCT qe.conversation_id) FILTER (WHERE qe.evaluation_status = 'EXCEPTION_SKIPPED')
        )::numeric
        / NULLIF(COUNT(DISTINCT cv.id), 0), 4
    ) AS qa_100_accounted_coverage_rate,
    ROUND(
        COUNT(DISTINCT qc.evaluation_id)::numeric
        / NULLIF(COUNT(DISTINCT qe.id), 0), 4
    ) AS human_calibration_rate
FROM conversation.conversations cv
LEFT JOIN qa.qa_evaluations qe
  ON qe.tenant_id = cv.tenant_id AND qe.conversation_id = cv.id
LEFT JOIN qa.qa_calibrations qc
  ON qc.tenant_id = qe.tenant_id AND qc.evaluation_id = qe.id
LEFT JOIN qa.qa_disputes qd
  ON qd.tenant_id = qe.tenant_id AND qd.evaluation_id = qe.id
WHERE cv.status IN ('RESOLVED', 'CLOSED')
GROUP BY cv.tenant_id, date_trunc('day', cv.started_at), cv.channel_type;

-- ----------------------------------------------------------------------------
-- 7. PRECISIÓN DE FORECAST WFM: WAPE, BIAS, MAE E INTERVALOS (Blueprint 11.2)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW analytics.v_wfm_forecast_accuracy
WITH (security_invoker = true) AS
SELECT
    fr.tenant_id,
    fr.id AS forecast_run_id,
    fm.code AS forecast_model_code,
    fm.algorithm_family,
    fm.is_baseline,
    fr.channel_type,
    fr.queue_id,
    COUNT(*) AS evaluated_intervals,
    SUM(fa.actual_volume) AS total_actual_volume,
    ROUND(SUM(fp.predicted_volume), 2) AS total_predicted_volume,
    -- WAPE = SUM(|actual - predicted|) / SUM(actual)
    ROUND(
        SUM(ABS(fa.actual_volume - fp.predicted_volume))
        / NULLIF(SUM(fa.actual_volume), 0), 4
    ) AS wape,
    -- Bias = SUM(predicted - actual) / SUM(actual) (+ sobreestima, - subestima)
    ROUND(
        SUM(fp.predicted_volume - fa.actual_volume)
        / NULLIF(SUM(fa.actual_volume), 0), 4
    ) AS bias,
    ROUND(AVG(ABS(fa.actual_volume - fp.predicted_volume)), 2) AS mae,
    ROUND(
        COUNT(*) FILTER (
            WHERE fp.lower_bound_p10 IS NOT NULL
              AND fp.upper_bound_p90 IS NOT NULL
              AND fa.actual_volume BETWEEN fp.lower_bound_p10 AND fp.upper_bound_p90
        )::numeric
        / NULLIF(COUNT(*) FILTER (WHERE fp.lower_bound_p10 IS NOT NULL AND fp.upper_bound_p90 IS NOT NULL), 0), 4
    ) AS p10_p90_interval_coverage_rate
FROM wfm.forecast_runs fr
JOIN wfm.forecast_model_versions fmv
  ON fmv.tenant_id = fr.tenant_id AND fmv.id = fr.model_version_id
JOIN wfm.forecast_models fm
  ON fm.tenant_id = fmv.tenant_id AND fm.id = fmv.forecast_model_id
JOIN wfm.forecast_points fp
  ON fp.tenant_id = fr.tenant_id AND fp.forecast_run_id = fr.id
JOIN wfm.forecast_actuals fa
  ON fa.tenant_id = fr.tenant_id
 AND fa.channel_type = fr.channel_type
 AND fa.queue_id IS NOT DISTINCT FROM fr.queue_id
 AND fa.interval_start = fp.interval_start
GROUP BY fr.tenant_id, fr.id, fm.code, fm.algorithm_family, fm.is_baseline, fr.channel_type, fr.queue_id;

-- ----------------------------------------------------------------------------
-- 8. VISTA MATERIALIZADA EJECUTIVA + WRAPPER TENANT-SAFE (REFRESH CONCURRENTLY)
-- ----------------------------------------------------------------------------
CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.mv_daily_executive_summary AS
SELECT
    cv.tenant_id,
    date_trunc('day', cv.started_at)::date AS metric_date_utc,
    cv.channel_type,
    COUNT(*) AS total_conversations,
    COUNT(*) FILTER (WHERE cv.status IN ('RESOLVED', 'CLOSED')) AS resolved_conversations,
    COUNT(*) FILTER (WHERE cv.status = 'ABANDONED') AS abandoned_conversations,
    COUNT(*) FILTER (WHERE cv.is_bot_handled AND NOT cv.had_human_handoff AND NOT cv.is_recontact AND cv.status IN ('RESOLVED', 'CLOSED')) AS bot_contained_conversations,
    COUNT(*) FILTER (WHERE cv.is_bot_handled) AS bot_eligible_conversations,
    ROUND(AVG(cv.talk_duration_sec + cv.hold_duration_sec + cv.acw_duration_sec) FILTER (WHERE cv.status IN ('RESOLVED', 'CLOSED')), 2) AS avg_aht_sec,
    ROUND(AVG(cv.acw_duration_sec) FILTER (WHERE cv.acw_duration_sec > 0), 2) AS avg_acw_sec,
    COALESCE(SUM(ic.total_cost_usd), 0)::numeric(14,6) AS ai_total_cost_usd
FROM conversation.conversations cv
LEFT JOIN LATERAL (
    SELECT SUM(ai.cost_estimate_usd) AS total_cost_usd
    FROM ai.ai_interactions ai
    WHERE ai.tenant_id = cv.tenant_id AND ai.conversation_id = cv.id
) ic ON true
GROUP BY cv.tenant_id, date_trunc('day', cv.started_at)::date, cv.channel_type
WITH NO DATA;

CREATE UNIQUE INDEX IF NOT EXISTS uq_mv_daily_executive_summary
    ON analytics.mv_daily_executive_summary (tenant_id, metric_date_utc, channel_type);

-- Wrapper obligatorio tenant-safe (las MVs no ejecutan RLS por sí mismas;
-- security_invoker = false + security_barrier = true permite leer la MV encapsulada
-- manteniendo revocado el acceso directo a analytics.mv_daily_executive_summary)
CREATE OR REPLACE VIEW analytics.v_daily_executive_summary
WITH (security_invoker = false, security_barrier = true) AS
SELECT
    mv.*,
    ROUND(
        mv.bot_contained_conversations::numeric / NULLIF(mv.bot_eligible_conversations, 0), 4
    ) AS bot_containment_rate
FROM analytics.mv_daily_executive_summary mv
WHERE mv.tenant_id = platform.current_tenant_id();

-- Revocar lectura directa de la MV a roles no administradores; obligar uso del wrapper
REVOKE SELECT ON analytics.mv_daily_executive_summary FROM omnicontact_app, omnicontact_worker, omnicontact_analytics_ro;
GRANT SELECT ON
    analytics.v_contact_360,
    analytics.v_operational_kpis_hourly,
    analytics.v_ai_performance_kpis,
    analytics.v_human_agent_kpis,
    analytics.v_pqrs_coordination_backlog,
    analytics.v_qa_100_coverage,
    analytics.v_wfm_forecast_accuracy,
    analytics.v_daily_executive_summary
TO omnicontact_app, omnicontact_worker, omnicontact_analytics_ro;

-- Función operativa de refresco de vistas materializadas (ejecutable por analytics-worker)
CREATE OR REPLACE FUNCTION analytics.refresh_executive_views(p_concurrent BOOLEAN DEFAULT true)
RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
    IF p_concurrent THEN
        REFRESH MATERIALIZED VIEW CONCURRENTLY analytics.mv_daily_executive_summary;
    ELSE
        REFRESH MATERIALIZED VIEW analytics.mv_daily_executive_summary;
    END IF;
END;
$$;
