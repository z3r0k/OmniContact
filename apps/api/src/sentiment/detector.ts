import { createHash } from 'node:crypto';

/**
 * Fase 10 — Detector de señales operativas en texto (Blueprint §10.5). Método aprobado: REGLAS LÉXICAS.
 *
 *  - Solo tres señales de apoyo operativo: FRUSTRATION, URGENCY y COMPLAINT_RISK.
 *  - NO infiere atributos sensibles ni estados psicológicos o clínicos: el léxico no contiene términos de
 *    salud, ánimo clínico, religión, orientación, origen ni política (lo verifica una prueba).
 *  - Determinista y explicable: cada señal lista las reglas que dispararon y su posición en el mensaje.
 *    No se copia texto: la evidencia es (mensaje, regla, inicio, fin).
 *  - Idiomas soportados: es, en. Otro idioma → no se analiza (se registra como omitido, no como neutro).
 *  - La puntuación es una señal de apoyo, nunca verdad absoluta ni base de sanciones.
 */
export const DETECTOR_CODE = 'SENTIMENT_RULES';
export const DETECTOR_SEMVER = '1.0.0';

export type SignalCode = 'FRUSTRATION' | 'URGENCY' | 'COMPLAINT_RISK';
export const SIGNALS: SignalCode[] = ['FRUSTRATION', 'URGENCY', 'COMPLAINT_RISK'];
export type Lang = 'es' | 'en';
export const SUPPORTED_LANGUAGES: Lang[] = ['es', 'en'];

interface Rule {
  code: string;
  signal: SignalCode | 'POSITIVE';
  lang: Lang;
  /** Expresión sobre texto en minúsculas y sin tildes. */
  pattern: RegExp;
  weight: number;
  /** Si un negador la precede (hasta 2 palabras), no cuenta. */
  negatable: boolean;
}

const r = (code: string, signal: Rule['signal'], lang: Lang, src: string, weight: number, negatable = true): Rule => ({
  code, signal, lang, pattern: new RegExp(`(?<![a-z0-9])(?:${src})(?![a-z0-9])`, 'g'), weight, negatable,
});

