import React, { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { apiFetch, apiUrl, can, getStoredToken } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { Code, ErrorBanner, LoadingState, NoticeBanner, PageHeader, StatusBadge, SuccessBanner } from '../components/UiPrimitives';
import { humanize } from '../i18n/labels';
import { ScrollArea } from '../components/ScrollArea';

/**
 * Fase 11 — Indicadores. Todo sale del motor de KPI: fuentes operativas, ventana en la zona horaria
 * del tenant, numerador y denominador visibles y definición versionada. Si falta la fuente, la
 * definición aprobada o la población, se muestra «no disponible», nunca un cero.
 */

type Kpi = {
  code: string; name: string; domain: string; unit: string; status: 'CALCULADO' | 'NO_DISPONIBLE'; reason: string | null; detail: string | null;
  value: number | null; numerator: number | null; denominator: number | null;
  definition: { id: string; version: number; status: 'APPROVED' | 'DRAFT'; ownerRole: string; outdated: boolean; parameters: Record<string, number> } | null;
  quality?: Record<string, unknown>;
};
type Head = { engine: string; window: { from: string; to: string; timezone: string }; definitions: { approved: number; draft: number; unregistered: number } };
type Keyed = { key: string; label?: string; kpis: Kpi[] };
type Dashboard = Head & {
  human?: Kpi[]; process?: Kpi[]; ai?: Kpi[] | undefined; total?: Kpi[]; daily?: Array<{ day: string; kpis: Kpi[] }>;
  byQueue?: Keyed[]; byChannel?: Keyed[]; byAiAgent?: Keyed[]; note?: string;
  strata?: Array<{ userId: string; agentName: string | null; channelType: string; complexity: string; kpis: Kpi[] }>;
  demo?: { notice: string; totalConversations: number; resolvedConversations: number; aiInteractions: number };
};
type Version = { id: string; kpi_code: string; version_number: number; status: string; owner_role: string; parameters: Record<string, number>;
  proposed_by: string; proposal_reason: string; decided_at: string | null; effective_from: string | null; effective_to: string | null };
type CatalogItem = { code: string; domain: string; name: string; objective: string; unit: string; formula: string; numerator: string; denominator: string;
  inclusions: string; exclusions: string; observationWindow: string; timezonePolicy: string; granularity: string; source: string; latency: string;
  dimensions: string[]; missingDataPolicy: string; requiresParameters: string[]; unavailableSource?: string; versions: Version[] };
type ReconItem = { code: string; engineStatus: string; engineValue: number | null; directValue: number | null; engineNumerator: number | null;
  directNumerator: number | null; engineDenominator: number | null; directDenominator: number | null; match: boolean; note: string | null; tolerance: number };

const VIEWS = [
  ['executive', 'Ejecutivo'], ['operational', 'Operativo'], ['channel', 'Por canal'], ['agent', 'Por asesor'], ['ai', 'Asistente IA'],
  ['dictionary', 'Diccionario KPI'], ['reconciliation', 'Conciliación'],
] as const;
type View = (typeof VIEWS)[number][0];
const CHANNELS = ['', 'WEB_CHAT', 'WHATSAPP', 'EMAIL', 'TELEPHONY'];
const COLUMNS_OPS = ['OPS_RECEIVED', 'OPS_HANDLED', 'OPS_RESOLVED', 'OPS_SERVICE_LEVEL', 'OPS_ASA_SEC', 'OPS_AHT_SEC', 'OPS_TRANSFER_RATE', 'OPS_ABANDON_RATE'];
const COLUMNS_AGENT = ['OPS_HANDLED', 'OPS_RESOLVED', 'OPS_AHT_SEC', 'OPS_ACW_AVG_SEC', 'OPS_TRANSFER_RATE', 'OPS_REOPEN_RATE'];
const COLUMNS_AI = ['AI_INTERACTIONS', 'AI_HANDOFF_RATE', 'AI_ABSTENTION_RATE', 'AI_CITATION_COVERAGE', 'AI_GROUNDEDNESS_PASS_RATE', 'AI_LATENCY_P95_MS'];

function fmtValue(k: Pick<Kpi, 'unit' | 'value'>) {
  if (k.value === null) return '—';
  switch (k.unit) {
    case 'RATIO': return `${(k.value * 100).toFixed(1)} %`;
    case 'SECONDS': return k.value >= 120 ? `${(k.value / 60).toFixed(1)} min` : `${k.value.toFixed(0)} s`;
    case 'MILLISECONDS': return `${k.value.toFixed(0)} ms`;
    case 'USD': return `$${k.value.toFixed(4)}`;
    default: return k.value.toLocaleString('es-CO');
  }
}

function DefinitionTag({ k }: { k: Kpi }) {
  if (!k.definition) return <span className="text-[11px] text-slate-500">sin definición</span>;
  const d = k.definition;
  return (
    <span className={`text-[11px] ${d.status === 'APPROVED' ? 'text-emerald-700' : 'text-amber-700'}`}
      title={`Responsable: ${d.ownerRole}${Object.keys(d.parameters).length ? ` · Parámetros: ${JSON.stringify(d.parameters)}` : ''}`}>
      v{d.version} {d.status === 'APPROVED' ? 'aprobada' : 'propuesta, sin aprobar'}{d.outdated ? ' · desactualizada' : ''}
    </span>
  );
}

function KpiTile({ k }: { k: Kpi }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4" title={k.detail ?? undefined}>
      <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">{k.name}</p>
      {k.status === 'CALCULADO'
        ? <p className="mt-1 text-2xl font-bold text-slate-900">{fmtValue(k)}</p>
        : <div className="mt-2"><StatusBadge status={k.reason ?? 'NO_DISPONIBLE'} /></div>}
      <p className="mt-1 text-[11px] text-slate-500">
        {k.denominator !== null && k.status === 'CALCULADO' && k.unit === 'RATIO' ? `${k.numerator} de ${k.denominator}` : null}
        {k.denominator !== null && k.status === 'CALCULADO' && k.unit !== 'RATIO' && k.unit !== 'COUNT' ? `n = ${k.denominator}` : null}
      </p>
      <DefinitionTag k={k} />
    </div>
  );
}

