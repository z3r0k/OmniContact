-- ============================================================================
-- Reversión del script 26 (auditoría verificable, Fase 3).
-- Se detiene, sin cambiar nada, si ya existe evidencia que se perdería o quedaría inverificable:
--   * eventos de auditoría con hash v2 (la verificación v1 los marcaría como alterados);
--   * checkpoints firmados (perderían firma, payload y enlace);
--   * exportaciones firmadas, políticas DRAFT/APPROVED/RETIRED o trabajos con evidencia registrada.
-- En ese caso la corrección es hacia adelante (un script 27), no una reversión.
-- ============================================================================

BEGIN;

DO $$
DECLARE
    v_v2 BIGINT; v_cp BIGINT; v_exp BIGINT; v_pol BIGINT; v_del BIGINT;
BEGIN
    SELECT count(*) INTO v_v2 FROM audit.audit_events WHERE hash_version = 2;
    SELECT count(*) INTO v_cp FROM audit.audit_hash_checkpoints WHERE integrity_status = 'SIGNED';
    SELECT count(*) INTO v_exp FROM audit.audit_export_jobs WHERE integrity_status <> 'LEGACY_UNVERIFIED';
    SELECT count(*) INTO v_pol FROM audit.retention_policies WHERE approval_status <> 'SYNTHETIC_PENDING_LEGAL';
    SELECT count(*) INTO v_del FROM audit.deletion_jobs WHERE evidence_status <> 'LEGACY_UNVERIFIED';
    IF v_v2 + v_cp + v_exp + v_pol + v_del > 0 THEN
        RAISE EXCEPTION 'Reversión 26 bloqueada: % evento(s) v2, % checkpoint(s) firmado(s), % exportación(es), % política(s) y % borrado(s) creados con la Fase 3. Corrija hacia adelante.',
            v_v2, v_cp, v_exp, v_pol, v_del;
    END IF;
END
$$;

-- Triggers y funciones nuevas
DROP TRIGGER IF EXISTS trg_retention_policies_audit ON audit.retention_policies;
DROP TRIGGER IF EXISTS trg_legal_holds_audit ON audit.legal_holds;
DROP TRIGGER IF EXISTS trg_deletion_jobs_audit ON audit.deletion_jobs;
DROP TRIGGER IF EXISTS trg_retention_policies_guard ON audit.retention_policies;
DROP TRIGGER IF EXISTS trg_legal_holds_guard ON audit.legal_holds;
DROP TRIGGER IF EXISTS trg_audit_export_jobs_guard ON audit.audit_export_jobs;
DROP TRIGGER IF EXISTS trg_audit_checkpoints_validate ON audit.audit_hash_checkpoints;
DROP FUNCTION IF EXISTS audit.log_governance_change();
DROP FUNCTION IF EXISTS audit.guard_retention_policy();
DROP FUNCTION IF EXISTS audit.guard_legal_hold();
DROP FUNCTION IF EXISTS audit.guard_export_job();
DROP FUNCTION IF EXISTS audit.validate_new_checkpoint();
DROP FUNCTION IF EXISTS audit.checkpoint_due_tenants(INTEGER);
DROP FUNCTION IF EXISTS audit.export_due_tenants(INTEGER);
DROP FUNCTION IF EXISTS audit.audited_tenant_ids();
DROP TABLE IF EXISTS audit.signing_keys;
DROP FUNCTION IF EXISTS audit.protect_signing_keys();

-- Trigger de borrados: versión del script 15 (solo legal hold, sin DELETE bloqueado)
CREATE OR REPLACE FUNCTION audit.enforce_legal_hold_on_deletion()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_hold_id UUID;
BEGIN
    IF NEW.status IN ('IN_PROGRESS', 'COMPLETED') THEN
        SELECT lh.id
        INTO v_hold_id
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
    END IF;

    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_deletion_jobs_legal_hold ON audit.deletion_jobs;
CREATE TRIGGER trg_deletion_jobs_legal_hold
    BEFORE INSERT OR UPDATE OF status ON audit.deletion_jobs
    FOR EACH ROW
    EXECUTE FUNCTION audit.enforce_legal_hold_on_deletion();

