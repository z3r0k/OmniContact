-- =====================================================================================================
-- Reversión del script 37 (Fase 10, ampliación de presencia, concurrencia y Erlang).
-- Se niega si existen datos creados con la ampliación (presencia vigente, intervalos operativos,
-- asignaciones con ciclo de vida, objetivos de nivel de servicio): en ese caso restaurar el pg_dump previo.
-- =====================================================================================================
BEGIN;

DO $$
DECLARE
    n BIGINT;
BEGIN
    SELECT (SELECT count(*) FROM workforce.agent_presence_current)
         + (SELECT count(*) FROM wfm.service_level_targets)
         + (SELECT count(*) FROM workforce.agent_presence_events WHERE data_origin <> 'SEED_DEMO')
         + (SELECT count(*) FROM conversation.conversation_assignments WHERE lifecycle_tracked)
      INTO n;
    IF n > 0 THEN
        RAISE EXCEPTION 'Reversión rechazada: hay % registros creados con la ampliación 37. Restaure el respaldo.', n;
    END IF;
END
$$;

DROP TRIGGER IF EXISTS trg_conversation_assignment_lifecycle ON conversation.conversations;
DROP FUNCTION IF EXISTS conversation.trg_assignment_lifecycle();
DROP INDEX IF EXISTS conversation.ux_ca_open_tracked;
DROP INDEX IF EXISTS conversation.ix_ca_user_assigned;
ALTER TABLE conversation.conversation_assignments DROP CONSTRAINT IF EXISTS ck_ca_release;
ALTER TABLE conversation.conversation_assignments DROP CONSTRAINT IF EXISTS ck_ca_source;
ALTER TABLE conversation.conversation_assignments ADD CONSTRAINT conversation_assignments_assignment_source_check CHECK (assignment_source IN
    ('SMART_ROUTING', 'RULE_FALLBACK', 'MANUAL_CLAIM', 'SUPERVISOR_ASSIGN', 'TRANSFER', 'BOT_HANDOFF'));
ALTER TABLE conversation.conversation_assignments DROP COLUMN IF EXISTS lifecycle_tracked;
GRANT DELETE ON conversation.conversation_assignments TO omnicontact_app, omnicontact_worker;

DROP FUNCTION IF EXISTS workforce.presence_timeout_tenants(INTEGER);
DROP TABLE IF EXISTS workforce.agent_presence_current;
DROP TABLE IF EXISTS wfm.service_level_targets;

DROP INDEX IF EXISTS workforce.ix_ape_origin_user_started;
ALTER TABLE workforce.agent_presence_events
    DROP CONSTRAINT IF EXISTS ck_ape_operational_closed,
    DROP CONSTRAINT IF EXISTS ck_ape_closed_reason,
    DROP CONSTRAINT IF EXISTS ck_ape_origin,
    DROP COLUMN IF EXISTS heartbeat_timeout_sec,
    DROP COLUMN IF EXISTS closed_reason,
    DROP COLUMN IF EXISTS data_origin;
GRANT SELECT, INSERT, UPDATE, DELETE ON workforce.agent_presence_events TO omnicontact_app, omnicontact_worker;

ALTER TABLE workforce.agent_capacity_snapshots DROP CONSTRAINT IF EXISTS ck_acs_origin, DROP COLUMN IF EXISTS data_origin;

COMMIT;
