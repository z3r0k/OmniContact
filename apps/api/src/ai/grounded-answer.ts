import {
  buildSystemPrompt,
  buildUserPrompt,
  checkOutputSafety,
  CitationCheck,
  ContextSource,
  parseModelOutput,
  redactPii,
  verifyCitations,
} from './guardrails';
import { LlmProvider, LlmProviderError, LlmResult, LlmUsage } from './llm-provider';
import { EvidenceStatus } from './policy';

/**
 * Fase 7 — Generación con evidencia.
 * Recibe fuentes YA filtradas por tenant/ACL/estado/vigencia en la base (search_chunks_hybrid) y,
 * si hay proveedor utilizable, le pide una respuesta estructurada que se valida y cuyas citas se
 * verifican literalmente. Sin proveedor (o si falla), usa el respaldo extractivo por reglas.
 */

export interface SourceChunk {
  label: string;
  chunkId: string;
  documentId: string;
  documentVersionId: string;
  documentCode: string | null;
  title: string;
  versionNumber: number;
  ownerId: string | null;
  classification: string | null;
  validFrom: string | null;
  validTo: string | null;
  aclRoles: string[];
  sectionTitle: string | null;
  sectionPath: string[] | null;
  pageNumber: number | null;
  sheetName: string | null;
  cellRange: string | null;
  slideNumber: number | null;
  tableIdentifier: string | null;
  content: string;
  lexicalRank: number;
  vectorSimilarity: number;
  rrfScore: number;
}

/** Localizador REAL del fragmento (solo los campos que existen; nunca valores de relleno). */
export function locatorOf(c: Pick<SourceChunk, 'sectionTitle' | 'sectionPath' | 'pageNumber' | 'sheetName' | 'cellRange' | 'slideNumber' | 'tableIdentifier'>) {
  const parts: Record<string, string | number | string[]> = {};
  if (c.sectionPath && c.sectionPath.length) parts.sectionPath = c.sectionPath;
  if (c.sectionTitle) parts.section = c.sectionTitle;
  if (c.pageNumber) parts.page = c.pageNumber;
  if (c.sheetName) parts.sheet = c.sheetName;
  if (c.cellRange) parts.cells = c.cellRange;
  if (c.slideNumber) parts.slide = c.slideNumber;
  if (c.tableIdentifier) parts.table = c.tableIdentifier;
  const text = [
    c.sectionTitle ? `sección «${c.sectionTitle}»` : null,
    c.pageNumber ? `página ${c.pageNumber}` : null,
    c.sheetName ? `hoja «${c.sheetName}»` : null,
    c.cellRange ? `celdas ${c.cellRange}` : null,
    c.slideNumber ? `diapositiva ${c.slideNumber}` : null,
    c.tableIdentifier ? `tabla ${c.tableIdentifier}` : null,
  ]
    .filter(Boolean)
    .join(', ');
  return { parts, text: text || null };
}

export interface VerifiedCitation {
  chunk: SourceChunk;
  quote: string;
  verification: 'VERBATIM_MATCH' | 'EXTRACTIVE_CHUNK_PREFIX';
}

export type EngineMode = 'LLM_GROUNDED' | 'EXTRACTIVE_RULES' | 'NO_GENERATION';

export interface GenerationResult {
  engineMode: EngineMode;
  answer: string | null;
  evidence: EvidenceStatus;
  citations: VerifiedCitation[];
  discardedCitations: CitationCheck[];
  outputValid: boolean;
  outputIssues: string[];
  modelRequestedHuman: boolean;
  humanReason: string | null;
  modelIntent: string | null;
  modelLanguage: string | null;
  proposedToolCalls: Array<{ name: string; argumentKeys: string[] }>;
  fallbackReasons: string[];
  piiRedacted: Record<string, number>;
  llm: null | {
    called: boolean;
    result: Omit<LlmResult, 'text'> | null;
    error: { code: string; message: string; httpStatus: number | null; attempts: number; latencyMs: number } | null;
  };
}

export interface GenerateInput {
  question: string;
  language: string;
  sources: SourceChunk[];
  provider: LlmProvider | null;
  providerUnavailableReason: string | null;
  businessInstructions: string | null;
  allowedTools: string[];
  limits: { maxOutputTokens: number; temperature: number; timeoutMs: number };
  /** Devuelve un motivo si el costo estimado excede el tope; null si se puede llamar. */
  costGuard?: (estimatedInputTokens: number, maxOutputTokens: number) => string | null;
}

