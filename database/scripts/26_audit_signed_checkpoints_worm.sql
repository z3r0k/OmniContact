-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x
-- Script 26: auditoría verificable — hash v2, checkpoints firmados, exportación de
--            evidencias, retención y legal hold gobernados (Fase 3, GAP-M23-001 / R15)
--
-- Principios:
--   * No reescribe ningún evento de auditoría existente. Los eventos anteriores conservan
--     su hash v1; los nuevos usan v2, que cubre TODOS los campos del evento.
--   * La firma NO ocurre en la base: el worker firma fuera de PostgreSQL (clave fuera de la
--     base, del repositorio y de los logs). Aquí solo se valida la forma del checkpoint y que
--     coincida con los eventos reales; la firma la verifica el verificador independiente con
--     la clave pública distribuida fuera de la base.
--   * La API y el worker dejan de poder modificar la cabeza de la cadena y de borrar legal
--     holds, políticas de retención, trabajos de borrado y exportaciones.
--   * Lo que el seed sembró como «checkpoints firmados» y «exportaciones WORM» (sin firma,
--     con rutas inexistentes) NO se borra: queda marcado LEGACY_UNSIGNED / LEGACY_UNVERIFIED.
--     Las políticas de retención existentes quedan SYNTHETIC_PENDING_LEGAL.
--   * Idempotente y atómico. Reversión: 26_audit_signed_checkpoints_worm.down.sql
-- ============================================================================

BEGIN;

-- 0. Precondición: pgcrypto en public (lo usa la cadena v1 desde el script 15) ---------
DO $$
BEGIN
    IF to_regprocedure('public.digest(text, text)') IS NULL THEN
        RAISE EXCEPTION 'Script 26: se requiere pgcrypto (public.digest)';
    END IF;
END
$$;

-- 1. Hash v2: cubre todos los campos ----------------------------------------------------
-- Las filas existentes quedan en v1 por el valor por defecto de la columna nueva (sin UPDATE:
-- el trigger de inmutabilidad no se dispara). Las nuevas reciben v2 desde el trigger.
ALTER TABLE audit.audit_events ADD COLUMN IF NOT EXISTS hash_version SMALLINT NOT NULL DEFAULT 1;
ALTER TABLE audit.audit_events ALTER COLUMN hash_version SET DEFAULT 2;
ALTER TABLE audit.audit_events DROP CONSTRAINT IF EXISTS audit_events_hash_version_check;
ALTER TABLE audit.audit_events ADD CONSTRAINT audit_events_hash_version_check CHECK (hash_version IN (1, 2));
COMMENT ON COLUMN audit.audit_events.hash_version IS
    'Fase 3: 1 = hash original (no cubre reason, ip, user_agent, correlation_id, trace_id, clasificación ni created_at); 2 = cubre todos los campos. Formato en docs/contracts/auditoria-checkpoints.md';

