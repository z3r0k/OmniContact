import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setStoredSession } from '../api/client';
import { ScrollArea } from '../components/ScrollArea';
import { AuthProvider } from '../context/AuthContext';
import { AgentInboxPage } from '../pages/AgentInboxPage';
import { RealtimeProvider, setRealtimeSocketFactory } from '../realtime/RealtimeContext';

/**
 * F13-14 — La bandeja envía la sugerencia usada y dice lo que pasó de verdad con el mensaje.
 * DOBLE IDENTIFICADO: `fetch` simula la API; el servidor real se prueba en ai-sent-text.spec.ts.
 */
const USER = { userId: 'u1', tenantId: 't1', tenantSlug: 'acme-fin-co', tenantName: 'Acme', email: 'a@acme.co', fullName: 'Asesor', roles: ['AGENT'], permissions: ['conversation.inbox.handle'], timezone: 'America/Bogota' };
const CONV = { id: 'c1', contact_id: 'k1', contact_name: 'Cliente Sintético', channel_type: 'WEB_CHAT', status: 'ASSIGNED', priority: 'MEDIUM', queue_id: null, queue_name: null,
  assigned_agent_name: 'Asesor', detected_intent: 'FRAUD_CLAIM', is_bot_handled: false, blocking_work_items: 0, started_at: new Date().toISOString() };
const AI = { id: 'ai-1', intent: 'X', risk_level: 'LOW', automation_level: 'LEVEL_B_ASSISTED', proposed_action: 'SUGGEST_DRAFT', answer_draft: 'Borrador del asistente.', groundedness_score: null,
  auto_sent: false, abstained: false, approved_by_user_id: null, final_sent_text: null, rejected_by_user_id: null, citations: [] };

describe('F13-14 — enviar desde la bandeja', () => {
  let sent: Array<Record<string, unknown>> = [];
  let delivery: { status: string; blockReason: string | null } = { status: 'SENT', blockReason: null };

  beforeEach(() => {
    sent = [];
    sessionStorage.clear();
    setStoredSession('tok', USER);
    setRealtimeSocketFactory(() => ({ connected: false, on() { return this; }, off() { return this; }, connect() { return this; }, disconnect() { return this; } }) as never);
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      let body: unknown = {};
      if (init?.method === 'POST' && u.endsWith('/messages')) { sent.push(JSON.parse(String(init.body))); body = { id: 'm1', delivery }; }
      else if (u.includes('/conversations/c1')) body = { conversation: CONV, messages: [], aiInteractions: [AI], workItems: [], acw: null, sentimentEvents: [] };
      else if (u.includes('/api/v1/conversations?')) body = { items: [CONV], total: 1 };
      return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), json: async () => body, text: async () => JSON.stringify(body) };
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); setRealtimeSocketFactory(null); sessionStorage.clear(); });

  const open = async () => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter><AuthProvider><RealtimeProvider token="tok"><AgentInboxPage /></RealtimeProvider></AuthProvider></MemoryRouter>
      </QueryClientProvider>,
    );
    return await screen.findByLabelText('Respuesta al cliente') as HTMLInputElement;
  };
  const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Enviar' }));

  it('al usar una sugerencia y editarla, envía el texto final con su identificador', async () => {
    const input = await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Usar respuesta' }));
    expect(input).toHaveValue('Borrador del asistente.');
    expect(screen.getByText(/Basada en una sugerencia del asistente/)).toBeInTheDocument();
    fireEvent.change(input, { target: { value: 'Borrador corregido.' } });
    submit();
    expect(await screen.findByText('Mensaje enviado al cliente.')).toBeInTheDocument();
    expect(sent).toEqual([{ bodyText: 'Borrador corregido.', contentType: 'TEXT', aiInteractionId: 'ai-1' }]);
  });

  it('si la persona vacía el editor o dice que no la usó, el mensaje sale sin enlace', async () => {
    const input = await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Usar respuesta' }));
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.change(input, { target: { value: 'Texto propio.' } });
    submit();
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).not.toHaveProperty('aiInteractionId');
    fireEvent.click(await screen.findByRole('button', { name: 'Usar respuesta' }));
    fireEvent.click(screen.getByRole('button', { name: 'No la usé' }));
    submit();
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).not.toHaveProperty('aiInteractionId');
  });

  it('un mensaje bloqueado se avisa como no enviado, con su motivo', async () => {
    delivery = { status: 'BLOCKED', blockReason: 'WEBCHAT_SESSION_NOT_ACTIVE' };
    const input = await open();
    fireEvent.change(input, { target: { value: 'Hola' } });
    submit();
    expect(await screen.findByText(/No se envió\. El cliente ya cerró el chat web\. El texto quedó guardado/)).toBeInTheDocument();
    expect(screen.queryByText('Mensaje enviado al cliente.')).toBeNull();
  });
});

describe('F13-17 — zonas con desplazamiento', () => {
  const size = (scroll: number) => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => scroll });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 100 });
  };
  afterEach(() => { Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight'); Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight'); });

  it('se enfoca con el teclado solo si el contenido no cabe', () => {
    size(500);
    const ui = render(<ScrollArea label="Alertas activas"><p>Uno</p></ScrollArea>);
    expect(screen.getByRole('region', { name: 'Alertas activas' })).toHaveAttribute('tabindex', '0');
    ui.unmount();
    size(100);
    render(<ScrollArea label="Alertas activas"><p>Uno</p></ScrollArea>);
    expect(screen.queryByRole('region')).toBeNull();
  });
});
