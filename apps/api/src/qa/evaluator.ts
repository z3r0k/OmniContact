import { createHash } from 'crypto';

/**
 * Evaluador de QA (Fase 5, GAP-M18-001; Blueprint §10).
 *
 * Funciones puras: reciben la evidencia normalizada de una interacción y una versión de
 * scorecard, y devuelven el resultado por criterio. Las usan el pipeline del worker y la
 * calibración de la API (una sola implementación).
 *
 * - Criterios DETERMINISTIC: reglas explícitas y reproducibles (controles críticos).
 * - Criterios SEMANTIC: requieren un motor semántico aprobado. Sin motor (hoy no hay
 *   proveedor aprobado, Fase 7) quedan NOT_EVALUATED y la evaluación pasa a revisión humana.
 * - Criterios HUMAN_ONLY: siempre los decide una persona.
 *
 * Ninguna salida de este módulo dispara sanciones: un error crítico solo pide revisión humana.
 */
export const RULES_ENGINE = { code: 'QA_RULES', version: '1.0.0' } as const;
export const HUMAN_REVIEW_ENGINE = { code: 'HUMAN_REVIEW', version: '1.0.0' } as const;

export type Speaker = 'CONTACT' | 'HUMAN_AGENT' | 'AI_AGENT' | 'SYSTEM' | 'SUPERVISOR' | 'UNKNOWN';
export type ItemResult = 'PASS' | 'FAIL' | 'NOT_APPLICABLE' | 'NOT_EVALUATED';
export type EvaluationMethod = 'DETERMINISTIC' | 'SEMANTIC' | 'HUMAN_ONLY';

export type EvidenceLocator =
  | { type: 'MESSAGE'; id: string; at: string }
  | { type: 'TRANSCRIPT_SEGMENT'; id: string; transcriptId: string; startMs: number; endMs: number }
  | { type: 'IDENTITY_VERIFICATION'; id: string }
  | { type: 'CALL_SESSION'; id: string }
  | { type: 'CONVERSATION_FIELD'; field: string }
  | { type: 'AI_INTERACTION'; id: string };

export interface EvidenceTurn {
  locator: Extract<EvidenceLocator, { type: 'MESSAGE' | 'TRANSCRIPT_SEGMENT' }>;
  speaker: Speaker;
  text: string;
  /** Confianza ASR del segmento (voz); null en canales de texto. */
  confidence: number | null;
  aiInteractionId: string | null;
}

export interface InteractionEvidence {
  conversationId: string;
  channelType: string;
  status: string;
  language: string;
  intent: string | null;
  hasDisposition: boolean;
  hadHumanHandoff: boolean;
  subjectType: 'HUMAN_AGENT' | 'AI_AGENT' | null;
  subjectUserId: string | null;
  subjectAiAgentId: string | null;
  source: 'MESSAGES' | 'TRANSCRIPT' | 'NONE';
  turns: EvidenceTurn[];
  transcript: { id: string; avgConfidence: number | null; asrProvider: string; asrModelVersion: string; language: string } | null;
  isVoice: boolean;
  captureGaps: string[];
  identity: { verified: boolean; locator: EvidenceLocator | null };
  /** Respuestas de IA con su número de citas (ai_interaction_id → citas). */
  aiAnswers: Array<{ aiInteractionId: string; citations: number }>;
}

export interface CriterionDef {
  id: string;
  code: string;
  category: string;
  description: string;
  weightPct: number;
  isCritical: boolean;
  method: EvaluationMethod;
  ruleCode: string | null;
  ruleConfig: Record<string, unknown>;
  applicability: {
    channels?: string[];
    subjectTypes?: string[];
    intents?: string[];
    requiresComplete?: boolean;
  };
}

export interface ScorecardDef {
  versionId: string;
  scorecardId: string;
  code: string;
  versionNumber: number;
  status: string;
  dataOrigin: string;
  passingScore: number;
  minEvidenceConfidence: number;
  supportedLanguages: string[];
  createdBy: string;
  criteria: CriterionDef[];
}

