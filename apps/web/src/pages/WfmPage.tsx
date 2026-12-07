import React from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { apiFetch } from '../api/client';
import { LoadingState, PageHeader } from '../components/UiPrimitives';

export function WfmPage() {
  const wfmQuery = useQuery({
    queryKey: ['wfm-forecast'],
    queryFn: () =>
      apiFetch<{
        accuracy: Array<{
          forecast_model_code: string;
          algorithm_family: string;
          is_baseline: boolean;
          channel_type: string;
          wape: string;
          bias: string;
          mae: string;
          p10_p90_interval_coverage_rate: string | null;
        }>;
        series: Array<{
          interval_start: string;
          predicted_volume: string;
          actual_volume: number | null;
          lower_bound_p10: string;
          upper_bound_p90: string;
          model_code: string;
        }>;
        scenarios: Array<{
          id: string;
          scenario_name: string;
          target_sla_pct: string;
          bot_containment_pct: string;
          simulated_headcount: string;
          simulated_cost_usd: string;
        }>;
      }>('/api/v1/wfm/forecast'),
  });

  if (wfmQuery.isLoading) return <LoadingState />;

  const chartData = (wfmQuery.data?.series ?? []).map((p) => ({
    hora: new Date(p.interval_start).toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' }),
    predicho: Number(p.predicted_volume),
    real: p.actual_volume ?? undefined,
    p10: Number(p.lower_bound_p10),
    p90: Number(p.upper_bound_p90),
  }));

  return (
    <div>
      <PageHeader
        title="Pronóstico y personal"
        subtitle="Cuántas conversaciones se esperan cada 30 minutos, qué tan acertado fue el pronóstico y cuántas personas se necesitan"
      />

      <div className="mb-6 rounded-xl border border-slate-200 bg-white p-5">
        <h2 className="mb-4 text-base font-bold text-slate-900">Demanda esperada vs real (cada 30 minutos)</h2>
        <div className="h-72 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={chartData}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
              <XAxis dataKey="hora" tick={{ fontSize: 11 }} />
              <YAxis tick={{ fontSize: 11 }} />
              <Tooltip />
              <Legend />
              <Line type="monotone" dataKey="predicho" name="Pronóstico" stroke="#4f46e5" strokeWidth={2} />
              <Line type="monotone" dataKey="real" name="Real" stroke="#10b981" strokeWidth={2} />
              <Line type="monotone" dataKey="p90" name="Banda P90" stroke="#94a3b8" strokeDasharray="4 4" dot={false} />
            </LineChart>
          </ResponsiveContainer>
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <div className="border-b border-slate-200 px-4 py-3 font-bold text-slate-900">Qué tan acertado es cada modelo (menor error = mejor)</div>
          <table className="min-w-full divide-y divide-slate-200 text-xs">
            <thead className="bg-slate-50 text-left font-semibold uppercase text-slate-500">
              <tr>
                <th className="px-3 py-2">Modelo</th>
                <th className="px-3 py-2">Algoritmo</th>
                <th className="px-3 py-2">Error porcentual (WAPE)</th>
                <th className="px-3 py-2">Tendencia (sobre/sub)</th>
                <th className="px-3 py-2">Error promedio</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {(wfmQuery.data?.accuracy ?? []).map((a, idx) => (
                <tr key={idx}>
                  <td className="px-3 py-2 font-mono font-semibold text-indigo-700">
                    {a.forecast_model_code} {a.is_baseline && '(Baseline)'}
                  </td>
                  <td className="px-3 py-2">{a.algorithm_family}</td>
                  <td className="px-3 py-2 font-mono font-bold text-emerald-700">{a.wape}</td>
                  <td className="px-3 py-2 font-mono">{a.bias}</td>
                  <td className="px-3 py-2 font-mono">{a.mae}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <div className="border-b border-slate-200 px-4 py-3 font-bold text-slate-900">Escenarios de Dotación Simulados</div>
          <table className="min-w-full divide-y divide-slate-200 text-xs">
            <thead className="bg-slate-50 text-left font-semibold uppercase text-slate-500">
              <tr>
                <th className="px-3 py-2">Escenario</th>
                <th className="px-3 py-2">Resuelto por asistente</th>
                <th className="px-3 py-2">Personas necesarias</th>
                <th className="px-3 py-2">Costo estimado</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {(wfmQuery.data?.scenarios ?? []).map((sc) => (
                <tr key={sc.id}>
                  <td className="px-3 py-2 font-medium text-slate-900">{sc.scenario_name}</td>
                  <td className="px-3 py-2 font-mono">{sc.bot_containment_pct}%</td>
                  <td className="px-3 py-2 font-mono">{sc.simulated_headcount}</td>
                  <td className="px-3 py-2 font-mono">${sc.simulated_cost_usd}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
