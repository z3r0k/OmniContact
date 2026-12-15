-- ============================================================================
-- 45_shared_rate_limit.sql — corrección M26-004 (límite de intentos compartido)
-- ----------------------------------------------------------------------------
-- Antes: cada instancia de la API contaba los intentos en su memoria; con varias réplicas, quien repartía
-- sus intentos entre ellas multiplicaba su cupo. Desde esta versión el contador está en PostgreSQL.
--  * Tabla UNLOGGED: no genera WAL ni se replica. Tras una caída o una conmutación los contadores empiezan de
--    cero (se pierde como mucho una ventana, de 15 minutos o menos). Es aceptable para un límite de abuso.
--  * Solo se guarda una huella SHA-256 (IP, ruta y límite) calculada por la API; nunca la IP.
--  * La API no lee ni escribe la tabla: solo ejecuta platform.rate_limit_hit.
--  * Ventana deslizante aproximada: intentos de la ventana actual + los de la anterior ponderados por la
--    parte que aún se solapa.
-- Reversión: 45_shared_rate_limit.down.sql (la API vuelve a contar en memoria si la función no existe).
-- ============================================================================
BEGIN;

CREATE UNLOGGED TABLE IF NOT EXISTS platform.rate_limit_counters (
    bucket_key   TEXT        NOT NULL CHECK (bucket_key ~ '^[0-9a-f]{64}$'),
    window_ms    INT         NOT NULL CHECK (window_ms BETWEEN 1000 AND 86400000),
    window_start TIMESTAMPTZ NOT NULL,
    hits         INT         NOT NULL DEFAULT 1 CHECK (hits > 0),
    PRIMARY KEY (bucket_key, window_ms, window_start)
);
CREATE INDEX IF NOT EXISTS ix_rate_limit_counters_window ON platform.rate_limit_counters (window_start);
REVOKE ALL ON platform.rate_limit_counters FROM PUBLIC;

CREATE OR REPLACE FUNCTION platform.rate_limit_hit(p_key TEXT, p_window_ms INT)
RETURNS INT
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_now     NUMERIC := extract(epoch FROM clock_timestamp()) * 1000;
    v_start_n NUMERIC;
    v_start   TIMESTAMPTZ;
    v_cur     INT;
    v_prev    INT;
BEGIN
    IF p_key IS NULL OR p_key !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'Clave de límite inválida' USING ERRCODE = '22023';
    END IF;
    IF p_window_ms IS NULL OR p_window_ms NOT BETWEEN 1000 AND 86400000 THEN
        RAISE EXCEPTION 'Ventana de límite inválida' USING ERRCODE = '22023';
    END IF;
    v_start_n := floor(v_now / p_window_ms) * p_window_ms;
    v_start := to_timestamp(v_start_n / 1000);

    INSERT INTO platform.rate_limit_counters AS c (bucket_key, window_ms, window_start, hits)
    VALUES (p_key, p_window_ms, v_start, 1)
    ON CONFLICT (bucket_key, window_ms, window_start) DO UPDATE SET hits = c.hits + 1
    RETURNING c.hits INTO v_cur;

    SELECT hits INTO v_prev FROM platform.rate_limit_counters
     WHERE bucket_key = p_key AND window_ms = p_window_ms AND window_start = to_timestamp((v_start_n - p_window_ms) / 1000);

    -- Limpieza ocasional de ventanas vencidas (la ventana más larga admitida es de un día)
    IF random() < 0.01 THEN
        DELETE FROM platform.rate_limit_counters WHERE window_start < clock_timestamp() - interval '2 days';
    END IF;

    RETURN v_cur + ceil(COALESCE(v_prev, 0) * (1 - (v_now - v_start_n) / p_window_ms))::INT;
END;
$$;

REVOKE ALL ON FUNCTION platform.rate_limit_hit(TEXT, INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.rate_limit_hit(TEXT, INT) TO omnicontact_app;

COMMIT;
