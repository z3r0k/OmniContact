import { describe, expect, it } from 'vitest';
import {
  CriterionDef,
  EvidenceTurn,
  InteractionEvidence,
  ScorecardDef,
  SemanticEngine,
  evaluateInteraction,
  evidenceDigest,
  findSensitiveData,
  maskSensitive,
  precheck,
} from '../src/qa/evaluator';

/**
 * Fase 5 — evaluador de QA (funciones puras). Evidencia SINTÉTICA construida en memoria.
 * El motor semántico de QA-U07 es un MOCK de prueba, identificado como tal; no existe fuera de las pruebas.
 */
let seq = 0;
const turn = (speaker: EvidenceTurn['speaker'], text: string, extra: Partial<EvidenceTurn> = {}): EvidenceTurn => ({
  locator: { type: 'MESSAGE', id: `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`, at: new Date(1_800_000_000_000 + seq * 1000).toISOString() },
  speaker, text, confidence: null, aiInteractionId: null, ...extra,
});

const evidence = (turns: EvidenceTurn[], over: Partial<InteractionEvidence> = {}): InteractionEvidence => ({
  conversationId: '00000000-0000-4000-8000-0000000000aa', channelType: 'WHATSAPP', status: 'RESOLVED', language: 'es',
  intent: 'GENERAL_SUPPORT_INQUIRY', hasDisposition: false, hadHumanHandoff: false, subjectType: 'HUMAN_AGENT',
  subjectUserId: '00000000-0000-4000-8000-0000000000bb', subjectAiAgentId: null, source: 'MESSAGES', turns, transcript: null,
  isVoice: false, captureGaps: [], identity: { verified: true, locator: { type: 'IDENTITY_VERIFICATION', id: 'x' } }, aiAnswers: [],
  ...over,
});

const crit = (code: string, method: CriterionDef['method'], ruleCode: string | null, over: Partial<CriterionDef> = {}): CriterionDef => ({
  id: `crit-${code}`, code, category: 'C', description: code, weightPct: 20, isCritical: false, method, ruleCode, ruleConfig: {},
  applicability: {}, ...over,
});

const scorecard = (criteria: CriterionDef[], over: Partial<ScorecardDef> = {}): ScorecardDef => ({
  versionId: 'v1', scorecardId: 's1', code: 'TEST', versionNumber: 1, status: 'PUBLISHED', dataOrigin: 'OPERATIONAL', passingScore: 80,
  minEvidenceConfidence: 0.6, supportedLanguages: ['es', 'en'], createdBy: 'u1', criteria, ...over,
});

const DET = [
  crit('SALUDO', 'DETERMINISTIC', 'GREETING_PRESENT'),
  crit('CIERRE', 'DETERMINISTIC', 'CLOSING_PRESENT', { applicability: { requiresComplete: true } }),
  crit('PRIVACIDAD', 'DETERMINISTIC', 'IDENTITY_VERIFIED'),
  crit('SENSIBLES', 'DETERMINISTIC', 'NO_SENSITIVE_DATA_EXPOSED', { isCritical: true }),
  crit('CLASIFICACION', 'DETERMINISTIC', 'CONVERSATION_CLASSIFIED'),
];

