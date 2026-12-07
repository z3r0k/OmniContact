import React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BellRing, Check, Users } from 'lucide-react';
import { apiFetch } from '../api/client';
import { KpiCard, LoadingState, PageHeader, StatusBadge } from '../components/UiPrimitives';

export function SupervisorPage() {
  const qc = useQueryClient();

  const wfQuery = useQuery({
    queryKey: ['workforce-overview'],
    queryFn: () =>
      apiFetch<{
        queues: Array<{
          id: string;
          code: string;
          name: string;
          sla_target_sec: number;
          active_conversations: number;
          assigned_agents: number;
        }>;
        agents: Array<{
          user_id: string;
          full_name: string;
          presence_state: string;
          active_chat_count: number;
          active_voice_count: number;
          used_capacity_score: string;
          is_routable: boolean;
        }>;
      }>('/api/v1/workforce/overview'),
  });

  const alertsQuery = useQuery({
    queryKey: ['qa-alerts'],
    queryFn: () =>
      apiFetch<{
        items: Array<{
          id: string;
          alert_type: string;
          severity: string;
          status: string;
          title: string;
          reason_summary: string;
          queue_name: string | null;
        }>;
      }>('/api/v1/qa/alerts?limit=20'),
  });

  const ackMutation = useMutation({
    mutationFn: (alertId: string) =>
      apiFetch(`/api/v1/qa/alerts/${alertId}/acknowledge`, {
        method: 'POST',
        body: JSON.stringify({ actionTaken: 'RESOLVED', notes: 'Atendida desde Supervisor Console' }),
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['qa-alerts'] }),
  });

  if (wfQuery.isLoading || alertsQuery.isLoading) return <LoadingState />;

  const queues = wfQuery.data?.queues ?? [];
  const agents = wfQuery.data?.agents ?? [];
  const alerts = alertsQuery.data?.items ?? [];

  return (
    <div>
      <PageHeader
        title="Monitoreo en vivo"
        subtitle="Cómo están las colas, quién está disponible y qué conversaciones necesitan atención ahora"
      />

      <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard label="Colas activas" value={queues.length} accent="indigo" />
        <KpiCard
          label="Asesores que pueden recibir"
          value={agents.filter((a) => a.is_routable).length}
          hint={`de ${agents.length} monitoreados`}
          accent="emerald"
        />
        <KpiCard
          label="Alertas por atender"
          value={alerts.filter((a) => a.status === 'OPEN').length}
          accent="rose"
        />
        <KpiCard
          label="Alertas recientes"
          value={alerts.length}
          accent="amber"
        />
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        {/* Alertas tempranas */}
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <h2 className="mb-3 flex items-center gap-2 text-base font-bold text-slate-900">
            <BellRing className="h-4 w-4 text-rose-600" />
            Alertas de Sentimiento, SLA y Calidad
          </h2>
          <div className="max-h-96 space-y-2.5 overflow-y-auto">
            {alerts.map((al) => (
              <div key={al.id} className="rounded-xl border border-slate-200 p-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-slate-900">{al.title}</span>
                  <div className="flex items-center gap-1.5">
                    <StatusBadge status={al.severity} />
                    <StatusBadge status={al.status} />
                  </div>
                </div>
                <p className="mt-1 text-xs text-slate-600">{al.reason_summary}</p>
                {al.status !== 'RESOLVED' && (
                  <button
                    type="button"
                    onClick={() => ackMutation.mutate(al.id)}
                    className="mt-2 inline-flex items-center gap-1 rounded-lg border border-emerald-300 bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-800 hover:bg-emerald-100"
                  >
                    <Check className="h-3.5 w-3.5" /> Marcar atendida / resuelta
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>

        {/* Presencia y capacidad */}
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <h2 className="mb-3 flex items-center gap-2 text-base font-bold text-slate-900">
            <Users className="h-4 w-4 text-indigo-600" />
            Capacidad y Presencia de Agentes
          </h2>
          <div className="max-h-96 overflow-y-auto">
            <table className="min-w-full divide-y divide-slate-200 text-xs">
              <thead className="bg-slate-50 text-left font-semibold uppercase text-slate-500">
                <tr>
                  <th className="px-3 py-2">Asesor</th>
                  <th className="px-3 py-2">Estado</th>
                  <th className="px-3 py-2">Chats / Voz</th>
                  <th className="px-3 py-2">Carga</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {agents.map((ag) => (
                  <tr key={ag.user_id}>
                    <td className="px-3 py-2 font-medium text-slate-900">{ag.full_name}</td>
                    <td className="px-3 py-2">
                      <StatusBadge status={ag.presence_state} />
                    </td>
                    <td className="px-3 py-2 font-mono">
                      {ag.active_chat_count}C / {ag.active_voice_count}V
                    </td>
                    <td className="px-3 py-2 font-mono">{Math.round(Number(ag.used_capacity_score) * 100)}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
