-- =====================================================================================
-- 31 — Búsqueda léxica por coincidencia parcial (OR) en knowledge.search_chunks_hybrid
-- Fase 7 (mejora de recuperación autorizada por el usuario, 2026-12-07).
--
-- Antes: websearch_to_tsquery exigía TODAS las palabras de la pregunta en el fragmento, así que
-- preguntas naturales («me cobraron dos veces… ¿cuándo me devuelven?») no encontraban nada y el
-- ranking quedaba en manos de vectores de desarrollo no semánticos.
-- Ahora: cualquier término de la pregunta cuenta; ts_rank_cd ordena por cobertura y densidad.
-- Además, la rama léxica ya no exige vector del modelo consultado (LEFT JOIN): permite cambiar de
-- modelo de embeddings sin que lo no reindexado desaparezca de la búsqueda.
-- Sin cambios: firma, columnas devueltas, filtros de tenant/estado/vigencia/ACL/cola/canal ANTES
-- del ranking, fusión RRF y permisos. Reversión: 31_knowledge_lexical_or_search.down.sql.
-- Idempotente (CREATE OR REPLACE).
-- =====================================================================================
BEGIN;

CREATE OR REPLACE FUNCTION knowledge.search_chunks_hybrid(p_tenant_id uuid, p_query_text text, p_query_embedding vector, p_embedding_model text, p_actor_roles text[] DEFAULT '{}'::text[], p_queue_id uuid DEFAULT NULL::uuid, p_channel_type channel.channel_type DEFAULT NULL::channel.channel_type, p_limit integer DEFAULT 8, p_rrf_k integer DEFAULT 60)
 RETURNS TABLE(chunk_id uuid, document_id uuid, document_version_id uuid, document_title text, version_number integer, section_title text, page_number integer, sheet_name text, cell_range text, content_text text, vector_similarity numeric, lexical_rank numeric, rrf_score numeric)
 LANGUAGE sql
 STABLE
AS $function$
    WITH lexical_query AS (
        -- Script 31: OR de los términos de la pregunta (antes: AND estricto de websearch).
        -- plainto_tsquery normaliza y descarta palabras vacías; se reemplaza AND por OR. Sin términos → NULL (sin coincidencias).
        SELECT NULLIF(replace(plainto_tsquery('spanish', p_query_text)::text, ' & ', ' | '), '')::tsquery AS tsq
    ),
    eligible_chunks AS (
        -- Filtrado estricto de tenant, vigencia, estado PUBLISHED y ACL ANTES de rankear
        SELECT
            c.id AS chunk_id,
            c.document_id,
            c.document_version_id,
            v.title AS document_title,
            v.version_number,
            c.section_title,
            c.page_number,
            c.sheet_name,
            c.cell_range,
            c.content_text,
            c.content_tsv,
            e.embedding
        FROM knowledge.document_chunks c
        -- Script 31: LEFT JOIN. Un fragmento sin vector del modelo consultado sigue siendo recuperable por texto;
        -- solo la rama vectorial exige vector. (Antes un cambio de modelo de embeddings ocultaba todo lo no reindexado.)
        LEFT JOIN knowledge.document_chunk_embeddings e
          ON e.tenant_id = c.tenant_id
         AND e.chunk_id = c.id
         AND e.is_active = true
         AND e.embedding_model_version = p_embedding_model
        JOIN knowledge.knowledge_document_versions v
          ON v.tenant_id = c.tenant_id
         AND v.id = c.document_version_id
        WHERE c.tenant_id = p_tenant_id
          AND c.is_active = true
          AND v.status = 'PUBLISHED'
          AND v.valid_from <= now()
          AND (v.valid_to IS NULL OR v.valid_to > now())
          AND (cardinality(v.allowed_roles) = 0 OR v.allowed_roles && p_actor_roles)
          AND (p_queue_id IS NULL OR cardinality(v.allowed_queues) = 0 OR p_queue_id = ANY(v.allowed_queues))
          AND (p_channel_type IS NULL OR cardinality(v.allowed_channels) = 0 OR p_channel_type = ANY(v.allowed_channels))
    ),
    vector_ranked AS (
        SELECT
            ec.chunk_id,
            (1 - (ec.embedding <=> p_query_embedding))::numeric AS vec_sim,
            ROW_NUMBER() OVER (ORDER BY ec.embedding <=> p_query_embedding ASC) AS vec_rank
        FROM eligible_chunks ec
        WHERE ec.embedding IS NOT NULL
        ORDER BY ec.embedding <=> p_query_embedding ASC
        LIMIT GREATEST(p_limit * 4, 20)
    ),
    lexical_ranked AS (
        SELECT
            ec.chunk_id,
            ts_rank_cd(ec.content_tsv, lq.tsq)::numeric AS lex_sim,
            ROW_NUMBER() OVER (ORDER BY ts_rank_cd(ec.content_tsv, lq.tsq) DESC) AS lex_rank
        FROM eligible_chunks ec
        CROSS JOIN lexical_query lq
        WHERE lq.tsq IS NOT NULL AND ec.content_tsv @@ lq.tsq
        ORDER BY lex_sim DESC
        LIMIT GREATEST(p_limit * 4, 20)
    ),
    fused AS (
        SELECT
            COALESCE(vr.chunk_id, lr.chunk_id) AS chunk_id,
            COALESCE(vr.vec_sim, 0)::numeric(8,5) AS vector_similarity,
            COALESCE(lr.lex_sim, 0)::numeric(8,5) AS lexical_rank,
            (
                COALESCE(1.0 / (p_rrf_k + vr.vec_rank), 0) +
                COALESCE(1.0 / (p_rrf_k + lr.lex_rank), 0)
            )::numeric(10,6) AS rrf_score
        FROM vector_ranked vr
        FULL OUTER JOIN lexical_ranked lr ON lr.chunk_id = vr.chunk_id
    )
    SELECT
        ec.chunk_id,
        ec.document_id,
        ec.document_version_id,
        ec.document_title,
        ec.version_number,
        ec.section_title,
        ec.page_number,
        ec.sheet_name,
        ec.cell_range,
        ec.content_text,
        f.vector_similarity,
        f.lexical_rank,
        f.rrf_score
    FROM fused f
    JOIN eligible_chunks ec ON ec.chunk_id = f.chunk_id
    ORDER BY f.rrf_score DESC, f.vector_similarity DESC
    LIMIT p_limit;
$function$;

COMMENT ON FUNCTION knowledge.search_chunks_hybrid(uuid, text, vector, text, text[], uuid, channel.channel_type, integer, integer) IS 
    'Búsqueda híbrida (vector + léxica OR) con filtros de tenant, estado, vigencia, ACL, cola y canal aplicados antes del ranking. Script 31.';

COMMIT;