/** Léxico v1.0.0. Cambiar una regla obliga a subir la versión (el hash forma parte de la versión). */
export const RULES: Rule[] = [
  // --- Frustración (es)
  r('ES_FR_HARTO', 'FRUSTRATION', 'es', 'hart[oa]s?|cansad[oa]s? de|aburrid[oa]s? de', 0.5),
  r('ES_FR_REPETICION', 'FRUSTRATION', 'es', 'otra vez|de nuevo lo mismo|siempre lo mismo|por (tercera|cuarta|enesima) vez', 0.35),
  r('ES_FR_YA_DIJE', 'FRUSTRATION', 'es', 'ya (les |lo )?(he|habia|habiamos) (dicho|explicado|llamado|escrito|reportado)', 0.45),
  r('ES_FR_NADIE', 'FRUSTRATION', 'es', 'nadie (me |nos )?(responde|contesta|ayuda|soluciona|da respuesta)', 0.5, false),
  r('ES_FR_CALIFICATIVO', 'FRUSTRATION', 'es', 'pesim[oa]|terrible|inaceptable|indignad[oa]|molest[oa]|furios[oa]|una verguenza|ridicul[oa]|incompetentes?|malisim[oa]', 0.5),
  r('ES_FR_NO_SIRVE', 'FRUSTRATION', 'es', 'no sirven? para nada|no funciona nada|no resuelven nada', 0.5, false),
  r('ES_FR_ESPERA_LARGA', 'FRUSTRATION', 'es', 'llevo (\\d+|varios|muchos|dos|tres|cuatro|cinco) (dias|semanas|meses|horas) (esperando|sin)', 0.45),
  r('ES_FR_MAL_SERVICIO', 'FRUSTRATION', 'es', '(que |muy )?mal servicio|pesima atencion|mala atencion', 0.45),
  // --- Urgencia (es)
  r('ES_UR_URGENTE', 'URGENCY', 'es', 'urgente|urgencia|urge', 0.55),
  r('ES_UR_INMEDIATO', 'URGENCY', 'es', 'inmediat[oa]|inmediatamente|lo antes posible|cuanto antes|ya mismo|hoy mismo', 0.45),
  r('ES_UR_EMERGENCIA', 'URGENCY', 'es', 'es una emergencia|emergencia', 0.55),
  r('ES_UR_PLAZO', 'URGENCY', 'es', '(se )?vence (hoy|manana)|el plazo vence|ultimo dia|no puedo esperar', 0.45),
  r('ES_UR_CORTE', 'URGENCY', 'es', 'me (van a )?(cortar|suspender)|(corte|suspension) del servicio|me quede sin servicio', 0.45),
  // --- Riesgo de reclamo (es)
  r('ES_CR_QUEJA_FORMAL', 'COMPLAINT_RISK', 'es', '(voy a|vamos a|quiero) (poner|presentar|interponer|radicar) (una )?(queja|denuncia|reclamo|demanda)|(queja|reclamo) formal', 0.6),
  r('ES_CR_ENTE', 'COMPLAINT_RISK', 'es', 'superintendencia|defensor del consumidor|defensoria del consumidor|profeco|indecopi|sernac|proteccion al consumidor', 0.6),
  r('ES_CR_LEGAL', 'COMPLAINT_RISK', 'es', 'abogad[oa]|demanda judicial|accion de tutela|tutela', 0.55),
  r('ES_CR_PUBLICO', 'COMPLAINT_RISK', 'es', '(lo voy a |voy a )?(publicar|denunciar) en redes( sociales)?', 0.45),
  r('ES_CR_BAJA', 'COMPLAINT_RISK', 'es', 'cancelar (mi|el) (servicio|contrato|cuenta|plan)|dar(me)? de baja|me cambio de (empresa|compania|operador|banco)', 0.45),
  // --- Positivo (es): solo para la etiqueta global, no genera alertas
  r('ES_POS', 'POSITIVE', 'es', 'gracias|excelente|muy amable|perfecto|solucionado|genial|muy buen servicio', 0.4),

  // --- Frustration (en)
  r('EN_FR_FED_UP', 'FRUSTRATION', 'en', 'fed up|sick (and tired )?of|tired of', 0.5),
  r('EN_FR_REPEAT', 'FRUSTRATION', 'en', 'yet again|once again|same thing again|for the (third|fourth|tenth) time', 0.35),
  r('EN_FR_ALREADY_TOLD', 'FRUSTRATION', 'en', 'i(\'ve| have) (already )?(told|explained|called|reported)', 0.45),
  r('EN_FR_NOBODY', 'FRUSTRATION', 'en', 'nobody (answers|helps|responds|replies)|no one (answers|helps|responds|replies)', 0.5, false),
  r('EN_FR_ADJ', 'FRUSTRATION', 'en', 'terrible|awful|unacceptable|ridiculous|frustrat(ed|ing)|angry|furious|useless|incompetent', 0.5),
  r('EN_FR_WAIT', 'FRUSTRATION', 'en', '(waiting|waited) for (days|weeks|months|hours)', 0.45),
  r('EN_FR_SERVICE', 'FRUSTRATION', 'en', '(worst|horrible|bad) (customer )?service', 0.45),
  // --- Urgency (en)
  r('EN_UR_URGENT', 'URGENCY', 'en', 'urgent|urgently', 0.55),
  r('EN_UR_NOW', 'URGENCY', 'en', 'asap|as soon as possible|immediately|right now|right away', 0.45),
  r('EN_UR_EMERGENCY', 'URGENCY', 'en', 'emergency', 0.55),
  r('EN_UR_DEADLINE', 'URGENCY', 'en', 'deadline (is )?(today|tomorrow)|due today|can(\'t| ?not) wait', 0.45),
  r('EN_UR_CUTOFF', 'URGENCY', 'en', '(going to|will) (cut|shut) (off|down) my|service (was )?(cut|suspended)', 0.45),
  // --- Complaint risk (en)
  r('EN_CR_FORMAL', 'COMPLAINT_RISK', 'en', '(file|filing|submit|lodge) a (formal )?complaint|formal complaint', 0.6),
  r('EN_CR_AUTHORITY', 'COMPLAINT_RISK', 'en', 'regulator|ombudsman|better business bureau|consumer protection', 0.6),
  r('EN_CR_LEGAL', 'COMPLAINT_RISK', 'en', 'lawyer|attorney|lawsuit|sue you|legal action', 0.55),
  r('EN_CR_PUBLIC', 'COMPLAINT_RISK', 'en', 'post (this|it) on social media|going public', 0.45),
  r('EN_CR_CHURN', 'COMPLAINT_RISK', 'en', 'cancel my (account|service|subscription|contract)|switch(ing)? to (another|a different) (provider|company|bank)', 0.45),
  // --- Positive (en)
  r('EN_POS', 'POSITIVE', 'en', 'thanks|thank you|great|excellent|perfect|solved|appreciate', 0.4),
];

const NEGATORS: Record<Lang, string[]> = {
  es: ['no', 'nunca', 'jamas', 'tampoco', 'ni', 'sin'],
  en: ['not', 'never', 'no', "don't", 'dont', "isn't", 'isnt', "wasn't", "aren't", 'without'],
};

/** Versión completa: semver + huella del léxico (cambia si cambia cualquier regla o peso). */
export const LEXICON_SHA256 = createHash('sha256')
  .update(JSON.stringify(RULES.map((x) => [x.code, x.signal, x.lang, x.pattern.source, x.weight, x.negatable])))
  .update(JSON.stringify(NEGATORS))
  .digest('hex');
export const DETECTOR_VERSION = `${DETECTOR_CODE}@${DETECTOR_SEMVER}+${LEXICON_SHA256.slice(0, 12)}`;

export interface RuleHit { code: string; start: number; end: number; negated: boolean }
export interface SignalResult { signal: SignalCode; score: number; rules: RuleHit[] }
export interface DetectionResult {
  status: 'ANALYZED' | 'UNSUPPORTED_LANGUAGE' | 'EMPTY_TEXT';
  language: string | null;
  signals: SignalResult[];
  label: 'VERY_NEGATIVE' | 'NEGATIVE' | 'NEUTRAL' | 'POSITIVE' | 'VERY_POSITIVE';
  sentimentScore: number;
}

