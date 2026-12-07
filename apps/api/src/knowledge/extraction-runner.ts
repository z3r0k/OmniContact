/**
 * Proceso hijo de extracción (Fase 6, tarea 5). Lo lanza `runExtractionIsolated` con límite de
 * memoria (--max-old-space-size), tiempo máximo y un entorno SIN secretos (solo PATH). Recibe un
 * archivo por IPC, extrae y termina: nunca procesa dos archivos en el mismo proceso.
 */
import { extractDocument, ExtractionError, ExtractOptions } from './extractors';
import type { DocFormat } from './inspection';

interface Request {
  format: DocFormat;
  data: Buffer | Uint8Array;
  options: ExtractOptions;
}

process.once('message', (msg: Request) => {
  void (async () => {
    try {
      const result = await extractDocument(msg.format, Buffer.from(msg.data), msg.options);
      process.send!({ ok: true, result }, () => process.exit(0));
    } catch (err) {
      const code = err instanceof ExtractionError ? err.code : 'EXTRACTION_FAILED';
      process.send!({ ok: false, code, message: (err as Error).message?.slice(0, 300) ?? String(err) }, () => process.exit(0));
    }
  })();
});
