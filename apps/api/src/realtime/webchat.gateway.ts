import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { OnGatewayConnection, WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import { Namespace, Socket } from 'socket.io';
import { DatabaseService } from '../database/database.service';

export const webchatTokenHash = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');
const room = (sessionId: string) => `webchat:${sessionId}`;

/**
 * Fase 8 — Canal de tiempo real del widget de chat web (namespace /webchat).
 * El visitante NO tiene cuenta: se autentica con el token opaco de su sesión (solo se guarda el hash).
 * Se verifica que el origen del navegador sea el mismo con que se creó la sesión. El servidor asigna la
 * sala; el cliente no puede suscribirse a otras sesiones. Si el socket no está disponible, el widget
 * usa el sondeo REST (GET /webchat/v1/messages): la entrega no depende del socket.
 */
@WebSocketGateway({
  cors: { origin: (process.env.WEBCHAT_CORS_ORIGIN ?? process.env.CORS_ORIGIN ?? 'http://localhost:5173').split(','), credentials: false },
  namespace: '/webchat',
})
@Injectable()
export class WebchatGateway implements OnGatewayConnection {
  private readonly logger = new Logger(WebchatGateway.name);

  @WebSocketServer()
  server?: Namespace;

  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  async handleConnection(client: Socket): Promise<void> {
    try {
      const token = client.handshake.auth?.token as string | undefined;
      if (!token || token.length < 20 || token.length > 200) throw new Error('missing token');
      const r = await this.db.authQuery<{ session_id: string; origin: string; active: boolean }>(
        'SELECT session_id, origin, active FROM channel.resolve_webchat_session($1)', [webchatTokenHash(token)]);
      const s = r.rows[0];
      if (!s || !s.active) throw new Error('inactive session');
      if (client.handshake.headers.origin !== s.origin) throw new Error('origin mismatch');
      client.data.webchatSessionId = s.session_id;
      await client.join(room(s.session_id));
      client.emit('session.ready', { ok: true });
    } catch (err) {
      this.logger.warn(`Conexión de widget rechazada: ${(err as Error).message}`);
      client.emit('session.rejected', { reason: 'UNAUTHORIZED' });
      client.disconnect(true);
    }
  }

  emitToSession(sessionId: string, event: string, payload: Record<string, unknown>): void {
    this.server?.to(room(sessionId)).emit(event, payload);
  }

  async closeSession(sessionId: string, reason: string): Promise<void> {
    const sockets = (await this.server?.in(room(sessionId)).fetchSockets()) ?? [];
    for (const s of sockets) {
      s.emit('session.closed', { reason });
      s.disconnect(true);
    }
  }
}
