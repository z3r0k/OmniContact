import { AdapterKind, classifyHttpStatus, FetchLike, LlmProviderError, safeErrorMessage } from './llm-provider';

/**
 * Fase 7 (script 32) — Adaptadores de EMBEDDINGS neutrales por HTTP (sin SDK).
 *   - GEMINI_GENERATE_CONTENT  → models/{modelo}:batchEmbedContents (taskType RETRIEVAL_DOCUMENT / RETRIEVAL_QUERY,
 *                                outputDimensionality)
 *   - OPENAI_CHAT_COMPLETIONS  → /embeddings (OpenAI y compatibles; parámetro `dimensions`)
 *   - ANTHROPIC_MESSAGES       → sin API de embeddings: no soportado.
 * Los vectores se normalizan (L2) y se verifica su dimensión; nunca se rellenan ni recortan en silencio.
 */

export type EmbeddingTask = 'DOCUMENT' | 'QUERY';

export interface EmbeddingProvider {
  readonly adapterKind: AdapterKind;
  readonly model: string;
  readonly dimensions: number;
  embed(texts: string[], task: EmbeddingTask): Promise<{ vectors: number[][]; latencyMs: number; attempts: number; requests: number }>;
}

export interface EmbeddingProviderConfig {
  adapterKind: AdapterKind;
  baseUrl: string;
  model: string;
  apiKey: string;
  dimensions: number;
  timeoutMs?: number;
  maxRetries?: number;
  batchSize?: number;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

export const EMBEDDING_ADAPTERS: readonly AdapterKind[] = ['GEMINI_GENERATE_CONTENT', 'OPENAI_CHAT_COMPLETIONS'];

const trimSlash = (u: string) => u.replace(/\/+$/, '');
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

export function l2normalize(v: number[]): number[] {
  const n = Math.sqrt(v.reduce((a, x) => a + x * x, 0));
  if (!Number.isFinite(n) || n === 0) throw new LlmProviderError('INVALID_RESPONSE', 'vector nulo o no numérico');
  return v.map((x) => x / n);
}

interface Spec {
  url(base: string, model: string): string;
  headers(key: string): Record<string, string>;
  body(model: string, texts: string[], task: EmbeddingTask, dims: number): unknown;
  parse(json: unknown): number[][];
}

const GEMINI: Spec = {
  url: (base, model) => `${trimSlash(base)}/models/${encodeURIComponent(model)}:batchEmbedContents`,
  headers: (key) => ({ 'Content-Type': 'application/json', 'x-goog-api-key': key }),
  body: (model, texts, task, dims) => ({
    requests: texts.map((t) => ({
      model: `models/${model}`,
      content: { parts: [{ text: t }] },
      taskType: task === 'QUERY' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT',
      outputDimensionality: dims,
    })),
  }),
  parse: (json) => ((obj(json).embeddings as unknown[]) ?? []).map((e) => (obj(e).values as number[]) ?? []),
};

const OPENAI: Spec = {
  url: (base) => `${trimSlash(base)}/embeddings`,
  headers: (key) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }),
  body: (model, texts, _task, dims) => ({ model, input: texts, dimensions: dims }),
  parse: (json) =>
    ((obj(json).data as unknown[]) ?? [])
      .map((d) => obj(d))
      .sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0))
      .map((d) => (d.embedding as number[]) ?? []),
};

const SPECS: Partial<Record<AdapterKind, Spec>> = { GEMINI_GENERATE_CONTENT: GEMINI, OPENAI_CHAT_COMPLETIONS: OPENAI };

export function createEmbeddingProvider(cfg: EmbeddingProviderConfig): EmbeddingProvider {
  const spec = SPECS[cfg.adapterKind];
  if (!spec) throw new LlmProviderError('BAD_REQUEST', `El protocolo ${cfg.adapterKind} no ofrece embeddings`);
  const fetchImpl: FetchLike = cfg.fetchImpl ?? ((url, init) => fetch(url, init) as unknown as ReturnType<FetchLike>);
  const sleep = cfg.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const maxRetries = Math.max(0, Math.min(cfg.maxRetries ?? 2, 4));
  const batchSize = Math.max(1, Math.min(cfg.batchSize ?? 50, 100));
  const timeoutMs = cfg.timeoutMs ?? 30_000;

  async function call(texts: string[], task: EmbeddingTask): Promise<{ vectors: number[][]; attempts: number }> {
    const url = spec!.url(cfg.baseUrl, cfg.model);
    const body = JSON.stringify(spec!.body(cfg.model, texts, task, cfg.dimensions));
    let lastError: LlmProviderError | null = null;
    for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetchImpl(url, { method: 'POST', headers: spec!.headers(cfg.apiKey), body, signal: ctrl.signal });
        const text = await res.text();
        if (res.status >= 200 && res.status < 300) {
          let json: unknown;
          try {
            json = JSON.parse(text);
          } catch {
            throw new LlmProviderError('INVALID_RESPONSE', 'respuesta de embeddings no es JSON', res.status, attempt);
          }
          const vectors = spec!.parse(json);
          if (vectors.length !== texts.length) {
            throw new LlmProviderError('INVALID_RESPONSE', `se esperaban ${texts.length} vectores y llegaron ${vectors.length}`, res.status, attempt);
          }
          for (const v of vectors) {
            if (!Array.isArray(v) || v.length !== cfg.dimensions || v.some((x) => typeof x !== 'number' || !Number.isFinite(x))) {
              throw new LlmProviderError('INVALID_RESPONSE', `dimensión distinta de ${cfg.dimensions} o valores no numéricos`, res.status, attempt);
            }
          }
          return { vectors: vectors.map(l2normalize), attempts: attempt };
        }
        lastError = new LlmProviderError(classifyHttpStatus(res.status), safeErrorMessage(text), res.status, attempt);
        if (!lastError.retryable) throw lastError;
      } catch (err) {
        if (err instanceof LlmProviderError && !err.retryable) throw err;
        lastError = err instanceof LlmProviderError ? err
          : ctrl.signal.aborted ? new LlmProviderError('TIMEOUT', `sin respuesta en ${timeoutMs} ms`, null, attempt)
          : new LlmProviderError('NETWORK', 'fallo de red hacia el proveedor de embeddings', null, attempt);
        if (lastError.code === 'TIMEOUT') throw lastError;
      } finally {
        clearTimeout(timer);
      }
      if (attempt <= maxRetries) await sleep(400 * 2 ** (attempt - 1));
    }
    throw lastError ?? new LlmProviderError('UNAVAILABLE', 'proveedor de embeddings no disponible');
  }

  return {
    adapterKind: cfg.adapterKind,
    model: cfg.model,
    dimensions: cfg.dimensions,
    async embed(texts, task) {
      const started = Date.now();
      const out: number[][] = [];
      let attempts = 0;
      let requests = 0;
      for (let i = 0; i < texts.length; i += batchSize) {
        const r = await call(texts.slice(i, i + batchSize), task);
        out.push(...r.vectors);
        attempts += r.attempts;
        requests += 1;
      }
      return { vectors: out, latencyMs: Date.now() - started, attempts, requests };
    },
  };
}
