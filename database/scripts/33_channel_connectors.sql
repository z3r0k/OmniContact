-- =====================================================================================================
-- Script 33 — Fase 8: conectores omnicanal (contrato canónico, entregas salientes, consentimiento)
-- -----------------------------------------------------------------------------------------------------
--  1. Re-etiquetado del seed: ninguna cuenta de canal del seed tiene proveedor, credencial ni adaptador
--     reales. Quedan SEED_DEMO / BLOQUEADO_POR_DECISIÓN / DISCONNECTED (valores originales respaldados).
--  2. Cuentas: modo de integración, adaptador y origen del dato. Solo LOCAL_SANDBOX y PROVIDER_SANDBOX
--     en esta fase; PRODUCTION exige autorización expresa (la API lo rechaza).
--  3. Referencias de secretos con propósitos nuevos (APP_SECRET, VERIFY_TOKEN, IMAP_AUTH, WIDGET_SIGNING).
--  4. Resolución pública de cuenta para webhooks con adaptador y modo (SECURITY DEFINER).
--  5. Entregas salientes (una por mensaje), historial de estados del proveedor, plantillas, ventanas de
--     rate limit compartidas entre réplicas y sesiones del widget de chat web.
-- Idempotente. Reversión: 33_channel_connectors.down.sql (se niega si ya hay datos de la fase).
-- =====================================================================================================
BEGIN;

DO $$
BEGIN
    IF to_regclass('channel.channel_accounts') IS NULL OR to_regclass('conversation.messages') IS NULL THEN
        RAISE EXCEPTION 'El script 33 requiere los esquemas channel y conversation';
    END IF;
END
$$;

-- 0. Respaldo de los valores re-etiquetados ---------------------------------------------------------
CREATE TABLE IF NOT EXISTS channel.phase8_relabel_backup (
    row_id      UUID PRIMARY KEY,
    tenant_id   UUID NOT NULL,
    original    JSONB NOT NULL,
    saved_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
REVOKE ALL ON channel.phase8_relabel_backup FROM PUBLIC;
ALTER TABLE channel.phase8_relabel_backup ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel.phase8_relabel_backup FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_channel_phase8_relabel_backup ON channel.phase8_relabel_backup;
CREATE POLICY tenant_isolation_channel_phase8_relabel_backup ON channel.phase8_relabel_backup FOR ALL
    USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());

-- 1–2. Cuentas de canal ---------------------------------------------------------------------------
ALTER TABLE channel.channel_accounts
    ADD COLUMN IF NOT EXISTS data_origin TEXT NOT NULL DEFAULT 'OPERATIONAL',
    ADD COLUMN IF NOT EXISTS integration_mode TEXT NOT NULL DEFAULT 'BLOCKED_BY_DECISION',
    ADD COLUMN IF NOT EXISTS adapter_kind TEXT NOT NULL DEFAULT 'NONE',
    ADD COLUMN IF NOT EXISTS environment TEXT NOT NULL DEFAULT 'development',
    ADD COLUMN IF NOT EXISTS notes TEXT;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_chacc_integration_mode') THEN
        INSERT INTO channel.phase8_relabel_backup (row_id, tenant_id, original)
        SELECT id, tenant_id, jsonb_build_object('status', status, 'provider', provider, 'notes', NULL)
          FROM channel.channel_accounts
        ON CONFLICT DO NOTHING;

        UPDATE channel.channel_accounts
           SET data_origin = 'SEED_DEMO', integration_mode = 'BLOCKED_BY_DECISION', adapter_kind = 'NONE',
               status = 'DISCONNECTED',
               notes = 'Seed de demostración: sin proveedor, credencial ni adaptador verificables (Fase 8). '
                       || 'Estado original en channel.phase8_relabel_backup.';

        ALTER TABLE channel.channel_accounts
            ADD CONSTRAINT ck_chacc_data_origin CHECK (data_origin IN ('OPERATIONAL', 'SEED_DEMO')),
            ADD CONSTRAINT ck_chacc_integration_mode CHECK (integration_mode IN
                ('BLOCKED_BY_DECISION', 'LOCAL_SANDBOX', 'PROVIDER_SANDBOX', 'PRODUCTION')),
            ADD CONSTRAINT ck_chacc_adapter_kind CHECK (adapter_kind IN
                ('NONE', 'GENERIC_HMAC', 'OMNICONTACT_WEBCHAT', 'SMTP_IMAP', 'META_WHATSAPP_CLOUD')),
            ADD CONSTRAINT ck_chacc_environment CHECK (environment IN ('development', 'test', 'production')),
            -- Un dato del seed nunca puede figurar conectado
            ADD CONSTRAINT ck_chacc_seed_blocked CHECK (data_origin <> 'SEED_DEMO'
                OR (integration_mode = 'BLOCKED_BY_DECISION' AND status <> 'ACTIVE')),
            -- Sin adaptador no hay modo de integración activo
            ADD CONSTRAINT ck_chacc_adapter_required CHECK (integration_mode = 'BLOCKED_BY_DECISION' OR adapter_kind <> 'NONE');
    END IF;
