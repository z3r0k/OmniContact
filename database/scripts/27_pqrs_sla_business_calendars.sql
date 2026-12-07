-- ============================================================================
-- OMNICONTACT AI CONTACT CENTER - POSTGRESQL 18.x
-- Script 27: PQRS — calendarios hábiles versionados, motor de SLA, pausas,
--            alertas idempotentes y evidencia de radicación/respuesta (Fase 4, GAP-M11-001)
--
-- Reglas de la fase:
--  * NO se codifican plazos legales ni calendarios de ninguna jurisdicción. Los plazos y los
--    festivos se configuran como datos versionados y requieren aprobación (cuatro ojos).
--  * Las políticas SLA existentes (sembradas) quedan SYNTHETIC_PENDING_LEGAL; su cita legal
--    sin validar se conserva aparte (legacy_legal_reference_unverified), no se borra.
--  * Los SLA ya calculados en minutos corridos NO se recalculan: quedan LEGACY_RUNNING_MINUTES.
--  * La pausa del SLA es configurable por política y viene APAGADA (sin decisión aprobada).
--  * Nada en este script cierra casos automáticamente.
--
-- Diseño:
--  * cases.business_calendars (+ hours, exceptions): zona IANA, intervalos por día ISO,
--    festivos, cierres (día completo o parciales) y horario especial; vigencia por fechas.
--    Inmutables fuera de DRAFT (una corrección = versión nueva).
--  * Motor en SQL (una sola implementación, usada por triggers, API y worker):
--      cases.calendar_working_time(cal, desde, hasta)  -> tstzmultirange hábil
--      cases.business_minutes_between(cal, a, b)       -> minutos hábiles
--      cases.business_add_minutes(cal, inicio, min)     -> instante de vencimiento
--    La conversión local->UTC la hace PostgreSQL con la base tz (cambios de horario incluidos).
--  * La instancia SLA congela la versión de política y de calendario aplicadas.
--
-- Idempotente y atómico. Reversión: 27_pqrs_sla_business_calendars.down.sql
-- Requiere los scripts 15, 16, 24 (Outbox) y 26.
-- ============================================================================

BEGIN;

DO $$
BEGIN
    IF to_regprocedure('integration.enqueue_domain_event(uuid,text,text,text,text,text,uuid,jsonb,text,platform.data_classification,text,text)') IS NULL THEN
        RAISE EXCEPTION 'El script 27 requiere el 24 (Outbox)';
    END IF;
    IF to_regclass('audit.signing_keys') IS NULL THEN
        RAISE EXCEPTION 'El script 27 requiere el 26 (auditoría firmada)';
    END IF;
END
$$;

-- Indica si la sesión es de un superusuario (carga de datos sintéticos de desarrollo).
CREATE OR REPLACE FUNCTION cases.session_is_superuser()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path = pg_catalog
AS $$ SELECT COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), false) $$;

-- 1. Calendarios laborales versionados -------------------------------------------------------
CREATE TABLE IF NOT EXISTS cases.business_calendars (
    tenant_id           UUID NOT NULL,
    id                  UUID NOT NULL DEFAULT gen_random_uuid(),
    code                TEXT NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{1,63}$'),
    version             INTEGER NOT NULL CHECK (version >= 1),
    name                TEXT NOT NULL,
    jurisdiction        TEXT NOT NULL,
    timezone            TEXT NOT NULL,
    status              TEXT NOT NULL DEFAULT 'DRAFT'
                        CHECK (status IN ('DRAFT', 'SYNTHETIC', 'APPROVED', 'RETIRED')),
    effective_from      DATE NOT NULL,
    effective_to        DATE,
    source_reference    TEXT,
    created_by_user_id  UUID,
    approved_by_user_id UUID,
    approval_reference  TEXT,
    approved_at         TIMESTAMPTZ,
    retired_at          TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, code, version),
    CHECK (effective_to IS NULL OR effective_to > effective_from),
    FOREIGN KEY (tenant_id) REFERENCES platform.tenants (id) ON DELETE RESTRICT
);
COMMENT ON TABLE cases.business_calendars IS
    'Fase 4: calendario laboral por organización y jurisdicción. SYNTHETIC = desarrollo, sin festivos reales ni valor legal. Solo DRAFT es editable.';

