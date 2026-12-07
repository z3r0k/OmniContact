-- =====================================================================================
-- 32 — Embeddings reales por tenant (Fase 7, decisión del usuario 2026-12-07: desbloquear con Google)
--
-- 1. Registra el modelo GEMINI_EMBEDDING_001_1536 (gemini-embedding-001, 1536 dimensiones,
--    normalizado L2) como NO productivo: se usa con un proveedor SANDBOX_SYNTHETIC_ONLY.
-- 2. ai.ai_tenant_controls: despliegue de embeddings y modelo registrado que usa la recuperación
--    del tenant (ambos o ninguno). Sin configuración → vectores de desarrollo (no semánticos).
-- 3. knowledge.guard_chunk: permite AÑADIR vectores de otro modelo registrado a versiones ya
--    revisadas/publicadas (reindexación). Contenido, ACL y vectores existentes siguen inmutables.
-- Requiere 29, 30 y 31. Idempotente. Reversión: 32_ai_retrieval_embeddings.down.sql.
-- =====================================================================================
BEGIN;

INSERT INTO knowledge.embedding_models (code, dimensions, is_production, provider_ref, description)
VALUES ('GEMINI_EMBEDDING_001_1536', 1536, false, 'gemini-embedding-001',
        'Google gemini-embedding-001 (outputDimensionality=1536, normalizado L2). No productivo: solo con proveedor SANDBOX_SYNTHETIC_ONLY y datos sintéticos.')
ON CONFLICT (code) DO NOTHING;

ALTER TABLE ai.ai_tenant_controls
    ADD COLUMN IF NOT EXISTS embedding_deployment_id UUID,
    ADD COLUMN IF NOT EXISTS embedding_model_code TEXT;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_aitc_embedding_deployment') THEN
        ALTER TABLE ai.ai_tenant_controls
            ADD CONSTRAINT fk_aitc_embedding_deployment FOREIGN KEY (tenant_id, embedding_deployment_id)
                REFERENCES ai.ai_model_deployments (tenant_id, id) ON DELETE RESTRICT,
            ADD CONSTRAINT fk_aitc_embedding_model FOREIGN KEY (embedding_model_code)
                REFERENCES knowledge.embedding_models (code) ON DELETE RESTRICT,
            ADD CONSTRAINT ck_aitc_embedding_pair CHECK ((embedding_deployment_id IS NULL) = (embedding_model_code IS NULL));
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
    SELECT status, data_origin, allowed_roles, allowed_queues, allowed_channels, embedding_model_version INTO v
      FROM knowledge.knowledge_document_versions WHERE tenant_id = NEW.tenant_id AND id = NEW.document_version_id;
    -- Script 32: reindexación con OTRO modelo de embeddings registrado. El vector es un índice derivado,
    -- no contenido: se admite sobre versiones ya revisadas/publicadas si el fragmento pertenece a la
    -- versión, está activo y el modelo no es el original de la versión. El texto sigue inmutable.
    -- (IF anidados: PL/pgSQL no garantiza cortocircuito y document_chunks no tiene embedding_model_version)
    IF TG_TABLE_NAME = 'document_chunk_embeddings' AND v.status IN ('IN_REVIEW', 'APPROVED', 'PUBLISHED') THEN
        IF (to_jsonb(NEW) ->> 'embedding_model_version') IS DISTINCT FROM v.embedding_model_version THEN
            IF NOT EXISTS (SELECT 1 FROM knowledge.document_chunks ch
                           WHERE ch.tenant_id = NEW.tenant_id AND ch.id = NEW.chunk_id
                             AND ch.document_version_id = NEW.document_version_id AND ch.is_active) THEN
                RAISE EXCEPTION 'El fragmento no pertenece a la versión o no está activo' USING ERRCODE = '55000';
            END IF;
            RETURN NEW;
        END IF;
    END IF;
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

COMMENT ON COLUMN ai.ai_tenant_controls.embedding_deployment_id IS
    'Despliegue EMBEDDING usado para vectorizar preguntas y reindexar fragmentos del tenant (script 32).';

COMMIT;
