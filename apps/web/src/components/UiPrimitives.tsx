import React from 'react';
import { AlertTriangle, CheckCircle2, Clock, ShieldAlert, Sparkles, XCircle } from 'lucide-react';
import { humanize } from '../i18n/labels';

export function StatusBadge({ status }: { status: string }) {
  const s = (status ?? '').toUpperCase();
  let classes = 'bg-slate-100 text-slate-700 border-slate-200';
  let icon: React.ReactNode = <Clock className="h-3 w-3" aria-hidden="true" />;

  if (['ACTIVE', 'PUBLISHED', 'CLOSED', 'RESOLVED', 'COMPLETED', 'PASS', 'ON_TRACK', 'HEALTHY', 'GRANTED', 'APPROVED', 'AVAILABLE', 'CUMPLE', 'APPROVED_BY_TRAINER', 'CALCULADO', 'MEDIDO', 'RECONCILED', 'SENT', 'DELIVERED', 'READ'].includes(s)) {
    classes = 'bg-emerald-50 text-emerald-700 border-emerald-200';
    icon = <CheckCircle2 className="h-3 w-3" aria-hidden="true" />;
  } else if (['IN_PROGRESS', 'ASSIGNED', 'IN_REVIEW', 'CALIBRATED', 'BOT_ACTIVE', 'LEVEL_A_AUTO_SEND'].includes(s)) {
    classes = 'bg-indigo-50 text-indigo-700 border-indigo-200';
    icon = <Sparkles className="h-3 w-3" aria-hidden="true" />;
  } else if (['OPEN', 'PENDING', 'WAITING_HUMAN', 'QUEUED', 'AT_RISK', 'MEDIUM', 'DRAFT', 'LEVEL_B_ASSISTED', 'EXPIRED', 'BREAK', 'ACW', 'ESCALATED', 'NO_VERIFICADO', 'ACKNOWLEDGED', 'RECOMMENDED', 'INSUFFICIENT_HISTORY', 'SIN_UMBRAL_APROBADO', 'INDETERMINADO', 'SIN_OBJETIVO_DECLARADO', 'NO_DISPONIBLE', 'SUPERSEDED', 'PENDING_REVIEW', 'RETURNED', 'UNCONFIRMED'].includes(s)) {
    classes = 'bg-amber-50 text-amber-800 border-amber-200';
    icon = <AlertTriangle className="h-3 w-3" aria-hidden="true" />;
  } else if (['HIGH', 'URGENT', 'CRITICAL', 'BREACHED', 'ABANDONED', 'FAILED', 'REVOKED', 'DISPUTED', 'LEVEL_C_HUMAN_ONLY', 'LEVEL_D_BLOCKED', 'NO_CUMPLE', 'DISCREPANCY', 'BLOCKED'].includes(s)) {
    classes = 'bg-rose-50 text-rose-700 border-rose-200';
    icon = s === 'CRITICAL' ? <ShieldAlert className="h-3 w-3" aria-hidden="true" /> : <XCircle className="h-3 w-3" aria-hidden="true" />;
  }

  return (
    <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium ${classes}`}>
      {icon}
      <span title={status}>{humanize(status)}</span>
    </span>
  );
}

export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle: string;
  actions?: React.ReactNode;
}) {
  return (
    <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">{title}</h1>
        <p className="mt-1 text-sm text-slate-600">{subtitle}</p>
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function KpiCard({
  label,
  value,
  hint,
  accent = 'slate',
}: {
  label: string;
  value: string | number;
  hint?: string;
  accent?: 'slate' | 'indigo' | 'emerald' | 'amber' | 'rose';
}) {
  const accentBar: Record<string, string> = {
    slate: 'border-l-slate-400',
    indigo: 'border-l-indigo-500',
    emerald: 'border-l-emerald-500',
    amber: 'border-l-amber-500',
    rose: 'border-l-rose-500',
  };
  return (
    <div className={`rounded-xl border border-slate-200 border-l-4 ${accentBar[accent]} bg-white p-4 shadow-xs`}>
      <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">{label}</p>
      <p className="mt-2 text-2xl font-bold text-slate-900">{value}</p>
      {hint && <p className="mt-1 text-xs text-slate-500">{hint}</p>}
    </div>
  );
}

export function LoadingState({ label = 'Cargando información...' }: { label?: string }) {
  return (
    <div className="flex items-center justify-center rounded-xl border border-slate-200 bg-white p-12 text-sm text-slate-500">
      <div className="mr-3 h-4 w-4 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent" />
      {label}
    </div>
  );
}

export function ErrorBanner({ message }: { message: string }) {
  return (
    <div role="alert" className="mb-4 flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3.5 text-sm text-rose-800">
      <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" aria-hidden="true" />
      <span>{message}</span>
    </div>
  );
}

export function SuccessBanner({ message }: { message: string }) {
  return (
    <div role="status" className="mb-4 flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-sm text-emerald-800">
      <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" aria-hidden="true" />
      <span>{message}</span>
    </div>
  );
}

/** Aviso honesto cuando una función opera en modo de demostración o depende de un proveedor no conectado. */
export function NoticeBanner({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div role="note" className="mb-4 rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-sm text-amber-900">
      <p className="flex items-center gap-2 font-semibold">
        <AlertTriangle className="h-4 w-4 text-amber-600" aria-hidden="true" />
        {title}
      </p>
      <div className="mt-1 text-amber-900/90">{children}</div>
    </div>
  );
}

/** Código del sistema en lenguaje claro; el código original queda en el aviso emergente (F13-19). */
export function Code({ value, className }: { value: string | null | undefined; className?: string }) {
  if (!value) return <span className={className}>—</span>;
  return <span title={value} className={className}>{humanize(value)}</span>;
}
