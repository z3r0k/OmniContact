import React, { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowRightLeft,
  FileText,
  MessageSquare,
  Route,
  Send,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
} from 'lucide-react';
import { apiFetch, can } from '../api/client';
import { ErrorBanner, LoadingState, NoticeBanner, PageHeader, StatusBadge, SuccessBanner } from '../components/UiPrimitives';
import { useAuth } from '../context/AuthContext';
import { useRealtime, useRealtimeEvent } from '../realtime/RealtimeContext';
import { AcwPanel, AcwRecord, Contact360Panel, CopilotResult, CopilotSuggestion, Handoff, HandoffPanel } from './agent/DesktopPanels';
import { deliveryText, MessageThread, ThreadMessage, ThreadPage } from './agent/MessageThread';
import {
  CHANNEL_OPTIONS,
  CONVERSATION_STATUS_OPTIONS,
  explainRoutingReason,
  humanize,
  PRESENCE_OPTIONS,
} from '../i18n/labels';
import { ScrollArea } from '../components/ScrollArea';

interface ConversationListItem {
  id: string;
  contact_id: string;
  contact_name: string;
  channel_type: string;
  status: string;
  priority: string;
  queue_id: string | null;
  queue_name: string | null;
  assigned_agent_name: string | null;
  detected_intent: string | null;
  is_bot_handled: boolean;
  blocking_work_items: number;
  started_at: string;
  /** Fase 9: segundos en espera (desde que entró a cola) y objetivo de SLA. */
  waited_sec?: number;
  sla_target_sec?: number | null;
}

const OPEN_STATUSES = new Set(['NEW', 'CLASSIFYING', 'BOT_ACTIVE', 'WAITING_HUMAN', 'QUEUED', 'TRANSFERRED', 'REOPENED']);
/** Mismo criterio que el filtro del servidor: vencido > objetivo; en riesgo ≥ 80 %. */
function slaState(item: ConversationListItem): 'BREACHED' | 'AT_RISK' | null {
  if (!item.sla_target_sec || item.waited_sec == null || !OPEN_STATUSES.has(item.status)) return null;
  if (item.waited_sec > item.sla_target_sec) return 'BREACHED';
  if (item.waited_sec >= item.sla_target_sec * 0.8) return 'AT_RISK';
  return null;
}
const PRIORITY_OPTIONS = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];

interface AiInteraction {
  id: string;
  intent: string;
  risk_level: string;
  automation_level: string;
  proposed_action: string;
  answer_draft: string;
  groundedness_score: string | null;
  auto_sent: boolean;
  abstained: boolean;
  approved_by_user_id: string | null;
  final_sent_text?: string | null;
  rejected_by_user_id?: string | null;
  block_reasons?: string[] | null;
  engine_mode?: string | null;
  telemetry_status?: string | null;
  data_origin?: string | null;
  citations: Array<{
    id: string;
    sectionLocator: string | null;
    pageLocator: string | null;
    snippet: string;
    retrievalScore: number;
    documentTitle?: string | null;
    versionNumber?: number | null;
    locatorText?: string | null;
    snippetVerification?: string | null;
  }>;
}

/** Fase 7: modo del motor en lenguaje llano (sin LLM no se presenta como «IA generativa»). */
const ENGINE_LABEL: Record<string, string> = {
  LLM_GROUNDED: 'Modelo de lenguaje con fuentes verificadas',
  EXTRACTIVE_RULES: 'Extracto de la base de conocimiento (sin modelo de lenguaje)',
  NO_GENERATION: 'Sin generación',
};
const SEED_ORIGINS = new Set(['SEED_DEMO', 'SYNTHETIC_DEV']);

/** Localizador real de la cita; nunca se inventa (si no hay, se dice). */
function citationSource(c: AiInteraction['citations'][number]): string {
  const doc = c.documentTitle ? `${c.documentTitle}${c.versionNumber ? ` (v${c.versionNumber})` : ''}` : 'Documento';
  const where = c.locatorText ?? [c.sectionLocator, c.pageLocator].filter(Boolean).join(' · ');
  return where ? `${doc} — ${where}` : `${doc} — sin localizador de página o sección`;
}

interface ConversationDetail {
  conversation: ConversationListItem & {
    context_summary?: string;
    organization_name?: string;
    talk_duration_sec: number;
    acw_duration_sec: number;
  };
  messages: ThreadMessage[];
  messagesPage?: ThreadPage;
  aiInteractions: AiInteraction[];
  workItems: Array<{ id: string; title: string; priority: string; is_blocking_closure: boolean; status: string }>;
  acw: (AcwRecord & { final_disposition: string | null }) | null;
  handoffs?: Handoff[];
  sentimentEvents: Array<{ id: string; sentiment_label: string; frustration_score: string | null; urgency_score: string | null; message_id: string | null }>;
}

