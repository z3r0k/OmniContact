import React, { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Lock, Plus, Save, Shield, ShieldAlert } from 'lucide-react';
import { apiFetch } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { ErrorBanner, LoadingState, PageHeader } from '../components/UiPrimitives';

interface RoleRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  is_system_role: boolean;
  permission_ids: string[];
  permission_codes: string[];
  users_count: number;
}

interface PermissionRow {
  id: string;
  code: string;
  domain: string;
  action: string;
  description: string;
  is_sensitive: boolean;
}

export function AdminRolesPage() {
  const qc = useQueryClient();
  const { user: currentUser } = useAuth();
  const isAdmin = currentUser?.roles.includes('TENANT_ADMIN') ?? false;

  const [selectedRoleId, setSelectedRoleId] = useState<string | null>(null);
  const [selectedPerms, setSelectedPerms] = useState<string[]>([]);
  const [permSearch, setPermSearch] = useState('');
  const [showNewRole, setShowNewRole] = useState(false);
  const [newCode, setNewCode] = useState('');
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const rolesQuery = useQuery({
    queryKey: ['admin-roles'],
    queryFn: () => apiFetch<{ items: RoleRow[] }>('/api/v1/admin/roles'),
  });

  const permsQuery = useQuery({
    queryKey: ['admin-permissions'],
    queryFn: () => apiFetch<{ items: PermissionRow[] }>('/api/v1/admin/permissions'),
  });

  const roles = rolesQuery.data?.items ?? [];
  const activeRole = roles.find((r) => r.id === selectedRoleId) ?? roles[0] ?? null;

  useEffect(() => {
    if (activeRole) {
      setSelectedRoleId(activeRole.id);
      setSelectedPerms(activeRole.permission_ids ?? []);
    }
  }, [activeRole?.id]);

  const groupedPermissions = useMemo(() => {
    const q = permSearch.trim().toLowerCase();
    const groups = new Map<string, PermissionRow[]>();
    for (const p of permsQuery.data?.items ?? []) {
      if (q && !p.code.toLowerCase().includes(q) && !p.description.toLowerCase().includes(q) && !p.domain.toLowerCase().includes(q)) {
        continue;
      }
      const list = groups.get(p.domain) ?? [];
      list.push(p);
      groups.set(p.domain, list);
    }
    return Array.from(groups.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [permsQuery.data?.items, permSearch]);

  const createRoleMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ id: string }>('/api/v1/admin/roles', {
        method: 'POST',
        body: JSON.stringify({
          code: newCode.trim().toUpperCase(),
          name: newName.trim(),
          description: newDesc.trim() || undefined,
          permissionIds: [],
        }),
      }),
    onSuccess: (created) => {
      setShowNewRole(false);
      setNewCode('');
      setNewName('');
      setNewDesc('');
      setSelectedRoleId(created.id);
      setSelectedPerms([]);
      setError(null);
      setNotice('Rol creado correctamente. Ahora selecciona los permisos en el panel derecho y guarda.');
      void qc.invalidateQueries({ queryKey: ['admin-roles'] });
    },
    onError: (err: Error) => {
      setNotice(null);
      setError(err.message);
    },
  });

  const savePermsMutation = useMutation({
    mutationFn: () =>
      apiFetch(`/api/v1/admin/roles/${activeRole?.id}/permissions`, {
        method: 'PUT',
        body: JSON.stringify({ permissionIds: selectedPerms }),
      }),
    onSuccess: () => {
      setError(null);
      setNotice(`Permisos del rol ${activeRole?.code} actualizados (${selectedPerms.length} permisos) y registrados en auditoría.`);
      void qc.invalidateQueries({ queryKey: ['admin-roles'] });
    },
    onError: (err: Error) => {
      setNotice(null);
      setError(err.message);
    },
  });

  const togglePerm = (permId: string) => {
    setSelectedPerms((prev) =>
      prev.includes(permId) ? prev.filter((id) => id !== permId) : [...prev, permId],
    );
  };

  return (
    <div>
      <PageHeader
        title="Roles y permisos"
        subtitle="Define qué puede ver y hacer cada tipo de usuario en tu organización. El sistema vuelve a validar cada permiso en el servidor."
        actions={
          <button
            type="button"
            onClick={() => {
              setShowNewRole((v) => !v);
              setError(null);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-sm font-semibold text-white hover:bg-indigo-500"
          >
            <Plus className="h-4 w-4" /> Nuevo Rol
          </button>
        }
      />

      {!isAdmin && (
        <div className="mb-4 flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
          <Shield className="h-4 w-4 shrink-0 text-amber-600" />
          <span>
            Solo un <strong>Administrador</strong> (ej. <code className="font-mono">admin@acmefin.co</code>)
            pueden crear roles o guardar cambios de permisos.
          </span>
        </div>
      )}

      {error && <ErrorBanner message={error} />}
      {notice && (
        <div className="mb-4 flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
          <CheckCircle2 className="h-4 w-4 text-emerald-600" />
          <span>{notice}</span>
        </div>
      )}

      {showNewRole && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            createRoleMutation.mutate();
          }}
          className="mb-6 grid gap-3 rounded-xl border border-indigo-200 bg-white p-4 sm:grid-cols-3"
        >
          <div>
            <label className="block text-xs font-medium text-slate-700">Código del Rol *</label>
            <input
              required
              value={newCode}
              onChange={(e) => setNewCode(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, ''))}
              placeholder="EJ: COORDINADOR_PQRS"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 font-mono text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700">Nombre visible *</label>
            <input
              required
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Coordinador PQRS"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700">Descripción</label>
            <input
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
              placeholder="Gestión de casos y SLA"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
            />
          </div>
          <div className="flex justify-end gap-2 sm:col-span-3">
            <button type="button" onClick={() => setShowNewRole(false)} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs">
              Cancelar
            </button>
            <button type="submit" disabled={createRoleMutation.isPending} className="rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white">
              Crear Rol
            </button>
          </div>
        </form>
      )}

      {rolesQuery.isLoading || permsQuery.isLoading ? (
        <LoadingState />
      ) : (
        <div className="grid gap-5 lg:grid-cols-12">
          {/* Roles List */}
          <div className="max-h-[72vh] space-y-2 overflow-y-auto rounded-xl border border-slate-200 bg-white p-3 lg:col-span-4">
            <p className="px-1 text-xs font-semibold uppercase tracking-wider text-slate-500">
              Roles de la organización ({roles.length})
            </p>
            {roles.map((r) => (
              <button
                key={r.id}
                type="button"
                onClick={() => {
                  setSelectedRoleId(r.id);
                  setSelectedPerms(r.permission_ids ?? []);
                  setError(null);
                  setNotice(null);
                }}
                className={`w-full rounded-xl border p-3 text-left transition ${
                  activeRole?.id === r.id
                    ? 'border-indigo-500 bg-indigo-50/70 ring-1 ring-indigo-500'
                    : 'border-slate-200 hover:bg-slate-50'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-sm font-bold text-slate-900">{r.name}</span>
                  {r.is_system_role && (
                    <span className="inline-flex items-center gap-0.5 rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-semibold text-slate-700">
                      <Lock className="h-2.5 w-2.5" /> SISTEMA
                    </span>
                  )}
                </div>
                <p className="mt-0.5 font-mono text-xs text-indigo-700">{r.code}</p>
                <p className="mt-1 text-[11px] text-slate-500">
                  {r.permission_ids.length} permisos • {r.users_count} usuarios
                </p>
              </button>
            ))}
          </div>

          {/* Permissions Matrix */}
          <div className="rounded-xl border border-slate-200 bg-white p-4 lg:col-span-8">
            {!activeRole ? (
              <p className="text-sm text-slate-500">Selecciona un rol para administrar sus permisos.</p>
            ) : (
              <>
                <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3">
                  <div>
                    <h2 className="text-base font-bold text-slate-900">
                      Permisos de <span className="text-indigo-700">{activeRole.name}</span>{' '}
                      <span className="font-mono text-xs text-slate-500">({activeRole.code})</span>
                    </h2>
                    <p className="text-xs text-slate-500">
                      {selectedPerms.length} permisos seleccionados de {permsQuery.data?.items.length ?? 0} disponibles
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={savePermsMutation.isPending}
                    onClick={() => savePermsMutation.mutate()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                  >
                    <Save className="h-3.5 w-3.5" />
                    {savePermsMutation.isPending ? 'Guardando...' : 'Guardar Permisos'}
                  </button>
                </div>

                <input
                  type="search"
                  value={permSearch}
                  onChange={(e) => setPermSearch(e.target.value)}
                  placeholder="Filtrar permisos por código, dominio o descripción..."
                  className="mb-4 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
                />

                <div className="max-h-[56vh] space-y-4 overflow-y-auto pr-1">
                  {groupedPermissions.map(([domain, perms]) => (
                    <div key={domain} className="rounded-xl border border-slate-200 p-3">
                      <h3 className="mb-2 font-mono text-xs font-bold uppercase tracking-wider text-slate-600">
                        Dominio: {domain} ({perms.length})
                      </h3>
                      <div className="grid gap-2 sm:grid-cols-2">
                        {perms.map((p) => (
                          <label
                            key={p.id}
                            className={`flex cursor-pointer items-start gap-2 rounded-lg border p-2 text-xs transition ${
                              selectedPerms.includes(p.id)
                                ? 'border-indigo-300 bg-indigo-50/60'
                                : 'border-slate-200 hover:bg-slate-50'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={selectedPerms.includes(p.id)}
                              onChange={() => togglePerm(p.id)}
                              className="mt-0.5"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono font-semibold text-slate-900">{p.code}</span>
                                {p.is_sensitive && (
                                  <span className="inline-flex items-center gap-0.5 rounded bg-rose-100 px-1 py-0.5 text-[10px] font-semibold text-rose-700">
                                    <ShieldAlert className="h-2.5 w-2.5" /> SENSIBLE
                                  </span>
                                )}
                              </div>
                              <p className="mt-0.5 text-slate-600">{p.description}</p>
                            </div>
                          </label>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
