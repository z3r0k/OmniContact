import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '../../api/client';
import { ErrorBanner, LoadingState, SuccessBanner } from '../../components/UiPrimitives';
import { CHANNEL_OPTIONS, humanize } from '../../i18n/labels';
import { input, label, Person, primary, ReasonForm, ROOT, secondary, Skill, useSave } from './shared';
import { ScrollArea } from '../../components/ScrollArea';

interface Queue {
  id: string; code: string; name: string; description: string | null; channel_types: string[]; required_skill_ids: string[]; sla_target_sec: number; max_wait_sec: number;
  overflow_queue_id: string | null; overflow_queue_name: string | null; priority_weight: number; is_active: boolean; active_members: number; waiting: number; in_attention: number;
}
interface Member { user_id: string; full_name: string; max_concurrent_chats: number; max_concurrent_emails: number; max_concurrent_calls: number; is_active: boolean; in_attention: number }

const blank = {
  code: '', name: '', description: '', channelTypes: [] as string[], requiredSkillIds: [] as string[], slaTargetSec: 60, maxWaitSec: 600, overflowQueueId: '', priorityWeight: 100,
};
type Form = typeof blank;
const toggle = (a: string[], x: string) => (a.includes(x) ? a.filter((y) => y !== x) : [...a, x]);

export function QueuesTab() {
  const queues = useQuery({ queryKey: ['routing-admin', 'queues'], queryFn: () => apiFetch<{ items: Queue[] }>(`${ROOT}/queues`) });
  const skills = useQuery({ queryKey: ['routing-admin', 'skills'], queryFn: () => apiFetch<{ items: Skill[] }>(`${ROOT}/skills`) });
  const { save, busy, notice, error } = useSave();
  const [editing, setEditing] = useState<{ id: string | null; form: Form } | null>(null);
  const [switching, setSwitching] = useState<Queue | null>(null);
  const [team, setTeam] = useState<string | null>(null);
  const items = queues.data?.items ?? [];
  const skillName = (id: string) => skills.data?.items.find((s) => s.id === id)?.name ?? 'Habilidad';

  const edit = (q: Queue) => setEditing({ id: q.id, form: {
    code: q.code, name: q.name, description: q.description ?? '', channelTypes: q.channel_types, requiredSkillIds: q.required_skill_ids, slaTargetSec: q.sla_target_sec,
    maxWaitSec: q.max_wait_sec, overflowQueueId: q.overflow_queue_id ?? '', priorityWeight: q.priority_weight } });
  const submit = () => {
    if (!editing) return;
    const { code, overflowQueueId, description, ...f } = editing.form;
    const body = { ...f, description: description || null, overflowQueueId: overflowQueueId || null, ...(editing.id ? {} : { code }) };
    save({ method: editing.id ? 'PUT' : 'POST', path: editing.id ? `/queues/${editing.id}` : '/queues', body, done: 'Cola guardada.', then: () => setEditing(null) });
  };

  if (queues.isLoading) return <LoadingState />;
  return (
    <div>
      {error && <ErrorBanner message={error} />}
      {queues.error && <ErrorBanner message={(queues.error as Error).message} />}
      {notice && <SuccessBanner message={notice} />}
      {switching && (
        <ReasonForm title={`Motivo para ${switching.is_active ? 'desactivar' : 'activar'} «${switching.name}»`} action={switching.is_active ? 'Desactivar cola' : 'Activar cola'} busy={busy}
          onCancel={() => setSwitching(null)}
          onSubmit={(reason) => { save({ method: 'POST', path: `/queues/${switching.id}/status`, body: { isActive: !switching.is_active, reason }, done: switching.is_active ? 'Cola desactivada.' : 'Cola activada.' }); setSwitching(null); }} />
      )}
      {editing ? (
        <QueueForm form={editing.form} isNew={!editing.id} skills={(skills.data?.items ?? []).filter((s) => s.is_active)} overflow={items.filter((q) => q.is_active && q.id !== editing.id)} busy={busy}
          onChange={(form) => setEditing({ ...editing, form })} onCancel={() => setEditing(null)} onSubmit={submit} />
      ) : (
        <button type="button" className={`${primary} mb-4`} onClick={() => setEditing({ id: null, form: blank })}>Nueva cola</button>
      )}
      <ScrollArea label="Colas" className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
        <table className="min-w-full divide-y divide-slate-200 text-sm">
          <thead className="bg-slate-50 text-left text-xs font-semibold text-slate-500">
            <tr>{['Cola', 'Atiende', 'Exige', 'Equipo', 'En espera', 'En atención', 'Acciones'].map((h) => <th key={h} className="px-4 py-3">{h}</th>)}</tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {items.map((q) => (
              <React.Fragment key={q.id}>
                <tr className={q.is_active ? '' : 'text-slate-500'}>
                  <td className="px-4 py-3">
                    <p className="font-medium">{q.name}{!q.is_active && ' (inactiva)'}</p>
                    <p className="text-xs text-slate-500">{q.code}{q.overflow_queue_name ? ` · Respaldo: ${q.overflow_queue_name}` : ''}</p>
                  </td>
                  <td className="px-4 py-3 text-xs">{q.channel_types.map(humanize).join(', ') || '—'}</td>
                  <td className="px-4 py-3 text-xs">{q.required_skill_ids.map(skillName).join(', ') || 'Nada'}</td>
                  <td className="px-4 py-3">{q.active_members}</td>
                  <td className="px-4 py-3">{q.waiting}</td>
                  <td className="px-4 py-3">{q.in_attention}</td>
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap gap-2">
                      <button type="button" className={secondary} aria-label={`Equipo de ${q.name}`} aria-expanded={team === q.id} onClick={() => setTeam(team === q.id ? null : q.id)}>Equipo</button>
                      <button type="button" className={secondary} aria-label={`Editar ${q.name}`} onClick={() => edit(q)}>Editar</button>
                      <button type="button" className={secondary} aria-label={`${q.is_active ? 'Desactivar' : 'Activar'} ${q.name}`} onClick={() => setSwitching(q)}>{q.is_active ? 'Desactivar' : 'Activar'}</button>
                    </div>
                  </td>
                </tr>
                {team === q.id && <tr><td colSpan={7} className="bg-slate-50 px-4 py-3"><Team queue={q} save={save} busy={busy} /></td></tr>}
              </React.Fragment>
            ))}
          </tbody>
        </table>
        {items.length === 0 && <p className="p-6 text-sm text-slate-600">Aún no hay colas. Cree la primera para empezar a repartir conversaciones.</p>}
      </ScrollArea>
    </div>
  );
}