-- Campo canónico con prefijo de longitud en bytes UTF-8 (sin ambigüedad de separadores); NULL = '~'
CREATE OR REPLACE FUNCTION audit.canonical_field(p_value TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog
AS $$
    SELECT CASE WHEN p_value IS NULL THEN '~' ELSE octet_length(p_value)::text || ':' || p_value END;
$$;

CREATE OR REPLACE FUNCTION audit.format_utc_micros(p_ts TIMESTAMPTZ)
RETURNS TEXT
LANGUAGE sql
STABLE
PARALLEL SAFE
SET search_path = pg_catalog
AS $$
    SELECT to_char(p_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
$$;

-- v1: fórmula original del script 15 (se conserva para verificar los eventos existentes)
CREATE OR REPLACE FUNCTION audit.event_canonical_v1(r audit.audit_events)
RETURNS TEXT
LANGUAGE sql
STABLE
SET search_path = pg_catalog
AS $$
    SELECT concat_ws('|',
        r.tenant_id::text, r.id::text, r.chain_sequence_no::text, r.actor_type,
        COALESCE(r.actor_id::text, ''), r.action, r.resource_type, r.resource_id,
        COALESCE(r.before_redacted::text, ''), COALESCE(r.after_redacted::text, ''),
        audit.format_utc_micros(r.occurred_at), r.prev_event_hash);
$$;

-- v2: los 20 campos en orden fijo. El verificador independiente (apps/api/src/audit/canonical.ts)
-- reproduce este formato sin usar funciones de la base.
CREATE OR REPLACE FUNCTION audit.event_canonical_v2(r audit.audit_events)
RETURNS TEXT
LANGUAGE sql
STABLE
SET search_path = pg_catalog
AS $$
    SELECT 'OCA2|'
        || audit.canonical_field(r.tenant_id::text)
        || audit.canonical_field(r.id::text)
        || audit.canonical_field(r.chain_sequence_no::text)
        || audit.canonical_field(r.actor_type)
        || audit.canonical_field(r.actor_id::text)
        || audit.canonical_field(r.action)
        || audit.canonical_field(r.resource_type)
        || audit.canonical_field(r.resource_id)
        || audit.canonical_field(r.before_redacted::text)
        || audit.canonical_field(r.after_redacted::text)
        || audit.canonical_field(r.reason)
        || audit.canonical_field(r.ip_address::text)
        || audit.canonical_field(r.user_agent)
        || audit.canonical_field(r.correlation_id)
        || audit.canonical_field(r.trace_id)
        || audit.canonical_field(r.data_classification::text)
        || audit.canonical_field(audit.format_utc_micros(r.occurred_at))
        || audit.canonical_field(audit.format_utc_micros(r.created_at))
        || audit.canonical_field(r.prev_event_hash)
        || audit.canonical_field(r.hash_version::text);
$$;

CREATE OR REPLACE FUNCTION audit.event_hash_of(r audit.audit_events)
RETURNS TEXT
LANGUAGE sql
STABLE
SET search_path = pg_catalog
AS $$
    SELECT encode(public.digest(
        CASE r.hash_version WHEN 1 THEN audit.event_canonical_v1(r) ELSE audit.event_canonical_v2(r) END,
        'sha256'), 'hex');
$$;

-- 2. Trigger de la cadena: SECURITY DEFINER --------------------------------------------
-- Antes corría con los permisos de quien insertaba, por eso la API y el worker necesitaban
-- UPDATE sobre la cabeza de la cadena (y podían bifurcarla). Ahora solo el trigger la mueve.
CREATE OR REPLACE FUNCTION audit.compute_audit_event_hash()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_last_seq  BIGINT;
    v_prev_hash TEXT;
BEGIN
    INSERT INTO audit.tenant_hash_chain_heads (tenant_id, last_sequence_no, last_event_hash)
    VALUES (NEW.tenant_id, 0, 'GENESIS')
    ON CONFLICT (tenant_id) DO NOTHING;

    SELECT last_sequence_no, last_event_hash
      INTO v_last_seq, v_prev_hash
      FROM audit.tenant_hash_chain_heads
     WHERE tenant_id = NEW.tenant_id
       FOR UPDATE;

    NEW.chain_sequence_no := v_last_seq + 1;
    NEW.prev_event_hash   := v_prev_hash;
    NEW.occurred_at       := COALESCE(NEW.occurred_at, now());
    NEW.created_at        := COALESCE(NEW.created_at, NEW.occurred_at);
    NEW.hash_version      := 2;
    NEW.event_hash        := audit.event_hash_of(NEW);

    UPDATE audit.tenant_hash_chain_heads
       SET last_sequence_no = NEW.chain_sequence_no,
           last_event_hash  = NEW.event_hash,
           updated_at       = now()
     WHERE tenant_id = NEW.tenant_id;

    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION audit.compute_audit_event_hash() FROM PUBLIC;

-- 3. Verificación en la base: v1 + v2, huecos de secuencia y cola truncada ------------
CREATE OR REPLACE FUNCTION audit.verify_hash_chain(
    p_tenant_id UUID,
    p_from_seq  BIGINT DEFAULT 1,
    p_to_seq    BIGINT DEFAULT NULL
)
RETURNS TABLE (
    is_valid             BOOLEAN,
    checked_events       BIGINT,
    first_broken_seq     BIGINT,
    failure_detail       TEXT
)
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog
AS $$
DECLARE
    r               audit.audit_events%ROWTYPE;
    v_expected_prev TEXT := 'GENESIS';
    v_expected_seq  BIGINT := p_from_seq;
    v_recomputed    TEXT;
    v_count         BIGINT := 0;
    v_head          BIGINT;
BEGIN
    IF p_from_seq > 1 THEN
        SELECT ae.event_hash INTO v_expected_prev
          FROM audit.audit_events ae
         WHERE ae.tenant_id = p_tenant_id AND ae.chain_sequence_no = p_from_seq - 1
         LIMIT 1;
        IF v_expected_prev IS NULL THEN
            RETURN QUERY SELECT false, 0::bigint, p_from_seq, 'No existe el evento previo para enlazar la cadena'::text;
            RETURN;
        END IF;
    END IF;

    FOR r IN
        SELECT * FROM audit.audit_events ae
         WHERE ae.tenant_id = p_tenant_id
           AND ae.chain_sequence_no >= p_from_seq
           AND (p_to_seq IS NULL OR ae.chain_sequence_no <= p_to_seq)
         ORDER BY ae.chain_sequence_no ASC
    LOOP
        v_count := v_count + 1;
        IF r.chain_sequence_no <> v_expected_seq THEN
            RETURN QUERY SELECT false, v_count, v_expected_seq,
                format('Falta el evento %s de la secuencia (siguiente encontrado: %s)', v_expected_seq, r.chain_sequence_no);
            RETURN;
        END IF;
        IF r.prev_event_hash IS DISTINCT FROM v_expected_prev THEN
            RETURN QUERY SELECT false, v_count, r.chain_sequence_no,
                format('Ruptura de prev_event_hash en seq %s', r.chain_sequence_no);
            RETURN;
        END IF;
        v_recomputed := audit.event_hash_of(r);
        IF r.event_hash IS DISTINCT FROM v_recomputed THEN
            RETURN QUERY SELECT false, v_count, r.chain_sequence_no,
                format('Hash alterado en seq %s (v%s)', r.chain_sequence_no, r.hash_version);
            RETURN;
        END IF;
        v_expected_prev := r.event_hash;
        v_expected_seq  := v_expected_seq + 1;
    END LOOP;

    -- Cola truncada: la cabeza dice que hubo más eventos de los que quedan
    IF p_to_seq IS NULL THEN
        SELECT h.last_sequence_no INTO v_head FROM audit.tenant_hash_chain_heads h WHERE h.tenant_id = p_tenant_id;
        IF v_head IS NOT NULL AND v_head <> v_expected_seq - 1 THEN
            RETURN QUERY SELECT false, v_count, v_expected_seq,
                format('Faltan eventos al final de la cadena: la cabeza indica %s y el último presente es %s', v_head, v_expected_seq - 1);
            RETURN;
        END IF;
    END IF;

    RETURN QUERY SELECT true, v_count, NULL::bigint, 'Cadena criptográfica íntegra'::text;
END;
$$;

-- 4. Claves públicas de firma (solo información: el verificador NO confía en esta tabla) --
CREATE TABLE IF NOT EXISTS audit.signing_keys (
    key_id              TEXT PRIMARY KEY CHECK (key_id ~ '^[a-z0-9][a-z0-9._-]{2,80}$'),
    algorithm           TEXT NOT NULL CHECK (algorithm IN ('Ed25519', 'ECDSA_P256_SHA256')),
    public_key_pem      TEXT NOT NULL CHECK (public_key_pem LIKE '-----BEGIN PUBLIC KEY-----%'),
    public_key_sha256   TEXT NOT NULL CHECK (public_key_sha256 ~ '^[0-9a-f]{64}$'),
    key_custody         TEXT NOT NULL CHECK (key_custody IN ('DEV_LOCAL_FILE', 'KMS')),
    status              TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RETIRED', 'REVOKED')),
    registered_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    retired_at          TIMESTAMPTZ
);
COMMENT ON TABLE audit.signing_keys IS
    'Fase 3: claves PÚBLICAS de firma de checkpoints. Informativa: el verificador independiente usa su propio almacén de claves de confianza, porque quien controle la base podría registrar una clave propia.';

CREATE OR REPLACE FUNCTION audit.protect_signing_keys()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Las claves de firma no se eliminan: se retiran o revocan' USING ERRCODE = '42501';
    END IF;
    IF NEW.key_id <> OLD.key_id OR NEW.algorithm <> OLD.algorithm OR NEW.public_key_pem <> OLD.public_key_pem
       OR NEW.public_key_sha256 <> OLD.public_key_sha256 OR NEW.key_custody <> OLD.key_custody
       OR NEW.registered_at <> OLD.registered_at THEN
        RAISE EXCEPTION 'El material de una clave de firma es inmutable' USING ERRCODE = '42501';
    END IF;
    IF OLD.status <> 'ACTIVE' AND NEW.status <> OLD.status THEN
        RAISE EXCEPTION 'Una clave % no vuelve a otro estado', OLD.status USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_signing_keys_protect ON audit.signing_keys;
CREATE TRIGGER trg_signing_keys_protect BEFORE UPDATE OR DELETE ON audit.signing_keys
    FOR EACH ROW EXECUTE FUNCTION audit.protect_signing_keys();

REVOKE ALL ON audit.signing_keys FROM PUBLIC;
GRANT SELECT ON audit.signing_keys TO omnicontact_app, omnicontact_auditor_ro;
GRANT SELECT, INSERT ON audit.signing_keys TO omnicontact_worker;

-- 5. Checkpoints firmados -----------------------------------------------------------------
ALTER TABLE audit.audit_hash_checkpoints ADD COLUMN IF NOT EXISTS integrity_status TEXT NOT NULL DEFAULT 'LEGACY_UNSIGNED';
ALTER TABLE audit.audit_hash_checkpoints ALTER COLUMN integrity_status SET DEFAULT 'SIGNED';
ALTER TABLE audit.audit_hash_checkpoints ADD COLUMN IF NOT EXISTS checkpoint_version SMALLINT;
ALTER TABLE audit.audit_hash_checkpoints ADD COLUMN IF NOT EXISTS signature_algorithm TEXT;
ALTER TABLE audit.audit_hash_checkpoints ADD COLUMN IF NOT EXISTS signed_payload TEXT;
ALTER TABLE audit.audit_hash_checkpoints ADD COLUMN IF NOT EXISTS prev_checkpoint_hash TEXT;
ALTER TABLE audit.audit_hash_checkpoints ADD COLUMN IF NOT EXISTS storage_kind TEXT;
ALTER TABLE audit.audit_hash_checkpoints ADD COLUMN IF NOT EXISTS batch_object_uri TEXT;
ALTER TABLE audit.audit_hash_checkpoints ADD COLUMN IF NOT EXISTS batch_object_sha256 TEXT;

ALTER TABLE audit.audit_hash_checkpoints DROP CONSTRAINT IF EXISTS audit_hash_checkpoints_integrity_check;
ALTER TABLE audit.audit_hash_checkpoints ADD CONSTRAINT audit_hash_checkpoints_integrity_check CHECK (
    integrity_status = 'LEGACY_UNSIGNED'
    OR (
        integrity_status = 'SIGNED'
        AND checkpoint_version = 1
        AND signature_algorithm IN ('Ed25519', 'ECDSA_P256_SHA256')
        AND kms_signature IS NOT NULL AND signing_key_id IS NOT NULL AND signed_payload IS NOT NULL
        AND prev_checkpoint_hash IS NOT NULL
        AND storage_kind IN ('DEV_LOCAL_NOT_WORM', 'S3_OBJECT_LOCK')
        AND worm_storage_uri IS NOT NULL AND batch_object_uri IS NOT NULL
        AND batch_object_sha256 ~ '^[0-9a-f]{64}$'
    )
);
COMMENT ON COLUMN audit.audit_hash_checkpoints.integrity_status IS
    'SIGNED = firmado por el worker (Fase 3). LEGACY_UNSIGNED = fila sembrada antes de la Fase 3: sin firma y con rutas que no existen; no es evidencia.';
COMMENT ON COLUMN audit.audit_hash_checkpoints.worm_storage_uri IS
    'URI del objeto del checkpoint. El prefijo indica el almacenamiento: dev-local-not-worm:// NO es WORM.';

CREATE UNIQUE INDEX IF NOT EXISTS uq_audit_checkpoints_signed_to_seq
    ON audit.audit_hash_checkpoints (tenant_id, to_sequence_no) WHERE integrity_status = 'SIGNED';

-- Un checkpoint nuevo debe: estar firmado, continuar al anterior sin huecos, encadenarse a su
-- payload y coincidir con los eventos reales (cabeza, conteo y hash del lote).
CREATE OR REPLACE FUNCTION audit.validate_new_checkpoint()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    p           JSONB;
    v_prev      RECORD;
    v_prev_hash TEXT := 'GENESIS';
    v_from      BIGINT := 1;
    v_head      BIGINT;
    v_count     BIGINT;
    v_head_hash TEXT;
    v_batch     TEXT;
BEGIN
    IF NEW.integrity_status IS DISTINCT FROM 'SIGNED' THEN
        RAISE EXCEPTION 'Solo se registran checkpoints firmados (integrity_status = SIGNED)' USING ERRCODE = '23514';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('audit-checkpoint:' || NEW.tenant_id::text, 0));

    BEGIN
        p := NEW.signed_payload::jsonb;
    EXCEPTION WHEN others THEN
        RAISE EXCEPTION 'signed_payload no es JSON válido' USING ERRCODE = '22023';
    END;

    SELECT c.to_sequence_no, c.signed_payload INTO v_prev
      FROM audit.audit_hash_checkpoints c
     WHERE c.tenant_id = NEW.tenant_id AND c.integrity_status = 'SIGNED'
     ORDER BY c.to_sequence_no DESC
     LIMIT 1;
    IF FOUND THEN
        v_from := v_prev.to_sequence_no + 1;
        v_prev_hash := encode(public.digest(v_prev.signed_payload, 'sha256'), 'hex');
    END IF;

    IF NEW.from_sequence_no <> v_from THEN
        RAISE EXCEPTION 'El checkpoint debe empezar en la secuencia % (recibido %)', v_from, NEW.from_sequence_no USING ERRCODE = '23514';
    END IF;
    IF NEW.prev_checkpoint_hash <> v_prev_hash THEN
        RAISE EXCEPTION 'prev_checkpoint_hash no corresponde al checkpoint anterior' USING ERRCODE = '23514';
    END IF;

    SELECT h.last_sequence_no INTO v_head FROM audit.tenant_hash_chain_heads h WHERE h.tenant_id = NEW.tenant_id;
    IF v_head IS NULL OR NEW.to_sequence_no > v_head THEN
        RAISE EXCEPTION 'El checkpoint supera la cabeza de la cadena' USING ERRCODE = '23514';
    END IF;

    SELECT count(*),
           encode(public.digest(string_agg(e.event_hash, E'\n' ORDER BY e.chain_sequence_no), 'sha256'), 'hex'),
           (array_agg(e.event_hash ORDER BY e.chain_sequence_no DESC))[1]
      INTO v_count, v_batch, v_head_hash
      FROM audit.audit_events e
     WHERE e.tenant_id = NEW.tenant_id
       AND e.chain_sequence_no BETWEEN NEW.from_sequence_no AND NEW.to_sequence_no;

    IF v_count <> NEW.to_sequence_no - NEW.from_sequence_no + 1 OR v_count <> NEW.event_count THEN
        RAISE EXCEPTION 'El rango del checkpoint no coincide con los eventos presentes (% de %)',
            v_count, NEW.to_sequence_no - NEW.from_sequence_no + 1 USING ERRCODE = '23514';
    END IF;
    IF v_head_hash <> NEW.head_event_hash OR v_batch <> NEW.merkle_or_batch_hash THEN
        RAISE EXCEPTION 'El hash de cabeza o del lote no coincide con los eventos' USING ERRCODE = '23514';
    END IF;

    -- El payload firmado debe decir exactamente lo mismo que la fila
    IF p->>'type' IS DISTINCT FROM 'omnicontact.audit.checkpoint'
       OR (p->>'v')::int IS DISTINCT FROM NEW.checkpoint_version
       OR p->>'checkpointId' IS DISTINCT FROM NEW.id::text
       OR p->>'tenantId' IS DISTINCT FROM NEW.tenant_id::text
       OR (p->>'fromSeq')::bigint IS DISTINCT FROM NEW.from_sequence_no
       OR (p->>'toSeq')::bigint IS DISTINCT FROM NEW.to_sequence_no
       OR (p->>'eventCount')::bigint IS DISTINCT FROM NEW.event_count
       OR p->>'headEventHash' IS DISTINCT FROM NEW.head_event_hash
       OR p->>'batchHash' IS DISTINCT FROM NEW.merkle_or_batch_hash
       OR p->>'batchSha256' IS DISTINCT FROM NEW.batch_object_sha256
       OR p->>'prevCheckpointHash' IS DISTINCT FROM NEW.prev_checkpoint_hash
       OR p->>'keyId' IS DISTINCT FROM NEW.signing_key_id
       OR p->>'algorithm' IS DISTINCT FROM NEW.signature_algorithm
       OR p->>'storageKind' IS DISTINCT FROM NEW.storage_kind THEN
        RAISE EXCEPTION 'El payload firmado no coincide con las columnas del checkpoint' USING ERRCODE = '23514';
    END IF;

    NEW.created_at := now();
    NEW.verified_externally_at := NULL;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_audit_checkpoints_validate ON audit.audit_hash_checkpoints;
CREATE TRIGGER trg_audit_checkpoints_validate BEFORE INSERT ON audit.audit_hash_checkpoints
    FOR EACH ROW EXECUTE FUNCTION audit.validate_new_checkpoint();

-- 6. Exportaciones de evidencias -------------------------------------------------------------
ALTER TABLE audit.audit_export_jobs ALTER COLUMN requested_by_user_id DROP NOT NULL;
ALTER TABLE audit.audit_export_jobs ADD COLUMN IF NOT EXISTS integrity_status TEXT NOT NULL DEFAULT 'LEGACY_UNVERIFIED';
ALTER TABLE audit.audit_export_jobs ALTER COLUMN integrity_status SET DEFAULT 'PENDING';
ALTER TABLE audit.audit_export_jobs ADD COLUMN IF NOT EXISTS export_kind TEXT NOT NULL DEFAULT 'ON_DEMAND';
ALTER TABLE audit.audit_export_jobs ADD COLUMN IF NOT EXISTS reason TEXT;
ALTER TABLE audit.audit_export_jobs ADD COLUMN IF NOT EXISTS checkpoint_id UUID;
ALTER TABLE audit.audit_export_jobs ADD COLUMN IF NOT EXISTS from_sequence_no BIGINT;
ALTER TABLE audit.audit_export_jobs ADD COLUMN IF NOT EXISTS to_sequence_no BIGINT;
ALTER TABLE audit.audit_export_jobs ADD COLUMN IF NOT EXISTS storage_kind TEXT;
ALTER TABLE audit.audit_export_jobs ADD COLUMN IF NOT EXISTS manifest_uri TEXT;
ALTER TABLE audit.audit_export_jobs ADD COLUMN IF NOT EXISTS manifest_signature TEXT;
ALTER TABLE audit.audit_export_jobs ADD COLUMN IF NOT EXISTS signing_key_id TEXT;
ALTER TABLE audit.audit_export_jobs ADD COLUMN IF NOT EXISTS signature_algorithm TEXT;
ALTER TABLE audit.audit_export_jobs ADD COLUMN IF NOT EXISTS retention_mode TEXT;
ALTER TABLE audit.audit_export_jobs ADD COLUMN IF NOT EXISTS retain_until TIMESTAMPTZ;
ALTER TABLE audit.audit_export_jobs ADD COLUMN IF NOT EXISTS error_code TEXT;

ALTER TABLE audit.audit_export_jobs DROP CONSTRAINT IF EXISTS audit_export_jobs_export_format_check;
ALTER TABLE audit.audit_export_jobs ADD CONSTRAINT audit_export_jobs_export_format_check
    CHECK (export_format IN ('JSONL', 'JSONL_ZSTD', 'PARQUET', 'CSV_SIGNED'));
ALTER TABLE audit.audit_export_jobs DROP CONSTRAINT IF EXISTS audit_export_jobs_phase3_check;
ALTER TABLE audit.audit_export_jobs ADD CONSTRAINT audit_export_jobs_phase3_check CHECK (
    integrity_status IN ('LEGACY_UNVERIFIED', 'PENDING', 'SIGNED', 'FAILED')
    AND export_kind IN ('ON_DEMAND', 'CHECKPOINT_BATCH')
    AND (storage_kind IS NULL OR storage_kind IN ('DEV_LOCAL_NOT_WORM', 'S3_OBJECT_LOCK'))
    AND (retention_mode IS NULL OR retention_mode IN ('NONE_DEV', 'GOVERNANCE', 'COMPLIANCE'))
);
COMMENT ON COLUMN audit.audit_export_jobs.integrity_status IS
    'SIGNED = archivo con manifiesto firmado (Fase 3). LEGACY_UNVERIFIED = fila sembrada antes de la Fase 3: rutas y hashes ficticios.';

CREATE OR REPLACE FUNCTION audit.guard_export_job()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Las exportaciones de auditoría no se eliminan' USING ERRCODE = '42501';
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NEW.export_kind = 'ON_DEMAND' THEN
            IF NEW.status <> 'QUEUED' OR NEW.integrity_status <> 'PENDING' OR NEW.requested_by_user_id IS NULL
               OR NEW.reason IS NULL OR length(btrim(NEW.reason)) < 10 THEN
                RAISE EXCEPTION 'Una exportación bajo demanda nace QUEUED, con solicitante y motivo (mín. 10 caracteres)' USING ERRCODE = '23514';
            END IF;
        ELSE
            IF NEW.status <> 'COMPLETED' OR NEW.integrity_status <> 'SIGNED' OR NEW.checkpoint_id IS NULL
               OR NEW.destination_worm_uri IS NULL OR NEW.export_sha256 IS NULL OR NEW.manifest_uri IS NULL
               OR NEW.manifest_signature IS NULL OR NEW.storage_kind IS NULL THEN
                RAISE EXCEPTION 'Un lote de checkpoint se registra completo y firmado' USING ERRCODE = '23514';
            END IF;
        END IF;
        RETURN NEW;
    END IF;

    -- UPDATE
    IF OLD.status IN ('COMPLETED', 'FAILED') THEN
        RAISE EXCEPTION 'Una exportación % es inmutable', OLD.status USING ERRCODE = '42501';
    END IF;
    IF NEW.tenant_id <> OLD.tenant_id OR NEW.id <> OLD.id OR NEW.export_kind <> OLD.export_kind
       OR NEW.requested_by_user_id IS DISTINCT FROM OLD.requested_by_user_id
       OR NEW.filter_criteria <> OLD.filter_criteria OR NEW.from_timestamp <> OLD.from_timestamp
       OR NEW.to_timestamp <> OLD.to_timestamp OR NEW.export_format <> OLD.export_format
       OR NEW.reason IS DISTINCT FROM OLD.reason OR NEW.created_at <> OLD.created_at THEN
        RAISE EXCEPTION 'Los datos de la solicitud de exportación no se modifican' USING ERRCODE = '42501';
    END IF;
    IF NEW.status = 'COMPLETED' AND (NEW.integrity_status <> 'SIGNED' OR NEW.destination_worm_uri IS NULL
       OR NEW.export_sha256 IS NULL OR NEW.manifest_uri IS NULL OR NEW.manifest_signature IS NULL) THEN
        RAISE EXCEPTION 'Una exportación completada requiere archivo, hash y manifiesto firmado' USING ERRCODE = '23514';
    END IF;
    IF NEW.status = 'FAILED' AND (NEW.error_code IS NULL OR NEW.integrity_status <> 'FAILED') THEN
        RAISE EXCEPTION 'Una exportación fallida requiere error_code' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_audit_export_jobs_guard ON audit.audit_export_jobs;
CREATE TRIGGER trg_audit_export_jobs_guard BEFORE INSERT OR UPDATE OR DELETE ON audit.audit_export_jobs
    FOR EACH ROW EXECUTE FUNCTION audit.guard_export_job();

-- 7. Retención gobernada (no se inventan plazos: lo existente queda pendiente de legal) ---
ALTER TABLE audit.retention_policies ADD COLUMN IF NOT EXISTS approval_status TEXT NOT NULL DEFAULT 'SYNTHETIC_PENDING_LEGAL';
ALTER TABLE audit.retention_policies ALTER COLUMN approval_status SET DEFAULT 'DRAFT';
ALTER TABLE audit.retention_policies ADD COLUMN IF NOT EXISTS purpose TEXT;
ALTER TABLE audit.retention_policies ADD COLUMN IF NOT EXISTS contract_ref TEXT;
ALTER TABLE audit.retention_policies ADD COLUMN IF NOT EXISTS approval_reference TEXT;
ALTER TABLE audit.retention_policies ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
ALTER TABLE audit.retention_policies ADD COLUMN IF NOT EXISTS created_by_user_id UUID;
ALTER TABLE audit.retention_policies ADD COLUMN IF NOT EXISTS retired_at TIMESTAMPTZ;
ALTER TABLE audit.retention_policies DROP CONSTRAINT IF EXISTS retention_policies_approval_check;
ALTER TABLE audit.retention_policies ADD CONSTRAINT retention_policies_approval_check CHECK (
    approval_status IN ('DRAFT', 'APPROVED', 'RETIRED', 'SYNTHETIC_PENDING_LEGAL')
    AND (approval_status <> 'APPROVED' OR (
        approved_by_legal_user_id IS NOT NULL AND approved_at IS NOT NULL
        AND approval_reference IS NOT NULL AND purpose IS NOT NULL
    ))
);
COMMENT ON COLUMN audit.retention_policies.approval_status IS
    'SYNTHETIC_PENDING_LEGAL = política sembrada para desarrollo (plazo y base legal sin validar; approved_by_legal_user_id histórico no es una aprobación). Solo APPROVED habilita disposición.';

-- Una política vigente (aprobada o sintética) y un borrador por categoría y jurisdicción
ALTER TABLE audit.retention_policies DROP CONSTRAINT IF EXISTS retention_policies_tenant_id_data_category_jurisdiction_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_retention_policies_effective
    ON audit.retention_policies (tenant_id, data_category, jurisdiction)
    WHERE approval_status IN ('APPROVED', 'SYNTHETIC_PENDING_LEGAL');
CREATE UNIQUE INDEX IF NOT EXISTS uq_retention_policies_draft
    ON audit.retention_policies (tenant_id, data_category, jurisdiction)
    WHERE approval_status = 'DRAFT';

CREATE OR REPLACE FUNCTION audit.guard_retention_policy()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    v_actor UUID := platform.current_actor_id();
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Las políticas de retención no se eliminan: se retiran' USING ERRCODE = '42501';
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NEW.approval_status <> 'DRAFT' OR NEW.approved_by_legal_user_id IS NOT NULL OR NEW.approved_at IS NOT NULL THEN
            RAISE EXCEPTION 'Una política nueva nace en DRAFT, sin aprobación' USING ERRCODE = '23514';
        END IF;
        NEW.created_by_user_id := COALESCE(NEW.created_by_user_id, v_actor);
        IF NEW.created_by_user_id IS NULL THEN
            RAISE EXCEPTION 'Una política nueva requiere quien la propone' USING ERRCODE = '23514';
        END IF;
        NEW.is_active := false;
        RETURN NEW;
    END IF;

    -- UPDATE
    IF OLD.approval_status = 'RETIRED' THEN
        RAISE EXCEPTION 'Una política retirada es inmutable' USING ERRCODE = '42501';
    END IF;
    IF NEW.tenant_id <> OLD.tenant_id OR NEW.id <> OLD.id OR NEW.created_at <> OLD.created_at
       OR NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id THEN
        RAISE EXCEPTION 'Identidad de la política inmutable' USING ERRCODE = '42501';
    END IF;

    IF NEW.approval_status = 'RETIRED' THEN
        IF ROW(NEW.data_category, NEW.jurisdiction, NEW.retention_days, NEW.disposition_action, NEW.legal_basis,
               NEW.purpose, NEW.contract_ref, NEW.approval_reference, NEW.approved_by_legal_user_id, NEW.approved_at)
           IS DISTINCT FROM
           ROW(OLD.data_category, OLD.jurisdiction, OLD.retention_days, OLD.disposition_action, OLD.legal_basis,
               OLD.purpose, OLD.contract_ref, OLD.approval_reference, OLD.approved_by_legal_user_id, OLD.approved_at) THEN
            RAISE EXCEPTION 'Retirar una política no modifica su contenido' USING ERRCODE = '42501';
        END IF;
        NEW.is_active := false;
        NEW.retired_at := now();
    ELSIF OLD.approval_status IN ('APPROVED', 'SYNTHETIC_PENDING_LEGAL') THEN
        RAISE EXCEPTION 'Una política % solo puede retirarse (cree un borrador nuevo para cambiarla)', OLD.approval_status
            USING ERRCODE = '42501';
    ELSIF NEW.approval_status = 'APPROVED' THEN
        -- DRAFT -> APPROVED: cuatro ojos, quien aprueba es el actor de la sesión
        IF v_actor IS NULL OR NEW.approved_by_legal_user_id IS DISTINCT FROM v_actor THEN
            RAISE EXCEPTION 'La aprobación debe registrarla la persona que aprueba' USING ERRCODE = '42501';
        END IF;
        IF v_actor = OLD.created_by_user_id THEN
            RAISE EXCEPTION 'Quien propone una política no puede aprobarla' USING ERRCODE = '42501';
        END IF;
        IF NEW.approval_reference IS NULL OR length(btrim(NEW.approval_reference)) < 3 OR NEW.purpose IS NULL THEN
            RAISE EXCEPTION 'La aprobación requiere finalidad y referencia del concepto legal' USING ERRCODE = '23514';
        END IF;
        NEW.approved_at := now();
        NEW.is_active := true;
    ELSIF NEW.approval_status = 'DRAFT' THEN
        IF NEW.approved_by_legal_user_id IS NOT NULL OR NEW.approved_at IS NOT NULL THEN
            RAISE EXCEPTION 'Un borrador no lleva aprobación' USING ERRCODE = '23514';
        END IF;
        NEW.is_active := false;
    ELSE
        RAISE EXCEPTION 'Transición de política no permitida: % -> %', OLD.approval_status, NEW.approval_status USING ERRCODE = '23514';
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_retention_policies_guard ON audit.retention_policies;
CREATE TRIGGER trg_retention_policies_guard BEFORE INSERT OR UPDATE OR DELETE ON audit.retention_policies
    FOR EACH ROW EXECUTE FUNCTION audit.guard_retention_policy();

-- 8. Legal hold: no se borra; solo se libera, con quién y cuándo --------------------------
CREATE OR REPLACE FUNCTION audit.guard_legal_hold()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    v_actor UUID := platform.current_actor_id();
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Un legal hold no se elimina: se libera con motivo' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NOT NEW.is_active OR NEW.released_by_user_id IS NOT NULL OR NEW.released_at IS NOT NULL THEN
            RAISE EXCEPTION 'Un legal hold nace activo' USING ERRCODE = '23514';
        END IF;
        NEW.placed_at := now();
        RETURN NEW;
    END IF;
    -- UPDATE: solo liberar
    IF NOT (OLD.is_active AND NOT NEW.is_active) THEN
        RAISE EXCEPTION 'Un legal hold solo admite su liberación' USING ERRCODE = '42501';
    END IF;
    IF ROW(NEW.tenant_id, NEW.id, NEW.hold_code, NEW.scope_type, NEW.target_resource_id, NEW.data_category,
           NEW.legal_matter_ref, NEW.reason, NEW.placed_by_user_id, NEW.placed_at)
       IS DISTINCT FROM
       ROW(OLD.tenant_id, OLD.id, OLD.hold_code, OLD.scope_type, OLD.target_resource_id, OLD.data_category,
           OLD.legal_matter_ref, OLD.reason, OLD.placed_by_user_id, OLD.placed_at) THEN
        RAISE EXCEPTION 'Liberar un legal hold no modifica su contenido' USING ERRCODE = '42501';
    END IF;
    IF NEW.released_by_user_id IS NULL OR (v_actor IS NOT NULL AND NEW.released_by_user_id <> v_actor) THEN
        RAISE EXCEPTION 'La liberación debe registrar a la persona que la ejecuta' USING ERRCODE = '42501';
    END IF;
    NEW.released_at := now();
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_legal_holds_guard ON audit.legal_holds;
CREATE TRIGGER trg_legal_holds_guard BEFORE INSERT OR UPDATE OR DELETE ON audit.legal_holds
    FOR EACH ROW EXECUTE FUNCTION audit.guard_legal_hold();

-- 9. Disposición verificable: requiere política APROBADA (o solicitud del titular) y evidencia
ALTER TABLE audit.deletion_jobs ADD COLUMN IF NOT EXISTS evidence_status TEXT NOT NULL DEFAULT 'LEGACY_UNVERIFIED';
ALTER TABLE audit.deletion_jobs ALTER COLUMN evidence_status SET DEFAULT 'PENDING';
ALTER TABLE audit.deletion_jobs ADD COLUMN IF NOT EXISTS disposition_evidence_sha256 TEXT;
ALTER TABLE audit.deletion_jobs DROP CONSTRAINT IF EXISTS deletion_jobs_evidence_status_check;
ALTER TABLE audit.deletion_jobs ADD CONSTRAINT deletion_jobs_evidence_status_check
    CHECK (evidence_status IN ('LEGACY_UNVERIFIED', 'PENDING', 'RECORDED'));
COMMENT ON COLUMN audit.deletion_jobs.evidence_status IS
    'LEGACY_UNVERIFIED = trabajo sembrado antes de la Fase 3 (certificado ficticio). RECORDED = evidencia con hash.';

CREATE OR REPLACE FUNCTION audit.enforce_legal_hold_on_deletion()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    v_hold_id UUID;
    v_policy  TEXT;
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Los trabajos de borrado no se eliminan' USING ERRCODE = '42501';
    END IF;
    IF NEW.status IN ('IN_PROGRESS', 'COMPLETED') THEN
        SELECT lh.id INTO v_hold_id
          FROM audit.legal_holds lh
         WHERE lh.tenant_id = NEW.tenant_id
           AND lh.is_active = true
           AND (
               lh.scope_type = 'TENANT_WIDE'
               OR (lh.scope_type = 'DATA_CATEGORY' AND lh.data_category = NEW.data_category)
               OR (lh.target_resource_id IS NOT NULL AND lh.target_resource_id = NEW.target_resource_id)
           )
         LIMIT 1;
        IF v_hold_id IS NOT NULL THEN
            RAISE EXCEPTION 'Operación de borrado bloqueada por Legal Hold activo (legal_hold_id=%)', v_hold_id
                USING ERRCODE = 'P0001';
        END IF;

        -- Fase 3: sin solicitud del titular, solo una política APROBADA habilita la disposición
        IF NEW.dsr_id IS NULL THEN
            SELECT rp.approval_status INTO v_policy
              FROM audit.retention_policies rp
             WHERE rp.tenant_id = NEW.tenant_id AND rp.id = NEW.retention_policy_id;
            IF v_policy IS DISTINCT FROM 'APPROVED' THEN
                RAISE EXCEPTION 'La disposición requiere una política de retención APROBADA (estado: %)', COALESCE(v_policy, 'sin política')
                    USING ERRCODE = 'P0001';
            END IF;
        END IF;

        IF NEW.status = 'COMPLETED' THEN
            IF NEW.disposition_certificate_uri IS NULL OR NEW.disposition_evidence_sha256 IS NULL
               OR NEW.disposition_evidence_sha256 !~ '^[0-9a-f]{64}$' THEN
                RAISE EXCEPTION 'Un borrado completado requiere certificado de disposición y su hash' USING ERRCODE = '23514';
            END IF;
            NEW.evidence_status := 'RECORDED';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_deletion_jobs_legal_hold ON audit.deletion_jobs;
CREATE TRIGGER trg_deletion_jobs_legal_hold
    BEFORE INSERT OR UPDATE OF status OR DELETE ON audit.deletion_jobs
    FOR EACH ROW EXECUTE FUNCTION audit.enforce_legal_hold_on_deletion();

-- 10. Auditoría automática de cambios de gobierno (retención, legal hold, borrados) -------
-- Solo códigos e identificadores; el motivo llega por app.audit_reason (SET LOCAL de la API).
CREATE OR REPLACE FUNCTION audit.log_governance_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    v_actor  UUID := platform.current_actor_id();
    v_before JSONB;
    v_after  JSONB;
    v_action TEXT;
    v_reason TEXT := NULLIF(current_setting('app.audit_reason', true), '');
BEGIN
    IF TG_TABLE_NAME = 'retention_policies' THEN
        v_after := jsonb_build_object('dataCategory', NEW.data_category, 'jurisdiction', NEW.jurisdiction,
            'retentionDays', NEW.retention_days, 'dispositionAction', NEW.disposition_action,
            'approvalStatus', NEW.approval_status, 'approvalReference', NEW.approval_reference);
        IF TG_OP = 'UPDATE' THEN
            v_before := jsonb_build_object('approvalStatus', OLD.approval_status, 'retentionDays', OLD.retention_days,
                'dispositionAction', OLD.disposition_action);
        END IF;
        v_action := 'RETENTION_POLICY_' || CASE WHEN TG_OP = 'INSERT' THEN 'PROPOSED' ELSE NEW.approval_status END;
    ELSIF TG_TABLE_NAME = 'legal_holds' THEN
        v_after := jsonb_build_object('holdCode', NEW.hold_code, 'scopeType', NEW.scope_type,
            'dataCategory', NEW.data_category, 'targetResourceId', NEW.target_resource_id, 'isActive', NEW.is_active);
        v_action := CASE WHEN TG_OP = 'INSERT' THEN 'LEGAL_HOLD_PLACED' ELSE 'LEGAL_HOLD_RELEASED' END;
    ELSE
        v_after := jsonb_build_object('dataCategory', NEW.data_category, 'status', NEW.status,
            'dispositionAction', NEW.disposition_action, 'recordsAffected', NEW.records_affected,
            'retentionPolicyId', NEW.retention_policy_id, 'dsrId', NEW.dsr_id);
        IF TG_OP = 'UPDATE' THEN
            IF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NULL; END IF;
            v_before := jsonb_build_object('status', OLD.status);
        END IF;
        v_action := 'DELETION_JOB_' || NEW.status::text;
    END IF;

    INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id,
                                    before_redacted, after_redacted, reason, correlation_id, data_classification)
    VALUES (NEW.tenant_id, CASE WHEN v_actor IS NULL THEN 'SYSTEM' ELSE 'USER' END, v_actor, v_action,
            'audit.' || TG_TABLE_NAME, NEW.id::text, v_before, v_after, v_reason,
            platform.current_correlation_id(), 'RESTRICTED');
    RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_retention_policies_audit ON audit.retention_policies;
