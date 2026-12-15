import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { engineLabel, explainAcwDraft, humanize, legible, translate } from '../i18n/labels';

/**
 * F13-19 — Los códigos del sistema se leen de su origen (migraciones y código de la API), no de una lista
 * copiada: si alguien añade un estado, un motivo o una acción y no le pone texto, esta prueba falla.
 */
const ROOT = join(__dirname, '../../../..');
const SQL = readdirSync(join(ROOT, 'database/scripts')).filter((f) => f.endsWith('.sql') && !f.endsWith('.down.sql')).sort()
  .map((f) => readFileSync(join(ROOT, 'database/scripts', f), 'utf8')).join('\n');
const tsFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? tsFiles(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));
const API = tsFiles(join(ROOT, 'apps/api/src')).map((f) => ({ f: f.slice(ROOT.length), src: readFileSync(f, 'utf8') }));
const literals = (text: string) => [...text.matchAll(/'([A-Z][A-Z0-9_]+)'/g)].map((m) => m[1]);

/** Columnas cuyo código no se muestra en ninguna pantalla (o tiene su propia tabla de textos en la página). */
const NOT_SHOWN = new Set([
  'access_level', 'activity_type', 'acw_duration_source', 'agent_action', 'agent_decision', 'agent_type', 'algorithm',
  'approved_role', 'artifact_type', 'category', 'closed_reason', 'content_type', 'cost_source', 'decision', 'detected_format', 'eligibility',
  'error_class', 'execution_mode', 'execution_status', 'export_format', 'extraction_mode', 'factor_type', 'feedback_source', 'feedback_type',
  'granularity', 'integration_mode', 'key_custody', 'kpi_code', 'match_method', 'modality', 'notification_channel', 'object_kind',
  'pricing_source', 'purpose', 'reason', 'role_in_conversation', 'route_preference', 'rule_code', 'rule_type', 'secret_purpose',
  'semantic_engine_code', 'session_scope', 'snapshot_type', 'snippet_verification', 'source', 'source_kind', 'stage', 'subject_type',
  'suggestion_type', 'sync_direction', 'tag_source', 'team_role', 'trigger_source', 'unit_type', 'usage_category', 'verdict',
  'verification_method', 'version_kind', 'window_kind', 'event_type', 'av_scan_status',
]);