-- Columnas nuevas
ALTER TABLE audit.deletion_jobs DROP CONSTRAINT IF EXISTS deletion_jobs_evidence_status_check;
ALTER TABLE audit.deletion_jobs DROP COLUMN IF EXISTS evidence_status, DROP COLUMN IF EXISTS disposition_evidence_sha256;

DROP INDEX IF EXISTS audit.uq_retention_policies_effective;
DROP INDEX IF EXISTS audit.uq_retention_policies_draft;
ALTER TABLE audit.retention_policies DROP CONSTRAINT IF EXISTS retention_policies_approval_check;
ALTER TABLE audit.retention_policies
    DROP COLUMN IF EXISTS approval_status, DROP COLUMN IF EXISTS purpose, DROP COLUMN IF EXISTS contract_ref,
    DROP COLUMN IF EXISTS approval_reference, DROP COLUMN IF EXISTS approved_at,
    DROP COLUMN IF EXISTS created_by_user_id, DROP COLUMN IF EXISTS retired_at;
ALTER TABLE audit.retention_policies ADD CONSTRAINT retention_policies_tenant_id_data_category_jurisdiction_key
    UNIQUE (tenant_id, data_category, jurisdiction);

ALTER TABLE audit.audit_export_jobs DROP CONSTRAINT IF EXISTS audit_export_jobs_phase3_check;
ALTER TABLE audit.audit_export_jobs DROP CONSTRAINT IF EXISTS audit_export_jobs_export_format_check;
ALTER TABLE audit.audit_export_jobs ADD CONSTRAINT audit_export_jobs_export_format_check
    CHECK (export_format IN ('JSONL_ZSTD', 'PARQUET', 'CSV_SIGNED'));
ALTER TABLE audit.audit_export_jobs
    DROP COLUMN IF EXISTS integrity_status, DROP COLUMN IF EXISTS export_kind, DROP COLUMN IF EXISTS reason,
    DROP COLUMN IF EXISTS checkpoint_id, DROP COLUMN IF EXISTS from_sequence_no, DROP COLUMN IF EXISTS to_sequence_no,
    DROP COLUMN IF EXISTS storage_kind, DROP COLUMN IF EXISTS manifest_uri, DROP COLUMN IF EXISTS manifest_signature,
    DROP COLUMN IF EXISTS signing_key_id, DROP COLUMN IF EXISTS signature_algorithm, DROP COLUMN IF EXISTS retention_mode,
    DROP COLUMN IF EXISTS retain_until, DROP COLUMN IF EXISTS error_code;
ALTER TABLE audit.audit_export_jobs ALTER COLUMN requested_by_user_id SET NOT NULL;

DROP INDEX IF EXISTS audit.uq_audit_checkpoints_signed_to_seq;
ALTER TABLE audit.audit_hash_checkpoints DROP CONSTRAINT IF EXISTS audit_hash_checkpoints_integrity_check;
ALTER TABLE audit.audit_hash_checkpoints
    DROP COLUMN IF EXISTS integrity_status, DROP COLUMN IF EXISTS checkpoint_version, DROP COLUMN IF EXISTS signature_algorithm,
    DROP COLUMN IF EXISTS signed_payload, DROP COLUMN IF EXISTS prev_checkpoint_hash, DROP COLUMN IF EXISTS storage_kind,
    DROP COLUMN IF EXISTS batch_object_uri, DROP COLUMN IF EXISTS batch_object_sha256;

