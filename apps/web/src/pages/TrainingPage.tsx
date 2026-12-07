import React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, GraduationCap } from 'lucide-react';
import { apiFetch } from '../api/client';
import { LoadingState, PageHeader, StatusBadge } from '../components/UiPrimitives';
import { humanize } from '../i18n/labels';

export function TrainingPage() {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: ['training-recs'],
    queryFn: () =>
      apiFetch<{
        items: Array<{
          id: string;
          agent_name: string;
          competency_name: string;
          module_title: string;
          module_type: string;
          estimated_duration_min: number;
          trigger_source: string;
          rationale: string;
          baseline_metric_value: string | null;
          post_training_metric_value: string | null;
          status: string;
        }>;
      }>('/api/v1/training/recommendations'),
  });

  const completeMutation = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/v1/training/recommendations/${id}/complete`, { method: 'POST' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['training-recs'] }),
  });

  if (query.isLoading) return <LoadingState />;

  return (
    <div>
      <PageHeader
        title="Capacitación"
        subtitle="Formación sugerida según oportunidades detectadas en calidad y resolución, con su resultado antes y después. Un formador revisa cada recomendación."
      />

      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
        {(query.data?.items ?? []).map((item) => (
          <div key={item.id} className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-4">
            <div>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1 rounded bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700">
                  <GraduationCap className="h-3.5 w-3.5" /> {humanize(item.module_type)} ({item.estimated_duration_min} min)
                </span>
                <StatusBadge status={item.status} />
              </div>
              <h3 className="mt-2.5 text-sm font-bold text-slate-900">{item.module_title}</h3>
              <p className="mt-0.5 text-xs font-medium text-slate-600">
                Asesor: {item.agent_name} • {item.competency_name}
              </p>
              <p className="mt-2 text-xs text-slate-500">{item.rationale}</p>
              <p className="mt-2 font-mono text-[11px] text-slate-600">
                Baseline: {item.baseline_metric_value ?? '—'} → Post: {item.post_training_metric_value ?? '—'}
              </p>
            </div>
            {item.status !== 'COMPLETED' && (
              <button
                type="button"
                onClick={() => completeMutation.mutate(item.id)}
                className="mt-3 inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-100"
              >
                <CheckCircle2 className="h-3.5 w-3.5" /> Marcar como Completado
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
