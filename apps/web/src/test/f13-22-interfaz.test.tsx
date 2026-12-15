import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearStoredSession, setStoredSession } from '../api/client';
import { AuthProvider } from '../context/AuthContext';
import { AnalyticsPage } from '../pages/AnalyticsPage';
import { CoordinationPage } from '../pages/CoordinationPage';

/**
 * F13-22 — Pantallas que solo se ven con datos que la semilla no trae (borradores de indicadores de otra
 * persona, tareas con causa raíz). Red SIMULADA solo para estas pruebas de interfaz.
 */
function start(permissions: string[], routes: Record<string, unknown>, ui: React.ReactElement) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url.replace(/^https?:\/\/[^/]+/, '')}`;
    const body = routes[key];
    const status = body === undefined ? 404 : 200;
    const payload = body ?? { detail: `no simulado ${key}` };
    return { ok: status < 400, status, headers: new Headers({ 'content-type': 'application/json' }), json: async () => payload, text: async () => JSON.stringify(payload) };
  }));
  setStoredSession('token-prueba', { userId: 'u1', tenantId: 't1', tenantSlug: 'acme', tenantName: 'Acme', email: 'a@acme.co', fullName: 'Ana', roles: ['SUPERVISOR'], permissions, timezone: 'America/Bogota' } as never);
  render(<MemoryRouter><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AuthProvider>{ui}</AuthProvider></QueryClientProvider></MemoryRouter>);
}
afterEach(() => { cleanup(); clearStoredSession(); vi.unstubAllGlobals(); });

describe('F13-22 — textos y contraste con datos fuera de la semilla', () => {
  it('la causa raíz de una tarea se muestra legible, no como código', async () => {
    start(['cases.work_items.decide'], {
      'GET /api/v1/cases?limit=40': { items: [], total: 0 },
      'GET /api/v1/contacts?limit=10': { items: [] },
      'GET /api/v1/work-items?limit=40': { total: 1, items: [{ id: 'w1', title: 'Revisar cobro', process_area: 'Cobranzas', priority: 'HIGH', is_blocking_closure: true,
        status: 'OPEN', case_number: 'PQRS-1', region_code: 'REG-1', root_cause_cluster: 'COBRO_DUPLICADO', coordinator_name: null, case_sla_state: null,
        case_sla_consumed_pct: null, last_decision_type: null }] },
    }, <CoordinationPage />);
    fireEvent.click(await screen.findByText(/Tareas de coordinación \(1\)/));
    expect(await screen.findByText(/Causa raíz: Cobro Duplicado/)).toBeTruthy();
    expect(screen.queryByText(/COBRO_DUPLICADO/)).toBeNull();
  });

  it('el botón «Aprobar» del diccionario usa el verde oscuro (contraste AA con texto blanco)', async () => {
    const version = { id: 'v1', version_number: 1, status: 'DRAFT', owner_role: 'SUPERVISOR', parameters: {}, effective_from: null, effective_to: null, proposed_by: 'otra-persona' };
    start(['analytics.kpi.govern'], {
      'GET /api/v1/analytics/kpi-definitions': { engine: 'x', items: [{ code: 'OPS_AHT_SEC', name: 'Tiempo medio de atención', domain: 'OPERATIONS', versions: [version],
        unavailableSource: false, requiresParameters: [], dimensions: [], objective: '', formula: '', numerator: '', denominator: '', inclusions: '', exclusions: '',
        observationWindow: '', timezonePolicy: '', granularity: '', source: '', latency: '', missingDataPolicy: '' }] },
    }, <AnalyticsPage />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Diccionario KPI' }));
    const aprobar = await screen.findByRole('button', { name: 'Aprobar' });
    expect(aprobar.className).toContain('bg-emerald-700');
    expect(aprobar.className).not.toContain('bg-emerald-600');
  });
});
