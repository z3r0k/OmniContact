import React from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { apiFetch } from '../api/client';
import { KpiCard, LoadingState, PageHeader } from '../components/UiPrimitives';
import { humanize } from '../i18n/labels';

export function AnalyticsPage() {
  const overviewQuery = useQuery({
    queryKey: ['metrics-overview'],
    queryFn: () =>
      apiFetch<{
        kpis: {
          totalConversations: number;
          resolvedConversations: number;
          abandonedConversations: number;
          botContainmentRate: number;
          aiTotalCostUsd: number;
        };
        byChannel: Array<{
          channel_type: string;
          offered_volume: number;
          handled_volume: number;
          abandoned_volume: number;
          avg_aht_sec: string | null;
          avg_fcr_rate: string | null;
        }>;
      }>('/api/v1/metrics/overview'),
  });

  const aiQuery = useQuery({
    queryKey: ['metrics-ai'],
    queryFn: () =>
      apiFetch<{
        items: Array<{
          agent_type: string;
          channel_type: string;
          intent: string;
          total_ai_interactions: string;
          citation_coverage_rate: string | null;
          groundedness_pass_rate: string | null;
          latency_p95_ms: string | null;
          total_cost_usd: string | null;
        }>;
      }>('/api/v1/metrics/ai'),
  });

  if (overviewQuery.isLoading || aiQuery.isLoading) return <LoadingState />;

  const kpis = overviewQuery.data?.kpis;
  const byChannel = overviewQuery.data?.byChannel ?? [];
  const aiItems = aiQuery.data?.items ?? [];

  return (
    <div>
      <PageHeader
        title="Indicadores"
        subtitle="Resultados de la operación. Asesores y asistente virtual se muestran por separado porque atienden casos de distinta complejidad."
      />

      <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard label="Conversaciones" value={kpis?.totalConversations ?? 0} accent="indigo" />
        <KpiCard label="Resueltas o cerradas" value={kpis?.resolvedConversations ?? 0} accent="emerald" />
        <KpiCard
          label="Resueltas solo por el asistente"
          value={`${((kpis?.botContainmentRate ?? 0) * 100).toFixed(1)}%`}
          hint="Sin handoff ni recontacto"
          accent="indigo"
        />
        <KpiCard
          label="Costo del asistente virtual"
          value={`$${(kpis?.aiTotalCostUsd ?? 0).toFixed(4)} USD`}
          accent="amber"
        />
      </div>

      <div className="mb-6 rounded-xl border border-slate-200 bg-white p-5">
        <h2 className="mb-4 text-base font-bold text-slate-900">Conversaciones recibidas vs atendidas por canal</h2>
        <div className="h-72 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={byChannel}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
              <XAxis dataKey="channel_type" tick={{ fontSize: 12 }} />
              <YAxis tick={{ fontSize: 12 }} />
              <Tooltip />
              <Legend />
              <Bar dataKey="offered_volume" name="Ofrecido" fill="#6366f1" radius={[4, 4, 0, 0]} />
              <Bar dataKey="handled_volume" name="Atendido" fill="#10b981" radius={[4, 4, 0, 0]} />
              <Bar dataKey="abandoned_volume" name="Abandonado" fill="#f43f5e" radius={[4, 4, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>

      <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
        <div className="border-b border-slate-200 px-4 py-3">
          <h2 className="text-base font-bold text-slate-900">Desempeño del asistente virtual (respuestas con fuente y respaldo documental)</h2>
        </div>
        <table className="min-w-full divide-y divide-slate-200 text-xs">
          <thead className="bg-slate-50 text-left font-semibold uppercase text-slate-500">
            <tr>
              <th className="px-4 py-2.5">Tipo de asistente</th>
              <th className="px-4 py-2.5">Canal</th>
              <th className="px-4 py-2.5">Intención</th>
              <th className="px-4 py-2.5">Interacciones</th>
              <th className="px-4 py-2.5">Respuestas con fuente</th>
              <th className="px-4 py-2.5">Respaldo documental</th>
              <th className="px-4 py-2.5">Tiempo de respuesta (95%)</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {aiItems.slice(0, 20).map((row, idx) => (
              <tr key={idx}>
                <td className="px-4 py-2.5">{humanize(row.agent_type)}</td>
                <td className="px-4 py-2.5">{humanize(row.channel_type)}</td>
                <td className="px-4 py-2.5 text-indigo-700">{humanize(row.intent)}</td>
                <td className="px-4 py-2.5 font-mono">{row.total_ai_interactions}</td>
                <td className="px-4 py-2.5 font-mono text-emerald-700">
                  {row.citation_coverage_rate ? `${(Number(row.citation_coverage_rate) * 100).toFixed(1)}%` : '—'}
                </td>
                <td className="px-4 py-2.5 font-mono">
                  {row.groundedness_pass_rate ? `${(Number(row.groundedness_pass_rate) * 100).toFixed(1)}%` : '—'}
                </td>
                <td className="px-4 py-2.5 font-mono">{row.latency_p95_ms ?? '—'} ms</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
