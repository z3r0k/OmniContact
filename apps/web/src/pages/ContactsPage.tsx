import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ShieldCheck, Users } from 'lucide-react';
import { apiFetch } from '../api/client';
import { LoadingState, PageHeader, StatusBadge } from '../components/UiPrimitives';
import { humanize, legible } from '../i18n/labels';
import { ScrollArea } from '../components/ScrollArea';

interface Contact360 {
  contact_id: string;
  external_customer_id: string | null;
  full_name: string;
  organization_name: string | null;
  contact_status: string;
  preferred_channel: string | null;
  identities_count: number;
  verified_identities_count: number;
  total_conversations: number;
  open_conversations: number;
  total_pqrs_cases: number;
  open_pqrs_cases: number;
  active_segments: string[];
  granted_consents: string[];
}

export function ContactsPage() {
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const listQuery = useQuery({
    queryKey: ['contacts', search],
    queryFn: () => {
      const qs = new URLSearchParams({ limit: '40' });
      if (search) qs.set('search', search);
      return apiFetch<{ items: Contact360[]; total: number }>(`/api/v1/contacts?${qs.toString()}`);
    },
  });

  const detailQuery = useQuery({
    queryKey: ['contact-detail', selectedId],
    enabled: Boolean(selectedId),
    queryFn: () =>
      apiFetch<{
        profile: Contact360;
        identities: Array<{ id: string; identity_type: string; raw_value: string; is_verified: boolean }>;
        consents: Array<{ id: string; consent_purpose: string; status: string; policy_version: string }>;
        cases: Array<{ id: string; case_number: string; pqrs_type: string; status: string; subject: string }>;
      }>(`/api/v1/contacts/${selectedId}`),
  });

  return (
    <div>
      <PageHeader
        title="Clientes"
        subtitle={`${listQuery.data?.total ?? 0} clientes. Cada ficha reúne sus datos de contacto, permisos y todo su historial en todos los canales.`}
      />

      <div className="mb-4 rounded-xl border border-slate-200 bg-white p-3">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Buscar por nombre, empresa o número de cliente…"
          className="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm sm:max-w-md"
        />
      </div>

      {listQuery.isLoading ? (
        <LoadingState />
      ) : (
        <div className="grid gap-4 lg:grid-cols-12">
          <ScrollArea label="Clientes" className="overflow-x-auto rounded-xl border border-slate-200 bg-white lg:col-span-8">
            <table className="min-w-full divide-y divide-slate-200 text-sm">
              <thead className="bg-slate-50 text-left text-xs font-semibold uppercase text-slate-500">
                <tr>
                  <th className="px-4 py-3">Cliente</th>
                  <th className="px-4 py-3">Canal</th>
                  <th className="px-4 py-3">Identidades</th>
                  <th className="px-4 py-3">Conversaciones / solicitudes</th>
                  <th className="px-4 py-3">Segmentos</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {(listQuery.data?.items ?? []).map((c) => (
                  <tr
                    key={c.contact_id}
                    onClick={() => setSelectedId(c.contact_id)}
                    className={`cursor-pointer transition hover:bg-indigo-50/40 ${
                      selectedId === c.contact_id ? 'bg-indigo-50' : ''
                    }`}
                  >
                    <td className="px-4 py-3">
                      <p className="font-semibold text-slate-900">{c.full_name}</p>
                      <p className="font-mono text-xs text-slate-500">{c.external_customer_id ?? 'Sin número de cliente'}</p>
                    </td>
                    <td className="px-4 py-3 text-xs">{humanize(c.preferred_channel)}</td>
                    <td className="px-4 py-3 text-xs">
                      {c.verified_identities_count}/{c.identities_count} verificadas
                    </td>
                    <td className="px-4 py-3 text-xs">
                      {c.total_conversations} conv • {c.total_pqrs_cases} PQRS
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap gap-1">
                        {(c.active_segments ?? []).map((s) => (
                          <span key={s} title={s} className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-700">
                            {legible(s)}
                          </span>
                        ))}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollArea>

          <div className="rounded-xl border border-slate-200 bg-white p-4 lg:col-span-4">
            {!selectedId ? (
              <div className="flex h-64 flex-col items-center justify-center text-center text-sm text-slate-500">
                <Users className="mb-2 h-8 w-8 text-slate-300" />
                Selecciona un contacto para ver su ficha Contact 360 completa.
              </div>
            ) : detailQuery.isLoading || !detailQuery.data ? (
              <LoadingState label="Cargando ficha del cliente…" />
            ) : (
              <div className="space-y-4">
                <div>
                  <h2 className="text-lg font-bold text-slate-900">{detailQuery.data.profile.full_name}</h2>
                  <p className="text-xs text-slate-500">
                    {detailQuery.data.profile.organization_name ?? 'Persona natural'} •{' '}
                    {detailQuery.data.profile.external_customer_id}
                  </p>
                </div>

                <div>
                  <h3 className="text-xs font-semibold uppercase text-slate-500">Identidades multicanal</h3>
                  <ul className="mt-1.5 space-y-1.5">
                    {detailQuery.data.identities.map((id) => (
                      <li key={id.id} className="flex items-center justify-between rounded bg-slate-50 px-2.5 py-1.5 text-xs">
                        <span>
                          <strong>{humanize(id.identity_type)}:</strong> {id.raw_value}
                        </span>
                        {id.is_verified && <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />}
                      </li>
                    ))}
                  </ul>
                </div>

                <div>
                  <h3 className="text-xs font-semibold uppercase text-slate-500">Consentimientos registrados</h3>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {detailQuery.data.consents.map((co) => (
                      <span key={co.id} className="rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-xs">{humanize(co.consent_purpose)}: {humanize(co.status)}</span>
                    ))}
                  </div>
                </div>

                <div>
                  <h3 className="text-xs font-semibold uppercase text-slate-500">Casos PQRS vinculados</h3>
                  <ul className="mt-1.5 space-y-1.5">
                    {detailQuery.data.cases.map((cs) => (
                      <li key={cs.id} className="rounded border border-slate-200 p-2 text-xs">
                        <div className="flex items-center justify-between">
                          <span className="font-mono font-semibold text-indigo-700">{cs.case_number}</span>
                          <StatusBadge status={cs.status} />
                        </div>
                        <p className="mt-1 text-slate-700">{cs.subject}</p>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
