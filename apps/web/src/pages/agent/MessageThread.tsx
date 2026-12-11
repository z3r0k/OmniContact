import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Bot, User } from 'lucide-react';
import { apiFetch } from '../../api/client';
import { explainDeliveryReason, humanize } from '../../i18n/labels';

export interface ThreadMessage {
  id: string;
  direction: string;
  sender_type: string;
  content_type: string;
  body_text: string;
  sent_at: string;
  ai_interaction_id?: string | null;
  /** Estado de la entrega al cliente; vacío si el mensaje no tiene una entrega registrada. */
  delivery_status?: string | null;
  delivery_reason?: string | null;
}
export interface ThreadPage {
  hasMore: boolean;
  before: string | null;
}
interface ThreadState {
  messages: ThreadMessage[];
  page: ThreadPage;
}

const NO_MORE: ThreadPage = { hasMore: false, before: null };

const SENDER_LABEL: Record<string, string> = {
  CONTACT: 'Cliente',
  HUMAN_AGENT: 'Asesor',
  AI_AGENT: 'Asistente virtual',
  SYSTEM: 'Sistema',
  SUPERVISOR: 'Supervisor',
};

/** F13-14: qué pasó con un mensaje saliente, en palabras de la operación. `bad` = el cliente no lo recibió o no se sabe. */
export function deliveryText(status: string, reason?: string | null): { text: string; bad: boolean } {
  const why = explainDeliveryReason(status === 'DLQ' ? 'RETRIES_EXHAUSTED' : reason);
  const withWhy = (t: string) => (why ? `${t}. ${why}` : t);
  switch (status) {
    case 'QUEUED': case 'SENDING': return { text: 'En cola: todavía no ha salido', bad: false };
    case 'SENT': return { text: 'Enviado', bad: false };
    case 'DELIVERED': return { text: 'Entregado', bad: false };
    case 'READ': return { text: 'Leído', bad: false };
    case 'BLOCKED': return { text: withWhy('No se envió'), bad: true };
    case 'UNCONFIRMED': return { text: withWhy('Envío sin confirmar'), bad: true };
    default: return { text: withWhy('El envío falló'), bad: true };
  }
}

/**
 * Une lo ya mostrado con la última página del servidor. Si no comparten ningún mensaje y el servidor
 * tiene más, entre ambas hay un hueco (llegaron más de una página sin conexión): se descarta lo viejo y
 * se vuelve a paginar desde la última página, en vez de mostrar una conversación incompleta sin avisar.
 */
export function mergeLatest(prev: ThreadState, latest: ThreadMessage[], page: ThreadPage = NO_MORE): ThreadState {
  const ids = new Set(latest.map((m) => m.id));
  const firstShared = prev.messages.findIndex((m) => ids.has(m.id));
  if (firstShared <= 0) return { messages: latest, page };
  // `latest` sustituye a las copias antiguas; delante queda solo lo que ya no cabe en la última página
  return { messages: [...prev.messages.filter((m) => !ids.has(m.id)), ...latest], page: prev.page };
}

function DeliveryNote({ status, reason }: { status: string; reason?: string | null }) {
  const d = deliveryText(status, reason);
  return <span title={reason ? `${status} · ${reason}` : status} className={d.bad ? 'font-semibold text-rose-700' : undefined}>{d.text}</span>;
}

/** Conversación: muestra lo más reciente y permite cargar lo anterior bajo demanda (F13-03). */
export function MessageThread({ conversationId, latest, latestPage }: { conversationId: string; latest: ThreadMessage[]; latestPage?: ThreadPage }) {
  const [thread, setThread] = useState<ThreadState>({ messages: latest, page: latestPage ?? NO_MORE });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const heightBefore = useRef<number | null>(null);

  useEffect(() => setThread((prev) => mergeLatest(prev, latest, latestPage)), [latest, latestPage]);

  // Se abre en el final. Si el asesor subió a leer, un mensaje nuevo no le mueve la lectura.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (heightBefore.current !== null) {
      el.scrollTop += el.scrollHeight - heightBefore.current;
      heightBefore.current = null;
    } else if (atBottom.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [thread.messages]);

  const loadOlder = async () => {
    const cursor = thread.page.before;
    if (!cursor) return;
    setLoading(true);
    setError(null);
    try {
      const r = await apiFetch<{ messages: ThreadMessage[]; messagesPage: ThreadPage }>(
        `/api/v1/conversations/${conversationId}/messages?before=${encodeURIComponent(cursor)}`);
      heightBefore.current = box.current?.scrollHeight ?? null;
      setThread((prev) => {
        if (prev.page.before !== cursor) return prev; // el hilo se reinició mientras se cargaba
        const ids = new Set(prev.messages.map((m) => m.id));
        return { messages: [...r.messages.filter((m) => !ids.has(m.id)), ...prev.messages], page: r.messagesPage };
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      ref={box}
      onScroll={(e) => {
        const el = e.currentTarget;
        atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
      className="flex-1 space-y-3 overflow-y-auto p-4"
      style={{ maxHeight: '420px' }}
      tabIndex={0}
      role="log"
      aria-label="Mensajes de la conversación"
    >
      {thread.page.hasMore && (
        <div className="text-center">
          <button
            type="button"
            onClick={() => void loadOlder()}
            disabled={loading}
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            {loading ? 'Cargando…' : 'Cargar mensajes anteriores'}
          </button>
          {error && <p role="alert" className="mt-1 text-xs text-rose-700">No se pudieron cargar los mensajes anteriores: {error}</p>}
        </div>
      )}
      {thread.messages.length === 0 ? (
        <p className="text-center text-xs text-slate-500">Todavía no hay mensajes en esta conversación.</p>
      ) : (
        thread.messages.map((m) => (
          <div key={m.id} className={`flex flex-col ${m.direction === 'INBOUND' ? 'items-start' : 'items-end'}`}>
            <div
              className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-sm ${
                m.direction === 'INBOUND'
                  ? 'bg-slate-100 text-slate-900'
                  : m.direction === 'INTERNAL'
                    ? 'border border-dashed border-amber-300 bg-amber-50 text-amber-950'
                    : m.sender_type === 'AI_AGENT'
                      ? 'border border-indigo-200 bg-indigo-50 text-indigo-950'
                      : 'bg-indigo-600 text-white'
              }`}
            >
              <div className="mb-1 flex items-center gap-1.5 text-[10px] font-semibold uppercase">
                {m.sender_type === 'AI_AGENT' ? <Bot className="h-3 w-3" aria-hidden="true" /> : <User className="h-3 w-3" aria-hidden="true" />}
                <span>{m.direction === 'INTERNAL' ? 'Nota interna' : SENDER_LABEL[m.sender_type] ?? humanize(m.sender_type)}</span>
                <span className="font-normal normal-case">· {new Date(m.sent_at).toLocaleString()}</span>
              </div>
              <p className="whitespace-pre-wrap">{m.body_text}</p>
            </div>
            {m.direction === 'OUTBOUND' && (m.delivery_status || (m.ai_interaction_id && m.sender_type !== 'AI_AGENT')) && (
              <p className="mt-0.5 max-w-[85%] text-right text-[11px] text-slate-600">
                {m.delivery_status && <DeliveryNote status={m.delivery_status} reason={m.delivery_reason} />}
                {m.ai_interaction_id && m.sender_type !== 'AI_AGENT' && <span>{m.delivery_status ? ' · ' : ''}Basado en una sugerencia del asistente</span>}
              </p>
            )}
          </div>
        ))
      )}
    </div>
  );
}