-- Cadena: trigger y verificación del script 15 (v1, con permisos de quien inserta)
CREATE OR REPLACE FUNCTION audit.compute_audit_event_hash()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_last_seq  BIGINT;
    v_prev_hash TEXT;
    v_canonical TEXT;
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

    v_canonical := concat_ws(
        '|',
        NEW.tenant_id::text, NEW.id::text, NEW.chain_sequence_no::text, NEW.actor_type,
        COALESCE(NEW.actor_id::text, ''), NEW.action, NEW.resource_type, NEW.resource_id,
        COALESCE(NEW.before_redacted::text, ''), COALESCE(NEW.after_redacted::text, ''),
        to_char(NEW.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        NEW.prev_event_hash
    );
    NEW.event_hash := encode(digest(v_canonical, 'sha256'), 'hex');

    UPDATE audit.tenant_hash_chain_heads
    SET last_sequence_no = NEW.chain_sequence_no,
        last_event_hash  = NEW.event_hash,
        updated_at       = now()
    WHERE tenant_id = NEW.tenant_id;

    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION audit.verify_hash_chain(
    p_tenant_id UUID,
    p_from_seq  BIGINT DEFAULT 1,
    p_to_seq    BIGINT DEFAULT NULL
)
RETURNS TABLE (is_valid BOOLEAN, checked_events BIGINT, first_broken_seq BIGINT, failure_detail TEXT)
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
    r               RECORD;
    v_expected_prev TEXT := 'GENESIS';
    v_recomputed    TEXT;
    v_count         BIGINT := 0;
BEGIN
    IF p_from_seq > 1 THEN
        SELECT ae.event_hash INTO v_expected_prev
        FROM audit.audit_events ae
        WHERE ae.tenant_id = p_tenant_id AND ae.chain_sequence_no = p_from_seq - 1
        LIMIT 1;
        IF v_expected_prev IS NULL THEN
            RETURN QUERY SELECT false, 0::bigint, p_from_seq, 'No existe el evento previo para enlazar la cadena';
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
        IF r.prev_event_hash IS DISTINCT FROM v_expected_prev THEN
            RETURN QUERY SELECT false, v_count, r.chain_sequence_no,
                format('Ruptura de prev_event_hash en seq %s: esperado=%s, encontrado=%s',
                       r.chain_sequence_no, v_expected_prev, r.prev_event_hash);
            RETURN;
        END IF;
        v_recomputed := encode(digest(concat_ws('|',
            r.tenant_id::text, r.id::text, r.chain_sequence_no::text, r.actor_type,
            COALESCE(r.actor_id::text, ''), r.action, r.resource_type, r.resource_id,
            COALESCE(r.before_redacted::text, ''), COALESCE(r.after_redacted::text, ''),
            to_char(r.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
            r.prev_event_hash), 'sha256'), 'hex');
        IF r.event_hash IS DISTINCT FROM v_recomputed THEN
            RETURN QUERY SELECT false, v_count, r.chain_sequence_no,
                format('Hash alterado en seq %s: recalculado=%s, almacenado=%s',
                       r.chain_sequence_no, v_recomputed, r.event_hash);
            RETURN;
        END IF;
        v_expected_prev := r.event_hash;
    END LOOP;

    RETURN QUERY SELECT true, v_count, NULL::bigint, 'Cadena criptográfica íntegra'::text;
END;
$$;

DROP FUNCTION IF EXISTS audit.event_hash_of(audit.audit_events);
DROP FUNCTION IF EXISTS audit.event_canonical_v2(audit.audit_events);
DROP FUNCTION IF EXISTS audit.event_canonical_v1(audit.audit_events);
DROP FUNCTION IF EXISTS audit.format_utc_micros(TIMESTAMPTZ);
DROP FUNCTION IF EXISTS audit.canonical_field(TEXT);
ALTER TABLE audit.audit_events DROP CONSTRAINT IF EXISTS audit_events_hash_version_check;
ALTER TABLE audit.audit_events DROP COLUMN IF EXISTS hash_version;

-- Privilegios del script 16
GRANT SELECT, INSERT, UPDATE ON audit.tenant_hash_chain_heads TO omnicontact_app, omnicontact_worker;
GRANT SELECT, INSERT ON audit.audit_hash_checkpoints TO omnicontact_app, omnicontact_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON audit.audit_export_jobs, audit.retention_policies, audit.legal_holds, audit.deletion_jobs
    TO omnicontact_app, omnicontact_worker;
GRANT EXECUTE ON FUNCTION audit.verify_hash_chain(UUID, BIGINT, BIGINT) TO omnicontact_auditor_ro;

COMMIT;