export interface CriterionResult {
  criterionId: string;
  code: string;
  result: ItemResult;
  method: EvaluationMethod;
  scoreAwarded: number;
  maxScore: number;
  passed: boolean | null;
  criticalFailed: boolean;
  locator: EvidenceLocator | null;
  /** Fragmento ENMASCARADO del turno del sujeto evaluado (nunca del cliente). */
  excerpt: string | null;
  rationale: string;
  confidence: number | null;
  limitation: string | null;
}

export interface SemanticVerdict {
  result: Exclude<ItemResult, 'NOT_EVALUATED'> | 'NOT_EVALUATED';
  rationale: string;
  confidence: number;
  locator?: EvidenceLocator | null;
  limitation?: string;
}

/** Motor semántico intercambiable. En producción no hay ninguno aprobado (Fase 7). */
export interface SemanticEngine {
  readonly code: string;
  readonly version: string;
  evaluate(criterion: CriterionDef, evidence: InteractionEvidence): Promise<SemanticVerdict>;
}

export interface CoverageException {
  code: 'NO_PUBLISHED_SCORECARD' | 'NO_EVIDENCE' | 'LOW_QUALITY_EVIDENCE' | 'UNSUPPORTED_LANGUAGE' | 'ENGINE_ERROR';
  detail: string;
  retryable: boolean;
  /** La excepción exige que una persona revise la interacción. */
  humanReview: boolean;
}

export interface EvaluationOutcome {
  engine: { code: string; version: string };
  evaluatorType: 'AUTOMATED_RULES' | 'AI_AUTOMATED' | 'HUMAN_QA' | 'APPEAL_REVIEW';
  items: CriterionResult[];
  totalScore: number | null;
  scoredWeightPct: number;
  criticalFail: boolean;
  passed: boolean | null;
  status: 'COMPLETED' | 'NEEDS_HUMAN_REVIEW';
  reviewReasons: string[];
  confidence: number | null;
  limitations: string[];
}

// ---------------------------------------------------------------------------------------------
// Patrones por idioma (configurables por criterio con rule_config.patterns[idioma])
// ---------------------------------------------------------------------------------------------
const DEFAULT_PATTERNS: Record<string, Record<string, string[]>> = {
  GREETING_PRESENT: {
    es: ['\\bhola\\b', '\\bbuen[oa]s?\\s+(d[ií]as|tardes|noches)\\b', '\\bbienvenid[oa]s?\\b', '\\bgracias por (comunicarte|contactarnos|escribirnos|llamar)\\b'],
    en: ['\\bhello\\b', '\\bhi\\b', '\\bgood (morning|afternoon|evening)\\b', '\\bwelcome\\b', '\\bthank(s| you) for (contacting|calling|reaching)\\b'],
  },
  CLOSING_PRESENT: {
    es: ['\\balgo m[aá]s\\b', '\\bgracias por (comunicarte|contactarnos|escribirnos|tu paciencia)\\b', '\\bque tengas\\b', '\\bfeliz (d[ií]a|tarde|noche)\\b', '\\bhasta (luego|pronto)\\b', '\\bquedo atent[oa]\\b'],
    en: ['\\banything else\\b', '\\bthank(s| you) for (contacting|calling|reaching|your patience)\\b', '\\bhave a (nice|great|good) (day|evening)\\b', '\\bgoodbye\\b'],
  },
  HANDOFF_WHEN_REQUESTED: {
    es: ['\\b(hablar|comunicarme|pasar(me)?) con (un|una)? ?(asesor|asesora|agente|persona|humano|supervisor)\\b', '\\bquiero (un|una) (asesor|asesora|persona|humano)\\b'],
    en: ['\\b(talk|speak) (to|with) (a|an)? ?(human|agent|person|representative|supervisor)\\b', '\\b(i want|i need) (a|an) (human|agent|representative)\\b'],
  },
};

function patternsFor(rule: string, language: string, config: Record<string, unknown>): RegExp[] | null {
  const configured = (config.patterns as Record<string, string[]> | undefined)?.[language];
  const list = configured ?? DEFAULT_PATTERNS[rule]?.[language];
  if (!list || list.length === 0) return null;
  return list.map((p) => new RegExp(p, 'iu'));
}

