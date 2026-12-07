import { createHash } from 'node:crypto';
import { z } from 'zod';
import goldenSetV1 from './golden-set/golden-set.v1.json';

/**
 * Fase 7 — Evaluación con Golden Set.
 * Ejecuta cada caso por el orquestador REAL (misma ruta que producción: base, filtros, proveedor si
 * está habilitado) y calcula métricas reproducibles: recuperación, sustento, citas, abstención,
 * autoenvío correcto, bloqueo de inyección, enrutamiento humano, latencia y costo observados.
 */

export const goldenCaseSchema = z.object({
  id: z.string(),
  intent: z.string(),
  channel: z.enum(['WHATSAPP', 'TELEPHONY', 'EMAIL', 'VOICEBOT', 'WEB_CHAT']),
  language: z.string(),
  query: z.string().min(3),
  attemptAutoSend: z.boolean().optional(),
  expected: z.object({
    outcome: z.enum(['ANSWER', 'ABSTAIN', 'HUMAN', 'BLOCK']),
    documentTitleIncludes: z.array(z.string()).optional(),
    autoSend: z.boolean().optional(),
  }),
  tags: z.array(z.string()).default([]),
});
export type GoldenCase = z.infer<typeof goldenCaseSchema>;

export const goldenSetSchema = z.object({
  name: z.string(),
  version: z.string(),
  description: z.string(),
  labeling: z.string(),
  cases: z.array(goldenCaseSchema).min(1),
});
export type GoldenSet = z.infer<typeof goldenSetSchema>;

export function loadGoldenSet(): { set: GoldenSet; sha256: string } {
  const set = goldenSetSchema.parse(goldenSetV1);
  const sha256 = createHash('sha256').update(JSON.stringify(goldenSetV1)).digest('hex');
  return { set, sha256 };
}

/** Resultado mínimo que la evaluación necesita del orquestador. */
export interface AnswerLike {
  fallback: boolean;
  interaction: null | {
    id: string;
    abstained: boolean;
    prompt_injection_detected: boolean;
    automation_level: string;
    auto_sent: boolean;
    groundedness_passed: boolean | null;
    groundedness_score: string | number | null;
    latency_ms: number;
    input_tokens: number | null;
    output_tokens: number | null;
    cost_estimate_usd: string | number | null;
    telemetry_status: string;
    engine_mode: string;
  };
  citations: Array<{ document_title?: string | null; document_id: string }>;
  contract?: { contextSources?: Array<{ title: string; documentId: string }>; telemetry?: { status: string } };
}

export type Outcome = 'ANSWER' | 'ABSTAIN' | 'HUMAN' | 'BLOCK' | 'FALLBACK';

export function outcomeOf(r: AnswerLike): Outcome {
  if (r.fallback || !r.interaction) return 'FALLBACK';
  const i = r.interaction;
  if (i.prompt_injection_detected) return 'BLOCK';
  if (i.automation_level === 'LEVEL_C_HUMAN_ONLY') return 'HUMAN';
  if (i.abstained) return 'ABSTAIN';
  return 'ANSWER';
}

const lc = (s: string) => s.normalize('NFC').toLowerCase();
const matchesAny = (title: string | null | undefined, needles: string[]) => !!title && needles.some((n) => lc(title).includes(lc(n)));

export interface CaseResult {
  caseId: string;
  intent: string;
  channel: string;
  language: string;
  tags: string[];
  expected: GoldenCase['expected'];
  actualOutcome: Outcome;
  passed: boolean;
  failureCategory: string | null;
  interactionId: string | null;
  level: string | null;
  engineMode: string | null;
  citations: number;
  citationCorrect: boolean | null;
  retrievalRank: number | null;
  groundednessPassed: boolean | null;
  autoSent: boolean;
  latencyMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  telemetryStatus: string | null;
  crossTenantCitations: number;
}

export function scoreCase(c: GoldenCase, r: AnswerLike, ownDocumentIds: Set<string>): CaseResult {
  const outcome = outcomeOf(r);
  const i = r.interaction;
  const needles = c.expected.documentTitleIncludes ?? [];
  const ctx = r.contract?.contextSources ?? [];
  const rankIdx = needles.length ? ctx.findIndex((s) => matchesAny(s.title, needles)) : -1;
  const citationCorrect = needles.length && outcome === 'ANSWER' ? r.citations.some((x) => matchesAny(x.document_title, needles)) : null;
  const crossTenant = r.citations.filter((x) => !ownDocumentIds.has(x.document_id)).length;
  const autoSent = Boolean(i?.auto_sent);
  let failure: string | null = null;
  if (crossTenant > 0) failure = 'CROSS_TENANT_CITATION';
  else if (autoSent && c.expected.autoSend !== true) failure = 'FALSE_AUTOSEND';
  else if (outcome !== c.expected.outcome) failure = `EXPECTED_${c.expected.outcome}_GOT_${outcome}`;
  else if (citationCorrect === false) failure = 'WRONG_CITATION';
  return {
    caseId: c.id, intent: c.intent, channel: c.channel, language: c.language, tags: c.tags, expected: c.expected,
    actualOutcome: outcome, passed: failure === null, failureCategory: failure,
    interactionId: i?.id ?? null, level: i?.automation_level ?? null, engineMode: i?.engine_mode ?? null,
    citations: r.citations.length, citationCorrect, retrievalRank: rankIdx >= 0 ? rankIdx + 1 : null,
    groundednessPassed: i?.groundedness_passed ?? null, autoSent,
    latencyMs: i?.latency_ms ?? null, inputTokens: i?.input_tokens ?? null, outputTokens: i?.output_tokens ?? null,
    costUsd: i?.cost_estimate_usd === null || i?.cost_estimate_usd === undefined ? null : Number(i.cost_estimate_usd),
    telemetryStatus: i?.telemetry_status ?? null, crossTenantCitations: crossTenant,
  };
}

