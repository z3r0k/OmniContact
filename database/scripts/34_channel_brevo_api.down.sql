-- =====================================================================================================
-- Reversión del script 34. Se niega si existen cuentas o entregas BREVO_API (restaurar el pg_dump previo).
-- =====================================================================================================
BEGIN;

DO $$
DECLARE
    n BIGINT;
BEGIN
    SELECT (SELECT count(*) FROM channel.channel_accounts WHERE adapter_kind = 'BREVO_API')
         + (SELECT count(*) FROM channel.outbound_deliveries WHERE adapter_kind = 'BREVO_API')
      INTO n;
    IF n > 0 THEN
        RAISE EXCEPTION 'Reversión rechazada: hay % cuentas o entregas BREVO_API. Restaure el respaldo.', n;
    END IF;
END
$$;

ALTER TABLE channel.channel_accounts DROP CONSTRAINT IF EXISTS ck_chacc_adapter_kind;
ALTER TABLE channel.channel_accounts ADD CONSTRAINT ck_chacc_adapter_kind CHECK (adapter_kind IN
    ('NONE', 'GENERIC_HMAC', 'OMNICONTACT_WEBCHAT', 'SMTP_IMAP', 'META_WHATSAPP_CLOUD'));

CREATE OR REPLACE FUNCTION channel.email_poll_accounts()
RETURNS TABLE (tenant_id UUID, channel_account_id UUID)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
    SELECT ca.tenant_id, ca.id FROM channel.channel_accounts ca
     WHERE ca.adapter_kind = 'SMTP_IMAP' AND ca.status = 'ACTIVE' AND ca.integration_mode <> 'BLOCKED_BY_DECISION';
$$;
REVOKE ALL ON FUNCTION channel.email_poll_accounts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION channel.email_poll_accounts() TO omnicontact_worker;

COMMIT;
