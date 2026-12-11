import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, PlugZap, Power, Route } from 'lucide-react';
import { apiFetch, can } from '../api/client';
import { ErrorBanner, LoadingState, NoticeBanner, PageHeader, StatusBadge, SuccessBanner } from '../components/UiPrimitives';
import { useAuth } from '../context/AuthContext';
import { explainRoutingReason, humanize, translate } from '../i18n/labels';
import { ScrollArea } from '../components/ScrollArea';

interface ChannelAccount {
  id: string;
  channel_type: string;
  provider: string;
  account_name: string;
  address_identifier: string | null;
  status: string;
  webhookSecretConfigured: boolean;
  last_event_at: string | null;
  failed_events: number;
}

interface ChannelTest {
  checks: Array<{ check: string; ok: boolean }>;
  configurationOk: boolean;
  providerConnectivityNote: string;
}

interface AiOverview {
  engineMode: string;
  agents: Array<{ id: string; code: string; name: string; agent_type: string; channel_type: string | null; max_automation_level: string; is_active: boolean; kill_switch_engaged: boolean }>;
  routingDecisions: Array<{ id: string; decided_at: string; selected_queue_name: string | null; selected_agent_name: string | null; reason_codes: string[]; fallback_used: boolean; is_shadow_evaluation: boolean }>;
}