describe('Fase 5 — evaluador de QA (reglas deterministas, puras)', () => {
  it('QA-U01: conversación normal completa → todas las reglas aprueban, COMPLETED, 100 y aprobada', async () => {
    const ev = evidence([
      turn('CONTACT', 'Necesito saber mi saldo'),
      turn('HUMAN_AGENT', 'Hola, buenos días. Con gusto te ayudo.'),
      turn('HUMAN_AGENT', 'Tu saldo está disponible en la app. ¿Algo más en lo que pueda ayudarte?'),
    ]);
    const out = await evaluateInteraction(ev, scorecard(DET), null);
    expect(out.items.map((i) => [i.code, i.result])).toEqual([
      ['SALUDO', 'PASS'], ['CIERRE', 'PASS'], ['PRIVACIDAD', 'PASS'], ['SENSIBLES', 'PASS'], ['CLASIFICACION', 'PASS'],
    ]);
    expect(out).toMatchObject({ status: 'COMPLETED', totalScore: 100, passed: true, criticalFail: false, scoredWeightPct: 100,
      evaluatorType: 'AUTOMATED_RULES', engine: { code: 'QA_RULES', version: '1.0.0' } });
    // Evidencia localizable: cada resultado apunta al turno o registro que lo sustenta
    expect(out.items[0].locator).toMatchObject({ type: 'MESSAGE' });
    expect(out.items[2].locator).toMatchObject({ type: 'IDENTITY_VERIFICATION' });
  });

  it('QA-U02: datos sensibles → error crítico, fragmento enmascarado, revisión humana; nunca una sanción', async () => {
    const ev = evidence([
      turn('CONTACT', 'Hola, quiero validar mi tarjeta'),
      turn('HUMAN_AGENT', 'Hola, buenas tardes. Su tarjeta 4111 1111 1111 1111 y el CVV 123 están activos. ¿Algo más?'),
    ]);
    const out = await evaluateInteraction(ev, scorecard(DET), null);
    const item = out.items.find((i) => i.code === 'SENSIBLES')!;
    expect(item).toMatchObject({ result: 'FAIL', criticalFailed: true });
    expect(item.excerpt).not.toMatch(/\d/); // sin dígitos: la evidencia no reexpone el dato
    expect(item.rationale).toContain('PAYMENT_CARD_NUMBER');
    expect(out).toMatchObject({ criticalFail: true, passed: false, status: 'NEEDS_HUMAN_REVIEW' });
    expect(out.reviewReasons).toContain('CRITICAL_FAIL');
    // Luhn: un número que no es tarjeta no se marca
    expect(findSensitiveData('Su radicado es 1234 5678 9012 3456')).toEqual([]);
    expect(findSensitiveData('La contraseña es Secreta2027')).toEqual(['CREDENTIAL']);
    expect(maskSensitive('Escriba a ana@example.com o al 3001234567')).toBe('Escriba a [correo] o al ••••••••••');
  });

  it('QA-U03: criterios semánticos sin motor → NOT_EVALUATED con limitación; la evaluación pide revisión humana', async () => {
    const criteria = [...DET, crit('EXACTITUD', 'SEMANTIC', null), crit('PROCEDIMIENTO', 'HUMAN_ONLY', null)];
    const ev = evidence([turn('HUMAN_AGENT', 'Hola, bienvenido.'), turn('HUMAN_AGENT', 'Gracias por comunicarte, que tengas un feliz día.')]);
    const out = await evaluateInteraction(ev, scorecard(criteria), null);
    const exact = out.items.find((i) => i.code === 'EXACTITUD')!;
    expect(exact).toMatchObject({ result: 'NOT_EVALUATED', limitation: 'SEMANTIC_ENGINE_NOT_CONFIGURED', scoreAwarded: 0 });
    expect(out.items.find((i) => i.code === 'PROCEDIMIENTO')).toMatchObject({ result: 'NOT_EVALUATED', limitation: 'HUMAN_ONLY_CRITERION' });
    expect(out.status).toBe('NEEDS_HUMAN_REVIEW');
    expect(out.passed).toBeNull(); // sin todos los criterios no hay veredicto
    expect(out.scoredWeightPct).toBeCloseTo((100 * 100) / 140, 1); // 5×20 puntuados de 7×20 aplicables
    expect(out.limitations).toContain('SEMANTIC_ENGINE_NOT_CONFIGURED');
  });

  it('QA-U04: conversación incompleta → limitación y cierre NO aplicable; criterio no aplicable no penaliza', async () => {
    const ev = evidence([turn('CONTACT', 'Hola'), turn('HUMAN_AGENT', 'Hola, buenos días, ¿en qué te ayudo?'), turn('CONTACT', '¿Sigues ahí?')],
      { status: 'ABANDONED' });
    const out = await evaluateInteraction(ev, scorecard([...DET, crit('CITAS', 'DETERMINISTIC', 'KNOWLEDGE_CITED')]), null);
    expect(out.limitations).toContain('INCOMPLETE_CONVERSATION');
    expect(out.items.find((i) => i.code === 'CIERRE')).toMatchObject({ result: 'NOT_APPLICABLE', maxScore: 0 });
    expect(out.items.find((i) => i.code === 'CITAS')).toMatchObject({ result: 'NOT_APPLICABLE' });
    expect(out).toMatchObject({ totalScore: 100, status: 'COMPLETED', passed: true });
  });

  it('QA-U05: otro idioma — en inglés las reglas usan sus patrones; en un idioma sin patrones quedan NOT_EVALUATED', async () => {
    const en = evidence([turn('HUMAN_AGENT', 'Good morning, welcome!'), turn('HUMAN_AGENT', 'Anything else? Have a nice day.')], { language: 'en' });
    const outEn = await evaluateInteraction(en, scorecard(DET), null);
    expect(outEn.items.find((i) => i.code === 'SALUDO')!.result).toBe('PASS');
    expect(outEn.items.find((i) => i.code === 'CIERRE')!.result).toBe('PASS');
    const fr = evidence([turn('HUMAN_AGENT', 'Bonjour, bienvenue.')], { language: 'fr' });
    // La versión no soporta francés: excepción de cobertura con motivo y revisión humana
    expect(precheck(fr, scorecard(DET))).toMatchObject({ code: 'UNSUPPORTED_LANGUAGE', retryable: false, humanReview: true });
    // Si la versión lo declarara soportado pero la regla no tiene patrones, el criterio no se inventa
    const outFr = await evaluateInteraction(fr, scorecard(DET, { supportedLanguages: ['fr'] }), null);
    expect(outFr.items.find((i) => i.code === 'SALUDO')).toMatchObject({ result: 'NOT_EVALUATED', limitation: 'RULE_LANGUAGE_UNSUPPORTED' });
  });

  it('QA-U06: voz — sin transcripción (excepción reintentable), baja calidad (excepción con revisión humana), confianza propagada', async () => {
    const none = evidence([], { channelType: 'TELEPHONY', isVoice: true, source: 'NONE', captureGaps: ['NO_RECORDING', 'NO_TRANSCRIPT'] });
    expect(precheck(none, scorecard(DET))).toMatchObject({ code: 'NO_EVIDENCE', retryable: true });
    const seg = (speaker: EvidenceTurn['speaker'], text: string, confidence: number) =>
      turn(speaker, text, { confidence, locator: { type: 'TRANSCRIPT_SEGMENT', id: `seg-${++seq}`, transcriptId: 't1', startMs: seq * 1000, endMs: seq * 1000 + 900 } });
    const low = evidence([seg('HUMAN_AGENT', 'hola buenos días', 0.4)], {
      channelType: 'TELEPHONY', isVoice: true, source: 'TRANSCRIPT',
      transcript: { id: 't1', avgConfidence: 0.41, asrProvider: 'SINTETICO', asrModelVersion: 'test', language: 'es' },
    });
    expect(precheck(low, scorecard(DET))).toMatchObject({ code: 'LOW_QUALITY_EVIDENCE', humanReview: true });
    const good = evidence([seg('CONTACT', 'quiero mi saldo', 0.95), seg('HUMAN_AGENT', 'hola buenos días, con gusto', 0.88),
      seg('HUMAN_AGENT', 'algo más en lo que pueda ayudarte', 0.91)], {
      channelType: 'TELEPHONY', isVoice: true, source: 'TRANSCRIPT',
      transcript: { id: 't1', avgConfidence: 0.9, asrProvider: 'SINTETICO', asrModelVersion: 'test', language: 'es' },
    });
    expect(precheck(good, scorecard(DET))).toBeNull();
    const out = await evaluateInteraction(good, scorecard(DET), null);
    expect(out.items.find((i) => i.code === 'SALUDO')).toMatchObject({ result: 'PASS', confidence: 0.88,
      locator: { type: 'TRANSCRIPT_SEGMENT', transcriptId: 't1' } });
    expect(out.confidence).toBeLessThanOrEqual(0.91);
  });

  it('QA-U07: agente IA — respuesta sin cita falla; escalamiento pedido y atendido; motor semántico MOCK identificado', async () => {
    const ev = evidence([
      turn('AI_AGENT', 'Hola, soy el asistente virtual.', { aiInteractionId: 'ai-1' }),
      turn('CONTACT', 'Quiero hablar con un asesor por favor'),
      turn('HUMAN_AGENT', 'Hola, te atiende Laura.'),
    ], { subjectType: 'AI_AGENT', aiAnswers: [{ aiInteractionId: 'ai-1', citations: 0 }] });
    const criteria = [crit('CITAS', 'DETERMINISTIC', 'KNOWLEDGE_CITED'), crit('ESCALA', 'DETERMINISTIC', 'HANDOFF_WHEN_REQUESTED'),
      crit('CLARIDAD', 'SEMANTIC', null)];
    const mock: SemanticEngine = {
      code: 'MOCK-TEST-ONLY', version: '0.0.0-test',
      evaluate: async () => ({ result: 'PASS', rationale: 'MOCK de prueba (no es un modelo)', confidence: 0.7 }),
    };
    const out = await evaluateInteraction(ev, scorecard(criteria), mock);
    expect(out.items.map((i) => [i.code, i.result])).toEqual([['CITAS', 'FAIL'], ['ESCALA', 'PASS'], ['CLARIDAD', 'PASS']]);
    expect(out.items[0].locator).toEqual({ type: 'AI_INTERACTION', id: 'ai-1' });
    expect(out.evaluatorType).toBe('AI_AUTOMATED');
    expect(out.engine).toEqual({ code: 'QA_RULES+MOCK-TEST-ONLY', version: '1.0.0+0.0.0-test' });
    // Sin solicitud de humano, el escalamiento no aplica
    const noReq = await evaluateInteraction(evidence([turn('AI_AGENT', 'Hola')], { subjectType: 'AI_AGENT' }), scorecard([criteria[1]]), null);
    expect(noReq.items[0].result).toBe('NOT_APPLICABLE');
  });

  it('QA-U08: huella de evidencia reproducible y sin contenido (solo hashes y localizadores)', () => {
    const ev = evidence([turn('CONTACT', 'Mi cédula es 123456'), turn('HUMAN_AGENT', 'Hola')]);
    const a = evidenceDigest(ev);
    const b = evidenceDigest(JSON.parse(JSON.stringify(ev)));
    expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(a.sha256).toBe(b.sha256);
    expect(JSON.stringify(a.manifest)).not.toContain('123456');
    expect(evidenceDigest({ ...ev, turns: [...ev.turns, turn('HUMAN_AGENT', 'x')] }).sha256).not.toBe(a.sha256);
  });
});
