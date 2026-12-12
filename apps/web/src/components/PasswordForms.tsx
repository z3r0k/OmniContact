import React, { useId, useState } from 'react';
import { KeyRound, X } from 'lucide-react';
import { apiFetch } from '../api/client';
import { ErrorBanner } from './UiPrimitives';

/** Reglas aprobadas (F13-21). La API las vuelve a comprobar. */
export function PasswordRules({ dark = false }: { dark?: boolean }) {
  return (
    <ul className={`list-disc space-y-0.5 pl-5 text-xs ${dark ? 'text-slate-300' : 'text-slate-600'}`} aria-label="Requisitos de la contraseña">
      <li>Al menos 12 caracteres. Una frase de varias palabras sirve bien.</li>
      <li>Que no contenga tu nombre ni tu correo.</li>
      <li>Distinta de la actual y de las claves de demostración.</li>
    </ul>
  );
}

export function NewPasswordFields({ password, confirm, onPassword, onConfirm, dark = false }: {
  password: string; confirm: string; onPassword: (v: string) => void; onConfirm: (v: string) => void; dark?: boolean;
}) {
  const id = useId();
  const label = `block text-xs font-semibold ${dark ? 'text-slate-300' : 'text-slate-700'}`;
  const input = dark
    ? 'mt-1.5 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-white'
    : 'mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm';
  return (
    <>
      <div>
        <label htmlFor={`${id}-new`} className={label}>Contraseña nueva</label>
        <input id={`${id}-new`} type="password" autoComplete="new-password" required minLength={12} value={password}
          onChange={(e) => onPassword(e.target.value)} className={input} />
      </div>
      <div>
        <label htmlFor={`${id}-again`} className={label}>Repite la contraseña nueva</label>
        <input id={`${id}-again`} type="password" autoComplete="new-password" required value={confirm}
          onChange={(e) => onConfirm(e.target.value)} className={input} />
      </div>
    </>
  );
}

/** Cambiar la propia contraseña. Al terminar, la API cierra todas las sesiones. */
export function ChangePasswordDialog({ mfaEnabled, onClose, onChanged }: { mfaEnabled: boolean; onClose: () => void; onChanged: () => void }) {
  const [current, setCurrent] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (password !== confirm) {
      setError('Las dos contraseñas nuevas no coinciden.');
      return;
    }
    setSending(true);
    // Se marca antes de enviar: al cambiarla se cierran todas las sesiones, y otra petición en curso puede
    // recibir el 401 y llevar al ingreso antes que esta respuesta. Así el ingreso muestra el aviso correcto.
    sessionStorage.setItem('omnicontact_login_notice', 'password-changed');
    try {
      await apiFetch('/api/v1/auth/password/change', {
        method: 'POST',
        body: JSON.stringify({ currentPassword: current, newPassword: password, ...(mfaEnabled ? { mfaCode: code.trim() } : {}) }),
      });
      onChanged();
    } catch (err) {
      sessionStorage.removeItem('omnicontact_login_notice');
      setError(err instanceof Error ? err.message : 'No se pudo cambiar la contraseña.');
    } finally {
      setSending(false);
    }
  };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4" role="dialog" aria-modal="true" aria-labelledby="change-pw-title">
      <form onSubmit={(e) => void submit(e)} className="w-full max-w-md space-y-3 rounded-xl bg-white p-5 text-slate-900 shadow-xl">
        <div className="flex items-center justify-between">
          <h2 id="change-pw-title" className="flex items-center gap-2 text-sm font-bold"><KeyRound className="h-4 w-4 text-indigo-600" aria-hidden="true" /> Cambiar mi contraseña</h2>
          <button type="button" onClick={onClose} aria-label="Cerrar" className="rounded p-1 text-slate-600 hover:bg-slate-100"><X className="h-4 w-4" /></button>
        </div>
        {error && <ErrorBanner message={error} />}
        <div>
          <label htmlFor="change-pw-current" className="block text-xs font-semibold text-slate-700">Contraseña actual</label>
          <input id="change-pw-current" type="password" autoComplete="current-password" required value={current} onChange={(e) => setCurrent(e.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm" />
        </div>
        <NewPasswordFields password={password} confirm={confirm} onPassword={setPassword} onConfirm={setConfirm} />
        {mfaEnabled && (
          <div>
            <label htmlFor="change-pw-code" className="block text-xs font-semibold text-slate-700">Código de tu aplicación de verificación</label>
            <input id="change-pw-code" autoComplete="one-time-code" inputMode="numeric" required value={code} onChange={(e) => setCode(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm" />
          </div>
        )}
        <PasswordRules />
        <p className="text-xs text-slate-600">Al guardar se cierran todas tus sesiones, también esta, y vuelves al ingreso.</p>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs">Cancelar</button>
          <button type="submit" disabled={sending} className="rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50">
            {sending ? 'Guardando…' : 'Cambiar contraseña'}
          </button>
        </div>
      </form>
    </div>
  );
}
