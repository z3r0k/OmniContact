import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Plus } from 'lucide-react';
import { apiFetch } from '../api/client';
import { ErrorBanner, LoadingState, PageHeader, StatusBadge } from '../components/UiPrimitives';
import { humanize, legible } from '../i18n/labels';
import { CaseResponses } from './coordination/CaseResponses';
import { ScrollArea } from '../components/ScrollArea';

export function CoordinationPage() {
  const qc = useQueryClient();
  const [tab, setTab] = useState<'cases' | 'work-items'>('cases');
  const [showNew, setShowNew] = useState(false);
  const [responding, setResponding] = useState<{ id: string; number: string; subject: string; contact: string } | null>(null);
  const [subject, setSubject] = useState('');
  const [description, setDescription] = useState('');
  const [pqrsType, setPqrsType] = useState<'PETITION' | 'COMPLAINT' | 'CLAIM' | 'SUGGESTION'>('CLAIM');
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const casesQuery = useQuery({
    queryKey: ['pqrs-cases'],
    queryFn: () =>
      apiFetch<{
        items: Array<{
          case_id: string;
          case_number: string;
          pqrs_type: string;
          category_name: string;
          subject: string;
          contact_name: string;
          priority: string;
          status: string;
          sla_health_status: string;
          open_work_items: number;
          due_at: string | null;
          jurisdiction: string;
          sla_calc_mode: string | null;
          sla_policy_version: number | null;
          sla_policy_status: string | null;
          sla_calendar_status: string | null;
          sla_timezone: string | null;
          sla_remaining_minutes: string | null;
          sla_consumed_pct: string | null;
          sla_paused: boolean | null;
          escalation_level: number;
          response_state: string | null;
        }>;
        total: number;
      }>('/api/v1/cases?limit=40'),
  });

  const workItemsQuery = useQuery({
    queryKey: ['work-items'],
    queryFn: () =>
      apiFetch<{
        items: Array<{
          id: string;
          title: string;
          process_area: string;
          priority: string;
          is_blocking_closure: boolean;
          status: string;
          case_number: string | null;
          region_code: string | null;
          root_cause_cluster: string | null;
          coordinator_name: string | null;
          case_sla_state: string | null;
          case_sla_consumed_pct: string | null;
          last_decision_type: string | null;
        }>;
        total: number;
      }>('/api/v1/work-items?limit=40'),
  });

  const contactsQuery = useQuery({
    queryKey: ['contacts-for-pqrs'],
    queryFn: () => apiFetch<{ items: Array<{ contact_id: string; full_name: string }> }>('/api/v1/contacts?limit=10'),
  });

  const createCaseMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ case_number: string }>('/api/v1/cases', {
        method: 'POST',
        body: JSON.stringify({
          contactId: contactsQuery.data?.items[0]?.contact_id,
          pqrsType,
          priority: 'HIGH',
          subject,
          description,
        }),
      }),
    onSuccess: (created) => {
      setShowNew(false);
      setSubject('');
      setDescription('');
      setError(null);
      setFeedback(`Caso PQRS radicado automáticamente: ${created.case_number} (SLA e historial generados por PostgreSQL).`);
      void qc.invalidateQueries({ queryKey: ['pqrs-cases'] });
    },
    onError: (err: Error) => setError(err.message),
  });

  const decideWorkItemMutation = useMutation({
    mutationFn: (id: string) =>
      apiFetch(`/api/v1/work-items/${id}/decision`, {
        method: 'POST',
        body: JSON.stringify({
          decisionType: 'APPROVED',
          decisionSummary: 'Aprobado y gestionado por coordinador desde Panel de Coordinación',
          newStatus: 'RESOLVED',
        }),
      }),
    onSuccess: () => {
      setError(null);
      setFeedback('Decisión de coordinador registrada y work item resuelto.');
      void qc.invalidateQueries({ queryKey: ['work-items'] });
      void qc.invalidateQueries({ queryKey: ['pqrs-cases'] });
    },
    onError: (err: Error) => setError(err.message),
  });

  return (
    <div>
      <PageHeader
        title="Solicitudes y seguimiento"
        subtitle="Peticiones, quejas, reclamos y sugerencias con su número de radicado y plazo, más las tareas de seguimiento entre áreas"
        actions={
          <button
            type="button"
            onClick={() => setShowNew((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-sm font-semibold text-white hover:bg-indigo-500"
          >
            <Plus className="h-4 w-4" /> Nuevo Caso PQRS
          </button>
        }
      />

      {error && <ErrorBanner message={error} />}
      {feedback && (
        <div className="mb-4 flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
          <CheckCircle2 className="h-4 w-4 text-emerald-600" />
          <span>{feedback}</span>
        </div>
      )}

      {showNew && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            createCaseMutation.mutate();
          }}
          className="mb-6 grid gap-3 rounded-xl border border-indigo-200 bg-white p-4 sm:grid-cols-2"
        >
          <div>
            <label className="block text-xs font-medium text-slate-700">Tipo de solicitud</label>
            <select
              value={pqrsType}
              onChange={(e) => setPqrsType(e.target.value as typeof pqrsType)}
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
            >
              <option value="PETITION">PETITION (PET)</option>
              <option value="COMPLAINT">COMPLAINT (QUE)</option>
              <option value="CLAIM">CLAIM (REC)</option>
              <option value="SUGGESTION">SUGGESTION (SUG)</option>
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700">Asunto</label>
            <input
              required
              minLength={4}
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="Ej: Reclamación por cobro internacional"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
            />
          </div>
          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-slate-700">Descripción</label>
            <textarea
              required
              minLength={10}
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Describe lo que solicita el cliente. Al guardar se asigna número de radicado y fecha límite."
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
            />
          </div>
          <div className="flex justify-end gap-2 sm:col-span-2">
            <button type="button" onClick={() => setShowNew(false)} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs">
              Cancelar
            </button>
            <button
              type="submit"
              disabled={createCaseMutation.isPending}
              className="rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white"
            >
              Radicar PQRS
            </button>
          </div>
        </form>
      )}

      {responding && <CaseResponses key={responding.id} pqrsCase={responding} onClose={() => setResponding(null)} />}

      <div className="mb-4 flex gap-2">
        <button
          type="button"
          onClick={() => setTab('cases')}
          className={`rounded-lg px-4 py-2 text-sm font-semibold ${
            tab === 'cases' ? 'bg-slate-900 text-white' : 'border border-slate-200 bg-white text-slate-700'
          }`}
        >
          Casos PQRS ({casesQuery.data?.total ?? 0})
        </button>
        <button
          type="button"
          onClick={() => setTab('work-items')}
          className={`rounded-lg px-4 py-2 text-sm font-semibold ${
            tab === 'work-items' ? 'bg-slate-900 text-white' : 'border border-slate-200 bg-white text-slate-700'
          }`}
        >
          Tareas de coordinación ({workItemsQuery.data?.total ?? 0})
        </button>
      </div>

      {tab === 'cases' ? (
        casesQuery.isLoading ? (
          <LoadingState />
        ) : (
          <ScrollArea label="Casos" className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
            <table className="min-w-full divide-y divide-slate-200 text-sm">
              <thead className="bg-slate-50 text-left text-xs font-semibold uppercase text-slate-500">
                <tr>
                  <th className="px-4 py-3">Radicado</th>
                  <th className="px-4 py-3">Tipo / Asunto</th>
                  <th className="px-4 py-3">Cliente</th>
                  <th className="px-4 py-3">Estado</th>
                  <th className="px-4 py-3">Plazo</th>
                  <th className="px-4 py-3">SLA hábil</th>
                  <th className="px-4 py-3">Tareas abiertas</th>
                  <th className="px-4 py-3">Respuesta al cliente</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {(casesQuery.data?.items ?? []).map((cs) => (
                  <tr key={cs.case_id} className="hover:bg-slate-50">
                    <td className="px-4 py-3 font-mono text-xs font-bold text-indigo-700">{cs.case_number}</td>
                    <td className="px-4 py-3">
                      <p className="font-medium text-slate-900">{cs.subject}</p>
                      <p className="text-xs text-slate-500">{humanize(cs.pqrs_type)} • {cs.category_name}</p>
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-700">{cs.contact_name}</td>
                    <td className="px-4 py-3"><StatusBadge status={cs.status} /></td>
                    <td className="px-4 py-3"><StatusBadge status={cs.sla_health_status} /></td>
                    <td className="px-4 py-3 text-xs text-slate-600">
                      <SlaDetail cs={cs} />
                    </td>
                    <td className="px-4 py-3 font-mono text-xs">{cs.open_work_items}</td>
                    <td className="px-4 py-3">
                      <div className="flex flex-col items-start gap-1.5">
                        {cs.response_state ? <StatusBadge status={cs.response_state} /> : <span className="text-xs text-slate-500">Sin respuesta</span>}
                        <button
                          type="button"
                          aria-label={`Respuesta al cliente del caso ${cs.case_number}`}
                          onClick={() => setResponding({ id: cs.case_id, number: cs.case_number, subject: cs.subject, contact: cs.contact_name })}
                          className="text-xs font-semibold text-indigo-700 hover:underline"
                        >
                          {cs.response_state === 'PENDING_REVIEW' ? 'Ver y revisar' : cs.response_state ? 'Ver' : 'Responder'}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollArea>
        )
      ) : workItemsQuery.isLoading ? (
        <LoadingState />
      ) : (
        <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
          {(workItemsQuery.data?.items ?? []).map((wi) => (
            <div key={wi.id} className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-4">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <StatusBadge status={wi.priority} />
                  <StatusBadge status={wi.status} />
                </div>
                <h3 className="mt-2 text-sm font-bold text-slate-900">{wi.title}</h3>
                <p className="mt-1 text-xs text-slate-500">
                  Proceso: {wi.process_area} {wi.case_number ? `• ${wi.case_number}` : ''}
                </p>
                <p className="mt-1 text-xs text-slate-500">
                  Responsable: {wi.coordinator_name ?? 'sin asignar'}
                  {wi.region_code ? ` • Región ${wi.region_code}` : ''}
                  {wi.root_cause_cluster ? ` • Causa raíz: ${legible(wi.root_cause_cluster)}` : ''}
                </p>
                {wi.case_sla_state && (
                  <p className="mt-1 text-xs text-slate-500">
                    SLA del caso: {humanize(wi.case_sla_state)}
                    {wi.case_sla_consumed_pct !== null ? ` (${Math.round(Number(wi.case_sla_consumed_pct))}% consumido)` : ''}
                  </p>
                )}
                {wi.last_decision_type && (
                  <p className="mt-1 text-xs text-slate-500">Última decisión: {humanize(wi.last_decision_type)}</p>
                )}
                {wi.is_blocking_closure && (
                  <p className="mt-2 inline-flex items-center gap-1 rounded bg-rose-50 px-2 py-0.5 text-[11px] font-medium text-rose-700">
                    <AlertTriangle className="h-3 w-3" /> Bloquea cierre de conversación
                  </p>
                )}
              </div>
              {!['RESOLVED', 'CLOSED', 'CANCELLED'].includes(wi.status) && (
                <button
                  type="button"
                  onClick={() => decideWorkItemMutation.mutate(wi.id)}
                  className="mt-3 w-full rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100"
                >
                  Aprobar y resolver la tarea
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

type SlaRow = {
  due_at: string | null;
  jurisdiction: string;
  sla_calc_mode: string | null;
  sla_policy_version: number | null;
  sla_policy_status: string | null;
  sla_calendar_status: string | null;
  sla_timezone: string | null;
  sla_remaining_minutes: string | null;
  sla_consumed_pct: string | null;
  sla_paused: boolean | null;
  escalation_level: number;
};

/** Fase 4: detalle del SLA hábil. Indica si el cálculo es legado (minutos corridos) o sintético (sin valor legal). */
function SlaDetail({ cs }: { cs: SlaRow }) {
  if (!cs.sla_calc_mode) return <span>Sin política SLA</span>;
  if (cs.sla_calc_mode === 'LEGACY_RUNNING_MINUTES') {
    return <span title="Calculado antes de la Fase 4, sin calendario">Legado (minutos corridos)</span>;
  }
  if (cs.sla_calc_mode === 'CALENDAR_MISSING') {
    return <span className="text-rose-700">Sin calendario vigente para {cs.jurisdiction}</span>;
  }
  const remaining = cs.sla_remaining_minutes !== null ? Number(cs.sla_remaining_minutes) : null;
  const synthetic = cs.sla_policy_status === 'SYNTHETIC_PENDING_LEGAL' || cs.sla_calendar_status === 'SYNTHETIC';
  return (
    <div className="space-y-0.5">
      <p>
        {remaining !== null ? `${(remaining / 60).toFixed(1)} h hábiles restantes` : '—'}
        {cs.sla_consumed_pct !== null ? ` • ${Math.round(Number(cs.sla_consumed_pct))}%` : ''}
        {cs.sla_paused ? ' • en pausa' : ''}
      </p>
      <p className="text-[11px] text-slate-500">
        Política v{cs.sla_policy_version} • {cs.jurisdiction} • {cs.sla_timezone}
        {cs.escalation_level > 0 ? ` • escalado nivel ${cs.escalation_level}` : ''}
      </p>
      {synthetic && <p className="text-[11px] font-medium text-amber-700">Sintético: sin valor legal</p>}
    </div>
  );
}