interface RoutingResult {
  conversationStatus: string;
  selectedAgent: { userId: string; fullName: string; score: number } | null;
  decision: { reason_codes: string[]; fallback_used: boolean };
  candidates: Array<{ userId: string; fullName: string; eligible: boolean; exclusionReasons: string[]; score: number | null }>;
}

const DRAFT_KEY = (id: string) => `omnicontact_draft_${id}`;
/** F13-14: sugerencia en la que se basa el borrador; se guarda junto a él. */
const DRAFT_AI_KEY = (id: string) => `omnicontact_draft_ai_${id}`;

function readDraft(key: string | null): string {
  if (!key) return '';
  try {
    return sessionStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

const PENDING_DELIVERY = new Set(['QUEUED', 'SENDING']);
/** Mientras un mensaje recién enviado siga en cola se vuelve a preguntar; después, solo al volver a la ventana. */
const DELIVERY_WATCH_MS = 120_000;

export function AgentInboxPage() {
  const qc = useQueryClient();
  const { user } = useAuth();
  const [statusFilter, setStatusFilter] = useState('');
  const [channelFilter, setChannelFilter] = useState('');
  const [search, setSearch] = useState('');
  const [priorityFilter, setPriorityFilter] = useState('');
  const [queueFilter, setQueueFilter] = useState('');
  const [slaFilter, setSlaFilter] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [replyText, setReplyText] = useState('');
  const [replyAiId, setReplyAiId] = useState('');
  const [copilotQuery, setCopilotQuery] = useState('');
  const [copilotResult, setCopilotResult] = useState<CopilotResult | null>(null);
  const [show360, setShow360] = useState(false);
  const [presence, setPresence] = useState('');
  const { status: rtStatus, browserOnline } = useRealtime();
  const canHandle = can(user, 'conversation.inbox.handle');
  const canRoute = can(user, 'conversation.inbox.handle', 'routing.decisions.override');
  const canSee360 = can(user, 'crm.contacts.read');
  const [routing, setRouting] = useState<RoutingResult | null>(null);
  const [showTransfer, setShowTransfer] = useState(false);
  const [transferQueue, setTransferQueue] = useState('');
  const [transferNote, setTransferNote] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const prevActive = useRef<string | null>(null);

  const listQuery = useQuery({
    queryKey: ['conversations', statusFilter, channelFilter, search, priorityFilter, queueFilter, slaFilter],
    queryFn: () => {
      const qs = new URLSearchParams({ limit: '30' });
      if (statusFilter) qs.set('status', statusFilter);
      if (channelFilter) qs.set('channelType', channelFilter);
      if (search) qs.set('search', search);
      if (priorityFilter) qs.set('priority', priorityFilter);
      if (queueFilter) qs.set('queueId', queueFilter);
      if (slaFilter) qs.set('sla', slaFilter);
      return apiFetch<{ items: ConversationListItem[]; total: number }>(`/api/v1/conversations?${qs.toString()}`);
    },
    // Fase 9: con tiempo real los cambios llegan por WebSocket; el sondeo queda como respaldo
    refetchInterval: rtStatus === 'online' ? 120_000 : 30_000,
  });

  const activeId = selectedId ?? listQuery.data?.items[0]?.id ?? null;

  // El texto no enviado se conserva por conversación (no se pierde si falla el envío o se cambia de chat).
  useEffect(() => {
    if (prevActive.current !== activeId) {
      setReplyText(readDraft(activeId && DRAFT_KEY(activeId)));
      setReplyAiId(readDraft(activeId && DRAFT_AI_KEY(activeId)));
      setRouting(null);
      setShowTransfer(false);
      setCopilotResult(null);
      setShow360(false);
      prevActive.current = activeId;
    }
  }, [activeId]);
  useEffect(() => {
    if (!activeId) return;
    try {
      if (replyText) sessionStorage.setItem(DRAFT_KEY(activeId), replyText);
      else sessionStorage.removeItem(DRAFT_KEY(activeId));
      if (replyText && replyAiId) sessionStorage.setItem(DRAFT_AI_KEY(activeId), replyAiId);
      else sessionStorage.removeItem(DRAFT_AI_KEY(activeId));
    } catch {
      /* almacenamiento no disponible: se ignora */
    }
  }, [replyText, replyAiId, activeId]);

  const detailQuery = useQuery({
    queryKey: ['conversation-detail', activeId],
    enabled: Boolean(activeId),
    queryFn: () => apiFetch<ConversationDetail>(`/api/v1/conversations/${activeId}`),
    refetchInterval: (q) => {
      const waiting = (q.state.data?.messages ?? []).some((m) =>
        PENDING_DELIVERY.has(m.delivery_status ?? '') && Date.now() - new Date(m.sent_at).getTime() < DELIVERY_WATCH_MS);
      return waiting ? 5_000 : false;
    },
  });

  const queuesQuery = useQuery({
    queryKey: ['workforce-queues'],
    enabled: can(user, 'conversation.monitor', 'wfm.forecast.manage'),
    queryFn: () => apiFetch<{ queues: Array<{ id: string; name: string }> }>('/api/v1/workforce/overview'),
  });

  const ok = (msg: string) => {
    setActionError(null);
    setActionSuccess(msg);
  };
  const fail = (err: Error) => {
    setActionSuccess(null);
    setActionError(err.message);
  };
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['conversation-detail', activeId] });
    void qc.invalidateQueries({ queryKey: ['conversations'] });
  };

  // Fase 9: si te quitan la conversación abierta (transferencia, override, reasignación), se avisa y se suelta
  useRealtimeEvent('conversation.unassigned', (p) => {
    if (p.conversationId && p.conversationId === activeId) {
      setSelectedId(null);
      setActionSuccess(null);
      setActionError(`La conversación que tenías abierta fue reasignada (${humanize(String(p.reason ?? 'cambio de asignación'))}). Tu borrador se conserva.`);
    }
  });

  const queueOptions = queuesQuery.data?.queues
    ?? Array.from(new Map((listQuery.data?.items ?? []).filter((i) => i.queue_id).map((i) => [i.queue_id!, { id: i.queue_id!, name: i.queue_name ?? 'Cola' }])).values());
  const actionsBlocked = !browserOnline;

  const presenceMutation = useMutation({
    mutationFn: (presenceState: string) =>
      apiFetch<{ is_routable: boolean }>('/api/v1/workforce/presence', { method: 'POST', body: JSON.stringify({ presenceState }) }),
    onSuccess: (data, state) =>
      ok(`Tu estado ahora es "${humanize(state)}". ${data.is_routable ? 'Puedes recibir conversaciones.' : 'No recibirás conversaciones nuevas.'}`),
    onError: fail,
  });

  // Fase 10 (ampliación): latido del escritorio. Sin latidos durante el plazo del servidor (2 min), el
  // worker cierra la presencia en el último latido y el asesor deja de recibir conversaciones.
  useEffect(() => {
    if (!presence || presence === 'OFFLINE') return undefined;
    const beat = async () => {
      try {
        const r = await apiFetch<{ presenceState: string; active: boolean; timedOut?: boolean }>('/api/v1/workforce/presence/heartbeat', { method: 'POST' });
        if (!r.active) {
          setPresence('');
          fail(new Error(r.timedOut
            ? 'Se te marcó desconectado por inactividad. Vuelve a elegir tu estado para recibir conversaciones.'
            : 'Tu presencia no está activa. Elige tu estado para recibir conversaciones.'));
        }
      } catch {
        // Sin red: el próximo latido lo reintenta; si se supera el plazo, el servidor cerrará la presencia
      }
    };
    const timer = window.setInterval(() => void beat(), 30_000);
    return () => window.clearInterval(timer);
  }, [presence]);

  const sendMutation = useMutation({
    mutationFn: (bodyText: string) =>
      apiFetch<{ delivery: { status: string; blockReason: string | null } | null }>(`/api/v1/conversations/${activeId}/messages`, {
        method: 'POST',
        body: JSON.stringify({ bodyText, contentType: 'TEXT', ...(replyAiId ? { aiInteractionId: replyAiId } : {}) }),
      }),
    onSuccess: (data) => {
      setReplyText('');
      setReplyAiId('');
      // El servidor dice qué pasó con la entrega: guardar el mensaje no es enviarlo
      const st = data.delivery?.status;
      if (st === 'BLOCKED') fail(new Error(`${deliveryText(st, data.delivery?.blockReason).text}. El texto quedó guardado en la conversación.`));
      else if (st === 'QUEUED') ok('Mensaje en cola de envío. Su estado aparece debajo del mensaje.');
      else if (st === 'SENT') ok('Mensaje enviado al cliente.');
      else ok('Mensaje guardado en la conversación.');
      refresh();
    },
    onError: fail,
  });

  const statusMutation = useMutation({
    mutationFn: (action: 'resolve' | 'close' | 'reopen') => apiFetch(`/api/v1/conversations/${activeId}/${action}`, { method: 'POST' }),
    onSuccess: (_d, action) => {
      ok({ resolve: 'Conversación marcada como resuelta.', close: 'Conversación cerrada.', reopen: 'Conversación reabierta.' }[action]);
      refresh();
    },
    onError: fail,
  });

  const routeMutation = useMutation({
    mutationFn: () => apiFetch<RoutingResult>('/api/v1/routing/decisions', { method: 'POST', body: JSON.stringify({ conversationId: activeId }) }),
    onSuccess: (data) => {
      setRouting(data);
      ok(
        data.selectedAgent
          ? `Asignada a ${data.selectedAgent.fullName}.`
          : 'Ningún asesor cumple las reglas en este momento: la conversación quedó en cola.',
      );
      refresh();
    },
    onError: fail,
  });

  const transferMutation = useMutation({
    mutationFn: () =>
      apiFetch(`/api/v1/conversations/${activeId}/transfer`, {
        method: 'POST',
        body: JSON.stringify({ toQueueId: transferQueue, handoffContextSummary: transferNote, reasonCode: 'SPECIALIST_ESCALATION' }),
      }),
    onSuccess: () => {
      setShowTransfer(false);
      setTransferNote('');
      ok('Conversación transferida con su historial y la nota de contexto.');
      refresh();
    },
    onError: fail,
  });

  const copilotMutation = useMutation({
    mutationFn: () =>
      apiFetch<CopilotResult>('/api/v1/ai/copilot/suggest', {
        method: 'POST',
        body: JSON.stringify({
          conversationId: activeId,
          queryText: copilotQuery,
          channelType: detailQuery.data?.conversation.channel_type ?? 'WHATSAPP',
        }),
      }),
    onSuccess: (data) => {
      setCopilotResult(data);
      if (data.fallback) fail(new Error(data.message ?? 'El asistente no está disponible; atiende manualmente.'));
      else ok('Sugerencia lista. Revisa las advertencias y la lista de verificación antes de usarla.');
      refresh();
    },
    onError: fail,
  });

  const reviewMutation = useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'approve' | 'reject' }) =>
      apiFetch(`/api/v1/ai/answer/${id}/${action}`, {
        method: 'POST',
        body: action === 'reject' ? JSON.stringify({ reason: 'El asesor la descartó por no ser adecuada' }) : undefined,
      }),
    onSuccess: (_d, v) => {
      ok(v.action === 'approve' ? 'Sugerencia aprobada y copiada en tu respuesta. Todavía no se ha enviado.' : 'Sugerencia descartada; quedó registrado tu criterio.');
      refresh();
    },
    onError: fail,
  });

  const d = detailQuery.data;
  const hasBlockingTask = d?.workItems.some((w) => w.is_blocking_closure && !['RESOLVED', 'CLOSED', 'CANCELLED'].includes(w.status));

  return (
    <div>
      <PageHeader
        title="Mis conversaciones"
        subtitle={`Mostrando ${listQuery.data?.items.length ?? 0} de ${listQuery.data?.total ?? 0} conversaciones que puedes atender`}
        actions={
          can(user, 'conversation.inbox.handle') ? (
            <label className="flex items-center gap-2 text-sm text-slate-700">
              Mi estado:
              <select
                aria-label="Mi estado de disponibilidad"
                value={presence}
                onChange={(e) => {
                  setPresence(e.target.value);
                  if (e.target.value) presenceMutation.mutate(e.target.value);
                }}
                className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
              >
                <option value="">Seleccionar…</option>
                {PRESENCE_OPTIONS.map((p) => (
                  <option key={p} value={p}>{humanize(p)}</option>
                ))}
              </select>
            </label>
          ) : undefined
        }
      />

      {actionError && <ErrorBanner message={actionError} />}
      {actionSuccess && <SuccessBanner message={actionSuccess} />}
      {!browserOnline ? (
        <div role="alert" className="mb-3 rounded-lg border border-rose-200 bg-rose-50 p-2.5 text-xs text-rose-800">
          Tu equipo perdió la conexión a internet. Las acciones quedan deshabilitadas y tus borradores se conservan; se reanudará al volver la red.
        </div>
      ) : rtStatus === 'offline' ? (
        <div role="status" className="mb-3 rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-900">
          Sin conexión en tiempo real: reintentando. Mientras tanto la bandeja se actualiza cada 30 segundos.
        </div>
      ) : null}

      <div className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-white p-3">
        <input
          type="search"
          aria-label="Buscar conversaciones"
          placeholder="Buscar por nombre del cliente o motivo…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="min-w-[220px] flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
        />
        <select aria-label="Filtrar por estado" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm">
          <option value="">Todos los estados</option>
          {CONVERSATION_STATUS_OPTIONS.map((s) => (
            <option key={s} value={s}>{humanize(s)}</option>
          ))}
        </select>
        <select aria-label="Filtrar por canal" value={channelFilter} onChange={(e) => setChannelFilter(e.target.value)} className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm">
          <option value="">Todos los canales</option>
          {CHANNEL_OPTIONS.map((c) => (
            <option key={c} value={c}>{humanize(c)}</option>
          ))}
        </select>
        <select aria-label="Filtrar por cola" value={queueFilter} onChange={(e) => setQueueFilter(e.target.value)} className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm">
          <option value="">Todas las colas</option>
          {queueOptions.map((q) => (
            <option key={q.id} value={q.id}>{q.name}</option>
          ))}
        </select>
        <select aria-label="Filtrar por prioridad" value={priorityFilter} onChange={(e) => setPriorityFilter(e.target.value)} className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm">
          <option value="">Todas las prioridades</option>
          {PRIORITY_OPTIONS.map((p) => (
            <option key={p} value={p}>{humanize(p)}</option>
          ))}
        </select>
        <select aria-label="Filtrar por SLA" value={slaFilter} onChange={(e) => setSlaFilter(e.target.value)} className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm">
          <option value="">Cualquier SLA</option>
          <option value="BREACHED">SLA vencido</option>
          <option value="AT_RISK">SLA en riesgo</option>
          <option value="OK">SLA en tiempo</option>
        </select>
      </div>

      {listQuery.isLoading ? (
        <LoadingState label="Cargando conversaciones…" />
      ) : listQuery.isError ? (
        <ErrorBanner message={`No se pudieron cargar las conversaciones: ${(listQuery.error as Error).message}`} />
      ) : (listQuery.data?.items ?? []).length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-10 text-center text-sm text-slate-500">
          No tienes conversaciones pendientes con estos filtros. Marca tu estado como <strong>Disponible</strong> para recibir nuevas.
        </div>
      ) : (
        <div className="grid gap-4 xl:grid-cols-12">
          {/* Lista */}
          <div className="max-h-[72vh] space-y-2 overflow-y-auto rounded-xl border border-slate-200 bg-white p-3 xl:col-span-4" role="list" aria-label="Conversaciones">
            {(listQuery.data?.items ?? []).map((item) => (
              <button
                key={item.id}
                type="button"
                role="listitem"
                onClick={() => {
                  setSelectedId(item.id);
                  setActionError(null);
                  setActionSuccess(null);
                }}
                className={`w-full rounded-xl border p-3 text-left transition ${
                  activeId === item.id ? 'border-indigo-500 bg-indigo-50/50 ring-1 ring-indigo-500' : 'border-slate-200 hover:border-slate-300 hover:bg-slate-50'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-sm font-semibold text-slate-900">{item.contact_name}</span>
                  <StatusBadge status={item.status} />
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-600">
                  <span className="rounded bg-slate-100 px-1.5 py-0.5">{humanize(item.channel_type)}</span>
                  <span className="truncate text-indigo-700">{humanize(item.detected_intent ?? 'Sin clasificar')}</span>
                  {slaState(item) === 'BREACHED' && (
                    <span className="rounded bg-rose-100 px-1.5 py-0.5 font-medium text-rose-700">SLA vencido</span>
                  )}
                  {slaState(item) === 'AT_RISK' && (
                    <span className="rounded bg-amber-100 px-1.5 py-0.5 font-medium text-amber-800">SLA en riesgo</span>
                  )}
                  {item.blocking_work_items > 0 && (
                    <span className="inline-flex items-center gap-1 rounded bg-rose-100 px-1.5 py-0.5 font-medium text-rose-700">
                      <AlertTriangle className="h-3 w-3" aria-hidden="true" /> Tarea pendiente ({item.blocking_work_items})
                    </span>
                  )}
                </div>
              </button>
            ))}
          </div>

          {/* Conversación */}
          <div className="flex flex-col rounded-xl border border-slate-200 bg-white xl:col-span-5">
            {detailQuery.isError ? (
              <div className="p-4">
                <ErrorBanner message={`No se pudo abrir la conversación: ${(detailQuery.error as Error).message}`} />
                <button type="button" onClick={() => void detailQuery.refetch()} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50">
                  Reintentar
                </button>
              </div>
            ) : detailQuery.isLoading || !d ? (
              <LoadingState label="Abriendo conversación…" />
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 p-4">
                  <div>
                    <h2 className="text-base font-bold text-slate-900">{d.conversation.contact_name}</h2>
                    <p className="text-xs text-slate-500">
                      {humanize(d.conversation.channel_type)} • Cola: {d.conversation.queue_name ?? 'sin cola'} • Motivo:{' '}
                      {humanize(d.conversation.detected_intent ?? 'Sin clasificar')} • Asesor: {d.conversation.assigned_agent_name ?? 'sin asignar'}
                    </p>
                  </div>
                  {/* Fase 9: cada acción solo aparece con su permiso (el servidor vuelve a validarlo) y se deshabilita sin red */}
                  <div className="flex flex-wrap gap-1.5">
                    {canRoute && (
                      <button type="button" onClick={() => routeMutation.mutate()} disabled={routeMutation.isPending || actionsBlocked}
                        className="inline-flex items-center gap-1 rounded-lg border border-indigo-300 bg-indigo-50 px-2.5 py-1 text-xs font-medium text-indigo-800 hover:bg-indigo-100 disabled:opacity-50"
                        title="Busca al asesor disponible más adecuado según las reglas de la cola">
                        <Route className="h-3.5 w-3.5" aria-hidden="true" /> Asignar automáticamente
                      </button>
                    )}
                    {canHandle && queueOptions.length > 0 && (
                      <button type="button" onClick={() => setShowTransfer((v) => !v)} disabled={actionsBlocked}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50">
                        <ArrowRightLeft className="h-3.5 w-3.5" aria-hidden="true" /> Transferir
                      </button>
                    )}
                    {canHandle && (
                      <>
                        <button type="button" disabled={actionsBlocked} onClick={() => statusMutation.mutate('resolve')} className="rounded-lg border border-emerald-300 bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-800 hover:bg-emerald-100 disabled:opacity-50">
                          Marcar resuelta
                        </button>
                        <button type="button" disabled={actionsBlocked} onClick={() => statusMutation.mutate('close')} className="rounded-lg border border-slate-300 bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-800 hover:bg-slate-200 disabled:opacity-50">
                          Cerrar
                        </button>
                        <button type="button" disabled={actionsBlocked} onClick={() => statusMutation.mutate('reopen')} className="rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50">
                          Reabrir
                        </button>
                      </>
                    )}
                    {canSee360 && (
                      <button type="button" aria-expanded={show360} onClick={() => setShow360((v) => !v)}
                        className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-800 hover:bg-slate-50">
                        Ficha 360
                      </button>
                    )}
                  </div>
                </div>

                {show360 && canSee360 && (
                  <div className="mx-4 mt-3 rounded-lg border border-slate-200 p-3">
                    <Contact360Panel contactId={d.conversation.contact_id} currentConversationId={d.conversation.id} />
                  </div>
                )}

                {d.handoffs && d.handoffs.length > 0 && (
                  <div className="mx-4 mt-3">
                    <HandoffPanel handoff={d.handoffs[0]} />
                  </div>
                )}

                {showTransfer && queueOptions.length > 0 && (
                  <form
                    className="mx-4 mt-3 space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs"
                    onSubmit={(e) => {
                      e.preventDefault();
                      transferMutation.mutate();
                    }}
                  >
                    <label className="block font-medium text-slate-700">
                      Enviar a la cola
                      <select required value={transferQueue} onChange={(e) => setTransferQueue(e.target.value)} className="mt-1 w-full rounded border border-slate-300 px-2 py-1">
                        <option value="">Selecciona…</option>
                        {queueOptions.map((q) => (
                          <option key={q.id} value={q.id}>{q.name}</option>
                        ))}
                      </select>
                    </label>
                    <label className="block font-medium text-slate-700">
                      Nota para quien recibe (qué pasó y qué falta)
                      <textarea required minLength={5} rows={2} value={transferNote} onChange={(e) => setTransferNote(e.target.value)} className="mt-1 w-full rounded border border-slate-300 p-1.5" />
                    </label>
                    <button type="submit" disabled={transferMutation.isPending} className="rounded bg-indigo-600 px-3 py-1 font-semibold text-white disabled:opacity-50">
                      Confirmar transferencia
                    </button>
                  </form>
                )}

                {routing && (
                  <div className="mx-4 mt-3 rounded-lg border border-indigo-100 bg-indigo-50/50 p-3 text-xs text-slate-700">
                    <p className="font-semibold text-indigo-900">¿Por qué se asignó así?</p>
                    <ul className="mt-1 list-disc pl-4">
                      {routing.decision.reason_codes.map((r) => (
                        <li key={r}>{explainRoutingReason(r)}</li>
                      ))}
                    </ul>
                    <details className="mt-1">
                      <summary className="cursor-pointer text-indigo-700">Ver asesores evaluados ({routing.candidates.length})</summary>
                      <ul className="mt-1 space-y-0.5">
                        {routing.candidates.map((c) => (
                          <li key={c.userId}>
                            <strong>{c.fullName}</strong>: {c.eligible ? `apto (puntaje ${c.score})` : c.exclusionReasons.map(explainRoutingReason).join('; ')}
                          </li>
                        ))}
                      </ul>
                    </details>
                  </div>
                )}

                {d.conversation.context_summary && !(d.handoffs && d.handoffs.length > 0) && (
                  <div className="mx-4 mt-3 rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-xs text-slate-700">
                    <strong>Nota de transferencia:</strong> {d.conversation.context_summary}
                  </div>
                )}

                {hasBlockingTask && (
                  <div className="mx-4 mt-3 flex items-center gap-2 rounded-lg border border-rose-200 bg-rose-50 p-2.5 text-xs text-rose-800" role="alert">
                    <AlertTriangle className="h-4 w-4 shrink-0 text-rose-600" aria-hidden="true" />
                    <span>
                      Hay una <strong>tarea obligatoria pendiente</strong> asociada. No podrás cerrar la conversación hasta que se resuelva en “Solicitudes y seguimiento”.
                    </span>
                  </div>
                )}

                <MessageThread
                  key={d.conversation.id}
                  conversationId={d.conversation.id}
                  latest={d.messages}
                  latestPage={d.messagesPage}
                />

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (replyText.trim()) sendMutation.mutate(replyText.trim());
                  }}
                  className="flex gap-2 border-t border-slate-200 p-3"
                >
                  <input
                    type="text"
                    aria-label="Respuesta al cliente"
                    value={replyText}
                    onChange={(e) => {
                      setReplyText(e.target.value);
                      if (!e.target.value.trim()) setReplyAiId(''); // empieza de cero: ya no se basa en la sugerencia
                    }}
                    placeholder="Escribe tu respuesta al cliente…"
                    className="flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  />
                  <button
                    type="submit"
                    disabled={sendMutation.isPending || !replyText.trim() || actionsBlocked || !canHandle}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                  >
                    <Send className="h-4 w-4" aria-hidden="true" />
                    {sendMutation.isPending ? 'Enviando…' : 'Enviar'}
                  </button>
                </form>
                {replyAiId && replyText && (
                  <p className="px-3 pb-1 text-[11px] text-indigo-800">
                    Basada en una sugerencia del asistente; quedará registrado con el texto que envíes.{' '}
                    <button type="button" onClick={() => setReplyAiId('')} className="font-semibold underline">No la usé</button>
                  </p>
                )}
                <p className="px-3 pb-3 text-[11px] text-slate-500">
                  Debajo de cada mensaje verás si salió, si sigue en cola o por qué no se envió.
                </p>
              </>
            )}
          </div>

          {/* Asistente y cierre */}
          <div className="space-y-4 xl:col-span-3">
            <div className="rounded-xl border border-indigo-200 bg-white p-4">
              <h3 className="flex items-center gap-2 text-sm font-bold text-indigo-950">
                <Sparkles className="h-4 w-4 text-indigo-600" aria-hidden="true" />
                Asistente para el asesor
              </h3>
              <p className="mt-1 text-xs text-slate-500">
                Busca la respuesta en los documentos oficiales publicados y muestra de dónde sale. Si no encuentra respaldo, no inventa: te lo dice.
              </p>
              <NoticeBanner title="Modo de demostración">
                Aún no hay un modelo de IA contratado: las sugerencias citan textualmente el fragmento del documento.
              </NoticeBanner>
              <div className="mt-1 space-y-2">
                <textarea
                  rows={2}
                  aria-label="Pregunta para el asistente"
                  placeholder="Ej.: ¿Cuánto demora un reembolso por cobro duplicado?"
                  value={copilotQuery}
                  onChange={(e) => setCopilotQuery(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 p-2 text-xs"
                />
                <button
                  type="button"
                  disabled={!activeId || copilotMutation.isPending || copilotQuery.trim().length < 3 || actionsBlocked || !canHandle}
                  onClick={() => copilotMutation.mutate()}
                  className="w-full rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                >
                  {copilotMutation.isPending ? 'Buscando en la base de conocimiento…' : 'Sugerir respuesta'}
                </button>
              </div>

              {copilotResult && !copilotResult.fallback && (
                <div className="mt-3">
                  <CopilotSuggestion
                    key={copilotResult.interaction?.id ?? 'sugerencia'}
                    result={copilotResult}
                    disabled={actionsBlocked}
                    onInsert={(text) => {
                      setReplyText(text);
                      setReplyAiId(copilotResult.interaction?.id ?? '');
                      ok('Texto insertado en tu respuesta. Revísalo y envíalo tú; el asistente no envía nada.');
                    }}
                  />
                </div>
              )}

              <ScrollArea label="Sugerencias anteriores del asistente" className="mt-4 max-h-72 space-y-2.5 overflow-y-auto">
                {(d?.aiInteractions ?? []).slice(0, 3).map((ai) => (
                  <div key={ai.id} className="rounded-lg border border-indigo-100 bg-indigo-50/40 p-2.5 text-xs">
                    <div className="mb-1 flex flex-wrap items-center justify-between gap-1">
                      <StatusBadge status={ai.automation_level} />
                      {ai.auto_sent && <span className="text-[10px] text-indigo-700">Enviada por el asistente</span>}
                      {ai.data_origin && SEED_ORIGINS.has(ai.data_origin) && (
                        <span className="rounded bg-slate-200 px-1.5 text-[10px] text-slate-700">Demo</span>
                      )}
                    </div>
                    {ai.engine_mode && (
                      <p className="mb-1 text-[10px] text-slate-500">
                        {ENGINE_LABEL[ai.engine_mode] ?? humanize(ai.engine_mode)}
                        {ai.telemetry_status === 'UNAVAILABLE' ? ' · consumo no disponible' : ''}
                      </p>
                    )}
                    <p className="text-slate-800">{ai.answer_draft}</p>
                    {(ai.block_reasons ?? []).length > 0 && (ai.abstained || ai.automation_level !== 'LEVEL_B_ASSISTED') && (
                      <p className="mt-1 text-[10px] text-amber-800">Motivos: {(ai.block_reasons ?? []).map(humanize).join(', ')}</p>
                    )}
                    {ai.citations.length > 0 ? (
                      <div className="mt-2 rounded bg-white p-2 text-[11px] text-slate-600">
                        <p className="flex items-center gap-1 font-semibold text-indigo-700">
                          <FileText className="h-3 w-3" aria-hidden="true" /> Fuente: {citationSource(ai.citations[0])}
                        </p>
                        <p className="mt-0.5 line-clamp-2">“{ai.citations[0].snippet}”</p>
                      </div>
                    ) : (
                      <p className="mt-2 text-[11px] text-amber-800">Sin fuente que la respalde: no la uses como respuesta.</p>
                    )}
                    {ai.final_sent_text && !ai.auto_sent && <p className="mt-1 text-[11px] font-semibold text-emerald-800">Usada en un mensaje enviado</p>}
                    {!ai.abstained && ai.automation_level === 'LEVEL_B_ASSISTED' && !ai.auto_sent && !ai.final_sent_text && !ai.rejected_by_user_id && (
                      <div className="mt-2 flex gap-1.5">
                        <button type="button" onClick={() => {
                          setReplyText(ai.answer_draft);
                          setReplyAiId(ai.id);
                          if (!ai.approved_by_user_id) reviewMutation.mutate({ id: ai.id, action: 'approve' });
                        }} className="inline-flex items-center gap-1 rounded border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-emerald-800">
                          <ThumbsUp className="h-3 w-3" aria-hidden="true" /> Usar respuesta
                        </button>
                        <button type="button" onClick={() => {
                          if (replyAiId === ai.id) setReplyAiId('');
                          reviewMutation.mutate({ id: ai.id, action: 'reject' });
                        }} className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-0.5 text-slate-700">
                          <ThumbsDown className="h-3 w-3" aria-hidden="true" /> Descartar
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </ScrollArea>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <h3 className="flex items-center gap-2 text-sm font-bold text-slate-900">
                <MessageSquare className="h-4 w-4 text-emerald-600" aria-hidden="true" />
                Resumen de cierre
              </h3>
              <p className="mt-1 text-xs text-slate-500">
                El sistema arma un borrador solo con lo que ocurrió en la conversación. Tú lo revisas, corriges y confirmas.
              </p>
              {activeId && d && canHandle ? (
                <div className="mt-2">
                  <AcwPanel
                    key={activeId}
                    conversationId={activeId}
                    conversationStatus={d.conversation.status}
                    acw={d.acw}
                    disabled={actionsBlocked}
                    onDone={(msg) => { ok(msg); refresh(); }}
                  />
                </div>
              ) : (
                <p className="mt-2 text-xs text-slate-500">Necesitas permiso de atención para registrar el resumen de cierre.</p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
