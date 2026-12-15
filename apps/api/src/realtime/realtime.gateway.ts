import { Global, Inject, Injectable, Logger, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { OnGatewayConnection, WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import { Namespace, Socket } from 'socket.io';
import { verifyAccessToken } from '../auth/auth.guard';
import { PERMISSIONS } from '../auth/permissions';
import { socketCors } from '../common/http-edge';
import { DatabaseService } from '../database/database.service';
import { WebchatGateway } from './webchat.gateway';
import { registerRealtimeGauge } from '../observability/metrics';

const tenantRoom = (tenantId: string) => `tenant:${tenantId}`;
const userRoom = (tenantId: string, userId: string) => `user:${tenantId}:${userId}`;
const sessionRoom = (sessionId: string) => `session:${sessionId}`;

/** Datos de confianza del socket: se fijan en el servidor al autenticar, nunca desde el cliente. */
interface SocketPrincipal {
  tenantId: string;
  userId: string;
  sessionId: string;
  permissions: string[];
  expiresAtMs: number | null;
}

const SECURITY_ALERT_PERMISSIONS: string[] = [
  PERMISSIONS.AUDIT_READ,
  PERMISSIONS.IAM_USERS_MANAGE,
  PERMISSIONS.BREAK_GLASS_APPROVE,
];

/**
 * Gateway de tiempo real (Blueprint §15.4 / M26) — Fase 1.
 * - Autentica el handshake con el mismo JWT y estado de sesión que la API REST.
 * - Rechaza sesiones restringidas (enrolamiento MFA) o privilegiadas sin MFA.
 * - Autoriza cada evento con la misma regla ABAC que REST (GAP-M15-001): un asesor
 *   solo recibe eventos de conversaciones asignadas a él o pendientes en sus colas.
 * - Revalida periódicamente la sesión y desconecta al revocarla o al vencer el token.
 * - No acepta suscripciones del cliente: las salas las asigna el servidor.
 */
@WebSocketGateway({
  cors: socketCors,
  namespace: '/realtime',
})
@Injectable()
export class RealtimeGateway implements OnGatewayConnection, OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RealtimeGateway.name);
  private recheckTimer?: NodeJS.Timeout;

  @WebSocketServer()
  server?: Namespace;

  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  onModuleInit(): void {
    const everyMs = Number(process.env.WS_SESSION_RECHECK_MS ?? 15_000);
    this.recheckTimer = setInterval(() => void this.recheckSessions(), everyMs);
    this.recheckTimer.unref();
    registerRealtimeGauge(() => this.server?.sockets?.size ?? 0);
  }

  onModuleDestroy(): void {
    if (this.recheckTimer) clearInterval(this.recheckTimer);
  }

  async handleConnection(client: Socket): Promise<void> {
    try {
      const raw =
        (client.handshake.auth?.token as string | undefined) ??
        client.handshake.headers.authorization?.replace(/^Bearer\s+/i, '');
      if (!raw) throw new Error('missing token');
      const user = await verifyAccessToken(raw, this.db);
      if (user.sessionScope !== 'FULL') throw new Error('restricted session');
      if (user.mfaRequired && !user.mfaVerified) throw new Error('mfa required');
      if (!user.sessionId) throw new Error('missing session');

      const principal: SocketPrincipal = {
        tenantId: user.tenantId,
        userId: user.userId,
        sessionId: user.sessionId,
        permissions: user.permissions ?? [],
        expiresAtMs: typeof user.exp === 'number' ? user.exp * 1000 : null,
      };
      client.data.principal = principal;
      await client.join([tenantRoom(principal.tenantId), userRoom(principal.tenantId, principal.userId), sessionRoom(principal.sessionId)]);
      client.emit('connection.ready', { tenantId: principal.tenantId, userId: principal.userId });
    } catch {
      this.logger.warn('Conexión WebSocket rechazada: sesión ausente, inválida o sin MFA');
      client.emit('connection.error', { detail: 'Sesión inválida' });
      client.disconnect(true);
    }
  }

  // ------------------------------------------------------------------------
  // Emisión autorizada
  // ------------------------------------------------------------------------

  /**
   * Evento de una conversación: lo reciben quienes la monitorean (supervisión) y,
   * entre los asesores, solo el asignado o —si no hay asignado— los miembros activos de su cola.
   */
  async emitConversationEvent(
    tenantId: string,
    conversationId: string,
    event: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!this.server) return;
    try {
      const scope = await this.db.withTenantTx({ tenantId, actorId: null, correlationId: null }, async (client) => {
        const res = await client.query<{ assigned_user_id: string | null; queue_member_ids: string[] }>(
          `SELECT cv.assigned_user_id,
                  COALESCE(ARRAY(SELECT qm.user_id::text FROM workforce.queue_members qm
                                 WHERE qm.queue_id = cv.queue_id AND qm.is_active = true), ARRAY[]::text[]) AS queue_member_ids
             FROM conversation.conversations cv
            WHERE cv.id = $1`,
          [conversationId],
        );
        return res.rows[0] ?? null;
      });
      if (!scope) return;
      await this.emitWhere(tenantId, event, { conversationId, ...payload }, (p) => {
        if (p.permissions.includes(PERMISSIONS.CONVERSATION_MONITOR)) return true;
        if (scope.assigned_user_id) return scope.assigned_user_id === p.userId;
        return scope.queue_member_ids.includes(p.userId);
      });
    } catch (err) {
      this.logger.warn(`No se pudo emitir ${event}: ${(err as Error).message}`);
    }
  }

  /** Evento operativo para supervisión (y opcionalmente para un usuario concreto, p. ej. su propia presencia). */
  async emitToMonitors(tenantId: string, event: string, payload: Record<string, unknown>, alsoUserId?: string): Promise<void> {
    await this.emitWhere(
      tenantId,
      event,
      payload,
      (p) => p.permissions.includes(PERMISSIONS.CONVERSATION_MONITOR) || p.userId === alsoUserId,
    );
  }

  /** Alerta de seguridad (break-glass, restablecimiento de MFA) para administración, seguridad y auditoría. */
  async emitSecurityAlert(tenantId: string, payload: Record<string, unknown>): Promise<void> {
    await this.emitWhere(tenantId, 'security.alert', payload, (p) =>
      p.permissions.some((perm) => SECURITY_ALERT_PERMISSIONS.includes(perm)),
    );
  }

  /** Aviso dirigido a una persona (todas sus sesiones conectadas en esta instancia). */
  async emitToUser(tenantId: string, userId: string, event: string, payload: Record<string, unknown>): Promise<void> {
    if (!this.server) return;
    const sockets = await this.server.in(userRoom(tenantId, userId)).fetchSockets();
    const envelope = { tenantId, event, payload, occurredAt: new Date().toISOString() };
    for (const s of sockets) {
      const p = s.data.principal as SocketPrincipal | undefined;
      if (!p || p.tenantId !== tenantId || p.userId !== userId) continue;
      s.emit(event, envelope);
    }
  }

  private async emitWhere(
    tenantId: string,
    event: string,
    payload: Record<string, unknown>,
    allowed: (p: SocketPrincipal) => boolean,
  ): Promise<void> {
    if (!this.server) return;
    const sockets = await this.server.in(tenantRoom(tenantId)).fetchSockets();
    const envelope = { tenantId, event, payload, occurredAt: new Date().toISOString() };
    for (const s of sockets) {
      const p = s.data.principal as SocketPrincipal | undefined;
      // Doble verificación: la sala ya es del tenant, pero el principal manda.
      if (!p || p.tenantId !== tenantId || !allowed(p)) continue;
      s.emit(event, envelope);
    }
  }

  // ------------------------------------------------------------------------
  // Revocación
  // ------------------------------------------------------------------------

  async disconnectSession(sessionId: string, reason: string): Promise<void> {
    await this.disconnectRoom(sessionRoom(sessionId), reason);
  }

  async disconnectUser(tenantId: string, userId: string, reason: string): Promise<void> {
    await this.disconnectRoom(userRoom(tenantId, userId), reason);
  }

  private async disconnectRoom(room: string, reason: string): Promise<void> {
    if (!this.server) return;
    const sockets = await this.server.in(room).fetchSockets();
    for (const s of sockets) {
      s.emit('session.revoked', { reason });
      s.disconnect(true);
    }
  }

  /** Revalidación periódica: sesiones revocadas, membresías suspendidas o tokens vencidos. */
  async recheckSessions(): Promise<number> {
    if (!this.server) return 0;
    let closed = 0;
    // F13-11: cada instancia revisa solo sus conexiones (con el adaptador, fetchSockets() traería las de todas)
    const sockets = await this.server.local.fetchSockets();
    for (const s of sockets) {
      const p = s.data.principal as SocketPrincipal | undefined;
      if (!p) {
        s.disconnect(true);
        continue;
      }
      const expired = p.expiresAtMs !== null && p.expiresAtMs <= Date.now();
      const active = expired ? false : await this.db.isSessionActive(p.sessionId).catch(() => false);
      if (!active) {
        s.emit('session.revoked', { reason: expired ? 'TOKEN_EXPIRED' : 'SESSION_REVOKED' });
        s.disconnect(true);
        closed += 1;
      }
    }
    return closed;
  }
}

@Global()
@Module({
  providers: [RealtimeGateway, WebchatGateway],
  exports: [RealtimeGateway, WebchatGateway],
})
export class RealtimeModule {}
