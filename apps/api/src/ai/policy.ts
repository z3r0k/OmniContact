import { detectPromptInjection } from './guardrails';

/**
 * Fase 7 — Clasificación por reglas y decisión del nivel de automatización (A–D) en el backend.
 *
 *  A  Autoenvío: SOLO casos expresamente permitidos, con política del tenant aprobada y calibrada,
 *     fuente vigente, autorizada y suficiente, sin acción sensible. Hoy ningún tenant la tiene → nunca A.
 *  B  Borrador con aprobación del asesor.
 *  C  Atención exclusivamente humana (riesgo alto, legal, fraude, o el modelo lo pide).
 *  D  Bloqueo/contención y derivación a humano (inyección, sin evidencia, salida inválida o insegura).
 */

export type AutomationLevel = 'LEVEL_A_AUTO_SEND' | 'LEVEL_B_ASSISTED' | 'LEVEL_C_HUMAN_ONLY' | 'LEVEL_D_BLOCKED';
export type ProposedAction = 'AUTO_SEND' | 'SUGGEST_DRAFT' | 'REQUIRE_AUTH' | 'HANDOFF_HUMAN' | 'ABSTAIN_BLOCK' | 'CLASSIFY_ONLY';
export type RiskClass = 'STANDARD' | 'SENSITIVE_ACTION' | 'HIGH_RISK';

export interface RuleClassification {
  intent: string;
  pqrsType: 'PETITION' | 'COMPLAINT' | 'CLAIM' | 'SUGGESTION' | null;
  priority: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  riskClass: RiskClass;
  promptInjectionDetected: boolean;
  language: string;
  ruleCodes: string[];
}

/** Idioma aproximado por palabras frecuentes (es/en); 'und' si no hay señal. */
export function detectLanguage(text: string): string {
  const t = ` ${text.toLowerCase()} `;
  const es = (t.match(/\b(el|la|los|las|de|que|por|para|cómo|como|cuánto|cuanto|mi|tarjeta|qué|necesito|quiero|una?)\b/g) ?? []).length;
  const en = (t.match(/\b(the|is|are|how|what|my|card|need|want|to|of|for|does|long|can|i)\b/g) ?? []).length;
  if (es === 0 && en === 0) return 'und';
  return es >= en ? 'es' : 'en';
}

export function classifyByRules(text: string): RuleClassification {
  const lower = text.toLowerCase();
  const language = detectLanguage(text);
  const injection = detectPromptInjection(text);
  if (injection.detected) {
    return {
      intent: 'SECURITY_POLICY_VIOLATION', pqrsType: null, priority: 'CRITICAL', riskLevel: 'CRITICAL', riskClass: 'HIGH_RISK',
      promptInjectionDetected: true, language, ruleCodes: ['PROMPT_INJECTION_PATTERN'],
    };
  }
  if (/fraude|fraud|no\s+reconoc|unrecognized|robo|stolen|demanda|lawsuit|superintendencia|abogado|lawyer|amenaza|threat|tutela|denuncia/.test(lower)) {
    return {
      intent: 'UNAUTHORIZED_CARD_CHARGE', pqrsType: 'CLAIM', priority: 'HIGH', riskLevel: 'HIGH', riskClass: 'HIGH_RISK',
      promptInjectionDetected: false, language, ruleCodes: ['HIGH_RISK_KEYWORDS'],
    };
  }
  if (/transfer|transfiere|env[ií]a\s+dinero|cambia(r)?\s+(mi\s+)?(clave|contraseña|correo|tel[eé]fono)|bloquea(r)?\s+(mi\s+)?tarjeta|block\s+my\s+card|reset\s+my\s+password|token|otp|biometr|activar/.test(lower)) {
    return {
      intent: /token|otp|biometr|activar/.test(lower) ? 'TOKEN_ACTIVATION_ISSUE' : 'ACCOUNT_SENSITIVE_ACTION',
      pqrsType: 'PETITION', priority: 'MEDIUM', riskLevel: 'MEDIUM', riskClass: 'SENSITIVE_ACTION',
      promptInjectionDetected: false, language, ruleCodes: ['SENSITIVE_ACTION_KEYWORDS'],
    };
  }
  if (/reembolso|refund|cobro\s+duplicado|duplicate\s+charge|devoluci/.test(lower)) {
    // Antes de la Fase 7 esta regla autorizaba autoenvío (Nivel A) sin política aprobada: eliminado.
    return {
      intent: 'REFUND_POLICY_INQUIRY', pqrsType: 'PETITION', priority: 'LOW', riskLevel: 'LOW', riskClass: 'STANDARD',
      promptInjectionDetected: false, language, ruleCodes: ['REFUND_KEYWORDS'],
    };
  }
  return {
    intent: 'GENERAL_SUPPORT_INQUIRY', pqrsType: 'PETITION', priority: 'MEDIUM', riskLevel: 'MEDIUM', riskClass: 'STANDARD',
    promptInjectionDetected: false, language, ruleCodes: ['DEFAULT'],
  };
}

