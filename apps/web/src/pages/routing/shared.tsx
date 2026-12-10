import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../../api/client';

export const input = 'mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm';
export const label = 'text-xs font-medium text-slate-700';
export const primary = 'rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50';
export const secondary = 'rounded-lg border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50';
export const ROOT = '/api/v1/routing-admin';

export interface Skill { id: string; code: string; name: string; category: string; description: string | null; is_active: boolean; certified_people: number; required_by_queues: number }
export interface Person {
  id: string; full_name: string; can_attend: boolean;
  skills: Array<{ skillId: string; code: string; name: string; proficiencyLevel: number; isCertified: boolean; certifiedUntil: string | null; isCurrent: boolean }>;
}

/** Guardar contra el servidor, con aviso de éxito o el motivo del rechazo, y recargar lo afectado. */
export function useSave() {
  const qc = useQueryClient();
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const m = useMutation({
    mutationFn: ({ method, path, body }: { method: string; path: string; body?: object; done: string; then?: (r: unknown) => void }) =>
      apiFetch<unknown>(`${ROOT}${path}`, { method, body: body ? JSON.stringify(body) : undefined }),
    onSuccess: (r, v) => { setError(null); setNotice(v.done); v.then?.(r); },
    onError: (e: Error) => { setNotice(null); setError(e.message); },
    onSettled: () => { void qc.invalidateQueries({ queryKey: ['routing-admin'] }); void qc.invalidateQueries({ queryKey: ['workforce-queues'] }); },
  });
  return { save: m.mutate, busy: m.isPending, notice, error };
}

/** Pide el motivo antes de una acción que lo exige (queda en auditoría). */
export function ReasonForm({ title, action, busy, onSubmit, onCancel }: { title: string; action: string; busy: boolean; onSubmit: (reason: string) => void; onCancel: () => void }) {
  const [reason, setReason] = useState('');
  return (
    <form className="mb-4 flex flex-wrap items-end gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3" onSubmit={(e) => { e.preventDefault(); onSubmit(reason); }}>
      <label className={`${label} min-w-60 flex-1`}>{title}
        <input className={input} autoFocus required minLength={5} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Motivo" />
      </label>
      <button type="submit" className={primary} disabled={busy}>{action}</button>
      <button type="button" className={secondary} onClick={onCancel}>Cancelar</button>
    </form>
  );
}
