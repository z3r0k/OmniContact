import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { apiFetch, can } from '../../api/client';
import { ErrorBanner, LoadingState, NoticeBanner, StatusBadge, SuccessBanner } from '../../components/UiPrimitives';
import { useAuth } from '../../context/AuthContext';
import { explainDeliveryReason, humanize } from '../../i18n/labels';

type Route = 'CASE_CHANNEL' | 'VERIFIED_EMAIL';
interface RouteInfo { route: Route; channelType: string | null; usable: boolean; reason: string | null; recipient: string | null }
interface Preview {
  chosen: RouteInfo | null;
  blockReason: string | null;
  fallbackFrom: string | null;
  caseChannel: RouteInfo;
  verifiedEmail: RouteInfo;
  message: { subject: string; text: string };
}
interface Send {
  id: string; channel_type: string; delivery_status: string; delivery_status_at: string | null; reason: string | null;
  raw_status: string | null; attempts: number | null; max_attempts: number | null; next_attempt_at: string | null; recipient: string | null;
}
interface ResponseItem {
  id: string; kind: string; subject: string; body_text: string; content_sha256: string; route_preference: Route; status: string; created_at: string;
  author_name: string; is_mine: boolean; reviewer_name: string | null; reviewed_at: string | null; review_note: string | null; preview: Preview | null; sends: Send[];
}
interface Draft { kind: 'RESPONSE' | 'INFO_REQUEST'; subject: string; body: string; route: Route }

const EMPTY: Draft = { kind: 'RESPONSE', subject: '', body: '', route: 'CASE_CHANNEL' };
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('es-CO', { dateStyle: 'medium', timeStyle: 'short' }) : '');
const input = 'mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm';
const primary = 'rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50';
const secondary = 'rounded-lg border border-slate-300 px-3.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50';

/**
 * F13-07 — Respuesta al cliente de un caso: se redacta, la revisa OTRA persona y entonces se envía. El estado
 * que se muestra es el de la entrega real. Ocultar botones no es seguridad: el servidor valida cada paso.
 */
