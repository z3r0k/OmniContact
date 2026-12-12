import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, KeyRound, Shield, UserPlus, Users } from 'lucide-react';
import { apiFetch, can } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { ErrorBanner, KpiCard, LoadingState, PageHeader, StatusBadge } from '../components/UiPrimitives';
import { ScrollArea } from '../components/ScrollArea';

interface IamRoleRef {
  id: string;
  code: string;
  name: string;
  /** Rol temporal de un acceso de emergencia (única excepción a "un rol por persona"). */
  breakGlass?: boolean;
}

interface IamUserRow {
  id: string;
  email: string;
  full_name: string;
  mfa_enabled: boolean;
  membership_status: 'INVITED' | 'ACTIVE' | 'SUSPENDED' | 'REVOKED';
  employee_code: string | null;
  job_title: string | null;
  roles: IamRoleRef[];
  has_password?: boolean;
  pending_password?: { purpose: string; expiresAt: string; delivery: string; deliveryStatus: string } | null;
}

/** Resultado de emitir un enlace de contraseña (F13-21). */
type PasswordLink =
  | { delivery: 'EMAIL'; deliveryStatus: 'SENT' | 'FAILED'; deliveryError: string | null; expiresAt: string }
  | { delivery: 'SHOWN_ONCE'; code: string; link: string | null; expiresAt: string };

const when = (iso: string) => new Date(iso).toLocaleString('es-CO', { dateStyle: 'medium', timeStyle: 'short' });

/** Enlace emitido: enviado, fallido o mostrado una sola vez (sin correo configurado). */
function PasswordLinkNotice({ who, result, onClose }: { who: string; result: PasswordLink; onClose: () => void }) {
  if (result.delivery === 'EMAIL' && result.deliveryStatus === 'SENT') {
    return (
      <div role="status" className="mb-4 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900">
        Enviamos a {who} un enlace para elegir su contraseña. Vence el {when(result.expiresAt)}.
        <button type="button" onClick={onClose} className="ml-2 underline">Entendido</button>
      </div>
    );
  }
  if (result.delivery === 'EMAIL') {
    return (
      <div role="alert" className="mb-4 rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-900">
        No se pudo enviar el correo a {who} ({result.deliveryError ?? 'motivo desconocido'}). La persona no puede entrar todavía:
        revisa el correo de contraseñas y usa «Restablecer contraseña» para enviar otro enlace.
        <button type="button" onClick={onClose} className="ml-2 underline">Entendido</button>
      </div>
    );
  }
  return (
    <div role="alert" className="mb-4 rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950">
      <p className="font-semibold">El envío de correos de contraseña no está configurado. Entrega este enlace a {who} por un medio seguro.</p>
      <p className="mt-1">Solo se muestra esta vez, sirve una sola vez y vence el {when(result.expiresAt)}. No lo guardes ni lo envíes por chat abierto.</p>
      <code className="mt-2 block break-all rounded bg-white p-2 font-mono text-xs">{result.link ?? result.code}</code>
      <div className="mt-2 flex gap-2">
        <button type="button" onClick={() => void navigator.clipboard?.writeText(result.link ?? result.code)} className="rounded-lg border border-amber-400 bg-white px-3 py-1 text-xs">Copiar</button>
        <button type="button" onClick={onClose} className="rounded-lg bg-amber-800 px-3 py-1 text-xs font-semibold text-white">Ya lo entregué</button>
      </div>
    </div>
  );
}

function passwordState(u: IamUserRow): string | null {
  if (u.has_password !== false) return null;
  const p = u.pending_password;
  if (!p) return 'Sin contraseña y sin enlace vigente';
  const what = p.purpose === 'ACTIVATION' ? 'Pendiente de activar' : 'Contraseña restablecida';
  const how = p.delivery === 'SHOWN_ONCE' ? 'enlace entregado a mano' : p.deliveryStatus === 'SENT' ? 'correo enviado' : p.deliveryStatus === 'FAILED' ? 'el correo falló' : 'correo en envío';
  return `${what} · ${how} · vence ${when(p.expiresAt)}`;
}

