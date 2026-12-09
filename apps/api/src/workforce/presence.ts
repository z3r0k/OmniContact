import { PoolClient } from 'pg';
import { MessagingLogger } from '../messaging/log';
import { WorkerDb } from '../messaging/worker-db';
import { DEFAULT_HEARTBEAT_TIMEOUT_SEC } from '../wfm/capacity';

/**
 * Fase 10 (ampliación) — historial de presencia medido por el servidor.
 *
 *  - workforce.agent_presence_current guarda el estado vigente (uno por asesor) y su último latido.
 *  - Al cambiar de estado, cerrar sesión o perder el latido, el intervalo anterior se escribe CERRADO e
 *    inmutable en workforce.agent_presence_events. El tiempo en OFFLINE no se registra (no es tiempo conectado).
 *  - Todo con la hora del servidor; el cliente nunca envía duraciones.
 */
export type CloseReason = 'STATE_CHANGE' | 'LOGOUT' | 'HEARTBEAT_TIMEOUT';

export function heartbeatTimeoutSec(): number {
  const v = Number(process.env.PRESENCE_HEARTBEAT_TIMEOUT_SEC ?? DEFAULT_HEARTBEAT_TIMEOUT_SEC);
  return Number.isFinite(v) && v >= 30 ? Math.floor(v) : DEFAULT_HEARTBEAT_TIMEOUT_SEC;
}

interface Current { presence_state: string; reason_code: string | null; source: string; started_at: Date; last_heartbeat_at: Date }

async function lockCurrent(c: PoolClient, tenantId: string, userId: string): Promise<Current> {
  // Garantiza la fila (OFFLINE) y la bloquea: los cambios concurrentes del mismo asesor se serializan
  await c.query(
    `INSERT INTO workforce.agent_presence_current (tenant_id, user_id, presence_state, source, started_at, last_heartbeat_at)
     VALUES ($1, $2, 'OFFLINE', 'SYSTEM', now(), now()) ON CONFLICT (tenant_id, user_id) DO NOTHING`, [tenantId, userId]);
  return (await c.query<Current>(
    `SELECT presence_state, reason_code, source, started_at, last_heartbeat_at FROM workforce.agent_presence_current
      WHERE tenant_id = $1 AND user_id = $2 FOR UPDATE`, [tenantId, userId])).rows[0];
}

async function closeInterval(c: PoolClient, tenantId: string, userId: string, cur: Current, reason: CloseReason, endAt: 'now' | 'last_heartbeat') {
  if (cur.presence_state === 'OFFLINE') return null;
  const r = await c.query<{ id: string; duration_sec: number }>(
    `WITH b AS (SELECT $5::timestamptz AS s,
                       CASE WHEN $10::boolean THEN $6::timestamptz ELSE greatest(now(), $5::timestamptz) END AS e)
     INSERT INTO workforce.agent_presence_events (tenant_id, user_id, presence_state, reason_code, source, started_at, ended_at, duration_sec,
       closed_reason, heartbeat_timeout_sec, data_origin)
     SELECT $1, $2, $3, $4, $7, b.s, b.e, greatest(0, floor(extract(epoch FROM b.e - b.s)))::int, $8, $9, 'OPERATIONAL' FROM b
     RETURNING id, duration_sec`,
    [tenantId, userId, cur.presence_state, cur.reason_code, cur.started_at, cur.last_heartbeat_at, cur.source, reason,
      reason === 'HEARTBEAT_TIMEOUT' ? heartbeatTimeoutSec() : null, endAt === 'last_heartbeat']);
  return r.rows[0];
}

/** Cambio de estado pedido por el asesor (o el sistema). Mismo estado → solo renueva el latido. */
export async function changePresence(c: PoolClient, tenantId: string, userId: string, state: string, source: string, reasonCode: string | null = null) {
  const cur = await lockCurrent(c, tenantId, userId);
  if (cur.presence_state === state) {
    await c.query(`UPDATE workforce.agent_presence_current SET last_heartbeat_at = now(), updated_at = now() WHERE tenant_id = $1 AND user_id = $2`,
      [tenantId, userId]);
    return { changed: false, closedInterval: null };
  }
  const closed = await closeInterval(c, tenantId, userId, cur, 'STATE_CHANGE', 'now');
  await c.query(
    `UPDATE workforce.agent_presence_current
        SET presence_state = $3, reason_code = $4, source = $5, started_at = greatest(now(), started_at), last_heartbeat_at = greatest(now(), started_at),
            updated_at = now()
      WHERE tenant_id = $1 AND user_id = $2`, [tenantId, userId, state, reasonCode, source]);
  return { changed: true, closedInterval: closed };
}

