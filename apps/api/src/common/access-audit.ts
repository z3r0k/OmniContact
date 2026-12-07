import { PoolClient } from 'pg';
import { AuthUser } from '../auth/auth.types';

/**
 * Auditoría de lecturas sensibles (Fase 3, Blueprint §17.7): quién vio qué registro y cuándo.
 * Se escribe en la MISMA transacción que la lectura: si no se puede auditar, la lectura falla
 * (no se entrega el dato). Solo identificadores y conteos, nunca el contenido leído.
 */
export function recordSensitiveRead(
  client: PoolClient,
  user: AuthUser,
  action: string,
  resourceType: string,
  resourceId: string,
  details: Record<string, unknown> = {},
) {
  return client.query(
    `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
     VALUES ($1, 'USER', $2, $3, $4, $5, $6::jsonb, $7)`,
    [user.tenantId, user.userId, action, resourceType, resourceId, JSON.stringify(details), user.correlationId],
  );
}