export function AdminUsersPage() {
  const qc = useQueryClient();
  const { user: currentUser } = useAuth();
  const isAdmin = currentUser?.roles.includes('TENANT_ADMIN') ?? false;
  const canManage = can(currentUser, 'iam.users.manage');
  const [linkResult, setLinkResult] = useState<{ who: string; result: PasswordLink } | null>(null);

  const [search, setSearch] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [editingUser, setEditingUser] = useState<IamUserRow | null>(null);
  const [editingRoleIds, setEditingRoleIds] = useState<string[]>([]);

  // Form crear usuario
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [employeeCode, setEmployeeCode] = useState('');
  const [jobTitle, setJobTitle] = useState('');
  const [newRoleIds, setNewRoleIds] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const usersQuery = useQuery({
    queryKey: ['admin-users', search],
    queryFn: () => {
      const qs = new URLSearchParams({ limit: '50' });
      if (search.trim()) qs.set('search', search.trim());
      return apiFetch<{ items: IamUserRow[]; total: number }>(`/api/v1/admin/users?${qs.toString()}`);
    },
  });

  const rolesQuery = useQuery({
    queryKey: ['admin-roles'],
    queryFn: () =>
      apiFetch<{ items: Array<{ id: string; code: string; name: string; is_system_role: boolean }> }>(
        '/api/v1/admin/roles',
      ),
  });

  const createUserMutation = useMutation({
    mutationFn: () =>
      apiFetch('/api/v1/admin/users', {
        method: 'POST',
        body: JSON.stringify({
          fullName,
          email,
          employeeCode: employeeCode || undefined,
          jobTitle: jobTitle || undefined,
          roleIds: newRoleIds,
        }),
      }),
    onSuccess: (data: unknown) => {
      const created = data as { note?: string; email?: string; activation?: PasswordLink };
      if (created.activation) setLinkResult({ who: created.email ?? 'la persona', result: created.activation });
      setShowCreate(false);
      setFullName('');
      setEmail('');
      setEmployeeCode('');
      setJobTitle('');
      setNewRoleIds([]);
      setError(null);
      setNotice(created.note ?? 'Usuario creado. Entrará cuando elija su contraseña con el enlace. La acción quedó registrada en la auditoría.');
      void qc.invalidateQueries({ queryKey: ['admin-users'] });
    },
    onError: (err: Error) => {
      setNotice(null);
      setError(err.message);
    },
  });

  const updateRolesMutation = useMutation({
    mutationFn: ({ userId, roleIds }: { userId: string; roleIds: string[] }) =>
      apiFetch(`/api/v1/admin/users/${userId}/roles`, {
        method: 'PUT',
        body: JSON.stringify({ roleIds }),
      }),
    onSuccess: () => {
      setEditingUser(null);
      setError(null);
      setNotice('Roles del usuario actualizados y auditados.');
      void qc.invalidateQueries({ queryKey: ['admin-users'] });
    },
    onError: (err: Error) => {
      setNotice(null);
      setError(err.message);
    },
  });

  const toggleStatusMutation = useMutation({
    mutationFn: ({ userId, membershipStatus }: { userId: string; membershipStatus: 'ACTIVE' | 'SUSPENDED' }) =>
      apiFetch(`/api/v1/admin/users/${userId}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ membershipStatus }),
      }),
    onSuccess: () => {
      setError(null);
      setNotice('Estado de membresía actualizado y auditado.');
      void qc.invalidateQueries({ queryKey: ['admin-users'] });
    },
    onError: (err: Error) => {
      setNotice(null);
      setError(err.message);
    },
  });

  const resetPasswordMutation = useMutation({
    mutationFn: ({ userId, reason }: { userId: string; email: string; reason: string }) =>
      apiFetch<PasswordLink>(`/api/v1/admin/users/${userId}/password/reset`, { method: 'POST', body: JSON.stringify({ reason }) }),
    onSuccess: (result, v) => {
      setError(null);
      setNotice('Contraseña anulada y sesiones cerradas. La acción quedó registrada en la auditoría.');
      setLinkResult({ who: v.email, result });
      void qc.invalidateQueries({ queryKey: ['admin-users'] });
    },
    onError: (err: Error) => {
      setNotice(null);
      setError(err.message);
    },
  });

  // D-4: una persona tiene un solo rol. Si necesita capacidades combinadas, se crea un rol nuevo en "Roles".
  const selectRole = (list: string[], id: string, setter: (next: string[]) => void) => {
    setter(list.includes(id) ? [] : [id]);
  };

  const roles = rolesQuery.data?.items ?? [];
  const users = usersQuery.data?.items ?? [];

  return (
    <div>
      <PageHeader
        title="Administración de Usuarios y Accesos"
        subtitle={`Gestión multi-tenant de identidades, membresías y asignación de roles en ${currentUser?.tenantName}`}
        actions={
          <button
            type="button"
            onClick={() => {
              setShowCreate((v) => !v);
              setError(null);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-sm font-semibold text-white hover:bg-indigo-500"
          >
            <UserPlus className="h-4 w-4" /> Nuevo Usuario
          </button>
        }
      />

      {!isAdmin && (
        <div className="mb-4 flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
          <Shield className="h-4 w-4 shrink-0 text-amber-600" />
          <span>
            Estás en modo consulta. Por seguridad,
            crear usuarios o cambiar roles solo lo puede hacer un <strong>Administrador</strong> (ej.{' '}
            <code className="font-mono">admin@acmefin.co</code>).
          </span>
        </div>
      )}

      {error && <ErrorBanner message={error} />}
      {linkResult && <PasswordLinkNotice who={linkResult.who} result={linkResult.result} onClose={() => setLinkResult(null)} />}
      {notice && (
        <div className="mb-4 flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
          <CheckCircle2 className="h-4 w-4 text-emerald-600" />
          <span>{notice}</span>
        </div>
      )}

      <div className="mb-5 grid gap-4 sm:grid-cols-3">
        <KpiCard label="Usuarios de la organización" value={usersQuery.data?.total ?? 0} accent="indigo" />
        <KpiCard
          label="Activos (vista actual)"
          value={users.filter((u) => u.membership_status === 'ACTIVE').length}
          accent="emerald"
        />
        <KpiCard label="Roles Disponibles" value={roles.length} accent="slate" />
      </div>

      {/* Formulario Nuevo Usuario */}
      {showCreate && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            createUserMutation.mutate();
          }}
          className="mb-6 rounded-xl border border-indigo-200 bg-white p-5 shadow-xs"
        >
          <h2 className="mb-3 flex items-center gap-2 text-sm font-bold text-slate-900">
            <UserPlus className="h-4 w-4 text-indigo-600" />
            Crear nuevo usuario en {currentUser?.tenantName}
          </h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div>
              <label htmlFor="nuevo-usuario-1" className="block text-xs font-medium text-slate-700">Nombre completo *</label>
              <input
                id="nuevo-usuario-1"
                required
                minLength={2}
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder="Ej: Andrea Morales"
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
              />
            </div>
            <div>
              <label htmlFor="nuevo-usuario-2" className="block text-xs font-medium text-slate-700">Correo corporativo *</label>
              <input
                id="nuevo-usuario-2"
                required
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="andrea.morales@acmefin.co"
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
              />
            </div>
            <p className="self-end text-xs text-slate-600 sm:col-span-2 lg:col-span-1">La persona elegirá su contraseña con un enlace de un solo uso que le llega al correo.</p>
            <div>
              <label htmlFor="nuevo-usuario-4" className="block text-xs font-medium text-slate-700">Código empleado</label>
              <input
                id="nuevo-usuario-4"
                value={employeeCode}
                onChange={(e) => setEmployeeCode(e.target.value)}
                placeholder="ACME-9001"
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
              />
            </div>
            <div>
              <label htmlFor="nuevo-usuario-5" className="block text-xs font-medium text-slate-700">Cargo</label>
              <input
                id="nuevo-usuario-5"
                value={jobTitle}
                onChange={(e) => setJobTitle(e.target.value)}
                placeholder="Asesor Senior Omnicanal"
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
              />
            </div>
          </div>

          <div className="mt-4">
            <p className="mb-2 text-xs font-semibold text-slate-700">Rol (uno por persona):</p>
            <div className="flex flex-wrap gap-2">
              {roles.map((r) => (
                <label
                  key={r.id}
                  className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs ${
                    newRoleIds.includes(r.id)
                      ? 'border-indigo-500 bg-indigo-50 font-semibold text-indigo-800'
                      : 'border-slate-200 bg-slate-50 text-slate-700'
                  }`}
                >
                  <input
                    type="radio"
                    name="new-user-role"
                    checked={newRoleIds.includes(r.id)}
                    onChange={() => selectRole(newRoleIds, r.id, setNewRoleIds)}
                  />
                  <span title={r.code}>{r.name}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="mt-4 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowCreate(false)}
              className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={createUserMutation.isPending}
              className="rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {createUserMutation.isPending ? 'Creando...' : 'Crear Usuario'}
            </button>
          </div>
        </form>
      )}

      {/* Panel Edición de Roles */}
      {editingUser && (
        <div className="mb-6 rounded-xl border border-indigo-300 bg-indigo-50/40 p-4">
          <div className="flex items-center justify-between">
            <h3 className="flex items-center gap-2 text-sm font-bold text-indigo-950">
              <KeyRound className="h-4 w-4 text-indigo-600" />
              Asignar rol a {editingUser.full_name} ({editingUser.email})
            </h3>
            <button
              type="button"
              onClick={() => setEditingUser(null)}
              className="text-xs font-medium text-slate-600 hover:text-slate-800"
            >
              Cerrar
            </button>
          </div>
          <ScrollArea label="Roles disponibles" className="mt-3 flex max-h-44 flex-wrap gap-2 overflow-y-auto">
            {roles.map((r) => (
              <label
                key={r.id}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs ${
                  editingRoleIds.includes(r.id)
                    ? 'border-indigo-600 bg-indigo-600 text-white'
                    : 'border-slate-300 bg-white text-slate-700'
                }`}
              >
                <input
                  type="radio"
                  name="edit-user-role"
                  checked={editingRoleIds.includes(r.id)}
                  onChange={() => selectRole(editingRoleIds, r.id, setEditingRoleIds)}
                />
                <span title={r.code}>{r.name}</span>
              </label>
            ))}
          </ScrollArea>
          <div className="mt-3 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setEditingUser(null)}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs"
            >
              Cancelar
            </button>
            <button
              type="button"
              disabled={updateRolesMutation.isPending}
              onClick={() => updateRolesMutation.mutate({ userId: editingUser.id, roleIds: editingRoleIds })}
              className="rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500"
            >
              Guardar rol
            </button>
          </div>
        </div>
      )}

      {/* Buscador */}
      <div className="mb-4 rounded-xl border border-slate-200 bg-white p-3">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Buscar por nombre, correo, código de empleado o cargo..."
          className="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm sm:max-w-md"
        />
      </div>

      {/* Tabla de usuarios */}
      {usersQuery.isLoading ? (
        <LoadingState />
      ) : (
        <ScrollArea label="Usuarios" className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="min-w-full divide-y divide-slate-200 text-sm">
            <thead className="bg-slate-50 text-left text-xs font-semibold uppercase text-slate-500">
              <tr>
                <th className="px-4 py-3">Usuario</th>
                <th className="px-4 py-3">Cargo / Código</th>
                <th className="px-4 py-3">Roles Asignados</th>
                <th className="px-4 py-3">Estado</th>
                <th className="px-4 py-3">Acciones</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {users.map((u) => (
                <tr key={u.id} className="hover:bg-slate-50">
                  <td className="px-4 py-3">
                    <p className="flex items-center gap-1.5 font-semibold text-slate-900">
                      <Users className="h-3.5 w-3.5 text-slate-400" /> {u.full_name}
                    </p>
                    <p className="font-mono text-xs text-slate-500">{u.email}</p>
                  </td>
                  <td className="px-4 py-3 text-xs">
                    <p className="text-slate-800">{u.job_title ?? '—'}</p>
                    <p className="font-mono text-slate-500">{u.employee_code ?? '—'}</p>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap gap-1">
                      {u.roles.length === 0 ? (
                        <span className="text-xs text-slate-500">Sin rol asignado</span>
                      ) : (
                        u.roles.map((r) => (
                          <span
                            key={r.id}
                            title={r.breakGlass ? `${r.code} · acceso de emergencia temporal: vence solo` : r.code}
                            className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                              r.breakGlass ? 'bg-amber-100 text-amber-800' : 'bg-indigo-50 text-indigo-700'
                            }`}
                          >
                            {r.name}
                            {r.breakGlass ? ' · temporal' : ''}
                          </span>
                        ))
                      )}
                    </div>
                  </td>
                  <td className="px-4 py-3">
                    <StatusBadge status={u.membership_status} />
                    {passwordState(u) && <p className="mt-1 max-w-[16rem] text-[11px] text-amber-800">{passwordState(u)}</p>}
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setEditingUser(u);
                          // El rol temporal de un acceso de emergencia no se edita aquí: vence solo
                          setEditingRoleIds(u.roles.filter((r) => !r.breakGlass).slice(0, 1).map((r) => r.id));
                          setError(null);
                        }}
                        className="rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-100"
                      >
                        Editar rol
                      </button>
                      {canManage && u.id !== currentUser?.userId && (
                        <button
                          type="button"
                          disabled={resetPasswordMutation.isPending}
                          onClick={() => {
                            const reason = window.prompt(`Restablecer la contraseña de ${u.full_name}: se anula la actual, se cierran sus sesiones y recibe un enlace nuevo.\n\nMotivo (mínimo 10 caracteres):`);
                            if (reason?.trim()) resetPasswordMutation.mutate({ userId: u.id, email: u.email, reason: reason.trim() });
                          }}
                          className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-800 hover:bg-amber-100"
                        >
                          Restablecer contraseña
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          toggleStatusMutation.mutate({
                            userId: u.id,
                            membershipStatus: u.membership_status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE',
                          })
                        }
                        className={`rounded-lg border px-2.5 py-1 text-xs font-medium ${
                          u.membership_status === 'ACTIVE'
                            ? 'border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100'
                            : 'border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                        }`}
                      >
                        {u.membership_status === 'ACTIVE' ? 'Suspender' : 'Activar'}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollArea>
      )}
    </div>
  );
}