END
$$;

COMMENT ON COLUMN channel.channel_accounts.integration_mode IS
    'Fase 8: BLOCKED_BY_DECISION (sin integrar), LOCAL_SANDBOX (servidor desechable local), PROVIDER_SANDBOX '
    '(sandbox del proveedor real), PRODUCTION (solo con autorización expresa).';

-- 3. Propósitos de secretos -----------------------------------------------------------------------
ALTER TABLE channel.channel_account_secrets_refs DROP CONSTRAINT IF EXISTS channel_account_secrets_refs_secret_purpose_check;
ALTER TABLE channel.channel_account_secrets_refs ADD CONSTRAINT channel_account_secrets_refs_secret_purpose_check
    CHECK (secret_purpose IN ('API_TOKEN', 'WEBHOOK_SIGNING', 'OAUTH_REFRESH', 'SIP_CREDENTIAL', 'SMTP_AUTH', 'TLS_CERT',
                              'APP_SECRET', 'VERIFY_TOKEN', 'IMAP_AUTH', 'WIDGET_SIGNING'));

-- 4. Resolución pública de la cuenta (webhook y widget) ------------------------------------------
DROP FUNCTION IF EXISTS channel.resolve_webhook_account(UUID);
CREATE FUNCTION channel.resolve_webhook_account(p_channel_account_id UUID)
RETURNS TABLE (tenant_id UUID, channel_type TEXT, provider TEXT, webhook_secret_ref TEXT, status TEXT,
               adapter_kind TEXT, integration_mode TEXT, data_origin TEXT, config JSONB)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT ca.tenant_id, ca.channel_type::text, ca.provider, ca.webhook_secret_ref, ca.status,
           ca.adapter_kind, ca.integration_mode, ca.data_origin, ca.config
    FROM channel.channel_accounts ca
    WHERE ca.id = p_channel_account_id;
