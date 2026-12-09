import { PoolClient } from 'pg';

export type AssignmentSource = 'SMART_ROUTING' | 'RULE_FALLBACK' | 'MANUAL_CLAIM' | 'SUPERVISOR_ASSIGN' | 'TRANSFER' | 'BOT_HANDOFF';

/**
 * Fase 10 (ampliación): indica al trigger del ciclo de vida de asignaciones el origen de la próxima
 * asignación. Vale solo para la transacción actual (set_config local); sin indicarlo queda UNSPECIFIED.
 */
export async function setAssignmentSource(client: PoolClient, source: AssignmentSource): Promise<void> {
  await client.query(`SELECT set_config('omnicontact.assignment_source', $1, true)`, [source]);
}
