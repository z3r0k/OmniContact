import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { GraduationCap } from 'lucide-react';
import { apiFetch, can } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { Code, ErrorBanner, LoadingState, NoticeBanner, PageHeader, StatusBadge, SuccessBanner } from '../components/UiPrimitives';
import { humanize } from '../i18n/labels';

/**
 * Fase 10: recomendaciones de formación con evidencia explicable.
 * - El formador declara los umbrales y la muestra mínima; nada se genera con valores implícitos.
 * - Cada recomendación muestra métrica, muestra, umbral y referencia de la organización.
 * - Son sugerencias de formación revisadas por personas: no evalúan desempeño ni deciden nada laboral.
 */
type Evidence = {
  metric: string; key: string; value: number; n: number; threshold: number; tenantRate: number | null;
  evidenceIdsTotal: number; evaluatorTypes: string[]; requiresHumanValidation: boolean;
};
type Rec = {
  id: string; user_id: string; agent_name: string; competency_name: string; module_title: string; module_type: string;
  estimated_duration_min: number; rationale: string; status: string; evidence: Evidence | null; created_at: string;
  baseline_metric_value: string | null; post_training_metric_value: string | null;
  assignment_status: string | null; progress_pct: string | null;
};
type Assignment = {
  id: string; recommendation_id: string; agent_name: string; status: string; due_at: string | null; module_title: string;
  module_type: string; estimated_duration_min: number; passing_score: string | null; content_uri: string | null;
  progress_pct: string | null; assessment_score: string | null;
};