CREATE TABLE IF NOT EXISTS cases.business_calendar_hours (
    tenant_id     UUID NOT NULL,
    id            UUID NOT NULL DEFAULT gen_random_uuid(),
    calendar_id   UUID NOT NULL,
    iso_dow       SMALLINT NOT NULL CHECK (iso_dow BETWEEN 1 AND 7),
    start_time    TIME NOT NULL,
    end_time      TIME NOT NULL,
    PRIMARY KEY (tenant_id, id),
    CHECK (end_time > start_time OR end_time = '24:00'::time),
    FOREIGN KEY (tenant_id, calendar_id) REFERENCES cases.business_calendars (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS cases.business_calendar_exceptions (
    tenant_id       UUID NOT NULL,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    calendar_id     UUID NOT NULL,
    exception_date  DATE NOT NULL,
    kind            TEXT NOT NULL CHECK (kind IN ('HOLIDAY', 'CLOSURE', 'SPECIAL_HOURS')),
    start_time      TIME,
    end_time        TIME,
    description     TEXT NOT NULL,
    PRIMARY KEY (tenant_id, id),
    CHECK (
        (kind = 'HOLIDAY' AND start_time IS NULL AND end_time IS NULL)
     OR (kind = 'CLOSURE' AND ((start_time IS NULL AND end_time IS NULL)
                               OR (start_time IS NOT NULL AND end_time IS NOT NULL AND (end_time > start_time OR end_time = '24:00'::time))))
     OR (kind = 'SPECIAL_HOURS' AND start_time IS NOT NULL AND end_time IS NOT NULL AND (end_time > start_time OR end_time = '24:00'::time))
    ),
    FOREIGN KEY (tenant_id, calendar_id) REFERENCES cases.business_calendars (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_calendar_hours ON cases.business_calendar_hours (tenant_id, calendar_id, iso_dow);
CREATE INDEX IF NOT EXISTS ix_calendar_exceptions ON cases.business_calendar_exceptions (tenant_id, calendar_id, exception_date);

-- Guarda del calendario: nace DRAFT (salvo carga sintética por superusuario), cuatro ojos para aprobar,
-- inmutable fuera de DRAFT salvo cierre de vigencia (effective_to) y retiro. Sin DELETE fuera de DRAFT.
CREATE OR REPLACE FUNCTION cases.guard_business_calendar()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    v_actor UUID := platform.current_actor_id();
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.status <> 'DRAFT' THEN
            RAISE EXCEPTION 'Un calendario % no se borra (solo se retira)', OLD.status USING ERRCODE = '42501';
        END IF;
        RETURN OLD;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = NEW.timezone) THEN
        RAISE EXCEPTION 'Zona horaria IANA desconocida: %', NEW.timezone USING ERRCODE = '23514';
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NEW.status = 'SYNTHETIC' AND cases.session_is_superuser() THEN
            NEW.updated_at := now();
            RETURN NEW;
        END IF;
        IF NEW.status <> 'DRAFT' OR NEW.approved_by_user_id IS NOT NULL OR NEW.approved_at IS NOT NULL THEN
            RAISE EXCEPTION 'Un calendario nuevo nace en DRAFT, sin aprobación' USING ERRCODE = '23514';
        END IF;
        NEW.created_by_user_id := COALESCE(NEW.created_by_user_id, v_actor);
        IF NEW.created_by_user_id IS NULL THEN
            RAISE EXCEPTION 'Un calendario nuevo requiere quien lo propone' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;

    -- UPDATE
    IF OLD.status = 'RETIRED' THEN
        RAISE EXCEPTION 'Un calendario retirado es inmutable' USING ERRCODE = '42501';
    END IF;
    IF ROW(NEW.tenant_id, NEW.id, NEW.code, NEW.version, NEW.created_at, NEW.created_by_user_id)
       IS DISTINCT FROM ROW(OLD.tenant_id, OLD.id, OLD.code, OLD.version, OLD.created_at, OLD.created_by_user_id) THEN
        RAISE EXCEPTION 'Identidad del calendario inmutable' USING ERRCODE = '42501';
    END IF;

    IF OLD.status IN ('APPROVED', 'SYNTHETIC') THEN
        IF ROW(NEW.name, NEW.jurisdiction, NEW.timezone, NEW.effective_from, NEW.source_reference,
               NEW.approved_by_user_id, NEW.approval_reference, NEW.approved_at)
           IS DISTINCT FROM ROW(OLD.name, OLD.jurisdiction, OLD.timezone, OLD.effective_from, OLD.source_reference,
               OLD.approved_by_user_id, OLD.approval_reference, OLD.approved_at) THEN
            RAISE EXCEPTION 'Un calendario % es inmutable: cree una versión nueva', OLD.status USING ERRCODE = '42501';
        END IF;
        IF NEW.effective_to IS DISTINCT FROM OLD.effective_to
           AND (OLD.effective_to IS NOT NULL OR NEW.effective_to IS NULL OR NEW.effective_to <= OLD.effective_from) THEN
            RAISE EXCEPTION 'Solo se puede cerrar la vigencia una vez y después de su inicio' USING ERRCODE = '23514';
        END IF;
        IF NEW.status = 'RETIRED' THEN
            NEW.retired_at := now();
        ELSIF NEW.status <> OLD.status THEN
            RAISE EXCEPTION 'Transición de calendario no permitida: % -> %', OLD.status, NEW.status USING ERRCODE = '23514';
        END IF;
    ELSIF NEW.status = 'APPROVED' THEN
        IF v_actor IS NULL OR NEW.approved_by_user_id IS DISTINCT FROM v_actor THEN
            RAISE EXCEPTION 'La aprobación debe registrarla la persona que aprueba' USING ERRCODE = '42501';
        END IF;
        IF v_actor = OLD.created_by_user_id THEN
            RAISE EXCEPTION 'Quien propone un calendario no puede aprobarlo' USING ERRCODE = '42501';
        END IF;
        IF NEW.approval_reference IS NULL OR length(btrim(NEW.approval_reference)) < 3 THEN
            RAISE EXCEPTION 'La aprobación requiere la referencia de la decisión (acta, concepto)' USING ERRCODE = '23514';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM cases.business_calendar_hours h WHERE h.tenant_id = NEW.tenant_id AND h.calendar_id = NEW.id) THEN
            RAISE EXCEPTION 'Un calendario sin horario laboral no se puede aprobar' USING ERRCODE = '23514';
        END IF;
        NEW.approved_at := now();
    ELSIF NEW.status NOT IN ('DRAFT', 'RETIRED') THEN
        RAISE EXCEPTION 'Transición de calendario no permitida: % -> %', OLD.status, NEW.status USING ERRCODE = '23514';
    ELSIF NEW.status = 'RETIRED' THEN
        NEW.retired_at := now();
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_business_calendars_guard ON cases.business_calendars;
CREATE TRIGGER trg_business_calendars_guard BEFORE INSERT OR UPDATE OR DELETE ON cases.business_calendars
    FOR EACH ROW EXECUTE FUNCTION cases.guard_business_calendar();

-- Vigencias que no se solapan entre calendarios efectivos de la misma jurisdicción
CREATE OR REPLACE FUNCTION cases.check_calendar_overlap()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
    IF NEW.status IN ('APPROVED', 'SYNTHETIC') AND EXISTS (
        SELECT 1 FROM cases.business_calendars c
         WHERE c.tenant_id = NEW.tenant_id AND c.id <> NEW.id AND c.jurisdiction = NEW.jurisdiction
           AND c.status IN ('APPROVED', 'SYNTHETIC')
           AND daterange(c.effective_from, c.effective_to, '[)') && daterange(NEW.effective_from, NEW.effective_to, '[)')
    ) THEN
        RAISE EXCEPTION 'Ya hay un calendario vigente para la jurisdicción % en ese periodo: cierre su vigencia antes', NEW.jurisdiction
            USING ERRCODE = '23505';
    END IF;
    RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_business_calendars_overlap ON cases.business_calendars;
CREATE CONSTRAINT TRIGGER trg_business_calendars_overlap AFTER INSERT OR UPDATE ON cases.business_calendars
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cases.check_calendar_overlap();

-- Horario y excepciones: editables solo mientras el calendario está en DRAFT
CREATE OR REPLACE FUNCTION cases.guard_calendar_detail()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    v_status TEXT;
    v_tenant UUID := CASE WHEN TG_OP = 'DELETE' THEN OLD.tenant_id ELSE NEW.tenant_id END;
    v_cal    UUID := CASE WHEN TG_OP = 'DELETE' THEN OLD.calendar_id ELSE NEW.calendar_id END;
BEGIN
    SELECT status INTO v_status FROM cases.business_calendars WHERE tenant_id = v_tenant AND id = v_cal;
    IF v_status IS NULL THEN
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END; -- borrado en cascada de un DRAFT
    END IF;
    IF v_status <> 'DRAFT' AND NOT (v_status = 'SYNTHETIC' AND TG_OP = 'INSERT' AND cases.session_is_superuser()) THEN
        RAISE EXCEPTION 'El calendario está %: su horario y excepciones son inmutables (cree una versión nueva)', v_status
            USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.calendar_id <> OLD.calendar_id THEN
        RAISE EXCEPTION 'No se puede mover un detalle a otro calendario' USING ERRCODE = '42501';
    END IF;
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;
DROP TRIGGER IF EXISTS trg_calendar_hours_guard ON cases.business_calendar_hours;
CREATE TRIGGER trg_calendar_hours_guard BEFORE INSERT OR UPDATE OR DELETE ON cases.business_calendar_hours
    FOR EACH ROW EXECUTE FUNCTION cases.guard_calendar_detail();
DROP TRIGGER IF EXISTS trg_calendar_exceptions_guard ON cases.business_calendar_exceptions;
CREATE TRIGGER trg_calendar_exceptions_guard BEFORE INSERT OR UPDATE OR DELETE ON cases.business_calendar_exceptions
    FOR EACH ROW EXECUTE FUNCTION cases.guard_calendar_detail();

-- 2. Motor de tiempo hábil -------------------------------------------------------------------
-- Tiempo laborable de un calendario entre dos instantes (multirango en UTC).
-- Festivo o cierre de día completo: día sin horario. SPECIAL_HOURS: reemplaza el horario del día.
-- Cierre parcial: se resta. Las horas locales se convierten con la base tz de PostgreSQL, por lo que
-- un cambio de horario (DST) produce la duración real del intervalo.
CREATE OR REPLACE FUNCTION cases.calendar_working_time(p_calendar_id UUID, p_from TIMESTAMPTZ, p_to TIMESTAMPTZ)
RETURNS tstzmultirange
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog
AS $$
DECLARE
    v_tz     TEXT;
    v_tenant UUID;
    v_day    DATE;
    v_last   DATE;
    v_work   tstzmultirange := '{}'::tstzmultirange;
    v_closed tstzmultirange := '{}'::tstzmultirange;
    v_special BOOLEAN;
    r RECORD;
BEGIN
    IF p_from IS NULL OR p_to IS NULL OR p_to <= p_from THEN
        RETURN '{}'::tstzmultirange;
    END IF;
    SELECT timezone, tenant_id INTO v_tz, v_tenant FROM cases.business_calendars WHERE id = p_calendar_id;
    IF v_tz IS NULL THEN
        RAISE EXCEPTION 'Calendario % no encontrado en la organización', p_calendar_id USING ERRCODE = 'P0002';
    END IF;
    v_day  := (p_from AT TIME ZONE v_tz)::date - 1;
    v_last := (p_to   AT TIME ZONE v_tz)::date + 1;
    WHILE v_day <= v_last LOOP
        IF NOT EXISTS (SELECT 1 FROM cases.business_calendar_exceptions e
                        WHERE e.tenant_id = v_tenant AND e.calendar_id = p_calendar_id AND e.exception_date = v_day
                          AND (e.kind = 'HOLIDAY' OR (e.kind = 'CLOSURE' AND e.start_time IS NULL))) THEN
            v_special := EXISTS (SELECT 1 FROM cases.business_calendar_exceptions e
                                  WHERE e.tenant_id = v_tenant AND e.calendar_id = p_calendar_id
                                    AND e.exception_date = v_day AND e.kind = 'SPECIAL_HOURS');
            FOR r IN
                SELECT h.start_time, h.end_time FROM cases.business_calendar_hours h
                 WHERE NOT v_special AND h.tenant_id = v_tenant AND h.calendar_id = p_calendar_id
                   AND h.iso_dow = EXTRACT(ISODOW FROM v_day)
                UNION ALL
                SELECT e.start_time, e.end_time FROM cases.business_calendar_exceptions e
                 WHERE v_special AND e.tenant_id = v_tenant AND e.calendar_id = p_calendar_id
                   AND e.exception_date = v_day AND e.kind = 'SPECIAL_HOURS'
            LOOP
                v_work := v_work + tstzmultirange(tstzrange((v_day + r.start_time) AT TIME ZONE v_tz,
                                                            (v_day + r.end_time) AT TIME ZONE v_tz, '[)'));
            END LOOP;
            FOR r IN
                SELECT e.start_time, e.end_time FROM cases.business_calendar_exceptions e
                 WHERE e.tenant_id = v_tenant AND e.calendar_id = p_calendar_id AND e.exception_date = v_day
                   AND e.kind = 'CLOSURE' AND e.start_time IS NOT NULL
            LOOP
                v_closed := v_closed + tstzmultirange(tstzrange((v_day + r.start_time) AT TIME ZONE v_tz,
                                                                (v_day + r.end_time) AT TIME ZONE v_tz, '[)'));
            END LOOP;
        END IF;
        v_day := v_day + 1;
    END LOOP;
    RETURN (v_work - v_closed) * tstzmultirange(tstzrange(p_from, p_to, '[)'));
END;
$$;

-- Minutos hábiles entre a y b (negativo si b < a).
CREATE OR REPLACE FUNCTION cases.business_minutes_between(p_calendar_id UUID, p_a TIMESTAMPTZ, p_b TIMESTAMPTZ)
RETURNS NUMERIC
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog
AS $$
DECLARE
    v_sign NUMERIC := 1;
    v_lo TIMESTAMPTZ := p_a;
    v_hi TIMESTAMPTZ := p_b;
    v_sec NUMERIC;
BEGIN
    IF p_a IS NULL OR p_b IS NULL THEN RETURN NULL; END IF;
    IF p_b < p_a THEN v_sign := -1; v_lo := p_b; v_hi := p_a; END IF;
    SELECT COALESCE(sum(EXTRACT(EPOCH FROM (upper(r) - lower(r)))), 0) INTO v_sec
      FROM unnest(cases.calendar_working_time(p_calendar_id, v_lo, v_hi)) AS r;
    RETURN round(v_sign * v_sec / 60.0, 4);
END;
$$;

-- Instante en que se cumplen p_minutes hábiles desde p_start. 0 minutos = p_start.
-- Busca por ventanas de 31 días hasta 10 años; un calendario sin horario falla (no inventa plazo).
CREATE OR REPLACE FUNCTION cases.business_add_minutes(p_calendar_id UUID, p_start TIMESTAMPTZ, p_minutes NUMERIC)
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog
AS $$
DECLARE
    v_left   NUMERIC := p_minutes * 60; -- segundos
    v_cursor TIMESTAMPTZ := p_start;
    v_len    NUMERIC;
    r        tstzrange;
    i        INTEGER := 0;
BEGIN
    IF p_minutes IS NULL OR p_start IS NULL THEN RETURN NULL; END IF;
    IF p_minutes < 0 THEN RAISE EXCEPTION 'Minutos hábiles negativos' USING ERRCODE = '22023'; END IF;
    IF p_minutes = 0 THEN RETURN p_start; END IF;
    WHILE i < 120 LOOP
        FOR r IN SELECT x FROM unnest(cases.calendar_working_time(p_calendar_id, v_cursor, v_cursor + interval '31 days')) AS x ORDER BY lower(x) LOOP
            v_len := EXTRACT(EPOCH FROM (upper(r) - lower(r)));
            IF v_left <= v_len THEN
                RETURN lower(r) + make_interval(secs => v_left);
            END IF;
            v_left := v_left - v_len;
        END LOOP;
        v_cursor := v_cursor + interval '31 days';
        i := i + 1;
    END LOOP;
    RAISE EXCEPTION 'El calendario % no tiene horario suficiente en 10 años para % minutos hábiles', p_calendar_id, p_minutes
        USING ERRCODE = '22023';
END;
$$;

-- Calendario efectivo: el que la política nombra (por código) o el de la jurisdicción del caso,
-- y si no hay, el DEFAULT de la organización; vigente en la fecha local de radicación.
CREATE OR REPLACE FUNCTION cases.resolve_business_calendar(p_calendar_code TEXT, p_jurisdiction TEXT, p_at TIMESTAMPTZ)
RETURNS UUID
LANGUAGE sql
STABLE
SET search_path = pg_catalog
AS $$
    SELECT c.id
      FROM cases.business_calendars c
     WHERE c.tenant_id = platform.current_tenant_id()
       AND c.status IN ('APPROVED', 'SYNTHETIC')
       AND (p_at AT TIME ZONE c.timezone)::date >= c.effective_from
       AND (c.effective_to IS NULL OR (p_at AT TIME ZONE c.timezone)::date < c.effective_to)
       AND CASE WHEN p_calendar_code IS NOT NULL THEN c.code = p_calendar_code
                ELSE c.jurisdiction IN (p_jurisdiction, 'DEFAULT') END
     ORDER BY (c.jurisdiction = p_jurisdiction) DESC, (c.status = 'APPROVED') DESC, c.version DESC
     LIMIT 1
$$;

-- 3. Políticas SLA versionadas ---------------------------------------------------------------
ALTER TABLE cases.sla_policies ADD COLUMN IF NOT EXISTS policy_key UUID;
ALTER TABLE cases.sla_policies ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE cases.sla_policies ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'SYNTHETIC_PENDING_LEGAL';
ALTER TABLE cases.sla_policies ADD COLUMN IF NOT EXISTS calendar_code TEXT;
ALTER TABLE cases.sla_policies ADD COLUMN IF NOT EXISTS product_code TEXT;
ALTER TABLE cases.sla_policies ADD COLUMN IF NOT EXISTS responsible_process TEXT;
ALTER TABLE cases.sla_policies ADD COLUMN IF NOT EXISTS pause_on_statuses cases.case_status[] NOT NULL DEFAULT '{}';
ALTER TABLE cases.sla_policies ADD COLUMN IF NOT EXISTS unassigned_alert_minutes INTEGER CHECK (unassigned_alert_minutes > 0);
ALTER TABLE cases.sla_policies ADD COLUMN IF NOT EXISTS effective_from TIMESTAMPTZ;
ALTER TABLE cases.sla_policies ADD COLUMN IF NOT EXISTS effective_to TIMESTAMPTZ;
ALTER TABLE cases.sla_policies ADD COLUMN IF NOT EXISTS contract_ref TEXT;
ALTER TABLE cases.sla_policies ADD COLUMN IF NOT EXISTS created_by_user_id UUID;
ALTER TABLE cases.sla_policies ADD COLUMN IF NOT EXISTS approved_by_user_id UUID;
ALTER TABLE cases.sla_policies ADD COLUMN IF NOT EXISTS approval_reference TEXT;
ALTER TABLE cases.sla_policies ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
ALTER TABLE cases.sla_policies ADD COLUMN IF NOT EXISTS retired_at TIMESTAMPTZ;
ALTER TABLE cases.sla_policies ADD COLUMN IF NOT EXISTS legacy_legal_reference_unverified TEXT;

-- Filas existentes (sembradas): sintéticas, vigentes desde siempre, cita legal apartada (no borrada)
UPDATE cases.sla_policies
   SET policy_key = COALESCE(policy_key, id),
       effective_from = COALESCE(effective_from, '-infinity'::timestamptz),
       legacy_legal_reference_unverified = COALESCE(legacy_legal_reference_unverified, legal_reference),
       legal_reference = NULL
 WHERE policy_key IS NULL;

ALTER TABLE cases.sla_policies ALTER COLUMN policy_key SET DEFAULT gen_random_uuid();
ALTER TABLE cases.sla_policies ALTER COLUMN policy_key SET NOT NULL;
ALTER TABLE cases.sla_policies ALTER COLUMN effective_from SET DEFAULT now();
ALTER TABLE cases.sla_policies ALTER COLUMN effective_from SET NOT NULL;
ALTER TABLE cases.sla_policies ALTER COLUMN status SET DEFAULT 'DRAFT';
ALTER TABLE cases.sla_policies DROP CONSTRAINT IF EXISTS sla_policies_status_check;
ALTER TABLE cases.sla_policies ADD CONSTRAINT sla_policies_status_check
    CHECK (status IN ('DRAFT', 'SYNTHETIC_PENDING_LEGAL', 'APPROVED', 'RETIRED'));
ALTER TABLE cases.sla_policies DROP CONSTRAINT IF EXISTS sla_policies_effective_check;
ALTER TABLE cases.sla_policies ADD CONSTRAINT sla_policies_effective_check
    CHECK (effective_to IS NULL OR effective_to > effective_from);
CREATE UNIQUE INDEX IF NOT EXISTS ux_sla_policies_key_version ON cases.sla_policies (tenant_id, policy_key, version);
COMMENT ON COLUMN cases.sla_policies.status IS
    'Fase 4: SYNTHETIC_PENDING_LEGAL = política sembrada (plazo sin validar, sin valor legal). Solo DRAFT es editable; APPROVED requiere cuatro ojos.';
COMMENT ON COLUMN cases.sla_policies.legacy_legal_reference_unverified IS
    'Cita legal que traía el seed, conservada sin validar. No es una referencia aprobada.';
COMMENT ON COLUMN cases.sla_policies.first_response_minutes IS 'Minutos HÁBILES según el calendario resuelto (Fase 4).';
COMMENT ON COLUMN cases.sla_policies.resolution_minutes IS 'Minutos HÁBILES según el calendario resuelto (Fase 4).';

CREATE OR REPLACE FUNCTION cases.guard_sla_policy()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    v_actor UUID := platform.current_actor_id();
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.status <> 'DRAFT' THEN
            RAISE EXCEPTION 'Una política SLA % no se borra (solo se retira)', OLD.status USING ERRCODE = '42501';
        END IF;
        RETURN OLD;
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status = 'SYNTHETIC_PENDING_LEGAL' AND cases.session_is_superuser() THEN
            RETURN NEW;
        END IF;
        IF NEW.status <> 'DRAFT' OR NEW.approved_by_user_id IS NOT NULL OR NEW.approved_at IS NOT NULL THEN
            RAISE EXCEPTION 'Una política SLA nueva nace en DRAFT, sin aprobación' USING ERRCODE = '23514';
        END IF;
        NEW.created_by_user_id := COALESCE(NEW.created_by_user_id, v_actor);
        IF NEW.created_by_user_id IS NULL THEN
            RAISE EXCEPTION 'Una política SLA nueva requiere quien la propone' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;

    IF OLD.status = 'RETIRED' THEN
        RAISE EXCEPTION 'Una política SLA retirada es inmutable' USING ERRCODE = '42501';
    END IF;
    IF ROW(NEW.tenant_id, NEW.id, NEW.policy_key, NEW.version, NEW.created_at, NEW.created_by_user_id)
       IS DISTINCT FROM ROW(OLD.tenant_id, OLD.id, OLD.policy_key, OLD.version, OLD.created_at, OLD.created_by_user_id) THEN
        RAISE EXCEPTION 'Identidad de la política SLA inmutable' USING ERRCODE = '42501';
    END IF;
    IF OLD.status IN ('APPROVED', 'SYNTHETIC_PENDING_LEGAL') THEN
        IF ROW(NEW.name, NEW.jurisdiction, NEW.pqrs_type, NEW.category_id, NEW.priority, NEW.product_code, NEW.responsible_process,
               NEW.first_response_minutes, NEW.resolution_minutes, NEW.warning_threshold_pct, NEW.calendar_code,
               NEW.pause_on_statuses, NEW.unassigned_alert_minutes, NEW.legal_reference, NEW.contract_ref,
               NEW.effective_from, NEW.approved_by_user_id, NEW.approval_reference, NEW.approved_at, NEW.business_calendar)
           IS DISTINCT FROM
           ROW(OLD.name, OLD.jurisdiction, OLD.pqrs_type, OLD.category_id, OLD.priority, OLD.product_code, OLD.responsible_process,
               OLD.first_response_minutes, OLD.resolution_minutes, OLD.warning_threshold_pct, OLD.calendar_code,
               OLD.pause_on_statuses, OLD.unassigned_alert_minutes, OLD.legal_reference, OLD.contract_ref,
               OLD.effective_from, OLD.approved_by_user_id, OLD.approval_reference, OLD.approved_at, OLD.business_calendar) THEN
            RAISE EXCEPTION 'Una política SLA % es inmutable: cree una versión nueva', OLD.status USING ERRCODE = '42501';
        END IF;
        IF NEW.effective_to IS DISTINCT FROM OLD.effective_to
           AND (OLD.effective_to IS NOT NULL OR NEW.effective_to IS NULL OR NEW.effective_to <= OLD.effective_from) THEN
            RAISE EXCEPTION 'Solo se puede cerrar la vigencia una vez y después de su inicio' USING ERRCODE = '23514';
        END IF;
        IF NEW.status = 'RETIRED' THEN
            NEW.retired_at := now();
            NEW.is_active := false;
        ELSIF NEW.status <> OLD.status OR (NEW.is_active AND NOT OLD.is_active) THEN
            RAISE EXCEPTION 'Transición de política SLA no permitida: % -> %', OLD.status, NEW.status USING ERRCODE = '23514';
        END IF;
    ELSIF NEW.status = 'APPROVED' THEN
        IF v_actor IS NULL OR NEW.approved_by_user_id IS DISTINCT FROM v_actor THEN
            RAISE EXCEPTION 'La aprobación debe registrarla la persona que aprueba' USING ERRCODE = '42501';
        END IF;
        IF v_actor = OLD.created_by_user_id THEN
            RAISE EXCEPTION 'Quien propone una política SLA no puede aprobarla' USING ERRCODE = '42501';
        END IF;
        IF NEW.approval_reference IS NULL OR length(btrim(NEW.approval_reference)) < 3 THEN
            RAISE EXCEPTION 'La aprobación requiere la referencia de la decisión de negocio/legal' USING ERRCODE = '23514';
        END IF;
        NEW.approved_at := now();
        NEW.is_active := true;
        NEW.effective_from := GREATEST(NEW.effective_from, now());
    ELSIF NEW.status = 'RETIRED' THEN
        NEW.retired_at := now();
        NEW.is_active := false;
    ELSIF NEW.status <> 'DRAFT' THEN
        RAISE EXCEPTION 'Transición de política SLA no permitida: % -> %', OLD.status, NEW.status USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_sla_policies_guard ON cases.sla_policies;
CREATE TRIGGER trg_sla_policies_guard BEFORE INSERT OR UPDATE OR DELETE ON cases.sla_policies
    FOR EACH ROW EXECUTE FUNCTION cases.guard_sla_policy();

-- Política aplicable: la más específica vigente en la fecha de radicación.
-- Especificidad: jurisdicción exacta > categoría > producto > proceso > prioridad > tipo.
CREATE OR REPLACE FUNCTION cases.resolve_sla_policy(
    p_pqrs_type cases.pqrs_type, p_category_id UUID, p_priority cases.priority_level,
    p_product_code TEXT, p_process TEXT, p_jurisdiction TEXT, p_at TIMESTAMPTZ)
RETURNS UUID
LANGUAGE sql
STABLE
SET search_path = pg_catalog
AS $$
    SELECT p.id
      FROM cases.sla_policies p
     WHERE p.tenant_id = platform.current_tenant_id()
       AND p.status IN ('APPROVED', 'SYNTHETIC_PENDING_LEGAL') AND p.is_active
       AND p.effective_from <= p_at AND (p.effective_to IS NULL OR p.effective_to > p_at)
       AND p.jurisdiction IN (p_jurisdiction, 'DEFAULT')
       AND (p.pqrs_type IS NULL OR p.pqrs_type = p_pqrs_type)
       AND (p.category_id IS NULL OR p.category_id = p_category_id)
       AND (p.priority IS NULL OR p.priority = p_priority)
       AND (p.product_code IS NULL OR p.product_code = p_product_code)
       AND (p.responsible_process IS NULL OR p.responsible_process = p_process)
     ORDER BY (p.jurisdiction = p_jurisdiction) DESC, (p.category_id IS NOT NULL) DESC, (p.product_code IS NOT NULL) DESC,
              (p.responsible_process IS NOT NULL) DESC, (p.priority IS NOT NULL) DESC, (p.pqrs_type IS NOT NULL) DESC,
              (p.status = 'APPROVED') DESC, p.effective_from DESC, p.version DESC
     LIMIT 1
$$;

-- 4. Instancia SLA: versión aplicada, modo de cálculo y pausas ---------------------------------
ALTER TABLE cases.sla_instances ADD COLUMN IF NOT EXISTS calc_mode TEXT NOT NULL DEFAULT 'LEGACY_RUNNING_MINUTES';
ALTER TABLE cases.sla_instances DROP CONSTRAINT IF EXISTS sla_instances_calc_mode_check;
ALTER TABLE cases.sla_instances ADD CONSTRAINT sla_instances_calc_mode_check
    CHECK (calc_mode IN ('BUSINESS_CALENDAR', 'LEGACY_RUNNING_MINUTES', 'CALENDAR_MISSING'));
-- El valor por defecto sigue siendo LEGACY: el trigger heredado (script 15) inserta sin calc_mode y su
-- INSERT ... ON CONFLICT se valida contra los CHECK antes de detectar el conflicto. El trigger de la
-- Fase 4 siempre fija el modo explícitamente.
ALTER TABLE cases.sla_instances ADD COLUMN IF NOT EXISTS policy_version INTEGER;
ALTER TABLE cases.sla_instances ADD COLUMN IF NOT EXISTS policy_status TEXT;
ALTER TABLE cases.sla_instances ADD COLUMN IF NOT EXISTS calendar_id UUID;
ALTER TABLE cases.sla_instances ADD COLUMN IF NOT EXISTS calendar_version INTEGER;
ALTER TABLE cases.sla_instances ADD COLUMN IF NOT EXISTS calendar_status TEXT;
ALTER TABLE cases.sla_instances ADD COLUMN IF NOT EXISTS timezone TEXT;
ALTER TABLE cases.sla_instances ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ;
ALTER TABLE cases.sla_instances ADD COLUMN IF NOT EXISTS first_response_target_minutes INTEGER;
ALTER TABLE cases.sla_instances ADD COLUMN IF NOT EXISTS resolution_target_minutes INTEGER;
ALTER TABLE cases.sla_instances ADD COLUMN IF NOT EXISTS warning_threshold_pct SMALLINT;
ALTER TABLE cases.sla_instances ADD COLUMN IF NOT EXISTS first_response_at TIMESTAMPTZ;
ALTER TABLE cases.sla_instances ADD COLUMN IF NOT EXISTS first_response_breached_at TIMESTAMPTZ;
ALTER TABLE cases.sla_instances ADD COLUMN IF NOT EXISTS pause_remaining_first_minutes NUMERIC;
ALTER TABLE cases.sla_instances ADD COLUMN IF NOT EXISTS pause_remaining_resolution_minutes NUMERIC;
ALTER TABLE cases.sla_instances ADD COLUMN IF NOT EXISTS paused_business_minutes NUMERIC NOT NULL DEFAULT 0;
ALTER TABLE cases.sla_instances ALTER COLUMN first_response_due_at DROP NOT NULL;
ALTER TABLE cases.sla_instances ALTER COLUMN resolution_due_at DROP NOT NULL;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sla_instances_calendar_fk') THEN
        ALTER TABLE cases.sla_instances ADD CONSTRAINT sla_instances_calendar_fk
            FOREIGN KEY (tenant_id, calendar_id) REFERENCES cases.business_calendars (tenant_id, id) ON DELETE RESTRICT;
    END IF;
END
$$;
ALTER TABLE cases.sla_instances DROP CONSTRAINT IF EXISTS sla_instances_business_check;
ALTER TABLE cases.sla_instances ADD CONSTRAINT sla_instances_business_check CHECK (
    calc_mode <> 'BUSINESS_CALENDAR'
    OR (calendar_id IS NOT NULL AND resolution_due_at IS NOT NULL AND first_response_due_at IS NOT NULL
        AND resolution_target_minutes IS NOT NULL AND first_response_target_minutes IS NOT NULL AND started_at IS NOT NULL)
);
COMMENT ON COLUMN cases.sla_instances.calc_mode IS
    'BUSINESS_CALENDAR (Fase 4) | LEGACY_RUNNING_MINUTES (calculado antes de la Fase 4 en minutos corridos; no se recalcula) | CALENDAR_MISSING (hay política pero ningún calendario vigente: sin vencimiento)';

CREATE TABLE IF NOT EXISTS cases.sla_pause_events (
    tenant_id          UUID NOT NULL,
    id                 UUID NOT NULL DEFAULT gen_random_uuid(),
    sla_instance_id    UUID NOT NULL,
    case_id            UUID NOT NULL,
    paused_at          TIMESTAMPTZ NOT NULL,
    pause_status       cases.case_status NOT NULL,
    paused_by_user_id  UUID,
    remaining_resolution_minutes NUMERIC NOT NULL,
    remaining_first_minutes      NUMERIC,
    resumed_at         TIMESTAMPTZ,
    resume_status      cases.case_status,
    resumed_by_user_id UUID,
    business_minutes_paused NUMERIC,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, sla_instance_id) REFERENCES cases.sla_instances (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, case_id) REFERENCES cases.pqrs_cases (tenant_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_sla_pause_open ON cases.sla_pause_events (tenant_id, sla_instance_id) WHERE resumed_at IS NULL;

-- Plan de SLA de un caso (mismo cálculo en el BEFORE y el AFTER INSERT)
CREATE OR REPLACE FUNCTION cases.compute_sla_plan(p_policy_id UUID, p_jurisdiction TEXT, p_received_at TIMESTAMPTZ,
    OUT calc_mode TEXT, OUT calendar_id UUID, OUT calendar_version INTEGER, OUT calendar_status TEXT, OUT timezone TEXT,
    OUT policy_version INTEGER, OUT policy_status TEXT, OUT first_minutes INTEGER, OUT resolution_minutes INTEGER,
    OUT warning_pct SMALLINT, OUT first_due TIMESTAMPTZ, OUT resolution_due TIMESTAMPTZ)
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog
AS $$
DECLARE
    p RECORD;
    c RECORD;
BEGIN
    SELECT * INTO p FROM cases.sla_policies sp WHERE sp.tenant_id = platform.current_tenant_id() AND sp.id = p_policy_id;
    IF NOT FOUND THEN RETURN; END IF;
    policy_version := p.version; policy_status := p.status;
    first_minutes := p.first_response_minutes; resolution_minutes := p.resolution_minutes; warning_pct := p.warning_threshold_pct;
    calendar_id := cases.resolve_business_calendar(p.calendar_code, p_jurisdiction, p_received_at);
    IF calendar_id IS NULL THEN
        calc_mode := 'CALENDAR_MISSING';
        RETURN;
    END IF;
    SELECT bc.version, bc.status, bc.timezone INTO c FROM cases.business_calendars bc WHERE bc.id = calendar_id;
    calendar_version := c.version; calendar_status := c.status; timezone := c.timezone;
    calc_mode := 'BUSINESS_CALENDAR';
    first_due := cases.business_add_minutes(calendar_id, p_received_at, p.first_response_minutes);
    resolution_due := cases.business_add_minutes(calendar_id, p_received_at, p.resolution_minutes);
END;
$$;

-- BEFORE INSERT (se ejecuta después de trg_pqrs_generate_number): resuelve la política si no viene
-- y fija el vencimiento hábil. Sin calendario vigente no hay vencimiento (no se simula).
CREATE OR REPLACE FUNCTION cases.apply_sla_on_case_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    v_plan RECORD;
BEGIN
    NEW.received_at := COALESCE(NEW.received_at, now());
    IF NEW.sla_policy_id IS NULL THEN
        NEW.sla_policy_id := cases.resolve_sla_policy(NEW.pqrs_type, NEW.category_id, NEW.priority, NEW.product_code,
                                                      NEW.responsible_process, NEW.jurisdiction, NEW.received_at);
    END IF;
    IF NEW.sla_policy_id IS NULL THEN
        RETURN NEW;
    END IF;
    SELECT * INTO v_plan FROM cases.compute_sla_plan(NEW.sla_policy_id, NEW.jurisdiction, NEW.received_at);
    IF v_plan.calc_mode = 'BUSINESS_CALENDAR' THEN
        NEW.due_at := v_plan.resolution_due;
    ELSIF v_plan.calc_mode = 'CALENDAR_MISSING' THEN
        NEW.due_at := NULL;
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_pqrs_sla_apply ON cases.pqrs_cases;
CREATE TRIGGER trg_pqrs_sla_apply BEFORE INSERT ON cases.pqrs_cases
    FOR EACH ROW EXECUTE FUNCTION cases.apply_sla_on_case_insert();

-- AFTER INSERT (antes de trg_pqrs_status_and_sla por orden alfabético): crea la instancia con la
-- versión congelada. El trigger legado intenta insertar luego y no hace nada (ON CONFLICT).
CREATE OR REPLACE FUNCTION cases.create_sla_instance()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    v_plan RECORD;
BEGIN
    IF NEW.sla_policy_id IS NULL THEN RETURN NULL; END IF;
    SELECT * INTO v_plan FROM cases.compute_sla_plan(NEW.sla_policy_id, NEW.jurisdiction, NEW.received_at);
    IF v_plan.calc_mode IS NULL THEN RETURN NULL; END IF;
    INSERT INTO cases.sla_instances (
        tenant_id, case_id, sla_policy_id, calc_mode, policy_version, policy_status, calendar_id, calendar_version,
        calendar_status, timezone, started_at, first_response_target_minutes, resolution_target_minutes,
        warning_threshold_pct, first_response_due_at, resolution_due_at
    ) VALUES (
        NEW.tenant_id, NEW.id, NEW.sla_policy_id, v_plan.calc_mode, v_plan.policy_version, v_plan.policy_status,
        v_plan.calendar_id, v_plan.calendar_version, v_plan.calendar_status, v_plan.timezone, NEW.received_at,
        v_plan.first_minutes, v_plan.resolution_minutes, v_plan.warning_pct, v_plan.first_due, v_plan.resolution_due
    )
    ON CONFLICT (tenant_id, case_id) DO NOTHING;
    RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_pqrs_sla_instance ON cases.pqrs_cases;
CREATE TRIGGER trg_pqrs_sla_instance AFTER INSERT ON cases.pqrs_cases
    FOR EACH ROW EXECUTE FUNCTION cases.create_sla_instance();

-- BEFORE UPDATE OF status: pausa y reanudación según la política (apagada por defecto).
-- Al pausar guarda los minutos hábiles restantes; al reanudar recalcula el vencimiento desde ese
-- instante con el mismo calendario. Resolver un caso pausado lo reanuda primero.
CREATE OR REPLACE FUNCTION cases.sla_pause_resume()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    si RECORD;
    v_pause_statuses cases.case_status[];
    v_now TIMESTAMPTZ := now();
    v_rem_res NUMERIC;
    v_rem_first NUMERIC;
    v_new_res TIMESTAMPTZ;
    v_new_first TIMESTAMPTZ;
BEGIN
    IF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NEW; END IF;
    SELECT * INTO si FROM cases.sla_instances WHERE tenant_id = NEW.tenant_id AND case_id = NEW.id FOR UPDATE;
    IF NOT FOUND OR si.calc_mode <> 'BUSINESS_CALENDAR' THEN RETURN NEW; END IF;
    SELECT pause_on_statuses INTO v_pause_statuses FROM cases.sla_policies WHERE tenant_id = NEW.tenant_id AND id = si.sla_policy_id;

    IF NOT si.is_paused AND NEW.status = ANY (COALESCE(v_pause_statuses, '{}'))
       AND NEW.status NOT IN ('RESOLVED', 'CLOSED', 'CANCELLED') THEN
        v_rem_res := cases.business_minutes_between(si.calendar_id, v_now, si.resolution_due_at);
        IF si.first_response_at IS NULL THEN
            v_rem_first := cases.business_minutes_between(si.calendar_id, v_now, si.first_response_due_at);
        END IF;
        UPDATE cases.sla_instances
           SET is_paused = true, paused_at = v_now,
               pause_remaining_resolution_minutes = v_rem_res, pause_remaining_first_minutes = v_rem_first
         WHERE tenant_id = si.tenant_id AND id = si.id;
        INSERT INTO cases.sla_pause_events (tenant_id, sla_instance_id, case_id, paused_at, pause_status, paused_by_user_id,
                                            remaining_resolution_minutes, remaining_first_minutes)
        VALUES (si.tenant_id, si.id, NEW.id, v_now, NEW.status, platform.current_actor_id(), v_rem_res, v_rem_first);
    ELSIF si.is_paused AND NOT (NEW.status = ANY (COALESCE(v_pause_statuses, '{}'))) THEN
        -- Plazo ya vencido al pausar (restante <= 0): el vencimiento no se mueve.
        v_new_res := CASE WHEN si.pause_remaining_resolution_minutes > 0
                          THEN cases.business_add_minutes(si.calendar_id, v_now, si.pause_remaining_resolution_minutes)
                          ELSE si.resolution_due_at END;
        v_new_first := CASE WHEN si.first_response_at IS NULL AND si.pause_remaining_first_minutes > 0
                            THEN cases.business_add_minutes(si.calendar_id, v_now, si.pause_remaining_first_minutes)
                            ELSE si.first_response_due_at END;
        UPDATE cases.sla_instances
           SET is_paused = false, paused_at = NULL,
               paused_duration_sec = paused_duration_sec + GREATEST(0, EXTRACT(EPOCH FROM (v_now - si.paused_at)))::int,
               paused_business_minutes = paused_business_minutes + cases.business_minutes_between(si.calendar_id, si.paused_at, v_now),
               resolution_due_at = v_new_res, first_response_due_at = v_new_first,
               pause_remaining_resolution_minutes = NULL, pause_remaining_first_minutes = NULL
         WHERE tenant_id = si.tenant_id AND id = si.id;
        UPDATE cases.sla_pause_events
           SET resumed_at = v_now, resume_status = NEW.status, resumed_by_user_id = platform.current_actor_id(),
               business_minutes_paused = cases.business_minutes_between(si.calendar_id, si.paused_at, v_now)
         WHERE tenant_id = si.tenant_id AND sla_instance_id = si.id AND resumed_at IS NULL;
        NEW.due_at := v_new_res;
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_pqrs_sla_pause ON cases.pqrs_cases;
CREATE TRIGGER trg_pqrs_sla_pause BEFORE UPDATE OF status ON cases.pqrs_cases
    FOR EACH ROW EXECUTE FUNCTION cases.sla_pause_resume();

-- Estado SLA de un caso en un instante (consumido, restante, % y estado). p_at permite evaluar
-- en el tiempo del monitor y en pruebas deterministas.
CREATE OR REPLACE FUNCTION cases.sla_snapshot(p_case_id UUID, p_at TIMESTAMPTZ DEFAULT now())
RETURNS TABLE (
    calc_mode TEXT, state TEXT, policy_id UUID, policy_version INTEGER, policy_status TEXT,
    calendar_id UUID, calendar_version INTEGER, calendar_status TEXT, timezone TEXT,
    first_response_due_at TIMESTAMPTZ, resolution_due_at TIMESTAMPTZ, first_responded_at TIMESTAMPTZ,
    target_minutes NUMERIC, consumed_minutes NUMERIC, remaining_minutes NUMERIC, consumed_pct NUMERIC,
    warning_threshold_pct SMALLINT, is_paused BOOLEAN, paused_business_minutes NUMERIC, current_escalation_level SMALLINT
)
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog
AS $$
DECLARE
    c  RECORD;
    si RECORD;
    v_consumed NUMERIC;
    v_target NUMERIC;
BEGIN
    SELECT pc.status, pc.received_at, pc.due_at, pc.resolved_at, pc.first_responded_at, pc.sla_policy_id
      INTO c FROM cases.pqrs_cases pc WHERE pc.id = p_case_id;
    IF NOT FOUND THEN RETURN; END IF;
    SELECT * INTO si FROM cases.sla_instances s WHERE s.case_id = p_case_id;
    IF NOT FOUND THEN
        calc_mode := NULL; state := 'NO_SLA'; policy_id := c.sla_policy_id;
        RETURN NEXT; RETURN;
    END IF;
    calc_mode := si.calc_mode; policy_id := si.sla_policy_id; policy_version := si.policy_version; policy_status := si.policy_status;
    calendar_id := si.calendar_id; calendar_version := si.calendar_version; calendar_status := si.calendar_status;
    timezone := si.timezone; first_response_due_at := si.first_response_due_at; resolution_due_at := si.resolution_due_at;
    first_responded_at := COALESCE(si.first_response_at, c.first_responded_at); warning_threshold_pct := si.warning_threshold_pct;
    is_paused := si.is_paused; paused_business_minutes := si.paused_business_minutes;
    current_escalation_level := si.current_escalation_level;

    IF si.calc_mode = 'CALENDAR_MISSING' THEN
        state := CASE WHEN c.status IN ('RESOLVED', 'CLOSED', 'CANCELLED') THEN 'CLOSED_OR_RESOLVED' ELSE 'NO_CALENDAR' END;
        RETURN NEXT; RETURN;
    END IF;

    IF si.calc_mode = 'LEGACY_RUNNING_MINUTES' THEN
        resolution_due_at := COALESCE(si.resolution_due_at, c.due_at);
        v_target := EXTRACT(EPOCH FROM (resolution_due_at - c.received_at)) / 60.0;
        v_consumed := EXTRACT(EPOCH FROM (COALESCE(c.resolved_at, p_at) - c.received_at)) / 60.0;
    ELSE
        v_target := si.resolution_target_minutes;
        IF si.is_paused THEN
            v_consumed := v_target - COALESCE(si.pause_remaining_resolution_minutes, 0);
        ELSE
            v_consumed := v_target - cases.business_minutes_between(si.calendar_id, COALESCE(c.resolved_at, p_at), si.resolution_due_at);
        END IF;
    END IF;
    target_minutes := round(v_target, 2);
    consumed_minutes := round(v_consumed, 2);
    remaining_minutes := round(v_target - v_consumed, 2);
    consumed_pct := CASE WHEN v_target > 0 THEN round(100 * v_consumed / v_target, 2) END;

    state := CASE
        WHEN c.status IN ('RESOLVED', 'CLOSED') THEN CASE WHEN si.resolution_met IS FALSE THEN 'MISSED' ELSE 'MET' END
        WHEN c.status = 'CANCELLED' THEN 'CLOSED_OR_RESOLVED'
        WHEN si.is_paused THEN 'PAUSED'
        WHEN p_at >= resolution_due_at THEN 'BREACHED'
        WHEN si.calc_mode = 'LEGACY_RUNNING_MINUTES' AND p_at >= resolution_due_at - interval '4 hours' THEN 'AT_RISK'
        WHEN si.calc_mode = 'BUSINESS_CALENDAR' AND consumed_pct >= si.warning_threshold_pct THEN 'AT_RISK'
        ELSE 'ON_TRACK' END;
    RETURN NEXT;
END;
$$;

-- 5. Alertas SLA idempotentes ------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS cases.sla_alerts (
    tenant_id          UUID NOT NULL,
    id                 UUID NOT NULL DEFAULT gen_random_uuid(),
    case_id            UUID NOT NULL,
    sla_instance_id    UUID NOT NULL,
    alert_type         TEXT NOT NULL CHECK (alert_type IN (
                           'RESOLUTION_WARNING', 'RESOLUTION_BREACHED', 'FIRST_RESPONSE_OVERDUE', 'UNASSIGNED', 'ESCALATION')),
    escalation_level   SMALLINT NOT NULL DEFAULT 0,
    reference_due_at   TIMESTAMPTZ,
    evaluated_at       TIMESTAMPTZ NOT NULL,
    consumed_pct       NUMERIC,
    policy_id          UUID,
    policy_version     INTEGER,
    target_user_id     UUID,
    target_team_id     UUID,
    outbox_event_id    UUID,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, case_id) REFERENCES cases.pqrs_cases (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, sla_instance_id) REFERENCES cases.sla_instances (tenant_id, id) ON DELETE RESTRICT
);
-- Una alerta por caso, tipo, nivel y vencimiento de referencia (si el vencimiento cambia por una
-- reanudación, la alerta del nuevo plazo es otra).
CREATE UNIQUE INDEX IF NOT EXISTS ux_sla_alerts_once ON cases.sla_alerts
    (tenant_id, case_id, alert_type, escalation_level, COALESCE(reference_due_at, '-infinity'::timestamptz));
COMMENT ON TABLE cases.sla_alerts IS 'Fase 4: alertas SLA emitidas una sola vez (índice único). Append-only para API y worker.';

-- 6. Evidencia de radicación y respuesta --------------------------------------------------------
ALTER TABLE cases.case_communications ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'LEGACY_UNSPECIFIED';
ALTER TABLE cases.case_communications ADD COLUMN IF NOT EXISTS content_sha256 TEXT;
ALTER TABLE cases.case_communications ADD COLUMN IF NOT EXISTS content_ref TEXT;
ALTER TABLE cases.case_communications ADD COLUMN IF NOT EXISTS provider_name TEXT;
ALTER TABLE cases.case_communications ADD COLUMN IF NOT EXISTS provider_message_id TEXT;
ALTER TABLE cases.case_communications ADD COLUMN IF NOT EXISTS delivery_status TEXT NOT NULL DEFAULT 'LEGACY_UNVERIFIED';
ALTER TABLE cases.case_communications ADD COLUMN IF NOT EXISTS delivery_status_at TIMESTAMPTZ;
ALTER TABLE cases.case_communications ADD COLUMN IF NOT EXISTS notification_result TEXT;
ALTER TABLE cases.case_communications ADD COLUMN IF NOT EXISTS evidence_status TEXT NOT NULL DEFAULT 'LEGACY_UNVERIFIED';
ALTER TABLE cases.case_communications ADD COLUMN IF NOT EXISTS correlation_id TEXT;
ALTER TABLE cases.case_communications ALTER COLUMN kind SET DEFAULT 'NOTE';
ALTER TABLE cases.case_communications ALTER COLUMN delivery_status SET DEFAULT 'RECORDED_NOT_SENT';
ALTER TABLE cases.case_communications ALTER COLUMN evidence_status SET DEFAULT 'RECORDED';
ALTER TABLE cases.case_communications DROP CONSTRAINT IF EXISTS case_communications_kind_check;
ALTER TABLE cases.case_communications ADD CONSTRAINT case_communications_kind_check
    CHECK (kind IN ('FILING_RECEIPT', 'RESPONSE', 'INFO_REQUEST', 'CUSTOMER_MESSAGE', 'NOTE', 'LEGACY_UNSPECIFIED'));
ALTER TABLE cases.case_communications DROP CONSTRAINT IF EXISTS case_communications_delivery_check;
ALTER TABLE cases.case_communications ADD CONSTRAINT case_communications_delivery_check
    CHECK (delivery_status IN ('RECORDED_NOT_SENT', 'NOT_APPLICABLE', 'QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'LEGACY_UNVERIFIED'));
ALTER TABLE cases.case_communications DROP CONSTRAINT IF EXISTS case_communications_evidence_check;
ALTER TABLE cases.case_communications ADD CONSTRAINT case_communications_evidence_check
    CHECK (evidence_status IN ('RECORDED', 'LEGACY_UNVERIFIED')
           AND (evidence_status = 'LEGACY_UNVERIFIED' OR content_sha256 ~ '^[0-9a-f]{64}$'));
COMMENT ON COLUMN cases.case_communications.delivery_status IS
    'RECORDED_NOT_SENT = registrada en OmniContact, sin envío por proveedor (no hay proveedor aprobado). LEGACY_UNVERIFIED = fila anterior a la Fase 4.';

CREATE TABLE IF NOT EXISTS cases.case_communication_delivery_events (
    tenant_id            UUID NOT NULL,
    id                   UUID NOT NULL DEFAULT gen_random_uuid(),
    communication_id     UUID NOT NULL,
    case_id              UUID NOT NULL,
    delivery_status      TEXT NOT NULL CHECK (delivery_status IN ('QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED')),
    source               TEXT NOT NULL CHECK (source IN ('MANUAL', 'PROVIDER_CALLBACK')),
    provider_name        TEXT,
    provider_message_id  TEXT,
    provider_status_code TEXT,
    evidence_ref         TEXT,
    evidence_sha256      TEXT CHECK (evidence_sha256 IS NULL OR evidence_sha256 ~ '^[0-9a-f]{64}$'),
    recorded_by_user_id  UUID,
    occurred_at          TIMESTAMPTZ NOT NULL,
    correlation_id       TEXT,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, communication_id) REFERENCES cases.case_communications (tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, case_id) REFERENCES cases.pqrs_cases (tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS ix_comm_delivery_events ON cases.case_communication_delivery_events (tenant_id, communication_id, occurred_at);

-- Comunicación: inmutable salvo el estado de entrega (que solo cambia por un evento de entrega).
CREATE OR REPLACE FUNCTION cases.guard_case_communication()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'La evidencia de comunicación de un caso no se borra' USING ERRCODE = '42501';
    END IF;
    IF ROW(NEW.tenant_id, NEW.id, NEW.case_id, NEW.conversation_id, NEW.channel_type, NEW.direction, NEW.subject, NEW.body_text,
           NEW.sent_by_user_id, NEW.communicated_at, NEW.created_at, NEW.kind, NEW.content_sha256, NEW.content_ref,
           NEW.evidence_status, NEW.correlation_id, NEW.delivery_evidence_ref)
       IS DISTINCT FROM
       ROW(OLD.tenant_id, OLD.id, OLD.case_id, OLD.conversation_id, OLD.channel_type, OLD.direction, OLD.subject, OLD.body_text,
           OLD.sent_by_user_id, OLD.communicated_at, OLD.created_at, OLD.kind, OLD.content_sha256, OLD.content_ref,
           OLD.evidence_status, OLD.correlation_id, OLD.delivery_evidence_ref) THEN
        RAISE EXCEPTION 'La evidencia de comunicación es inmutable (solo cambia su estado de entrega)' USING ERRCODE = '42501';
    END IF;
    IF current_setting('cases.delivery_event', true) IS DISTINCT FROM 'on' THEN
        RAISE EXCEPTION 'El estado de entrega solo cambia registrando un evento de entrega' USING ERRCODE = '42501';
    END IF;
    IF OLD.provider_message_id IS NOT NULL AND NEW.provider_message_id IS DISTINCT FROM OLD.provider_message_id THEN
        RAISE EXCEPTION 'El ID del proveedor no se reemplaza' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_case_communications_guard ON cases.case_communications;
CREATE TRIGGER trg_case_communications_guard BEFORE UPDATE OR DELETE ON cases.case_communications
    FOR EACH ROW EXECUTE FUNCTION cases.guard_case_communication();

-- Al registrar una comunicación: primera respuesta (RESPONSE o INFO_REQUEST salientes) y auditoría.
CREATE OR REPLACE FUNCTION cases.on_case_communication_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
    IF NEW.evidence_status <> 'RECORDED' THEN
        RAISE EXCEPTION 'Una comunicación nueva debe registrarse con evidencia (hash del contenido)' USING ERRCODE = '23514';
    END IF;
    IF NEW.direction = 'OUTBOUND' AND NEW.kind IN ('RESPONSE', 'INFO_REQUEST') THEN
        UPDATE cases.pqrs_cases SET first_responded_at = NEW.communicated_at
         WHERE tenant_id = NEW.tenant_id AND id = NEW.case_id AND first_responded_at IS NULL;
        UPDATE cases.sla_instances
           SET first_response_at = NEW.communicated_at,
               first_response_met = CASE WHEN first_response_due_at IS NULL THEN NULL
                                         ELSE NEW.communicated_at <= first_response_due_at END
         WHERE tenant_id = NEW.tenant_id AND case_id = NEW.case_id AND first_response_at IS NULL;
    END IF;
    INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
    VALUES (NEW.tenant_id, CASE WHEN platform.current_actor_id() IS NULL THEN 'SYSTEM' ELSE 'USER' END, platform.current_actor_id(),
            'PQRS_COMMUNICATION_RECORDED', 'cases.case_communications', NEW.id::text,
            jsonb_build_object('caseId', NEW.case_id, 'kind', NEW.kind, 'direction', NEW.direction, 'channel', NEW.channel_type,
                               'contentSha256', NEW.content_sha256, 'deliveryStatus', NEW.delivery_status),
            platform.current_correlation_id());
    RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_case_communications_insert ON cases.case_communications;
CREATE TRIGGER trg_case_communications_insert AFTER INSERT ON cases.case_communications
    FOR EACH ROW EXECUTE FUNCTION cases.on_case_communication_insert();

-- Evento de entrega: actualiza el estado de la comunicación (sin retroceder) y lo audita.
-- SECURITY DEFINER: la API y el worker NO tienen UPDATE sobre case_communications; el estado de
-- entrega solo cambia por aquí. Filtra por el tenant de la fila insertada (que ya pasó RLS).
CREATE OR REPLACE FUNCTION cases.on_delivery_event_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
    v_rank_new INTEGER := array_position(ARRAY['QUEUED', 'SENT', 'DELIVERED', 'READ'], NEW.delivery_status);
    v_cur TEXT;
BEGIN
    SELECT delivery_status INTO v_cur FROM cases.case_communications
     WHERE tenant_id = NEW.tenant_id AND id = NEW.communication_id AND case_id = NEW.case_id FOR UPDATE;
    IF v_cur IS NULL THEN
        RAISE EXCEPTION 'La comunicación no pertenece al caso' USING ERRCODE = '23503';
    END IF;
    IF v_cur IN ('NOT_APPLICABLE', 'LEGACY_UNVERIFIED') THEN
        RAISE EXCEPTION 'La comunicación (%) no admite eventos de entrega', v_cur USING ERRCODE = '23514';
    END IF;
    PERFORM set_config('cases.delivery_event', 'on', true);
    UPDATE cases.case_communications
       SET delivery_status = CASE
               WHEN NEW.delivery_status = 'FAILED' THEN 'FAILED'
               WHEN COALESCE(array_position(ARRAY['QUEUED', 'SENT', 'DELIVERED', 'READ'], delivery_status), 0) < v_rank_new
                    THEN NEW.delivery_status
               ELSE delivery_status END,
           delivery_status_at = NEW.occurred_at,
           provider_name = COALESCE(provider_name, NEW.provider_name),
           provider_message_id = COALESCE(provider_message_id, NEW.provider_message_id),
           notification_result = NEW.delivery_status || COALESCE(' ' || NEW.provider_status_code, '')
     WHERE tenant_id = NEW.tenant_id AND id = NEW.communication_id;
    PERFORM set_config('cases.delivery_event', 'off', true);
    INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
    VALUES (NEW.tenant_id, CASE WHEN NEW.recorded_by_user_id IS NULL THEN 'SYSTEM' ELSE 'USER' END, NEW.recorded_by_user_id,
            'PQRS_COMMUNICATION_DELIVERY_RECORDED', 'cases.case_communications', NEW.communication_id::text,
            jsonb_build_object('caseId', NEW.case_id, 'status', NEW.delivery_status, 'source', NEW.source,
                               'providerMessageId', NEW.provider_message_id, 'evidenceSha256', NEW.evidence_sha256),
            platform.current_correlation_id());
    RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_delivery_events_insert ON cases.case_communication_delivery_events;
CREATE TRIGGER trg_delivery_events_insert AFTER INSERT ON cases.case_communication_delivery_events
    FOR EACH ROW EXECUTE FUNCTION cases.on_delivery_event_insert();

-- Filas existentes: marcadas como legado sin verificar (no se borran ni se completan)
UPDATE cases.case_communications SET kind = 'LEGACY_UNSPECIFIED'
 WHERE kind = 'NOTE' AND evidence_status = 'LEGACY_UNVERIFIED' AND content_sha256 IS NULL;

-- 7. Auditoría de cambios de configuración SLA (motivo en app.audit_reason) ----------------------
CREATE OR REPLACE FUNCTION cases.log_sla_config_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
    v_actor  UUID := platform.current_actor_id();
    v_action TEXT;
    v_after  JSONB;
    v_before JSONB;
BEGIN
    IF TG_TABLE_NAME = 'sla_policies' THEN
        v_after := jsonb_build_object('policyKey', NEW.policy_key, 'version', NEW.version, 'status', NEW.status,
            'jurisdiction', NEW.jurisdiction, 'pqrsType', NEW.pqrs_type, 'categoryId', NEW.category_id, 'priority', NEW.priority,
            'firstResponseMinutes', NEW.first_response_minutes, 'resolutionMinutes', NEW.resolution_minutes,
            'calendarCode', NEW.calendar_code, 'pauseOnStatuses', NEW.pause_on_statuses,
            'effectiveFrom', NEW.effective_from, 'effectiveTo', NEW.effective_to, 'approvalReference', NEW.approval_reference);
        v_action := 'SLA_POLICY_';
    ELSE
        v_after := jsonb_build_object('code', NEW.code, 'version', NEW.version, 'status', NEW.status, 'jurisdiction', NEW.jurisdiction,
            'timezone', NEW.timezone, 'effectiveFrom', NEW.effective_from, 'effectiveTo', NEW.effective_to,
            'approvalReference', NEW.approval_reference);
        v_action := 'BUSINESS_CALENDAR_';
    END IF;
    IF TG_OP = 'INSERT' THEN
        v_action := v_action || 'PROPOSED';
    ELSE
        IF NEW.status IS NOT DISTINCT FROM OLD.status AND NEW.effective_to IS NOT DISTINCT FROM OLD.effective_to THEN
            RETURN NULL;
        END IF;
        v_before := jsonb_build_object('status', OLD.status, 'effectiveTo', OLD.effective_to);
        v_action := v_action || CASE WHEN NEW.status IS DISTINCT FROM OLD.status THEN NEW.status ELSE 'SUPERSEDED' END;
    END IF;
    INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id,
                                    before_redacted, after_redacted, reason, correlation_id)
    VALUES (NEW.tenant_id, CASE WHEN v_actor IS NULL THEN 'SYSTEM' ELSE 'USER' END, v_actor, v_action,
            'cases.' || TG_TABLE_NAME, NEW.id::text, v_before, v_after,
            NULLIF(current_setting('app.audit_reason', true), ''), platform.current_correlation_id());
    RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_sla_policies_audit ON cases.sla_policies;
CREATE TRIGGER trg_sla_policies_audit AFTER INSERT OR UPDATE ON cases.sla_policies
    FOR EACH ROW EXECUTE FUNCTION cases.log_sla_config_change();
DROP TRIGGER IF EXISTS trg_business_calendars_audit ON cases.business_calendars;
CREATE TRIGGER trg_business_calendars_audit AFTER INSERT OR UPDATE ON cases.business_calendars
    FOR EACH ROW EXECUTE FUNCTION cases.log_sla_config_change();

-- 8. Panel de coordinación: estado SLA hábil (las columnas existentes se conservan) -----------------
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
    CASE WHEN snap.calc_mode = 'BUSINESS_CALENDAR' THEN ROUND(snap.remaining_minutes / 60.0, 2)
         ELSE ROUND(EXTRACT(EPOCH FROM (pc.due_at - now())) / 3600.0, 2) END AS sla_hours_remaining,
    CASE
        WHEN pc.status IN ('RESOLVED', 'CLOSED', 'CANCELLED') THEN 'CLOSED_OR_RESOLVED'
        WHEN snap.state IN ('NO_SLA') OR snap.state IS NULL THEN CASE WHEN pc.due_at IS NULL THEN 'NO_SLA'
                                                                      WHEN now() > pc.due_at THEN 'BREACHED'
                                                                      WHEN now() >= pc.due_at - interval '4 hours' THEN 'AT_RISK'
                                                                      ELSE 'ON_TRACK' END
        ELSE snap.state
    END AS sla_health_status,
    COALESCE(si.current_escalation_level, 0) AS escalation_level,
    COALESCE(wi_agg.open_work_items, 0) AS open_work_items,
    pc.jurisdiction,
    snap.calc_mode AS sla_calc_mode,
    snap.policy_id AS sla_policy_id,
    snap.policy_version AS sla_policy_version,
    snap.policy_status AS sla_policy_status,
    snap.calendar_version AS sla_calendar_version,
    snap.calendar_status AS sla_calendar_status,
    snap.timezone AS sla_timezone,
    snap.consumed_minutes AS sla_consumed_minutes,
    snap.remaining_minutes AS sla_remaining_minutes,
    snap.consumed_pct AS sla_consumed_pct,
    snap.is_paused AS sla_paused,
    snap.first_response_due_at,
    pc.first_responded_at
FROM cases.pqrs_cases pc
JOIN cases.case_categories cc
  ON cc.tenant_id = pc.tenant_id AND cc.id = pc.category_id
LEFT JOIN cases.sla_instances si
  ON si.tenant_id = pc.tenant_id AND si.case_id = pc.id
LEFT JOIN LATERAL cases.sla_snapshot(pc.id, now()) snap ON true
LEFT JOIN LATERAL (
    SELECT COUNT(*) AS open_work_items
    FROM cases.work_items wi
    WHERE wi.tenant_id = pc.tenant_id
      AND wi.case_id = pc.id
      AND wi.status NOT IN ('RESOLVED', 'CLOSED', 'CANCELLED')
) wi_agg ON true;

-- Organizaciones con casos abiertos con SLA hábil (el worker recorre solo esas; ids, sin datos)
CREATE OR REPLACE FUNCTION cases.sla_due_tenants()
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
    SELECT DISTINCT si.tenant_id
      FROM cases.sla_instances si
      JOIN cases.pqrs_cases pc ON pc.tenant_id = si.tenant_id AND pc.id = si.case_id
     WHERE si.calc_mode = 'BUSINESS_CALENDAR' AND pc.status NOT IN ('RESOLVED', 'CLOSED', 'CANCELLED')
$$;

-- 9. RLS, privilegios y permiso ----------------------------------------------------------------
DO $$
DECLARE
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['business_calendars', 'business_calendar_hours', 'business_calendar_exceptions',
                             'sla_pause_events', 'sla_alerts', 'case_communication_delivery_events']
    LOOP
        EXECUTE format('ALTER TABLE cases.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE cases.%I FORCE ROW LEVEL SECURITY', t);
        EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_%s ON cases.%I', t, t);
        EXECUTE format('CREATE POLICY tenant_isolation_%s ON cases.%I FOR ALL USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id())', t, t);
        EXECUTE format('GRANT SELECT ON cases.%I TO omnicontact_app, omnicontact_worker, omnicontact_analytics_ro', t);
    END LOOP;
END
$$;
-- API: propone/aprueba configuración (guardas), registra pausas vía trigger y evidencias
GRANT INSERT, UPDATE, DELETE ON cases.business_calendars, cases.business_calendar_hours, cases.business_calendar_exceptions
    TO omnicontact_app;
GRANT INSERT, UPDATE ON cases.sla_pause_events TO omnicontact_app, omnicontact_worker;
GRANT INSERT ON cases.case_communication_delivery_events TO omnicontact_app;
GRANT INSERT ON cases.sla_alerts TO omnicontact_worker;
REVOKE UPDATE, DELETE, TRUNCATE ON cases.sla_alerts FROM omnicontact_app, omnicontact_worker;
REVOKE UPDATE, DELETE, TRUNCATE ON cases.case_communication_delivery_events FROM omnicontact_app, omnicontact_worker;
REVOKE DELETE, TRUNCATE ON cases.sla_pause_events FROM omnicontact_app, omnicontact_worker;
REVOKE UPDATE, DELETE, TRUNCATE ON cases.case_communications FROM omnicontact_app, omnicontact_worker;
REVOKE ALL ON FUNCTION cases.on_delivery_event_insert() FROM PUBLIC;
REVOKE DELETE, TRUNCATE ON cases.sla_instances FROM omnicontact_app, omnicontact_worker;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON cases.business_calendars, cases.business_calendar_hours,
    cases.business_calendar_exceptions FROM omnicontact_worker;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON cases.sla_policies FROM omnicontact_worker;
REVOKE ALL ON FUNCTION cases.sla_due_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cases.sla_due_tenants() TO omnicontact_worker;
GRANT EXECUTE ON FUNCTION cases.calendar_working_time(UUID, TIMESTAMPTZ, TIMESTAMPTZ), cases.business_minutes_between(UUID, TIMESTAMPTZ, TIMESTAMPTZ),
    cases.business_add_minutes(UUID, TIMESTAMPTZ, NUMERIC), cases.sla_snapshot(UUID, TIMESTAMPTZ)
    TO omnicontact_app, omnicontact_worker, omnicontact_analytics_ro;

INSERT INTO iam.permissions (code, domain, action, description, is_sensitive)
VALUES ('cases.sla.manage', 'cases', 'manage',
        'Proponer y aprobar (cuatro ojos) calendarios laborales y políticas SLA versionadas', true)
ON CONFLICT (code) DO NOTHING;
INSERT INTO iam.role_permissions (tenant_id, role_id, permission_id)
SELECT r.tenant_id, r.id, p.id
  FROM iam.roles r CROSS JOIN iam.permissions p
 WHERE r.code IN ('TENANT_ADMIN', 'SUPERVISOR') AND r.is_system_role = true AND p.code = 'cases.sla.manage'
ON CONFLICT (tenant_id, role_id, permission_id) DO NOTHING;

COMMIT;