export function AdminChannelsPage() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, ChannelTest>>({});

  const channelsQuery = useQuery({
    queryKey: ['channel-accounts'],
    enabled: can(user, 'channel.accounts.manage'),
    queryFn: () => apiFetch<{ items: ChannelAccount[] }>('/api/v1/channel-accounts'),
  });
  const aiQuery = useQuery({
    queryKey: ['ai-agents'],
    enabled: can(user, 'ai.policies.manage', 'conversation.monitor'),
    queryFn: () => apiFetch<AiOverview>('/api/v1/ai/agents'),
  });

  const testMutation = useMutation({
    mutationFn: (id: string) => apiFetch<ChannelTest>(`/api/v1/channel-accounts/${id}/test`, { method: 'POST' }),
    onSuccess: (data, id) => {
      setTests((t) => ({ ...t, [id]: data }));
      setError(null);
    },
    onError: (e: Error) => setError(e.message),
  });

  const killMutation = useMutation({
    mutationFn: ({ id, engaged }: { id: string; engaged: boolean }) => {
      const reason = window.prompt(
        engaged ? '¿Por qué detienes este asistente? (queda en la auditoría)' : '¿Por qué lo reactivas? (queda en la auditoría)',
      );
      if (!reason || reason.trim().length < 5) throw new Error('Debes indicar un motivo de al menos 5 caracteres.');
      return apiFetch(`/api/v1/admin/ai-agents/${id}/kill-switch`, { method: 'POST', body: JSON.stringify({ engaged, reason }) });
    },
    onSuccess: (_d, v) => {
      setError(null);
      setMessage(v.engaged ? 'Asistente detenido: sus conversaciones pasarán a personas.' : 'Asistente reactivado.');
      void qc.invalidateQueries({ queryKey: ['ai-agents'] });
    },
    onError: (e: Error) => setError(e.message),
  });

  return (
    <div>
      <PageHeader
        title="Canales y asistente virtual"
        subtitle="Estado de las conexiones con WhatsApp, teléfono, correo y chat; control del asistente virtual y del reparto de conversaciones"
      />
      {error && <ErrorBanner message={error} />}
      {message && <SuccessBanner message={message} />}

      {can(user, 'channel.accounts.manage') && (
        <section className="mb-6 rounded-xl border border-slate-200 bg-white p-4">
          <h2 className="mb-1 flex items-center gap-2 text-base font-bold text-slate-900">
            <PlugZap className="h-4 w-4 text-indigo-600" aria-hidden="true" /> Canales conectados
          </h2>
          <p className="mb-3 text-xs text-slate-500">
            Los mensajes entran por una dirección segura con firma digital. La conexión real con cada proveedor (Meta, central telefónica, correo) se activa cuando se contrate y configure.
          </p>
          {channelsQuery.isLoading ? (
            <LoadingState />
          ) : channelsQuery.isError ? (
            <ErrorBanner message={(channelsQuery.error as Error).message} />
          ) : (
            <ScrollArea label="Cuentas de canal" className="overflow-x-auto">
              <table className="w-full min-w-[720px] text-left text-sm">
                <thead className="bg-slate-50 text-xs uppercase text-slate-500">
                  <tr>
                    <th className="px-3 py-2">Canal</th>
                    <th className="px-3 py-2">Nombre</th>
                    <th className="px-3 py-2">Estado</th>
                    <th className="px-3 py-2">Firma configurada</th>
                    <th className="px-3 py-2">Último mensaje</th>
                    <th className="px-3 py-2">Con error</th>
                    <th className="px-3 py-2">Revisión</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(channelsQuery.data?.items ?? []).map((c) => (
                    <React.Fragment key={c.id}>
                      <tr>
                        <td className="px-3 py-2">{humanize(c.channel_type)}</td>
                        <td className="px-3 py-2">
                          <p className="font-medium text-slate-900">{c.account_name}</p>
                          <p className="text-xs text-slate-500" title={c.provider}>{translate(c.provider) ?? c.provider}</p>
                        </td>
                        <td className="px-3 py-2"><StatusBadge status={c.status} /></td>
                        <td className="px-3 py-2">{c.webhookSecretConfigured ? 'Sí' : <span className="text-amber-700">No — no recibirá mensajes</span>}</td>
                        <td className="px-3 py-2 text-xs">{c.last_event_at ? new Date(c.last_event_at).toLocaleString() : 'Nunca'}</td>
                        <td className="px-3 py-2">{c.failed_events}</td>
                        <td className="px-3 py-2">
                          <button type="button" onClick={() => testMutation.mutate(c.id)} className="rounded border border-slate-300 px-2 py-1 text-xs hover:bg-slate-50">
                            Revisar configuración
                          </button>
                        </td>
                      </tr>
                      {tests[c.id] && (
                        <tr>
                          <td colSpan={7} className="bg-slate-50 px-3 py-2 text-xs text-slate-700">
                            {tests[c.id].checks.map((ch) => (
                              <span key={ch.check} className="mr-3">{ch.ok ? '✔' : '✖'} {ch.check}</span>
                            ))}
                            <p className="mt-1 text-slate-500">{tests[c.id].providerConnectivityNote}</p>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </ScrollArea>
          )}
        </section>
      )}

      {can(user, 'ai.policies.manage', 'conversation.monitor') && (
        <section className="mb-6 rounded-xl border border-slate-200 bg-white p-4">
          <h2 className="mb-1 flex items-center gap-2 text-base font-bold text-slate-900">
            <Bot className="h-4 w-4 text-indigo-600" aria-hidden="true" /> Asistentes virtuales
          </h2>
          <NoticeBanner title="Sin modelo de IA contratado">
            El asistente funciona con reglas y respuestas tomadas literalmente de documentos publicados. Para respuestas
            redactadas por IA se debe elegir proveedor, región y condiciones de privacidad.
          </NoticeBanner>
          {aiQuery.isLoading ? (
            <LoadingState />
          ) : (
            <ul className="divide-y divide-slate-100">
              {(aiQuery.data?.agents ?? []).map((a) => (
                <li key={a.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                  <div>
                    <p className="text-sm font-medium text-slate-900">{a.name}</p>
                    <p className="text-xs text-slate-500">
                      {a.channel_type ? humanize(a.channel_type) : 'Todos los canales'} · Máximo permitido: {humanize(a.max_automation_level)}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    {a.kill_switch_engaged ? <StatusBadge status="SUSPENDED" /> : a.is_active ? <StatusBadge status="ACTIVE" /> : <StatusBadge status="PENDING" />}
                    {can(user, 'ai.policies.manage') && (
                      <button
                        type="button"
                        onClick={() => killMutation.mutate({ id: a.id, engaged: !a.kill_switch_engaged })}
                        className={`inline-flex items-center gap-1 rounded px-2 py-1 text-xs font-semibold ${a.kill_switch_engaged ? 'border border-emerald-300 bg-emerald-50 text-emerald-800' : 'border border-rose-300 bg-rose-50 text-rose-800'}`}
                      >
                        <Power className="h-3 w-3" aria-hidden="true" /> {a.kill_switch_engaged ? 'Reactivar' : 'Detener de inmediato'}
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {aiQuery.data && (
        <section className="rounded-xl border border-slate-200 bg-white p-4">
          <h2 className="mb-1 flex items-center gap-2 text-base font-bold text-slate-900">
            <Route className="h-4 w-4 text-indigo-600" aria-hidden="true" /> Últimas asignaciones automáticas
          </h2>
          <p className="mb-3 text-xs text-slate-500">
            Cada asignación respeta reglas obligatorias (disponibilidad, carga y habilidades de la cola) y explica su motivo.
          </p>
          <ul className="space-y-1.5 text-xs">
            {aiQuery.data.routingDecisions.map((r) => (
              <li key={r.id} className="rounded border border-slate-100 p-2">
                <span className="font-medium">{new Date(r.decided_at).toLocaleString()}</span> · {r.selected_queue_name ?? 'sin cola'} →{' '}
                {r.selected_agent_name ?? 'quedó en cola'}
                {r.is_shadow_evaluation && <span className="ml-1 text-slate-500">(simulación)</span>}
                <span className="block text-slate-500">{(r.reason_codes ?? []).map(explainRoutingReason).join(' · ')}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
