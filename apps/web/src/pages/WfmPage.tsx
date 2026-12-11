import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { apiFetch, can } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { Code, ErrorBanner, LoadingState, NoticeBanner, PageHeader, StatusBadge } from '../components/UiPrimitives';
import { humanize } from '../i18n/labels';
import { ScrollArea } from '../components/ScrollArea';

/**
 * Fase 10: pronóstico con baselines validados fuera de muestra.
 * - El dataset se reconstruye desde conversaciones reales en hora local del tenant (festivos aprobados excluidos).
 * - Sin histórico suficiente se muestra INSUFFICIENT_HISTORY, nunca un pronóstico inventado.
 * - Los datos del seed se muestran aparte como demostración.
 */
type Metrics = { wape: number | null; mase: number | null; bias: number | null; mae: number | null; intervalCoverage: number | null };
type Backtest = {
  id: string; work_type: string; channel_type: string; queue_id: string | null; interval_minutes: number; status: string;
  insufficiency: { availableDays?: number; requiredDays?: number; usableDays?: number; reason?: string } | null;
  results: Array<{ model: string; metrics: Metrics }> | null; reference_model: string | null; best_model: string | null;
  best_beats_reference: boolean | null; threshold_check: { status: string } | null; engine_version: string; created_at: string;
};
type ForecastRun = {
  id: string; work_type: string; channel_type: string; queue_id: string | null; interval_minutes: number; status: string;
  horizon_start: string; horizon_end: string; selection: { model?: string } | null; insufficiency: Record<string, unknown> | null;
  capacity: { aht?: { reliable: boolean; sample?: number | null }; shrinkage?: { status: string } } | null; started_at: string;
};
type Overview = {
  timezone: string; engineVersion: string;
  dataset: Array<{ work_type: string; channel_type: string; queue_id: string | null; queue_name: string | null; interval_minutes: number;
    first_date: string; last_date: string; days_with_volume: number; total_volume: number; aggregated_at: string }>;
  backtests: Backtest[];
  forecasts: ForecastRun[];
  exPostAccuracy: Array<Record<string, string | number | null>>;
  thresholds: Array<{ id: string; metric: string; value: string; work_type: string | null; rationale: string; declared_by_name: string | null; created_at: string }>;
  serviceLevelTargets: Array<{ id: string; channel_type: string; queue_name: string | null; target_pct: string; threshold_sec: number; rationale: string;
    declared_by_name: string | null }>;
  demo: { notice: string; accuracy: Array<{ forecast_model_code: string; algorithm_family: string; channel_type: string; wape: string; bias: string; mae: string }>;
    scenarios: Array<{ id: string; scenario_name: string; simulated_headcount: string; simulated_cost_usd: string }> };
};
type ForecastResult = {
  id: string; status: string; model?: string;
  points?: Array<{ local: string; predicted: number; lower: number; upper: number; net: number | null; gross: number | null }>;
  insufficiency?: Record<string, unknown>;
  capacity?: { staffing: { status: string; method: string | null; reason?: string; ahtEffectiveSec?: number }; shrinkage: { status: string; pct?: number } };
};
type Measure = { reliable: boolean };
type Capacity = {
  handleTime: Measure & { valueSec: number | null; sample: number; minSample: number };
  concurrency: Measure & { value: number | null; busyHours: number; minBusyHours: number; agents: number };
  shrinkage: Measure & { pct: number | null; loggedHours: number; minLoggedHours: number; hoursByState: Record<string, number>; scope: string };
  serviceLevelTarget: { target_pct: string; threshold_sec: number } | null;
  window: { from: string; to: string };
};

const CHANNELS = ['WEB_CHAT', 'WHATSAPP', 'EMAIL', 'TELEPHONY'] as const;
const fmt = (v: number | string | null | undefined, digits = 3) => (v === null || v === undefined ? '—' : Number(v).toFixed(digits));

