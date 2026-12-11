import React, { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { AlertTriangle, ClipboardCheck, FileText, IdCard, ThumbsDown, ThumbsUp } from 'lucide-react';
import { apiFetch } from '../../api/client';
import { ErrorBanner, LoadingState, StatusBadge } from '../../components/UiPrimitives';
import { explainAcwDraft, humanize } from '../../i18n/labels';

/**
 * Fase 9 — Paneles del escritorio del asesor. Muestran lo que el servidor entrega con los permisos de
 * quien mira; las acciones las autoriza siempre el servidor (aquí solo se ocultan por usabilidad).
 */

// ------------------------------------------------------------------ Contact 360
interface Contact360 {
  profile: { id: string; full_name: string; organization_name: string | null; preferred_channel: string | null };
  identities: Array<{ id: string; identity_type: string; is_primary: boolean; is_verified: boolean }>;
  consents: Array<{ id: string; consent_purpose: string; channel_type: string | null; status: string }>;
  conversations: Array<{ id: string; channel_type: string; status: string; detected_intent: string | null; started_at: string }>;
  cases: Array<{ id: string; case_number: string; pqrs_type: string; status: string; subject: string }>;
}

export function Contact360Panel({ contactId, currentConversationId }: { contactId: string; currentConversationId: string }) {
  const q = useQuery({
    queryKey: ['contact-360', contactId],
    queryFn: () => apiFetch<Contact360>(`/api/v1/contacts/${contactId}`),
  });
  if (q.isLoading) return <LoadingState label="Cargando ficha del cliente…" />;
  if (q.isError) return <ErrorBanner message={`No se pudo cargar la ficha: ${(q.error as Error).message}`} />;
  const c = q.data!;
  const others = c.conversations.filter((x) => x.id !== currentConversationId);
  return (
    <section aria-label="Ficha 360 del cliente" className="space-y-2 text-xs text-slate-700">
      <p className="flex items-center gap-1 font-semibold text-slate-900"><IdCard className="h-3.5 w-3.5" aria-hidden="true" /> {c.profile.full_name}</p>
      {c.profile.organization_name && <p>Organización: {c.profile.organization_name}</p>}
      <p>
        Identidades: {c.identities.length} ({c.identities.filter((i) => i.is_verified).length} verificadas)
        {c.profile.preferred_channel ? ` · Canal preferido: ${humanize(c.profile.preferred_channel)}` : ''}
      </p>
      <div>
        <p className="font-medium">Consentimientos</p>
        {c.consents.length === 0 ? <p className="text-slate-500">Sin registros de consentimiento.</p> : (
          <ul className="mt-0.5 space-y-0.5">
            {c.consents.slice(0, 5).map((x) => (
              <li key={x.id}>{humanize(x.consent_purpose)}{x.channel_type ? ` (${humanize(x.channel_type)})` : ''}: <StatusBadge status={x.status} /></li>
            ))}
          </ul>
        )}
      </div>
      <div>
        <p className="font-medium">Otras conversaciones visibles para ti ({others.length})</p>
        <ul className="mt-0.5 space-y-0.5">
          {others.slice(0, 5).map((x) => (
            <li key={x.id}>{new Date(x.started_at).toLocaleDateString()} · {humanize(x.channel_type)} · {humanize(x.detected_intent ?? 'Sin clasificar')} · {humanize(x.status)}</li>
          ))}
        </ul>
      </div>
      <div>
        <p className="font-medium">Solicitudes (PQRS) ({c.cases.length})</p>
        <ul className="mt-0.5 space-y-0.5">
          {c.cases.slice(0, 5).map((x) => <li key={x.id}>{x.case_number} · {humanize(x.pqrs_type)} · {humanize(x.status)}</li>)}
        </ul>
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ Traspaso
export interface Handoff {
  id: string;
  reason_code: string;
  transferred_at: string;
  handoff_context_summary: string;
  handoff_context: null | {
    summary: string;
    notes: string | null;
    intent: string | null;
    language: string | null;
    dataClassification: string | null;
    lastSentiment: string | null;
    consents: Array<{ consent_purpose: string; channel_type: string | null; status: string }>;
    aiInteractionRefs: Array<{ aiInteractionId: string; riskLevel: string | null; abstained: boolean }>;
    openWorkItems: Array<{ id: string; status: string; isBlocking: boolean }>;
    transcriptAvailable: boolean;
    messageCount: number;
    targetWarnings: string[];
  };
}

export function HandoffPanel({ handoff }: { handoff: Handoff }) {
  const h = handoff.handoff_context;
  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-xs text-slate-700" aria-label="Contexto del traspaso">
      <p><strong>Traspaso ({humanize(handoff.reason_code)}, {new Date(handoff.transferred_at).toLocaleString()}):</strong> {handoff.handoff_context_summary}</p>
      {h && (
        <ul className="mt-1 grid grid-cols-2 gap-x-3 gap-y-0.5">
          {h.notes && <li className="col-span-2">Nota: {h.notes}</li>}
          <li>Motivo detectado: {humanize(h.intent ?? 'Sin clasificar')}</li>
          <li>Idioma: {h.language ?? 'no detectado'}</li>
          <li>Clasificación: {humanize(h.dataClassification ?? 'sin dato')}</li>
          <li>Último sentimiento: {humanize(h.lastSentiment ?? 'sin dato')}</li>
          <li>Mensajes: {h.messageCount} · Transcripción: {h.transcriptAvailable ? 'sí' : 'no'}</li>
          <li>Tareas abiertas: {h.openWorkItems.length}{h.openWorkItems.some((w) => w.isBlocking) ? ' (hay bloqueantes)' : ''}</li>
          <li className="col-span-2">Consentimientos: {h.consents.length ? h.consents.map((c) => `${humanize(c.consent_purpose)}: ${humanize(c.status)}`).join(' · ') : 'sin registros'}</li>
          {h.targetWarnings.length > 0 && <li className="col-span-2 text-amber-800">Al recibirla: {h.targetWarnings.join(', ')}</li>}
        </ul>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ Copiloto
export interface CopilotResult {
  fallback: boolean;
  message?: string;
  interaction?: { id: string } | null;
  contract?: {
    draft: string;
    sources: Array<{ sourceLabel: string; title: string; versionNumber: number | null; validFrom: string | null; validTo: string | null; supportingSnippet?: string; verification?: string }>;
  };
  copilot: {
    delivery: 'INSERT_INTO_COMPOSER_ONLY' | 'NONE';
    autoSend: false;
    insertable: boolean;
    warnings: Array<{ code: string; severity: 'INFO' | 'WARNING' | 'HIGH'; detail: string; sourceLabel?: string }>;
    checklist: Array<{ id: string; text: string; required: boolean }>;
  };
}

const SEVERITY_CLS = { HIGH: 'text-rose-800', WARNING: 'text-amber-800', INFO: 'text-slate-600' } as const;

/**
 * La sugerencia nunca se envía desde aquí: «Insertar en mi respuesta» solo copia el texto al editor,
 * y se habilita cuando el asesor marcó la lista de verificación obligatoria.
 */
export function CopilotSuggestion({ result, onInsert, disabled }: { result: CopilotResult; onInsert: (text: string) => void; disabled?: boolean }) {
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [feedbackSent, setFeedbackSent] = useState<string | null>(null);
  const id = result.interaction?.id;
  const feedback = useMutation({
    mutationFn: (v: { verdict: string; inserted: boolean }) =>
      apiFetch(`/api/v1/ai/copilot/${id}/feedback`, { method: 'POST', body: JSON.stringify({ verdict: v.verdict, insertedIntoComposer: v.inserted }) }),
    onSuccess: (_d, v) => setFeedbackSent(v.verdict),
  });
  const required = result.copilot.checklist.filter((c) => c.required);
  const ready = required.every((c) => checked[c.id]);
  const c = result.contract;
  return (
    <div className="rounded-lg border border-indigo-200 bg-indigo-50/40 p-2.5 text-xs" aria-label="Sugerencia del asistente">
      {result.copilot.warnings.length > 0 && (
        <ul className="mb-2 space-y-0.5" aria-label="Advertencias de la sugerencia">
          {result.copilot.warnings.map((w, i) => (
            <li key={`${w.code}-${i}`} className={`flex items-start gap-1 ${SEVERITY_CLS[w.severity]}`}>
              <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" /> {w.detail}
            </li>
          ))}
        </ul>
      )}
      {c && result.copilot.insertable && <p className="whitespace-pre-wrap text-slate-800">{c.draft}</p>}
      {c && c.sources.length > 0 && (
        <ul className="mt-2 space-y-1 rounded bg-white p-2 text-[11px] text-slate-600">
          {c.sources.map((s) => (
            <li key={s.sourceLabel}>
              <span className="flex items-center gap-1 font-semibold text-indigo-700"><FileText className="h-3 w-3" aria-hidden="true" /> [{s.sourceLabel}] {s.title}{s.versionNumber ? ` (v${s.versionNumber})` : ''}</span>
              <span>Vigencia: {s.validFrom ? s.validFrom.slice(0, 10) : 'sin inicio'} → {s.validTo ? s.validTo.slice(0, 10) : 'sin fin declarado'}</span>
            </li>
          ))}
        </ul>
      )}
      {result.copilot.insertable && (
        <fieldset className="mt-2 space-y-1">
          <legend className="flex items-center gap-1 font-semibold text-slate-800"><ClipboardCheck className="h-3.5 w-3.5" aria-hidden="true" /> Antes de usarla</legend>
          {result.copilot.checklist.map((item) => (
            <label key={item.id} className="flex items-start gap-1.5">
              <input type="checkbox" checked={Boolean(checked[item.id])} onChange={(e) => setChecked((x) => ({ ...x, [item.id]: e.target.checked }))} />
              <span>{item.text}{item.required ? '' : ' (opcional)'}</span>
            </label>
          ))}
          <button type="button" disabled={!ready || disabled} onClick={() => { onInsert(c!.draft); if (id) feedback.mutate({ verdict: 'ACCURATE', inserted: true }); }}
            className="mt-1 w-full rounded bg-indigo-600 px-2 py-1 font-semibold text-white disabled:opacity-50">
            Insertar en mi respuesta (no se envía)
          </button>
        </fieldset>
      )}
      {id && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {feedbackSent ? <span className="text-slate-500">Gracias: quedó registrada tu valoración.</span> : (
            <>
              <span className="text-slate-500">¿Te sirvió?</span>
              <button type="button" onClick={() => feedback.mutate({ verdict: 'EDITED_MINOR', inserted: false })} className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-0.5"><ThumbsUp className="h-3 w-3" aria-hidden="true" /> Con ajustes</button>
              <button type="button" onClick={() => feedback.mutate({ verdict: 'INACCURATE', inserted: false })} className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-0.5"><ThumbsDown className="h-3 w-3" aria-hidden="true" /> Incorrecta</button>
              <button type="button" onClick={() => feedback.mutate({ verdict: 'WRONG_CITATION', inserted: false })} className="rounded border border-slate-300 bg-white px-2 py-0.5">Fuente equivocada</button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ ACW
export interface AcwRecord {
  id: string;
  ai_draft_summary: string;
  human_final_summary: string | null;
  approval_status: string;
  reason_code?: string | null;
  sub_reason_code?: string | null;
  product_code?: string | null;
  outcome_code?: string | null;
  acw_duration_sec?: number | null;
  acw_duration_source?: string | null;
}

const CODE_RE = /^[A-Za-z0-9_.-]{2,80}$/;

export function AcwPanel({ conversationId, conversationStatus, acw, onDone, disabled }: {
  conversationId: string; conversationStatus: string; acw: AcwRecord | null; onDone: (msg: string) => void; disabled?: boolean;
}) {
  const [text, setText] = useState('');
  const [f, setF] = useState({ reasonCode: '', subReasonCode: '', productCode: '', outcomeCode: '' });
  const [commitment, setCommitment] = useState('');
  const [error, setError] = useState<string | null>(null);
  const resolved = ['RESOLVED', 'CLOSED'].includes(conversationStatus);
  const final = acw && acw.approval_status !== 'DRAFT';
  const structured = () => {
    const s: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(f)) if (v.trim()) s[k] = v.trim();
    if (commitment.trim()) s.commitments = [{ text: commitment.trim() }];
    return Object.keys(s).length ? s : undefined;
  };
  const invalid = Object.values(f).some((v) => v.trim() && !CODE_RE.test(v.trim()));
  const m = useMutation({
    mutationFn: (approvalStatus: 'DRAFT' | 'ACCEPTED' | 'EDITED_ACCEPTED' | 'REJECTED') =>
      apiFetch<AcwRecord>('/api/v1/ai/acw/summarize', {
        method: 'POST',
        body: JSON.stringify({
          conversationId, approvalStatus, structured: approvalStatus === 'REJECTED' ? undefined : structured(),
          humanFinalSummary: text.trim().length >= 10 ? text.trim() : undefined,
        }),
      }),
    onSuccess: (r, st) => {
      setError(null);
      onDone(st === 'DRAFT' ? 'Borrador guardado.' : st === 'REJECTED' ? 'Resumen descartado.'
        : `Resumen confirmado. Tiempo de cierre medido por el sistema: ${r.acw_duration_sec ?? '—'} s.`);
    },
    onError: (e: Error) => setError(e.message),
  });
  const field = (k: keyof typeof f, label: string) => (
    <label className="block">
      <span className="text-[11px] text-slate-600">{label}</span>
      <input value={f[k]} onChange={(e) => setF((x) => ({ ...x, [k]: e.target.value }))} disabled={Boolean(final)}
        placeholder={k === 'reasonCode' && acw?.reason_code ? acw.reason_code : 'CODIGO'}
        className="mt-0.5 w-full rounded border border-slate-300 px-1.5 py-1 text-xs" />
    </label>
  );
  return (
    <div className="space-y-2 text-xs">
      {acw && (
        <div className="rounded bg-slate-50 p-2 text-slate-700">
          <p><strong>Borrador del sistema:</strong> {explainAcwDraft(acw.ai_draft_summary)}</p>
          {acw.human_final_summary && <p className="mt-1"><strong>Versión confirmada:</strong> {acw.human_final_summary}</p>}
          <p className="mt-1">Estado: <StatusBadge status={acw.approval_status} />
            {acw.acw_duration_source === 'SERVER_MEASURED' && acw.acw_duration_sec != null ? ` · Tiempo de cierre: ${acw.acw_duration_sec} s (medido por el sistema)` : ''}
          </p>
        </div>
      )}
      {error && <ErrorBanner message={error} />}
      {!final && (
        <>
          <div className="grid grid-cols-2 gap-1.5">
            {field('reasonCode', 'Motivo')}
            {field('subReasonCode', 'Submotivo')}
            {field('productCode', 'Producto')}
            {field('outcomeCode', 'Resultado')}
          </div>
          {invalid && <p className="text-[11px] text-rose-700">Los códigos usan letras, números, punto, guion o guion bajo.</p>}
          <label className="block">
            <span className="text-[11px] text-slate-600">Compromiso con el cliente (solo si lo acordaste)</span>
            <input value={commitment} onChange={(e) => setCommitment(e.target.value)} className="mt-0.5 w-full rounded border border-slate-300 px-1.5 py-1" />
          </label>
          <textarea rows={3} aria-label="Resumen de cierre editado" value={text} onChange={(e) => setText(e.target.value)}
            placeholder="Escribe o corrige el resumen final (mínimo 10 caracteres)…" className="w-full rounded-lg border border-slate-300 p-2" />
          {!resolved && <p className="text-[11px] text-slate-500">Podrás confirmar el resumen cuando marques la conversación como resuelta.</p>}
          <div className="grid grid-cols-2 gap-1.5">
            <button type="button" disabled={disabled || invalid || m.isPending} onClick={() => m.mutate('DRAFT')}
              className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 font-semibold text-slate-800 disabled:opacity-50">
              {acw ? 'Guardar borrador' : 'Generar borrador'}
            </button>
            <button type="button" disabled={disabled || invalid || !acw || !resolved || m.isPending}
              onClick={() => m.mutate(text.trim().length >= 10 ? 'EDITED_ACCEPTED' : 'ACCEPTED')}
              className="rounded-lg bg-emerald-600 px-2 py-1.5 font-semibold text-white disabled:opacity-50">
              Confirmar resumen
            </button>
            <button type="button" disabled={disabled || !acw || !resolved || m.isPending} onClick={() => m.mutate('REJECTED')}
              className="col-span-2 rounded-lg border border-slate-200 px-2 py-1 text-[11px] text-slate-600 disabled:opacity-50">
              Descartar borrador
            </button>
          </div>
        </>
      )}
    </div>
  );
}
