/**
 * Fase 7 — Adaptadores LLM neutrales por HTTP.
 *
 * Los módulos de negocio dependen SOLO de la interfaz `LlmProvider`. Cada proveedor se registra en
 * `ai.ai_model_providers` con su protocolo (`adapter_kind`), URL base y referencia de secreto; aquí no
 * hay SDK de ningún fabricante. Protocolos soportados:
 *   - GEMINI_GENERATE_CONTENT  (Google AI Studio / Generative Language API)
 *   - OPENAI_CHAT_COMPLETIONS  (OpenAI, Azure OpenAI con URL de despliegue, y servidores compatibles: vLLM, Ollama, LM Studio…)
 *   - ANTHROPIC_MESSAGES       (Anthropic Messages API)
 *
 * Telemetría: los conteos de tokens se toman de lo que REPORTA el proveedor; si no los reporta quedan
 * en null (nunca 0 inventado). La latencia es la medida en este proceso.
 */

export type AdapterKind = 'GEMINI_GENERATE_CONTENT' | 'OPENAI_CHAT_COMPLETIONS' | 'ANTHROPIC_MESSAGES';
export const ADAPTER_KINDS: readonly AdapterKind[] = ['GEMINI_GENERATE_CONTENT', 'OPENAI_CHAT_COMPLETIONS', 'ANTHROPIC_MESSAGES'];

export interface LlmRequest {
  system: string;
  user: string;
  maxOutputTokens: number;
  temperature: number;
  /** Solicita salida JSON cuando el protocolo lo permite (siempre se valida después). */
  jsonOutput: boolean;
  timeoutMs: number;
}

export interface LlmUsage {
  inputTokens: number | null;
  /** Tokens de salida facturables: respuesta + razonamiento cuando el proveedor los separa. */
  outputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
}

export interface LlmResult {
  text: string;
  finishReason: string | null;
  truncated: boolean;
  observedModel: string | null;
  providerRequestId: string | null;
  usage: LlmUsage;
  latencyMs: number;
  attempts: number;
}

export type LlmErrorCode =
  | 'TIMEOUT'
  | 'RATE_LIMITED'
  | 'UNAVAILABLE'
  | 'AUTH'
  | 'BAD_REQUEST'
  | 'NOT_FOUND'
  | 'BLOCKED_BY_PROVIDER'
  | 'INVALID_RESPONSE'
  | 'NETWORK';

export class LlmProviderError extends Error {
  constructor(
    public readonly code: LlmErrorCode,
    message: string,
    public readonly httpStatus: number | null = null,
    public readonly attempts = 1,
    public readonly latencyMs = 0,
  ) {
    super(message);
    this.name = 'LlmProviderError';
  }
  get retryable(): boolean {
    return this.code === 'RATE_LIMITED' || this.code === 'UNAVAILABLE' || this.code === 'NETWORK';
  }
}