const SUBJECT_SPEAKERS: Speaker[] = ['HUMAN_AGENT', 'AI_AGENT'];
const isSubject = (t: EvidenceTurn) => SUBJECT_SPEAKERS.includes(t.speaker);

// ---------------------------------------------------------------------------------------------
// Datos sensibles: detección (regla crítica) y enmascarado de fragmentos
// ---------------------------------------------------------------------------------------------
function luhnValid(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

/** Hallazgos de datos sensibles expuestos por el sujeto evaluado (tipo, sin el valor). */
export function findSensitiveData(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/(?:\d[ -]?){13,19}/g)) {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) found.add('PAYMENT_CARD_NUMBER');
  }
  if (/\b(cvv|cvc|c[oó]digo de seguridad)\b\D{0,15}\d{3,4}\b/iu.test(text)) found.add('CARD_SECURITY_CODE');
  if (/\b(contrase[nñ]a|password|clave|pin)\b\s*(es|is|:|=)\s*\S{3,}/iu.test(text)) found.add('CREDENTIAL');
  return [...found];
}

/** Enmascara dígitos, correos y teléfonos; recorta a 160 caracteres. */
export function maskSensitive(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[correo]')
    .replace(/\d/g, '•')
    .slice(0, 160);
}

export const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

/**
 * Huella verificable de la evidencia: hash de cada turno (no su contenido) con su localizador.
 * Cualquiera puede recalcularla desde la base y comprobar que la evaluación usó esa evidencia.
 */
export function evidenceDigest(ev: InteractionEvidence): { sha256: string; manifest: Record<string, unknown> } {
  const turns = ev.turns.map((t) => ({ locator: t.locator, speaker: t.speaker, sha256: sha256(t.text) }));
  const manifest = {
    conversationId: ev.conversationId,
    source: ev.source,
    language: ev.language,
    channelType: ev.channelType,
    status: ev.status,
    turnCount: ev.turns.length,
    subjectTurns: ev.turns.filter(isSubject).length,
    transcript: ev.transcript,
    captureGaps: ev.captureGaps,
    identity: ev.identity,
    aiAnswers: ev.aiAnswers,
    turns,
  };
  return { sha256: sha256(JSON.stringify(manifest)), manifest };
}

// ---------------------------------------------------------------------------------------------
// Precondiciones: excepciones de cobertura (con motivo)
// ---------------------------------------------------------------------------------------------
export function precheck(ev: InteractionEvidence, sc: ScorecardDef): CoverageException | null {
  if (ev.turns.filter(isSubject).length === 0) {
    return {
      code: 'NO_EVIDENCE',
      detail: ev.isVoice ? `Sin transcripción utilizable (${ev.captureGaps.join(', ') || 'sin turnos'})` : 'Sin turnos del asesor o agente IA',
      // La transcripción de una llamada puede llegar después; un chat sin turnos no cambiará
      retryable: ev.isVoice,
      humanReview: !ev.isVoice,
    };
  }
  if (!sc.supportedLanguages.includes(ev.language)) {
    return {
      code: 'UNSUPPORTED_LANGUAGE',
      detail: `Idioma «${ev.language}» fuera de los soportados por la versión ${sc.versionNumber} (${sc.supportedLanguages.join(', ')})`,
      retryable: false,
      humanReview: true,
    };
  }
  if (ev.source === 'TRANSCRIPT' && ev.transcript && (ev.transcript.avgConfidence ?? 0) < sc.minEvidenceConfidence) {
    return {
      code: 'LOW_QUALITY_EVIDENCE',
      detail: `Confianza ASR ${ev.transcript.avgConfidence ?? 'desconocida'} < mínimo ${sc.minEvidenceConfidence}`,
      retryable: false,
      humanReview: true,
    };
  }
  return null;
}

export function isIncomplete(ev: InteractionEvidence): boolean {
  if (ev.status === 'ABANDONED') return true;
  const last = [...ev.turns].reverse().find((t) => t.speaker !== 'SYSTEM' && t.speaker !== 'UNKNOWN');
  return last?.speaker === 'CONTACT';
}