export function CaseResponses({ pqrsCase, onClose }: { pqrsCase: { id: string; number: string; subject: string; contact: string }; onClose: () => void }) {
  const qc = useQueryClient();
  const { user } = useAuth();
  const canWrite = can(user, 'cases.pqrs.manage');
  const canReview = can(user, 'cases.work_items.decide');
  const base = `/api/v1/cases/${pqrsCase.id}/responses`;
  const key = ['case-responses', pqrsCase.id];

  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [writing, setWriting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const query = useQuery({
    queryKey: key,
    queryFn: () => apiFetch<{ items: ResponseItem[] }>(base),
    // Mientras hay un envío en curso se consulta más seguido, para mostrar su resultado real
    refetchInterval: (q) => (q.state.data?.items.some((r) => r.sends.at(-1)?.delivery_status === 'QUEUED') ? 4_000 : 20_000),
  });
  const items = query.data?.items ?? [];
  const pending = items.find((r) => r.status === 'PENDING_REVIEW') ?? null;

  const act = useMutation({
    mutationFn: ({ path, body }: { path: string; body?: object; done: string }) => apiFetch<{ deliveryStatus?: string; reason?: string | null }>(`${base}${path}`, { method: 'POST', body: JSON.stringify(body ?? {}) }),
    onSuccess: (r, v) => {
      setError(null);
      setNotice(r.deliveryStatus === 'BLOCKED' ? null : v.done);
      if (r.deliveryStatus === 'BLOCKED') setError(`Aprobada, pero no se envió: ${explainDeliveryReason(r.reason)}.`);
      if (v.path === '') { setDraft(EMPTY); setPreview(null); setWriting(false); }
    },
    onError: (e: Error) => { setNotice(null); setError(e.message); },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: key });
      void qc.invalidateQueries({ queryKey: ['pqrs-cases'] });
    },
  });
  const previewing = useMutation({
    mutationFn: () => apiFetch<Preview>(`${base}/preview`, { method: 'POST', body: JSON.stringify(draft) }),
    onSuccess: (p) => { setError(null); setPreview(p); },
    onError: (e: Error) => setError(e.message),
  });
  const edit = (patch: Partial<Draft>) => { setDraft((d) => ({ ...d, ...patch })); setPreview(null); };

  return (
    <section aria-label={`Respuesta al cliente del caso ${pqrsCase.number}`} className="mb-6 rounded-xl border border-indigo-200 bg-white p-4">
      <div className="mb-3 flex items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-bold text-slate-900">Respuesta al cliente · {pqrsCase.number}</h2>
          <p className="text-xs text-slate-600">{pqrsCase.subject} · {pqrsCase.contact}</p>
        </div>
        <button type="button" onClick={onClose} aria-label="Cerrar respuesta al cliente" className="rounded p-1 text-slate-500 hover:bg-slate-100"><X className="h-4 w-4" /></button>
      </div>

      {error && <ErrorBanner message={error} />}
      {notice && <SuccessBanner message={notice} />}
      {query.error && <ErrorBanner message={(query.error as Error).message} />}
      {query.isLoading && <LoadingState />}

      {query.data && canWrite && !pending && items.length > 0 && !writing && (
        <button type="button" className={`${secondary} mb-3`} onClick={() => setWriting(true)}>Escribir otra respuesta</button>
      )}
      {query.data && canWrite && !pending && (items.length === 0 || writing) && (
        <form
          className="mb-4 grid gap-3 rounded-lg bg-slate-50 p-3"
          onSubmit={(e) => { e.preventDefault(); if (preview) act.mutate({ path: '', body: draft, done: 'Respuesta enviada a revisión. Se enviará al cliente cuando otra persona la apruebe.' }); else previewing.mutate(); }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-xs font-medium text-slate-700">Tipo
              <select className={input} value={draft.kind} onChange={(e) => edit({ kind: e.target.value as Draft['kind'] })}>
                <option value="RESPONSE">Respuesta al caso</option>
                <option value="INFO_REQUEST">Pedir información al cliente</option>
              </select>
            </label>
            <label className="text-xs font-medium text-slate-700">Enviar por
              <select className={input} value={draft.route} onChange={(e) => edit({ route: e.target.value as Route })}>
                <option value="CASE_CHANNEL">El canal del caso (o su correo verificado si no se puede)</option>
                <option value="VERIFIED_EMAIL">El correo verificado del cliente</option>
              </select>
            </label>
          </div>
          <label className="text-xs font-medium text-slate-700">Asunto
            <input className={input} required minLength={3} maxLength={300} value={draft.subject} onChange={(e) => edit({ subject: e.target.value })} />
          </label>
          <label className="text-xs font-medium text-slate-700">Texto para el cliente
            <textarea className={input} required minLength={2} maxLength={20000} rows={5} value={draft.body} onChange={(e) => edit({ body: e.target.value })} />
          </label>
          {preview && <PreviewBox p={preview} />}
          <div className="flex justify-end gap-2">
            <button type="submit" className={preview ? primary : secondary} disabled={act.isPending || previewing.isPending}>
              {preview ? 'Enviar a revisión' : 'Ver cómo la recibirá el cliente'}
            </button>
          </div>
        </form>
      )}

      {query.data && items.length === 0 && !canWrite && <p className="text-sm text-slate-600">Este caso aún no tiene respuestas.</p>}
      <ul className="space-y-3">
        {items.map((r) => (
          <li key={r.id} className="rounded-lg border border-slate-200 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-semibold text-slate-900">{r.subject}</p>
              <StatusBadge status={r.status} />
            </div>
            <p className="mt-0.5 text-xs text-slate-500">
              {r.kind === 'INFO_REQUEST' ? `${humanize(r.kind)} · ` : ''}Redactó {r.author_name}, {when(r.created_at)}
              {r.reviewer_name && ` · Revisó ${r.reviewer_name}, ${when(r.reviewed_at)}`}
            </p>
            {r.review_note && <p className="mt-1 text-xs text-slate-700"><span className="font-semibold">Nota de la revisión:</span> {r.review_note}</p>}
            {r.preview ? <PreviewBox p={r.preview} /> : <p className="mt-2 whitespace-pre-wrap text-sm text-slate-700">{r.body_text}</p>}
            {r.status === 'PENDING_REVIEW' && (
              <ReviewActions item={r} canReview={canReview} busy={act.isPending} onAct={(path, body, done) => act.mutate({ path: `/${r.id}${path}`, body, done })} />
            )}
            {r.status === 'RETURNED' && r.is_mine && !pending && canWrite && (
              <button type="button" className={`${secondary} mt-2`} onClick={() => { setWriting(true); edit({ kind: r.kind as Draft['kind'], subject: r.subject, body: r.body_text, route: r.route_preference }); }}>
                Corregir y volver a proponer
              </button>
            )}
            {r.sends.map((s, i) => (
              <SendRow key={s.id} s={s} last={i === r.sends.length - 1} busy={act.isPending}
                onRetry={(body) => act.mutate({ path: `/${r.id}/retry`, body, done: 'Se volvió a poner en cola el envío.' })} />
            ))}
          </li>
        ))}
      </ul>
    </section>
  );
}

