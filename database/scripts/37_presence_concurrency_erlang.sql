-- =====================================================================================================
-- 37 · Fase 10 (ampliación): historial de presencia medido por el servidor, ciclo de vida de las
-- asignaciones, concurrencia/shrinkage medidos y objetivos de nivel de servicio para Erlang C.
--
--  1. Presencia: estado vigente por asesor (workforce.agent_presence_current) + intervalos CERRADOS e
--     inmutables en workforce.agent_presence_events (cierre por cambio de estado, logout o pérdida de
--     latido). Los eventos existentes quedan como SEED_DEMO.
--  2. Asignaciones: un trigger sobre conversation.conversations abre y cierra conversation_assignments
--     en TODOS los caminos (routing, override, manual, transferencia, estado). Las filas anteriores no
--     tienen fin registrado: lifecycle_tracked = false y no cuentan en ninguna métrica.
--  3. wfm.service_level_targets: objetivo declarado (porcentaje + segundos) por canal/cola, inmutable.
--     Sin objetivo declarado no se calcula Erlang.
-- Reversible con 37_presence_concurrency_erlang.down.sql (se niega si hay datos de esta ampliación).
-- =====================================================================================================
BEGIN;

-- 1. Presencia -----------------------------------------------------------------------------------------
ALTER TABLE workforce.agent_presence_events
    ADD COLUMN IF NOT EXISTS data_origin TEXT NOT NULL DEFAULT 'OPERATIONAL',
    ADD COLUMN IF NOT EXISTS closed_reason TEXT,
    ADD COLUMN IF NOT EXISTS heartbeat_timeout_sec INTEGER;
UPDATE workforce.agent_presence_events SET data_origin = 'SEED_DEMO' WHERE data_origin = 'OPERATIONAL' AND closed_reason IS NULL;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_ape_origin' AND conrelid = 'workforce.agent_presence_events'::regclass) THEN
        ALTER TABLE workforce.agent_presence_events
            ADD CONSTRAINT ck_ape_origin CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV')),
            ADD CONSTRAINT ck_ape_closed_reason CHECK (closed_reason IS NULL OR closed_reason IN ('STATE_CHANGE', 'LOGOUT', 'HEARTBEAT_TIMEOUT')),
            -- Un intervalo operativo siempre está cerrado, con fin ≥ inicio y motivo de cierre
            ADD CONSTRAINT ck_ape_operational_closed CHECK (data_origin = 'SEED_DEMO'
                OR (ended_at IS NOT NULL AND ended_at >= started_at AND closed_reason IS NOT NULL AND duration_sec IS NOT NULL AND duration_sec >= 0));
    END IF;
END
$$;
CREATE INDEX IF NOT EXISTS ix_ape_origin_user_started ON workforce.agent_presence_events (tenant_id, data_origin, user_id, started_at);

CREATE TABLE IF NOT EXISTS workforce.agent_presence_current (
    tenant_id          UUID NOT NULL,
    user_id            UUID NOT NULL,
    presence_state     TEXT NOT NULL CHECK (presence_state IN ('OFFLINE', 'AVAILABLE', 'BUSY', 'ACW', 'BREAK', 'LUNCH', 'TRAINING', 'MEETING', 'AWAY')),
    reason_code        TEXT,
    source             TEXT NOT NULL,
    started_at         TIMESTAMPTZ NOT NULL,
    last_heartbeat_at  TIMESTAMPTZ NOT NULL,
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, user_id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT,
    CONSTRAINT ck_apc_heartbeat CHECK (last_heartbeat_at >= started_at)
);
CREATE INDEX IF NOT EXISTS ix_apc_stale ON workforce.agent_presence_current (tenant_id, last_heartbeat_at) WHERE presence_state <> 'OFFLINE';

ALTER TABLE workforce.agent_capacity_snapshots ADD COLUMN IF NOT EXISTS data_origin TEXT NOT NULL DEFAULT 'OPERATIONAL';
UPDATE workforce.agent_capacity_snapshots SET data_origin = 'SEED_DEMO'
 WHERE data_origin = 'OPERATIONAL' AND NOT EXISTS (SELECT 1 FROM workforce.agent_presence_current);
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_acs_origin' AND conrelid = 'workforce.agent_capacity_snapshots'::regclass) THEN
        ALTER TABLE workforce.agent_capacity_snapshots ADD CONSTRAINT ck_acs_origin CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO', 'SYNTHETIC_DEV'));
    END IF;
