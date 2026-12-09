import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setStoredSession } from '../api/client';
import { ConnectionIndicator, RealtimeProvider, RealtimeSocket, setRealtimeSocketFactory } from '../realtime/RealtimeContext';
import { CopilotResult, CopilotSuggestion } from '../pages/agent/DesktopPanels';

/**
 * Fase 9 — Pruebas de interfaz del tiempo real y del copiloto.
 * DOBLE DE PRUEBA IDENTIFICADO: `FakeSocket` sustituye a socket.io-client (no hay servidor). El
 * comportamiento real del gateway (autenticación, alcance por permiso, reconexión) está cubierto en
 * apps/api/test/realtime.spec.ts y routing-desktop-phase9.spec.ts contra Socket.IO real.
 */
class FakeSocket implements RealtimeSocket {
  connected = false;
  disconnected = 0;
  connects = 0;
  private handlers = new Map<string, Set<(...a: any[]) => void>>();
  constructor(public readonly url: string, public readonly getToken: () => string | null) {}
  on(e: string, h: (...a: any[]) => void) { (this.handlers.get(e) ?? this.handlers.set(e, new Set()).get(e)!).add(h); return this; }
  off(e: string, h?: (...a: any[]) => void) { if (h) this.handlers.get(e)?.delete(h); else this.handlers.delete(e); return this; }
  connect() { this.connects += 1; return this; }
  disconnect() { this.disconnected += 1; this.connected = false; return this; }
  /** Simula un evento del servidor. */
  serverEmit(e: string, ...args: unknown[]) { for (const h of this.handlers.get(e) ?? []) h(...args); }
}

let sockets: FakeSocket[] = [];
const USER = {
  userId: 'u1', tenantId: 't1', tenantSlug: 'acme-fin-co', tenantName: 'Acme', email: 'a@acme.co', fullName: 'Asesor',
  roles: ['AGENT'], permissions: ['conversation.inbox.handle'], timezone: 'America/Bogota',
};

function renderWithRealtime(qc: QueryClient, token: string | null = 'tok-1') {
  return render(
    <QueryClientProvider client={qc}>
      <RealtimeProvider token={token}>
        <ConnectionIndicator />
      </RealtimeProvider>
    </QueryClientProvider>,
  );
}

describe('Fase 9 — tiempo real del escritorio (doble de socket identificado)', () => {
  beforeEach(() => {
    sockets = [];
    setRealtimeSocketFactory((url, getToken) => {
      const s = new FakeSocket(url, getToken);
      sockets.push(s);
      return s;
    });
    setStoredSession('tok-1', USER);
  });
  afterEach(() => {
    setRealtimeSocketFactory(null);
    sessionStorage.clear();
    vi.unstubAllGlobals();
  });

  it('RT-W1: indicador real — conectando, en línea, sin tiempo real y sin red', async () => {
    const qc = new QueryClient();
    renderWithRealtime(qc);
    expect(screen.getByRole('status')).toHaveTextContent('Conectando');
    expect(sockets[0].url).toMatch(/\/realtime$/);
    act(() => sockets[0].serverEmit('connection.ready', { userId: 'u1' }));
    expect(screen.getByRole('status')).toHaveTextContent('En línea');
    act(() => sockets[0].serverEmit('disconnect', 'transport close'));
    expect(screen.getByRole('status')).toHaveTextContent('Sin tiempo real');
    act(() => { window.dispatchEvent(new Event('offline')); });
    expect(screen.getByRole('status')).toHaveTextContent('Sin red');
    act(() => { window.dispatchEvent(new Event('online')); });
    expect(screen.getByRole('status')).toHaveTextContent('Sin tiempo real');
  });

  it('RT-W2: los eventos invalidan solo las consultas afectadas (sobre { payload })', async () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    renderWithRealtime(qc);
    act(() => sockets[0].serverEmit('connection.ready', {}));
    act(() => sockets[0].serverEmit('message.created', { tenantId: 't1', event: 'message.created', payload: { conversationId: 'c1' } }));
    expect(spy).toHaveBeenCalledWith({ queryKey: ['conversations'] });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['conversation-detail', 'c1'] });
    spy.mockClear();
    act(() => sockets[0].serverEmit('notification.created', { payload: { id: 'n1' } }));
    expect(spy).toHaveBeenCalledWith({ queryKey: ['notifications'] });
    expect(spy).not.toHaveBeenCalledWith({ queryKey: ['conversations'] });
  });

  it('RT-W3: al reconectar se refresca todo (lo perdido se recupera por consulta); el token se lee en cada intento', async () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    renderWithRealtime(qc);
    act(() => sockets[0].serverEmit('connection.ready', {}));
    expect(spy).not.toHaveBeenCalled();
    act(() => sockets[0].serverEmit('disconnect', 'transport close'));
    setStoredSession('tok-2', USER); // sesión renovada mientras estaba desconectado
    expect(sockets[0].getToken()).toBe('tok-2');
    act(() => sockets[0].serverEmit('connection.ready', {}));
    expect(spy).toHaveBeenCalledWith();
    expect(screen.getByRole('status')).toHaveTextContent('En línea');
  });

  it('RT-W4: el servidor cierra sin revocar → reintento manual; sesión revocada → se limpia y no se reintenta', async () => {
    vi.useFakeTimers();
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, pathname: '/workspace/agent/inbox', assign });
    try {
      const qc = new QueryClient();
      renderWithRealtime(qc);
      act(() => sockets[0].serverEmit('connection.ready', {}));
      act(() => sockets[0].serverEmit('disconnect', 'io server disconnect'));
      await act(async () => { vi.advanceTimersByTime(1_100); });
      expect(sockets[0].connects).toBe(1);
      act(() => sockets[0].serverEmit('session.revoked', { reason: 'SESSION_REVOKED' }));
      expect(screen.getByRole('status')).toHaveTextContent('Sesión cerrada');
      expect(sessionStorage.getItem('omnicontact_token')).toBeNull();
      expect(assign).toHaveBeenCalledWith('/login?expired=1');
      act(() => sockets[0].serverEmit('disconnect', 'io server disconnect'));
      await act(async () => { vi.advanceTimersByTime(2_000); });
      expect(sockets[0].connects).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('RT-W5: sin token no se abre conexión; al desmontar se cierra', () => {
    const qc = new QueryClient();
    const { unmount } = renderWithRealtime(qc, null);
    expect(sockets).toHaveLength(0);
    expect(screen.getByRole('status')).toHaveTextContent('Tiempo real inactivo');
    unmount();
    const r2 = renderWithRealtime(new QueryClient());
    r2.unmount();
    expect(sockets[0].disconnected).toBe(1);
  });
});

