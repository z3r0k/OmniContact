-- ============================================================================
-- 43_ai_sent_text_from_delivery.sql — corrección F13-14 del dictamen Go-Live
-- ----------------------------------------------------------------------------
-- Aprobar una sugerencia de la IA rellenaba ai.ai_interactions.final_sent_text aunque no saliera nada.
-- Desde esta versión la aplicación no escribe esa columna al aprobar: la escribe la base cuando la entrega
-- del mensaje enlazado (conversation.messages.ai_interaction_id) consta como enviada, con el texto que salió.
--  * En cola, bloqueada, fallida o sin confirmar: la columna queda vacía.
--  * Si la misma sugerencia se usa en varios mensajes, se conserva el primero que salió.
--  * Los datos anteriores no se tocan.
-- Reversión: 43_ai_sent_text_from_delivery.down.sql (los textos ya copiados se conservan).
-- ============================================================================
BEGIN;

CREATE OR REPLACE FUNCTION channel.record_ai_sent_text()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
    UPDATE ai.ai_interactions i
       SET final_sent_text = m.body_text
      FROM conversation.messages m
     WHERE m.tenant_id = NEW.tenant_id AND m.id = NEW.message_id AND m.created_at = NEW.message_created_at
       AND m.conversation_id = NEW.conversation_id AND m.direction = 'OUTBOUND'
       AND i.tenant_id = m.tenant_id AND i.id = m.ai_interaction_id AND i.conversation_id = m.conversation_id
       AND i.final_sent_text IS NULL;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION channel.record_ai_sent_text() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_outdel_ai_sent_text ON channel.outbound_deliveries;
CREATE TRIGGER trg_outdel_ai_sent_text AFTER INSERT OR UPDATE OF status ON channel.outbound_deliveries
    FOR EACH ROW WHEN (NEW.status IN ('SENT', 'DELIVERED', 'READ'))
    EXECUTE FUNCTION channel.record_ai_sent_text();

COMMENT ON COLUMN ai.ai_interactions.final_sent_text IS
    'Texto que salió hacia el cliente, con los cambios de la persona. Lo escribe la base al constar el envío (F13-14); vacío si no salió.';

COMMIT;
