import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { io } from 'socket.io-client';
import { clearStoredSession, getStoredToken } from '../api/client';

/**
 * Fase 9 — Tiempo real del escritorio (Socket.IO, namespace /realtime).
 *
 *  - El token se lee del almacenamiento en CADA intento de conexión: si la sesión se renueva (nuevo
 *    ingreso), la reconexión usa el token vigente sin recargar la página.
 *  - Reconexión automática con espera creciente (1 s → 10 s). Al volver, se invalidan las consultas del
 *    escritorio: lo ocurrido mientras no había conexión se recupera por consulta (los eventos no se reenvían).
 *  - Si el servidor revoca la sesión o el token venció (`session.revoked` / `connection.error`), no se
 *    reintenta: se cierra la sesión local y se vuelve al ingreso (igual que un 401 de la API).
 *  - Los eventos solo invalidan consultas (react-query vuelve a pedir el detalle con los permisos del
 *    usuario); su contenido no se pinta directamente.
 */

export type RealtimeStatus = 'connecting' | 'online' | 'offline' | 'revoked' | 'disabled';

/** Lo mínimo que se usa de un socket (permite un doble de prueba identificado). */
export interface RealtimeSocket {
  on(event: string, handler: (...args: any[]) => void): unknown;
  off(event: string, handler?: (...args: any[]) => void): unknown;
  connect(): unknown;
  disconnect(): unknown;
  readonly connected: boolean;
  io?: { on(event: string, handler: (...args: any[]) => void): unknown };
}

export type SocketFactory = (url: string, getToken: () => string | null) => RealtimeSocket;

const API_BASE = import.meta.env.VITE_API_URL ?? '';

export const defaultSocketFactory: SocketFactory = (url, getToken) =>
  io(url, {
    auth: (cb: (data: Record<string, unknown>) => void) => cb({ token: getToken() }),
    transports: ['websocket'],
    reconnection: true,
    reconnectionDelay: 1_000,
    reconnectionDelayMax: 10_000,
    autoConnect: true,
  }) as unknown as RealtimeSocket;

let socketFactory: SocketFactory | null = defaultSocketFactory;
/** Solo pruebas: sustituye la fábrica (null = sin tiempo real). */
export function setRealtimeSocketFactory(f: SocketFactory | null): void {
  socketFactory = f;
}

/** Eventos del servidor → consultas que dejan de estar vigentes. */
const INVALIDATIONS: Record<string, (p: Record<string, unknown>) => unknown[][]> = {
  'message.created': (p) => [['conversations'], ['conversation-detail', p.conversationId]],
  'conversation.updated': (p) => [['conversations'], ['conversation-detail', p.conversationId]],
  'conversation.assigned': (p) => [['conversations'], ['conversation-detail', p.conversationId]],
  'conversation.unassigned': (p) => [['conversations'], ['conversation-detail', p.conversationId]],
  'routing.decision': (p) => [['routing-decisions', p.conversationId], ['conversations']],
  'presence.updated': () => [['presence'], ['workforce-queues']],
  'notification.created': () => [['notifications']],
  'delivery.updated': (p) => [['conversation-detail', p.conversationId]],
};
export const REALTIME_EVENTS = Object.keys(INVALIDATIONS);

type Listener = (payload: Record<string, unknown>) => void;

interface RealtimeValue {
  status: RealtimeStatus;
  /** El navegador reporta conexión a la red. */
  browserOnline: boolean;
  lastEventAt: number | null;
  subscribe: (event: string, fn: Listener) => () => void;
}

const RealtimeContext = createContext<RealtimeValue>({
  status: 'disabled',
  browserOnline: true,
  lastEventAt: null,
  subscribe: () => () => undefined,
});