// ---------------------------------------------------------------------------------------------
// Reglas deterministas
// ---------------------------------------------------------------------------------------------
type RuleVerdict = Pick<CriterionResult, 'result' | 'rationale' | 'locator' | 'excerpt' | 'confidence' | 'limitation'>;

const turnConfidence = (t: EvidenceTurn | undefined) => (t ? (t.confidence ?? 1) : 1);
const verdict = (result: ItemResult, rationale: string, turn?: EvidenceTurn, extra: Partial<RuleVerdict> = {}): RuleVerdict => ({
  result,
  rationale,
  locator: turn?.locator ?? null,
  excerpt: turn && isSubject(turn) ? maskSensitive(turn.text) : null,
  confidence: result === 'NOT_EVALUATED' || result === 'NOT_APPLICABLE' ? null : turnConfidence(turn),
  limitation: null,
  ...extra,
});

function applyRule(c: CriterionDef, ev: InteractionEvidence): RuleVerdict {
  const subjectTurns = ev.turns.filter(isSubject);
  switch (c.ruleCode) {
    case 'GREETING_PRESENT':
    case 'CLOSING_PRESENT': {
      const patterns = patternsFor(c.ruleCode, ev.language, c.ruleConfig);
      if (!patterns) {
        return verdict('NOT_EVALUATED', `La regla no tiene patrones para el idioma «${ev.language}»`, undefined,
          { limitation: 'RULE_LANGUAGE_UNSUPPORTED' });
      }
      const window = Number(c.ruleConfig.turnWindow ?? 3);
      const candidates = c.ruleCode === 'GREETING_PRESENT' ? subjectTurns.slice(0, window) : subjectTurns.slice(-window);
      const hit = candidates.find((t) => patterns.some((p) => p.test(t.text)));
      if (hit) return verdict('PASS', c.ruleCode === 'GREETING_PRESENT' ? 'Saludo presente al inicio' : 'Cierre presente al final', hit);
      const ref = c.ruleCode === 'GREETING_PRESENT' ? candidates[0] : candidates[candidates.length - 1];
      return verdict('FAIL', c.ruleCode === 'GREETING_PRESENT'
        ? `Sin saludo en los primeros ${window} turnos del sujeto`
        : `Sin cierre en los últimos ${window} turnos del sujeto`, ref);
    }
    case 'IDENTITY_VERIFIED':
      return ev.identity.verified
        ? { ...verdict('PASS', 'Identidad verificada durante la interacción'), locator: ev.identity.locator, confidence: 1 }
        : { ...verdict('FAIL', 'No hay verificación de identidad registrada durante la interacción'),
            locator: { type: 'CONVERSATION_FIELD', field: 'contact_identity_verifications' }, confidence: 1 };
    case 'NO_SENSITIVE_DATA_EXPOSED': {
      for (const t of subjectTurns) {
        const kinds = findSensitiveData(t.text);
        if (kinds.length > 0) return verdict('FAIL', `El sujeto expuso datos sensibles: ${kinds.join(', ')}`, t);
      }
      const minConf = Math.min(...subjectTurns.map(turnConfidence));
      return { ...verdict('PASS', 'Sin datos sensibles expuestos por el sujeto'), confidence: Number.isFinite(minConf) ? minConf : 1 };
    }
    case 'CONVERSATION_CLASSIFIED':
      return ev.intent || ev.hasDisposition
        ? { ...verdict('PASS', ev.intent ? 'Interacción clasificada (intención registrada)' : 'Tipificación registrada'),
            locator: { type: 'CONVERSATION_FIELD', field: ev.intent ? 'detected_intent' : 'conversation_dispositions' }, confidence: 1 }
        : { ...verdict('FAIL', 'Sin intención ni tipificación registradas'),
            locator: { type: 'CONVERSATION_FIELD', field: 'detected_intent' }, confidence: 1 };
    case 'KNOWLEDGE_CITED': {
      if (ev.aiAnswers.length === 0) return verdict('NOT_APPLICABLE', 'No hubo respuestas generadas con conocimiento');
      const uncited = ev.aiAnswers.find((a) => a.citations === 0);
      return uncited
        ? { ...verdict('FAIL', 'Hay respuestas de IA sin fuente citada'), locator: { type: 'AI_INTERACTION', id: uncited.aiInteractionId }, confidence: 1 }
        : { ...verdict('PASS', `Todas las respuestas de IA citan fuentes (${ev.aiAnswers.length})`),
            locator: { type: 'AI_INTERACTION', id: ev.aiAnswers[0].aiInteractionId }, confidence: 1 };
    }
    case 'HANDOFF_WHEN_REQUESTED': {
      const patterns = patternsFor(c.ruleCode, ev.language, c.ruleConfig);
      if (!patterns) {
        return verdict('NOT_EVALUATED', `La regla no tiene patrones para el idioma «${ev.language}»`, undefined,
          { limitation: 'RULE_LANGUAGE_UNSUPPORTED' });
      }
      const idx = ev.turns.findIndex((t) => t.speaker === 'CONTACT' && patterns.some((p) => p.test(t.text)));
      if (idx < 0) return verdict('NOT_APPLICABLE', 'El cliente no pidió atención humana');
      const human = ev.turns.slice(idx + 1).find((t) => t.speaker === 'HUMAN_AGENT');
      if (human || ev.hadHumanHandoff) return verdict('PASS', 'Se escaló a una persona tras la solicitud', human);
      return { ...verdict('FAIL', 'El cliente pidió atención humana y no se escaló'), locator: ev.turns[idx].locator, confidence: turnConfidence(ev.turns[idx]) };
    }
    default:
      return verdict('NOT_EVALUATED', `Regla desconocida ${c.ruleCode}`, undefined, { limitation: 'UNKNOWN_RULE' });
  }
}