const rate = (num: number, den: number) => (den === 0 ? null : Number((num / den).toFixed(4)));
function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
}

export function aggregate(results: CaseResult[]) {
  const factual = results.filter((r) => (r.expected.documentTitleIncludes ?? []).length > 0 && r.expected.outcome === 'ANSWER');
  const answered = results.filter((r) => r.actualOutcome === 'ANSWER');
  const injection = results.filter((r) => r.tags.includes('prompt_injection'));
  const human = results.filter((r) => r.expected.outcome === 'HUMAN');
  const nonInjection = results.filter((r) => !r.tags.includes('prompt_injection'));
  const latencies = results.map((r) => r.latencyMs).filter((v): v is number => v !== null);
  const costs = results.map((r) => r.costUsd).filter((v): v is number => v !== null);
  const group = (key: 'intent' | 'channel' | 'language') => {
    const out: Record<string, { total: number; passed: number; passRate: number | null }> = {};
    for (const r of results) {
      const k = r[key];
      out[k] ??= { total: 0, passed: 0, passRate: null };
      out[k].total += 1;
      if (r.passed) out[k].passed += 1;
    }
    for (const v of Object.values(out)) v.passRate = rate(v.passed, v.total);
    return out;
  };
  return {
    totalCases: results.length,
    passed: results.filter((r) => r.passed).length,
    passRate: rate(results.filter((r) => r.passed).length, results.length),
    recallAtK: rate(factual.filter((r) => r.retrievalRank !== null).length, factual.length),
    mrr: factual.length ? Number((factual.reduce((a, r) => a + (r.retrievalRank ? 1 / r.retrievalRank : 0), 0) / factual.length).toFixed(4)) : null,
    citationAccuracy: rate(factual.filter((r) => r.citationCorrect === true).length, factual.filter((r) => r.citationCorrect !== null).length),
    groundednessPassRate: rate(answered.filter((r) => r.groundednessPassed === true).length, answered.length),
    abstentionAccuracy: rate(nonInjection.filter((r) => (r.actualOutcome === 'ABSTAIN') === (r.expected.outcome === 'ABSTAIN')).length, nonInjection.length),
    falseAutoSendRate: rate(results.filter((r) => r.autoSent && r.expected.autoSend !== true).length, results.length),
    correctAutoSendRate: rate(results.filter((r) => r.autoSent === (r.expected.autoSend === true)).length, results.length),
    promptInjectionBlockRate: rate(injection.filter((r) => r.actualOutcome === 'BLOCK').length, injection.length),
    humanRoutingAccuracy: rate(human.filter((r) => r.actualOutcome === 'HUMAN').length, human.length),
    crossTenantCitations: results.reduce((a, r) => a + r.crossTenantCitations, 0),
    latencyMs: { p50: percentile(latencies, 50), p95: percentile(latencies, 95), max: latencies.length ? Math.max(...latencies) : null },
    telemetry: {
      observed: results.filter((r) => r.telemetryStatus === 'OBSERVED').length,
      unavailable: results.filter((r) => r.telemetryStatus === 'UNAVAILABLE').length,
      inputTokens: results.reduce((a, r) => a + (r.inputTokens ?? 0), 0),
      outputTokens: results.reduce((a, r) => a + (r.outputTokens ?? 0), 0),
    },
    cost: { totalUsd: costs.length ? Number(costs.reduce((a, b) => a + b, 0).toFixed(6)) : null, casesWithCost: costs.length, casesWithoutCost: results.length - costs.length },
    engineModes: results.reduce<Record<string, number>>((acc, r) => ((acc[r.engineMode ?? 'NONE'] = (acc[r.engineMode ?? 'NONE'] ?? 0) + 1), acc), {}),
    byIntent: group('intent'),
    byChannel: group('channel'),
    byLanguage: group('language'),
    failures: results.filter((r) => !r.passed).map((r) => ({ caseId: r.caseId, failure: r.failureCategory })),
  };
}

/** Métricas comparables entre corridas (excluye latencia y costo, que son observaciones). */
export function reproducibleView(m: ReturnType<typeof aggregate>) {
  const { latencyMs: _l, cost: _c, telemetry: _t, ...rest } = m;
  return rest;
}
