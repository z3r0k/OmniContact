-- Reversión de 43_ai_sent_text_from_delivery.sql. Conserva los textos ya copiados (son hechos).
-- Con esta versión del código y sin el disparador, final_sent_text queda vacío también tras enviar.
BEGIN;
DROP TRIGGER IF EXISTS trg_outdel_ai_sent_text ON channel.outbound_deliveries;
DROP FUNCTION IF EXISTS channel.record_ai_sent_text();
COMMENT ON COLUMN ai.ai_interactions.final_sent_text IS NULL;
COMMIT;