function KpiGrid({ title, items }: { title: string; items?: Kpi[] }) {
  if (!items?.length) return null;
  return (
    <section className="mb-6">
      <h2 className="mb-3 text-sm font-bold uppercase tracking-wide text-slate-600">{title}</h2>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">{items.map((k) => <KpiTile key={k.code} k={k} />)}</div>
    </section>
  );
}

function Cell({ k }: { k?: Kpi }) {
  if (!k) return <td className="px-3 py-2 text-slate-500">—</td>;
  return (
    <td className="px-3 py-2 font-mono text-xs" title={k.status === 'NO_DISPONIBLE' ? humanize(k.reason ?? '') : k.unit === 'RATIO' ? `${k.numerator} / ${k.denominator}` : undefined}>
      {k.status === 'CALCULADO' ? fmtValue(k) : <span className="text-amber-700">n/d</span>}
    </td>
  );
}

function KeyedTable({ rows, codes, keyLabel, labelOf }: { rows: Keyed[]; codes: string[]; keyLabel: string; labelOf?: (r: Keyed) => string }) {
  if (!rows.length) return <p className="text-sm text-slate-500">Sin datos operativos en el periodo.</p>;
  const names = new Map(rows[0].kpis.map((k) => [k.code, k.name]));
  return (
    <ScrollArea label="Indicadores por grupo" className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
      <table className="min-w-full divide-y divide-slate-200 text-xs">
        <thead className="bg-slate-50 text-left font-semibold text-slate-500">
          <tr><th className="px-3 py-2">{keyLabel}</th>{codes.map((c) => <th key={c} className="px-3 py-2">{names.get(c) ?? c}</th>)}</tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {rows.map((r) => (
            <tr key={r.key}>
              <td className="px-3 py-2 font-medium">{labelOf ? labelOf(r) : humanize(r.key)}</td>
              {codes.map((c) => <Cell key={c} k={r.kpis.find((k) => k.code === c)} />)}
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollArea>
  );
}

export function AnalyticsPage() {
  const { user } = useAuth();
  const canGovern = can(user, 'analytics.kpi.govern');
  const canExport = can(user, 'analytics.metrics.export');
  const qc = useQueryClient();
  const [view, setView] = useState<View>('executive');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [channelType, setChannelType] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  const params = useMemo(() => {
    const p = new URLSearchParams();
    if (from) p.set('from', from);
    if (to) p.set('to', to);
    if (channelType) p.set('channelType', channelType);
    return p;
  }, [from, to, channelType]);

  const isDashboard = !['dictionary', 'reconciliation'].includes(view);
  const dash = useQuery({
    queryKey: ['analytics', view, params.toString()],
    enabled: isDashboard,
    queryFn: () => apiFetch<Dashboard>(`/api/v1/analytics/dashboard?view=${view}&${params.toString()}`),
  });
  const dict = useQuery({
    queryKey: ['kpi-dictionary'],
    enabled: view === 'dictionary',
    queryFn: () => apiFetch<{ engine: string; items: CatalogItem[] }>('/api/v1/analytics/kpi-definitions'),
  });
  const recons = useQuery({
    queryKey: ['kpi-reconciliations'],
    enabled: view === 'reconciliation',
    queryFn: () => apiFetch<{ items: Array<{ id: string; status: string; checked_count: number; discrepancy_count: number; executed_at: string; timezone: string; window_from: string; window_to: string }> }>('/api/v1/analytics/reconciliations'),
  });
  const [lastRecon, setLastRecon] = useState<{ status: string; items: ReconItem[] } | null>(null);

  const done = (msg: string) => { setError(null); setOk(msg); };
  const fail = (e: unknown) => { setOk(null); setError((e as Error).message); };
  const runRecon = useMutation({
    mutationFn: () => apiFetch<{ status: string; items: ReconItem[]; discrepancies: number }>('/api/v1/analytics/reconciliations', {
      method: 'POST', body: JSON.stringify(Object.fromEntries(params.entries())),
    }),
    onSuccess: (r) => { setLastRecon(r); done(r.discrepancies === 0 ? 'Conciliación sin diferencias.' : `Conciliación con ${r.discrepancies} diferencias.`); qc.invalidateQueries({ queryKey: ['kpi-reconciliations'] }); },
    onError: fail,
  });
  const [proposal, setProposal] = useState<{ code: string; ownerRole: string; reason: string; params: Record<string, string> } | null>(null);
  const propose = useMutation({
    mutationFn: () => apiFetch('/api/v1/analytics/kpi-definitions/proposals', {
      method: 'POST',
      body: JSON.stringify({
        kpiCode: proposal!.code, ownerRole: proposal!.ownerRole, reason: proposal!.reason,
        parameters: Object.fromEntries(Object.entries(proposal!.params).map(([k, v]) => [k, Number(v)])),
      }),
    }),
    onSuccess: () => { done('Borrador registrado. Otra persona con permiso debe aprobarlo.'); setProposal(null); qc.invalidateQueries({ queryKey: ['kpi-dictionary'] }); },
    onError: fail,
  });
  const decide = useMutation({
    mutationFn: (v: { id: string; action: 'approve' | 'reject'; reason: string }) =>
      apiFetch(`/api/v1/analytics/kpi-definitions/${v.id}/${v.action}`, { method: 'POST', body: JSON.stringify({ reason: v.reason }) }),
    onSuccess: () => { done('Decisión registrada.'); qc.invalidateQueries({ queryKey: ['kpi-dictionary'] }); qc.invalidateQueries({ queryKey: ['analytics'] }); },
    onError: fail,
  });

  async function exportCsv(domain: 'operational' | 'ai') {
    try {
      const p = new URLSearchParams(params);
      p.set('domain', domain);
      p.set('dimension', 'day');
      const res = await fetch(apiUrl(`/api/v1/analytics/export?${p.toString()}`), { headers: { Authorization: `Bearer ${getStoredToken() ?? ''}` } });
      if (!res.ok) throw new Error(`No se pudo exportar (HTTP ${res.status})`);
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ?? 'kpi.csv';
      a.click();
      URL.revokeObjectURL(a.href);
      done('Exportación generada y registrada en auditoría.');
    } catch (e) { fail(e); }
  }

  const d = dash.data;
  return (
    <div>
      <PageHeader title="Indicadores" subtitle="Indicadores con definición versionada, calculados sobre la operación real. Personas y asistente virtual se miden por separado." />
      {error && <ErrorBanner message={error} />}
      {ok && <SuccessBanner message={ok} />}

      <div className="mb-4 flex flex-wrap gap-2" role="tablist">
        {VIEWS.map(([v, label]) => (
          <button key={v} role="tab" aria-selected={view === v} onClick={() => setView(v)}
            className={`rounded-lg px-3 py-1.5 text-sm font-medium ${view === v ? 'bg-indigo-600 text-white' : 'bg-white text-slate-700 border border-slate-200'}`}>
            {label}
          </button>
        ))}
      </div>

      {view !== 'dictionary' && (
        <div className="mb-5 flex flex-wrap items-end gap-3 rounded-xl border border-slate-200 bg-white p-3 text-sm">
          <label className="flex flex-col text-xs text-slate-600">Desde<input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="rounded border px-2 py-1" /></label>
          <label className="flex flex-col text-xs text-slate-600">Hasta<input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="rounded border px-2 py-1" /></label>
          <label className="flex flex-col text-xs text-slate-600">Canal
            <select value={channelType} onChange={(e) => setChannelType(e.target.value)} className="rounded border px-2 py-1">
              {CHANNELS.map((c) => <option key={c} value={c}>{c ? humanize(c) : 'Todos'}</option>)}
            </select>
          </label>
          {d && <p className="text-xs text-slate-500">Periodo: {d.window.from} a {d.window.to} ({d.window.timezone}) · {d.engine} · definiciones: {d.definitions.approved} aprobadas, {d.definitions.draft} propuestas, {d.definitions.unregistered} sin registrar</p>}
          {canExport && isDashboard && (
            <div className="ml-auto flex gap-2">
              <button onClick={() => exportCsv('operational')} className="rounded border border-slate-300 px-3 py-1 text-xs">Exportar operación (CSV)</button>
              <button onClick={() => exportCsv('ai')} className="rounded border border-slate-300 px-3 py-1 text-xs">Exportar IA (CSV)</button>
            </div>
          )}
        </div>
      )}

      {isDashboard && dash.isLoading && <LoadingState />}
      {isDashboard && dash.error && <ErrorBanner message={(dash.error as Error).message} />}

      {view === 'executive' && d && (
        <>
          <KpiGrid title="Atención humana" items={d.human} />
          <KpiGrid title="Proceso (instantánea)" items={d.process} />
          <KpiGrid title="Asistente virtual (se mide aparte)" items={d.ai} />
          {!!d.daily?.length && (
            <div className="mb-6 rounded-xl border border-slate-200 bg-white p-5">
              <h2 className="mb-4 text-base font-bold text-slate-900">Volumen diario (días en {d.window.timezone})</h2>
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={d.daily.map((x) => ({ day: x.day, ...Object.fromEntries(x.kpis.map((k) => [k.code, k.value])) }))}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                    <XAxis dataKey="day" tick={{ fontSize: 11 }} />
                    <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
                    <Tooltip />
                    <Legend />
                    <Bar dataKey="OPS_RECEIVED" name="Recibidas" fill="#6366f1" />
                    <Bar dataKey="OPS_HANDLED" name="Atendidas por asesor" fill="#10b981" />
                    <Bar dataKey="OPS_RESOLVED" name="Resueltas" fill="#0ea5e9" />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          )}
          {d.demo && (
            <NoticeBanner title="Datos de demostración">
              {d.demo.notice} Semilla: {d.demo.totalConversations} conversaciones y {d.demo.aiInteractions} interacciones del asistente.
            </NoticeBanner>
          )}
        </>
      )}

      {view === 'operational' && d && (
        <>
          <KpiGrid title="Operación del periodo" items={d.total} />
          <KpiGrid title="Proceso (instantánea)" items={d.process} />
          <h2 className="mb-3 text-sm font-bold uppercase tracking-wide text-slate-600">Por cola</h2>
          <KeyedTable rows={d.byQueue ?? []} codes={COLUMNS_OPS} keyLabel="Cola" labelOf={(r) => r.label ?? r.key} />
        </>
      )}

      {view === 'channel' && d && <KeyedTable rows={d.byChannel ?? []} codes={COLUMNS_OPS} keyLabel="Canal" />}

      {view === 'agent' && d && (
        <>
          {d.note && <NoticeBanner title="Cómo leer esta tabla">{d.note}</NoticeBanner>}
          <div className="mt-4">
            <KeyedTable
              rows={(d.strata ?? []).map((s) => ({ key: `${s.userId}|${s.channelType}|${s.complexity}`, label: `${s.agentName ?? 'Asesor'} · ${humanize(s.channelType)} · ${humanize(s.complexity)}`, kpis: s.kpis }))}
              codes={COLUMNS_AGENT} keyLabel="Asesor · canal · complejidad" labelOf={(r) => r.label ?? r.key} />
          </div>
        </>
      )}

      {view === 'ai' && d && (
        <>
          {d.note && <NoticeBanner title="Asistente virtual">{d.note}</NoticeBanner>}
          <div className="mt-4"><KpiGrid title="Total del periodo" items={d.total} /></div>
          <h2 className="mb-3 text-sm font-bold uppercase tracking-wide text-slate-600">Por agente de IA</h2>
          <KeyedTable rows={d.byAiAgent ?? []} codes={COLUMNS_AI} keyLabel="Agente IA" labelOf={(r) => r.label ?? r.key} />
        </>
      )}

      {view === 'dictionary' && (
        dict.isLoading ? <LoadingState /> : (
          <div className="space-y-3">
            <NoticeBanner title="Gobierno de indicadores">
              Cada indicador tiene fórmula, denominador, ventana, zona horaria, fuente y latencia. Se registra con su owner como borrador y otra persona
              lo aprueba. Los parámetros de negocio (ventana de recontacto, umbral de abandono) no tienen valor por defecto.
            </NoticeBanner>
            {(dict.data?.items ?? []).map((k) => {
              const current = k.versions.find((v) => v.status === 'APPROVED');
              const draft = k.versions.find((v) => v.status === 'DRAFT');
              return (
                <details key={k.code} className="rounded-xl border border-slate-200 bg-white p-4">
                  <summary className="flex cursor-pointer flex-wrap items-center gap-2 text-sm">
                    <span className="font-semibold">{k.name}</span>
                    <span className="font-mono text-xs text-slate-500">{k.code}</span>
                    <span className="text-xs text-slate-500">{humanize(k.domain)}</span>
                    {current ? <StatusBadge status="APPROVED" /> : draft ? <StatusBadge status="DRAFT" /> : k.unavailableSource ? <StatusBadge status="SIN_FUENTE" /> : <StatusBadge status="SIN_DEFINICION_REGISTRADA" />}
                  </summary>
                  <dl className="mt-3 grid gap-x-6 gap-y-1 text-xs sm:grid-cols-2">
                    {([['Objetivo', k.objective], ['Fórmula', k.formula], ['Numerador', k.numerator], ['Denominador', k.denominator], ['Inclusiones', k.inclusions],
                      ['Exclusiones', k.exclusions], ['Ventana', k.observationWindow], ['Zona horaria', k.timezonePolicy], ['Granularidad', k.granularity],
                      ['Fuente', k.source], ['Latencia', k.latency], ['Dimensiones', k.dimensions.join(', ')], ['Datos faltantes', k.missingDataPolicy]] as const).map(([t, v]) => (
                      <div key={t}><dt className="font-semibold text-slate-600">{t}</dt><dd className="text-slate-800">{v}</dd></div>
                    ))}
                  </dl>
                  {k.versions.length > 0 && (
                    <table className="mt-3 w-full text-xs">
                      <thead className="text-left text-slate-500"><tr><th>Versión</th><th>Estado</th><th>Responsable</th><th>Parámetros</th><th>Vigencia</th><th /></tr></thead>
                      <tbody>
                        {k.versions.map((v) => (
                          <tr key={v.id} className="border-t border-slate-100">
                            <td>v{v.version_number}</td><td><StatusBadge status={v.status} /></td><td><Code value={v.owner_role} /></td>
                            <td className="font-mono">{Object.keys(v.parameters).length ? JSON.stringify(v.parameters) : '—'}</td>
                            <td>{v.effective_from ? `${v.effective_from.slice(0, 10)} → ${v.effective_to?.slice(0, 10) ?? 'vigente'}` : '—'}</td>
                            <td>
                              {canGovern && v.status === 'DRAFT' && v.proposed_by !== user?.userId && (
                                <span className="flex gap-1">
                                  <button className="rounded bg-emerald-600 px-2 py-0.5 text-white" onClick={() => {
                                    const reason = window.prompt('Motivo de la aprobación (mínimo 10 caracteres)');
                                    if (reason) decide.mutate({ id: v.id, action: 'approve', reason });
                                  }}>Aprobar</button>
                                  <button className="rounded border px-2 py-0.5" onClick={() => {
                                    const reason = window.prompt('Motivo del rechazo (mínimo 10 caracteres)');
                                    if (reason) decide.mutate({ id: v.id, action: 'reject', reason });
                                  }}>Rechazar</button>
                                </span>
                              )}
                              {v.status === 'DRAFT' && v.proposed_by === user?.userId && <span className="text-slate-500">propuesta por usted</span>}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                  {canGovern && !k.unavailableSource && !draft && (
                    proposal?.code === k.code ? (
                      <div className="mt-3 grid gap-2 sm:grid-cols-2">
                        <input placeholder="Responsable (rol o área)" value={proposal.ownerRole} onChange={(e) => setProposal({ ...proposal, ownerRole: e.target.value })} className="rounded border px-2 py-1 text-sm" />
                        <input placeholder="Motivo de la propuesta" value={proposal.reason} onChange={(e) => setProposal({ ...proposal, reason: e.target.value })} className="rounded border px-2 py-1 text-sm" />
                        {k.requiresParameters.map((p) => (
                          <input key={p} type="number" placeholder={`${p} (obligatorio)`} value={proposal.params[p] ?? ''}
                            onChange={(e) => setProposal({ ...proposal, params: { ...proposal.params, [p]: e.target.value } })} className="rounded border px-2 py-1 text-sm" />
                        ))}
                        <div className="flex gap-2">
                          <button className="rounded bg-indigo-600 px-3 py-1 text-sm text-white" disabled={propose.isPending} onClick={() => propose.mutate()}>Registrar borrador</button>
                          <button className="rounded border px-3 py-1 text-sm" onClick={() => setProposal(null)}>Cancelar</button>
                        </div>
                      </div>
                    ) : (
                      <button className="mt-3 rounded border border-indigo-300 px-3 py-1 text-xs text-indigo-700"
                        onClick={() => setProposal({ code: k.code, ownerRole: '', reason: '', params: {} })}>Proponer versión</button>
                    )
                  )}
                </details>
              );
            })}
          </div>
        )
      )}

      {view === 'reconciliation' && (
        <div className="space-y-4">
          <NoticeBanner title="Conciliación">
            Recalcula cada indicador con consultas directas a las tablas de origen y compara numerador, denominador y valor
            (conteos exactos; razones ±0,000001; promedios y percentiles ±0,001). La evidencia queda guardada y no se puede modificar.
          </NoticeBanner>
          {canGovern && (
            <button className="rounded bg-indigo-600 px-3 py-1.5 text-sm text-white" disabled={runRecon.isPending} onClick={() => runRecon.mutate()}>
              {runRecon.isPending ? 'Conciliando…' : 'Conciliar el periodo seleccionado'}
            </button>
          )}
          {lastRecon && (
            <ScrollArea label="Resultado de la conciliación" className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
              <table className="min-w-full text-xs">
                <thead className="bg-slate-50 text-left text-slate-500"><tr><th className="px-3 py-2">KPI</th><th>Estado</th><th>Motor</th><th>Consulta directa</th><th>Numerador</th><th>Denominador</th><th>Resultado</th></tr></thead>
                <tbody>
                  {lastRecon.items.map((i) => (
                    <tr key={i.code} className="border-t border-slate-100">
                      <td className="px-3 py-1.5 font-mono">{i.code}</td><td>{humanize(i.engineStatus)}</td>
                      <td className="font-mono">{i.engineValue ?? '—'}</td><td className="font-mono">{i.directValue ?? '—'}</td>
                      <td className="font-mono">{i.engineNumerator ?? '—'} / {i.directNumerator ?? '—'}</td>
                      <td className="font-mono">{i.engineDenominator ?? '—'} / {i.directDenominator ?? '—'}</td>
                      <td>{i.match ? <StatusBadge status="RECONCILED" /> : <StatusBadge status="DISCREPANCY" />} <span className="text-slate-500">{i.note}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollArea>
          )}
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <h3 className="mb-2 text-sm font-bold">Últimas conciliaciones</h3>
            {(recons.data?.items ?? []).map((r) => (
              <p key={r.id} className="text-xs text-slate-700">
                {new Date(r.executed_at).toLocaleString('es-CO')} · <StatusBadge status={r.status} /> · {r.checked_count} indicadores, {r.discrepancy_count} con diferencias · {r.timezone}
              </p>
            ))}
            {!recons.data?.items.length && <p className="text-xs text-slate-500">Aún no hay conciliaciones.</p>}
          </div>
        </div>
      )}
    </div>
  );
}