export function WfmPage() {
  const { user } = useAuth();
  const canManage = can(user, 'wfm.forecast.manage');
  const qc = useQueryClient();
  const [channelType, setChannelType] = useState<(typeof CHANNELS)[number]>('WEB_CHAT');
  const [error, setError] = useState<string | null>(null);
  const [lastForecast, setLastForecast] = useState<ForecastResult | null>(null);

  const overview = useQuery({ queryKey: ['wfm-forecast'], queryFn: () => apiFetch<Overview>('/api/v1/wfm/forecast') });
  const capacity = useQuery({
    queryKey: ['wfm-capacity', channelType],
    queryFn: () => apiFetch<Capacity>(`/api/v1/wfm/capacity?channelType=${channelType}`),
  });
  const [sl, setSl] = useState({ targetPct: '', thresholdSec: '', rationale: '' });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['wfm-forecast'] });
  const onError = (e: unknown) => setError(e instanceof Error ? e.message : 'Error inesperado');
  const post = <T,>(url: string, body: object) => apiFetch<T>(url, { method: 'POST', body: JSON.stringify(body) });

  const rebuild = useMutation({
    mutationFn: () => post('/api/v1/wfm/datasets/rebuild', { intervalMinutes: 30 }),
    onSuccess: () => { setError(null); refresh(); }, onError,
  });
  const backtest = useMutation({
    mutationFn: () => post('/api/v1/wfm/backtests', { channelType, intervalMinutes: 30 }),
    onSuccess: () => { setError(null); refresh(); }, onError,
  });
  const forecast = useMutation({
    mutationFn: () => post<ForecastResult>('/api/v1/wfm/forecasts', { channelType, intervalMinutes: 30, horizonDays: 7 }),
    onSuccess: (r) => { setError(null); setLastForecast(r); refresh(); }, onError,
  });

  const declareSl = useMutation({
    mutationFn: () => post('/api/v1/wfm/service-levels', {
      channelType, targetPct: Number(sl.targetPct) / 100, thresholdSec: Number(sl.thresholdSec), rationale: sl.rationale, approvedRole: 'WFM',
    }),
    onSuccess: () => { setError(null); setSl({ targetPct: '', thresholdSec: '', rationale: '' }); refresh(); void capacity.refetch(); }, onError,
  });

  if (overview.isLoading) return <LoadingState />;
  const d = overview.data;
  const busy = rebuild.isPending || backtest.isPending || forecast.isPending;
  const chart = (lastForecast?.points ?? []).map((p) => ({ hora: p.local.slice(5, 16), pronostico: p.predicted, p10: p.lower, p90: p.upper,
    neto: p.net ?? undefined, bruto: p.gross ?? undefined }));
  const cap = capacity.data;

  return (
    <div>
      <PageHeader
        title="Pronóstico y personal"
        subtitle={`Baselines validados fuera de muestra sobre conversaciones reales, en hora local (${d?.timezone ?? '—'}). Motor ${d?.engineVersion ?? ''}.`}
      />
      {error && <ErrorBanner message={error} />}

      {canManage && (
        <div className="mb-6 flex flex-wrap items-end gap-3 rounded-xl border border-slate-200 bg-white p-4 text-sm">
          <button type="button" disabled={busy} onClick={() => rebuild.mutate()}
            className="rounded-lg border border-slate-300 px-3 py-1.5 font-medium hover:bg-slate-50 disabled:opacity-50">
            Reconstruir dataset (30 min)
          </button>
          <label className="flex flex-col text-xs text-slate-600">
            Canal
            <select value={channelType} onChange={(e) => setChannelType(e.target.value as (typeof CHANNELS)[number])}
              className="mt-1 rounded-lg border border-slate-300 px-2 py-1.5 text-sm">
              {CHANNELS.map((c) => <option key={c} value={c}>{humanize(c)}</option>)}
            </select>
          </label>
          <button type="button" disabled={busy} onClick={() => backtest.mutate()}
            className="rounded-lg border border-indigo-300 bg-indigo-50 px-3 py-1.5 font-medium text-indigo-800 hover:bg-indigo-100 disabled:opacity-50">
            Ejecutar backtest
          </button>
          <button type="button" disabled={busy} onClick={() => forecast.mutate()}
            className="rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-1.5 font-medium text-emerald-800 hover:bg-emerald-100 disabled:opacity-50">
            Pronosticar 7 días
          </button>
        </div>
      )}

      {lastForecast?.status === 'INSUFFICIENT_HISTORY' && (
        <NoticeBanner title="Histórico insuficiente: no se generó pronóstico">
          {String(lastForecast.insufficiency?.usableDays ?? lastForecast.insufficiency?.availableDays ?? 0)} días útiles de{' '}
          {String(lastForecast.insufficiency?.requiredDays ?? '—')} requeridos.
        </NoticeBanner>
      )}
      {chart.length > 0 && (
        <div className="mb-6 rounded-xl border border-slate-200 bg-white p-5">
          <h2 className="mb-4 text-base font-bold text-slate-900">Pronóstico con intervalo P10–P90 (<Code value={lastForecast?.model} />)</h2>
          <div className="h-72 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={chart}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis dataKey="hora" tick={{ fontSize: 10 }} minTickGap={40} />
                <YAxis tick={{ fontSize: 11 }} />
                <Tooltip />
                <Legend />
                <Line type="monotone" dataKey="pronostico" name="Pronóstico" stroke="#4f46e5" strokeWidth={2} dot={false} />
                <Line type="monotone" dataKey="p10" name="P10" stroke="#94a3b8" strokeDasharray="4 4" dot={false} />
                <Line type="monotone" dataKey="p90" name="P90" stroke="#94a3b8" strokeDasharray="4 4" dot={false} />
                <Line type="stepAfter" dataKey="neto" name="Asesores netos" stroke="#10b981" dot={false} />
                <Line type="stepAfter" dataKey="bruto" name="Asesores brutos" stroke="#f59e0b" dot={false} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}

      <Section title="Dataset operativo (derivado de conversaciones)">
        {(d?.dataset ?? []).length === 0 ? <Empty text="Aún no hay dataset. Reconstrúyalo desde las conversaciones." /> : (
          <Table head={['Tipo de trabajo', 'Canal', 'Cola', 'Desde', 'Hasta', 'Días con volumen', 'Volumen']}
            rows={d!.dataset.map((r) => [<Code value={r.work_type} />, <Code value={r.channel_type} />, r.queue_name ?? 'Todas', r.first_date, r.last_date, r.days_with_volume, r.total_volume])} />
        )}
      </Section>

      <Section title="Backtests fuera de muestra (último por segmento)">
        {(d?.backtests ?? []).length === 0 ? <Empty text="Sin backtests." /> : d!.backtests.map((b) => (
          <div key={b.id} className="border-b border-slate-100 p-4 last:border-0">
            <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
              <span className="font-semibold text-slate-900"><Code value={b.channel_type} /> · <Code value={b.work_type} /> · {b.interval_minutes} min</span>
              <StatusBadge status={b.status} />
              {b.threshold_check && <StatusBadge status={b.threshold_check.status} />}
              <span className="text-slate-500">Referencia: <Code value={b.reference_model} /> · mejor: <Code value={b.best_model} />
                {b.best_beats_reference === false && ' (no supera a la referencia)'}</span>
            </div>
            {b.status === 'INSUFFICIENT_HISTORY' ? (
              <p className="text-xs text-amber-700">Histórico insuficiente: {b.insufficiency?.usableDays ?? b.insufficiency?.availableDays ?? 0} días útiles
                de {b.insufficiency?.requiredDays ?? '—'} requeridos.</p>
            ) : (
              <Table head={['Modelo', 'WAPE', 'MASE', 'Sesgo', 'MAE', 'Cobertura P10–P90']}
                rows={(b.results ?? []).map((r) => [<Code value={r.model} />, fmt(r.metrics.wape), fmt(r.metrics.mase), fmt(r.metrics.bias), fmt(r.metrics.mae), fmt(r.metrics.intervalCoverage, 2)])} />
            )}
          </div>
        ))}
      </Section>

      <Section title="Pronósticos (último por segmento)">
        {(d?.forecasts ?? []).length === 0 ? <Empty text="Sin pronósticos." /> : (
          <Table head={['Canal', 'Estado', 'Modelo', 'Horizonte', 'AHT confiable', 'Shrinkage']}
            rows={d!.forecasts.map((f) => [<Code value={f.channel_type} />, <Code value={f.status} />, <Code value={f.selection?.model} />,
              `${f.horizon_start?.slice(0, 10)} → ${f.horizon_end?.slice(0, 10)}`,
              f.capacity?.aht ? (f.capacity.aht.reliable ? 'Sí' : 'No') : '—', <Code value={f.capacity?.shrinkage?.status} />])} />
        )}
      </Section>

      {lastForecast?.capacity && (
        <p className="-mt-4 mb-6 text-xs text-slate-600">
          Dotación: <StatusBadge status={lastForecast.capacity.staffing.status} /> {lastForecast.capacity.staffing.method && <Code value={lastForecast.capacity.staffing.method} />}
          {lastForecast.capacity.staffing.reason && ` — ${humanize(lastForecast.capacity.staffing.reason)}`} · Shrinkage: <Code value={lastForecast.capacity.shrinkage.status} />
          {lastForecast.capacity.shrinkage.pct !== undefined && ` (${lastForecast.capacity.shrinkage.pct} %)`}
        </p>
      )}

      <Section title={`Capacidad medida — ${humanize(channelType)} (últimos 28 días)`}>
        {!cap ? <Empty text="Sin datos de capacidad." /> : (
          <>
            <Table head={['Variable', 'Valor', 'Muestra', 'Mínimo', 'Confiable']}
              rows={[
                ['Tiempo de atención (s)', fmt(cap.handleTime.valueSec, 0), `${cap.handleTime.sample} atenciones`, cap.handleTime.minSample, cap.handleTime.reliable ? 'Sí' : 'No'],
                ['Concurrencia', fmt(cap.concurrency.value, 2), `${cap.concurrency.busyHours} h atendiendo`, `${cap.concurrency.minBusyHours} h`, cap.concurrency.reliable ? 'Sí' : 'No'],
                ['Shrinkage interno (%)', fmt(cap.shrinkage.pct, 2), `${cap.shrinkage.loggedHours} h conectadas`, `${cap.shrinkage.minLoggedHours} h`, cap.shrinkage.reliable ? 'Sí' : 'No'],
                ['Objetivo de servicio', cap.serviceLevelTarget ? `${Math.round(Number(cap.serviceLevelTarget.target_pct) * 100)} % en ${cap.serviceLevelTarget.threshold_sec} s` : 'Sin declarar', '—', '—', '—'],
              ]} />
            <p className="px-4 py-2 text-[11px] text-slate-500">{cap.shrinkage.scope} Sin muestra suficiente la variable no se usa en el pronóstico.</p>
          </>
        )}
        {canManage && (
          <div className="flex flex-wrap items-end gap-2 border-t border-slate-100 p-4 text-xs">
            <span className="font-semibold text-slate-700">Declarar objetivo para {humanize(channelType)}:</span>
            <input placeholder="% (ej. 80)" value={sl.targetPct} onChange={(e) => setSl({ ...sl, targetPct: e.target.value })}
              className="w-24 rounded-lg border border-slate-300 px-2 py-1" />
            <input placeholder="segundos (ej. 20)" value={sl.thresholdSec} onChange={(e) => setSl({ ...sl, thresholdSec: e.target.value })}
              className="w-32 rounded-lg border border-slate-300 px-2 py-1" />
            <input placeholder="Justificación (mín. 10 caracteres)" value={sl.rationale} onChange={(e) => setSl({ ...sl, rationale: e.target.value })}
              className="w-72 rounded-lg border border-slate-300 px-2 py-1" />
            <button type="button" disabled={declareSl.isPending} onClick={() => declareSl.mutate()}
              className="rounded-lg border border-indigo-300 bg-indigo-50 px-3 py-1 font-medium text-indigo-800 hover:bg-indigo-100 disabled:opacity-50">
              Declarar
            </button>
          </div>
        )}
      </Section>

      <Section title="Objetivos de nivel de servicio declarados">
        {(d?.serviceLevelTargets ?? []).length === 0 ? <Empty text="Sin objetivos: Erlang C no se calcula." /> : (
          <Table head={['Canal', 'Cola', 'Objetivo', 'Justificación', 'Declarado por']}
            rows={d!.serviceLevelTargets.map((x) => [<Code value={x.channel_type} />, x.queue_name ?? 'Todas', `${Math.round(Number(x.target_pct) * 100)} % en ${x.threshold_sec} s`,
              x.rationale, x.declared_by_name ?? '—'])} />
        )}
      </Section>

      <Section title="Umbrales de aceptación declarados por WFM">
        {(d?.thresholds ?? []).length === 0 ? <Empty text="Sin umbrales aprobados: los backtests aparecen como «Sin umbral aprobado»." /> : (
          <Table head={['Métrica', 'Valor', 'Tipo de trabajo', 'Justificación', 'Declarado por']}
            rows={d!.thresholds.map((t) => [<Code value={t.metric} />, t.value, t.work_type ? <Code value={t.work_type} /> : 'Todos', t.rationale, t.declared_by_name ?? '—'])} />
        )}
      </Section>

      <Section title="Demostración (seed, no operativo)">
        <p className="px-4 pt-3 text-xs text-amber-700">{d?.demo.notice}</p>
        <Table head={['Modelo', 'Algoritmo', 'Canal', 'WAPE', 'Sesgo', 'MAE']}
          rows={(d?.demo.accuracy ?? []).map((a) => [a.forecast_model_code, <Code value={a.algorithm_family} />, <Code value={a.channel_type} />, a.wape, a.bias, a.mae])} />
      </Section>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <ScrollArea label={title} className="mb-6 overflow-x-auto rounded-xl border border-slate-200 bg-white">
      <div className="border-b border-slate-200 px-4 py-3 font-bold text-slate-900">{title}</div>
      {children}
    </ScrollArea>
  );
}

function Empty({ text }: { text: string }) {
  return <p className="p-4 text-xs text-slate-500">{text}</p>;
}

function Table({ head, rows }: { head: string[]; rows: Array<Array<React.ReactNode>> }) {
  return (
    <table className="min-w-full divide-y divide-slate-200 text-xs">
      <thead className="bg-slate-50 text-left font-semibold uppercase text-slate-500">
        <tr>{head.map((h) => <th key={h} className="px-3 py-2">{h}</th>)}</tr>
      </thead>
      <tbody className="divide-y divide-slate-100">
        {rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j} className="px-3 py-2 font-mono">{c}</td>)}</tr>)}
      </tbody>
    </table>
  );
}
