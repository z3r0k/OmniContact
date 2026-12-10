import { createHash } from 'node:crypto';

/**
 * Fase 9 — Reglas duras de elegibilidad (Blueprint §8.1–§8.3). Funciones puras: el servicio carga los
 * hechos y aquí se decide. Ningún candidato que falle una regla obligatoria puede ser elegido por el
 * enrutamiento automático; el override humano solo puede saltar presencia y capacidad (con motivo).
 *
 * Cada regla produce PASS | FAIL | NOT_APPLICABLE con un detalle. NOT_APPLICABLE significa que la regla
 * no puede evaluarse con los datos o la política vigentes (p. ej. idioma sin mapa en la política); se
 * registra para que el hueco sea visible, nunca se interpreta como aprobación silenciosa de algo exigido.
 */
export const ROUTING_ENGINE_ID = 'RULES_HARD_FILTER_V2';

export type RuleCode =
  | 'TENANT_MEMBERSHIP'
  | 'PERMISSION'
  | 'QUEUE_MEMBERSHIP'
  | 'CHANNEL'
  | 'LANGUAGE'
  | 'CERTIFIED_SKILL'
  | 'PRESENCE'
  | 'CAPACITY'
  | 'SCHEDULE'
  | 'PRIVACY'
  | 'JURISDICTION';

export type RuleOutcome = 'PASS' | 'FAIL' | 'NOT_APPLICABLE';
export interface RuleResult { rule: RuleCode; outcome: RuleOutcome; detail: string }

/** Reglas que un supervisor puede saltar con motivo en un override (§8.3). El resto, nunca. */
export const OVERRIDABLE_RULES: ReadonlySet<RuleCode> = new Set(['PRESENCE', 'CAPACITY']);

export const CLASSIFICATION_RANK: Record<string, number> = { PUBLIC: 0, INTERNAL: 1, CONFIDENTIAL: 2, RESTRICTED: 3, PII_SENSITIVE: 4 };

export interface HardRulesConfig {
  /** Código de idioma (es, en…) → códigos de skill de idioma que lo habilitan. Sin entrada: NOT_APPLICABLE. */
  languageSkills: Record<string, string[]>;
  /** Habilitación de quien no declara `dataClearance` en su membresía. */
  defaultAgentClearance: keyof typeof CLASSIFICATION_RANK;
  requireJurisdictionMatch: boolean;
  requirePublishedShift: boolean;
  shiftActivityTypes: string[];
  /** Desbordamiento determinista a overflow_queue_id cuando se supera max_wait_sec y no hay elegibles. */
  slaOverflow: boolean;
  scoringWeights: { capacityHeadroom: number; skillProficiency: number };
}

export const DEFAULT_HARD_RULES: HardRulesConfig = {
  languageSkills: {},
  defaultAgentClearance: 'CONFIDENTIAL',
  requireJurisdictionMatch: false,
  requirePublishedShift: false,
  shiftActivityTypes: ['PRODUCTION'],
  slaOverflow: true,
  scoringWeights: { capacityHeadroom: 0.6, skillProficiency: 0.4 },
};

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/**
 * Configuración efectiva desde `hard_rules_config` de la versión de política. Las claves desconocidas o
 * inválidas se ignoran con aviso (la política no puede relajar reglas siempre obligatorias: permiso,
 * canal, skill certificada, membresía).
 */
export function parseHardRulesConfig(raw: unknown): { config: HardRulesConfig; warnings: string[] } {
  const warnings: string[] = [];
  const c: HardRulesConfig = JSON.parse(JSON.stringify(DEFAULT_HARD_RULES));
  if (!isObj(raw)) return { config: c, warnings: raw == null ? [] : ['HARD_RULES_CONFIG_NOT_OBJECT'] };
  if (isObj(raw.languageSkills)) {
    for (const [lang, codes] of Object.entries(raw.languageSkills)) {
      if (/^[a-z]{2,3}$/.test(lang) && Array.isArray(codes) && codes.every((x) => typeof x === 'string' && x.length > 0)) {
        c.languageSkills[lang] = codes as string[];
      } else warnings.push(`LANGUAGE_SKILLS_INVALID(${lang})`);
    }
  }
  if (typeof raw.defaultAgentClearance === 'string') {
    if (raw.defaultAgentClearance in CLASSIFICATION_RANK) c.defaultAgentClearance = raw.defaultAgentClearance as HardRulesConfig['defaultAgentClearance'];
    else warnings.push('DEFAULT_AGENT_CLEARANCE_INVALID');
  }
  for (const k of ['requireJurisdictionMatch', 'requirePublishedShift', 'slaOverflow'] as const) {
    if (raw[k] !== undefined) {
      if (typeof raw[k] === 'boolean') c[k] = raw[k] as boolean;
      else warnings.push(`${k.toUpperCase()}_INVALID`);
    }
  }
  if (Array.isArray(raw.shiftActivityTypes) && raw.shiftActivityTypes.every((x) => typeof x === 'string')) c.shiftActivityTypes = raw.shiftActivityTypes as string[];
  if (raw.requireCertifiedSkill === false) warnings.push('REQUIRE_CERTIFIED_SKILL_FALSE_IGNORED');
  if (isObj(raw.scoringWeights)) {
    const a = Number(raw.scoringWeights.capacityHeadroom);
    const b = Number(raw.scoringWeights.skillProficiency);
    if (Number.isFinite(a) && Number.isFinite(b) && a >= 0 && b >= 0 && a + b > 0) c.scoringWeights = { capacityHeadroom: a / (a + b), skillProficiency: b / (a + b) };
    else warnings.push('SCORING_WEIGHTS_INVALID');
  }
  return { config: c, warnings };
}