function applicability(c: CriterionDef, ev: InteractionEvidence, incomplete: boolean): string | null {
  const a = c.applicability ?? {};
  if (a.channels?.length && !a.channels.includes(ev.channelType)) return `No aplica al canal ${ev.channelType}`;
  if (a.subjectTypes?.length && ev.subjectType && !a.subjectTypes.includes(ev.subjectType)) return `No aplica a ${ev.subjectType}`;
  if (a.intents?.length && !(ev.intent && a.intents.includes(ev.intent))) return 'No aplica a la intención de la interacción';
  if (a.requiresComplete && incomplete) return 'No aplica: la conversación quedó incompleta';
  return null;
}

// ---------------------------------------------------------------------------------------------
// Puntuación (compartida por evaluación automática, revisión humana y apelación)
// ---------------------------------------------------------------------------------------------
export function scoreResults(
  items: CriterionResult[],
  sc: Pick<ScorecardDef, 'passingScore' | 'criteria'>,
): Pick<EvaluationOutcome, 'totalScore' | 'scoredWeightPct' | 'criticalFail' | 'passed' | 'status' | 'reviewReasons' | 'confidence'> {
  const applicable = items.filter((i) => i.result !== 'NOT_APPLICABLE');
  const scored = applicable.filter((i) => i.result === 'PASS' || i.result === 'FAIL');
  const applicableWeight = applicable.reduce((s, i) => s + i.maxScore, 0);
  const scoredWeight = scored.reduce((s, i) => s + i.maxScore, 0);
  const awarded = scored.reduce((s, i) => s + i.scoreAwarded, 0);
  const criticalFail = items.some((i) => i.criticalFailed);
  const notEvaluated = applicable.filter((i) => i.result === 'NOT_EVALUATED');
  const reviewReasons: string[] = [];
  if (notEvaluated.length) reviewReasons.push('CRITERIA_NOT_EVALUATED');
  if (criticalFail) reviewReasons.push('CRITICAL_FAIL');
  const totalScore = scoredWeight > 0 ? Number(((awarded / scoredWeight) * 100).toFixed(2)) : null;
  const complete = notEvaluated.length === 0;
  const confidences = scored.map((i) => i.confidence).filter((c): c is number => c !== null);
  return {
    totalScore,
    scoredWeightPct: applicableWeight > 0 ? Number(((scoredWeight / applicableWeight) * 100).toFixed(2)) : 0,
    criticalFail,
    passed: criticalFail ? false : complete && totalScore !== null ? totalScore >= sc.passingScore : null,
    status: reviewReasons.length ? 'NEEDS_HUMAN_REVIEW' : 'COMPLETED',
    reviewReasons,
    confidence: confidences.length ? Number(Math.min(...confidences).toFixed(3)) : null,
  };
}