END
$$;

-- Tenants con asesores sin latido reciente (para el worker; no expone filas, solo ids de tenant)
CREATE OR REPLACE FUNCTION workforce.presence_timeout_tenants(p_timeout_sec INTEGER)
RETURNS SETOF UUID
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$
    SELECT DISTINCT p.tenant_id FROM workforce.agent_presence_current p
     WHERE p.presence_state <> 'OFFLINE' AND p.last_heartbeat_at < now() - make_interval(secs => p_timeout_sec)
$$;

-- 2. Ciclo de vida de las asignaciones ------------------------------------------------------------------
ALTER TABLE conversation.conversation_assignments ADD COLUMN IF NOT EXISTS lifecycle_tracked BOOLEAN NOT NULL DEFAULT true;
-- Filas previas: nunca se registró su fin, no se reconstruye (no inventar)
UPDATE conversation.conversation_assignments SET lifecycle_tracked = false
 WHERE lifecycle_tracked
   AND NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_conversation_assignment_lifecycle');

DO $$
DECLARE
    c TEXT;
BEGIN
    SELECT conname INTO c FROM pg_constraint
     WHERE conrelid = 'conversation.conversation_assignments'::regclass AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%assignment_source%' AND conname <> 'ck_ca_source';
    IF c IS NOT NULL THEN
        EXECUTE format('ALTER TABLE conversation.conversation_assignments DROP CONSTRAINT %I', c);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_ca_source' AND conrelid = 'conversation.conversation_assignments'::regclass) THEN
        ALTER TABLE conversation.conversation_assignments ADD CONSTRAINT ck_ca_source CHECK (assignment_source IN
            ('SMART_ROUTING', 'RULE_FALLBACK', 'MANUAL_CLAIM', 'SUPERVISOR_ASSIGN', 'TRANSFER', 'BOT_HANDOFF', 'UNSPECIFIED'));
        ALTER TABLE conversation.conversation_assignments ADD CONSTRAINT ck_ca_release CHECK (
            (released_at IS NULL) = (release_reason IS NULL) AND (released_at IS NULL OR released_at >= assigned_at));
    END IF;
END
$$;
CREATE UNIQUE INDEX IF NOT EXISTS ux_ca_open_tracked ON conversation.conversation_assignments (tenant_id, conversation_id)
    WHERE lifecycle_tracked AND released_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_ca_user_assigned ON conversation.conversation_assignments (tenant_id, assigned_user_id, assigned_at) WHERE lifecycle_tracked;

CREATE OR REPLACE FUNCTION conversation.trg_assignment_lifecycle()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_terminal CONSTANT TEXT[] := ARRAY['RESOLVED', 'CLOSED', 'ABANDONED', 'FAILED'];
    v_src TEXT := NULLIF(current_setting('omnicontact.assignment_source', true), '');
    v_actor UUID := platform.current_actor_id();
    v_by UUID;
    v_reason TEXT;
