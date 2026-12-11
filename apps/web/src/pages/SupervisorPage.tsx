import React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BellRing, Check, Users } from 'lucide-react';
import { apiFetch } from '../api/client';
import { KpiCard, LoadingState, PageHeader, StatusBadge } from '../components/UiPrimitives';
import { ScrollArea } from '../components/ScrollArea';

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
    queryKey: ['alerts'],
    queryFn: () =>
      apiFetch<{
        items: Array<{
          id: string;
          alert_type: string;
          severity: string;
          status: string;
          priority: number | null;
          title: string;
          reason_summary: string;
          queue_name: string | null;
          owner_name: string | null;
          ack_due_at: string | null;
          ack_overdue: boolean;
          escalation_level: number;
          occurrence_count: number;
        }>;
        counts: Record<string, number>;
      }>('/api/v1/alerts?status=ACTIVE&limit=50'),
    refetchInterval: 30_000,
  });

  const sentimentQuery = useQuery({
    queryKey: ['sentiment-status'],
    queryFn: () =>
      apiFetch<{
        effectiveMode: 'ACTIVE' | 'SHADOW';
        detector: { version: string };
        last7Days: { analyzed: Array<{ mode: string; n: number }>; skipped: Array<{ reason: string; n: number }> };
        humanReview: { confirmed: number; falsePositive: number; operationalPrecision: number | null };
      }>('/api/v1/sentiment/status'),
  });

  const [alertError, setAlertError] = React.useState<string | null>(null);
  const alertAction = useMutation({
    mutationFn: ({ id, action, body }: { id: string; action: 'acknowledge' | 'start' | 'resolve' | 'dismiss'; body?: object }) =>
      apiFetch(`/api/v1/alerts/${id}/${action}`, { method: 'POST', body: JSON.stringify(body ?? {}) }),
    onSuccess: () => { setAlertError(null); void qc.invalidateQueries({ queryKey: ['alerts'] }); },
    onError: (e) => setAlertError(e instanceof Error ? e.message : 'Error inesperado'),
  });
  const close = (id: string, action: 'resolve' | 'dismiss') => {
    const outcome = action === 'resolve'
      ? (window.confirm('¿La alerta era pertinente? Aceptar = confirmada, Cancelar = no accionable') ? 'CONFIRMED' : 'NOT_ACTIONABLE')
      : (window.confirm('¿Fue un falso positivo? Aceptar = falso positivo, Cancelar = no accionable') ? 'FALSE_POSITIVE' : 'NOT_ACTIONABLE');
    const notes = window.prompt('Notas de cierre (mín. 5 caracteres)');
    if (notes && notes.trim().length >= 5) alertAction.mutate({ id, action, body: { notes: notes.trim(), reviewOutcome: outcome } });
  };

  if (wfQuery.isLoading || alertsQuery.isLoading) return <LoadingState />;

  const queues = wfQuery.data?.queues ?? [];
  const agents = wfQuery.data?.agents ?? [];
  const alerts = alertsQuery.data?.items ?? [];
  const sentiment = sentimentQuery.data;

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
          hint={`${alerts.filter((a) => a.ack_overdue).length} vencidas sin reconocer`}
          accent="rose"
        />
        <KpiCard
          label="Sentimiento"
          value={sentiment ? (sentiment.effectiveMode === 'ACTIVE' ? 'Activo' : 'En sombra') : '—'}
          hint={sentiment
            ? `${sentiment.last7Days.analyzed.reduce((n, x) => n + x.n, 0)} mensajes en 7 días · precisión revisada ${
                sentiment.humanReview.operationalPrecision === null ? 'sin datos' : `${Math.round(sentiment.humanReview.operationalPrecision * 100)} %`}`
            : 'Sin permiso o sin datos'}
          accent="amber"
        />
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        {/* Alertas tempranas */}
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <h2 className="mb-3 flex items-center gap-2 text-base font-bold text-slate-900">
            <BellRing className="h-4 w-4 text-rose-600" />
            Alertas activas (sentimiento, SLA y calidad)
          </h2>
          <ScrollArea label="Alertas activas" className="max-h-96 space-y-2.5 overflow-y-auto">
            {alertError && <p className="text-xs text-rose-700">{alertError}</p>}
            {alerts.length === 0 && <p className="text-xs text-slate-500">Sin alertas activas.</p>}
            {alerts.map((al) => (
              <div key={al.id} className={`rounded-xl border p-3 text-sm ${al.ack_overdue ? 'border-rose-300' : 'border-slate-200'}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-slate-900">{al.title}</span>
                  <div className="flex items-center gap-1.5">
                    <StatusBadge status={al.severity} />
                    <StatusBadge status={al.status} />
                  </div>
                </div>
                <p className="mt-1 text-xs text-slate-600">{al.reason_summary}</p>
                <p className="mt-1 text-[11px] text-slate-500">
                  {al.queue_name ?? 'Sin cola'} · {al.owner_name ? `responsable ${al.owner_name}` : 'sin responsable'}
                  {al.occurrence_count > 1 && ` · ${al.occurrence_count} ocurrencias`}
                  {al.escalation_level > 0 && ` · escalada nivel ${al.escalation_level}`}
                  {al.ack_overdue && ' · reconocimiento vencido'}
                </p>
                <div className="mt-2 flex flex-wrap gap-1.5 text-xs">
                  {al.status === 'OPEN' && (
                    <button type="button" onClick={() => alertAction.mutate({ id: al.id, action: 'acknowledge' })}
                      className="inline-flex items-center gap-1 rounded-lg border border-indigo-300 bg-indigo-50 px-2.5 py-1 font-medium text-indigo-800 hover:bg-indigo-100">
                      <Check className="h-3.5 w-3.5" /> Reconocer
                    </button>
                  )}
                  {al.status === 'ACKNOWLEDGED' && (
                    <button type="button" onClick={() => alertAction.mutate({ id: al.id, action: 'start' })}
                      className="rounded-lg border border-slate-300 px-2.5 py-1 font-medium hover:bg-slate-50">Atender</button>
                  )}
                  <button type="button" onClick={() => close(al.id, 'resolve')}
                    className="rounded-lg border border-emerald-300 bg-emerald-50 px-2.5 py-1 font-medium text-emerald-800 hover:bg-emerald-100">Resolver</button>
                  <button type="button" onClick={() => close(al.id, 'dismiss')}
                    className="rounded-lg border border-slate-300 px-2.5 py-1 font-medium hover:bg-slate-50">Descartar</button>
                </div>
              </div>
            ))}
          </ScrollArea>
          <p className="mt-3 text-[11px] text-slate-500">
            Las alertas de sentimiento son señales de apoyo (frustración, urgencia, riesgo de reclamo) sobre mensajes de clientes; no evalúan a asesores ni sustentan decisiones laborales.
          </p>
        </div>

        {/* Presencia y capacidad */}
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <h2 className="mb-3 flex items-center gap-2 text-base font-bold text-slate-900">
            <Users className="h-4 w-4 text-indigo-600" />
            Capacidad y Presencia de Agentes
          </h2>
          <ScrollArea label="Presencia de los asesores" className="max-h-96 overflow-y-auto">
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
          </ScrollArea>
        </div>
      </div>
    </div>
  );
}