describe('Fase 9 — copiloto: solo insertar en el editor, con lista de verificación', () => {
  const result: CopilotResult = {
    fallback: false,
    interaction: { id: 'ai-1' },
    contract: {
      draft: 'El reembolso tarda hasta 5 días hábiles [S1].',
      sources: [{ sourceLabel: 'S1', title: 'Política de reembolsos', versionNumber: 3, validFrom: '2026-01-01T00:00:00Z', validTo: '2026-12-15T00:00:00Z' }],
    },
    copilot: {
      delivery: 'INSERT_INTO_COMPOSER_ONLY', autoSend: false, insertable: true,
      warnings: [{ code: 'SOURCE_EXPIRING_SOON', severity: 'WARNING', detail: '«Política de reembolsos» vence el 2026-12-15', sourceLabel: 'S1' }],
      checklist: [
        { id: 'READ_SOURCES', text: 'Leí las fuentes citadas', required: true },
        { id: 'FITS_CASE', text: 'Aplica a este cliente', required: true },
      ],
    },
  };

  it('RT-W6: advertencias y vigencia visibles; «Insertar» exige la lista y nunca envía', async () => {
    const calls: Array<{ url: string; body?: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body as string | undefined });
      return { ok: true, status: 201, json: async () => ({ id: 'f1' }) };
    }));
    setStoredSession('tok-1', USER);
    const onInsert = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CopilotSuggestion result={result} onInsert={onInsert} />
      </QueryClientProvider>,
    );
    expect(screen.getByText(/vence el 2026-12-15/)).toBeInTheDocument();
    expect(screen.getByText(/Vigencia: 2026-01-01 → 2026-12-15/)).toBeInTheDocument();
    const insert = screen.getByRole('button', { name: /Insertar en mi respuesta/ });
    expect(insert).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/Leí las fuentes citadas/));
    expect(insert).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/Aplica a este cliente/));
    expect(insert).toBeEnabled();
    fireEvent.click(insert);
    expect(onInsert).toHaveBeenCalledWith('El reembolso tarda hasta 5 días hábiles [S1].');
    await waitFor(() => expect(calls).toHaveLength(1));
    // Lo único que viaja es la valoración: ningún envío de mensaje
    expect(calls[0].url).toMatch(/\/api\/v1\/ai\/copilot\/ai-1\/feedback$/);
    expect(calls.some((c) => /\/messages$/.test(c.url))).toBe(false);
    expect(JSON.parse(calls[0].body!)).toMatchObject({ insertedIntoComposer: true });
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  it('RT-W7: con abstención no hay texto que insertar', () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CopilotSuggestion
          result={{ ...result, copilot: { ...result.copilot, insertable: false, warnings: [{ code: 'ABSTAINED', severity: 'HIGH', detail: 'El copiloto se abstuvo' }] } }}
          onInsert={vi.fn()}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByText(/se abstuvo/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Insertar/ })).toBeNull();
  });
});
