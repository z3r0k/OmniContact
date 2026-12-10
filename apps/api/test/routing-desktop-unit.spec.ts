import { describe, expect, it } from 'vitest';
import { compareWithBaseline, editDistancePct, nearestRank } from '../src/ai/acw-metrics';
import { copilotAdvisories } from '../src/ai/copilot-advisories';
import {
  CandidateFacts,
  ConversationFacts,
  DEFAULT_HARD_RULES,
  evaluateCandidate,
  overrideBlockers,
  parseHardRulesConfig,
  QueueFacts,
  rankEligible,
} from '../src/routing/hard-rules';

/** Fase 9 — utilidades puras (sin BD): reglas duras, métricas de ACW y advertencias del copiloto. */
const conv: ConversationFacts = { channelType: 'WEB_CHAT', language: 'es', classification: 'CONFIDENTIAL', jurisdiction: null };
const queue: QueueFacts = { servesChannel: true, requiredSkillIds: ['sk-1'] };
const ok: CandidateFacts = {
  membershipActive: true, queueMemberActive: true, hasInboxPermission: true, presenceState: 'AVAILABLE', isRoutable: true,
  usedCapacity: 1, maxCapacity: 4, channelCapacity: 3, channelLoad: 1, certifiedSkillIds: ['sk-1'], certifiedSkillCodes: ['LANG_ES'],
  avgProficiency: 4, clearance: null, jurisdictions: null, inPublishedShift: false,
};
const rule = (rr: ReturnType<typeof evaluateCandidate>, code: string) => rr.ruleResults.find((r) => r.rule === code)!;

describe('Fase 9 — reglas duras (puras)', () => {
  it('RU-01: candidato completo es elegible; idioma sin mapa y turno/jurisdicción no exigidos quedan NOT_APPLICABLE', () => {
    const r = evaluateCandidate(conv, queue, ok, DEFAULT_HARD_RULES);
    expect(r.eligible).toBe(true);
    expect(rule(r, 'LANGUAGE').outcome).toBe('NOT_APPLICABLE');
    expect(rule(r, 'SCHEDULE').outcome).toBe('NOT_APPLICABLE');
    expect(rule(r, 'JURISDICTION').outcome).toBe('NOT_APPLICABLE');
    expect(r.score).toBeGreaterThan(0);
  });

  it('RU-02: ocupado con capacidad es elegible; en pausa no; capacidad completa no', () => {
    expect(evaluateCandidate(conv, queue, { ...ok, presenceState: 'BUSY' }, DEFAULT_HARD_RULES).eligible).toBe(true);
    const brk = evaluateCandidate(conv, queue, { ...ok, presenceState: 'BREAK' }, DEFAULT_HARD_RULES);
    expect(brk.exclusionReasons).toContain('NO_DISPONIBLE_BREAK');
    const full = evaluateCandidate(conv, queue, { ...ok, usedCapacity: 4 }, DEFAULT_HARD_RULES);
    expect(full.exclusionReasons).toContain('CAPACIDAD_COMPLETA');
  });

  it('RU-03: sin skill certificada, sin permiso o sin membresía → no elegible', () => {
    expect(evaluateCandidate(conv, queue, { ...ok, certifiedSkillIds: [] }, DEFAULT_HARD_RULES).exclusionReasons).toContain('FALTA_SKILL_CERTIFICADA(1)');
    expect(evaluateCandidate(conv, queue, { ...ok, hasInboxPermission: false }, DEFAULT_HARD_RULES).exclusionReasons).toContain('SIN_PERMISO_ATENCION');
    expect(evaluateCandidate(conv, queue, { ...ok, membershipActive: false }, DEFAULT_HARD_RULES).exclusionReasons).toContain('MEMBRESIA_INACTIVA');
    expect(evaluateCandidate(conv, { ...queue, servesChannel: false }, ok, DEFAULT_HARD_RULES).exclusionReasons).toContain('COLA_NO_ATIENDE_WEB_CHAT');
  });

  it('RU-04: idioma, privacidad, turno y jurisdicción según la política', () => {
    const { config } = parseHardRulesConfig({
      languageSkills: { en: ['LANG_EN'] }, requirePublishedShift: true, requireJurisdictionMatch: true, defaultAgentClearance: 'INTERNAL',
    });
    const en: ConversationFacts = { ...conv, language: 'en', jurisdiction: 'CO' };
    const r = evaluateCandidate(en, queue, ok, config);
    expect(r.exclusionReasons).toEqual(expect.arrayContaining([
      'FALTA_SKILL_IDIOMA_en', 'FUERA_DE_TURNO_PUBLICADO', 'HABILITACION_INSUFICIENTE_CONFIDENTIAL', 'JURISDICCION_NO_HABILITADA_CO',
    ]));
    const good = evaluateCandidate(en, queue, {
      ...ok, certifiedSkillCodes: ['LANG_EN'], inPublishedShift: true, clearance: 'RESTRICTED', jurisdictions: ['CO'],
    }, config);
    expect(good.eligible).toBe(true);
  });

  it('RU-05: el override solo puede saltar presencia y capacidad', () => {
    const r1 = evaluateCandidate(conv, queue, { ...ok, presenceState: 'OFFLINE', usedCapacity: 9 }, DEFAULT_HARD_RULES);
    expect(overrideBlockers(r1.ruleResults)).toHaveLength(0);
    const r2 = evaluateCandidate(conv, queue, { ...ok, presenceState: 'OFFLINE', certifiedSkillIds: [] }, DEFAULT_HARD_RULES);
    expect(overrideBlockers(r2.ruleResults).map((b) => b.rule)).toEqual(['CERTIFIED_SKILL']);
  });

  it('RU-06: la política no puede relajar la skill certificada; pesos se normalizan; valores inválidos avisan', () => {
    const p = parseHardRulesConfig({ requireCertifiedSkill: false, scoringWeights: { capacityHeadroom: 3, skillProficiency: 1 }, slaOverflow: 'si' });
    expect(p.warnings).toEqual(expect.arrayContaining(['REQUIRE_CERTIFIED_SKILL_FALSE_IGNORED', 'SLAOVERFLOW_INVALID']));
    expect(p.config.scoringWeights).toEqual({ capacityHeadroom: 0.75, skillProficiency: 0.25 });
    expect(p.config.slaOverflow).toBe(true);
  });

  it('RU-07: desempate determinista (puntaje, carga, id)', () => {
    const c = [
      { userId: 'b', eligible: true, score: 0.5, usedCapacity: 1 },
      { userId: 'a', eligible: true, score: 0.5, usedCapacity: 1 },
      { userId: 'c', eligible: true, score: 0.5, usedCapacity: 0 },
      { userId: 'd', eligible: false, score: null, usedCapacity: 0 },
    ];
    expect(rankEligible(c).map((x) => x.userId)).toEqual(['c', 'a', 'b']);
  });
});

