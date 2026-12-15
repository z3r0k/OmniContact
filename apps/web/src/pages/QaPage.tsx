import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2 } from 'lucide-react';
import { apiFetch } from '../api/client';
import { Code, ErrorBanner, KpiCard, LoadingState, NoticeBanner, PageHeader, StatusBadge } from '../components/UiPrimitives';
import { useAuth } from '../context/AuthContext';
import { engineLabel, humanize } from '../i18n/labels';
import { ScrollArea } from '../components/ScrollArea';

/**
 * Calidad de las atenciones (Fase 5, GAP-M18-001).
 * - Panel con denominadores explícitos: interacciones terminadas, elegibles, evaluadas,
 *   excepciones (con motivo) y pendientes; nada sale del denominador.
 * - Evaluaciones operativas con su evidencia, limitaciones e historial (original → final).
 * - Los datos semilla se muestran aparte como demostración y no cuentan en los indicadores.
 * - Ninguna puntuación genera sanciones ni decisiones laborales.
 */

type Tab = 'panel' | 'evaluaciones' | 'apelaciones' | 'demo';
type ItemResult = 'PASS' | 'FAIL' | 'NOT_APPLICABLE';

interface EvaluationRow {
  id: string;
  conversation_id: string;
  evaluated_subject_type: string;
  evaluated_user_id: string | null;
  evaluator_type: string;
  evaluation_status: string;
  total_score: string | null;
  passed: boolean | null;
  critical_fail_triggered: boolean;
  evaluated_at: string;
  data_origin: string;
  is_demo: boolean;
  engine_code: string | null;
  engine_version: string | null;
  confidence: string | null;
  scored_weight_pct: string | null;
  calibration_state: string | null;
  review_reasons: string[];
  scorecard_code: string;
  scorecard_version: number;
  evaluated_agent_name: string | null;
  evaluated_ai_agent_name: string | null;
  channel_type: string;
  detected_intent: string | null;
  disputes_count: number;
}

interface EvaluationDetail extends EvaluationRow {
  limitations: string[];
  evidence_sha256: string | null;
  items: Array<{
    id: string; criterion_code: string; category: string; description: string; weight_pct: string; is_critical_fail: boolean;
    result: string | null; evaluation_method: string | null; evidence_locator: Record<string, unknown> | null;
    evidence_excerpt: string | null; rationale: string | null; confidence: string | null; limitation: string | null;
  }>;
  history: Array<{ id: string; evaluator_type: string; evaluation_status: string; total_score: string | null; evaluated_at: string }>;
  disputes: Array<{ id: string; status: string; reason: string; raised_at: string; resolution_notes: string | null }>;
  coverage: { capture_status: string; capture_gaps: string[]; human_review_status: string; human_review_reasons: string[] } | null;
}

interface Dashboard {
  periodDays: number;
  engine: { rules: string; semantic: string };
  coverage: {
    finished: number; not_yet_processed: number; capture_complete: number; capture_partial: number; capture_missing: number;
    not_eligible: number; eligible: number; auto_evaluated: number; exceptions: number; human_review_required: number;
    human_review_done: number; accountedRate: number | null; autoEvaluatedRate: number | null; fullyAccounted: boolean;
  };
  exceptions: Array<{ exception_code: string; total: number; retryable: boolean }>;
  ineligible: Array<{ ineligibility_reason: string; total: number }>;
  distribution: Array<{ bucket: string; total: number }>;
  criticalByCriterion: Array<{ criterion_code: string; total: number }>;
  calibration: Array<{ scorecard_version_id: string; code: string; version_number: number; last_run_status: string | null;
    last_agreement_rate: string | null; uncalibrated_evaluations: number }>;
  appeals: Array<{ status: string; total: number; avg_days_to_resolve: string | null }>;
  trend: Array<{ day: string; evaluated: number; exceptions: number; eligible: number; avg_score: string | null }>;
  excludedDemoData: { evaluations: number; calibrations: number; disputes: number };
}