export const configSha256 = (c: HardRulesConfig) => createHash('sha256').update(JSON.stringify(c)).digest('hex');

export interface ConversationFacts {
  channelType: string;
  language: string | null;
  classification: string | null;
  jurisdiction: string | null;
}

export interface QueueFacts {
  servesChannel: boolean;
  requiredSkillIds: string[];
}

export interface CandidateFacts {
  membershipActive: boolean;
  queueMemberActive: boolean;
  hasInboxPermission: boolean;
  presenceState: string | null;
  isRoutable: boolean | null;
  /** Carga real ponderada calculada al decidir (conversaciones abiertas asignadas). */
  usedCapacity: number;
  maxCapacity: number;
  channelCapacity: number | null;
  /** Conversaciones abiertas del mismo tipo de canal (voz, chat o correo) que ya atiende. */
  channelLoad: number;
  certifiedSkillIds: string[];
  certifiedSkillCodes: string[];
  avgProficiency: number | null;
  clearance: string | null;
  jurisdictions: string[] | null;
  inPublishedShift: boolean;
}

const ROUTABLE_STATES = new Set(['AVAILABLE', 'BUSY']);

export function evaluateCandidate(conv: ConversationFacts, queue: QueueFacts, cand: CandidateFacts, cfg: HardRulesConfig): {
  ruleResults: RuleResult[];
  eligible: boolean;
  exclusionReasons: string[];
  score: number | null;
  contributions: Record<string, number>;
} {
  const r: RuleResult[] = [];
  const add = (rule: RuleCode, outcome: RuleOutcome, detail: string) => r.push({ rule, outcome, detail });

  add('TENANT_MEMBERSHIP', cand.membershipActive ? 'PASS' : 'FAIL', cand.membershipActive ? 'Membresía activa en la organización' : 'MEMBRESIA_INACTIVA');
  add('PERMISSION', cand.hasInboxPermission ? 'PASS' : 'FAIL', cand.hasInboxPermission ? 'Tiene conversation.inbox.handle' : 'SIN_PERMISO_ATENCION');
  add('QUEUE_MEMBERSHIP', cand.queueMemberActive ? 'PASS' : 'FAIL', cand.queueMemberActive ? 'Miembro activo de la cola' : 'NO_ES_MIEMBRO_DE_LA_COLA');
  if (!queue.servesChannel) add('CHANNEL', 'FAIL', `COLA_NO_ATIENDE_${conv.channelType}`);
  else if (cand.channelCapacity !== null && cand.channelCapacity <= 0) add('CHANNEL', 'FAIL', `SIN_CAPACIDAD_PARA_${conv.channelType}`);
  else add('CHANNEL', 'PASS', `Atiende ${conv.channelType}`);

  if (!conv.language) add('LANGUAGE', 'NOT_APPLICABLE', 'IDIOMA_NO_DETECTADO');
  else {
    const codes = cfg.languageSkills[conv.language.slice(0, 2).toLowerCase()];
    if (!codes || codes.length === 0) add('LANGUAGE', 'NOT_APPLICABLE', `IDIOMA_${conv.language}_SIN_MAPA_EN_POLITICA`);
    else if (codes.some((c) => cand.certifiedSkillCodes.includes(c))) add('LANGUAGE', 'PASS', `Skill certificada de idioma ${conv.language}`);
    else add('LANGUAGE', 'FAIL', `FALTA_SKILL_IDIOMA_${conv.language}`);
  }

  const certified = new Set(cand.certifiedSkillIds);
  const missing = queue.requiredSkillIds.filter((id) => !certified.has(id));
  add('CERTIFIED_SKILL', missing.length ? 'FAIL' : 'PASS', missing.length ? `FALTA_SKILL_CERTIFICADA(${missing.length})` : 'Skills requeridas certificadas y vigentes');

  if (!cand.presenceState) add('PRESENCE', 'FAIL', 'SIN_REGISTRO_DE_PRESENCIA');
  else if (!ROUTABLE_STATES.has(cand.presenceState) || cand.isRoutable === false) add('PRESENCE', 'FAIL', `NO_DISPONIBLE_${cand.presenceState}`);
  else add('PRESENCE', 'PASS', cand.presenceState);

  if (cand.maxCapacity <= 0) add('CAPACITY', 'FAIL', 'SIN_CAPACIDAD_CONFIGURADA');
  else if (cand.usedCapacity >= cand.maxCapacity) add('CAPACITY', 'FAIL', 'CAPACIDAD_COMPLETA');
  // F13-08: el máximo por canal que se configura en la cola se respeta, no solo se guarda
  else if (cand.channelCapacity !== null && cand.channelCapacity > 0 && cand.channelLoad >= cand.channelCapacity) {
    add('CAPACITY', 'FAIL', `CAPACIDAD_DE_CANAL_COMPLETA(${cand.channelLoad}/${cand.channelCapacity})`);
  } else add('CAPACITY', 'PASS', `${cand.usedCapacity}/${cand.maxCapacity}`);

  if (!cfg.requirePublishedShift) add('SCHEDULE', 'NOT_APPLICABLE', 'POLITICA_NO_EXIGE_TURNO');
  else add('SCHEDULE', cand.inPublishedShift ? 'PASS' : 'FAIL', cand.inPublishedShift ? 'Turno publicado en vigor' : 'FUERA_DE_TURNO_PUBLICADO');

  const need = conv.classification ? CLASSIFICATION_RANK[conv.classification] : undefined;
  if (need === undefined) add('PRIVACY', 'NOT_APPLICABLE', 'CONVERSACION_SIN_CLASIFICACION');
  else {
    const clearance = cand.clearance && cand.clearance in CLASSIFICATION_RANK ? cand.clearance : cfg.defaultAgentClearance;
    const ok = CLASSIFICATION_RANK[clearance] >= need;
    add('PRIVACY', ok ? 'PASS' : 'FAIL', ok ? `Habilitación ${clearance} ≥ ${conv.classification}` : `HABILITACION_INSUFICIENTE_${conv.classification}`);
  }

  if (!cfg.requireJurisdictionMatch) add('JURISDICTION', 'NOT_APPLICABLE', 'POLITICA_NO_EXIGE_JURISDICCION');
  else if (!conv.jurisdiction) add('JURISDICTION', 'NOT_APPLICABLE', 'CONVERSACION_SIN_JURISDICCION');
  else {
    const ok = (cand.jurisdictions ?? []).includes(conv.jurisdiction);
    add('JURISDICTION', ok ? 'PASS' : 'FAIL', ok ? `Habilitado en ${conv.jurisdiction}` : `JURISDICCION_NO_HABILITADA_${conv.jurisdiction}`);
  }

  const exclusionReasons = r.filter((x) => x.outcome === 'FAIL').map((x) => x.detail);
  const eligible = exclusionReasons.length === 0;
  const headroom = cand.maxCapacity > 0 ? Math.max(0, 1 - cand.usedCapacity / cand.maxCapacity) : 0;
  const proficiency = cand.avgProficiency !== null ? cand.avgProficiency / 5 : queue.requiredSkillIds.length === 0 ? 1 : 0;
  const contributions = {
    capacity_headroom: Number((headroom * cfg.scoringWeights.capacityHeadroom).toFixed(4)),
    skill_proficiency_avg: Number((proficiency * cfg.scoringWeights.skillProficiency).toFixed(4)),
  };
  return {
    ruleResults: r,
    eligible,
    exclusionReasons,
    score: eligible ? Number((contributions.capacity_headroom + contributions.skill_proficiency_avg).toFixed(4)) : null,
    contributions,
  };
}

/** ¿El override puede asignar a este candidato? Solo si las únicas reglas fallidas son saltables. */
export function overrideBlockers(ruleResults: RuleResult[]): RuleResult[] {
  return ruleResults.filter((x) => x.outcome === 'FAIL' && !OVERRIDABLE_RULES.has(x.rule));
}

/** Desempate determinista: mayor puntaje, luego menor carga, luego id (estable entre ejecuciones). */
export function rankEligible<T extends { eligible: boolean; score: number | null; userId: string; usedCapacity: number }>(cands: T[]): T[] {
  return cands
    .filter((c) => c.eligible)
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.usedCapacity - b.usedCapacity || a.userId.localeCompare(b.userId));
}

/** Carga ponderada (misma fórmula que la presencia): voz 1, chat 0,5, correo 0,25. */
export const weightedLoad = (voice: number, chat: number, email: number) => voice * 1 + chat * 0.5 + email * 0.25;