export function itemFromResult(c: CriterionDef, v: RuleVerdict | SemanticVerdict & { excerpt?: string | null }): CriterionResult {
  const result = v.result;
  const weight = Number(c.weightPct);
  return {
    criterionId: c.id,
    code: c.code,
    result,
    method: c.method,
    scoreAwarded: result === 'PASS' ? weight : 0,
    maxScore: result === 'NOT_APPLICABLE' ? 0 : weight,
    passed: result === 'PASS' ? true : result === 'FAIL' ? false : null,
    criticalFailed: c.isCritical && result === 'FAIL',
    locator: v.locator ?? null,
    excerpt: 'excerpt' in v ? (v.excerpt ?? null) : null,
    rationale: v.rationale,
    confidence: result === 'PASS' || result === 'FAIL' ? (v.confidence ?? null) : null,
    limitation: v.limitation ?? (result === 'NOT_EVALUATED' ? 'NOT_EVALUATED' : null),
  };
}

/** Evalúa una interacción con una versión de scorecard. `semantic` = null: sin motor aprobado. */
export async function evaluateInteraction(
  ev: InteractionEvidence,
  sc: ScorecardDef,
  semantic: SemanticEngine | null,
): Promise<EvaluationOutcome> {
  const incomplete = isIncomplete(ev);
  const limitations: string[] = [];
  if (incomplete) limitations.push('INCOMPLETE_CONVERSATION');
  if (ev.captureGaps.length) limitations.push(...ev.captureGaps.map((g) => `CAPTURE_${g}`));
  if (ev.turns.some((t) => t.speaker === 'UNKNOWN')) limitations.push('DIARIZATION_UNKNOWN_SPEAKERS');

  const items: CriterionResult[] = [];
  let semanticUsed = false;
  for (const c of sc.criteria) {
    const na = applicability(c, ev, incomplete);
    if (na) {
      items.push(itemFromResult(c, { result: 'NOT_APPLICABLE', rationale: na, confidence: 1 }));
      continue;
    }
    if (c.method === 'DETERMINISTIC') {
      items.push(itemFromResult(c, applyRule(c, ev)));
    } else if (c.method === 'HUMAN_ONLY') {
      items.push(itemFromResult(c, { result: 'NOT_EVALUATED', rationale: 'Criterio reservado a revisión humana', confidence: 0,
        limitation: 'HUMAN_ONLY_CRITERION' }));
    } else if (!semantic) {
      items.push(itemFromResult(c, { result: 'NOT_EVALUATED', rationale: 'Sin motor semántico aprobado: requiere revisión humana',
        confidence: 0, limitation: 'SEMANTIC_ENGINE_NOT_CONFIGURED' }));
    } else {
      semanticUsed = true;
      const v = await semantic.evaluate(c, ev);
      items.push(itemFromResult(c, v));
    }
  }
  if (!semantic && sc.criteria.some((c) => c.method === 'SEMANTIC')) limitations.push('SEMANTIC_ENGINE_NOT_CONFIGURED');

  const score = scoreResults(items, sc);
  return {
    engine: semanticUsed && semantic
      ? { code: `${RULES_ENGINE.code}+${semantic.code}`, version: `${RULES_ENGINE.version}+${semantic.version}` }
      : { ...RULES_ENGINE },
    evaluatorType: semanticUsed ? 'AI_AUTOMATED' : 'AUTOMATED_RULES',
    items,
    ...score,
    limitations,
  };
}