/** 'es-CO' → 'es'; valores no reconocidos → null. */
export function normalizeLanguage(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const base = raw.trim().toLowerCase().split(/[-_]/)[0];
  return base || null;
}

/** Minúsculas y sin tildes, conservando la longitud (las posiciones valen para el texto original). */
export function fold(text: string): string {
  let out = '';
  for (const ch of text) {
    const base = ch.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
    // Un carácter puede expandirse (p. ej. 'İ'); se conserva 1:1 para no desplazar posiciones
    out += base.length === ch.length ? base : ch.length === 1 ? (base[0] ?? ' ') : ch;
  }
  return out;
}

function isNegated(folded: string, start: number, lang: Lang): boolean {
  const before = folded.slice(Math.max(0, start - 40), start).split(/[^a-z0-9']+/).filter(Boolean).slice(-2);
  return before.some((w) => NEGATORS[lang].includes(w));
}

const round4 = (x: number) => Math.round(x * 10_000) / 10_000;

export function detect(text: string | null | undefined, languageRaw: string | null | undefined): DetectionResult {
  const language = normalizeLanguage(languageRaw);
  const empty: DetectionResult = { status: 'EMPTY_TEXT', language, signals: [], label: 'NEUTRAL', sentimentScore: 0 };
  if (!text || !text.trim()) return empty;
  if (!language || !(SUPPORTED_LANGUAGES as string[]).includes(language)) {
    return { ...empty, status: 'UNSUPPORTED_LANGUAGE' };
  }
  const lang = language as Lang;
  const folded = fold(text);
  const hits = new Map<string, RuleHit[]>();
  const weights = new Map<string, number[]>();
  for (const rule of RULES) {
    if (rule.lang !== lang) continue;
    rule.pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.pattern.exec(folded)) !== null) {
      const negated = rule.negatable && isNegated(folded, m.index, lang);
      const hit = { code: rule.code, start: m.index, end: m.index + m[0].length, negated };
      hits.set(rule.signal, [...(hits.get(rule.signal) ?? []), hit]);
      if (!negated) weights.set(rule.signal, [...(weights.get(rule.signal) ?? []), rule.weight]);
      if (m[0].length === 0) rule.pattern.lastIndex += 1;
    }
  }
  const combine = (ws: number[]) => 1 - ws.reduce((acc, w) => acc * (1 - w), 1);
  // Intensidad (signos repetidos o mayúsculas sostenidas): solo refuerza una frustración ya detectada
  const letters = text.replace(/[^A-Za-zÁÉÍÓÚÑáéíóúñ]/g, '');
  const caps = letters.length >= 8 && letters.replace(/[^A-ZÁÉÍÓÚÑ]/g, '').length / letters.length >= 0.6;
  const exclam = /[!¡]{2,}/.test(text);
  const signals: SignalResult[] = [];
  for (const signal of SIGNALS) {
    const ws = weights.get(signal) ?? [];
    const rules = hits.get(signal) ?? [];
    if (signal === 'FRUSTRATION' && ws.length > 0) {
      if (caps) { ws.push(0.15); rules.push({ code: 'INT_CAPS', start: 0, end: text.length, negated: false }); }
      if (exclam) { ws.push(0.1); rules.push({ code: 'INT_EXCLAMATION', start: text.search(/[!¡]{2,}/), end: text.search(/[!¡]{2,}/) + 2, negated: false }); }
    }
    if (rules.length) signals.push({ signal, score: round4(Math.min(1, combine(ws))), rules });
  }
  const negative = Math.max(0, ...signals.filter((s) => s.signal !== 'URGENCY').map((s) => s.score));
  const positive = (weights.get('POSITIVE') ?? []).length ? combine(weights.get('POSITIVE')!) : 0;
  const sentimentScore = round4(Math.max(-1, Math.min(1, positive - negative)));
  const label = sentimentScore <= -0.7 ? 'VERY_NEGATIVE' : sentimentScore <= -0.3 ? 'NEGATIVE'
    : sentimentScore >= 0.7 ? 'VERY_POSITIVE' : sentimentScore >= 0.3 ? 'POSITIVE' : 'NEUTRAL';
  return { status: 'ANALYZED', language, signals, label, sentimentScore };
}

/** Umbrales de una política: por defecto, por idioma y por canal (el más específico gana). */
export interface ThresholdSet {
  default: Partial<Record<SignalCode, number>>;
  byLanguage?: Record<string, Partial<Record<SignalCode, number>>>;
  byChannel?: Record<string, Partial<Record<SignalCode, number>>>;
}

/** Umbral aplicable o null (sin umbral para esa señal → no alerta). Canal > idioma > defecto. */
export function thresholdFor(t: ThresholdSet, signal: SignalCode, language: string, channel: string): number | null {
  return t.byChannel?.[channel]?.[signal] ?? t.byLanguage?.[language]?.[signal] ?? t.default[signal] ?? null;
}
