-- =====================================================================================================
-- Script 34 — Fase 8 (ampliación): adaptador BREVO_API (correo saliente por la API transaccional de Brevo)
-- -----------------------------------------------------------------------------------------------------
--  1. Nuevo valor BREVO_API en ck_chacc_adapter_kind.
--  2. El sondeo IMAP incluye cuentas BREVO_API activas que configuren un buzón de entrada (config.imap).
-- No crea cuentas, proveedores ni credenciales. Idempotente.
-- Reversión: 34_channel_brevo_api.down.sql (se niega si existen cuentas o entregas BREVO_API).
-- =====================================================================================================
BEGIN;

DO $$
BEGIN
    IF to_regprocedure('channel.email_poll_accounts()') IS NULL THEN
        RAISE EXCEPTION 'El script 34 requiere el script 33 (conectores de canal)';
    END IF;
END
$$;

ALTER TABLE channel.channel_accounts DROP CONSTRAINT IF EXISTS ck_chacc_adapter_kind;
ALTER TABLE channel.channel_accounts ADD CONSTRAINT ck_chacc_adapter_kind CHECK (adapter_kind IN
    ('NONE', 'GENERIC_HMAC', 'OMNICONTACT_WEBCHAT', 'SMTP_IMAP', 'META_WHATSAPP_CLOUD', 'BREVO_API'));

CREATE OR REPLACE FUNCTION channel.email_poll_accounts()
RETURNS TABLE (tenant_id UUID, channel_account_id UUID)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
    SELECT ca.tenant_id, ca.id FROM channel.channel_accounts ca
     WHERE ca.status = 'ACTIVE' AND ca.integration_mode <> 'BLOCKED_BY_DECISION'
       AND (ca.adapter_kind = 'SMTP_IMAP' OR (ca.adapter_kind = 'BREVO_API' AND ca.config ? 'imap'));
$$;
REVOKE ALL ON FUNCTION channel.email_poll_accounts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION channel.email_poll_accounts() TO omnicontact_worker;

COMMIT;