function QueueForm({ form, isNew, skills, overflow, busy, onChange, onCancel, onSubmit }: {
  form: Form; isNew: boolean; skills: Skill[]; overflow: Queue[]; busy: boolean; onChange: (f: Form) => void; onCancel: () => void; onSubmit: () => void;
}) {
  const set = (p: Partial<Form>) => onChange({ ...form, ...p });
  return (
    <form aria-label={isNew ? 'Nueva cola' : `Editar ${form.name}`} className="mb-4 grid gap-3 rounded-xl border border-indigo-200 bg-white p-4 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); onSubmit(); }}>
      <label className={label}>Nombre<input className={input} required minLength={3} maxLength={120} value={form.name} onChange={(e) => set({ name: e.target.value })} /></label>
      <label className={label}>Código{isNew ? ' (no se puede cambiar después)' : ''}
        <input className={input} required disabled={!isNew} pattern="[A-Za-z0-9][A-Za-z0-9_]{1,59}" value={form.code} onChange={(e) => set({ code: e.target.value.toUpperCase() })} placeholder="SOPORTE_CHAT" />
      </label>
      <fieldset className="sm:col-span-2">
        <legend className={label}>Canales que atiende</legend>
        <div className="mt-1 flex flex-wrap gap-3 text-sm">
          {[...new Set([...CHANNEL_OPTIONS, ...form.channelTypes])].map((c) => (
            <label key={c} className="flex items-center gap-1.5"><input type="checkbox" checked={form.channelTypes.includes(c)} onChange={() => set({ channelTypes: toggle(form.channelTypes, c) })} />{humanize(c)}</label>
          ))}
        </div>
      </fieldset>
      <fieldset className="sm:col-span-2">
        <legend className={label}>Habilidades certificadas que exige (todas)</legend>
        <ScrollArea label="Habilidades que exige la cola" className="mt-1 flex max-h-32 flex-wrap gap-3 overflow-y-auto text-sm">
          {skills.length === 0 && <span className="text-slate-500">No hay habilidades activas.</span>}
          {skills.map((s) => (
            <label key={s.id} className="flex items-center gap-1.5"><input type="checkbox" checked={form.requiredSkillIds.includes(s.id)} onChange={() => set({ requiredSkillIds: toggle(form.requiredSkillIds, s.id) })} />{s.name}</label>
          ))}
        </ScrollArea>
      </fieldset>
      <label className={label}>Objetivo de atención (segundos)<input className={input} type="number" required min={1} max={86400} value={form.slaTargetSec} onChange={(e) => set({ slaTargetSec: Number(e.target.value) })} /></label>
      <label className={label}>Espera máxima antes de pasar al respaldo (segundos)<input className={input} type="number" required min={1} max={604800} value={form.maxWaitSec} onChange={(e) => set({ maxWaitSec: Number(e.target.value) })} /></label>
      <label className={label}>Cola de respaldo
        <select className={input} value={form.overflowQueueId} onChange={(e) => set({ overflowQueueId: e.target.value })}>
          <option value="">Ninguna</option>
          {overflow.map((q) => <option key={q.id} value={q.id}>{q.name}</option>)}
        </select>
      </label>
      <label className={label}>Prioridad (mayor se elige antes)<input className={input} type="number" required min={1} max={1000} value={form.priorityWeight} onChange={(e) => set({ priorityWeight: Number(e.target.value) })} /></label>
      <div className="flex justify-end gap-2 sm:col-span-2">
        <button type="button" className={secondary} onClick={onCancel}>Cancelar</button>
        <button type="submit" className={primary} disabled={busy || form.channelTypes.length === 0}>Guardar cola</button>
      </div>
    </form>
  );
}