export function RealtimeProvider({ token, children }: { token: string | null; children: React.ReactNode }) {
  const qc = useQueryClient();
  const [status, setStatus] = useState<RealtimeStatus>(token && socketFactory ? 'connecting' : 'disabled');
  const [browserOnline, setBrowserOnline] = useState(typeof navigator === 'undefined' ? true : navigator.onLine !== false);
  const [lastEventAt, setLastEventAt] = useState<number | null>(null);
  const listeners = useRef(new Map<string, Set<Listener>>());
  const wasOffline = useRef(false);

  const subscribe = useCallback((event: string, fn: Listener) => {
    const set = listeners.current.get(event) ?? new Set<Listener>();
    set.add(fn);
    listeners.current.set(event, set);
    return () => { set.delete(fn); };
  }, []);

  useEffect(() => {
    const on = () => setBrowserOnline(true);
    const off = () => setBrowserOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);

  useEffect(() => {
    if (!token || !socketFactory) {
      setStatus('disabled');
      return;
    }
    setStatus('connecting');
    const socket = socketFactory(`${API_BASE}/realtime`, getStoredToken);
    let revoked = false;

    const endSession = () => {
      revoked = true;
      setStatus('revoked');
      socket.disconnect();
      clearStoredSession();
      if (typeof window !== 'undefined' && !window.location.pathname.startsWith('/login')) {
        window.location.assign('/login?expired=1');
      }
    };
    const onReady = () => {
      setStatus('online');
      // Al volver de una desconexión, lo ocurrido mientras tanto se recupera por consulta
      if (wasOffline.current) {
        wasOffline.current = false;
        void qc.invalidateQueries();
      }
    };
    const onDisconnect = (reason?: string) => {
      if (revoked) return;
      wasOffline.current = true;
      setStatus('offline');
      // El servidor cerró la conexión sin revocar la sesión (p. ej. reinicio): se reintenta a mano
      if (reason === 'io server disconnect') setTimeout(() => { if (!revoked) socket.connect(); }, 1_000);
    };
    const onConnectError = () => {
      if (revoked) return;
      wasOffline.current = true;
      setStatus('offline');
    };
    const handlers: Array<[string, (p: unknown) => void]> = REALTIME_EVENTS.map((event) => [event, (env: unknown) => {
      const e = env as { payload?: Record<string, unknown> } | undefined;
      const payload = (e?.payload ?? e ?? {}) as Record<string, unknown>;
      setLastEventAt(Date.now());
      for (const key of INVALIDATIONS[event](payload)) {
        if (key.every((k) => k !== undefined && k !== null)) void qc.invalidateQueries({ queryKey: key });
      }
      for (const fn of listeners.current.get(event) ?? []) fn(payload);
    }]);

    socket.on('connection.ready', onReady);
    socket.on('disconnect', onDisconnect);
    socket.on('connect_error', onConnectError);
    socket.on('session.revoked', endSession);
    socket.on('connection.error', endSession);
    for (const [event, h] of handlers) socket.on(event, h);

    return () => {
      revoked = true;
      socket.off('connection.ready', onReady);
      socket.off('disconnect', onDisconnect);
      socket.off('connect_error', onConnectError);
      socket.off('session.revoked', endSession);
      socket.off('connection.error', endSession);
      for (const [event, h] of handlers) socket.off(event, h);
      socket.disconnect();
    };
  }, [token, qc]);

  return (
    <RealtimeContext.Provider value={{ status, browserOnline, lastEventAt, subscribe }}>
      {children}
    </RealtimeContext.Provider>
  );
}

export const useRealtime = () => useContext(RealtimeContext);

/** Suscripción a un evento del servidor mientras el componente está montado. */
export function useRealtimeEvent(event: string, fn: Listener): void {
  const { subscribe } = useRealtime();
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => subscribe(event, (p) => ref.current(p)), [event, subscribe]);
}

const LABEL: Record<RealtimeStatus, { text: string; cls: string; title: string }> = {
  online: { text: 'En línea', cls: 'bg-emerald-100 text-emerald-800', title: 'Recibes cambios al instante' },
  connecting: { text: 'Conectando…', cls: 'bg-slate-100 text-slate-700', title: 'Estableciendo la conexión en tiempo real' },
  offline: { text: 'Sin tiempo real', cls: 'bg-amber-100 text-amber-900', title: 'Reintentando; mientras tanto la bandeja se actualiza periódicamente' },
  revoked: { text: 'Sesión cerrada', cls: 'bg-rose-100 text-rose-800', title: 'Vuelve a ingresar' },
  disabled: { text: 'Tiempo real inactivo', cls: 'bg-slate-100 text-slate-600', title: 'Sin conexión en tiempo real' },
};

export function ConnectionIndicator() {
  const { status, browserOnline } = useRealtime();
  const s = browserOnline ? LABEL[status] : { text: 'Sin red', cls: 'bg-rose-100 text-rose-800', title: 'El equipo no tiene conexión a internet' };
  return (
    <span role="status" aria-live="polite" title={s.title} className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${s.cls}`}>
      <span aria-hidden="true" className="inline-block h-1.5 w-1.5 rounded-full bg-current" />
      {s.text}
    </span>
  );
}
