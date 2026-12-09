/**
 * Fase 9 — Advertencias y lista de verificación del copiloto (puras, sin E/S).
 *
 * El copiloto NUNCA envía: el asesor inserta el texto en su editor, lo revisa y lo envía él.
 * Estas señales le dicen qué revisar antes de hacerlo; no bloquean ni reescriben la sugerencia.
 */
export type AdvisorySeverity = 'INFO' | 'WARNING' | 'HIGH';

export interface CopilotAdvisory {
  code: string;
  severity: AdvisorySeverity;
  detail: string;
  sourceLabel?: string;
}

export interface ChecklistItem {
  id: string;
  text: string;
  required: boolean;
}

export interface AdvisorySource {
  sourceLabel?: string | null;
  title?: string | null;
  validFrom: string | null;
  validTo: string | null;
  verification?: string | null;
}

export interface AdvisoryInput {
  sources: AdvisorySource[];
  discardedCitations: number;
  abstained: boolean;
  riskLevel: string | null;
  humanApprovalRequired: boolean;
  blockReasons: string[];
  hasDraft: boolean;
}

/** Días antes del vencimiento de una fuente a partir de los cuales se avisa. */
export const EXPIRY_WARNING_DAYS = 14;

export function copilotAdvisories(input: AdvisoryInput, now = new Date()): { warnings: CopilotAdvisory[]; checklist: ChecklistItem[]; insertable: boolean } {
  const warnings: CopilotAdvisory[] = [];
  const t = now.getTime();
  for (const s of input.sources) {
    const label = s.sourceLabel ?? undefined;
    const name = s.title ?? s.sourceLabel ?? 'fuente';
    if (s.validFrom && new Date(s.validFrom).getTime() > t) {
      warnings.push({ code: 'SOURCE_NOT_YET_VALID', severity: 'HIGH', sourceLabel: label, detail: `«${name}» aún no está vigente (desde ${s.validFrom.slice(0, 10)})` });
    }
    if (s.validTo) {
      const ms = new Date(s.validTo).getTime() - t;
      if (ms <= 0) {
        warnings.push({ code: 'SOURCE_EXPIRED', severity: 'HIGH', sourceLabel: label, detail: `«${name}» venció el ${s.validTo.slice(0, 10)}` });
      } else if (ms <= EXPIRY_WARNING_DAYS * 86_400_000) {
        warnings.push({ code: 'SOURCE_EXPIRING_SOON', severity: 'WARNING', sourceLabel: label, detail: `«${name}» vence el ${s.validTo.slice(0, 10)}` });
      }
    } else {
      warnings.push({ code: 'SOURCE_WITHOUT_EXPIRY', severity: 'INFO', sourceLabel: label, detail: `«${name}» no declara fecha de fin de vigencia` });
    }
  }
  if (input.abstained) warnings.push({ code: 'ABSTAINED', severity: 'HIGH', detail: 'El copiloto se abstuvo: no hay evidencia suficiente para sugerir una respuesta' });
  if (!input.abstained && input.hasDraft && input.sources.length === 0) {
    warnings.push({ code: 'NO_VERIFIED_SOURCES', severity: 'HIGH', detail: 'La sugerencia no tiene citas verificadas' });
  }
  if (input.discardedCitations > 0) {
    warnings.push({ code: 'CITATIONS_DISCARDED', severity: 'WARNING', detail: `${input.discardedCitations} cita(s) no se pudieron verificar y se descartaron` });
  }
  if (input.riskLevel === 'HIGH' || input.riskLevel === 'CRITICAL') {
    warnings.push({ code: 'HIGH_RISK_CASE', severity: 'HIGH', detail: `Caso de riesgo ${input.riskLevel}: requiere criterio humano antes de responder` });
  }
  for (const r of input.blockReasons) warnings.push({ code: `POLICY_${r}`, severity: 'WARNING', detail: r });

  const checklist: ChecklistItem[] = [
    { id: 'READ_SOURCES', text: 'Leí las fuentes citadas y la respuesta coincide con ellas', required: true },
    { id: 'FITS_CASE', text: 'La respuesta aplica a la situación concreta de este cliente', required: true },
    { id: 'NO_PROMISES', text: 'No promete plazos, montos ni excepciones que no estén en la fuente', required: true },
  ];
  if (warnings.some((w) => w.code.startsWith('SOURCE_'))) {
    checklist.push({ id: 'SOURCE_VALIDITY', text: 'Confirmé que la vigencia de las fuentes cubre la fecha de hoy', required: true });
  }
  if (input.riskLevel === 'HIGH' || input.riskLevel === 'CRITICAL' || input.humanApprovalRequired) {
    checklist.push({ id: 'IDENTITY_AND_AUTH', text: 'Verifiqué identidad y autorización del cliente si la respuesta lo requiere', required: true });
  }
  // Abstención o sin texto: no hay nada que insertar en el editor
  return { warnings, checklist, insertable: input.hasDraft && !input.abstained };
}