CREATE TRIGGER trg_retention_policies_audit AFTER INSERT OR UPDATE ON audit.retention_policies
    FOR EACH ROW EXECUTE FUNCTION audit.log_governance_change();
DROP TRIGGER IF EXISTS trg_legal_holds_audit ON audit.legal_holds;
CREATE TRIGGER trg_legal_holds_audit AFTER INSERT OR UPDATE ON audit.legal_holds
    FOR EACH ROW EXECUTE FUNCTION audit.log_governance_change();
DROP TRIGGER IF EXISTS trg_deletion_jobs_audit ON audit.deletion_jobs;
CREATE TRIGGER trg_deletion_jobs_audit AFTER INSERT OR UPDATE ON audit.deletion_jobs
    FOR EACH ROW EXECUTE FUNCTION audit.log_governance_change();

-- 11. Privilegios: mínimo necesario ---------------------------------------------------------
-- Cabeza de la cadena: solo la mueve el trigger (SECURITY DEFINER)
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON audit.tenant_hash_chain_heads FROM omnicontact_app, omnicontact_worker;
-- Checkpoints: solo el worker los registra (validados por trigger); nadie los modifica
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON audit.audit_hash_checkpoints FROM omnicontact_app;
REVOKE UPDATE, DELETE, TRUNCATE ON audit.audit_hash_checkpoints FROM omnicontact_worker;
GRANT SELECT, INSERT ON audit.audit_hash_checkpoints TO omnicontact_worker;
-- Exportaciones: la API solicita; el worker completa
REVOKE UPDATE, DELETE, TRUNCATE ON audit.audit_export_jobs FROM omnicontact_app;
REVOKE DELETE, TRUNCATE ON audit.audit_export_jobs FROM omnicontact_worker;
GRANT SELECT, INSERT ON audit.audit_export_jobs TO omnicontact_app;
GRANT SELECT, INSERT, UPDATE ON audit.audit_export_jobs TO omnicontact_worker;
-- Gobierno: sin DELETE para nadie de la aplicación; el worker no gestiona retención ni holds
REVOKE DELETE, TRUNCATE ON audit.retention_policies, audit.legal_holds, audit.deletion_jobs FROM omnicontact_app, omnicontact_worker;
REVOKE INSERT, UPDATE ON audit.retention_policies, audit.legal_holds FROM omnicontact_worker;