function PreviewBox({ p }: { p: Preview }) {
  return (
    <div className="mt-2 rounded-lg border border-slate-200 bg-white p-3 text-sm">
      {p.chosen ? (
        <p className="text-xs text-slate-700">
          Se enviará por <strong>{humanize(p.chosen.channelType)}</strong> a <strong>{p.chosen.recipient ?? 'el cliente'}</strong>.
          {p.fallbackFrom && ` No se usa el canal del caso: ${explainDeliveryReason(p.fallbackFrom).toLowerCase()}.`}
        </p>
      ) : (
        <NoticeBanner title="Ahora mismo no se podría enviar">
          {explainDeliveryReason(p.blockReason)}.
          {p.blockReason === 'CONTACT_OPTED_OUT' && p.verifiedEmail.usable && ` Puede elegir enviarla a su correo verificado (${p.verifiedEmail.recipient}).`}
        </NoticeBanner>
      )}
      <p className="mt-2 text-xs font-semibold text-slate-500">Lo que recibe el cliente</p>
      {(p.chosen?.channelType ?? 'EMAIL') === 'EMAIL' && <p className="font-semibold text-slate-900">{p.message.subject}</p>}
      <p className="whitespace-pre-wrap text-slate-800">{p.message.text}</p>
    </div>
  );
}

function ReviewActions({ item, canReview, busy, onAct }: { item: ResponseItem; canReview: boolean; busy: boolean; onAct: (path: string, body: object, done: string) => void }) {
  const [note, setNote] = useState('');
  if (item.is_mine) {
    return (
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-slate-600">La redactó usted: la tiene que revisar otra persona.</p>
        <button type="button" className={secondary} disabled={busy} onClick={() => onAct('/withdraw', {}, 'Respuesta retirada. No se envió.')}>Retirar</button>
      </div>
    );
  }
  if (!canReview) return <p className="mt-2 text-xs text-slate-600">Espera la revisión de una persona con permiso para decidir.</p>;
  return (
    <div className="mt-2 grid gap-2">
      <label className="text-xs font-medium text-slate-700">Nota de la revisión (obligatoria si la devuelve)
        <input className={input} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
      </label>
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={secondary} disabled={busy || note.trim().length < 5} onClick={() => onAct('/return', { note }, 'Respuesta devuelta. No se envió.')}>Devolver para corregir</button>
        <button type="button" className={primary} disabled={busy} onClick={() => onAct('/approve', { contentSha256: item.content_sha256, note: note.trim() || undefined }, 'Aprobada. El envío está en curso.')}>Aprobar y enviar</button>
      </div>
    </div>
  );
}

function SendRow({ s, last, busy, onRetry }: { s: Send; last: boolean; busy: boolean; onRetry: (body: object) => void }) {
  const [accept, setAccept] = useState(false);
  const retryable = last && ['FAILED', 'BLOCKED', 'UNCONFIRMED'].includes(s.delivery_status);
  const unsure = s.delivery_status === 'UNCONFIRMED';
  return (
    <div className="mt-3 border-t border-slate-100 pt-2 text-xs text-slate-700">
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge status={s.delivery_status} />
        <span>{humanize(s.channel_type)}{s.recipient ? ` · ${s.recipient}` : ''}{s.delivery_status_at ? ` · ${when(s.delivery_status_at)}` : ''}</span>
      </div>
      {s.reason && ['FAILED', 'BLOCKED', 'UNCONFIRMED'].includes(s.delivery_status) && <p className="mt-1 font-medium text-rose-700">{explainDeliveryReason(s.reason)}.</p>}
      {s.delivery_status === 'QUEUED' && (s.attempts ?? 0) > 0 && <p className="mt-1">Intento {s.attempts} de {s.max_attempts}. Próximo: {when(s.next_attempt_at)}.</p>}
      {retryable && (
        <div className="mt-2 flex flex-wrap items-center gap-3">
          {unsure && (
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={accept} onChange={(e) => setAccept(e.target.checked)} /> Acepto que el cliente podría recibirla dos veces
            </label>
          )}
          <button type="button" className={secondary} disabled={busy || (unsure && !accept)} onClick={() => onRetry({ acceptDuplicateRisk: accept })}>Reintentar</button>
          <button type="button" className={secondary} disabled={busy || (unsure && !accept)} onClick={() => onRetry({ acceptDuplicateRisk: accept, route: 'VERIFIED_EMAIL' })}>Enviar al correo verificado</button>
        </div>
      )}
    </div>
  );
}
