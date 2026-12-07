import { createEmbeddingProvider, EmbeddingProvider, EMBEDDING_ADAPTERS } from './embedding-provider';
import { AdapterKind, ADAPTER_KINDS, createLlmProvider, FetchLike, LlmProvider } from './llm-provider';
import { resolveSecret, runtimeEnvironment, SecretUnavailableError } from './secrets';

/**
 * Fase 7 — Compuerta del proveedor. Decide si el despliegue asociado a la versión de agente puede
 * usarse en ESTA ejecución y, si no, por qué (el orquestador cae a reglas o a humano).
 */

export interface ProviderDeploymentRow {
  provider_id: string;
  provider_code: string;
  adapter_kind: string;
  base_url: string | null;
  approval_status: string;
  environment: string;
  provider_active: boolean;
  provider_kill_switch: boolean;
  max_data_classification: string;
  credentials_secret_ref: string;
  provider_data_origin: string;
  deployment_id: string;
  model_name: string;
  capability_type: string;
  deployment_active: boolean;
  deployment_kill_switch: boolean;
  input_cost_per_1k_usd: string | number | null;
  output_cost_per_1k_usd: string | number | null;
  pricing_source: string;
  max_tokens: number;
  timeout_ms: number;
  max_cost_usd_per_request: string | number | null;
}

export interface TenantAiControls {
  kill_switch_engaged: boolean;
  kill_switch_reason: string | null;
  sandbox_providers_allowed: boolean;
  autosend_enabled: boolean;
  /** Script 32: despliegue EMBEDDING y código de modelo del registro para la recuperación semántica (ambos o ninguno). */
  embedding_deployment_id?: string | null;
  embedding_model_code?: string | null;
}

export const DEFAULT_TENANT_CONTROLS: TenantAiControls = {
  kill_switch_engaged: false,
  kill_switch_reason: null,
  sandbox_providers_allowed: false,
  autosend_enabled: false,
  embedding_deployment_id: null,
  embedding_model_code: null,
};