describe('F13-19 — códigos del sistema en lenguaje claro', () => {
  it('cada valor de los tipos y restricciones visibles de la base tiene texto', () => {
    const missing = new Set<string>();
    let checked = 0;
    for (const m of SQL.matchAll(/CREATE TYPE\s+([\w.]+)\s+AS ENUM\s*\(([^;]*?)\)/g)) {
      for (const c of literals(m[2])) { checked++; if (!translate(c)) missing.add(`${m[1]}: ${c}`); }
    }
    for (const m of SQL.matchAll(/CHECK\s*\(\s*(?:\w+ IS NULL OR )?(\w+)\s+IN\s*\(([^)]*)\)/g)) {
      if (NOT_SHOWN.has(m[1])) continue;
      for (const c of literals(m[2])) { checked++; if (!translate(c)) missing.add(`${m[1]}: ${c}`); }
    }
    expect(checked).toBeGreaterThan(400); // si el patrón deja de encontrar códigos, la prueba no vale
    expect([...missing].sort()).toEqual([]);
  });

  it('cada acción que se escribe en la bitácora tiene texto', () => {
    const actions = new Set<string>();
    const families = new Set<string>();
    const PREFIX = /^(ACW|AI|ALERT|ANALYTICS|AUDIT|AUTH|BREAK_GLASS|CHANNEL|CONTACT|CONVERSATION|COPILOT|IAM|KNOWLEDGE|KPI|LEGAL_HOLD|MESSAGE|MESSAGING|PQRS|QA|QUEUE|RETENTION|ROUTING|SENTIMENT|SKILL|TRAINING|USER_SKILL|WEBCHAT|WFM|WORK_ITEM)_/;
    const collect = (text: string) => {
      for (const c of literals(text)) if (PREFIX.test(c)) actions.add(c);
      for (const m of text.matchAll(/`([A-Z][A-Z_]+_)\$\{/g)) families.add(m[1]);
    };
    for (const { src } of API) {
      for (const m of src.matchAll(/INSERT INTO audit\.audit_events([\s\S]{0,700}?)\);/g)) collect(m[1]);
      for (const m of src.matchAll(/(?:\baudit\w*|recordSensitiveRead)\(([^;]{0,260})/g)) collect(m[1]);
    }
    for (const m of SQL.matchAll(/v_action\s*:=([^;]*);/g)) collect(m[1]);
    // Códigos que acompañan a una acción en el mismo INSERT, no son acciones
    ['AI_AGENT', 'CONTACT_REQUEST', 'QA_RULES', 'ROUTING_ENGINE'].forEach((c) => actions.delete(c));
    expect(actions.size).toBeGreaterThan(110);
    expect([...actions].filter((a) => !a.endsWith('_') && !translate(a)).sort()).toEqual([]);
    expect([...families].filter((f) => !translate(`${f}APPROVED`)).sort()).toEqual([]);
  });

  it('los motivos del asistente, de calidad y de la revisión de archivos tienen texto', () => {
    const pick = (file: RegExp, re: RegExp) => API.filter((x) => file.test(x.f)).flatMap((x) => [...x.src.matchAll(re)].flatMap((m) => literals(m[0])));
    const codes = new Set([
      ...pick(/\/ai\/(grounded-answer|policy|provider-gate)\.ts$/, /(?:(?:[rR]easons?|[bB]lockers|[iI]ssues)\.push\(|[rR]easons?:\s*\[|reason:|uniq\(|\bwhy =)[^;\n]*/g),
      ...pick(/\/ai\/guardrails\.ts$/, /issues\.push\([^;\n]*/g),
      ...pick(/\/qa\/evidence\.ts$/, /(?:captureGaps|gaps)\.push\([^;\n]*/g),
      ...pick(/\/knowledge\//, /\bcode:\s*'[A-Z_]+'/g),
    ]);
    ['SUFFICIENT', 'AMBIGUOUS', 'NONE', 'COPILOT'].forEach((c) => codes.delete(c)); // condiciones de la misma línea, no motivos
    expect(codes.size).toBeGreaterThan(60);
    expect([...codes].filter((c) => !translate(c)).sort()).toEqual([]);
  });

  it('F13-22: cada motor de evaluación que define la API tiene texto', () => {
    const engines = new Set(API.flatMap(({ src }) => [...src.matchAll(/_ENGINE\s*=\s*\{\s*code:\s*'([A-Z][A-Z0-9_]+)'/g)].map((m) => m[1])));
    expect([...engines].sort()).toEqual(expect.arrayContaining(['HUMAN_REVIEW', 'QA_RULES'])); // si el patrón deja de encontrarlos, la prueba no vale
    expect([...engines].filter((c) => !translate(c)).sort()).toEqual([]);
  });

  it('F13-22: un motor compuesto traduce lo del sistema y deja tal cual el motor semántico', () => {
    expect(engineLabel('QA_RULES+GEMINI-QA')).toBe('Reglas de calidad + GEMINI-QA');
    expect(engineLabel('HUMAN_REVIEW')).toBe('Revisión por una persona');
    expect(engineLabel(null)).toBe('—');
  });

  it('un código desconocido se muestra legible y los de la organización no se renombran', () => {
    expect(humanize('KNOWLEDGE_FILE_QUARANTINED')).toBe('Archivo de conocimiento: en cuarentena');
    expect(humanize('CODIGO_SIN_TEXTO')).toBe('Codigo sin texto');
    expect(translate('CODIGO_SIN_TEXTO')).toBeNull();
    expect([legible('VIP_PLATINUM'), legible('PYME_CORP')]).toEqual(['VIP Platinum', 'Pyme Corp']);
  });

  it('el borrador de cierre traduce sus códigos y no toca las palabras del cliente', () => {
    const texto = 'Canal: WEB_CHAT. Motivo detectado: no clasificado. Estado: IN_PROGRESS. El cliente consultó: "Estado: IN_PROGRESS."';
    expect(explainAcwDraft(texto)).toBe(`Canal: ${humanize('WEB_CHAT')}. Motivo detectado: no clasificado. Estado: ${humanize('IN_PROGRESS')}. El cliente consultó: "Estado: IN_PROGRESS."`);
    expect(explainAcwDraft('Canal: WEB_CHAT. Motivo detectado: refund-policy. Estado: CLOSED.')).toContain('WEB_CHAT');
  });
});
