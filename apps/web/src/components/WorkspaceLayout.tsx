import React, { useState } from 'react';
import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import {
  Activity,
  Building2,
  KeyRound,
  LogOut,
  Menu,
  X,
} from 'lucide-react';
import { can } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { NAV_GROUPS } from './navigation';
import { NotificationBell } from './NotificationBell';
import { ConnectionIndicator, RealtimeProvider } from '../realtime/RealtimeContext';
import { humanize } from '../i18n/labels';
import { ChangePasswordDialog } from './PasswordForms';

export function WorkspaceLayout() {
  const { user, logout, token } = useAuth();
  const navigate = useNavigate();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);

  const handleLogout = () => {
    logout();
    navigate('/login');
  };

  const sidebarContent = (
    <div className="flex h-full flex-col bg-slate-900 text-slate-200">
      <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-600 text-white shadow-sm">
            <Activity className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <p className="text-sm font-bold tracking-tight text-white">OmniContact AI</p>
            <p className="text-[11px] text-slate-400">Centro de contacto</p>
          </div>
        </div>
        <button
          type="button"
          className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 lg:hidden"
          onClick={() => setMobileOpen(false)}
          aria-label="Cerrar menú"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      {/* Tenant Context Indicator */}
      <div className="mx-3 mt-3 rounded-lg border border-slate-800 bg-slate-800/60 p-3">
        <div className="flex items-center gap-2 text-xs font-semibold text-indigo-300">
          <Building2 className="h-3.5 w-3.5" aria-hidden="true" />
          <span className="truncate">{user?.tenantName}</span>
        </div>
        <p className="mt-1 truncate text-[10px] text-slate-400">
          Organización activa (datos aislados)
        </p>
      </div>

      <nav className="flex-1 space-y-5 overflow-y-auto px-3 py-4" aria-label="Navegación principal">
        {NAV_GROUPS.map((group) => ({ ...group, items: group.items.filter((i) => can(user, ...i.perms)) }))
          .filter((group) => group.items.length > 0)
          .map((group) => (
          <div key={group.title}>
            <p className="mb-1.5 px-2.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              {group.title}
            </p>
            <ul className="space-y-1">
              {group.items.map((item) => {
                const Icon = item.icon;
                return (
                  <li key={item.to}>
                    <NavLink
                      to={item.to}
                      onClick={() => setMobileOpen(false)}
                      className={({ isActive }) =>
                        `flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium transition ${
                          isActive
                            ? 'bg-indigo-600 text-white shadow-xs'
                            : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                        }`
                      }
                    >
                      <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span className="flex flex-col leading-tight">
                        <span>{item.label}</span>
                        <span className="text-[10px] font-normal">{item.hint}</span>
                      </span>
                    </NavLink>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>

      <div className="border-t border-slate-800 p-3">
        <div className="mb-2 px-2">
          <p className="truncate text-xs font-semibold text-white">{user?.fullName}</p>
          <p className="truncate text-[11px] text-slate-400">{user?.email}</p>
          <div className="mt-1.5 flex flex-wrap gap-1">
            {user?.roles.map((r) => (
              <span
                key={r}
                className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-indigo-300"
              >
                {humanize(r)}
              </span>
            ))}
          </div>
        </div>
        <button
          type="button"
          onClick={() => setChangingPassword(true)}
          className="mb-2 flex w-full items-center justify-center gap-2 rounded-lg px-3 py-1.5 text-xs text-slate-300 transition hover:bg-slate-800"
        >
          <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
          Cambiar mi contraseña
        </button>
        <button
          type="button"
          onClick={handleLogout}
          className="flex w-full items-center justify-center gap-2 rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-2 text-xs font-medium text-slate-200 transition hover:bg-slate-700"
        >
          <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
          Cerrar sesión
        </button>
      </div>
    </div>
  );

  return (
    <RealtimeProvider token={token}>
    <div className="flex min-h-screen bg-slate-50">
      {changingPassword && (
        <ChangePasswordDialog
          mfaEnabled={Boolean(user?.mfaEnabled)}
          onClose={() => setChangingPassword(false)}
          onChanged={() => {
            setChangingPassword(false);
            // El aviso viaja aparte: al cerrar la sesión, la ruta protegida redirige al ingreso sin parámetros
            sessionStorage.setItem('omnicontact_login_notice', 'password-changed');
            logout();
            navigate('/login');
          }}
        />
      )}
      {/* Desktop sidebar */}
      <aside className="hidden w-64 shrink-0 lg:block">{sidebarContent}</aside>

      {/* Mobile drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div className="w-64 shrink-0 shadow-xl">{sidebarContent}</div>
          <div className="flex-1 bg-slate-950/50" onClick={() => setMobileOpen(false)} />
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex items-center justify-between border-b border-slate-200 bg-white/95 px-4 py-3 backdrop-blur-xs lg:px-6">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              className="rounded-lg border border-slate-200 p-1.5 text-slate-700 hover:bg-slate-100 lg:hidden"
              aria-label="Abrir menú"
            >
              <Menu className="h-5 w-5" />
            </button>
            <div className="flex items-center gap-2 text-xs text-slate-600">
              {/* Fase 9: estado REAL de la conexión en tiempo real (antes era un indicador fijo) */}
              <ConnectionIndicator />
              <span className="hidden text-slate-500 sm:inline">•</span>
              <span className="hidden text-slate-500 sm:inline">Zona horaria: {user?.timezone}</span>
            </div>
          </div>
          <div className="flex items-center gap-3">
          <NotificationBell />
          {/* El contrato de la API está apagado en producción: el enlace solo existe si se construye para verlo */}
          {(import.meta.env.DEV || import.meta.env.VITE_API_DOCS === 'true') && can(user, 'channel.accounts.manage') && (
            <a
              href={`${import.meta.env.VITE_API_URL ?? 'http://localhost:3001'}/api/docs`}
              target="_blank"
              rel="noreferrer"
              className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
            >
              Documentación técnica del API
            </a>
          )}
          </div>
        </header>

        <main className="flex-1 p-4 lg:p-6">
          <Outlet />
        </main>
      </div>
    </div>
    </RealtimeProvider>
  );
}
