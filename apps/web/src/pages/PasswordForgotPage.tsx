import React, { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Activity, MailCheck } from 'lucide-react';
import { apiFetch } from '../api/client';
import { ErrorBanner } from '../components/UiPrimitives';

/**
 * «¿Olvidaste tu contraseña?» en su propia pantalla. La respuesta es la misma exista o no la cuenta, y esté
 * activa o no (decisión del 2026-12-11): así nadie puede averiguar qué correos tienen cuenta. Las cuentas
 * inactivas no reciben enlace; el mensaje indica acudir al administrador si no llega.
 */
export function PasswordForgotPage() {
  const location = useLocation();
  const [email, setEmail] = useState(() => {
    const s = location.state as { email?: unknown } | null;
    return typeof s?.email === 'string' ? s.email : '';
  });
  const [sent, setSent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    document.title = 'Restablecer contraseña · OmniContact';
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSending(true);
    try {
      const r = await apiFetch<{ message: string }>('/api/v1/auth/password/forgot', { method: 'POST', body: JSON.stringify({ email: email.trim() }) });
      setSent(r.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo enviar la solicitud.');
    } finally {
      setSending(false);
    }
  };

  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-slate-950 px-4 py-10 text-slate-100">
      <div className="w-full max-w-md">
        <div className="mb-7 text-center">
          <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-600">
            <Activity className="h-6 w-6 text-white" aria-hidden="true" />
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-white">Restablecer contraseña</h1>
          <p className="mt-1.5 text-sm text-slate-300">OmniContact AI Contact Center</p>
        </div>
        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl">
          {sent ? (
            <div className="space-y-3 text-sm" role="status">
              <p className="flex items-start gap-2 text-emerald-200">
                <MailCheck className="mt-0.5 h-5 w-5 shrink-0 text-emerald-300" aria-hidden="true" /> {sent}
              </p>
              <p className="text-slate-300">El enlace vence en 60 minutos. Revisa también la carpeta de correo no deseado. Tu contraseña actual sigue valiendo hasta que elijas una nueva.</p>
            </div>
          ) : (
            <form onSubmit={(e) => void submit(e)} className="space-y-4" aria-label="Restablecer contraseña">
              {error && <ErrorBanner message={error} />}
              <p className="text-sm text-slate-300">Escribe el correo de tu cuenta. Te enviaremos un enlace para elegir una contraseña nueva.</p>
              <div>
                <label htmlFor="forgot-email" className="block text-xs font-semibold text-slate-300">Correo corporativo</label>
                <input id="forgot-email" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)}
                  className="mt-1.5 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-white" />
              </div>
              <button type="submit" disabled={sending || !email.trim()}
                className="w-full rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500 disabled:opacity-50">
                {sending ? 'Enviando…' : 'Enviar enlace'}
              </button>
            </form>
          )}
          <Link to="/login" className="mt-4 block text-center text-xs text-indigo-300 underline hover:text-indigo-200">Volver al ingreso</Link>
        </div>
      </div>
    </main>
  );
}
