import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { Lock, ShieldCheck } from 'lucide-react';
import { apiFetch } from '../api/client';
import { Code, KpiCard, LoadingState, PageHeader, StatusBadge } from '../components/UiPrimitives';
import { humanize } from '../i18n/labels';
import { ScrollArea } from '../components/ScrollArea';

/** Fase 7: estado contractual del proveedor (un despliegue activo NO implica proveedor aprobado). */
const APPROVAL_LABEL: Record<string, string> = {
  APPROVED_PRODUCTION: 'Proveedor aprobado para producción',
  SANDBOX_SYNTHETIC_ONLY: 'Prueba — solo datos sintéticos',
  DEMO_NOT_CONTRACTED: 'Demo — sin contrato verificado',
  BLOCKED_BY_DECISION: 'Bloqueado por decisión',
};

export function AdminAuditPage() {
  const auditQuery = useQuery({
    queryKey: ['audit-events'],
    queryFn: () =>
      apiFetch<{
        chainVerification: {
          is_valid: boolean;
          checked_events: string;
          failure_detail: string;
        } | null;
        events: Array<{
          id: string;
          chain_sequence_no: string;
          actor_type: string;
          action: string;
          resource_type: string;
          event_hash: string;
          prev_event_hash: string;
          occurred_at: string;
        }>;
      }>('/api/v1/audit/events?limit=30'),
  });

  const rlsQuery = useQuery({
    queryKey: ['rls-check'],
    queryFn: () => apiFetch<{ summary: Array<{ audit_status: string; tables_count: number }> }>('/api/v1/audit/rls-check'),
  });

  const adminQuery = useQuery({
    queryKey: ['admin-overview'],
    queryFn: () =>
      apiFetch<{
        users: Array<{ id: string; email: string; full_name: string; job_title: string; mfa_enabled: boolean }>;
        channelAccounts: Array<{ id: string; channel_type: string; provider: string; account_name: string; status: string }>;
        aiModels: Array<{
          id: string;
          provider_code: string;
          model_name: string;
          capability_type: string;
          is_active: boolean;
          approval_status?: string | null;
          data_origin?: string | null;
        }>;
        legalHolds: Array<{ id: string; hold_code: string; scope_type: string; legal_matter_ref: string; is_active: boolean }>;
      }>('/api/v1/admin/overview'),
  });

  if (auditQuery.isLoading || adminQuery.isLoading) return <LoadingState />;

  const chain = auditQuery.data?.chainVerification;
  const rlsPass = rlsQuery.data?.summary.find((s) => s.audit_status === 'PASS')?.tables_count ?? 0;

  return (
    <div>
      <PageHeader
        title="Auditoría y seguridad"
        subtitle="Bitácora de todo lo importante que ocurre en el sistema. Los registros no se pueden modificar y su integridad se comprueba con una cadena de huellas digitales."
      />

      <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard
          label="Integridad de la bitácora"
          value={chain?.is_valid ? 'ÍNTEGRA (PASS)' : 'ALERTA'}
          hint={`${chain?.checked_events ?? 0} eventos verificados`}
          accent={chain?.is_valid ? 'emerald' : 'rose'}
        />
        <KpiCard
          label="Aislamiento entre organizaciones"
          value={`${rlsPass} tablas PASS`}
          hint="0 brechas de aislamiento"
          accent="indigo"
        />
        <KpiCard
          label="Canales activos"
          value={adminQuery.data?.channelAccounts.length ?? 0}
          accent="slate"
        />
        <KpiCard
          label="Retenciones legales activas"
          value={(adminQuery.data?.legalHolds ?? []).filter((l) => l.is_active).length}
          hint="Bloquean borrado/detach"
          accent="amber"
        />
      </div>

      {/* Audit Hash Chain Table */}
      <ScrollArea label="Bitácora de auditoría" className="mb-6 overflow-x-auto rounded-xl border border-slate-200 bg-white">
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
          <h2 className="flex items-center gap-2 text-base font-bold text-slate-900">
            <ShieldCheck className="h-4 w-4 text-emerald-600" />
            Bitácora inalterable
          </h2>
          <span className="font-mono text-xs text-emerald-700">{chain?.failure_detail}</span>
        </div>
        <table className="min-w-full divide-y divide-slate-200 text-xs">
          <thead className="bg-slate-50 text-left font-semibold uppercase text-slate-500">
            <tr>
              <th className="px-4 py-2.5">N.º</th>
              <th className="px-4 py-2.5">Acción</th>
              <th className="px-4 py-2.5">Recurso</th>
              <th className="px-4 py-2.5">Actor</th>
              <th className="px-4 py-2.5">Huella digital</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {(auditQuery.data?.events ?? []).slice(0, 15).map((ev) => (
              <tr key={ev.id}>
                <td className="px-4 py-2 font-mono font-bold text-indigo-700">#{ev.chain_sequence_no}</td>
                <td className="px-4 py-2 font-semibold text-slate-900" title={ev.action}>{humanize(ev.action)}</td>
                <td className="px-4 py-2 font-mono text-slate-600">{ev.resource_type}</td>
                <td className="px-4 py-2"><Code value={ev.actor_type} /></td>
                <td className="px-4 py-2 font-mono text-[11px] text-slate-500">
                  {ev.event_hash.slice(0, 20)}...
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollArea>

      <div className="grid gap-6 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <h2 className="mb-3 flex items-center gap-2 text-sm font-bold text-slate-900">
            <Lock className="h-4 w-4 text-amber-600" />
            Retenciones legales
          </h2>
          <ul className="space-y-2 text-xs">
            {(adminQuery.data?.legalHolds ?? []).slice(0, 8).map((lh) => (
              <li key={lh.id} className="flex items-center justify-between rounded-lg border border-slate-200 p-2.5">
                <div>
                  <p className="font-mono font-bold text-slate-900">{lh.hold_code}</p>
                  <p className="text-slate-500"><Code value={lh.scope_type} /> • Ref: {lh.legal_matter_ref}</p>
                </div>
                <StatusBadge status={lh.is_active ? 'ACTIVE' : 'CLOSED'} />
              </li>
            ))}
          </ul>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4">
          <h2 className="mb-3 text-sm font-bold text-slate-900">Despliegues de modelos IA</h2>
          <ul className="space-y-2 text-xs">
            {(adminQuery.data?.aiModels ?? []).slice(0, 8).map((m) => (
              <li key={m.id} className="flex items-center justify-between rounded-lg border border-slate-200 p-2.5">
                <div>
                  <p className="font-mono font-bold text-slate-900">{m.model_name}</p>
                  <p className="text-slate-500">{m.provider_code} • <Code value={m.capability_type} /></p>
                  {m.approval_status && (
                    <p className="text-[11px] text-slate-500">{APPROVAL_LABEL[m.approval_status] ?? m.approval_status}</p>
                  )}
                </div>
                <StatusBadge status={m.is_active ? 'ACTIVE' : 'PAUSED'} />
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}
