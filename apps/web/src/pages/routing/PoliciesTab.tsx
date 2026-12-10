import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiFetch, can } from '../../api/client';
import { ErrorBanner, LoadingState, NoticeBanner, StatusBadge, SuccessBanner } from '../../components/UiPrimitives';
import { useAuth } from '../../context/AuthContext';
import { humanize } from '../../i18n/labels';
import { input, label, primary, ReasonForm, ROOT, secondary, Skill, useSave } from './shared';

interface Config {
  languageSkills: Record<string, string[]>; defaultAgentClearance: string; requireJurisdictionMatch: boolean; requirePublishedShift: boolean;
  shiftActivityTypes: string[]; slaOverflow: boolean; scoringWeights: { capacityHeadroom: number; skillProficiency: number };
}
interface Summary { evaluated: number; changed: number; assignedNow: number; assignedProposed: number; withoutQualifiedNow: number; withoutQualifiedProposed: number }
interface Side { agent: string | null; qualified: number }
interface Simulation { summary: Summary; items: Array<{ conversationId: string; channel: string; current: Side; proposed: Side; changed: boolean }> }
interface Version {
  id: string; policy_name: string; version_number: number; status: string; change_reason: string | null; created_by_name: string | null; created_at: string; activated_by_name: string | null;
  approved_by_name: string | null; published_at: string | null; simulated_at: string | null; simulation_summary: Summary | null; config: Config; config_sha256: string;
  is_effective: boolean; is_mine: boolean; can_restore: boolean;
}

const LANGS: Record<string, string> = { es: 'Español', en: 'Inglés', pt: 'Portugués', fr: 'Francés' };
const clearance = (c: string) => (c === 'INTERNAL' ? 'Internos' : humanize(c));
const pct = (n: number) => `${Math.round(n * 100)} %`;
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('es-CO', { dateStyle: 'medium', timeStyle: 'short' }) : '');

/** Reglas en palabras, en un orden fijo, para poder comparar dos versiones línea a línea. */
function describe(c: Config, skillName: (code: string) => string): Array<[string, string]> {
  return [
    ['Idiomas que exigen habilidad certificada', Object.entries(c.languageSkills).sort().map(([l, codes]) => `${LANGS[l] ?? l}: ${codes.map(skillName).join(' o ')}`).join('; ') || 'Ninguno'],
    ['Datos que puede ver quien no tiene un nivel declarado', `Hasta ${clearance(c.defaultAgentClearance).toLowerCase()}`],
    ['Solo personas en turno publicado', c.requirePublishedShift ? 'Sí' : 'No'],
    ['Solo personas habilitadas en la jurisdicción del cliente', c.requireJurisdictionMatch ? 'Sí' : 'No'],
    ['Pasar a la cola de respaldo al superar la espera máxima', c.slaOverflow ? 'Sí' : 'No'],
    ['Cómo se elige entre quienes cumplen', `${pct(c.scoringWeights.capacityHeadroom)} menor carga, ${pct(c.scoringWeights.skillProficiency)} mayor nivel`],
  ];
}

