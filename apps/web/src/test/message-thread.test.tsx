import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mergeLatest, MessageThread, ThreadMessage } from '../pages/agent/MessageThread';

/** F13-03 — Hilo de mensajes paginado. `fetch` es un doble identificado; el servidor real se prueba en golive-edge-identity.spec.ts. */
const msg = (n: number): ThreadMessage => ({ id: `m${n}`, direction: 'INBOUND', sender_type: 'CONTACT', content_type: 'TEXT', body_text: `Mensaje ${n}`, sent_at: new Date(1_700_000_000_000 + n * 1000).toISOString() });
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => msg(a + i));
const ids = (l: ThreadMessage[]) => l.map((m) => m.id);

describe('F13-03 — hilo de mensajes', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('al deslizarse la ventana del servidor conserva lo ya mostrado, sin duplicar', () => {
    const r = mergeLatest({ messages: range(1, 130), page: { hasMore: false, before: null } }, range(32, 131), { hasMore: true, before: 'c32' });
    expect(ids(r.messages)).toEqual(ids(range(1, 131)));
    expect(r.page).toEqual({ hasMore: false, before: null });
  });

  it('si hay un hueco entre lo mostrado y lo último, reinicia en lugar de ocultarlo', () => {
    const r = mergeLatest({ messages: range(1, 50), page: { hasMore: false, before: null } }, range(80, 179), { hasMore: true, before: 'c80' });
    expect(ids(r.messages)).toEqual(ids(range(80, 179)));
    expect(r.page).toEqual({ hasMore: true, before: 'c80' });
  });

  it('muestra lo último, carga lo anterior a petición, avisa si falla y recibe lo nuevo', async () => {
    const replies = [
      { ok: false, status: 500, body: { detail: 'Error interno' } },
      { ok: true, status: 200, body: { messages: range(1, 30), messagesPage: { hasMore: false, before: null } } },
    ];
    const fetchMock = vi.fn(async (..._a: unknown[]) => { const r = replies.shift()!; return { ok: r.ok, status: r.status, headers: new Headers(), json: async () => r.body, text: async () => JSON.stringify(r.body) }; });
    vi.stubGlobal('fetch', fetchMock);
    const ui = render(<MessageThread conversationId="c1" latest={range(31, 130)} latestPage={{ hasMore: true, before: 'c31' }} />);
    expect(screen.getByText('Mensaje 130')).toBeInTheDocument();
    expect(screen.queryByText('Mensaje 30')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Cargar mensajes anteriores' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('No se pudieron cargar los mensajes anteriores');
    fireEvent.click(screen.getByRole('button', { name: 'Cargar mensajes anteriores' }));
    expect(await screen.findByText('Mensaje 1')).toBeInTheDocument();
    expect(String(fetchMock.mock.calls[1][0])).toContain('/api/v1/conversations/c1/messages?before=c31');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Cargar mensajes anteriores' })).toBeNull());

    ui.rerender(<MessageThread conversationId="c1" latest={range(32, 131)} latestPage={{ hasMore: true, before: 'c32' }} />);
    expect(await screen.findByText('Mensaje 131')).toBeInTheDocument();
    expect(screen.getByText('Mensaje 1')).toBeInTheDocument();
    expect(screen.getAllByText(/^Mensaje \d+$/)).toHaveLength(131);
  });
});

describe('F13-14 — estado de la entrega en el hilo', () => {
  const out = (n: number, extra: Partial<ThreadMessage>): ThreadMessage => ({ ...msg(n), direction: 'OUTBOUND', sender_type: 'HUMAN_AGENT', ...extra });

  it('dice qué pasó con cada mensaje y por qué no salió, y conserva el código', () => {
    render(<MessageThread conversationId="c1" latest={[
      msg(1),
      out(2, { delivery_status: 'SENT', ai_interaction_id: 'ai-1' }),
      out(3, { delivery_status: 'QUEUED' }),
      out(4, { delivery_status: 'BLOCKED', delivery_reason: 'CONTACT_OPTED_OUT' }),
      out(5, { delivery_status: 'FAILED', delivery_reason: 'SMTP_550' }),
      out(6, {}),
    ]} />);
    expect(screen.getByText('Enviado')).toHaveAttribute('title', 'SENT');
    expect(screen.getByText(/Basado en una sugerencia del asistente/)).toBeInTheDocument();
    expect(screen.getByText('En cola: todavía no ha salido')).toBeInTheDocument();
    expect(screen.getByText('No se envió. El cliente se dio de baja de este canal. Use otro medio')).toHaveAttribute('title', 'BLOCKED · CONTACT_OPTED_OUT');
    expect(screen.getByText('El envío falló. El servidor de correo rechazó el mensaje')).toBeInTheDocument();
    expect(screen.getAllByText(/^(Enviado|En cola|No se envió|El envío falló)/)).toHaveLength(4); // sin entrega registrada no se afirma nada
  });

  it('el hilo se puede enfocar con el teclado y tiene nombre', () => {
    render(<MessageThread conversationId="c1" latest={range(1, 3)} />);
    const log = screen.getByRole('log', { name: 'Mensajes de la conversación' });
    log.focus();
    expect(log).toHaveFocus();
  });
});