/** Latido del escritorio. Si el asesor ya quedó OFFLINE (p. ej. por inactividad) lo informa y no lo reactiva. */
export async function heartbeat(c: PoolClient, tenantId: string, userId: string) {
  const r = await c.query<{ presence_state: string }>(
    `UPDATE workforce.agent_presence_current SET last_heartbeat_at = now(), updated_at = now()
      WHERE tenant_id = $1 AND user_id = $2 AND presence_state <> 'OFFLINE' RETURNING presence_state`, [tenantId, userId]);
  if (r.rows[0]) return { presenceState: r.rows[0].presence_state, active: true };
  const cur = await c.query<{ presence_state: string; source: string }>(
    `SELECT presence_state, source FROM workforce.agent_presence_current WHERE tenant_id = $1 AND user_id = $2`, [tenantId, userId]);
  return { presenceState: cur.rows[0]?.presence_state ?? 'OFFLINE', active: false, timedOut: cur.rows[0]?.source === 'SYSTEM_TIMEOUT' };
}

/** Foto de capacidad OFFLINE para que el enrutamiento deje de considerar al asesor. */
export async function offlineSnapshot(c: PoolClient, tenantId: string, userId: string) {
  await c.query(
    `INSERT INTO workforce.agent_capacity_snapshots (tenant_id, user_id, presence_state, active_voice_count, active_chat_count, active_email_count,
       max_capacity_score, used_capacity_score, is_routable, data_origin)
     SELECT $1, $2, 'OFFLINE', 0, 0, 0,
            COALESCE((SELECT max_capacity_score FROM workforce.agent_capacity_snapshots WHERE user_id = $2 ORDER BY captured_at DESC LIMIT 1), 3),
            0, false, 'OPERATIONAL'`, [tenantId, userId]);
}

/** Cierre de sesión: cierra el intervalo vigente y deja al asesor OFFLINE. */
export async function logoutPresence(c: PoolClient, tenantId: string, userId: string) {
  const exists = await c.query(`SELECT 1 FROM workforce.agent_presence_current WHERE tenant_id = $1 AND user_id = $2`, [tenantId, userId]);
  if (!exists.rowCount) return { closed: false };
  const cur = await lockCurrent(c, tenantId, userId);
  if (cur.presence_state === 'OFFLINE') return { closed: false };
  await closeInterval(c, tenantId, userId, cur, 'LOGOUT', 'now');
  await c.query(
    `UPDATE workforce.agent_presence_current SET presence_state = 'OFFLINE', reason_code = 'LOGOUT', source = 'LOGOUT',
            started_at = greatest(now(), started_at), last_heartbeat_at = greatest(now(), started_at), updated_at = now()
      WHERE tenant_id = $1 AND user_id = $2`, [tenantId, userId]);
  await offlineSnapshot(c, tenantId, userId);
  return { closed: true };
}

/**
 * Asesores sin latido durante el plazo: el intervalo se cierra en el ÚLTIMO latido recibido (último momento
 * en que se sabe que estaba conectado), no en el momento de la detección.
 */
export async function timeoutStale(c: PoolClient, tenantId: string, timeoutSec = heartbeatTimeoutSec()): Promise<number> {
  const stale = await c.query<Current & { user_id: string }>(
    `SELECT user_id, presence_state, reason_code, source, started_at, last_heartbeat_at FROM workforce.agent_presence_current
      WHERE presence_state <> 'OFFLINE' AND last_heartbeat_at < now() - make_interval(secs => $1)
      FOR UPDATE SKIP LOCKED`, [timeoutSec]);
  for (const s of stale.rows) {
    await closeInterval(c, tenantId, s.user_id, s, 'HEARTBEAT_TIMEOUT', 'last_heartbeat');
    await c.query(
      `UPDATE workforce.agent_presence_current SET presence_state = 'OFFLINE', reason_code = 'HEARTBEAT_TIMEOUT', source = 'SYSTEM_TIMEOUT',
              started_at = last_heartbeat_at, updated_at = now()
        WHERE tenant_id = $1 AND user_id = $2`, [tenantId, s.user_id]);
    await offlineSnapshot(c, tenantId, s.user_id);
  }
  return stale.rowCount ?? 0;
}

/** Worker: cierra la presencia de los asesores que dejaron de enviar latidos. */
export class PresenceTimeoutMonitor {
  constructor(private readonly db: WorkerDb, private readonly logger: MessagingLogger) {}

  async runOnce(): Promise<number> {
    const timeout = heartbeatTimeoutSec();
    const tenants = await this.db.query<{ t: string }>('SELECT t FROM workforce.presence_timeout_tenants($1::int) AS t', [timeout]);
    let total = 0;
    for (const { t } of tenants.rows) total += await this.db.withTenantTx(t, 'presence-timeout', (c) => timeoutStale(c, t, timeout));
    if (total > 0) this.logger.log('info', 'presence.timed_out', { count: total, timeoutSec: timeout });
    return total;
  }
}
