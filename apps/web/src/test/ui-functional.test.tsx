import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { ErrorBanner, KpiCard, StatusBadge } from '../components/UiPrimitives';
import { AuthProvider } from '../context/AuthContext';
import { homePath } from '../components/navigation';
import { AppRoutes } from '../App';
import { setStoredSession } from '../api/client';
import { explainRoutingReason, humanize } from '../i18n/labels';


/**
 * Simulación de red SOLO para pruebas de interfaz aisladas (no valida el backend:
 * el flujo real está cubierto en apps/api/test/mfa-breakglass.spec.ts).
 */
function mockApi(routes: Record<string, { status?: number; body: unknown }>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const key = Object.keys(routes).find((k) => url.endsWith(k));
      const r = key ? routes[key] : { status: 404, body: { detail: 'no simulado' } };
      const status = r.status ?? 200;
      return { ok: status < 400, status, json: async () => r.body };
    }),
  );
  return calls;
}

const TENANTS = [{ id: 't1', slug: 'acme-fin-co', displayName: 'Acme Financial CO', legalName: 'Acme', countryCode: 'CO', industry: 'FINTECH' }];
const ADMIN = {
  userId: 'u1', tenantId: 't1', tenantSlug: 'acme-fin-co', tenantName: 'Acme', email: 'admin@acme.co', fullName: 'Admin',
  roles: ['TENANT_ADMIN'], permissions: ['iam.users.manage'], timezone: 'America/Bogota', mfaVerified: true,
};

function renderApp(path = '/login') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <AuthProvider>
        <MemoryRouter initialEntries={[path]}>
          <AppRoutes />
        </MemoryRouter>
      </AuthProvider>
    </QueryClientProvider>,
  );
}

async function submitPassword() {
  await screen.findByRole('option', { name: /Acme Financial CO/i });
  fireEvent.change(screen.getByLabelText(/Usuario/i), { target: { value: 'admin@acme.co' } });
  fireEvent.change(screen.getByLabelText(/^Contraseña$/i), { target: { value: 'secreta' } });
  fireEvent.click(screen.getByRole('button', { name: /Iniciar sesión/i }));
}