const CLASSIFICATION_ORDER = ['PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'RESTRICTED', 'PII_SENSITIVE'];

/** Máxima clasificación documental que puede salir hacia el proveedor. Un sandbox nunca supera INTERNAL. */
export function effectiveMaxClassification(row: Pick<ProviderDeploymentRow, 'approval_status' | 'max_data_classification'>): string {
  const declared = CLASSIFICATION_ORDER.includes(row.max_data_classification) ? row.max_data_classification : 'PUBLIC';
  if (row.approval_status !== 'APPROVED_PRODUCTION') {
    return CLASSIFICATION_ORDER.indexOf(declared) > 1 ? 'INTERNAL' : declared;
  }
  // PII_SENSITIVE nunca se envía a un tercero desde el contexto RAG
  return declared === 'PII_SENSITIVE' ? 'RESTRICTED' : declared;
}

export function classificationAllowed(docClassification: string | null, max: string): boolean {
  const d = CLASSIFICATION_ORDER.indexOf(docClassification ?? 'RESTRICTED');
  return d >= 0 && d <= CLASSIFICATION_ORDER.indexOf(max);
}

export type GateResult =
  | { usable: true; provider: LlmProvider; maxClassification: string; reason: null }
  | { usable: false; provider: null; maxClassification: null; reason: string };

/** Verificaciones comunes a cualquier capacidad. Devuelve el motivo de bloqueo o la clave resuelta. */
function preflight(
  row: ProviderDeploymentRow | null,
  controls: TenantAiControls,
  capability: 'CHAT_LLM' | 'EMBEDDING',
  env: string,
): { reason: string } | { apiKey: string; row: ProviderDeploymentRow } {
  if (!row) return { reason: 'LLM_DEPLOYMENT_NOT_FOUND' };
  if (row.provider_data_origin === 'SEED_DEMO' || row.approval_status === 'DEMO_NOT_CONTRACTED') return { reason: 'LLM_PROVIDER_DEMO_NOT_CONTRACTED' };
  if (row.approval_status === 'BLOCKED_BY_DECISION') return { reason: 'LLM_PROVIDER_BLOCKED_BY_DECISION' };
  if (!ADAPTER_KINDS.includes(row.adapter_kind as AdapterKind) || !row.base_url) return { reason: 'LLM_PROVIDER_NOT_CONFIGURED' };
  if (!row.provider_active) return { reason: 'LLM_PROVIDER_INACTIVE' };
  if (row.environment !== env) return { reason: 'LLM_PROVIDER_ENVIRONMENT_MISMATCH' };
  if (row.approval_status === 'SANDBOX_SYNTHETIC_ONLY') {
    if (env === 'production') return { reason: 'LLM_SANDBOX_FORBIDDEN_IN_PRODUCTION' };
    if (!controls.sandbox_providers_allowed) return { reason: 'LLM_SANDBOX_NOT_ALLOWED_FOR_TENANT' };
  } else if (row.approval_status !== 'APPROVED_PRODUCTION') {
    return { reason: 'LLM_PROVIDER_NOT_APPROVED' };
  }
  if (row.capability_type !== capability) return { reason: capability === 'CHAT_LLM' ? 'LLM_DEPLOYMENT_NOT_CHAT' : 'EMBEDDING_DEPLOYMENT_NOT_EMBEDDING' };
  if (!row.deployment_active) return { reason: 'LLM_DEPLOYMENT_INACTIVE' };
  try {
    return { apiKey: resolveSecret(row.credentials_secret_ref), row };
  } catch (e) {
    return { reason: e instanceof SecretUnavailableError ? `LLM_${e.code}` : 'LLM_SECRET_NOT_FOUND' };
  }
}

export function evaluateProviderGate(
  row: ProviderDeploymentRow | null,
  controls: TenantAiControls,
  opts: { fetchImpl?: FetchLike; env?: string } = {},
): GateResult {
  const pf = preflight(row, controls, 'CHAT_LLM', opts.env ?? runtimeEnvironment());
  if ('reason' in pf) return { usable: false, provider: null, maxClassification: null, reason: pf.reason };
  return {
    usable: true,
    reason: null,
    maxClassification: effectiveMaxClassification(pf.row),
    provider: createLlmProvider({
      adapterKind: pf.row.adapter_kind as AdapterKind,
      baseUrl: pf.row.base_url!,
      model: pf.row.model_name,
      apiKey: pf.apiKey,
      fetchImpl: opts.fetchImpl,
    }),
  };
}

export type EmbeddingGateResult =
  | { usable: true; provider: EmbeddingProvider; maxClassification: string; reason: null }
  | { usable: false; provider: null; maxClassification: null; reason: string };

/**
 * Script 32 — Compuerta del proveedor de EMBEDDINGS. Mismas reglas que el chat (aprobación, entorno,
 * sandbox solo con datos sintéticos y ≤ INTERNAL, secreto por referencia) más: protocolo con API de
 * embeddings y dimensión igual a la del modelo registrado (la columna es vector(1536)).
 */
export function evaluateEmbeddingGate(
  row: ProviderDeploymentRow | null,
  controls: TenantAiControls,
  opts: { fetchImpl?: FetchLike; env?: string; dimensions: number },
): EmbeddingGateResult {
  const no = (reason: string): EmbeddingGateResult => ({ usable: false, provider: null, maxClassification: null, reason });
  if (!controls.embedding_deployment_id || !controls.embedding_model_code) return no('EMBEDDING_NOT_CONFIGURED_FOR_TENANT');
  if (controls.kill_switch_engaged) return no('AI_KILL_SWITCH_ENGAGED');
  const pf = preflight(row, controls, 'EMBEDDING', opts.env ?? runtimeEnvironment());
  if ('reason' in pf) return no(pf.reason.replace(/^LLM_/, 'EMBEDDING_'));
  if (pf.row.provider_kill_switch || pf.row.deployment_kill_switch) return no('EMBEDDING_KILL_SWITCH_ENGAGED');
  if (!EMBEDDING_ADAPTERS.includes(pf.row.adapter_kind as AdapterKind)) return no('EMBEDDING_ADAPTER_UNSUPPORTED');
  if (opts.dimensions !== 1536) return no('EMBEDDING_DIMENSIONS_MISMATCH');
  return {
    usable: true,
    reason: null,
    maxClassification: effectiveMaxClassification(pf.row),
    provider: createEmbeddingProvider({
      adapterKind: pf.row.adapter_kind as AdapterKind,
      baseUrl: pf.row.base_url!,
      model: pf.row.model_name,
      apiKey: pf.apiKey,
      dimensions: opts.dimensions,
      timeoutMs: pf.row.timeout_ms || undefined,
      fetchImpl: opts.fetchImpl,
    }),
  };
}

export const toNum = (v: string | number | null | undefined): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
