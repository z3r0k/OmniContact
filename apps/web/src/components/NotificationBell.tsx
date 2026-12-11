import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell } from 'lucide-react';
import { apiFetch } from '../api/client';
import { ScrollArea } from './ScrollArea';

export interface NotificationItem {
  id: string;
  templateCode: string;
  priority: string;
  message: string;
  createdAt: string;
  readAt: string | null;
}

interface NotificationList {
  items: NotificationItem[];
  unreadCount: number;
}

const PRIORITY_DOT: Record<string, string> = {
  CRITICAL: 'bg-rose-600',
  URGENT: 'bg-rose-500',
  HIGH: 'bg-amber-500',
  MEDIUM: 'bg-indigo-500',
  LOW: 'bg-slate-400',
};

/**
 * Avisos internos (M25, Fase 2): asignaciones, vencimientos, escalamientos y alertas de
 * seguridad. Quedan guardados aunque la persona no estuviera conectada. Se consultan cada 30 s.
 */
export function NotificationBell() {
  const [open, setOpen] = useState(false);
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['notifications'],
    queryFn: () => apiFetch<NotificationList>('/api/v1/notifications?limit=15'),
    refetchInterval: 30_000,
  });
  const markRead = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/v1/notifications/${id}/read`, { method: 'POST' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['notifications'] }),
  });
  const markAll = useMutation({
    mutationFn: () => apiFetch('/api/v1/notifications/read-all', { method: 'POST' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['notifications'] }),
  });

  const unread = query.data?.unreadCount ?? 0;
  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="relative rounded-lg border border-slate-200 p-1.5 text-slate-700 hover:bg-slate-100"
        aria-label={unread > 0 ? `Avisos: ${unread} sin leer` : 'Avisos'}
        aria-expanded={open}
      >
        <Bell className="h-5 w-5" />
        {unread > 0 && (
          <span className="absolute -right-1.5 -top-1.5 min-w-5 rounded-full bg-rose-600 px-1 text-center text-[10px] font-semibold leading-5 text-white">
            {unread > 99 ? '99+' : unread}
          </span>
        )}
      </button>
      {open && (
        <div role="dialog" aria-label="Avisos" className="absolute right-0 z-30 mt-2 w-80 rounded-xl border border-slate-200 bg-white shadow-lg">
          <div className="flex items-center justify-between border-b border-slate-100 px-4 py-2.5">
            <span className="text-sm font-semibold text-slate-800">Avisos</span>
            <button
              type="button"
              disabled={unread === 0 || markAll.isPending}
              onClick={() => markAll.mutate()}
              className="text-xs font-medium text-indigo-600 hover:underline disabled:text-slate-400 disabled:no-underline"
            >
              Marcar todo como leído
            </button>
          </div>
          <ScrollArea label="Lista de avisos" className="max-h-96 overflow-y-auto"><ul>
            {query.isError && <li className="px-4 py-3 text-xs text-rose-700">No se pudieron cargar los avisos.</li>}
            {query.data && query.data.items.length === 0 && <li className="px-4 py-3 text-xs text-slate-500">No tienes avisos.</li>}
            {query.data?.items.map((n) => (
              <li key={n.id} className={`border-b border-slate-50 px-4 py-2.5 ${n.readAt ? 'bg-white' : 'bg-indigo-50/60'}`}>
                <div className="flex items-start gap-2">
                  <span className={`mt-1.5 inline-block h-2 w-2 shrink-0 rounded-full ${PRIORITY_DOT[n.priority] ?? 'bg-slate-400'}`} aria-hidden />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm text-slate-800">{n.message}</p>
                    <p className="text-[11px] text-slate-600">{new Date(n.createdAt).toLocaleString()}</p>
                  </div>
                  {!n.readAt && (
                    <button type="button" onClick={() => markRead.mutate(n.id)} className="text-[11px] font-medium text-indigo-600 hover:underline">
                      Leído
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul></ScrollArea>
        </div>
      )}
    </div>
  );
}
