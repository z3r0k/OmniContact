/**
 * Interfaz de embeddings (Fase 6, tarea 10). La Fase 7 conectará el proveedor real
 * implementando `EmbeddingProvider` y registrándolo en knowledge.embedding_models con
 * is_production = true y su proveedor aprobado.
 *
 * Hoy solo existe `DevDeterministicEmbeddings`: vectores DETERMINISTAS por palabras clave,
 * alineados con los vectores del seed. NO son embeddings de un modelo y no se presentan como
 * productivos (is_production = false en la base y en las respuestas de la API).
 */
export interface EmbeddingProvider {
  /** Código registrado en knowledge.embedding_models. */
  readonly modelCode: string;
  readonly dimensions: number;
  readonly isProduction: boolean;
  embed(texts: string[]): Promise<number[][]>;
}

export const DEV_EMBEDDING_MODEL = 'DEV_DETERMINISTIC_1536_V0';

export function deterministicVector(text: string): number[] {
  const lower = text.toLowerCase();
  const v1 = /reembolso|cobro|duplicado|devoluci/.test(lower) ? 0.94 : /fraude|disputa|bloqueo/.test(lower) ? 0.70 : 0.15;
  const v2 = /fraude|disputa|cargo/.test(lower) ? 0.65 : /reembolso|tarjeta/.test(lower) ? 0.26 : 0.20;
  const v3 = /token|otp|biometr|activ/.test(lower) ? 0.95 : 0.08;
  return [v1, v2, v3, ...Array.from({ length: 1533 }, () => 0.001)];
}

export class DevDeterministicEmbeddings implements EmbeddingProvider {
  readonly modelCode = DEV_EMBEDDING_MODEL;
  readonly dimensions = 1536;
  readonly isProduction = false;

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map(deterministicVector);
  }
}

export const toPgVector = (v: number[]): string => `[${v.join(',')}]`;

/** Proveedor activo. Sin proveedor aprobado (Fase 7) es el determinista de desarrollo. */
export function loadEmbeddingProvider(): EmbeddingProvider {
  return new DevDeterministicEmbeddings();
}