describe('OmniContact Web — Pruebas QA & Funcionales UI', () => {
  it('renderiza StatusBadge con texto legible y accesibilidad (no solo color)', () => {
    render(<StatusBadge status="PUBLISHED" />);
    // Se muestra en lenguaje claro y conserva el código técnico como ayuda emergente
    expect(screen.getByText('Publicado')).toBeInTheDocument();
    expect(screen.getByTitle('PUBLISHED')).toBeInTheDocument();
  });

  it('renderiza KpiCard con etiqueta, valor y nota auxiliar', () => {
    render(<KpiCard label="AI Containment Rate" value="48.5%" hint="Sin handoff ni recontacto" accent="indigo" />);
    expect(screen.getByText('AI Containment Rate')).toBeInTheDocument();
    expect(screen.getByText('48.5%')).toBeInTheDocument();
    expect(screen.getByText('Sin handoff ni recontacto')).toBeInTheDocument();
  });

  it('renderiza ErrorBanner con role="alert" para lectores de pantalla WCAG', () => {
    render(<ErrorBanner message="Violación de Segregación de Funciones (SoD)" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Violación de Segregación de Funciones (SoD)');
  });

  it('muestra formulario de login con usuario, contraseña y lista desplegable de tenants al no tener sesión', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => [
          {
            id: '11111111-1111-1111-1111-111111111111',
            slug: 'acme-fin-co',
            displayName: 'Acme Financial CO',
            legalName: 'Acme Financial Colombia S.A.S.',
            countryCode: 'CO',
            industry: 'FINTECH',
          },
          {
            id: '22222222-2222-2222-2222-222222222222',
            slug: 'nova-health-mx',
            displayName: 'NovaHealth MX',
            legalName: 'NovaHealth México S.A. de C.V.',
            countryCode: 'MX',
            industry: 'HEALTHCARE',
          },
        ],
      }),
    );

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <AuthProvider>
          <MemoryRouter initialEntries={['/workspace/agent/inbox']}>
            <AppRoutes />
          </MemoryRouter>
        </AuthProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByLabelText(/Usuario/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/^Contraseña$/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/^Organización$/i)).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /Acme Financial CO/i })).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /NovaHealth MX/i })).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it('traduce códigos técnicos a lenguaje claro y nunca muestra el código crudo con guiones bajos', () => {
    expect(humanize('WAITING_HUMAN')).toBe('Espera a un asesor');
    expect(humanize('LEVEL_D_BLOCKED')).toBe('Bloqueada por seguridad');
    expect(humanize('WEB_CHAT')).toBe('Chat web');
    expect(humanize('ALGO_NO_CATALOGADO')).toBe('Algo no catalogado');
    expect(explainRoutingReason('FALTA_SKILL_CERTIFICADA(1)')).toMatch(/habilidad certificada/);
  });

  it('cada persona llega a la primera pantalla que puede ver: el auditor, a Auditoría y sin pedir conversaciones', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => { calls.push(String(url)); return { ok: true, status: 200, json: async () => ({ items: [], total: 0 }) }; }));
    const person = (permissions: string[]) => ({ permissions }) as never;
    expect(homePath(person(['audit.events.read']))).toBe('/workspace/admin/audit');
    expect(homePath(person(['conversation.inbox.handle']))).toBe('/workspace/agent/inbox');
    expect(homePath(null)).toBe('/workspace/agent/inbox');
    setStoredSession('token-de-prueba', {
      userId: 'u9', tenantId: 't1', tenantSlug: 'acme-fin-co', tenantName: 'Acme', email: 'auditor@acme.co',
      fullName: 'Auditor Prueba', roles: ['AUDITOR'], timezone: 'America/Bogota', permissions: ['audit.events.read'],
    } as never);
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AuthProvider><MemoryRouter initialEntries={['/']}><AppRoutes /></MemoryRouter></AuthProvider>
      </QueryClientProvider>,
    );
    const link = await screen.findByRole('link', { name: /Auditoría y seguridad/i });
    expect(link).toHaveAttribute('aria-current', 'page');
    expect(calls.filter((u) => u.includes('/conversations'))).toEqual([]);
    vi.unstubAllGlobals();
  });

  it('el menú solo muestra opciones permitidas: un asesor no ve Administración ni Auditoría', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ items: [], total: 0 }) }));
    setStoredSession('token-de-prueba', {
      userId: 'u1', tenantId: 't1', tenantSlug: 'acme-fin-co', tenantName: 'Acme', email: 'agente@acme.co',
      fullName: 'Asesor Prueba', roles: ['AGENT'], timezone: 'America/Bogota',
      permissions: ['conversation.inbox.handle', 'crm.contacts.read', 'cases.pqrs.manage', 'qa.disputes.raise'],
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <AuthProvider>
          <MemoryRouter initialEntries={['/workspace/agent/inbox']}>
            <AppRoutes />
          </MemoryRouter>
        </AuthProvider>
      </QueryClientProvider>,
    );
    expect((await screen.findAllByText('Mis conversaciones')).length).toBeGreaterThan(0);
    expect(screen.getByText('Clientes')).toBeInTheDocument();
    expect(screen.queryByText('Auditoría y seguridad')).not.toBeInTheDocument();
    expect(screen.queryByText('Usuarios')).not.toBeInTheDocument();
    expect(screen.queryByText('Monitoreo en vivo')).not.toBeInTheDocument();
    sessionStorage.clear();
    vi.unstubAllGlobals();
  });
  it('MFA: con factor activo pide el código y solo entonces guarda la sesión', async () => {
    sessionStorage.clear();
    const calls = mockApi({
      '/api/v1/auth/tenants': { body: TENANTS },
      '/api/v1/auth/session': { status: 202, body: { mfaRequired: true, challengeToken: 'desafio-simulado', methods: ['TOTP'] } },
      '/api/v1/auth/mfa/verify': { status: 201, body: { accessToken: 'token-verificado', user: ADMIN } },
    });
    renderApp();
    await submitPassword();
    const codeInput = await screen.findByLabelText(/Código de verificación/i);
    expect(sessionStorage.getItem('omnicontact_token')).toBeNull();
    fireEvent.change(codeInput, { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: /Verificar e ingresar/i }));
    await waitFor(() => expect(sessionStorage.getItem('omnicontact_token')).toBe('token-verificado'));
    const verify = calls.find((c) => c.url.endsWith('/api/v1/auth/mfa/verify'));
    expect(JSON.parse(String(verify?.init?.body))).toEqual({ challengeToken: 'desafio-simulado', code: '123456' });
    sessionStorage.clear();
    vi.unstubAllGlobals();
  });

  it('MFA: un administrador sin factor debe enrolarlo y ve sus códigos de recuperación antes de entrar', async () => {
    sessionStorage.clear();
    const calls = mockApi({
      '/api/v1/auth/tenants': { body: TENANTS },
      '/api/v1/auth/session': { status: 202, body: { mfaEnrollmentRequired: true, enrollmentToken: 'token-enrolamiento', user: { ...ADMIN, permissions: [] } } },
      '/api/v1/auth/mfa/enrollment': { status: 201, body: { factorId: 'f1', secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', otpauthUri: 'otpauth://totp/x' } },
      '/api/v1/auth/mfa/enrollment/confirm': { status: 201, body: { accessToken: 'token-completo', user: ADMIN, recoveryCodes: ['AAAAA-BBBBB', 'CCCCC-DDDDD'] } },
    });
    renderApp();
    await submitPassword();
    expect(await screen.findByTestId('mfa-secret')).toHaveTextContent('JBSW Y3DP');
    // El token de enrolamiento viaja solo en la cabecera de esas llamadas y nunca se guarda como sesión
    const start = calls.find((c) => c.url.endsWith('/api/v1/auth/mfa/enrollment'));
    expect(new Headers(start?.init?.headers).get('Authorization')).toBe('Bearer token-enrolamiento');
    expect(sessionStorage.getItem('omnicontact_token')).toBeNull();

    fireEvent.change(screen.getByLabelText(/Código de la app/i), { target: { value: '654321' } });
    fireEvent.click(screen.getByRole('button', { name: /Activar verificación/i }));
    expect(await screen.findByTestId('recovery-codes')).toHaveTextContent('AAAAA-BBBBB');
    expect(sessionStorage.getItem('omnicontact_token')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Ya los guardé/i }));
    await waitFor(() => expect(sessionStorage.getItem('omnicontact_token')).toBe('token-completo'));
    sessionStorage.clear();
    vi.unstubAllGlobals();
  });
  it('avisos: la campana muestra los no leídos y permite marcarlos como leídos', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    let unread = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, method: init?.method ?? 'GET' });
        if (url.includes('/api/v1/notifications/') && url.endsWith('/read')) {
          unread = false;
          return { ok: true, status: 200, json: async () => ({ id: 'n1', readAt: '2026-12-05T10:00:00Z' }) };
        }
        if (url.includes('/api/v1/notifications')) {
          return {
            ok: true, status: 200,
            json: async () => ({
              unreadCount: unread ? 1 : 0,
              items: [{ id: 'n1', templateCode: 'CASE_ASSIGNED', priority: 'HIGH', message: 'Se te asignó el caso PQRS-0001.',
                createdAt: '2026-12-05T09:00:00Z', readAt: unread ? null : '2026-12-05T10:00:00Z' }],
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ items: [], total: 0 }) };
      }),
    );
    setStoredSession('token-de-prueba', {
      userId: 'u1', tenantId: 't1', tenantSlug: 'acme-fin-co', tenantName: 'Acme', email: 'agente@acme.co',
      fullName: 'Asesor Prueba', roles: ['AGENT'], timezone: 'America/Bogota',
      permissions: ['conversation.inbox.handle', 'crm.contacts.read', 'cases.pqrs.manage', 'qa.disputes.raise'],
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <AuthProvider>
          <MemoryRouter initialEntries={['/workspace/agent/inbox']}>
            <AppRoutes />
          </MemoryRouter>
        </AuthProvider>
      </QueryClientProvider>,
    );
    const bell = await screen.findByRole('button', { name: 'Avisos: 1 sin leer' });
    fireEvent.click(bell);
    expect(await screen.findByText('Se te asignó el caso PQRS-0001.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Leído' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/v1/notifications/n1/read'))).toBe(true));
    expect(await screen.findByRole('button', { name: 'Avisos' })).toBeInTheDocument();
    sessionStorage.clear();
    vi.unstubAllGlobals();
  });
});
