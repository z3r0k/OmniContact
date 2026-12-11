import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BookOpen, CheckCircle2, Download, FileUp, Plus, Search, ShieldAlert, X } from 'lucide-react';
import { apiFetch, apiUrl, can } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { Code, ErrorBanner, LoadingState, NoticeBanner, PageHeader, StatusBadge } from '../components/UiPrimitives';
import { humanize } from '../i18n/labels';
import { ScrollArea } from '../components/ScrollArea';

type DocRow = {
  id: string;
  document_code: string;
  title: string;
  document_type: string;
  classification: string;
  version_number: number;
  version_status: string;
  latest_version_id: string | null;
  created_by_name: string | null;
  approved_by_name: string | null;
  active_chunks: number;
  is_demo: boolean;
  source_kind: string | null;
  extraction_mode: string | null;
  quality_status: string | null;
  source_file_status: string | null;
  av_result: string | null;
  detected_format: string | null;
  ingestion_status: string | null;
};

type Finding = { code: string; severity: 'BLOCKER' | 'WARNING' | 'INFO'; detail?: string };

type Review = {
  version: {
    id: string;
    document_id: string;
    version_number: number;
    title: string;
    status: string;
    source_kind: string;
    extraction_mode: string;
    quality_status: string;
    quality_findings: Finding[];
    quality_ack_reason: string | null;
    allowed_roles: string[];
    allowed_channels: string[];
    valid_to: string | null;
    parser_version: string | null;
    original_file_name: string;
    original_sha256: string;
    is_demo: boolean;
    ocr_applied: boolean;
  };
  sourceFile: {
    original_file_name: string;
    detected_format: string;
    size_bytes: string;
    sha256: string;
    status: string;
    av_result: string;
    av_engine: string | null;
    av_engine_version: string | null;
    av_signature: string | null;
    active_content: Finding[];
  } | null;
  jobs: Array<{ id: string; status: string; stage: string; attempts: number; error_message: string | null }>;
  originalUnits: Array<{ kind: string; id: string; label: string; charCount: number; text: string }>;
  markdown: string | null;
  chunks: Array<{
    id: string;
    chunk_index: number;
    section_title: string | null;
    content_preview: string;
    page_number: number | null;
    sheet_name: string | null;
    cell_range: string | null;
    slide_number: number | null;
    table_identifier: string | null;
    is_active: boolean;
  }>;
  embeddings: { model: string; isProduction: boolean; notice: string | null };
};