export interface LlmProvider {
  readonly adapterKind: AdapterKind;
  readonly model: string;
  complete(req: LlmRequest): Promise<LlmResult>;
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export interface ProviderConfig {
  adapterKind: AdapterKind;
  baseUrl: string;
  model: string;
  apiKey: string;
  maxRetries?: number;
  fetchImpl?: FetchLike;
  /** Para pruebas: espera entre reintentos. */
  sleep?: (ms: number) => Promise<void>;
}

interface ParsedResponse {
  text: string;
  finishReason: string | null;
  truncated: boolean;
  observedModel: string | null;
  providerRequestId: string | null;
  usage: LlmUsage;
  blockedReason: string | null;
}

interface ProtocolSpec {
  url(baseUrl: string, model: string): string;
  headers(apiKey: string): Record<string, string>;
  body(model: string, req: LlmRequest): unknown;
  parse(json: unknown): ParsedResponse;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const trimSlash = (u: string) => u.replace(/\/+$/, '');

const GEMINI: ProtocolSpec = {
  url: (base, model) => `${trimSlash(base)}/models/${encodeURIComponent(model)}:generateContent`,
  headers: (apiKey) => ({ 'Content-Type': 'application/json', 'x-goog-api-key': apiKey }),
  body: (_model, req) => ({
    systemInstruction: { parts: [{ text: req.system }] },
    contents: [{ role: 'user', parts: [{ text: req.user }] }],
    generationConfig: {
      temperature: req.temperature,
      maxOutputTokens: req.maxOutputTokens,
      ...(req.jsonOutput ? { responseMimeType: 'application/json' } : {}),
    },
  }),
  parse: (json) => {
    const root = obj(json);
    const cand = obj((Array.isArray(root.candidates) ? root.candidates : [])[0]);
    const parts = Array.isArray(obj(cand.content).parts) ? (obj(cand.content).parts as unknown[]) : [];
    // Las partes de razonamiento (thought: true) no son la respuesta
    const text = parts
      .map(obj)
      .filter((p) => p.thought !== true)
      .map((p) => (typeof p.text === 'string' ? p.text : ''))
      .join('');
    const usage = obj(root.usageMetadata);
    const visible = num(usage.candidatesTokenCount);
    const thoughts = num(usage.thoughtsTokenCount);
    const finish = str(cand.finishReason);
    const blocked = str(obj(root.promptFeedback).blockReason) ?? (finish && ['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION'].includes(finish) ? finish : null);
    return {
      text,
      finishReason: finish,
      truncated: finish === 'MAX_TOKENS',
      observedModel: str(root.modelVersion),
      providerRequestId: str(root.responseId),
      usage: {
        inputTokens: num(usage.promptTokenCount),
        outputTokens: visible === null && thoughts === null ? null : (visible ?? 0) + (thoughts ?? 0),
        reasoningTokens: thoughts,
        totalTokens: num(usage.totalTokenCount),
      },
      blockedReason: blocked,
    };
  },
};

const OPENAI: ProtocolSpec = {
  url: (base) => `${trimSlash(base)}/chat/completions`,
  headers: (apiKey) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` }),
  body: (model, req) => ({
    model,
    messages: [
      { role: 'system', content: req.system },
      { role: 'user', content: req.user },
    ],
    temperature: req.temperature,
    max_tokens: req.maxOutputTokens,
    ...(req.jsonOutput ? { response_format: { type: 'json_object' } } : {}),
  }),
  parse: (json) => {
    const root = obj(json);
    const choice = obj((Array.isArray(root.choices) ? root.choices : [])[0]);
    const msg = obj(choice.message);
    const usage = obj(root.usage);
    const finish = str(choice.finish_reason);
    return {
      text: typeof msg.content === 'string' ? msg.content : '',
      finishReason: finish,
      truncated: finish === 'length',
      observedModel: str(root.model),
      providerRequestId: str(root.id),
      usage: {
        inputTokens: num(usage.prompt_tokens),
        outputTokens: num(usage.completion_tokens),
        reasoningTokens: num(obj(usage.completion_tokens_details).reasoning_tokens),
        totalTokens: num(usage.total_tokens),
      },
      blockedReason: finish === 'content_filter' ? 'content_filter' : typeof msg.refusal === 'string' && msg.refusal ? 'refusal' : null,
    };
  },
};

const ANTHROPIC: ProtocolSpec = {
  url: (base) => `${trimSlash(base)}/messages`,
  headers: (apiKey) => ({ 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }),
  // Sin temperature: los modelos actuales la rechazan; el formato JSON se pide en las instrucciones y se valida después.
  body: (model, req) => ({
    model,
    max_tokens: req.maxOutputTokens,
    system: req.system,
    messages: [{ role: 'user', content: req.user }],
  }),
  parse: (json) => {
    const root = obj(json);
    const blocks = Array.isArray(root.content) ? (root.content as unknown[]).map(obj) : [];
    const usage = obj(root.usage);
    const stop = str(root.stop_reason);
    return {
      text: blocks.filter((b) => b.type === 'text').map((b) => (typeof b.text === 'string' ? b.text : '')).join(''),
      finishReason: stop,
      truncated: stop === 'max_tokens',
      observedModel: str(root.model),
      providerRequestId: str(root.id),
      usage: {
        inputTokens: num(usage.input_tokens),
        outputTokens: num(usage.output_tokens),
        reasoningTokens: null,
        totalTokens: num(usage.input_tokens) !== null && num(usage.output_tokens) !== null ? num(usage.input_tokens)! + num(usage.output_tokens)! : null,
      },
      blockedReason: stop === 'refusal' ? 'refusal' : null,
    };
  },
};

const PROTOCOLS: Record<AdapterKind, ProtocolSpec> = {
  GEMINI_GENERATE_CONTENT: GEMINI,
  OPENAI_CHAT_COMPLETIONS: OPENAI,
  ANTHROPIC_MESSAGES: ANTHROPIC,
};

export function classifyHttpStatus(status: number): LlmErrorCode {
  if (status === 401 || status === 403) return 'AUTH';
  if (status === 404) return 'NOT_FOUND';
  if (status === 408) return 'TIMEOUT';
  if (status === 429) return 'RATE_LIMITED';
  if (status >= 500) return 'UNAVAILABLE';
  return 'BAD_REQUEST';
}

/** Mensaje de error del proveedor SIN eco del cuerpo (puede contener el prompt). */
export function safeErrorMessage(bodyText: string): string {
  try {
    const j = obj(JSON.parse(bodyText));
    const e = obj(j.error);
    const status = str(e.status) ?? str(e.type) ?? str(e.code);
    return status ? `error del proveedor (${status.slice(0, 60)})` : 'error del proveedor';
  } catch {
    return 'error del proveedor (respuesta no JSON)';
  }
}

export function createLlmProvider(cfg: ProviderConfig): LlmProvider {
  const spec = PROTOCOLS[cfg.adapterKind];
  if (!spec) throw new Error(`Protocolo LLM no soportado: ${cfg.adapterKind}`);
  const fetchImpl: FetchLike = cfg.fetchImpl ?? ((url, init) => fetch(url, init) as unknown as ReturnType<FetchLike>);
  const sleep = cfg.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const maxRetries = Math.max(0, Math.min(cfg.maxRetries ?? 2, 4));

  return {
    adapterKind: cfg.adapterKind,
    model: cfg.model,
    async complete(req: LlmRequest): Promise<LlmResult> {
      const started = Date.now();
      const deadline = started + req.timeoutMs;
      const url = spec.url(cfg.baseUrl, cfg.model);
      const body = JSON.stringify(spec.body(cfg.model, req));
      let attempt = 0;
      let lastError: LlmProviderError | null = null;

      while (attempt <= maxRetries) {
        attempt += 1;
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), remaining);
        try {
          const res = await fetchImpl(url, { method: 'POST', headers: spec.headers(cfg.apiKey), body, signal: ctrl.signal });
          const text = await res.text();
          if (res.status >= 200 && res.status < 300) {
            let json: unknown;
            try {
              json = JSON.parse(text);
            } catch {
              throw new LlmProviderError('INVALID_RESPONSE', 'respuesta del proveedor no es JSON', res.status, attempt, Date.now() - started);
            }
            const parsed = spec.parse(json);
            if (parsed.blockedReason) {
              throw new LlmProviderError('BLOCKED_BY_PROVIDER', `el proveedor bloqueó la respuesta (${parsed.blockedReason})`, res.status, attempt, Date.now() - started);
            }
            return {
              text: parsed.text,
              finishReason: parsed.finishReason,
              truncated: parsed.truncated,
              observedModel: parsed.observedModel,
              providerRequestId: parsed.providerRequestId,
              usage: parsed.usage,
              latencyMs: Date.now() - started,
              attempts: attempt,
            };
          }
          lastError = new LlmProviderError(classifyHttpStatus(res.status), safeErrorMessage(text), res.status, attempt, Date.now() - started);
          if (!lastError.retryable) throw lastError;
          const retryAfter = Number(res.headers.get('retry-after'));
          const backoff = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 400 * 2 ** (attempt - 1) + Math.floor(Math.random() * 150);
          if (attempt <= maxRetries && Date.now() + backoff < deadline) await sleep(backoff);
          else break;
        } catch (err) {
          if (err instanceof LlmProviderError) {
            if (!err.retryable) throw err;
            lastError = err;
          } else if (ctrl.signal.aborted) {
            throw new LlmProviderError('TIMEOUT', `sin respuesta en ${req.timeoutMs} ms`, null, attempt, Date.now() - started);
          } else {
            lastError = new LlmProviderError('NETWORK', 'fallo de red hacia el proveedor', null, attempt, Date.now() - started);
            const backoff = 400 * 2 ** (attempt - 1);
            if (attempt <= maxRetries && Date.now() + backoff < deadline) await sleep(backoff);
            else break;
          }
        } finally {
          clearTimeout(timer);
        }
      }
      if (lastError) {
        throw new LlmProviderError(lastError.code, lastError.message, lastError.httpStatus, attempt, Date.now() - started);
      }
      throw new LlmProviderError('TIMEOUT', `sin respuesta en ${req.timeoutMs} ms`, null, attempt, Date.now() - started);
    },
  };
}
