-- =====================================================================================================
-- Reversión del script 33 (Fase 8). Se niega si ya existen datos creados con la fase (cuentas operativas,
-- entregas, estados, plantillas o sesiones del widget): en ese caso, restaurar el pg_dump previo.
-- Restaura el estado original de las cuentas del seed desde channel.phase8_relabel_backup.
-- =====================================================================================================
BEGIN;

DO $$
DECLARE
    n BIGINT;
BEGIN
    SELECT (SELECT count(*) FROM channel.outbound_deliveries) + (SELECT count(*) FROM channel.delivery_status_events)
         + (SELECT count(*) FROM channel.message_templates) + (SELECT count(*) FROM channel.webchat_sessions)
         + (SELECT count(*) FROM channel.channel_accounts WHERE data_origin = 'OPERATIONAL')
      INTO n;
    IF n > 0 THEN
        RAISE EXCEPTION 'Reversión rechazada: hay % registros creados con la Fase 8 (cuentas operativas, entregas, estados, plantillas o sesiones). Restaure el respaldo.', n;
    END IF;
END
$$;

DROP FUNCTION IF EXISTS channel.email_poll_accounts();
DROP FUNCTION IF EXISTS channel.delivery_pending_tenants();
DROP FUNCTION IF EXISTS channel.resolve_webchat_session(TEXT);
DROP FUNCTION IF EXISTS channel.take_send_slot(UUID, UUID, INTEGER, INTEGER);
DROP TABLE IF EXISTS channel.webchat_sessions;
DROP TABLE IF EXISTS channel.rate_limit_windows;
DROP TABLE IF EXISTS channel.message_templates;
DROP TABLE IF EXISTS channel.delivery_status_events;
DROP TABLE IF EXISTS channel.outbound_deliveries;

-- Función de resolución original (script 20)
DROP FUNCTION IF EXISTS channel.resolve_webhook_account(UUID);
CREATE FUNCTION channel.resolve_webhook_account(p_channel_account_id UUID)
RETURNS TABLE (tenant_id UUID, channel_type TEXT, provider TEXT, webhook_secret_ref TEXT, status TEXT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT ca.tenant_id, ca.channel_type::text, ca.provider, ca.webhook_secret_ref, ca.status
    FROM channel.channel_accounts ca
    WHERE ca.id = p_channel_account_id;
$$;
REVOKE ALL ON FUNCTION channel.resolve_webhook_account(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION channel.resolve_webhook_account(UUID) TO omnicontact_app;

ALTER TABLE channel.channel_account_secrets_refs DROP CONSTRAINT IF EXISTS channel_account_secrets_refs_secret_purpose_check;
ALTER TABLE channel.channel_account_secrets_refs ADD CONSTRAINT channel_account_secrets_refs_secret_purpose_check
    CHECK (secret_purpose IN ('API_TOKEN', 'WEBHOOK_SIGNING', 'OAUTH_REFRESH', 'SIP_CREDENTIAL', 'SMTP_AUTH', 'TLS_CERT'));

ALTER TABLE channel.channel_accounts
    DROP CONSTRAINT IF EXISTS ck_chacc_adapter_required,
    DROP CONSTRAINT IF EXISTS ck_chacc_seed_blocked,
    DROP CONSTRAINT IF EXISTS ck_chacc_environment,
    DROP CONSTRAINT IF EXISTS ck_chacc_adapter_kind,
    DROP CONSTRAINT IF EXISTS ck_chacc_integration_mode,
    DROP CONSTRAINT IF EXISTS ck_chacc_data_origin;

UPDATE channel.channel_accounts ca
   SET status = b.original->>'status', provider = b.original->>'provider'
  FROM channel.phase8_relabel_backup b
 WHERE b.row_id = ca.id;

ALTER TABLE channel.channel_accounts
    DROP COLUMN IF EXISTS notes,
    DROP COLUMN IF EXISTS environment,
    DROP COLUMN IF EXISTS adapter_kind,
    DROP COLUMN IF EXISTS integration_mode,
    DROP COLUMN IF EXISTS data_origin;

DROP TABLE IF EXISTS channel.phase8_relabel_backup;

COMMIT;
