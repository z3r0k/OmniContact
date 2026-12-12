import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Activity, CheckCircle2, KeyRound } from 'lucide-react';
import { apiFetch } from '../api/client';
import { ErrorBanner } from '../components/UiPrimitives';
import { PasswordRules, NewPasswordFields } from '../components/PasswordForms';

/** Lee el código del enlace (#token=…) y lo quita de la barra de direcciones y del historial. */
function takeTokenFromUrl(): string {
  const m = /(?:^#|&)token=([A-Za-z0-9_-]{20,100})/.exec(window.location.hash);
  if (window.location.hash) window.history.replaceState(null, '', window.location.pathname);
  return m?.[1] ?? '';
}

/** F13-21 — La persona elige su contraseña con el enlace de un solo uso (alta o restablecimiento). */
export function PasswordSetPage() {
  const [token] = useState(takeTokenFromUrl);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    document.title = 'Elegir contraseña · OmniContact';
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (password !== confirm) {
      setError('Las dos contraseñas no coinciden.');
      return;
    }
    setSending(true);
    try {
      await apiFetch('/api/v1/auth/password/setup', { method: 'POST', body: JSON.stringify({ token, newPassword: password }) });
      setDone(true);
      setPassword('');
      setConfirm('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo guardar la contraseña.');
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
          <h1 className="text-2xl font-bold tracking-tight text-white">Elige tu contraseña</h1>
          <p className="mt-1.5 text-sm text-slate-300">OmniContact AI Contact Center</p>
        </div>
        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl">
          {done ? (
            <div className="space-y-4 text-sm" role="status">
              <p className="flex items-center gap-2 font-semibold text-emerald-300">
                <CheckCircle2 className="h-5 w-5" aria-hidden="true" /> Listo. Tu contraseña quedó guardada.
              </p>
              <p className="text-slate-300">Cerramos las sesiones que tuvieras abiertas. Entra con tu contraseña nueva.</p>
              <Link to="/login" className="block rounded-lg bg-indigo-600 px-4 py-2.5 text-center font-semibold text-white hover:bg-indigo-500">
                Ir al ingreso
              </Link>
            </div>
          ) : !token ? (
            <div className="space-y-4 text-sm">
              <ErrorBanner message="El enlace está incompleto. Ábrelo de nuevo desde el correo, o pide uno nuevo en «¿Olvidaste tu contraseña?»." />
              <Link to="/login" className="block text-center text-indigo-300 underline">Volver al ingreso</Link>
            </div>
          ) : (
            <form onSubmit={(e) => void submit(e)} className="space-y-4" aria-label="Elegir contraseña">
              {error && <ErrorBanner message={error} />}
              <p className="flex items-start gap-2 text-sm text-slate-300">
                <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-indigo-400" aria-hidden="true" />
                El enlace sirve una sola vez. Al guardar, se cierran todas tus sesiones.
              </p>
              <NewPasswordFields password={password} confirm={confirm} onPassword={setPassword} onConfirm={setConfirm} dark />
              <PasswordRules dark />
              <button type="submit" disabled={sending || !password || !confirm}
                className="w-full rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500 disabled:opacity-50">
                {sending ? 'Guardando…' : 'Guardar contraseña'}
              </button>
            </form>
          )}
        </div>
      </div>
    </main>
  );
}
