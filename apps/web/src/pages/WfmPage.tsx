import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { apiFetch, can } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { ErrorBanner, LoadingState, NoticeBanner, PageHeader, StatusBadge } from '../components/UiPrimitives';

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
  demo: { notice: string; accuracy: Array<{ forecast_model_code: string; algorithm_family: string; channel_type: string; wape: string; bias: string; mae: string }>;
    scenarios: Array<{ id: string; scenario_name: string; simulated_headcount: string; simulated_cost_usd: string }> };
};
type ForecastResult = {
  id: string; status: string; model?: string;
  points?: Array<{ local: string; predicted: number; lower: number; upper: number; net: number | null }>;
  insufficiency?: Record<string, unknown>;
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

  if (overview.isLoading) return <LoadingState />;
  const d = overview.data;
  const busy = rebuild.isPending || backtest.isPending || forecast.isPending;
  const chart = (lastForecast?.points ?? []).map((p) => ({ hora: p.local.slice(5, 16), pronostico: p.predicted, p10: p.lower, p90: p.upper }));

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
              {CHANNELS.map((c) => <option key={c} value={c}>{c}</option>)}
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
          <span className="font-mono text-xs">{JSON.stringify(lastForecast.insufficiency)}</span>
        </NoticeBanner>
      )}
      {chart.length > 0 && (
        <div className="mb-6 rounded-xl border border-slate-200 bg-white p-5">
          <h2 className="mb-4 text-base font-bold text-slate-900">Pronóstico con intervalo P10–P90 ({lastForecast?.model})</h2>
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
              </LineChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}

      <Section title="Dataset operativo (derivado de conversaciones)">
        {(d?.dataset ?? []).length === 0 ? <Empty text="Aún no hay dataset. Reconstrúyalo desde las conversaciones." /> : (
          <Table head={['Tipo de trabajo', 'Canal', 'Cola', 'Desde', 'Hasta', 'Días con volumen', 'Volumen']}
            rows={d!.dataset.map((r) => [r.work_type, r.channel_type, r.queue_name ?? 'Todas', r.first_date, r.last_date, r.days_with_volume, r.total_volume])} />
        )}
      </Section>

      <Section title="Backtests fuera de muestra (último por segmento)">
        {(d?.backtests ?? []).length === 0 ? <Empty text="Sin backtests." /> : d!.backtests.map((b) => (
          <div key={b.id} className="border-b border-slate-100 p-4 last:border-0">
            <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
              <span className="font-semibold text-slate-900">{b.channel_type} · {b.work_type} · {b.interval_minutes} min</span>
              <StatusBadge status={b.status} />
              {b.threshold_check && <StatusBadge status={b.threshold_check.status} />}
              <span className="text-slate-500">Referencia {b.reference_model ?? '—'} · mejor {b.best_model ?? '—'}
                {b.best_beats_reference === false && ' (no supera a la referencia)'}</span>
            </div>
            {b.status === 'INSUFFICIENT_HISTORY' ? (
              <p className="text-xs text-amber-700">Histórico insuficiente: {b.insufficiency?.usableDays ?? b.insufficiency?.availableDays ?? 0} días útiles
                de {b.insufficiency?.requiredDays ?? '—'} requeridos.</p>
            ) : (
              <Table head={['Modelo', 'WAPE', 'MASE', 'Sesgo', 'MAE', 'Cobertura P10–P90']}
                rows={(b.results ?? []).map((r) => [r.model, fmt(r.metrics.wape), fmt(r.metrics.mase), fmt(r.metrics.bias), fmt(r.metrics.mae), fmt(r.metrics.intervalCoverage, 2)])} />
            )}
          </div>
        ))}
      </Section>

      <Section title="Pronósticos (último por segmento)">
        {(d?.forecasts ?? []).length === 0 ? <Empty text="Sin pronósticos." /> : (
          <Table head={['Canal', 'Estado', 'Modelo', 'Horizonte', 'AHT confiable', 'Shrinkage']}
            rows={d!.forecasts.map((f) => [f.channel_type, f.status, f.selection?.model ?? '—',
              `${f.horizon_start?.slice(0, 10)} → ${f.horizon_end?.slice(0, 10)}`,
              f.capacity?.aht ? (f.capacity.aht.reliable ? 'Sí' : 'No') : '—', f.capacity?.shrinkage?.status ?? '—'])} />
        )}
      </Section>

      <Section title="Umbrales de aceptación declarados por WFM">
        {(d?.thresholds ?? []).length === 0 ? <Empty text="Sin umbrales aprobados: los backtests se reportan como SIN_UMBRAL_APROBADO." /> : (
          <Table head={['Métrica', 'Valor', 'Tipo de trabajo', 'Justificación', 'Declarado por']}
            rows={d!.thresholds.map((t) => [t.metric, t.value, t.work_type ?? 'Todos', t.rationale, t.declared_by_name ?? '—'])} />
        )}
      </Section>

      <Section title="Demostración (seed, no operativo)">
        <p className="px-4 pt-3 text-xs text-amber-700">{d?.demo.notice}</p>
        <Table head={['Modelo', 'Algoritmo', 'Canal', 'WAPE', 'Sesgo', 'MAE']}
          rows={(d?.demo.accuracy ?? []).map((a) => [a.forecast_model_code, a.algorithm_family, a.channel_type, a.wape, a.bias, a.mae])} />
      </Section>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mb-6 overflow-x-auto rounded-xl border border-slate-200 bg-white">
      <div className="border-b border-slate-200 px-4 py-3 font-bold text-slate-900">{title}</div>
      {children}
    </div>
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