/** Cómo se obtuvo el texto: la interfaz distingue extracción real, OCR, manual, no extraído y heredado. */
const EXTRACTION_LABEL: Record<string, { text: string; cls: string }> = {
  TEXT_EXTRACTION: { text: 'Extracción real', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  OCR: { text: 'OCR', cls: 'bg-sky-50 text-sky-700 border-sky-200' },
  MANUAL: { text: 'Redactado a mano', cls: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
  NOT_EXTRACTED: { text: 'No extraído', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
  PENDING: { text: 'En proceso', cls: 'bg-slate-100 text-slate-700 border-slate-200' },
  LEGACY_UNVERIFIED: { text: 'Heredado sin verificar', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
};
const QUALITY_LABEL: Record<string, string> = {
  PASSED: 'Calidad verificada',
  WARNINGS: 'Con advertencias',
  BLOCKED: 'Bloqueado',
  PENDING: 'Calidad pendiente',
  NOT_VERIFIED: 'Calidad no verificada',
};
const SEVERITY_CLS: Record<string, string> = {
  BLOCKER: 'text-rose-700',
  WARNING: 'text-amber-800',
  INFO: 'text-slate-600',
};
const ROLES = ['AGENT', 'SUPERVISOR', 'AI_BOT'] as const;
const CHANNELS = ['WHATSAPP', 'WEB_CHAT', 'EMAIL', 'TELEPHONY', 'VOICEBOT'] as const;
const ACCEPT = '.pdf,.docx,.xlsx,.pptx,.csv,.txt,.md,.markdown,.html,.htm';

function Chip({ text, cls, title }: { text: string; cls: string; title?: string }) {
  return (
    <span title={title} className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${cls}`}>
      {text}
    </span>
  );
}

function ExtractionChip({ mode }: { mode: string | null }) {
  const l = EXTRACTION_LABEL[mode ?? ''] ?? { text: mode ?? '—', cls: 'bg-slate-100 text-slate-700 border-slate-200' };
  return <Chip text={l.text} cls={l.cls} title={mode ?? undefined} />;
}

function locatorText(c: Review['chunks'][number]): string {
  const parts: string[] = [];
  if (c.page_number) parts.push(`pág. ${c.page_number}`);
  if (c.sheet_name) parts.push(`hoja «${c.sheet_name}»`);
  if (c.cell_range) parts.push(c.cell_range);
  if (c.slide_number) parts.push(`diapositiva ${c.slide_number}`);
  if (c.table_identifier) parts.push(`tabla ${c.table_identifier}`);
  return parts.join(' · ') || '—';
}

function toggle(list: string[], v: string): string[] {
  return list.includes(v) ? list.filter((x) => x !== v) : [...list, v];
}

export function KnowledgePage() {
  const qc = useQueryClient();
  const { user } = useAuth();
  const canEdit = can(user, 'knowledge.documents.edit');
  const canPublish = can(user, 'knowledge.documents.publish');
  const [ragQuery, setRagQuery] = useState('reembolso cobro duplicado tarjeta');
  const [ragSubmitted, setRagSubmitted] = useState('reembolso cobro duplicado tarjeta');
  const [panel, setPanel] = useState<'none' | 'markdown' | 'upload'>('none');
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [roles, setRoles] = useState<string[]>(['AGENT', 'SUPERVISOR']);
  const [channels, setChannels] = useState<string[]>(['WHATSAPP', 'WEB_CHAT']);
  const [classification, setClassification] = useState('INTERNAL');
  const [validTo, setValidTo] = useState('');
  const [reviewId, setReviewId] = useState<string | null>(null);
  const [ackReason, setAckReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const docsQuery = useQuery({
    queryKey: ['kb-documents'],
    queryFn: () => apiFetch<{ items: DocRow[]; total: number }>('/api/v1/knowledge/documents?limit=50'),
    // Mientras haya cargas en proceso, se actualiza sola
    refetchInterval: (q) => ((q.state.data?.items ?? []).some((d) => d.version_status === 'PROCESSING') ? 4000 : false),
  });

  const reviewQuery = useQuery({
    queryKey: ['kb-review', reviewId],
    enabled: Boolean(reviewId),
    queryFn: () => apiFetch<Review>(`/api/v1/knowledge/versions/${reviewId}/review`),
  });

  const ragSearchQuery = useQuery({
    queryKey: ['kb-rag-search', ragSubmitted],
    enabled: ragSubmitted.trim().length >= 2,
    queryFn: () =>
      apiFetch<{
        query: string;
        embeddingModel: string;
        embeddingIsProduction: boolean;
        aclRolesApplied: string[];
        results: Array<{
          chunk_id: string;
          document_title: string;
          version_number: number;
          section_title: string | null;
          page_number: number | null;
          sheet_name: string | null;
          cell_range: string | null;
          content_text: string;
          vector_similarity: string;
          lexical_rank: string;
          rrf_score: string;
        }>;
      }>(`/api/v1/knowledge/search?q=${encodeURIComponent(ragSubmitted)}&limit=5`),
  });

  const done = (msg: string) => {
    setError(null);
    setNotice(msg);
    void qc.invalidateQueries({ queryKey: ['kb-documents'] });
    void qc.invalidateQueries({ queryKey: ['kb-review'] });
    void qc.invalidateQueries({ queryKey: ['kb-rag-search'] });
  };
  const fail = (err: Error) => {
    setNotice(null);
    setError(err.message);
  };

  const createMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ quality: { status: string } }>('/api/v1/knowledge/documents', {
        method: 'POST',
        body: JSON.stringify({ title, contentMarkdown: content, documentType: 'POLICY', allowedRoles: roles, allowedChannels: channels, classification }),
      }),
    onSuccess: (r) => {
      setPanel('none');
      setTitle('');
      setContent('');
      done(`Borrador creado (${QUALITY_LABEL[r.quality.status] ?? r.quality.status}). Envíalo a revisión; otra persona debe aprobarlo.`);
    },
    onError: fail,
  });

  const uploadMutation = useMutation({
    mutationFn: () => {
      const fd = new FormData();
      fd.append('metadata', JSON.stringify({
        title, classification, allowedRoles: roles, allowedChannels: channels, documentType: 'POLICY',
        ...(validTo ? { validTo: new Date(`${validTo}T23:59:59`).toISOString() } : {}),
      }));
      fd.append('file', file as File);
      return apiFetch<{ format: string; sha256: string }>('/api/v1/knowledge/uploads', { method: 'POST', body: fd });
    },
    onSuccess: (r) => {
      setPanel('none');
      setFile(null);
      setTitle('');
      done(`Archivo ${r.format} recibido (SHA-256 ${r.sha256.slice(0, 12)}…). Antivirus y extracción en curso; la tabla se actualiza sola.`);
    },
    onError: fail,
  });

  const lifecycleMutation = useMutation({
    mutationFn: ({ id, action, body }: { id: string; action: 'submit-review' | 'approve' | 'publish' | 'revoke'; body?: object }) =>
      apiFetch(`/api/v1/knowledge/documents/${id}/${action}`, { method: 'POST', body: JSON.stringify(body ?? {}) }),
    onSuccess: (_data, vars) => {
      setAckReason('');
      done(`Listo: ${({ 'submit-review': 'enviado a revisión', approve: 'aprobado', publish: 'publicado', revoke: 'retirado' } as Record<string, string>)[vars.action] ?? vars.action}.`);
    },
    onError: fail,
  });

  const downloadMutation = useMutation({
    mutationFn: (versionId: string) =>
      apiFetch<{ url: string; sha256: string; expiresAt: string }>(`/api/v1/knowledge/versions/${versionId}/original/download-grant`, { method: 'POST' }),
    onSuccess: (g) => {
      // Enlace de un solo uso y corta duración: el navegador lo descarga como adjunto
      const a = document.createElement('a');
      a.href = apiUrl(g.url);
      a.rel = 'noopener';
      a.click();
      setNotice(`Descarga iniciada. Verifica el SHA-256: ${g.sha256}`);
    },
    onError: fail,
  });

  const aclPicker = (
    <div className="grid gap-3 sm:grid-cols-3">
      <fieldset>
        <legend className="text-xs font-medium text-slate-700">Roles que pueden consultarlo (ACL)</legend>
        {ROLES.map((r) => (
          <label key={r} className="mr-3 inline-flex items-center gap-1 text-xs">
            <input type="checkbox" checked={roles.includes(r)} onChange={() => setRoles(toggle(roles, r))} /> {humanize(r)}
          </label>
        ))}
      </fieldset>
      <fieldset>
        <legend className="text-xs font-medium text-slate-700">Canales</legend>
        {CHANNELS.map((c) => (
          <label key={c} className="mr-3 inline-flex items-center gap-1 text-xs">
            <input type="checkbox" checked={channels.includes(c)} onChange={() => setChannels(toggle(channels, c))} /> {humanize(c)}
          </label>
        ))}
      </fieldset>
      <div>
        <label className="block text-xs font-medium text-slate-700" htmlFor="kb-class">Clasificación</label>
        <select id="kb-class" value={classification} onChange={(e) => setClassification(e.target.value)} className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1 text-xs">
          {['PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'RESTRICTED'].map((c) => <option key={c} value={c}>{humanize(c)}</option>)}
        </select>
      </div>
    </div>
  );

  const r = reviewQuery.data;
  const warnings = r?.version.quality_status === 'WARNINGS';

  return (
    <div>
      <PageHeader
        title="Base de conocimiento"
        subtitle="Documentos oficiales que usan asesores y asistente. Cada archivo pasa por antivirus y extracción aislada; quien redacta no aprueba su propio documento y cada publicación queda como versión que no se modifica."
        actions={canEdit ? (
          <>
            <button type="button" onClick={() => setPanel(panel === 'upload' ? 'none' : 'upload')}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-sm font-semibold text-white hover:bg-indigo-500">
              <FileUp className="h-4 w-4" /> Cargar archivo
            </button>
            <button type="button" onClick={() => setPanel(panel === 'markdown' ? 'none' : 'markdown')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-300 px-3.5 py-2 text-sm font-semibold text-indigo-700 hover:bg-indigo-50">
              <Plus className="h-4 w-4" /> Redactar en Markdown
            </button>
          </>
        ) : undefined}
      />

      <NoticeBanner title="Embeddings: integración pendiente">
        Los vectores son deterministas de desarrollo (<span className="font-mono">DEV_DETERMINISTIC_1536_V0</span>), no de un modelo de
        embeddings. La recuperación combina ese vector con búsqueda léxica; el proveedor real se conectará en la Fase 7. Los documentos
        marcados «Demo» son datos de ejemplo cuyo procesamiento original no se verificó.
      </NoticeBanner>

      {error && <ErrorBanner message={error} />}
      {notice && (
        <div className="mb-4 flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
          <CheckCircle2 className="h-4 w-4 text-emerald-600" />
          <span className="break-all">{notice}</span>
        </div>
      )}

      {panel === 'upload' && (
        <form onSubmit={(e) => { e.preventDefault(); if (file) uploadMutation.mutate(); }} className="mb-6 space-y-3 rounded-xl border border-indigo-200 bg-white p-4">
          <p className="text-xs text-slate-600">
            Formatos: PDF, DOCX, XLSX, PPTX, CSV, TXT, Markdown y HTML. Se rechazan macros, ejecutables, archivos cifrados, tipos disfrazados y
            contenedores anómalos. Los PDF escaneados se marcan «requiere OCR» y no se publican (OCR no disponible en esta fase).
          </p>
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-slate-700" htmlFor="kb-title">Título</label>
              <input id="kb-title" required minLength={4} value={title} onChange={(e) => setTitle(e.target.value)} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700" htmlFor="kb-valid">Vigente hasta (opcional)</label>
              <input id="kb-valid" type="date" value={validTo} onChange={(e) => setValidTo(e.target.value)} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm" />
            </div>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700" htmlFor="kb-file">Archivo</label>
            <input id="kb-file" type="file" required accept={ACCEPT} onChange={(e) => setFile(e.target.files?.[0] ?? null)} className="mt-1 text-sm" />
          </div>
          {aclPicker}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setPanel('none')} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs">Cancelar</button>
            <button type="submit" disabled={uploadMutation.isPending || !file || roles.length === 0} className="rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white disabled:opacity-50">
              {uploadMutation.isPending ? 'Enviando…' : 'Cargar'}
            </button>
          </div>
        </form>
      )}

      {panel === 'markdown' && (
        <form onSubmit={(e) => { e.preventDefault(); createMutation.mutate(); }} className="mb-6 space-y-3 rounded-xl border border-indigo-200 bg-white p-4">
          <div>
            <label className="block text-xs font-medium text-slate-700" htmlFor="kb-md-title">Título del documento</label>
            <input id="kb-md-title" required minLength={4} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Ej: Política de reversión de comisiones 2026"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm" />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700" htmlFor="kb-md">Contenido Markdown</label>
            <textarea id="kb-md" required minLength={15} rows={4} value={content} onChange={(e) => setContent(e.target.value)}
              placeholder="Usa títulos (# Título) para separar secciones. Otra persona deberá aprobarlo." className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm" />
          </div>
          {aclPicker}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setPanel('none')} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs">Cancelar</button>
            <button type="submit" disabled={createMutation.isPending || roles.length === 0} className="rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white disabled:opacity-50">Guardar borrador</button>
          </div>
        </form>
      )}

      {reviewId && (
        <section aria-label="Revisión de la versión" className="mb-6 rounded-xl border border-slate-300 bg-white p-4">
          <div className="flex items-start justify-between gap-2">
            <h2 className="text-sm font-bold text-slate-900">
              Revisión: {r ? `${r.version.title} (v${r.version.version_number})` : '…'}
            </h2>
            <button type="button" aria-label="Cerrar revisión" onClick={() => setReviewId(null)} className="rounded p-1 hover:bg-slate-100"><X className="h-4 w-4" /></button>
          </div>
          {reviewQuery.isLoading && <LoadingState />}
          {reviewQuery.error && <ErrorBanner message={(reviewQuery.error as Error).message} />}
          {r && (
            <div className="mt-3 space-y-4 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge status={r.version.status} />
                <ExtractionChip mode={r.version.extraction_mode} />
                <Chip text={QUALITY_LABEL[r.version.quality_status] ?? r.version.quality_status} cls="bg-slate-50 text-slate-700 border-slate-200" />
                {r.version.is_demo && <Chip text="Demo" cls="bg-amber-50 text-amber-800 border-amber-200" />}
                <span className="text-slate-600">ACL: {r.version.allowed_roles.map((x) => humanize(x)).join(', ') || '— (sin ACL: no publicable)'}</span>
                {r.version.parser_version && <span className="font-mono text-slate-500">{r.version.parser_version}</span>}
                <span className={r.embeddings.isProduction ? 'text-emerald-700' : 'text-amber-800'}>
                  Embeddings: {r.embeddings.model} {r.embeddings.isProduction ? '' : '(desarrollo, integración pendiente)'}
                </span>
              </div>

              <div className="grid gap-3 lg:grid-cols-2">
                <div className="rounded-lg border border-slate-200">
                  <h3 className="border-b border-slate-200 bg-slate-50 px-3 py-1.5 font-semibold">Original</h3>
                  <div className="space-y-2 p-3">
                    {r.sourceFile ? (
                      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                        <dt className="text-slate-500">Archivo</dt><dd className="break-all">{r.sourceFile.original_file_name}</dd>
                        <dt className="text-slate-500">Formato real</dt><dd>{r.sourceFile.detected_format} · {Number(r.sourceFile.size_bytes).toLocaleString('es')} bytes</dd>
                        <dt className="text-slate-500">SHA-256</dt><dd className="break-all font-mono">{r.sourceFile.sha256}</dd>
                        <dt className="text-slate-500">Antivirus</dt>
                        <dd>
                          <StatusBadge status={r.sourceFile.av_result} /> {r.sourceFile.av_engine} {r.sourceFile.av_engine_version}
                          {r.sourceFile.av_signature && <span className="ml-1 text-rose-700">Firma: {r.sourceFile.av_signature}</span>}
                        </dd>
                      </dl>
                    ) : (
                      <p className="text-slate-600">
                        {r.version.source_kind === 'MANUAL_MARKDOWN' ? 'Redactado en Knowledge Studio (original Markdown cifrado).' : 'Dato heredado o de demostración: sin archivo original almacenado.'}
                      </p>
                    )}
                    <ScrollArea label="Texto original extraído" className="max-h-80 space-y-2 overflow-y-auto">
                      {r.originalUnits.map((u) => (
                        <div key={u.id} className="rounded border border-slate-100 p-2">
                          <p className="font-semibold text-slate-700">{u.label} <span className="font-normal text-slate-500">({u.charCount} caracteres)</span></p>
                          <pre className="mt-1 whitespace-pre-wrap text-[11px] text-slate-700">{u.text || '— sin texto —'}</pre>
                        </div>
                      ))}
                    </ScrollArea>
                  </div>
                </div>
                <div className="rounded-lg border border-slate-200">
                  <h3 className="border-b border-slate-200 bg-slate-50 px-3 py-1.5 font-semibold">Markdown normalizado</h3>
                  <ScrollArea label="Markdown normalizado" className="max-h-[28rem] overflow-y-auto"><pre className="whitespace-pre-wrap p-3 text-[11px] text-slate-800">{r.markdown || '— sin contenido extraído —'}</pre></ScrollArea>
                </div>
              </div>

              <div>
                <h3 className="font-semibold text-slate-800">Control de calidad</h3>
                {(r.version.quality_findings ?? []).length === 0 ? (
                  <p className="text-emerald-700">Sin hallazgos.</p>
                ) : (
                  <ul className="mt-1 space-y-0.5">
                    {r.version.quality_findings.map((f, i) => (
                      <li key={`${f.code}-${i}`} className={SEVERITY_CLS[f.severity] ?? ''}>
                        <Code value={f.severity} /> · <Code value={f.code} />{f.detail ? ` — ${f.detail}` : ''}
                      </li>
                    ))}
                  </ul>
                )}
                {r.version.quality_ack_reason && <p className="mt-1 text-slate-600">Advertencias reconocidas: {r.version.quality_ack_reason}</p>}
              </div>

              <div>
                <h3 className="font-semibold text-slate-800">Fragmentos indexados ({r.chunks.length})</h3>
                <ScrollArea label="Fragmentos indexados" className="max-h-64 overflow-y-auto">
                  <table className="min-w-full text-left">
                    <thead className="text-slate-500"><tr><th className="pr-2">#</th><th className="pr-2">Sección</th><th className="pr-2">Ubicación en el original</th><th>Contenido</th></tr></thead>
                    <tbody>
                      {r.chunks.map((c) => (
                        <tr key={c.id} className={c.is_active ? '' : 'text-slate-500 line-through'}>
                          <td className="pr-2 align-top">{c.chunk_index}</td>
                          <td className="pr-2 align-top">{c.section_title}</td>
                          <td className="pr-2 align-top whitespace-nowrap">{locatorText(c)}</td>
                          <td className="align-top">{c.content_preview}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </ScrollArea>
              </div>

              <div className="flex flex-wrap items-end gap-2 border-t border-slate-200 pt-3">
                {(r.sourceFile?.status === 'CLEAN' || r.version.source_kind === 'MANUAL_MARKDOWN') && (
                  <button type="button" onClick={() => downloadMutation.mutate(r.version.id)} disabled={downloadMutation.isPending}
                    className="inline-flex items-center gap-1 rounded border border-slate-300 px-2 py-1 font-medium hover:bg-slate-50">
                    <Download className="h-3.5 w-3.5" /> Descargar original (enlace de un solo uso)
                  </button>
                )}
                {canPublish && r.version.status === 'IN_REVIEW' && (
                  <>
                    {warnings && (
                      <label className="flex-1 text-amber-900">
                        Motivo para aprobar pese a las advertencias
                        <input value={ackReason} onChange={(e) => setAckReason(e.target.value)} minLength={10}
                          className="mt-1 w-full rounded border border-amber-300 px-2 py-1" placeholder="Explica por qué las advertencias no afectan el uso del documento" />
                      </label>
                    )}
                    <button type="button" disabled={warnings && ackReason.trim().length < 10}
                      onClick={() => lifecycleMutation.mutate({ id: r.version.document_id, action: 'approve',
                        body: warnings ? { acknowledgeQualityWarnings: true, reason: ackReason.trim() } : {} })}
                      className="rounded bg-indigo-600 px-3 py-1 font-semibold text-white disabled:opacity-50">
                      {warnings ? 'Aprobar reconociendo advertencias' : 'Aprobar (SoD)'}
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {/* Prueba de recuperación híbrida */}
      <div className="mb-6 rounded-xl border border-indigo-200 bg-white p-4">
        <h2 className="flex items-center gap-2 text-sm font-bold text-indigo-950">
          <Search className="h-4 w-4 text-indigo-600" />
          Prueba de búsqueda (<code>knowledge.search_chunks_hybrid</code>: filtros de tenant, ACL, estado y vigencia antes de ordenar)
        </h2>
        <form onSubmit={(e) => { e.preventDefault(); setRagSubmitted(ragQuery); }} className="mt-3 flex gap-2">
          <input type="text" value={ragQuery} onChange={(e) => setRagQuery(e.target.value)} placeholder="Pregunta como lo haría un cliente o asesor…"
            className="flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm" />
          <button type="submit" className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-500">Buscar</button>
        </form>
        {ragSearchQuery.data && (
          <div className="mt-4 space-y-2">
            <p className="text-xs text-slate-500">
              Vector: <span className="font-mono">{ragSearchQuery.data.embeddingModel}</span>
              {!ragSearchQuery.data.embeddingIsProduction && <span className="text-amber-800"> (desarrollo, no productivo)</span>} • Roles ACL:{' '}
              <span title={ragSearchQuery.data.aclRolesApplied.join(', ')}>{ragSearchQuery.data.aclRolesApplied.map(humanize).join(', ')}</span>
            </p>
            {ragSearchQuery.data.results.length === 0 ? (
              <p className="flex items-center gap-1.5 text-xs text-amber-700">
                <ShieldAlert className="h-4 w-4" /> Sin fragmentos publicados vigentes para esta consulta (la IA debe abstenerse).
              </p>
            ) : (
              ragSearchQuery.data.results.map((x) => (
                <div key={x.chunk_id} className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-bold text-slate-900">
                      {x.document_title} (v{x.version_number}) — {x.section_title}
                      {x.page_number ? ` · pág. ${x.page_number}` : ''}{x.sheet_name ? ` · hoja «${x.sheet_name}»` : ''}{x.cell_range ? ` ${x.cell_range}` : ''}
                    </span>
                    <span className="font-mono text-[11px] text-indigo-700">RRF: {x.rrf_score} | Vec: {x.vector_similarity} | Lex: {x.lexical_rank}</span>
                  </div>
                  <p className="mt-1 text-slate-700">{x.content_text}</p>
                </div>
              ))
            )}
          </div>
        )}
      </div>

      {docsQuery.isLoading ? (
        <LoadingState />
      ) : (
        <ScrollArea label="Documentos" className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="min-w-full divide-y divide-slate-200 text-sm">
            <thead className="bg-slate-50 text-left text-xs font-semibold uppercase text-slate-500">
              <tr>
                <th className="px-4 py-3">Documento</th>
                <th className="px-4 py-3">Tipo / confidencialidad</th>
                <th className="px-4 py-3">Estado</th>
                <th className="px-4 py-3">Origen del texto</th>
                <th className="px-4 py-3">Redactó / aprobó</th>
                <th className="px-4 py-3">Fragmentos</th>
                <th className="px-4 py-3">Acciones</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {(docsQuery.data?.items ?? []).map((doc) => (
                <tr key={doc.id} className="hover:bg-slate-50">
                  <td className="px-4 py-3">
                    <p className="flex items-center gap-1.5 font-semibold text-slate-900">
                      <BookOpen className="h-3.5 w-3.5 text-indigo-600" /> {doc.title}
                      {doc.is_demo && <Chip text="Demo" cls="bg-amber-50 text-amber-800 border-amber-200" title="Dato de ejemplo: su procesamiento original no se verificó" />}
                    </p>
                    <p className="font-mono text-xs text-slate-500">{doc.document_code} • v{doc.version_number}{doc.detected_format ? ` • ${doc.detected_format}` : ''}</p>
                  </td>
                  <td className="px-4 py-3 text-xs">{humanize(doc.document_type)} / <span>{humanize(doc.classification)}</span></td>
                  <td className="px-4 py-3"><StatusBadge status={doc.version_status} /></td>
                  <td className="space-y-1 px-4 py-3 text-xs">
                    <ExtractionChip mode={doc.extraction_mode} />
                    <div className="text-slate-600">{QUALITY_LABEL[doc.quality_status ?? ''] ?? doc.quality_status ?? '—'}</div>
                    {doc.source_file_status && (
                      <div className={doc.source_file_status === 'QUARANTINED' ? 'font-semibold text-rose-700' : 'text-slate-500'}>
                        Antivirus: {humanize(doc.av_result ?? 'PENDING')}{doc.source_file_status === 'QUARANTINED' ? ' — en cuarentena' : ''}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-3 text-xs text-slate-600">
                    <div>Autor: {doc.created_by_name ?? '—'}</div>
                    <div>Aprobó: {doc.approved_by_name ?? 'Pendiente'}</div>
                  </td>
                  <td className="px-4 py-3 font-mono text-xs">{doc.active_chunks}</td>
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap gap-1">
                      {(canEdit || canPublish) && doc.latest_version_id && (
                        <button type="button" onClick={() => setReviewId(doc.latest_version_id)} className="rounded bg-slate-100 px-2 py-1 text-xs font-medium text-slate-800 hover:bg-slate-200">
                          Revisar
                        </button>
                      )}
                      {canEdit && doc.version_status === 'DRAFT' && doc.quality_status !== 'BLOCKED' && (
                        <button type="button" onClick={() => lifecycleMutation.mutate({ id: doc.id, action: 'submit-review' })}
                          className="rounded bg-amber-100 px-2 py-1 text-xs font-medium text-amber-800 hover:bg-amber-200">Enviar revisión</button>
                      )}
                      {canPublish && doc.version_status === 'IN_REVIEW' && doc.quality_status !== 'WARNINGS' && (
                        <button type="button" onClick={() => lifecycleMutation.mutate({ id: doc.id, action: 'approve' })}
                          className="rounded bg-indigo-100 px-2 py-1 text-xs font-medium text-indigo-800 hover:bg-indigo-200">Aprobar (SoD)</button>
                      )}
                      {canPublish && doc.version_status === 'APPROVED' && (
                        <button type="button" onClick={() => lifecycleMutation.mutate({ id: doc.id, action: 'publish' })}
                          className="rounded bg-emerald-100 px-2 py-1 text-xs font-medium text-emerald-800 hover:bg-emerald-200">Publicar</button>
                      )}
                      {canPublish && doc.version_status === 'PUBLISHED' && (
                        <button type="button" onClick={() => lifecycleMutation.mutate({ id: doc.id, action: 'revoke' })}
                          className="rounded bg-rose-100 px-2 py-1 text-xs font-medium text-rose-800 hover:bg-rose-200">Revocar</button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollArea>
      )}
    </div>
  );
}
