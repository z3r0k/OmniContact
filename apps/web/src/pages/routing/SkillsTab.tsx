import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../../api/client';
import { ErrorBanner, LoadingState, SuccessBanner } from '../../components/UiPrimitives';
import { humanize } from '../../i18n/labels';
import { input, label, Person, primary, ReasonForm, ROOT, secondary, Skill, useSave } from './shared';
import { ScrollArea } from '../../components/ScrollArea';

const CATEGORIES = ['LANGUAGE', 'CHANNEL', 'PRODUCT', 'TECHNICAL', 'COMPLIANCE', 'FUNCTIONAL'];
const blank = { code: '', name: '', category: 'FUNCTIONAL', description: '' };

export function SkillsTab() {
  const skills = useQuery({ queryKey: ['routing-admin', 'skills'], queryFn: () => apiFetch<{ items: Skill[] }>(`${ROOT}/skills`) });
  const people = useQuery({ queryKey: ['routing-admin', 'people'], queryFn: () => apiFetch<{ items: Person[] }>(`${ROOT}/people`) });
  const { save, busy, notice, error } = useSave();
  const [editing, setEditing] = useState<{ id: string | null; form: typeof blank } | null>(null);
  const [switching, setSwitching] = useState<Skill | null>(null);
  if (skills.isLoading || people.isLoading) return <LoadingState />;
  const items = skills.data?.items ?? [];
  const set = (p: Partial<typeof blank>) => editing && setEditing({ ...editing, form: { ...editing.form, ...p } });
  return (
    <div className="space-y-6">
      <div>
        {error && <ErrorBanner message={error} />}
        {(skills.error ?? people.error) && <ErrorBanner message={((skills.error ?? people.error) as Error).message} />}
        {notice && <SuccessBanner message={notice} />}
        {switching && (
          <ReasonForm title={`Motivo para ${switching.is_active ? 'desactivar' : 'activar'} «${switching.name}»`} action={switching.is_active ? 'Desactivar habilidad' : 'Activar habilidad'} busy={busy}
            onCancel={() => setSwitching(null)}
            onSubmit={(reason) => { save({ method: 'POST', path: `/skills/${switching.id}/status`, body: { isActive: !switching.is_active, reason }, done: 'Habilidad actualizada.' }); setSwitching(null); }} />
        )}
        {editing ? (
          <form aria-label="Habilidad" className="mb-4 grid gap-3 rounded-xl border border-indigo-200 bg-white p-4 sm:grid-cols-3"
            onSubmit={(e) => {
              e.preventDefault();
              const { code, description, ...f } = editing.form;
              save({ method: editing.id ? 'PUT' : 'POST', path: editing.id ? `/skills/${editing.id}` : '/skills', body: { ...f, description: description || null, ...(editing.id ? {} : { code }) }, done: 'Habilidad guardada.', then: () => setEditing(null) });
            }}>
            <label className={label}>Nombre<input className={input} required minLength={2} maxLength={120} value={editing.form.name} onChange={(e) => set({ name: e.target.value })} /></label>
            <label className={label}>Código<input className={input} required disabled={!!editing.id} pattern="[A-Za-z0-9][A-Za-z0-9_]{1,59}" value={editing.form.code} onChange={(e) => set({ code: e.target.value.toUpperCase() })} placeholder="IDIOMA_EN" /></label>
            <label className={label}>Categoría<select className={input} value={editing.form.category} onChange={(e) => set({ category: e.target.value })}>{CATEGORIES.map((c) => <option key={c} value={c}>{humanize(c)}</option>)}</select></label>
            <div className="flex justify-end gap-2 sm:col-span-3">
              <button type="button" className={secondary} onClick={() => setEditing(null)}>Cancelar</button>
              <button type="submit" className={primary} disabled={busy}>Guardar habilidad</button>
            </div>
          </form>
        ) : <button type="button" className={`${primary} mb-4`} onClick={() => setEditing({ id: null, form: blank })}>Nueva habilidad</button>}
        <ScrollArea label="Habilidades" className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="min-w-full divide-y divide-slate-200 text-sm">
            <thead className="bg-slate-50 text-left text-xs font-semibold text-slate-500"><tr>{['Habilidad', 'Categoría', 'Personas certificadas', 'Colas que la exigen', 'Acciones'].map((h) => <th key={h} className="px-4 py-3">{h}</th>)}</tr></thead>
            <tbody className="divide-y divide-slate-100">
              {items.map((s) => (
                <tr key={s.id} className={s.is_active ? '' : 'text-slate-500'}>
                  <td className="px-4 py-3"><p className="font-medium">{s.name}{!s.is_active && ' (inactiva)'}</p><p className="text-xs text-slate-500">{s.code}</p></td>
                  <td className="px-4 py-3 text-xs">{humanize(s.category)}</td>
                  <td className="px-4 py-3">{s.certified_people}</td>
                  <td className="px-4 py-3">{s.required_by_queues}</td>
                  <td className="px-4 py-3"><div className="flex gap-2">
                    <button type="button" className={secondary} aria-label={`Editar ${s.name}`} onClick={() => setEditing({ id: s.id, form: { code: s.code, name: s.name, category: s.category, description: s.description ?? '' } })}>Editar</button>
                    <button type="button" className={secondary} aria-label={`${s.is_active ? 'Desactivar' : 'Activar'} ${s.name}`} onClick={() => setSwitching(s)}>{s.is_active ? 'Desactivar' : 'Activar'}</button>
                  </div></td>
                </tr>
              ))}
            </tbody>
          </table>
          {items.length === 0 && <p className="p-6 text-sm text-slate-600">Aún no hay habilidades en el catálogo.</p>}
        </ScrollArea>
      </div>
      <PeopleSkills people={people.data?.items ?? []} skills={items.filter((s) => s.is_active)} save={save} busy={busy} />
    </div>
  );
}