BEGIN
    -- Cierre de la asignación abierta
    IF TG_OP = 'UPDATE' AND OLD.assigned_user_id IS NOT NULL
       AND (NEW.assigned_user_id IS DISTINCT FROM OLD.assigned_user_id
            OR (NEW.status::text = ANY (v_terminal) AND NOT (OLD.status::text = ANY (v_terminal)))) THEN
        v_reason := CASE
            WHEN NEW.status::text = ANY (v_terminal) THEN NEW.status::text
            WHEN NEW.status::text = 'TRANSFERRED' THEN 'TRANSFERRED'
            WHEN NEW.assigned_user_id IS NULL AND NEW.status::text = 'QUEUED' THEN 'REQUEUED'
            WHEN NEW.assigned_user_id IS NULL THEN 'UNASSIGNED'
            ELSE 'REASSIGNED' END;
        UPDATE conversation.conversation_assignments
           SET released_at = greatest(now(), assigned_at), release_reason = v_reason
         WHERE tenant_id = NEW.tenant_id AND conversation_id = NEW.id AND lifecycle_tracked AND released_at IS NULL;
    END IF;

    -- Apertura de una nueva asignación
    IF NEW.assigned_user_id IS NOT NULL AND NOT (NEW.status::text = ANY (v_terminal))
       AND NOT EXISTS (SELECT 1 FROM conversation.conversation_assignments a
                        WHERE a.tenant_id = NEW.tenant_id AND a.conversation_id = NEW.id AND a.lifecycle_tracked AND a.released_at IS NULL) THEN
        SELECT m.user_id INTO v_by FROM iam.user_tenant_memberships m WHERE m.tenant_id = NEW.tenant_id AND m.user_id = v_actor;
        INSERT INTO conversation.conversation_assignments (tenant_id, conversation_id, queue_id, assigned_user_id, assigned_by_user_id,
                                                           assignment_source, assigned_at, accepted_at, lifecycle_tracked)
        VALUES (NEW.tenant_id, NEW.id, NEW.queue_id, NEW.assigned_user_id, v_by,
                COALESCE(v_src, CASE WHEN NEW.status::text = 'TRANSFERRED' THEN 'TRANSFER'
                                     WHEN v_actor IS NOT NULL AND v_actor = NEW.assigned_user_id THEN 'MANUAL_CLAIM'
                                     ELSE 'UNSPECIFIED' END),
                now(), CASE WHEN NEW.status::text = 'IN_PROGRESS' THEN now() END, true);
    -- Aceptación: pasa a atención o primera respuesta
    ELSIF TG_OP = 'UPDATE' AND NEW.assigned_user_id IS NOT NULL
          AND ((NEW.status::text = 'IN_PROGRESS' AND OLD.status::text <> 'IN_PROGRESS')
               OR (NEW.first_response_at IS NOT NULL AND OLD.first_response_at IS NULL)) THEN
        UPDATE conversation.conversation_assignments SET accepted_at = now()
         WHERE tenant_id = NEW.tenant_id AND conversation_id = NEW.id AND lifecycle_tracked AND released_at IS NULL AND accepted_at IS NULL;
    END IF;
    RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS trg_conversation_assignment_lifecycle ON conversation.conversations;
CREATE TRIGGER trg_conversation_assignment_lifecycle
    AFTER INSERT OR UPDATE OF assigned_user_id, status, first_response_at ON conversation.conversations
    FOR EACH ROW EXECUTE FUNCTION conversation.trg_assignment_lifecycle();

-- 3. Objetivos de nivel de servicio ----------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS wfm.service_level_targets (
    tenant_id      UUID NOT NULL,
    id             UUID NOT NULL DEFAULT gen_random_uuid(),
    channel_type   channel.channel_type NOT NULL,
    queue_id       UUID,
    target_pct     NUMERIC NOT NULL CHECK (target_pct > 0 AND target_pct < 1),
    threshold_sec  INTEGER NOT NULL CHECK (threshold_sec > 0 AND threshold_sec <= 86400),
    rationale      TEXT NOT NULL CHECK (length(rationale) >= 10),
    approved_role  TEXT NOT NULL CHECK (approved_role IN ('WFM', 'OPERATIONS')),
    declared_by    UUID NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS ix_slt_lookup ON wfm.service_level_targets (tenant_id, channel_type, queue_id, created_at DESC);

-- 4. RLS y privilegios -----------------------------------------------------------------------------------
DO $$
DECLARE
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['workforce.agent_presence_current', 'wfm.service_level_targets']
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
GRANT SELECT, INSERT, UPDATE ON workforce.agent_presence_current TO omnicontact_app, omnicontact_worker;
GRANT SELECT, INSERT ON wfm.service_level_targets TO omnicontact_app;
-- Los intervalos de presencia son inmutables una vez cerrados
REVOKE UPDATE, DELETE ON workforce.agent_presence_events FROM omnicontact_app, omnicontact_worker;
GRANT SELECT, INSERT ON workforce.agent_presence_events TO omnicontact_app, omnicontact_worker;
GRANT SELECT, INSERT ON workforce.agent_capacity_snapshots TO omnicontact_worker;
-- Las asignaciones no se borran
REVOKE DELETE ON conversation.conversation_assignments FROM omnicontact_app, omnicontact_worker;
GRANT EXECUTE ON FUNCTION workforce.presence_timeout_tenants(INTEGER) TO omnicontact_worker;
REVOKE ALL ON FUNCTION workforce.presence_timeout_tenants(INTEGER) FROM PUBLIC;

COMMIT;
