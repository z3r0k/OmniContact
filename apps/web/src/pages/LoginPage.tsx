import React, { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  Activity,
  Building2,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  KeyRound,
  Mail,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import { apiFetch, AuthUser, DemoAccount } from '../api/client';
import { EnrollmentStart, useAuth } from '../context/AuthContext';
import { ErrorBanner } from '../components/UiPrimitives';

/** La ayuda con cuentas y clave de demostración solo existe en compilaciones de desarrollo (F13-21). */
const DEMO_HELP = import.meta.env.DEV || import.meta.env.VITE_DEMO_LOGIN === 'true';

export interface TenantOption {
  id: string;
  slug: string;
  displayName: string;
  legalName: string;
  countryCode: string | null;
  industry: string | null;
}

type Step =
  | { name: 'password' }
  | { name: 'mfa'; challengeToken: string }
  | { name: 'enroll'; enrollmentToken: string; user: AuthUser; enrollment?: EnrollmentStart }
  | { name: 'recovery'; codes: string[]; session: { accessToken: string; user: AuthUser } };

const inputCls =
  'w-full rounded-lg border border-slate-700 bg-slate-950 py-2.5 px-3 text-sm text-white placeholder-slate-500 focus:border-indigo-500';
const primaryBtn =
  'mt-2 w-full rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-indigo-500 disabled:opacity-50';

export function LoginPage() {
  const { login, verifyMfa, startEnrollment, confirmEnrollment, activateSession } = useAuth();
  const navigate = useNavigate();
  const [step, setStep] = useState<Step>({ name: 'password' });
  const [code, setCode] = useState('');

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [tenantSlug, setTenantSlug] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showDevHelp, setShowDevHelp] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const location = useLocation();
  const [notice] = useState(() => {
    const q = new URLSearchParams(location.search);
    const pending = sessionStorage.getItem('omnicontact_login_notice');
    if (pending === 'password-changed') return 'Tu contraseña cambió y se cerraron todas tus sesiones. Entra con la contraseña nueva.';
    if (q.get('expired')) return 'Tu sesión terminó. Vuelve a entrar.';
    return null;
  });

  // El aviso se borra cuando la persona vuelve a intentar entrar, no al montar: tras cambiar la contraseña,
  // una petición que recibió el 401 puede recargar esta pantalla después de que ya se mostró.

  const tenantsQuery = useQuery({
    queryKey: ['auth-tenants'],
    queryFn: () => apiFetch<TenantOption[]>('/api/v1/auth/tenants'),
  });

  const demoAccountsQuery = useQuery({
    queryKey: ['demo-accounts'],
    enabled: DEMO_HELP && showDevHelp,
    queryFn: () => apiFetch<DemoAccount[]>('/api/v1/auth/demo-accounts'),
  });

  useEffect(() => {
    if (!tenantSlug && tenantsQuery.data && tenantsQuery.data.length > 0) {
      setTenantSlug(tenantsQuery.data[0].slug);
    }
  }, [tenantSlug, tenantsQuery.data]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    sessionStorage.removeItem('omnicontact_login_notice');

    if (!tenantSlug) {
      setError('Selecciona la organización a la que deseas entrar.');
      return;
    }

    setSubmitting(true);
    try {
      const result = await login(email.trim(), password, tenantSlug);
      setCode('');
      if (result.kind === 'done') navigate('/workspace');
      else if (result.kind === 'mfa') setStep({ name: 'mfa', challengeToken: result.challengeToken });
      else {
        const enrollment = await startEnrollment(result.enrollmentToken);
        setStep({ name: 'enroll', enrollmentToken: result.enrollmentToken, user: result.user, enrollment });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No fue posible iniciar sesión.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleMfa = async (e: React.FormEvent) => {
    e.preventDefault();
    if (step.name !== 'mfa') return;
    setError(null);
    setSubmitting(true);
    try {
      await verifyMfa(step.challengeToken, code.trim());
      navigate('/workspace');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No fue posible verificar el código.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleEnroll = async (e: React.FormEvent) => {
    e.preventDefault();
    if (step.name !== 'enroll') return;
    setError(null);
    setSubmitting(true);
    try {
      const { session, recoveryCodes } = await confirmEnrollment(step.enrollmentToken, code.trim());
      setCode('');
      setStep({ name: 'recovery', codes: recoveryCodes, session });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No fue posible confirmar el código.');
    } finally {
      setSubmitting(false);
    }
  };

  const backToPassword = () => {
    setStep({ name: 'password' });
    setCode('');
    setError(null);
  };

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-slate-950 px-4 py-10 text-slate-100">
      <div className="w-full max-w-md">
        {/* Branding */}
        <div className="mb-7 text-center">
          <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-600 shadow-lg shadow-indigo-600/30">
            <Activity className="h-6 w-6 text-white" aria-hidden="true" />
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-white">OmniContact AI Contact Center</h1>
          <p className="mt-1.5 text-sm text-slate-400">
            Ingresa con tu correo, contraseña y organización
          </p>
        </div>

        {/* Main Login Card */}
        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl">
          {error && <ErrorBanner message={error} />}
          {step.name === 'password' && notice && (
            <p role="status" className="mb-4 rounded-lg border border-emerald-800 bg-emerald-950/60 p-3 text-sm text-emerald-200">{notice}</p>
          )}

          {step.name === 'mfa' && (
            <form onSubmit={(e) => void handleMfa(e)} className="space-y-4" aria-label="Verificación en dos pasos">
              <div className="flex items-start gap-3 rounded-lg border border-slate-800 bg-slate-950/60 p-3 text-sm text-slate-300">
                <Smartphone className="mt-0.5 h-5 w-5 shrink-0 text-indigo-400" aria-hidden="true" />
                <p>Abre tu app de autenticación e ingresa el código de 6 dígitos. Si no tienes el teléfono, usa uno de tus códigos de recuperación.</p>
              </div>
              <div>
                <label htmlFor="mfa-code" className="block text-xs font-semibold text-slate-300">
                  Código de verificación
                </label>
                <input
                  id="mfa-code"
                  autoComplete="one-time-code"
                  inputMode="text"
                  required
                  autoFocus
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  placeholder="123456 o ABCDE-FGHIJ"
                  className={`mt-1.5 font-mono tracking-widest ${inputCls}`}
                />
              </div>
              <button type="submit" disabled={submitting || code.trim().length < 6} className={primaryBtn}>
                {submitting ? 'Verificando...' : 'Verificar e ingresar'}
              </button>
              <button type="button" onClick={backToPassword} className="w-full text-xs text-slate-400 hover:text-slate-200">
                Volver
              </button>
            </form>
          )}

          {step.name === 'enroll' && (
            <form onSubmit={(e) => void handleEnroll(e)} className="space-y-4" aria-label="Configurar verificación en dos pasos">
              <div className="rounded-lg border border-amber-700/50 bg-amber-950/30 p-3 text-sm text-amber-100">
                Tu cuenta tiene permisos de administración. Antes de continuar debes activar la verificación en dos pasos.
              </div>
              <ol className="list-decimal space-y-2 pl-5 text-sm text-slate-300">
                <li>
                  En tu app de autenticación (Microsoft Authenticator, Google Authenticator, Authy…) agrega una cuenta con esta clave:
                  <code data-testid="mfa-secret" className="mt-1.5 block break-all rounded bg-slate-950 px-2 py-1.5 font-mono text-indigo-300">
                    {step.enrollment?.secret.replace(/(.{4})/g, '$1 ').trim()}
                  </code>
                  {step.enrollment && (
                    <a href={step.enrollment.otpauthUri} className="mt-1 inline-block text-xs text-indigo-400 underline">
                      Abrir en la app de este dispositivo
                    </a>
                  )}
                </li>
                <li>Escribe el código de 6 dígitos que muestra la app.</li>
              </ol>
              <div>
                <label htmlFor="enroll-code" className="block text-xs font-semibold text-slate-300">
                  Código de la app
                </label>
                <input
                  id="enroll-code"
                  autoComplete="one-time-code"
                  inputMode="numeric"
                  required
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  placeholder="123456"
                  className={`mt-1.5 font-mono tracking-widest ${inputCls}`}
                />
              </div>
              <button type="submit" disabled={submitting || code.trim().length < 6} className={primaryBtn}>
                {submitting ? 'Confirmando...' : 'Activar verificación en dos pasos'}
              </button>
              <button type="button" onClick={backToPassword} className="w-full text-xs text-slate-400 hover:text-slate-200">
                Cancelar
              </button>
            </form>
          )}

          {step.name === 'recovery' && (
            <div className="space-y-4" aria-label="Códigos de recuperación">
              <p className="text-sm text-slate-300">
                Guarda estos códigos en un lugar seguro. Cada uno sirve <strong>una sola vez</strong> si pierdes tu teléfono y{' '}
                <strong>no se volverán a mostrar</strong>.
              </p>
              <ul data-testid="recovery-codes" className="grid grid-cols-2 gap-2 rounded-lg bg-slate-950 p-3 font-mono text-sm text-indigo-300">
                {step.codes.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
              <button
                type="button"
                className={primaryBtn}
                onClick={() => {
                  activateSession(step.session);
                  navigate('/workspace');
                }}
              >
                Ya los guardé, continuar
              </button>
            </div>
          )}

          {step.name === 'password' && (
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            {/* Usuario */}
            <div>
              <label htmlFor="login-email" className="block text-xs font-semibold text-slate-300">
                Usuario (Correo corporativo)
              </label>
              <div className="relative mt-1.5">
                <Mail
                  className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500"
                  aria-hidden="true"
                />
                <input
                  id="login-email"
                  type="email"
                  autoComplete="username"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="ejemplo@empresa.com"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 py-2.5 pl-9 pr-3 text-sm text-white placeholder-slate-500 focus:border-indigo-500"
                />
              </div>
            </div>

            {/* Contraseña */}
            <div>
              <label htmlFor="login-password" className="block text-xs font-semibold text-slate-300">
                Contraseña
              </label>
              <div className="relative mt-1.5">
                <KeyRound
                  className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500"
                  aria-hidden="true"
                />
                <input
                  id="login-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Ingresa tu contraseña"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 py-2.5 pl-9 pr-10 text-sm text-white placeholder-slate-500 focus:border-indigo-500"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-slate-400 hover:text-slate-200"
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            {/* Selector de Tenant */}
            <div>
              <label htmlFor="login-tenant" className="block text-xs font-semibold text-slate-300">
                Organización
              </label>
              <div className="relative mt-1.5">
                <Building2
                  className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500"
                  aria-hidden="true"
                />
                <select
                  id="login-tenant"
                  required
                  value={tenantSlug}
                  onChange={(e) => setTenantSlug(e.target.value)}
                  disabled={tenantsQuery.isLoading}
                  className="w-full appearance-none rounded-lg border border-slate-700 bg-slate-950 py-2.5 pl-9 pr-9 text-sm text-white focus:border-indigo-500 disabled:opacity-60"
                >
                  {tenantsQuery.isLoading && <option value="">Cargando lista de tenants...</option>}
                  {!tenantsQuery.isLoading && (tenantsQuery.data ?? []).length === 0 && (
                    <option value="">No hay tenants disponibles</option>
                  )}
                  {(tenantsQuery.data ?? []).map((t) => (
                    <option key={t.id} value={t.slug}>
                      {t.displayName} ({t.slug}){t.countryCode ? ` — ${t.countryCode}` : ''}
                    </option>
                  ))}
                </select>
                <ChevronDown
                  className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
                  aria-hidden="true"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={submitting || tenantsQuery.isLoading || !tenantSlug}
              className="mt-2 w-full rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-indigo-500 disabled:opacity-50"
            >
              {submitting ? 'Validando credenciales...' : 'Iniciar sesión'}
            </button>
            <Link to="/password/forgot" state={{ email: email.trim() }}
              className="block w-full text-center text-xs text-indigo-300 underline hover:text-indigo-200">
              ¿Olvidaste tu contraseña?
            </Link>
          </form>
          )}


          {/* Indicador de seguridad multi-tenant */}
          <div className="mt-5 flex items-center justify-center gap-1.5 border-t border-slate-800 pt-4 text-[11px] text-slate-400">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
            <span>Cada organización solo ve su propia información</span>
          </div>
        </div>

        {/* Ayuda opcional plegable para pruebas locales: no existe en la compilación de producción */}
        {DEMO_HELP && (
        <div className="mt-4 rounded-xl border border-slate-800/80 bg-slate-900/60">
          <button
            type="button"
            onClick={() => setShowDevHelp((v) => !v)}
            className="flex w-full items-center justify-between px-4 py-2.5 text-xs font-medium text-slate-400 hover:text-slate-200"
          >
            <span>¿Necesitas credenciales de prueba locales?</span>
            {showDevHelp ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
          </button>

          {showDevHelp && (
            <div className="border-t border-slate-800 px-4 py-3 text-xs text-slate-300">
              <p className="mb-2 text-slate-400">
                Contraseña local para todos los usuarios de prueba:{' '}
                <code className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-indigo-300">
                  OmniContact2026!
                </code>
              </p>
              <p className="mb-2 text-slate-400">
                Las cuentas de administración piden además verificación en dos pasos (ver docs/remediation/01-seguridad-mfa-breakglass-websocket.md).
              </p>
              <div className="space-y-1.5">
                {(demoAccountsQuery.data ?? []).map((acc) => (
                  <button
                    key={`${acc.tenantSlug}-${acc.email}`}
                    type="button"
                    onClick={() => {
                      setEmail(acc.email);
                      setPassword('OmniContact2026!');
                      setTenantSlug(acc.tenantSlug);
                      setError(null);
                    }}
                    className="flex w-full items-center justify-between rounded-lg border border-slate-800 bg-slate-950/70 px-2.5 py-1.5 text-left hover:border-indigo-500"
                  >
                    <span className="truncate font-mono text-[11px] text-slate-200">{acc.email}</span>
                    <span className="ml-2 shrink-0 text-[10px] text-indigo-300">
                      {acc.roles[0]} • {acc.tenantSlug}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
        )}
      </div>
    </div>
  );
}