$$;
REVOKE ALL ON FUNCTION channel.resolve_webhook_account(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION channel.resolve_webhook_account(UUID) TO omnicontact_app;

-- 5a. Entregas salientes: una por mensaje OUTBOUND con destino externo ------------------------------
CREATE TABLE IF NOT EXISTS channel.outbound_deliveries (
    tenant_id           UUID NOT NULL REFERENCES platform.tenants(id) ON DELETE RESTRICT,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    message_id          UUID NOT NULL,
    message_created_at  TIMESTAMPTZ NOT NULL,
    conversation_id     UUID NOT NULL,
    channel_account_id  UUID NOT NULL,
    adapter_kind        TEXT NOT NULL,
    recipient_ref       TEXT NOT NULL,
    status              TEXT NOT NULL DEFAULT 'QUEUED',
    block_reason        TEXT,
    attempts            SMALLINT NOT NULL DEFAULT 0,
    max_attempts        SMALLINT NOT NULL DEFAULT 6,
    next_attempt_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    locked_until        TIMESTAMPTZ,
    idempotency_key     TEXT NOT NULL,
    provider_message_id TEXT,
    last_error_code     TEXT,
    last_error_message  TEXT,
    status_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    correlation_id      TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, message_id),
    UNIQUE (tenant_id, idempotency_key),
    FOREIGN KEY (tenant_id, message_id, message_created_at) REFERENCES conversation.messages(tenant_id, id, created_at) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations(tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, channel_account_id) REFERENCES channel.channel_accounts(tenant_id, id) ON DELETE RESTRICT,
    CONSTRAINT ck_outdel_status CHECK (status IN
        ('QUEUED', 'SENDING', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'BLOCKED', 'DLQ', 'UNCONFIRMED')),
    CONSTRAINT ck_outdel_blocked_reason CHECK (status <> 'BLOCKED' OR block_reason IS NOT NULL),
    CONSTRAINT ck_outdel_attempts CHECK (attempts >= 0 AND max_attempts BETWEEN 1 AND 20)
);
CREATE INDEX IF NOT EXISTS ix_outdel_due ON channel.outbound_deliveries (next_attempt_at)
    WHERE status IN ('QUEUED', 'SENDING');
CREATE INDEX IF NOT EXISTS ix_outdel_provider_msg ON channel.outbound_deliveries (tenant_id, channel_account_id, provider_message_id)
    WHERE provider_message_id IS NOT NULL;

-- 5b. Historial de estados reportados por el proveedor (incluye los que llegan fuera de orden) --------
CREATE TABLE IF NOT EXISTS channel.delivery_status_events (
    tenant_id           UUID NOT NULL REFERENCES platform.tenants(id) ON DELETE RESTRICT,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    delivery_id         UUID,
    channel_account_id  UUID NOT NULL,
    provider_message_id TEXT NOT NULL,
    provider_event_id   TEXT NOT NULL,
    status              TEXT NOT NULL,
    provider_timestamp  TIMESTAMPTZ,
    error_code          TEXT,
    error_title         TEXT,
    applied             BOOLEAN NOT NULL,
    ignored_reason      TEXT,
    correlation_id      TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, channel_account_id, provider_event_id),
    FOREIGN KEY (tenant_id, delivery_id) REFERENCES channel.outbound_deliveries(tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, channel_account_id) REFERENCES channel.channel_accounts(tenant_id, id) ON DELETE RESTRICT,
    CONSTRAINT ck_dse_status CHECK (status IN ('SENT', 'DELIVERED', 'READ', 'FAILED'))
);

-- 5c. Plantillas (WhatsApp fuera de ventana de 24 h; correo con plantilla aprobada) -------------------
CREATE TABLE IF NOT EXISTS channel.message_templates (
    tenant_id           UUID NOT NULL REFERENCES platform.tenants(id) ON DELETE RESTRICT,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    channel_account_id  UUID NOT NULL,
    template_name       TEXT NOT NULL,
    language_code       TEXT NOT NULL,
    category            TEXT NOT NULL,
    provider_status     TEXT NOT NULL,
    body_preview        TEXT,
    parameter_count     SMALLINT NOT NULL DEFAULT 0,
    source              TEXT NOT NULL,
    synced_at           TIMESTAMPTZ,
    created_by          UUID,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, channel_account_id, template_name, language_code),
    FOREIGN KEY (tenant_id, channel_account_id) REFERENCES channel.channel_accounts(tenant_id, id) ON DELETE RESTRICT,
    CONSTRAINT ck_tpl_category CHECK (category IN ('UTILITY', 'MARKETING', 'AUTHENTICATION', 'SERVICE')),
    CONSTRAINT ck_tpl_status CHECK (provider_status IN ('APPROVED', 'PENDING', 'REJECTED', 'PAUSED', 'DISABLED')),
    -- El estado APROBADO lo da el proveedor (sincronización), no una persona de la organización
    CONSTRAINT ck_tpl_source CHECK (source IN ('PROVIDER_SYNC', 'MANUAL_DRAFT')),
    CONSTRAINT ck_tpl_manual_not_approved CHECK (source = 'PROVIDER_SYNC' OR provider_status <> 'APPROVED')
);