const pct = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(1)} %`);

export function TrainingPage() {
  const { user } = useAuth();
  const isTrainer = can(user, 'training.plans.manage');
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [thr, setThr] = useState({ windowDays: 30, minSample: 10, qaPassRateMin: 0.8, fcrRateMin: 0.7, reopenRateMax: 0.15 });

  const recs = useQuery({
    queryKey: ['training-recs'],
    queryFn: () => apiFetch<{ items: Rec[] }>('/api/v1/training/recommendations'),
  });
  const assignments = useQuery({
    queryKey: ['training-assignments'],
    queryFn: () => apiFetch<{ items: Assignment[] }>('/api/v1/training/assignments'),
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['training-recs'] });
    void qc.invalidateQueries({ queryKey: ['training-assignments'] });
  };
  const post = <T,>(url: string, body: object = {}) => apiFetch<T>(url, { method: 'POST', body: JSON.stringify(body) });
  const action = useMutation({
    mutationFn: ({ url, body }: { url: string; body?: object }) => post<Record<string, unknown>>(url, body),
    onSuccess: (r) => { setError(null); setInfo([r?.status, r?.note].filter((x) => typeof x === 'string').join(' — ') || null); refresh(); },
    onError: (e) => setError(e instanceof Error ? e.message : 'Error inesperado'),
  });
  const generate = useMutation({
    mutationFn: () => post<{ measured: number; created: string[]; deduplicated: string[]; insufficientSample: unknown[]; noOperationalModule: unknown[] }>(
      '/api/v1/training/recommendations/generate', thr),
    onSuccess: (r) => {
      setError(null);
      setInfo(`Medidos ${r.measured}; nuevas ${r.created.length}; ya abiertas ${r.deduplicated.length}; muestra insuficiente ${r.insufficientSample.length}; sin módulo operativo ${r.noOperationalModule.length}.`);
      refresh();
    },
    onError: (e) => setError(e instanceof Error ? e.message : 'Error inesperado'),
  });

  const askNotes = (label: string) => {
    const notes = window.prompt(label);
    return notes && notes.trim().length >= 5 ? notes.trim() : null;
  };

  if (recs.isLoading || assignments.isLoading) return <LoadingState />;
  const mine = (assignments.data?.items ?? []).filter((a) => !isTrainer || a.status !== 'COMPLETED');

  return (
    <div>
      <PageHeader
        title="Capacitación"
        subtitle="Sugerencias de formación con evidencia medible (calidad y resolución). Un formador revisa cada una; no son evaluaciones de desempeño ni base de decisiones laborales."
      />
      {error && <ErrorBanner message={error} />}
      {info && <SuccessBanner message={info} />}

      {isTrainer && (
        <div className="mb-6 rounded-xl border border-slate-200 bg-white p-4 text-sm">
          <h2 className="mb-3 font-bold text-slate-900">Generar recomendaciones (umbrales explícitos)</h2>
          <div className="flex flex-wrap items-end gap-3">
            {([
              ['windowDays', 'Ventana (días)', 1],
              ['minSample', 'Muestra mínima', 1],
              ['qaPassRateMin', 'Cumplimiento QA mínimo', 0.01],
              ['fcrRateMin', 'FCR mínimo', 0.01],
              ['reopenRateMax', 'Reapertura máxima', 0.01],
            ] as const).map(([k, label, step]) => (
              <label key={k} className="flex flex-col text-xs text-slate-600">
                {label}
                <input type="number" step={step} value={thr[k]}
                  onChange={(e) => setThr({ ...thr, [k]: Number(e.target.value) })}
                  className="mt-1 w-32 rounded-lg border border-slate-300 px-2 py-1.5 text-sm" />
              </label>
            ))}
            <button type="button" disabled={generate.isPending} onClick={() => generate.mutate()}
              className="rounded-lg border border-indigo-300 bg-indigo-50 px-3 py-1.5 font-medium text-indigo-800 hover:bg-indigo-100 disabled:opacity-50">
              Generar
            </button>
          </div>
        </div>
      )}

      {mine.length > 0 && (
        <div className="mb-6 rounded-xl border border-slate-200 bg-white">
          <div className="border-b border-slate-200 px-4 py-3 font-bold text-slate-900">{isTrainer ? 'Asignaciones en curso' : 'Mis asignaciones'}</div>
          {mine.map((a) => (
            <div key={a.id} className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-4 py-3 text-xs last:border-0">
              <div>
                <p className="font-semibold text-slate-900">{a.module_title}</p>
                <p className="text-slate-500">{isTrainer && `${a.agent_name} • `}{humanize(a.module_type)} ({a.estimated_duration_min} min)
                  {a.passing_score && ` • aprobación ${a.passing_score}`} • avance {a.progress_pct ?? 0} %
                  {a.assessment_score && ` • evaluación ${a.assessment_score}`}</p>
              </div>
              <div className="flex items-center gap-2">
                <StatusBadge status={a.status} />
                {!isTrainer && a.status !== 'COMPLETED' && (
                  <>
                    <button type="button" className="rounded-lg border border-slate-300 px-2.5 py-1 hover:bg-slate-50"
                      onClick={() => {
                        const v = window.prompt('Avance (0–100 %)');
                        if (v !== null) action.mutate({ url: `/api/v1/training/assignments/${a.id}/progress`, body: { progressPct: Number(v) } });
                      }}>Registrar avance</button>
                    <button type="button" className="rounded-lg border border-emerald-300 bg-emerald-50 px-2.5 py-1 text-emerald-800 hover:bg-emerald-100"
                      onClick={() => action.mutate({ url: `/api/v1/training/assignments/${a.id}/complete` })}>Completar</button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {(recs.data?.items ?? []).length === 0 ? (
        <NoticeBanner title="Sin recomendaciones operativas">
          Se generan desde evaluaciones de calidad y resultados de conversaciones reales con los umbrales que declare un formador.
        </NoticeBanner>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {recs.data!.items.map((r) => (
            <div key={r.id} className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-4">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1 rounded bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700">
                    <GraduationCap className="h-3.5 w-3.5" /> {humanize(r.module_type)} ({r.estimated_duration_min} min)
                  </span>
                  <StatusBadge status={r.status} />
                </div>
                <h3 className="mt-2.5 text-sm font-bold text-slate-900">{r.module_title}</h3>
                <p className="mt-0.5 text-xs font-medium text-slate-600">{r.agent_name} • {r.competency_name}</p>
                <p className="mt-2 text-xs text-slate-500">{r.rationale}</p>
                {r.evidence && (
                  <p className="mt-2 font-mono text-[11px] text-slate-600">
                    <Code value={r.evidence.metric} /> {r.evidence.key !== r.evidence.metric && r.evidence.key}: {pct(r.evidence.value)} (n={r.evidence.n}) •
                    umbral {pct(r.evidence.threshold)} • organización {pct(r.evidence.tenantRate)} • {r.evidence.evidenceIdsTotal} registros
                  </p>
                )}
                {r.evidence?.requiresHumanValidation && (
                  <p className="mt-1 text-[11px] font-semibold text-amber-700">Incluye evaluaciones automáticas: requiere validación humana.</p>
                )}
                <p className="mt-1 font-mono text-[11px] text-slate-600">
                  Antes: {r.baseline_metric_value ?? '—'} → Después: {r.post_training_metric_value ?? '—'}
                </p>
              </div>
              {isTrainer && r.user_id !== user?.userId && (
                <div className="mt-3 flex flex-wrap gap-2 text-xs">
                  {r.status === 'RECOMMENDED' && (
                    <>
                      <button type="button" className="rounded-lg border border-emerald-300 bg-emerald-50 px-2.5 py-1 text-emerald-800 hover:bg-emerald-100"
                        onClick={() => {
                          const reviewed = !r.evidence?.requiresHumanValidation || window.confirm('¿Revisó la evidencia (incluye evaluaciones automáticas)?');
                          if (!reviewed) return;
                          const notes = askNotes('Notas de aprobación (mín. 5 caracteres)');
                          if (notes) action.mutate({ url: `/api/v1/training/recommendations/${r.id}/approve`, body: { notes, evidenceReviewed: reviewed } });
                        }}>Aprobar</button>
                      <button type="button" className="rounded-lg border border-slate-300 px-2.5 py-1 hover:bg-slate-50"
                        onClick={() => {
                          const notes = askNotes('Motivo para descartar (mín. 5 caracteres)');
                          if (notes) action.mutate({ url: `/api/v1/training/recommendations/${r.id}/dismiss`, body: { notes } });
                        }}>Descartar</button>
                    </>
                  )}
                  {r.status === 'APPROVED_BY_TRAINER' && (
                    <button type="button" className="rounded-lg border border-indigo-300 bg-indigo-50 px-2.5 py-1 text-indigo-800 hover:bg-indigo-100"
                      onClick={() => action.mutate({ url: `/api/v1/training/recommendations/${r.id}/assign` })}>Asignar</button>
                  )}
                  {r.status === 'COMPLETED' && (
                    <button type="button" className="rounded-lg border border-slate-300 px-2.5 py-1 hover:bg-slate-50"
                      onClick={() => action.mutate({ url: `/api/v1/training/recommendations/${r.id}/outcome` })}>Medir resultado</button>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
