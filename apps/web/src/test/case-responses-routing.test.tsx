import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearStoredSession, setStoredSession } from '../api/client';
import { AuthProvider } from '../context/AuthContext';
import { CaseResponses } from '../pages/coordination/CaseResponses';
import { RoutingAdminPage } from '../pages/RoutingAdminPage';

/**
 * F13-07 y F13-08 — pantallas de respuesta al cliente y de administración del reparto. Red SIMULADA solo
 * para estas pruebas de interfaz (el backend real: case-responses.spec.ts y routing-admin.spec.ts).
 */
type Reply = { status?: number; body: unknown };
function start(permissions: string[], routes: Record<string, Reply | (() => Reply)>, ui: React.ReactElement) {
  const calls: Array<{ key: string; body: any }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url.replace(/^https?:\/\/[^/]+/, '')}`;
    calls.push({ key, body: init?.body ? JSON.parse(String(init.body)) : null });
    const hit = routes[key];
    const r: Reply = typeof hit === 'function' ? hit() : hit ?? { status: 404, body: { detail: `no simulado ${key}` } };
    const status = r.status ?? 200;
    return { ok: status < 400, status, headers: new Headers({ 'content-type': 'application/json' }), json: async () => r.body, text: async () => JSON.stringify(r.body) };
  }));
  setStoredSession('token-prueba', { userId: 'u1', tenantId: 't1', tenantSlug: 'acme', tenantName: 'Acme', email: 'a@acme.co', fullName: 'Ana', roles: ['SUPERVISOR'], permissions, timezone: 'America/Bogota', mfaVerified: true } as never);
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AuthProvider>{ui}</AuthProvider></QueryClientProvider>);
  return calls;
}
const sent = (calls: Array<{ key: string; body: any }>, key: string) => calls.filter((c) => c.key === key);
afterEach(() => { cleanup(); clearStoredSession(); vi.unstubAllGlobals(); });

const BASE = '/api/v1/cases/k1/responses';
const CASE = { id: 'k1', number: 'PQRS-1', subject: 'Cobro duplicado', contact: 'Cliente Uno' };
const mail = { route: 'VERIFIED_EMAIL', channelType: 'EMAIL', usable: true, reason: null, recipient: 'c***@externo.test' };
const noConv = { route: 'CASE_CHANNEL', channelType: null, usable: false, reason: 'CASE_WITHOUT_CONVERSATION', recipient: null };
const PREVIEW = { chosen: mail, blockReason: null, fallbackFrom: 'CASE_WITHOUT_CONVERSATION', caseChannel: noConv, verifiedEmail: mail, message: { subject: '[Radicado PQRS-1] Respuesta', text: 'Hola, ya lo reversamos.' } };
const item = (o: object) => ({ id: 'r1', kind: 'RESPONSE', subject: 'Respuesta', body_text: 'Hola, ya lo reversamos.', content_sha256: 'f'.repeat(64), route_preference: 'CASE_CHANNEL', status: 'PENDING_REVIEW',
  created_at: '2026-12-10T10:00:00Z', author_name: 'Luis', is_mine: false, reviewer_name: null, reviewed_at: null, review_note: null, preview: PREVIEW, sends: [], ...o });
const send = (o: object) => ({ id: 's1', channel_type: 'EMAIL', delivery_status: 'SENT', delivery_status_at: '2026-12-10T10:05:00Z', reason: null, raw_status: 'SENT', attempts: 1, max_attempts: 5, next_attempt_at: null, recipient: 'c***@externo.test', ...o });
const BOTH = ['cases.pqrs.manage', 'cases.work_items.decide'];
const panel = <CaseResponses pqrsCase={CASE} onClose={() => undefined} />;

describe('F13-07 — respuesta al cliente', () => {
  it('muestra el canal, el destino y el texto exacto antes de enviar a revisión', async () => {
    const calls = start(BOTH, { [`GET ${BASE}`]: { body: { items: [] } }, [`POST ${BASE}/preview`]: { body: PREVIEW }, [`POST ${BASE}`]: { status: 201, body: { id: 'r1' } } }, panel);
    fireEvent.change(await screen.findByLabelText('Asunto'), { target: { value: 'Respuesta' } });
    fireEvent.change(screen.getByLabelText('Texto para el cliente'), { target: { value: 'Hola, ya lo reversamos.' } });
    expect(screen.queryByText('Enviar a revisión')).toBeNull();
    fireEvent.click(screen.getByText('Ver cómo la recibirá el cliente'));
    expect(await screen.findByText('[Radicado PQRS-1] Respuesta')).toBeTruthy();
    expect(screen.getByText('c***@externo.test')).toBeTruthy();
    expect(sent(calls, `POST ${BASE}`)).toHaveLength(0);
    // Cambiar el texto invalida la vista previa
    fireEvent.change(screen.getByLabelText('Texto para el cliente'), { target: { value: 'Otro texto' } });
    fireEvent.click(screen.getByText('Ver cómo la recibirá el cliente'));
    fireEvent.click(await screen.findByText('Enviar a revisión'));
    await waitFor(() => expect(sent(calls, `POST ${BASE}`)[0].body).toEqual({ kind: 'RESPONSE', subject: 'Respuesta', body: 'Otro texto', route: 'CASE_CHANNEL' }));
    expect(await screen.findByText(/cuando otra persona la apruebe/)).toBeTruthy();
  });

  it('quien redactó no ve el botón de aprobar; otra persona sí, y aprueba el texto que vio', async () => {
    start(BOTH, { [`GET ${BASE}`]: { body: { items: [item({ is_mine: true })] } } }, panel);
    expect(await screen.findByText('La redactó usted: la tiene que revisar otra persona.')).toBeTruthy();
    expect(screen.queryByText('Aprobar y enviar')).toBeNull();
    cleanup();
    const calls = start(BOTH, { [`GET ${BASE}`]: { body: { items: [item({})] } }, [`POST ${BASE}/r1/approve`]: { body: { deliveryStatus: 'BLOCKED', reason: 'CONTACT_OPTED_OUT' } } }, panel);
    expect(((await screen.findByText('Devolver para corregir')) as HTMLButtonElement).disabled).toBe(true); // falta la nota
    fireEvent.click(screen.getByText('Aprobar y enviar'));
    await waitFor(() => expect(sent(calls, `POST ${BASE}/r1/approve`)[0].body).toEqual({ contentSha256: 'f'.repeat(64) }));
    // Un envío bloqueado no se presenta como éxito
    expect(await screen.findByText(/Aprobada, pero no se envió: El cliente se dio de baja/)).toBeTruthy();
    expect(screen.queryByText(/El envío está en curso/)).toBeNull();
  });

  it('explica el fallo y ofrece reintentar; sin confirmar, exige aceptar el riesgo; enviada, no ofrece nada', async () => {
    const done = (s: object) => ({ [`GET ${BASE}`]: { body: { items: [item({ status: 'APPROVED', preview: null, sends: [send(s)] })] } }, [`POST ${BASE}/r1/retry`]: { body: { deliveryStatus: 'QUEUED', reason: null } } });
    start(BOTH, done({ delivery_status: 'FAILED', reason: 'BOUNCED' }), panel);
    expect(await screen.findByText('Reintentar')).toBeTruthy();
    expect(screen.queryByText(/BOUNCED/)).toBeNull(); // el motivo va en palabras
    cleanup();
    const calls = start(BOTH, done({ delivery_status: 'UNCONFIRMED', reason: 'SEND_OUTCOME_UNKNOWN' }), panel);
    const retry = (await screen.findByText('Reintentar')) as HTMLButtonElement;
    expect(retry.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/podría recibirla dos veces/));
    fireEvent.click(retry);
    await waitFor(() => expect(sent(calls, `POST ${BASE}/r1/retry`)[0].body).toEqual({ acceptDuplicateRisk: true }));
    cleanup();
    start(BOTH, done({}), panel);
    expect(await screen.findByText(/c\*\*\*@externo.test/)).toBeTruthy();
    expect(screen.queryByText('Reintentar')).toBeNull();
    // Con una respuesta ya enviada, el formulario solo aparece si se pide
    expect(screen.queryByLabelText('Asunto')).toBeNull();
    fireEvent.click(screen.getByText('Escribir otra respuesta'));
    expect(screen.getByLabelText('Asunto')).toBeTruthy();
  });

  it('una respuesta devuelta muestra la nota y se corrige sin volver a escribirla', async () => {
    start(BOTH, { [`GET ${BASE}`]: { body: { items: [item({ status: 'RETURNED', is_mine: true, preview: null, reviewer_name: 'Marta', review_note: 'Falta la fecha' })] } } }, panel);
    expect(await screen.findByText(/Falta la fecha/)).toBeTruthy();
    fireEvent.click(screen.getByText('Corregir y volver a proponer'));
    expect((screen.getByLabelText('Texto para el cliente') as HTMLTextAreaElement).value).toBe('Hola, ya lo reversamos.');
  });
});

const R = '/api/v1/routing-admin';
const CFG = { languageSkills: {}, defaultAgentClearance: 'INTERNAL', requireJurisdictionMatch: false, requirePublishedShift: true, shiftActivityTypes: ['WORK'], slaOverflow: true, scoringWeights: { capacityHeadroom: 0.6, skillProficiency: 0.4 } };
const queue = { id: 'q1', code: 'SOPORTE', name: 'Soporte', description: null, channel_types: ['WHATSAPP'], required_skill_ids: [], sla_target_sec: 60, max_wait_sec: 600, overflow_queue_id: null, overflow_queue_name: null, priority_weight: 100, is_active: true, active_members: 1, waiting: 2, in_attention: 0 };
const version = (o: object) => ({ id: 'v2', policy_name: 'Política general', version_number: 2, status: 'DRAFT', change_reason: 'Exigir inglés', created_by_name: 'Beto', created_at: '2026-12-10T10:00:00Z', activated_by_name: null, approved_by_name: null,
  published_at: null, simulated_at: null, simulation_summary: null, config: { ...CFG, requirePublishedShift: false }, config_sha256: 'e'.repeat(64), is_effective: false, is_mine: false, can_restore: false, ...o });
const live = version({ id: 'v1', version_number: 1, status: 'PUBLISHED', config: CFG, published_at: '2026-12-01T10:00:00Z', is_effective: true });
const common = { [`GET ${R}/queues`]: { body: { items: [queue] } }, [`GET ${R}/skills`]: { body: { items: [] } }, [`GET ${R}/people`]: { body: { items: [] } } };

describe('F13-08 — administración del reparto', () => {
  it('desactivar una cola pide motivo y muestra por qué el servidor lo rechaza', async () => {
    const calls = start(['routing.queues.manage'], { ...common, [`POST ${R}/queues/q1/status`]: { status: 409, body: { detail: 'Hay 2 conversaciones en espera en esta cola', code: 'QUEUE_HAS_WAITING' } } }, <RoutingAdminPage />);
    fireEvent.click(await screen.findByLabelText('Desactivar Soporte'));
    fireEvent.change(screen.getByLabelText(/Motivo para desactivar/), { target: { value: 'Cierre del servicio' } });
    fireEvent.click(screen.getByText('Desactivar cola'));
    expect(await screen.findByText(/2 conversaciones en espera/)).toBeTruthy();
    expect(sent(calls, `POST ${R}/queues/q1/status`)[0].body).toEqual({ isActive: false, reason: 'Cierre del servicio' });
    expect(screen.queryByRole('tab', { name: 'Política de reparto' })).toBeNull();
  });

  it('guarda la capacidad de un miembro por canal', async () => {
    const calls = start(['routing.queues.manage'], { ...common,
      [`GET ${R}/queues/q1/members`]: { body: { items: [{ user_id: 'p1', full_name: 'Eva', max_concurrent_chats: 3, max_concurrent_emails: 5, max_concurrent_calls: 1, is_active: true, in_attention: 1 }] } },
      [`PUT ${R}/queues/q1/members/p1`]: { body: {} } }, <RoutingAdminPage />);
    fireEvent.click(await screen.findByLabelText('Equipo de Soporte'));
    fireEvent.change(await screen.findByLabelText('Chats de Eva'), { target: { value: '2' } });
    fireEvent.click(screen.getByText('Guardar'));
    await waitFor(() => expect(sent(calls, `PUT ${R}/queues/q1/members/p1`)[0].body).toEqual({ maxConcurrentChats: 2, maxConcurrentEmails: 5, maxConcurrentCalls: 1 }));
  });

  it('un borrador marca lo que cambia y solo se aprueba simulado y por otra persona', async () => {
    let simulated = false;
    const summary = { evaluated: 10, changed: 4, assignedNow: 6, assignedProposed: 9, withoutQualifiedNow: 4, withoutQualifiedProposed: 1 };
    const calls = start(['routing.policies.approve'], { ...common,
      [`GET ${R}/policies`]: () => ({ body: { activeVersionId: 'v1', defaults: CFG, items: [live, version(simulated ? { simulated_at: '2026-12-10T11:00:00Z', simulation_summary: summary } : {})] } }),
      [`POST ${R}/policies/v2/simulate`]: () => { simulated = true; return { body: { summary, items: [] } }; },
      [`POST ${R}/policies/v2/approve`]: { body: {} } }, <RoutingAdminPage />);
    const draft = within(await screen.findByLabelText('Borrador de Política general, versión 2'));
    expect(draft.getByText('Hoy: Sí')).toBeTruthy();
    expect(screen.queryByText('Proponer un cambio')).toBeNull(); // sin permiso para proponer
    expect((draft.getByText('Aprobar y poner en vigor') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(draft.getByText('Simular'));
    await waitFor(() => expect((screen.getByText('Aprobar y poner en vigor') as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByText(/con 10 conversaciones/)).toBeTruthy();
    fireEvent.click(screen.getByText('Aprobar y poner en vigor'));
    await waitFor(() => expect(sent(calls, `POST ${R}/policies/v2/approve`)[0].body).toEqual({ configSha256: 'e'.repeat(64) }));
    cleanup();
    start(['routing.policies.manage', 'routing.policies.approve'], { ...common, [`GET ${R}/policies`]: { body: { activeVersionId: 'v1', defaults: CFG, items: [live, version({ is_mine: true, simulated_at: '2026-12-10T11:00:00Z', simulation_summary: { ...summary, evaluated: 0 } })] } } }, <RoutingAdminPage />);
    expect(await screen.findByText('La creó usted: la tiene que aprobar otra persona.')).toBeTruthy();
    expect(screen.queryByText('Aprobar y poner en vigor')).toBeNull();
    expect(screen.getByText('Simulación sin conversaciones')).toBeTruthy();
  });
});