type Save = ReturnType<typeof useSave>['save'];
function Team({ queue, save, busy }: { queue: Queue; save: Save; busy: boolean }) {
  const members = useQuery({ queryKey: ['routing-admin', 'members', queue.id], queryFn: () => apiFetch<{ items: Member[] }>(`${ROOT}/queues/${queue.id}/members`) });
  const people = useQuery({ queryKey: ['routing-admin', 'people'], queryFn: () => apiFetch<{ items: Person[] }>(`${ROOT}/people`) });
  const [adding, setAdding] = useState('');
  if (members.isLoading || people.isLoading) return <LoadingState />;
  const err = members.error ?? people.error;
  if (err) return <ErrorBanner message={(err as Error).message} />;
  const active = (members.data?.items ?? []).filter((m) => m.is_active);
  const candidates = (people.data?.items ?? []).filter((p) => p.can_attend && !active.some((m) => m.user_id === p.id));
  const put = (userId: string, body: object, done: string) => save({ method: 'PUT', path: `/queues/${queue.id}/members/${userId}`, body, done });
  return (
    <div>
      <p className="mb-2 text-xs text-slate-600">Máximo de conversaciones a la vez por persona en cada tipo de canal. Con 0 no recibe de ese canal.</p>
      {active.length === 0 && <p className="mb-2 text-sm text-slate-600">La cola no tiene equipo: nadie recibe sus conversaciones.</p>}
      <ul className="space-y-2">
        {active.map((m) => (
          <MemberRow key={`${m.user_id}-${m.max_concurrent_chats}-${m.max_concurrent_emails}-${m.max_concurrent_calls}`} m={m} busy={busy}
            onSave={(c) => put(m.user_id, c, `Capacidad de ${m.full_name} guardada.`)} onRemove={(c) => put(m.user_id, { ...c, isActive: false }, `${m.full_name} ya no está en la cola.`)} />
        ))}
      </ul>
      <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); put(adding, { maxConcurrentChats: 3, maxConcurrentEmails: 5, maxConcurrentCalls: 1 }, 'Persona agregada a la cola.'); setAdding(''); }}>
        <label className={`${label} min-w-60`}>Agregar persona
          <select className={input} required value={adding} onChange={(e) => setAdding(e.target.value)}>
            <option value="">Elija una persona</option>
            {candidates.map((p) => <option key={p.id} value={p.id}>{p.full_name}</option>)}
          </select>
        </label>
        <button type="submit" className={primary} disabled={busy || !adding}>Agregar</button>
      </form>
    </div>
  );
}

function MemberRow({ m, busy, onSave, onRemove }: { m: Member; busy: boolean; onSave: (c: object) => void; onRemove: (c: object) => void }) {
  const [c, setC] = useState({ maxConcurrentChats: m.max_concurrent_chats, maxConcurrentEmails: m.max_concurrent_emails, maxConcurrentCalls: m.max_concurrent_calls });
  const field = (k: keyof typeof c, text: string, max: number) => (
    <label className="flex items-center gap-1.5 text-xs">{text}
      <input type="number" aria-label={`${text} de ${m.full_name}`} min={0} max={max} value={c[k]} onChange={(e) => setC({ ...c, [k]: Number(e.target.value) })} className="w-16 rounded border border-slate-300 px-2 py-1 text-sm" />
    </label>
  );
  return (
    <li className="flex flex-wrap items-center gap-3 rounded-lg border border-slate-200 bg-white px-3 py-2">
      <span className="min-w-40 flex-1 text-sm font-medium">{m.full_name}{m.in_attention > 0 && <span className="ml-2 text-xs font-normal text-slate-500">{m.in_attention} en atención</span>}</span>
      {field('maxConcurrentChats', 'Chats', 50)}{field('maxConcurrentEmails', 'Correos', 50)}{field('maxConcurrentCalls', 'Llamadas', 2)}
      <button type="button" className={secondary} disabled={busy} onClick={() => onSave(c)}>Guardar</button>
      <button type="button" className={secondary} disabled={busy} aria-label={`Quitar a ${m.full_name} de la cola`} onClick={() => onRemove(c)}>Quitar</button>
    </li>
  );
}