export function PoliciesTab() {
  const { user } = useAuth();
  const canDraft = can(user, 'routing.policies.manage');
  const canApprove = can(user, 'routing.policies.approve');
  const policies = useQuery({ queryKey: ['routing-admin', 'policies'], queryFn: () => apiFetch<{ activeVersionId: string | null; defaults: Config; items: Version[] }>(`${ROOT}/policies`) });
  const skills = useQuery({ queryKey: ['routing-admin', 'skills'], queryFn: () => apiFetch<{ items: Skill[] }>(`${ROOT}/skills`) });
  const { save, busy, notice, error } = useSave();
  const [editing, setEditing] = useState<{ id: string | null; config: Config } | null>(null);
  const [asking, setAsking] = useState<{ v: Version; action: 'restore' | 'discard' } | null>(null);
  const [sim, setSim] = useState<{ id: string; data: Simulation } | null>(null);
  if (policies.isLoading) return <LoadingState />;
  if (!policies.data) return <ErrorBanner message={(policies.error as Error | null)?.message ?? 'No se pudo cargar la política'} />;
  const { items, defaults } = policies.data;
  const effective = items.find((v) => v.is_effective) ?? null;
  const drafts = items.filter((v) => v.status === 'DRAFT');
  const history = items.filter((v) => v.status === 'RETIRED' && v.published_at);
  const name = (code: string) => skills.data?.items.find((s) => s.code === code)?.name ?? code;
  const base = describe(effective?.config ?? defaults, name);

  return (
    <div className="space-y-4">
      {error && <ErrorBanner message={error} />}
      {notice && <SuccessBanner message={notice} />}
      {asking && (
        <ReasonForm title={asking.action === 'restore' ? `Motivo para volver a ${asking.v.policy_name}, versión ${asking.v.version_number}` : `Motivo para descartar el borrador de ${asking.v.policy_name}, versión ${asking.v.version_number}`}
          action={asking.action === 'restore' ? 'Volver a esta versión' : 'Descartar borrador'} busy={busy} onCancel={() => setAsking(null)}
          onSubmit={(reason) => { save({ method: 'POST', path: `/policies/${asking.v.id}/${asking.action}`, body: { reason }, done: asking.action === 'restore' ? `${asking.v.policy_name}, versión ${asking.v.version_number}, está en vigor de nuevo.` : 'Borrador descartado.' }); setAsking(null); }} />
      )}

      <section aria-label="Política en vigor" className="rounded-xl border border-slate-200 bg-white p-4">
        <h2 className="text-base font-bold text-slate-900">{effective ? `En vigor: ${effective.policy_name}, versión ${effective.version_number}` : 'No hay una política en vigor'}</h2>
        <p className="text-xs text-slate-600">
          {effective ? `La creó ${effective.created_by_name ?? 'el sistema'} · La aprobó ${effective.approved_by_name ?? '—'} · En vigor desde ${when(effective.published_at)}` : 'Sin política no hay reparto automático. Estas son las reglas de partida.'}
        </p>
        <Rules rows={base} />
        {canDraft && !editing && <button type="button" className={`${primary} mt-3`} onClick={() => setEditing({ id: null, config: effective?.config ?? defaults })}>Proponer un cambio</button>}
      </section>

      {editing && (
        <PolicyForm initial={editing.config} skills={(skills.data?.items ?? []).filter((s) => s.is_active)} busy={busy} onCancel={() => setEditing(null)}
          onSubmit={(config, reason) => save({ method: editing.id ? 'PUT' : 'POST', path: editing.id ? `/policies/${editing.id}` : '/policies', body: { config, reason }, done: 'Borrador guardado. Simúlelo para ver su efecto; lo aprueba otra persona.', then: () => { setEditing(null); setSim(null); } })} />
      )}

      {drafts.map((v) => (
        <section key={v.id} aria-label={`Borrador de ${v.policy_name}, versión ${v.version_number}`} className="rounded-xl border border-amber-200 bg-white p-4">
          <div className="flex items-center justify-between"><h2 className="text-base font-bold text-slate-900">Borrador: {v.policy_name}, versión {v.version_number}</h2><StatusBadge status="DRAFT" /></div>
          <p className="text-xs text-slate-600">Lo creó {v.created_by_name ?? '—'}, {when(v.created_at)}{v.change_reason ? ` · ${v.change_reason}` : ''}</p>
          <Rules rows={describe(v.config, name)} compare={base} />
          {v.simulation_summary && <SummaryBox s={v.simulation_summary} at={v.simulated_at} />}
          {sim?.id === v.id && <SimulationTable data={sim.data} />}
          <div className="mt-3 flex flex-wrap justify-end gap-2">
            <button type="button" className={secondary} disabled={busy} onClick={() => setAsking({ v, action: 'discard' })}>Descartar</button>
            {v.is_mine && canDraft && <button type="button" className={secondary} onClick={() => setEditing({ id: v.id, config: v.config })}>Editar borrador</button>}
            <button type="button" className={v.simulated_at ? secondary : primary} disabled={busy} onClick={() => save({ method: 'POST', path: `/policies/${v.id}/simulate`, body: {}, done: 'Simulación terminada. No se asignó ninguna conversación.', then: (r) => setSim({ id: v.id, data: r as Simulation }) })}>Simular</button>
            {canApprove && !v.is_mine && (
              <button type="button" className={primary} disabled={busy || !v.simulated_at} onClick={() => save({ method: 'POST', path: `/policies/${v.id}/approve`, body: { configSha256: v.config_sha256 }, done: `${v.policy_name}, versión ${v.version_number}, está en vigor.`, then: () => setSim(null) })}>Aprobar y poner en vigor</button>
            )}
          </div>
          {v.is_mine && <p className="mt-2 text-right text-xs text-slate-600">La creó usted: la tiene que aprobar otra persona.</p>}
        </section>
      ))}

      {history.length > 0 && (
        <section aria-label="Versiones anteriores" className="rounded-xl border border-slate-200 bg-white p-4">
          <h2 className="mb-2 text-base font-bold text-slate-900">Versiones anteriores</h2>
          <ul className="divide-y divide-slate-100">
            {history.map((v) => (
              <li key={v.id} className="flex flex-wrap items-center gap-3 py-2 text-sm">
                <span className="flex-1">{v.policy_name}, versión {v.version_number} <span className="text-xs text-slate-500">· en vigor desde {when(v.published_at)} · la creó {v.created_by_name ?? 'el sistema'}</span></span>
                {canApprove && v.can_restore && <button type="button" className={secondary} aria-label={`Volver a ${v.policy_name}, versión ${v.version_number}`} onClick={() => setAsking({ v, action: 'restore' })}>Volver a esta versión</button>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function Rules({ rows, compare }: { rows: Array<[string, string]>; compare?: Array<[string, string]> }) {
  return (
    <dl className="mt-3 grid gap-x-6 gap-y-1.5 text-sm sm:grid-cols-2">
      {rows.map(([k, v], i) => {
        const before = compare && compare[i][1] !== v ? compare[i][1] : null;
        return (
          <div key={k} className={before ? 'rounded bg-amber-50 px-2 py-1' : 'px-2 py-1'}>
            <dt className="text-xs text-slate-500">{k}</dt>
            <dd className="font-medium text-slate-900">{v}{before && <span className="ml-2 text-xs font-normal text-slate-600">Hoy: {before}</span>}</dd>
          </div>
        );
      })}
    </dl>
  );
}

function SummaryBox({ s, at }: { s: Summary; at: string | null }) {
  if (s.evaluated === 0) return <NoticeBanner title="Simulación sin conversaciones">No hay conversaciones con las que comparar: la simulación no dice nada sobre el efecto del cambio.</NoticeBanner>;
  return (
    <p className="mt-3 rounded-lg bg-slate-50 p-3 text-sm text-slate-700">
      Simulado el {when(at)} con {s.evaluated} conversaciones: cambia el resultado de <strong>{s.changed}</strong>.
      Se asignarían {s.assignedProposed} (hoy {s.assignedNow}). Sin nadie que cumpla las reglas: {s.withoutQualifiedProposed} (hoy {s.withoutQualifiedNow}).
    </p>
  );
}

function SimulationTable({ data }: { data: Simulation }) {
  const changed = data.items.filter((i) => i.changed);
  if (!changed.length) return null;
  const side = (s: Side) => `${s.agent ?? 'Queda en cola'} · ${s.qualified} cumplen las reglas`;
  return (
    <table className="mt-2 min-w-full text-xs">
      <thead className="text-left text-slate-500"><tr><th className="py-1">Canal</th><th>Con la política de hoy</th><th>Con el borrador</th></tr></thead>
      <tbody>{changed.map((i) => <tr key={i.conversationId} className="border-t border-slate-100"><td className="py-1">{humanize(i.channel)}</td><td>{side(i.current)}</td><td>{side(i.proposed)}</td></tr>)}</tbody>
    </table>
  );
}

function PolicyForm({ initial, skills, busy, onSubmit, onCancel }: { initial: Config; skills: Skill[]; busy: boolean; onSubmit: (c: Config, reason: string) => void; onCancel: () => void }) {
  const [c, setC] = useState<Config>(initial);
  const [reason, setReason] = useState('');
  const langs = [...new Set([...Object.keys(LANGS), ...Object.keys(c.languageSkills)])];
  const setLang = (l: string, code: string) => {
    const { [l]: _old, ...rest } = c.languageSkills;
    setC({ ...c, languageSkills: code ? { ...rest, [l]: [code] } : rest });
  };
  const check = (k: 'requirePublishedShift' | 'requireJurisdictionMatch' | 'slaOverflow', text: string) => (
    <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={c[k]} onChange={(e) => setC({ ...c, [k]: e.target.checked })} />{text}</label>
  );
  return (
    <form aria-label="Proponer un cambio de política" className="grid gap-3 rounded-xl border border-indigo-200 bg-white p-4 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); onSubmit(c, reason); }}>
      <fieldset className="sm:col-span-2">
        <legend className={label}>Habilidad certificada que se exige según el idioma del cliente</legend>
        <div className="mt-1 grid gap-2 sm:grid-cols-4">
          {langs.map((l) => (
            <label key={l} className={label}>{LANGS[l] ?? l}
              <select className={input} value={c.languageSkills[l]?.[0] ?? ''} onChange={(e) => setLang(l, e.target.value)}>
                <option value="">No se exige</option>
                {skills.map((s) => <option key={s.id} value={s.code}>{s.name}</option>)}
              </select>
            </label>
          ))}
        </div>
      </fieldset>
      <label className={label}>Datos que puede ver quien no tiene un nivel declarado
        <select className={input} value={c.defaultAgentClearance} onChange={(e) => setC({ ...c, defaultAgentClearance: e.target.value })}>
          {['PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'RESTRICTED', 'PII_SENSITIVE'].map((x) => <option key={x} value={x}>{clearance(x)}</option>)}
        </select>
      </label>
      <label className={label}>Peso de la menor carga frente al mayor nivel: {pct(c.scoringWeights.capacityHeadroom)} / {pct(c.scoringWeights.skillProficiency)}
        <input className="mt-2 w-full" type="range" min={0} max={100} step={5} value={Math.round(c.scoringWeights.capacityHeadroom * 100)}
          onChange={(e) => { const n = Number(e.target.value); setC({ ...c, scoringWeights: { capacityHeadroom: n / 100, skillProficiency: (100 - n) / 100 } }); }} />
      </label>
      <div className="grid gap-2 sm:col-span-2">
        {check('requirePublishedShift', 'Asignar solo a personas en turno publicado')}
        {check('requireJurisdictionMatch', 'Asignar solo a personas habilitadas en la jurisdicción del cliente')}
        {check('slaOverflow', 'Pasar a la cola de respaldo al superar la espera máxima')}
      </div>
      <label className={`${label} sm:col-span-2`}>Motivo del cambio<input className={input} required minLength={5} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
      <div className="flex justify-end gap-2 sm:col-span-2">
        <button type="button" className={secondary} onClick={onCancel}>Cancelar</button>
        <button type="submit" className={primary} disabled={busy}>Guardar borrador</button>
      </div>
    </form>
  );
}