-- 5d. Rate limit por cuenta en la base (compartido entre réplicas; ventanas de un segundo y un minuto) -
CREATE TABLE IF NOT EXISTS channel.rate_limit_windows (
    tenant_id           UUID NOT NULL,
    channel_account_id  UUID NOT NULL,
    window_kind         TEXT NOT NULL,
    window_start        TIMESTAMPTZ NOT NULL,
    used                INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (tenant_id, channel_account_id, window_kind, window_start),
    FOREIGN KEY (tenant_id, channel_account_id) REFERENCES channel.channel_accounts(tenant_id, id) ON DELETE CASCADE,
    CONSTRAINT ck_rlw_kind CHECK (window_kind IN ('SECOND', 'MINUTE'))
);

/** Toma un cupo de envío; devuelve false si la ventana está llena (backpressure: reintentar después). */
CREATE OR REPLACE FUNCTION channel.take_send_slot(p_tenant UUID, p_account UUID, p_per_second INTEGER, p_per_minute INTEGER)
RETURNS BOOLEAN
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
    -- Un solo instante para toda la función: incremento y devolución tocan la MISMA ventana
    v_now TIMESTAMPTZ := clock_timestamp();
    v_sec_start TIMESTAMPTZ;
    v_min_start TIMESTAMPTZ;
    v_sec INTEGER;
    v_min INTEGER;
BEGIN
    v_sec_start := date_trunc('second', v_now);
    v_min_start := date_trunc('minute', v_now);
    INSERT INTO channel.rate_limit_windows AS w (tenant_id, channel_account_id, window_kind, window_start, used)
    VALUES (p_tenant, p_account, 'SECOND', v_sec_start, 1)
    ON CONFLICT (tenant_id, channel_account_id, window_kind, window_start) DO UPDATE SET used = w.used + 1
    RETURNING used INTO v_sec;
    INSERT INTO channel.rate_limit_windows AS w (tenant_id, channel_account_id, window_kind, window_start, used)
    VALUES (p_tenant, p_account, 'MINUTE', v_min_start, 1)
    ON CONFLICT (tenant_id, channel_account_id, window_kind, window_start) DO UPDATE SET used = w.used + 1
    RETURNING used INTO v_min;
    IF v_sec > p_per_second OR v_min > p_per_minute THEN
        -- Devuelve el cupo: el intento no ocurrió
        UPDATE channel.rate_limit_windows SET used = used - 1
         WHERE tenant_id = p_tenant AND channel_account_id = p_account
           AND ((window_kind = 'SECOND' AND window_start = v_sec_start)
             OR (window_kind = 'MINUTE' AND window_start = v_min_start));
        RETURN false;
    END IF;
    DELETE FROM channel.rate_limit_windows
     WHERE tenant_id = p_tenant AND channel_account_id = p_account AND window_start < v_now - interval '10 minutes';
    RETURN true;
END;
$$;

-- 5e. Sesiones del widget de chat web -----------------------------------------------------------------
CREATE TABLE IF NOT EXISTS channel.webchat_sessions (
    tenant_id           UUID NOT NULL REFERENCES platform.tenants(id) ON DELETE RESTRICT,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    channel_account_id  UUID NOT NULL,
    token_hash          TEXT NOT NULL,
    visitor_ref         TEXT NOT NULL,
    origin              TEXT NOT NULL,
    contact_id          UUID,
    conversation_id     UUID,
    ai_notice_accepted_at TIMESTAMPTZ,
    data_consent_at     TIMESTAMPTZ,
    locale              TEXT,
    expires_at          TIMESTAMPTZ NOT NULL,
    revoked_at          TIMESTAMPTZ,
    last_seen_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (token_hash),
    FOREIGN KEY (tenant_id, channel_account_id) REFERENCES channel.channel_accounts(tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, contact_id) REFERENCES crm.contacts(tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, conversation_id) REFERENCES conversation.conversations(tenant_id, id) ON DELETE SET NULL,
    CONSTRAINT ck_wcs_expiry CHECK (expires_at > created_at)
);