describe('Fase 9 — ACW y copiloto (puras)', () => {
  it('RU-08: percentil nearest-rank y comparación solo con línea base declarada', () => {
    const xs = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    expect(nearestRank(xs, 0.5)).toBe(50);
    expect(nearestRank(xs, 0.9)).toBe(90);
    expect(nearestRank([], 0.5)).toBeNull();
    expect(compareWithBaseline('ACW_MEDIAN_SEC', 50, null).status).toBe('SIN_BASELINE');
    const c = compareWithBaseline('ACW_MEDIAN_SEC', 50, { kpiCode: 'ACW_MEDIAN_SEC', value: 100, method: 'Mediana de 30 días previos', source: 'export', validFrom: '2026-01-01T00:00:00Z' });
    expect(c).toMatchObject({ status: 'COMPARADO', deltaSec: -50, deltaPct: -50 });
  });

  it('RU-09: porcentaje de edición', () => {
    expect(editDistancePct('abc', 'abc')).toBe(0);
    expect(editDistancePct('abcd', 'abxd')).toBe(25);
    expect(editDistancePct('', 'abc')).toBe(100);
  });

  it('RU-10: advertencias de vigencia, abstención, riesgo y lista de verificación; nunca autoenvío', () => {
    const now = new Date('2026-12-09T12:00:00Z');
    const a = copilotAdvisories({
      sources: [
        { sourceLabel: 'S1', title: 'Política A', validFrom: '2026-01-01T00:00:00Z', validTo: '2026-12-15T00:00:00Z' },
        { sourceLabel: 'S2', title: 'Política B', validFrom: '2027-01-01T00:00:00Z', validTo: null },
      ],
      discardedCitations: 1, abstained: false, riskLevel: 'HIGH', humanApprovalRequired: true, blockReasons: [], hasDraft: true,
    }, now);
    const codes = a.warnings.map((w) => w.code);
    expect(codes).toEqual(expect.arrayContaining(['SOURCE_EXPIRING_SOON', 'SOURCE_NOT_YET_VALID', 'SOURCE_WITHOUT_EXPIRY', 'CITATIONS_DISCARDED', 'HIGH_RISK_CASE']));
    expect(a.checklist.map((c) => c.id)).toEqual(expect.arrayContaining(['READ_SOURCES', 'SOURCE_VALIDITY', 'IDENTITY_AND_AUTH']));
    expect(a.insertable).toBe(true);
    const abst = copilotAdvisories({ sources: [], discardedCitations: 0, abstained: true, riskLevel: 'LOW', humanApprovalRequired: false, blockReasons: [], hasDraft: true }, now);
    expect(abst.insertable).toBe(false);
    expect(abst.warnings[0].code).toBe('ABSTAINED');
  });
});