/** Fin del día elegido, en la hora local de quien lo registra. */
const endOfDay = (d: string) => new Date(`${d}T23:59:59`).toISOString();

function PeopleSkills({ people, skills, save, busy }: { people: Person[]; skills: Skill[]; save: ReturnType<typeof useSave>['save']; busy: boolean }) {
  const [userId, setUserId] = useState('');
  const [f, setF] = useState({ skillId: '', level: 3, certified: true, until: '' });
  const person = people.find((p) => p.id === userId) ?? null;
  return (
    <section aria-label="Habilidades por persona" className="rounded-xl border border-slate-200 bg-white p-4">
      <h2 className="mb-2 text-base font-bold text-slate-900">Habilidades por persona</h2>
      <label className={label}>Persona
        <select className={`${input} max-w-sm`} value={userId} onChange={(e) => setUserId(e.target.value)}>
          <option value="">Elija una persona</option>
          {people.filter((p) => p.can_attend).map((p) => <option key={p.id} value={p.id}>{p.full_name}</option>)}
        </select>
      </label>
      {person && (
        <>
          <ul className="my-3 space-y-1.5 text-sm">
            {person.skills.length === 0 && <li className="text-slate-600">No tiene habilidades asignadas.</li>}
            {person.skills.map((s) => (
              <li key={s.skillId} className="flex flex-wrap items-center gap-3 rounded-lg border border-slate-200 px-3 py-2">
                <span className="min-w-40 flex-1 font-medium">{s.name}</span>
                <span className="text-xs">Nivel {s.proficiencyLevel} de 5</span>
                <span className={`text-xs ${s.isCurrent ? 'text-emerald-700' : 'font-semibold text-rose-700'}`}>
                  {!s.isCertified ? 'Sin certificar: no cuenta para el reparto' : s.certifiedUntil ? `${s.isCurrent ? 'Certificada hasta' : 'Certificación vencida el'} ${new Date(s.certifiedUntil).toLocaleDateString('es-CO')}` : 'Certificada sin vencimiento'}
                </span>
                <button type="button" className={secondary} disabled={busy} aria-label={`Quitar ${s.name} a ${person.full_name}`} onClick={() => save({ method: 'DELETE', path: `/people/${person.id}/skills/${s.skillId}`, done: 'Habilidad retirada.' })}>Quitar</button>
              </li>
            ))}
          </ul>
          <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => {
            e.preventDefault();
            save({ method: 'PUT', path: `/people/${person.id}/skills/${f.skillId}`, body: { proficiencyLevel: f.level, isCertified: f.certified, certifiedUntil: f.certified && f.until ? endOfDay(f.until) : null }, done: 'Habilidad asignada.', then: () => setF({ skillId: '', level: 3, certified: true, until: '' }) });
          }}>
            <label className={label}>Asignar o actualizar<select className={input} required value={f.skillId} onChange={(e) => setF({ ...f, skillId: e.target.value })}><option value="">Elija una habilidad</option>{skills.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
            <label className={label}>Nivel (1 a 5)<input className={input} type="number" min={1} max={5} required value={f.level} onChange={(e) => setF({ ...f, level: Number(e.target.value) })} /></label>
            <label className="flex items-center gap-1.5 pb-2 text-sm"><input type="checkbox" checked={f.certified} onChange={(e) => setF({ ...f, certified: e.target.checked })} />Certificada</label>
            <label className={label}>Vence (opcional)<input className={input} type="date" disabled={!f.certified} value={f.until} onChange={(e) => setF({ ...f, until: e.target.value })} /></label>
            <button type="submit" className={primary} disabled={busy || !f.skillId}>Guardar</button>
          </form>
        </>
      )}
    </section>
  );
}
