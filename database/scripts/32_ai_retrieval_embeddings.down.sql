-- Reversión del script 32. Se niega si ya hay vectores del modelo registrado por el 32: son índice
-- derivado, pero borrarlos requiere decisión explícita (DELETE como superusuario, documentado en el runbook).
BEGIN;

DO $$
DECLARE n bigint;
BEGIN
    SELECT count(*) INTO n FROM knowledge.document_chunk_embeddings WHERE embedding_model_version = 'GEMINI_EMBEDDING_001_1536';
    IF n > 0 THEN
        RAISE EXCEPTION 'Reversión rechazada: hay % vectores GEMINI_EMBEDDING_001_1536. Elimínelos de forma explícita o restaure el respaldo.', n;
    END IF;
END
$$;

CREATE OR REPLACE FUNCTION knowledge.guard_chunk()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE
    v RECORD;
BEGIN
    IF knowledge.session_is_superuser() THEN
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    END IF;
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Los fragmentos no se eliminan: se desactivan con su versión' USING ERRCODE = '55000';
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NOT (OLD.is_active AND NOT NEW.is_active)
           OR (to_jsonb(NEW) - 'is_active' - 'content_tsv') IS DISTINCT FROM (to_jsonb(OLD) - 'is_active' - 'content_tsv') THEN
            RAISE EXCEPTION 'Un fragmento es inmutable; solo puede desactivarse' USING ERRCODE = '55000';
        END IF;
        RETURN NEW;
    END IF;
    SELECT status, data_origin, allowed_roles, allowed_queues, allowed_channels INTO v
      FROM knowledge.knowledge_document_versions WHERE tenant_id = NEW.tenant_id AND id = NEW.document_version_id;
    IF v.status NOT IN ('DRAFT', 'PROCESSING') THEN
        RAISE EXCEPTION 'Solo se fragmenta una versión en borrador o procesamiento (estado %)', v.status USING ERRCODE = '55000';
    END IF;
    IF TG_TABLE_NAME = 'document_chunks' THEN
        -- La ACL de cada fragmento es la de su versión (no se puede ampliar fragmento a fragmento)
        NEW.allowed_roles := v.allowed_roles;
        NEW.allowed_queues := v.allowed_queues;
        NEW.allowed_channels := v.allowed_channels;
    END IF;
    RETURN NEW;
END;
$function$;

ALTER TABLE ai.ai_tenant_controls
    DROP CONSTRAINT IF EXISTS ck_aitc_embedding_pair,
    DROP CONSTRAINT IF EXISTS fk_aitc_embedding_model,
    DROP CONSTRAINT IF EXISTS fk_aitc_embedding_deployment,
    DROP COLUMN IF EXISTS embedding_model_code,
    DROP COLUMN IF EXISTS embedding_deployment_id;

DELETE FROM knowledge.embedding_models m
 WHERE m.code = 'GEMINI_EMBEDDING_001_1536'
   AND NOT EXISTS (SELECT 1 FROM knowledge.knowledge_document_versions v WHERE v.embedding_model_version = m.code);

COMMIT;