const EXTRACTIVE_SNIPPET_CHARS = 260;

/**
 * Soporte léxico determinista (motor por reglas): proporción de términos de contenido de la pregunta
 * presentes en el fragmento (sin tildes, sin palabras vacías, raíz por prefijo de 5 letras).
 * No es semántica: una pregunta en otro idioma o parafraseada sin términos comunes NO tiene soporte.
 */
const STOPWORDS = new Set(('que cual cuales cuanto cuanta cuantos cuantas como donde cuando quien para por con sin una uno unos unas los las del '
  + 'al el la de en es son mi mis tu tus su sus me se le les lo nos hay hace puedo puede debo necesito quiero tengo esta este estos estas '
  + 'eso esa ese the and for how what when where which who does can you your with from that this are was have has').split(' '));
const stem = (t: string) => t.slice(0, 5);
export function contentTerms(text: string): string[] {
  const toks = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  return [...new Set(toks.filter((t) => !STOPWORDS.has(t)).map(stem))];
}
export const MIN_LEXICAL_SUPPORT = 0.5;
export function lexicalSupport(question: string, content: string): { ratio: number; matched: number; terms: number } {
  const q = contentTerms(question);
  const c = new Set(contentTerms(content));
  const matched = q.filter((t) => c.has(t)).length;
  return { ratio: q.length ? Number((matched / q.length).toFixed(4)) : 0, matched, terms: q.length };
}

function extractive(question: string, sources: SourceChunk[], reasons: string[]): GenerationResult {
  const base: GenerationResult = {
    engineMode: 'EXTRACTIVE_RULES',
    answer: null,
    evidence: 'NONE',
    citations: [],
    discardedCitations: [],
    outputValid: true,
    outputIssues: [],
    modelRequestedHuman: false,
    humanReason: null,
    modelIntent: null,
    modelLanguage: null,
    proposedToolCalls: [],
    fallbackReasons: reasons,
    piiRedacted: {},
    llm: null,
  };
  if (!sources.length) return base;
  // Sin embeddings productivos la similitud vectorial NO es evidencia: solo cuenta el soporte léxico.
  const scored = sources
    .map((s) => ({ s, sup: lexicalSupport(question, `${s.title} ${s.content}`) }))
    .sort((a, b) => b.sup.ratio - a.sup.ratio || b.s.lexicalRank - a.s.lexicalRank);
  const best = scored[0];
  if (!(best.sup.matched >= 2 && best.sup.ratio >= MIN_LEXICAL_SUPPORT)) return { ...base, evidence: 'INSUFFICIENT' };
  const top = best.s;
  const loc = locatorOf(top);
  return {
    ...base,
    evidence: 'SUFFICIENT',
    answer: `Según «${top.title}» (versión ${top.versionNumber}${loc.text ? `, ${loc.text}` : ''}): ${top.content}`,
    citations: [{ chunk: top, quote: top.content.slice(0, EXTRACTIVE_SNIPPET_CHARS), verification: 'EXTRACTIVE_CHUNK_PREFIX' }],
  };
}