GRANT EXECUTE ON FUNCTION audit.canonical_field(TEXT), audit.format_utc_micros(TIMESTAMPTZ),
    audit.event_canonical_v1(audit.audit_events), audit.event_canonical_v2(audit.audit_events),
    audit.event_hash_of(audit.audit_events), audit.verify_hash_chain(UUID, BIGINT, BIGINT)
    TO omnicontact_app, omnicontact_worker, omnicontact_auditor_ro;

-- 12. Funciones que cruzan organizaciones (solo identificadores) ----------------------------
CREATE OR REPLACE FUNCTION audit.checkpoint_due_tenants(p_limit INTEGER DEFAULT 100)
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
    SELECT h.tenant_id
      FROM audit.tenant_hash_chain_heads h
     WHERE h.last_sequence_no > COALESCE((
             SELECT max(c.to_sequence_no) FROM audit.audit_hash_checkpoints c
              WHERE c.tenant_id = h.tenant_id AND c.integrity_status = 'SIGNED'), 0)
     ORDER BY h.updated_at
     LIMIT LEAST(GREATEST(p_limit, 1), 1000);
$$;

CREATE OR REPLACE FUNCTION audit.export_due_tenants(p_limit INTEGER DEFAULT 100)
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
    SELECT j.tenant_id FROM audit.audit_export_jobs j
     WHERE j.status = 'QUEUED' AND j.export_kind = 'ON_DEMAND'
     GROUP BY j.tenant_id ORDER BY min(j.created_at)
     LIMIT LEAST(GREATEST(p_limit, 1), 1000);
$$;

-- Para el verificador con el rol auditor (que no puede listar organizaciones por RLS)
CREATE OR REPLACE FUNCTION audit.audited_tenant_ids()
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
    SELECT h.tenant_id FROM audit.tenant_hash_chain_heads h ORDER BY h.tenant_id;
$$;

REVOKE ALL ON FUNCTION audit.checkpoint_due_tenants(INTEGER), audit.export_due_tenants(INTEGER), audit.audited_tenant_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION audit.checkpoint_due_tenants(INTEGER), audit.export_due_tenants(INTEGER) TO omnicontact_worker;
GRANT EXECUTE ON FUNCTION audit.audited_tenant_ids() TO omnicontact_auditor_ro, omnicontact_worker;

COMMIT;