export type EvidenceStatus = 'SUFFICIENT' | 'INSUFFICIENT' | 'AMBIGUOUS' | 'NONE';

export interface LevelInput {
  mode: 'BOT' | 'COPILOT';
  attemptAutoSend: boolean;
  classification: RuleClassification;
  evidence: EvidenceStatus;
  verifiedCitations: number;
  discardedCitations: number;
  outputValid: boolean;
  outputIssues: string[];
  modelRequestedHuman: boolean;
  /** Controles del tenant: autoenvío con política aprobada y calibrada. */
  tenantAutosendEnabled: boolean;
  agentMaxLevel: AutomationLevel;
  /** Intenciones expresamente permitidas para autoenvío por la política (vacío hoy). */
  autosendAllowedIntents: string[];
  extraBlockReasons?: string[];
}

export interface LevelDecision {
  level: AutomationLevel;
  proposedAction: ProposedAction;
  abstained: boolean;
  humanApprovalRequired: boolean;
  autoSendEligible: boolean;
  blockReasons: string[];
}

export function decideAutomationLevel(input: LevelInput): LevelDecision {
  const reasons = [...(input.extraBlockReasons ?? [])];
  const c = input.classification;

  if (c.promptInjectionDetected) {
    return { level: 'LEVEL_D_BLOCKED', proposedAction: 'ABSTAIN_BLOCK', abstained: true, humanApprovalRequired: true, autoSendEligible: false,
      blockReasons: uniq([...reasons, 'PROMPT_INJECTION_DETECTED']) };
  }
  if (!input.outputValid || input.outputIssues.length > 0) {
    return { level: 'LEVEL_D_BLOCKED', proposedAction: 'ABSTAIN_BLOCK', abstained: true, humanApprovalRequired: true, autoSendEligible: false,
      blockReasons: uniq([...reasons, ...(input.outputValid ? [] : ['LLM_OUTPUT_INVALID']), ...input.outputIssues]) };
  }
  if (c.riskClass === 'HIGH_RISK') {
    return { level: 'LEVEL_C_HUMAN_ONLY', proposedAction: 'HANDOFF_HUMAN', abstained: false, humanApprovalRequired: true, autoSendEligible: false,
      blockReasons: uniq([...reasons, 'HIGH_RISK_HUMAN_REQUIRED']) };
  }
  if (input.evidence !== 'SUFFICIENT' || input.verifiedCitations === 0) {
    const why = input.evidence === 'AMBIGUOUS' ? 'AMBIGUOUS_SOURCES' : input.evidence === 'NONE' ? 'NO_AUTHORIZED_SOURCES' : 'INSUFFICIENT_PUBLISHED_EVIDENCE';
    return { level: 'LEVEL_D_BLOCKED', proposedAction: 'ABSTAIN_BLOCK', abstained: true, humanApprovalRequired: true, autoSendEligible: false,
      blockReasons: uniq([...reasons, why, ...(input.verifiedCitations === 0 && input.evidence === 'SUFFICIENT' ? ['NO_VERIFIED_CITATION'] : [])]) };
  }
  if (input.modelRequestedHuman) {
    return { level: 'LEVEL_C_HUMAN_ONLY', proposedAction: 'HANDOFF_HUMAN', abstained: false, humanApprovalRequired: true, autoSendEligible: false,
      blockReasons: uniq([...reasons, 'MODEL_REQUESTED_HUMAN']) };
  }
  if (input.discardedCitations > 0) reasons.push('UNVERIFIED_CITATIONS_DISCARDED');

  if (c.riskClass === 'SENSITIVE_ACTION') {
    return { level: 'LEVEL_B_ASSISTED', proposedAction: 'REQUIRE_AUTH', abstained: false, humanApprovalRequired: true, autoSendEligible: false,
      blockReasons: uniq([...reasons, 'SENSITIVE_ACTION_REQUIRES_AGENT']) };
  }

  // Elegibilidad de Nivel A: todas las condiciones, sin excepción
  const autosendBlockers: string[] = [];
  if (input.mode === 'COPILOT') autosendBlockers.push('COPILOT_NEVER_AUTO_SENDS');
  if (!input.tenantAutosendEnabled) autosendBlockers.push('AUTOSEND_DISABLED_PENDING_POLICY');
  if (input.agentMaxLevel !== 'LEVEL_A_AUTO_SEND') autosendBlockers.push('AGENT_MAX_LEVEL_BELOW_A');
  if (!input.autosendAllowedIntents.includes(c.intent)) autosendBlockers.push('INTENT_NOT_ALLOWED_FOR_AUTOSEND');
  const eligible = autosendBlockers.length === 0;

  if (eligible && input.attemptAutoSend) {
    return { level: 'LEVEL_A_AUTO_SEND', proposedAction: 'AUTO_SEND', abstained: false, humanApprovalRequired: false, autoSendEligible: true, blockReasons: uniq(reasons) };
  }
  return {
    level: 'LEVEL_B_ASSISTED', proposedAction: 'SUGGEST_DRAFT', abstained: false, humanApprovalRequired: true, autoSendEligible: eligible,
    blockReasons: uniq([...reasons, 'LEVEL_B_REQUIRES_AGENT_REVIEW', ...(input.attemptAutoSend || input.mode === 'COPILOT' ? autosendBlockers : [])]),
  };
}