export async function generateGrounded(input: GenerateInput): Promise<GenerationResult> {
  const { sources } = input;
  if (sources.length === 0) {
    return { ...extractive(input.question, [], []), engineMode: 'NO_GENERATION' };
  }
  if (!input.provider) {
    return extractive(input.question, sources, input.providerUnavailableReason ? [input.providerUnavailableReason] : []);
  }

  const redaction = redactPii(input.question);
  const ctx: ContextSource[] = sources.map((s) => ({
    label: s.label,
    title: s.title,
    versionNumber: s.versionNumber,
    locator: locatorOf(s).text,
    content: s.content,
  }));
  const system = buildSystemPrompt(input.businessInstructions, input.language);
  const user = buildUserPrompt(redaction.text, ctx, input.allowedTools);
  const estimatedInputTokens = Math.ceil((system.length + user.length) / 3.5);
  const capReason = input.costGuard?.(estimatedInputTokens, input.limits.maxOutputTokens) ?? null;
  if (capReason) {
    return { ...extractive(input.question, sources, [capReason]), piiRedacted: redaction.counts as Record<string, number> };
  }

  let result: LlmResult;
  try {
    result = await input.provider.complete({
      system,
      user,
      maxOutputTokens: input.limits.maxOutputTokens,
      temperature: input.limits.temperature,
      jsonOutput: true,
      timeoutMs: input.limits.timeoutMs,
    });
  } catch (err) {
    const e = err instanceof LlmProviderError ? err : new LlmProviderError('NETWORK', 'error inesperado del adaptador');
    const fb = extractive(input.question, sources, [`LLM_UNAVAILABLE_${e.code}`]);
    return {
      ...fb,
      piiRedacted: redaction.counts as Record<string, number>,
      llm: { called: true, result: null, error: { code: e.code, message: e.message, httpStatus: e.httpStatus, attempts: e.attempts, latencyMs: e.latencyMs } },
    };
  }
  const { text, ...meta } = result;
  const llmMeta = { called: true, result: meta, error: null };

  if (result.truncated) {
    return { ...extractive(input.question, sources, ['LLM_OUTPUT_TRUNCATED']), piiRedacted: redaction.counts as Record<string, number>, llm: llmMeta };
  }
  const parsed = parseModelOutput(text);
  if (!parsed.ok) {
    return { ...extractive(input.question, sources, [parsed.error]), piiRedacted: redaction.counts as Record<string, number>, llm: llmMeta };
  }
  const out = parsed.value;
  const byLabel = new Map(sources.map((s) => [s.label, s] as const));
  const checks = verifyCitations(out.citations, new Map(sources.map((s) => [s.label, s.content] as const)));
  const verified: VerifiedCitation[] = checks
    .filter((c) => c.status === 'VERBATIM_MATCH')
    .map((c) => ({ chunk: byLabel.get(c.sourceId)!, quote: c.quote.slice(0, 600), verification: 'VERBATIM_MATCH' as const }));
  const discarded = checks.filter((c) => c.status !== 'VERBATIM_MATCH');
  const issues = checkOutputSafety(out.answer, sources.map((s) => s.content).join('\n'));

  return {
    engineMode: 'LLM_GROUNDED',
    answer: out.answer,
    evidence: out.evidenceStatus,
    citations: verified,
    discardedCitations: discarded,
    outputValid: true,
    outputIssues: issues,
    modelRequestedHuman: out.needsHuman,
    humanReason: out.humanReason ?? null,
    modelIntent: out.intent ?? null,
    modelLanguage: out.language ?? null,
    proposedToolCalls: out.proposedToolCalls.map((t) => ({ name: String(t.name).slice(0, 80), argumentKeys: Object.keys(t.arguments ?? {}).slice(0, 20) })),
    fallbackReasons: [],
    piiRedacted: redaction.counts as Record<string, number>,
    llm: llmMeta,
  };
}

/** Costo a partir de tokens OBSERVADOS y la tarifa configurada; null si falta cualquiera de los dos. */
export function computeCost(
  usage: LlmUsage | null,
  rates: { inputPer1k: number | null; outputPer1k: number | null; pricingSource: string },
): { costUsd: number | null; source: 'CONTRACT_RATE_X_OBSERVED_TOKENS' | 'LIST_RATE_X_OBSERVED_TOKENS' | 'UNVERIFIED_RATE_X_OBSERVED_TOKENS' | 'UNAVAILABLE' } {
  if (!usage || usage.inputTokens === null || usage.outputTokens === null || rates.inputPer1k === null || rates.outputPer1k === null) {
    return { costUsd: null, source: 'UNAVAILABLE' };
  }
  // Sin tarifa declarada (0/0 sin verificar) no hay costo: reportar 0 sería inventar un dato
  if (rates.pricingSource === 'UNVERIFIED' && rates.inputPer1k === 0 && rates.outputPer1k === 0) {
    return { costUsd: null, source: 'UNAVAILABLE' };
  }
  const cost = (usage.inputTokens / 1000) * rates.inputPer1k + (usage.outputTokens / 1000) * rates.outputPer1k;
  const source =
    rates.pricingSource === 'CONTRACT'
      ? 'CONTRACT_RATE_X_OBSERVED_TOKENS'
      : rates.pricingSource === 'PUBLIC_LIST_PRICE'
        ? 'LIST_RATE_X_OBSERVED_TOKENS'
        : 'UNVERIFIED_RATE_X_OBSERVED_TOKENS';
  return { costUsd: Number(cost.toFixed(6)), source };
}
