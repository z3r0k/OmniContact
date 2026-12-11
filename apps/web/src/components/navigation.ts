import {
  BarChart3,
  BookOpen,
  Briefcase,
  CheckSquare,
  GraduationCap,
  Headphones,
  Inbox,
  KeyRound,
  Radio,
  Route,
  ShieldCheck,
  TrendingUp,
  UserCog,
  Users,
} from 'lucide-react';
import { AuthUser, can } from '../api/client';

interface NavItem {
  to: string;
  label: string;
  hint: string;
  icon: typeof Inbox;
  /** Basta con uno de estos permisos para ver la opción. */
  perms: string[];
}

/**
 * Menú en lenguaje claro. Cada opción se muestra solo si el usuario tiene permiso;
 * ocultar no es seguridad: el servidor vuelve a validar cada acción.
 */
export const NAV_GROUPS: Array<{ title: string; items: NavItem[] }> = [
  {
    title: 'Atención al cliente',
    items: [
      { to: '/workspace/agent/inbox', label: 'Mis conversaciones', hint: 'Atender y responder clientes', icon: Inbox, perms: ['conversation.inbox.handle', 'conversation.monitor'] },
      { to: '/workspace/agent/contacts', label: 'Clientes', hint: 'Ficha completa e historial', icon: Users, perms: ['crm.contacts.read'] },
      { to: '/workspace/supervisor/overview', label: 'Monitoreo en vivo', hint: 'Colas, asesores y alertas', icon: Headphones, perms: ['conversation.monitor'] },
    ],
  },
  {
    title: 'Casos y conocimiento',
    items: [
      { to: '/workspace/coordination/cases', label: 'Solicitudes y seguimiento', hint: 'PQRS, vencimientos y tareas', icon: Briefcase, perms: ['cases.pqrs.manage', 'cases.work_items.decide'] },
      { to: '/workspace/knowledge/documents', label: 'Base de conocimiento', hint: 'Documentos oficiales y búsqueda', icon: BookOpen, perms: ['knowledge.documents.edit', 'knowledge.documents.publish', 'conversation.inbox.handle'] },
      { to: '/workspace/qa/evaluations', label: 'Calidad de las atenciones', hint: 'Evaluaciones e impugnaciones', icon: CheckSquare, perms: ['qa.evaluations.manage', 'conversation.monitor', 'qa.disputes.raise'] },
    ],
  },
  {
    title: 'Indicadores y equipo',
    items: [
      { to: '/workspace/analytics/overview', label: 'Indicadores', hint: 'Resultados de asesores y asistente virtual', icon: BarChart3, perms: ['analytics.metrics.read'] },
      { to: '/workspace/wfm/forecast', label: 'Pronóstico y personal', hint: 'Demanda esperada y dotación', icon: TrendingUp, perms: ['wfm.forecast.manage', 'analytics.metrics.read'] },
      { to: '/workspace/training', label: 'Capacitación', hint: 'Planes de formación', icon: GraduationCap, perms: ['training.plans.manage', 'conversation.inbox.handle'] },
    ],
  },
  {
    title: 'Administración',
    items: [
      { to: '/workspace/admin/users', label: 'Usuarios', hint: 'Altas, bajas y accesos', icon: UserCog, perms: ['iam.users.manage'] },
      { to: '/workspace/admin/roles', label: 'Roles y permisos', hint: 'Qué puede hacer cada rol', icon: KeyRound, perms: ['iam.roles.manage'] },
      { to: '/workspace/admin/channels', label: 'Canales y asistente virtual', hint: 'Conexiones y asistente virtual', icon: Radio, perms: ['channel.accounts.manage', 'ai.policies.manage'] },
      { to: '/workspace/admin/routing', label: 'Colas y habilidades', hint: 'Colas, equipo, habilidades y reparto', icon: Route, perms: ['routing.queues.manage', 'routing.policies.manage', 'routing.policies.approve'] },
      { to: '/workspace/admin/audit', label: 'Auditoría y seguridad', hint: 'Bitácora inalterable', icon: ShieldCheck, perms: ['audit.events.read'] },
    ],
  },
];

/** Primera pantalla del menú que la persona puede ver: a ella llega al ingresar. */
export function homePath(user: AuthUser | null): string {
  return NAV_GROUPS.flatMap((g) => g.items).find((i) => can(user, ...i.perms))?.to ?? '/workspace/agent/inbox';
}