const EXCEPTION_LABELS: Record<string, string> = {
  NO_PUBLISHED_SCORECARD: 'Sin pauta de evaluación publicada',
  NO_EVIDENCE: 'Sin evidencia (audio/transcripción/mensajes)',
  LOW_QUALITY_EVIDENCE: 'Evidencia de baja calidad',
  UNSUPPORTED_LANGUAGE: 'Idioma no soportado',
  ENGINE_ERROR: 'Error técnico del evaluador',
};
const RESULT_LABELS: Record<string, string> = {
  PASS: 'Cumple', FAIL: 'No cumple', NOT_APPLICABLE: 'No aplica', NOT_EVALUATED: 'Sin evaluar',
};
const pct = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(1)}%`);
const score = (v: string | null) => (v === null ? 'Sin puntaje' : `${Number(v).toFixed(1)}%`);

function locatorText(loc: Record<string, unknown> | null): string {
  if (!loc) return '—';
  switch (loc.type) {
    case 'MESSAGE': return `Mensaje ${String(loc.id).slice(0, 8)}`;
    case 'TRANSCRIPT_SEGMENT': return `Transcripción ${(Number(loc.startMs) / 1000).toFixed(1)}–${(Number(loc.endMs) / 1000).toFixed(1)} s`;
    case 'IDENTITY_VERIFICATION': return 'Registro de verificación de identidad';
    case 'CALL_SESSION': return 'Verificación DTMF de la llamada';
    case 'AI_INTERACTION': return `Respuesta IA ${String(loc.id).slice(0, 8)}`;
    case 'CONVERSATION_FIELD': return `Campo ${String(loc.field)}`;
    default: return String(loc.type);
  }
}

export function QaPage() {
  const { user } = useAuth();
  const perms = new Set(user?.permissions ?? []);
  const canManage = perms.has('qa.evaluations.manage');
  const canSeePanel = canManage || perms.has('conversation.monitor') || perms.has('analytics.metrics.read');
  const [tab, setTab] = useState<Tab>(canSeePanel ? 'panel' : 'evaluaciones');
  const [selected, setSelected] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const tabs: Array<{ key: Tab; label: string; show: boolean }> = [
    { key: 'panel', label: 'Panel de cobertura', show: canSeePanel },
    { key: 'evaluaciones', label: 'Evaluaciones', show: true },
    { key: 'apelaciones', label: 'Apelaciones', show: canManage || perms.has('qa.disputes.raise') },
    { key: 'demo', label: 'Datos de demostración', show: true },
  ];

  return (
    <div>
      <PageHeader
        title="Calidad de las atenciones"
        subtitle="Evaluación automática por reglas de las interacciones elegibles. Los criterios semánticos requieren revisión humana mientras no haya un motor aprobado. Ninguna puntuación genera sanciones ni decisiones laborales."
      />
      {error && <ErrorBanner message={error} />}
      {notice && (
        <div className="mb-4 flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
          <CheckCircle2 className="h-4 w-4 text-emerald-600" />
          <span>{notice}</span>
        </div>
      )}
      <div className="mb-4 flex flex-wrap gap-2" role="tablist">
        {tabs.filter((t) => t.show).map((t) => (
          <button key={t.key} type="button" role="tab" aria-selected={tab === t.key}
            onClick={() => { setTab(t.key); setSelected(null); }}
            className={`rounded-lg px-3.5 py-1.5 text-xs font-semibold ${tab === t.key ? 'bg-slate-900 text-white' : 'border border-slate-200 bg-white text-slate-700'}`}>
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'panel' && <PanelTab />}
      {tab === 'evaluaciones' && (
        selected
          ? <EvaluationDetailView id={selected} onBack={() => setSelected(null)} canManage={canManage} userId={user?.userId ?? ''}
              canDispute={perms.has('qa.disputes.raise')} onDone={(m) => { setError(null); setNotice(m); }} onError={(m) => { setNotice(null); setError(m); }} />
          : <EvaluationsTable origin="OPERATIONAL" onSelect={setSelected} />
      )}
      {tab === 'apelaciones' && <AppealsTab canManage={canManage} onDone={(m) => { setError(null); setNotice(m); }}
        onError={(m) => { setNotice(null); setError(m); }} />}
      {tab === 'demo' && (
        <>
          <NoticeBanner title="Datos de demostración">
            Estas evaluaciones provienen de los datos semilla. No son resultados reales, no cuentan en los indicadores y no se pueden calibrar ni apelar.
          </NoticeBanner>
          <EvaluationsTable origin="SEED_DEMO" />
        </>
      )}
    </div>
  );
}

function PanelTab() {
  const [days, setDays] = useState(30);
  const q = useQuery({ queryKey: ['qa-dashboard', days], queryFn: () => apiFetch<Dashboard>(`/api/v1/qa/dashboard?days=${days}`) });
  if (q.isLoading) return <LoadingState />;
  if (q.error) return <ErrorBanner message={(q.error as Error).message} />;
  const d = q.data!;
  const c = d.coverage;
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-2 text-xs text-slate-600">
        <span>Periodo:</span>
        {[7, 30, 90].map((n) => (
          <button key={n} type="button" onClick={() => setDays(n)}
            className={`rounded-md px-2 py-1 ${days === n ? 'bg-slate-900 text-white' : 'border border-slate-200 bg-white'}`}>{n} días</button>
        ))}
        <span className="ml-auto">Motor: <Code value={d.engine.rules} /> · semántico: {d.engine.semantic === 'NONE' ? 'sin motor aprobado' : d.engine.semantic}</span>
      </div>
      {!c.fullyAccounted && (
        <NoticeBanner title="Cobertura incompleta">
          {c.not_yet_processed} interacción(es) elegible(s) aún sin procesar. El módulo no se presenta como 100 % operativo mientras haya
          interacciones elegibles sin evaluación ni excepción registrada.
        </NoticeBanner>
      )}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard label="Interacciones terminadas" value={c.finished} hint={`${c.not_eligible} no elegibles`} />
        <KpiCard label="Elegibles" value={c.eligible} hint="Denominador de cobertura" accent="indigo" />
        <KpiCard label="Evaluadas automáticamente" value={`${c.auto_evaluated} / ${c.eligible}`} hint={pct(c.autoEvaluatedRate)} accent="emerald" />
        <KpiCard label="Excepciones con motivo" value={c.exceptions} hint={`Contabilizadas: ${pct(c.accountedRate)}`} accent="amber" />
        <KpiCard label="Pendientes de procesar" value={c.not_yet_processed} accent={c.not_yet_processed ? 'rose' : 'slate'} />
        <KpiCard label="Captura completa" value={c.capture_complete} hint={`${c.capture_partial} parcial · ${c.capture_missing} sin captura`} />
        <KpiCard label="Revisión humana requerida" value={c.human_review_required} hint={`${c.human_review_done} realizadas`} accent="amber" />
        <KpiCard label="Excluidas (demostración)" value={d.excludedDemoData.evaluations} hint="No cuentan en indicadores" />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Section title="Excepciones por motivo">
          <SimpleTable head={['Motivo', 'Total', 'Reintento']} rows={d.exceptions.map((e) => [
            EXCEPTION_LABELS[e.exception_code] ?? e.exception_code, e.total, e.retryable ? 'Automático' : 'Requiere revisión'])} />
          {d.ineligible.length > 0 && (
            <p className="mt-2 text-xs text-slate-500">No elegibles: {d.ineligible.map((i) => `${humanize(i.ineligibility_reason)} (${i.total})`).join(', ')}</p>
          )}
        </Section>
        <Section title="Distribución de puntajes (evaluación vigente)">
          <SimpleTable head={['Rango', 'Evaluaciones']} rows={d.distribution.map((b) => [b.bucket === 'SIN_PUNTAJE' ? 'Sin puntaje' : b.bucket, b.total])} />
        </Section>
        <Section title="Errores críticos por criterio">
          <SimpleTable head={['Criterio', 'Casos']} rows={d.criticalByCriterion.map((x) => [x.criterion_code, x.total])}
            empty="Sin errores críticos en el periodo" />
          <p className="mt-2 text-xs text-slate-500">Un error crítico solo abre una revisión humana; no genera sanciones.</p>
        </Section>
        <Section title="Calibración humano vs evaluador">
          <SimpleTable head={['Pauta de evaluación', 'Última calibración', 'Acuerdo', 'Evaluaciones sin calibrar']}
            rows={d.calibration.map((x) => [`${x.code} v${x.version_number}`, x.last_run_status ? humanize(x.last_run_status) : 'Sin calibrar',
              x.last_agreement_rate === null ? '—' : pct(Number(x.last_agreement_rate)), x.uncalibrated_evaluations])}
            empty="No hay pautas de evaluación publicadas" />
        </Section>
        <Section title="Apelaciones">
          <SimpleTable head={['Estado', 'Total', 'Días promedio']} rows={d.appeals.map((a) => [humanize(a.status), a.total, a.avg_days_to_resolve ?? '—'])}
            empty="Sin apelaciones en el periodo" />
        </Section>
        <Section title="Tendencia diaria">
          <SimpleTable head={['Día', 'Elegibles', 'Evaluadas', 'Excepciones', 'Puntaje promedio']}
            rows={d.trend.map((t) => [new Date(t.day).toLocaleDateString(), t.eligible, t.evaluated, t.exceptions, t.avg_score ?? '—'])} />
        </Section>
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4">
      <h2 className="mb-3 text-sm font-semibold text-slate-900">{title}</h2>
      {children}
    </div>
  );
}

function SimpleTable({ head, rows, empty = 'Sin datos' }: { head: string[]; rows: Array<Array<React.ReactNode>>; empty?: string }) {
  if (rows.length === 0) return <p className="text-xs text-slate-500">{empty}</p>;
  return (
    <table className="min-w-full text-xs">
      <thead className="text-left text-slate-500"><tr>{head.map((h) => <th key={h} className="py-1 pr-3 font-semibold">{h}</th>)}</tr></thead>
      <tbody className="divide-y divide-slate-100">
        {rows.map((r, i) => <tr key={i}>{r.map((cell, j) => <td key={j} className="py-1 pr-3">{cell}</td>)}</tr>)}
      </tbody>
    </table>
  );
}

function EvaluationsTable({ origin, onSelect }: { origin: 'OPERATIONAL' | 'SEED_DEMO'; onSelect?: (id: string) => void }) {
  const [subject, setSubject] = useState('');
  const q = useQuery({
    queryKey: ['qa-evaluations', origin, subject],
    queryFn: () => {
      const qs = new URLSearchParams({ limit: '50', origin });
      if (subject) qs.set('subjectType', subject);
      return apiFetch<{ items: EvaluationRow[]; total: number }>(`/api/v1/qa/evaluations?${qs.toString()}`);
    },
  });
  return (
    <div>
      <div className="mb-3 flex items-center gap-2">
        {[{ label: 'Todos', value: '' }, { label: 'Asesores', value: 'HUMAN_AGENT' }, { label: 'Agentes IA', value: 'AI_AGENT' }].map((f) => (
          <button key={f.label} type="button" onClick={() => setSubject(f.value)}
            className={`rounded-lg px-3 py-1 text-xs font-semibold ${subject === f.value ? 'bg-slate-900 text-white' : 'border border-slate-200 bg-white text-slate-700'}`}>
            {f.label}
          </button>
        ))}
        <span className="ml-auto text-xs text-slate-500">{q.data?.total ?? 0} evaluaciones</span>
      </div>
      {q.isLoading ? <LoadingState /> : (
        <ScrollArea label="Evaluaciones" className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="min-w-full divide-y divide-slate-200 text-sm">
            <thead className="bg-slate-50 text-left text-xs font-semibold uppercase text-slate-500">
              <tr>
                <th className="px-4 py-3">Evaluado</th>
                <th className="px-4 py-3">Canal / motivo</th>
                <th className="px-4 py-3">Puntaje</th>
                <th className="px-4 py-3">Estado</th>
                <th className="px-4 py-3">Evaluador</th>
                <th className="px-4 py-3">Rúbrica</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {(q.data?.items ?? []).map((ev) => (
                <tr key={ev.id} className={onSelect ? 'cursor-pointer hover:bg-slate-50' : ''} onClick={() => onSelect?.(ev.id)}>
                  <td className="px-4 py-3">
                    <p className="font-semibold text-slate-900">{ev.evaluated_agent_name ?? ev.evaluated_ai_agent_name ?? 'Sin nombre'}</p>
                    <p className="text-xs text-slate-500">{humanize(ev.evaluated_subject_type)}{ev.is_demo && ' · demostración'}</p>
                  </td>
                  <td className="px-4 py-3 text-xs">{humanize(ev.channel_type)} • {humanize(ev.detected_intent)}</td>
                  <td className="px-4 py-3 font-mono text-sm font-bold text-slate-900">
                    {score(ev.total_score)} {ev.critical_fail_triggered && <span className="text-rose-600">(crítico)</span>}
                    {ev.scored_weight_pct !== null && Number(ev.scored_weight_pct) < 100 && (
                      <p className="text-[11px] font-normal text-slate-500">sobre {Number(ev.scored_weight_pct).toFixed(0)}% del peso</p>
                    )}
                  </td>
                  <td className="px-4 py-3"><StatusBadge status={ev.evaluation_status} /></td>
                  <td className="px-4 py-3 text-xs">
                    {humanize(ev.evaluator_type)}
                    {ev.engine_code && <p className="text-slate-500"><span title={ev.engine_code}>{engineLabel(ev.engine_code)}</span> {ev.engine_version}</p>}
                    {ev.calibration_state === 'UNCALIBRATED' && <p className="text-amber-700">Sin calibrar</p>}
                  </td>
                  <td className="px-4 py-3 text-xs">{ev.scorecard_code} v{ev.scorecard_version}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {(q.data?.items ?? []).length === 0 && <p className="p-4 text-sm text-slate-500">No hay evaluaciones.</p>}
        </ScrollArea>
      )}
    </div>
  );
}

function CriteriaForm({ detail, onSubmit, submitLabel, extra }: {
  detail: EvaluationDetail;
  submitLabel: string;
  extra?: React.ReactNode;
  onSubmit: (items: Array<{ criterionCode: string; result: ItemResult; rationale: string }>, summary: string, reason: string) => void;
}) {
  const [values, setValues] = useState<Record<string, { result: ItemResult | ''; rationale: string }>>(() =>
    Object.fromEntries(detail.items.map((i) => [i.criterion_code, {
      result: (['PASS', 'FAIL', 'NOT_APPLICABLE'].includes(i.result ?? '') ? i.result : '') as ItemResult | '',
      rationale: '',
    }])));
  const [summary, setSummary] = useState('');
  const [reason, setReason] = useState('');
  const complete = detail.items.every((i) => values[i.criterion_code]?.result && values[i.criterion_code].rationale.trim().length >= 3);
  return (
    <form className="space-y-2" onSubmit={(e) => {
      e.preventDefault();
      onSubmit(detail.items.map((i) => ({ criterionCode: i.criterion_code, result: values[i.criterion_code].result as ItemResult,
        rationale: values[i.criterion_code].rationale })), summary, reason);
    }}>
      {detail.items.map((i) => (
        <div key={i.criterion_code} className="grid gap-2 sm:grid-cols-[1fr_140px_1fr] sm:items-center">
          <span className="text-xs text-slate-700">{i.criterion_code}{i.is_critical_fail && ' (crítico)'}</span>
          <select aria-label={`Resultado ${i.criterion_code}`} className="rounded-md border border-slate-200 px-2 py-1 text-xs"
            value={values[i.criterion_code].result}
            onChange={(e) => setValues({ ...values, [i.criterion_code]: { ...values[i.criterion_code], result: e.target.value as ItemResult } })}>
            <option value="">Elegir…</option>
            <option value="PASS">Cumple</option>
            <option value="FAIL">No cumple</option>
            <option value="NOT_APPLICABLE">No aplica</option>
          </select>
          <input aria-label={`Justificación ${i.criterion_code}`} className="rounded-md border border-slate-200 px-2 py-1 text-xs"
            placeholder="Justificación" value={values[i.criterion_code].rationale}
            onChange={(e) => setValues({ ...values, [i.criterion_code]: { ...values[i.criterion_code], rationale: e.target.value } })} />
        </div>
      ))}
      {extra}
      <input className="w-full rounded-md border border-slate-200 px-2 py-1 text-xs" placeholder="Resumen" value={summary}
        onChange={(e) => setSummary(e.target.value)} />
      <input className="w-full rounded-md border border-slate-200 px-2 py-1 text-xs" placeholder="Motivo (queda en la auditoría, mínimo 10 caracteres)"
        value={reason} onChange={(e) => setReason(e.target.value)} />
      <button type="submit" disabled={!complete || summary.trim().length < 5 || reason.trim().length < 10}
        className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-40">{submitLabel}</button>
    </form>
  );
}

function EvaluationDetailView({ id, onBack, canManage, canDispute, userId, onDone, onError }: {
  id: string; onBack: () => void; canManage: boolean; canDispute: boolean; userId: string;
  onDone: (m: string) => void; onError: (m: string) => void;
}) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['qa-evaluation', id], queryFn: () => apiFetch<EvaluationDetail>(`/api/v1/qa/evaluations/${id}`) });
  const [appealReason, setAppealReason] = useState('');
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['qa-evaluation'] });
    void qc.invalidateQueries({ queryKey: ['qa-evaluations'] });
    void qc.invalidateQueries({ queryKey: ['qa-dashboard'] });
  };
  const review = useMutation({
    mutationFn: (body: object) => apiFetch<{ id: string }>(`/api/v1/qa/evaluations/${id}/reviews`, { method: 'POST', body: JSON.stringify(body) }),
    onSuccess: () => { onDone('Revisión humana registrada como evaluación nueva; la anterior se conserva.'); refresh(); onBack(); },
    onError: (e: Error) => onError(e.message),
  });
  const appeal = useMutation({
    mutationFn: () => apiFetch(`/api/v1/qa/evaluations/${id}/disputes`, { method: 'POST', body: JSON.stringify({ reason: appealReason }) }),
    onSuccess: () => { onDone('Apelación registrada. La revisará una persona independiente.'); setAppealReason(''); refresh(); },
    onError: (e: Error) => onError(e.message),
  });
  if (q.isLoading) return <LoadingState />;
  if (q.error) return <ErrorBanner message={(q.error as Error).message} />;
  const d = q.data!;
  const current = !['SUPERSEDED', 'OVERTURNED'].includes(d.evaluation_status);
  return (
    <div className="space-y-4">
      <button type="button" onClick={onBack} className="text-xs font-semibold text-indigo-700">← Volver</button>
      <div className="rounded-xl border border-slate-200 bg-white p-4 text-sm">
        <div className="flex flex-wrap items-center gap-3">
          <StatusBadge status={d.evaluation_status} />
          <span className="font-mono font-bold">{score(d.total_score)}</span>
          {d.critical_fail_triggered && <span className="text-rose-600">Error crítico (requiere revisión humana)</span>}
          <span className="text-xs text-slate-500">{d.scorecard_code} v{d.scorecard_version} · <span title={d.engine_code ?? undefined}>{engineLabel(d.engine_code)}</span> {d.engine_version}
            · {new Date(d.evaluated_at).toLocaleString()}</span>
        </div>
        {d.limitations?.length > 0 && <p className="mt-2 text-xs text-amber-700">Limitaciones: {d.limitations.map(humanize).join(', ')}</p>}
        {d.coverage && <p className="mt-1 text-xs text-slate-500">Captura: {humanize(d.coverage.capture_status)}
          {d.coverage.capture_gaps.length > 0 && ` (${d.coverage.capture_gaps.map(humanize).join(', ')})`} · Revisión humana: {humanize(d.coverage.human_review_status)}</p>}
        <p className="mt-1 break-all text-[11px] text-slate-500">Huella de evidencia: {d.evidence_sha256 ?? '—'}</p>
      </div>
      <ScrollArea label="Criterios evaluados" className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
        <table className="min-w-full divide-y divide-slate-200 text-xs">
          <thead className="bg-slate-50 text-left font-semibold uppercase text-slate-500">
            <tr><th className="px-3 py-2">Criterio</th><th className="px-3 py-2">Resultado</th><th className="px-3 py-2">Método</th>
              <th className="px-3 py-2">Evidencia</th><th className="px-3 py-2">Justificación / limitación</th></tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {d.items.map((i) => (
              <tr key={i.id}>
                <td className="px-3 py-2"><p className="font-semibold">{i.criterion_code}</p><p className="text-slate-500">{i.description}</p></td>
                <td className="px-3 py-2">{RESULT_LABELS[i.result ?? ''] ?? '—'}{i.is_critical_fail && ' · crítico'}</td>
                <td className="px-3 py-2">{humanize(i.evaluation_method)}</td>
                <td className="px-3 py-2">{locatorText(i.evidence_locator)}{i.evidence_excerpt && <p className="text-slate-500">«{i.evidence_excerpt}»</p>}</td>
                <td className="px-3 py-2">{i.rationale}{i.limitation && <p className="text-amber-700">{humanize(i.limitation)}</p>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollArea>
      <Section title="Historial de la interacción (original → final)">
        <SimpleTable head={['Evaluador', 'Estado', 'Puntaje', 'Fecha']} rows={d.history.map((h) => [humanize(h.evaluator_type),
          humanize(h.evaluation_status), score(h.total_score), new Date(h.evaluated_at).toLocaleString()])} />
      </Section>
      {canDispute && d.evaluated_user_id === userId && current && !d.is_demo && (
        <Section title="Apelar esta evaluación">
          <textarea className="w-full rounded-md border border-slate-200 p-2 text-xs" placeholder="Motivo de la apelación" value={appealReason}
            onChange={(e) => setAppealReason(e.target.value)} />
          <button type="button" disabled={appealReason.trim().length < 5 || appeal.isPending} onClick={() => appeal.mutate()}
            className="mt-2 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-40">Apelar</button>
        </Section>
      )}
      {canManage && current && !d.is_demo && ['COMPLETED', 'NEEDS_HUMAN_REVIEW', 'CALIBRATED'].includes(d.evaluation_status)
        && d.evaluated_user_id !== userId && (
        <Section title="Revisión humana (crea una evaluación nueva y conserva esta)">
          <CriteriaForm detail={d} submitLabel="Registrar revisión" onSubmit={(items, summary, reason) => review.mutate({ items, summary, reason })} />
        </Section>
      )}
    </div>
  );
}

function AppealsTab({ canManage, onDone, onError }: { canManage: boolean; onDone: (m: string) => void; onError: (m: string) => void }) {
  const qc = useQueryClient();
  const [active, setActive] = useState<{ id: string; evaluationId: string } | null>(null);
  const [decision, setDecision] = useState<'REJECTED' | 'UPHELD' | 'PARTIALLY_ADJUSTED'>('REJECTED');
  const list = useQuery({ queryKey: ['qa-disputes'], queryFn: () => apiFetch<{ items: Array<{ id: string; evaluation_id: string; status: string;
    reason: string; raised_at: string; original_score: string | null; adjusted_score: string | null; resolution_notes: string | null }> }>('/api/v1/qa/disputes') });
  const detail = useQuery({ queryKey: ['qa-evaluation', active?.evaluationId], enabled: Boolean(active),
    queryFn: () => apiFetch<EvaluationDetail>(`/api/v1/qa/evaluations/${active!.evaluationId}`) });
  const resolve = useMutation({
    mutationFn: (body: object) => apiFetch(`/api/v1/qa/disputes/${active!.id}/resolve`, { method: 'POST', body: JSON.stringify(body) }),
    onSuccess: () => { onDone('Apelación resuelta; la evaluación original y la final quedan en el historial.'); setActive(null);
      void qc.invalidateQueries({ queryKey: ['qa-disputes'] }); },
    onError: (e: Error) => onError(e.message),
  });
  if (list.isLoading) return <LoadingState />;
  return (
    <div className="space-y-4">
      <SimpleTable head={['Fecha', 'Estado', 'Motivo', 'Puntaje original', 'Puntaje final', '']}
        rows={(list.data?.items ?? []).map((d) => [new Date(d.raised_at).toLocaleDateString(), humanize(d.status), d.reason,
          score(d.original_score), d.adjusted_score === null ? '—' : score(d.adjusted_score),
          canManage && ['OPEN', 'UNDER_REVIEW'].includes(d.status)
            ? <button type="button" className="text-indigo-700" onClick={() => setActive({ id: d.id, evaluationId: d.evaluation_id })}>Resolver</button>
            : null])}
        empty="No hay apelaciones" />
      {active && detail.data && (
        <Section title="Resolver apelación (revisión independiente)">
          <div className="mb-2 flex gap-2 text-xs">
            {(['REJECTED', 'PARTIALLY_ADJUSTED', 'UPHELD'] as const).map((k) => (
              <label key={k} className="flex items-center gap-1">
                <input type="radio" name="decision" checked={decision === k} onChange={() => setDecision(k)} />
                {k === 'REJECTED' ? 'Se mantiene la evaluación' : k === 'UPHELD' ? 'Se acepta la apelación' : 'Ajuste parcial'}
              </label>
            ))}
          </div>
          {decision === 'REJECTED'
            ? <RejectForm onSubmit={(notes, reason) => resolve.mutate({ decision, notes, reason })} />
            : <CriteriaForm detail={detail.data} submitLabel="Registrar resultado final"
                onSubmit={(items, notes, reason) => resolve.mutate({ decision, items, notes, reason })} />}
        </Section>
      )}
    </div>
  );
}

function RejectForm({ onSubmit }: { onSubmit: (notes: string, reason: string) => void }) {
  const [notes, setNotes] = useState('');
  const [reason, setReason] = useState('');
  return (
    <div className="space-y-2">
      <textarea className="w-full rounded-md border border-slate-200 p-2 text-xs" placeholder="Fundamento de la decisión" value={notes}
        onChange={(e) => setNotes(e.target.value)} />
      <input className="w-full rounded-md border border-slate-200 px-2 py-1 text-xs" placeholder="Motivo (auditoría)" value={reason}
        onChange={(e) => setReason(e.target.value)} />
      <button type="button" disabled={notes.trim().length < 10 || reason.trim().length < 10} onClick={() => onSubmit(notes, reason)}
        className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-40">Registrar decisión</button>
    </div>
  );
}