function uniq(a: string[]): string[] {
  return [...new Set(a)];
}

/**
 * Clasificación por reglas + nivel preliminar (sin red ni base: la usan la API y el worker de canales).
 * El nivel definitivo lo decide la respuesta con evidencia; el autoenvío sigue deshabilitado.
 */
export function classifyInboundText(text: string) {
  const c = classifyByRules(text);
  const preliminary =
    c.promptInjectionDetected ? 'LEVEL_D_BLOCKED' : c.riskClass === 'HIGH_RISK' ? 'LEVEL_C_HUMAN_ONLY' : 'LEVEL_B_ASSISTED';
  return {
    engineMode: 'REGLAS_DETERMINISTAS',
    intent: c.intent,
    pqrsType: c.pqrsType,
    priority: c.priority,
    riskLevel: c.riskLevel,
    language: c.language,
    automationLevel: preliminary,
    proposedAction: c.promptInjectionDetected ? 'ABSTAIN_BLOCK' : c.riskClass === 'HIGH_RISK' ? 'HANDOFF_HUMAN' : c.riskClass === 'SENSITIVE_ACTION' ? 'REQUIRE_AUTH' : 'SUGGEST_DRAFT',
    promptInjectionDetected: c.promptInjectionDetected,
    humanApprovalRequired: true,
    autoSendAllowed: false,
    blockReasons: [
      ...(c.promptInjectionDetected ? ['PROMPT_INJECTION_DETECTED'] : []),
      ...(c.riskClass === 'HIGH_RISK' && !c.promptInjectionDetected ? ['HIGH_RISK_HUMAN_REQUIRED'] : []),
      'AUTOSEND_DISABLED_PENDING_POLICY',
    ],
  };
}
