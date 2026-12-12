import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../context/AuthContext';
import { AppRoutes } from '../App';
import { setStoredSession } from '../api/client';

/**
 * F13-21 — Pantallas de contraseña. Simulación de red SOLO para la interfaz; el flujo real (base, enlaces,
 * reglas y envío) está en apps/api/test/password-lifecycle.spec.ts.
 */
function mockApi(routes: Record<string, { status?: number; body: unknown }>) {
  const calls: Array<{ url: string; body?: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const key = Object.keys(routes).find((k) => url.includes(k));
    const r = key ? routes[key] : { status: 404, body: { detail: 'no simulado' } };
    const status = r.status ?? 200;
    return { ok: status < 400, status, json: async () => r.body };
  }));
  return calls;
}

function renderAt(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}><AuthProvider><MemoryRouter initialEntries={[path]}><AppRoutes /></MemoryRouter></AuthProvider></QueryClientProvider>,
  );
}

const TOKEN = 'A'.repeat(43);

describe('F13-21 — contraseñas en la interfaz', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    sessionStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  it('el enlace se lee del fragmento, se borra de la barra de direcciones y guarda la contraseña', async () => {
    window.history.replaceState(null, '', `/password/set#token=${TOKEN}`);
    const calls = mockApi({ '/api/v1/auth/password/setup': { status: 201, body: { purpose: 'ACTIVATION' } } });
    renderAt('/password/set');
    expect(window.location.hash).toBe('');
    fireEvent.change(screen.getByLabelText('Contraseña nueva'), { target: { value: 'FraseLargaSegura26' } });
    fireEvent.change(screen.getByLabelText('Repite la contraseña nueva'), { target: { value: 'OtraDistinta2026!' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar contraseña' }));
    expect(await screen.findByText('Las dos contraseñas no coinciden.')).toBeTruthy();
    expect(calls).toHaveLength(0);
    fireEvent.change(screen.getByLabelText('Repite la contraseña nueva'), { target: { value: 'FraseLargaSegura26' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar contraseña' }));
    expect(await screen.findByText(/Tu contraseña quedó guardada/)).toBeTruthy();
    expect(calls[0].body).toEqual({ token: TOKEN, newPassword: 'FraseLargaSegura26' });
  });

  it('sin código en el enlace lo dice y no muestra el formulario', () => {
    mockApi({});
    renderAt('/password/set');
    expect(screen.getByText(/El enlace está incompleto/)).toBeTruthy();
    expect(screen.queryByLabelText('Contraseña nueva')).toBeNull();
  });

  it('«¿Olvidaste tu contraseña?» abre su propia pantalla con el correo escrito y da la misma respuesta siempre', async () => {
    const calls = mockApi({
      '/api/v1/auth/tenants': { body: [] },
      '/api/v1/auth/password/forgot': { status: 202, body: { message: 'Si el correo pertenece a una cuenta activa, recibirás un enlace para elegir una contraseña nueva. Si no te llega en unos minutos o tu cuenta está inactiva, comunícate con el administrador.' } },
    });
    renderAt('/login');
    fireEvent.change(screen.getByLabelText('Usuario (Correo corporativo)'), { target: { value: 'ana@acme.co' } });
    fireEvent.click(screen.getByRole('link', { name: '¿Olvidaste tu contraseña?' }));
    expect(await screen.findByRole('heading', { name: 'Restablecer contraseña' })).toBeTruthy();
    expect((screen.getByLabelText('Correo corporativo') as HTMLInputElement).value).toBe('ana@acme.co');
    fireEvent.click(screen.getByRole('button', { name: 'Enviar enlace' }));
    expect((await screen.findByRole('status')).textContent).toMatch(/recibirás un enlace.*comunícate con el administrador/);
    expect(screen.queryByRole('button', { name: 'Enviar enlace' })).toBeNull();
    expect(calls.find((c) => c.url.endsWith('/password/forgot'))?.body).toEqual({ email: 'ana@acme.co' });
  });

  it('crear un usuario ya no pide contraseña y, sin correo configurado, muestra el enlace una sola vez', async () => {
    setStoredSession('tok', {
      userId: 'u1', tenantId: 't1', tenantSlug: 'acme', tenantName: 'Acme', email: 'admin@acme.co', fullName: 'Admin',
      roles: ['TENANT_ADMIN'], permissions: ['iam.users.manage'], timezone: 'America/Bogota', mfaVerified: true,
    });
    const calls = mockApi({
      '/api/v1/admin/users?': { body: { items: [{ id: 'u9', email: 'nueva@acme.co', full_name: 'Nueva Persona', mfa_enabled: false, membership_status: 'ACTIVE',
        employee_code: null, job_title: null, roles: [], has_password: false,
        pending_password: { purpose: 'ACTIVATION', expiresAt: '2026-12-14T12:00:00Z', delivery: 'EMAIL', deliveryStatus: 'FAILED' } }], total: 1 } },
      '/api/v1/admin/roles': { body: { items: [] } },
      '/api/v1/admin/users': { status: 201, body: { id: 'u9', email: 'nueva@acme.co', activation: { delivery: 'SHOWN_ONCE', code: TOKEN, link: `http://web/password/set#token=${TOKEN}`, expiresAt: '2026-12-14T12:00:00Z' } } },
      '/api/v1/notifications': { body: { items: [], unread: 0 } },
    });
    renderAt('/workspace/admin/users');
    expect(await screen.findByText(/Pendiente de activar · el correo falló/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Nuevo Usuario/ }));
    expect(screen.queryByText(/Contraseña inicial/)).toBeNull();
    fireEvent.change(screen.getByLabelText('Nombre completo *'), { target: { value: 'Nueva Persona' } });
    fireEvent.change(screen.getByLabelText('Correo corporativo *'), { target: { value: 'nueva@acme.co' } });
    fireEvent.click(screen.getByRole('button', { name: 'Crear Usuario' }));
    expect(await screen.findByText(/Solo se muestra esta vez/)).toBeTruthy();
    expect(screen.getByText(`http://web/password/set#token=${TOKEN}`)).toBeTruthy();
    const post = calls.find((c) => c.url.endsWith('/api/v1/admin/users') && c.body);
    expect(post?.body).not.toHaveProperty('password');
  });

  it('el menú ofrece cambiar la contraseña y pide el código si hay segundo factor', async () => {
    setStoredSession('tok', {
      userId: 'u1', tenantId: 't1', tenantSlug: 'acme', tenantName: 'Acme', email: 'ana@acme.co', fullName: 'Ana',
      roles: ['AGENT'], permissions: [], timezone: 'America/Bogota', mfaEnabled: true,
    });
    const calls = mockApi({ '/api/v1/auth/password/change': { status: 201, body: { revokedSessions: 2 } }, '/api/v1/auth/tenants': { body: [] }, '/api/v1/': { body: { items: [] } } });
    renderAt('/workspace/training');
    fireEvent.click((await screen.findAllByRole('button', { name: 'Cambiar mi contraseña' }))[0]);
    fireEvent.change(screen.getByLabelText('Contraseña actual'), { target: { value: 'ActualSegura2026' } });
    fireEvent.change(screen.getByLabelText('Contraseña nueva'), { target: { value: 'NuevaSegura2026!' } });
    fireEvent.change(screen.getByLabelText('Repite la contraseña nueva'), { target: { value: 'NuevaSegura2026!' } });
    fireEvent.change(screen.getByLabelText('Código de tu aplicación de verificación'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cambiar contraseña' }));
    await waitFor(() => expect(screen.getByText(/Tu contraseña cambió/)).toBeTruthy());
    expect(calls.find((c) => c.url.endsWith('/password/change'))?.body).toEqual({ currentPassword: 'ActualSegura2026', newPassword: 'NuevaSegura2026!', mfaCode: '123456' });
  });

  it('si el cambio falla, muestra el error y no deja el aviso de contraseña cambiada', async () => {
    setStoredSession('tok', {
      userId: 'u1', tenantId: 't1', tenantSlug: 'acme', tenantName: 'Acme', email: 'ana@acme.co', fullName: 'Ana',
      roles: ['AGENT'], permissions: [], timezone: 'America/Bogota', mfaEnabled: false,
    });
    mockApi({ '/api/v1/auth/password/change': { status: 400, body: { code: 'PASSWORD_CURRENT_INVALID', detail: 'La contraseña actual no es correcta.' } }, '/api/v1/auth/tenants': { body: [] }, '/api/v1/': { body: { items: [] } } });
    renderAt('/workspace/training');
    fireEvent.click((await screen.findAllByRole('button', { name: 'Cambiar mi contraseña' }))[0]);
    fireEvent.change(screen.getByLabelText('Contraseña actual'), { target: { value: 'Equivocada2026!' } });
    fireEvent.change(screen.getByLabelText('Contraseña nueva'), { target: { value: 'NuevaSegura2026!' } });
    fireEvent.change(screen.getByLabelText('Repite la contraseña nueva'), { target: { value: 'NuevaSegura2026!' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cambiar contraseña' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/contraseña actual/i));
    expect(sessionStorage.getItem('omnicontact_login_notice')).toBeNull();
    expect(screen.queryByText(/Tu contraseña cambió/)).toBeNull();
  });

  it('el aviso de contraseña cambiada sobrevive a una recarga del ingreso con ?expired y se borra al volver a entrar', async () => {
    sessionStorage.setItem('omnicontact_login_notice', 'password-changed');
    mockApi({ '/api/v1/auth/tenants': { body: [] } });
    const first = renderAt('/login');
    expect(await screen.findByText(/Tu contraseña cambió/)).toBeTruthy();
    first.unmount();
    // Otra petición recibió el 401 y recargó la pantalla con ?expired=1
    renderAt('/login?expired=1');
    expect(await screen.findByText(/Tu contraseña cambió/)).toBeTruthy();
    expect(screen.queryByText(/Tu sesión terminó/)).toBeNull();
    fireEvent.submit(document.querySelector('#login-email')!.closest('form')!);
    expect(sessionStorage.getItem('omnicontact_login_notice')).toBeNull();
  });
});
