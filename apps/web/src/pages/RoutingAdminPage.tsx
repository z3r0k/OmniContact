import React, { useState } from 'react';
import { can } from '../api/client';
import { PageHeader } from '../components/UiPrimitives';
import { useAuth } from '../context/AuthContext';
import { PoliciesTab } from './routing/PoliciesTab';
import { QueuesTab } from './routing/QueuesTab';
import { SkillsTab } from './routing/SkillsTab';

/** F13-08 — Colas, habilidades del equipo y política de reparto. El servidor valida cada permiso. */
export function RoutingAdminPage() {
  const { user } = useAuth();
  const queues = can(user, 'routing.queues.manage');
  const policies = can(user, 'routing.policies.manage', 'routing.policies.approve');
  const tabs = [
    ...(queues ? [{ id: 'queues', label: 'Colas' }, { id: 'skills', label: 'Habilidades' }] : []),
    ...(policies ? [{ id: 'policies', label: 'Política de reparto' }] : []),
  ];
  const [tab, setTab] = useState(tabs[0]?.id ?? '');
  return (
    <div>
      <PageHeader title="Colas y habilidades" subtitle="Quién atiende qué, con cuánta carga y con qué reglas se reparten las conversaciones" />
      {tabs.length === 0 && <p className="text-sm text-slate-600">No tiene permiso para administrar colas ni políticas.</p>}
      <div role="tablist" className="mb-4 flex flex-wrap gap-2">
        {tabs.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}
            className={`rounded-lg px-4 py-2 text-sm font-semibold ${tab === t.id ? 'bg-slate-900 text-white' : 'border border-slate-200 bg-white text-slate-700'}`}>
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'queues' && <QueuesTab />}
      {tab === 'skills' && <SkillsTab />}
      {tab === 'policies' && <PoliciesTab />}
    </div>
  );
}
