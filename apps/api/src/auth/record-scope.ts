import { AuthUser } from './auth.types';
import { PERMISSIONS, hasPermission } from './permissions';

/**
 * D-2 (F1-11): alcance por registro para quien NO supervisa.
 *
 * Quien tiene `conversation.monitor` (supervisión, coordinación, calidad, administración)
 * ve todo lo de su organización. Los demás (asesores y roles personalizados sin supervisión)
 * solo ven lo asignado a ellos:
 *   - Casos PQRS: los que tienen asignados (assigned_user_id).
 *   - Tareas de coordinación: las asignadas a ellos y, solo para consulta, las que crearon.
 *   - Contactos: los de sus conversaciones o casos asignados.
 * Un registro fuera de alcance responde 404 (no se revela su existencia).
 *
 * Los fragmentos SQL reciben el índice del parámetro que contiene el userId.
 */
export function isRestrictedToAssigned(user: AuthUser): boolean {
  return !hasPermission(user, PERMISSIONS.CONVERSATION_MONITOR);
}

export function caseScopeSql(alias: string, userParam: number): string {
  return `${alias}.assigned_user_id = $${userParam}`;
}

/** `includeCreated`: lectura (ver las que creó); las acciones exigen la asignación. */
export function workItemScopeSql(alias: string, userParam: number, includeCreated: boolean): string {
  return includeCreated
    ? `(${alias}.assigned_coordinator_id = $${userParam} OR ${alias}.created_by_user_id = $${userParam})`
    : `${alias}.assigned_coordinator_id = $${userParam}`;
}

export function contactScopeSql(contactIdExpr: string, userParam: number): string {
  return `(${contactIdExpr} IN (SELECT cv.contact_id FROM conversation.conversations cv WHERE cv.assigned_user_id = $${userParam})
        OR ${contactIdExpr} IN (SELECT pc.contact_id FROM cases.pqrs_cases pc WHERE pc.assigned_user_id = $${userParam}))`;
}