/** El widget es público: resuelve la sesión por el hash del token sin conocer el tenant (SECURITY DEFINER). */
CREATE OR REPLACE FUNCTION channel.resolve_webchat_session(p_token_hash TEXT)
RETURNS TABLE (tenant_id UUID, session_id UUID, channel_account_id UUID, conversation_id UUID, contact_id UUID,
               visitor_ref TEXT, origin TEXT, ai_notice_accepted_at TIMESTAMPTZ, data_consent_at TIMESTAMPTZ, active BOOLEAN)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT s.tenant_id, s.id, s.channel_account_id, s.conversation_id, s.contact_id, s.visitor_ref, s.origin,
           s.ai_notice_accepted_at, s.data_consent_at,
           (s.revoked_at IS NULL AND s.expires_at > now() AND ca.status = 'ACTIVE' AND ca.integration_mode <> 'BLOCKED_BY_DECISION')
    FROM channel.webchat_sessions s
    JOIN channel.channel_accounts ca ON ca.tenant_id = s.tenant_id AND ca.id = s.channel_account_id
    WHERE s.token_hash = p_token_hash;
$$;
REVOKE ALL ON FUNCTION channel.resolve_webchat_session(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION channel.resolve_webchat_session(TEXT) TO omnicontact_app;

-- 5f. Descubrimiento acotado para el worker (sin contexto de tenant: solo identificadores) ------------
CREATE OR REPLACE FUNCTION channel.delivery_pending_tenants()
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
    SELECT DISTINCT d.tenant_id FROM channel.outbound_deliveries d
     WHERE (d.status = 'QUEUED' AND d.next_attempt_at <= now())
        OR (d.status = 'SENDING' AND d.locked_until < now());
$$;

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
REVOKE ALL ON FUNCTION channel.delivery_pending_tenants(), channel.email_poll_accounts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION channel.delivery_pending_tenants(), channel.email_poll_accounts() TO omnicontact_worker;

-- 6. RLS y privilegios ----------------------------------------------------------------------------
DO $$
DECLARE
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['outbound_deliveries', 'delivery_status_events', 'message_templates', 'rate_limit_windows', 'webchat_sessions']
    LOOP
        EXECUTE format('ALTER TABLE channel.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE channel.%I FORCE ROW LEVEL SECURITY', t);
        EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_channel_%s ON channel.%I', t, t);
        EXECUTE format('CREATE POLICY tenant_isolation_channel_%s ON channel.%I FOR ALL '
                       'USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id())', t, t);
        EXECUTE format('REVOKE ALL ON channel.%I FROM PUBLIC', t);
    END LOOP;
END
$$;
GRANT SELECT, INSERT, UPDATE ON channel.outbound_deliveries, channel.delivery_status_events, channel.webchat_sessions,
    channel.message_templates TO omnicontact_app, omnicontact_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON channel.rate_limit_windows TO omnicontact_app, omnicontact_worker;
GRANT SELECT ON channel.outbound_deliveries, channel.delivery_status_events TO omnicontact_analytics_ro;
GRANT EXECUTE ON FUNCTION channel.take_send_slot(UUID, UUID, INTEGER, INTEGER) TO omnicontact_app, omnicontact_worker;
-- Historiales: sin borrado desde la aplicación
REVOKE DELETE ON channel.outbound_deliveries, channel.delivery_status_events FROM omnicontact_app, omnicontact_worker;

COMMIT;
