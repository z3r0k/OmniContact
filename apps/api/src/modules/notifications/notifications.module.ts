import {
  BadRequestException,
  Controller,
  Get,
  Inject,
  Injectable,
  Module,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Channel, ConsumeMessage } from 'amqplib';
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { AuthUser, CurrentUser } from '../../auth/auth.types';
import { DatabaseService } from '../../database/database.service';
import { Broker } from '../../messaging/broker';
import { loadMessagingConfig } from '../../messaging/config';
import { EXCHANGES, parseEnvelope } from '../../messaging/contracts';
import { consoleLogger, safeErrorMessage } from '../../messaging/log';
import { RealtimeGateway } from '../../realtime/realtime.gateway';

/**
 * F13-22 — Los códigos del payload se muestran con su texto; uno desconocido no se muestra crudo, se usa un texto
 * genérico. Ninguno lleva datos personales.
 */
export const NOTIFICATION_CODE_TEXT: Record<string, Record<string, string>> = {
  alertType: {
    MFA_RESET_BY_ADMIN: 'se restableció la verificación en dos pasos de una cuenta',
    BREAK_GLASS_REQUESTED: 'se solicitó un acceso de emergencia',
    BREAK_GLASS_APPROVED: 'se aprobó un acceso de emergencia',
    BREAK_GLASS_REJECTED: 'se rechazó un acceso de emergencia',
    BREAK_GLASS_REVOKED: 'se retiró un acceso de emergencia',
  },
  kind: {
    BACKLOG_STALE: 'hay mensajes pendientes de procesar desde hace demasiado tiempo',
    PUBLISHER_DLQ: 'hay eventos que no se pudieron publicar',
    CONSUMER_DLQ: 'hay mensajes en cuarentena tras fallar su procesamiento',
  },
  code: {
    EVENT_SEQUENCE_GAP: 'falta un evento en la secuencia',
    HASH_MISMATCH: 'un evento no coincide con su huella',
    PREV_HASH_MISMATCH: 'la cadena de huellas está rota',
  },
  decision: {
    UPHELD: 'se mantiene el resultado',
    PARTIALLY_ADJUSTED: 'ajustada en parte',
    ACCEPTED: 'aceptada',
    REJECTED: 'rechazada',
  },
};
const said = (field: string, value: unknown, fallback: string) =>
  (typeof value === 'string' && NOTIFICATION_CODE_TEXT[field]?.[value]) || fallback;

/** Texto de cada aviso. Solo usa identificadores y códigos del payload (sin datos personales). */
export function renderNotification(templateCode: string, data: Record<string, unknown>): string {
  const caseNumber = typeof data.caseNumber === 'string' ? data.caseNumber : 'sin número';
  switch (templateCode) {
    case 'CONVERSATION_ASSIGNED': return 'Se te asignó una conversación.';
    case 'CONVERSATION_TRANSFERRED': return 'Recibiste una conversación transferida.';
    case 'CASE_ASSIGNED': return `Se te asignó el caso ${caseNumber}.`;
    case 'CASE_RESOLVED': return `El caso ${caseNumber} que radicaste fue resuelto.`;
    case 'CASE_SLA_WARNING': return `El caso ${caseNumber} está próximo a vencer.`;
    case 'CASE_SLA_BREACHED': return `El caso ${caseNumber} está vencido.`;
    case 'CASE_FIRST_RESPONSE_OVERDUE': return `El caso ${caseNumber} no tiene primera respuesta y su plazo venció.`;
    case 'CASE_UNASSIGNED': return `El caso ${caseNumber} sigue sin responsable.`;
    case 'CASE_SLA_ESCALATED': return `El caso ${caseNumber} fue escalado (nivel ${String(data.escalationLevel ?? '?')}).`;
    case 'WORK_ITEM_ASSIGNED': return 'Se te asignó una tarea.';
    case 'WORK_ITEM_ESCALATED': return 'Una tarea fue escalada y requiere decisión.';
    case 'WORK_ITEM_CLOSED': return 'Una tarea que creaste fue cerrada.';
    case 'WORK_ITEM_DUE_SOON': return 'Una tarea está próxima a vencer.';
    case 'WORK_ITEM_OVERDUE': return 'Una tarea está vencida.';
    case 'QA_REVIEW_REQUIRED': return 'Una evaluación de calidad requiere revisión humana.';
    case 'QA_APPEAL_RAISED': return 'Se presentó una apelación de calidad pendiente de revisión independiente.';
    case 'QA_APPEAL_RESOLVED': return `Tu apelación de calidad fue resuelta (${said('decision', data.decision, 'ver detalle')}).`;
    case 'SECURITY_ALERT': return `Alerta de seguridad: ${said('alertType', data.alertType, 'revisa la bitácora de auditoría')}.`;
    case 'MESSAGING_ALERT': return `Alerta de mensajería: ${said('kind', data.kind, 'revisa el estado de la mensajería')}.`;
    case 'AUDIT_INTEGRITY_ALERT': return `Alerta de integridad de auditoría: ${said('code', data.code, 'revisa la cadena')} (secuencia ${String(data.seq ?? '?')}).`;
    default: return 'Tienes un aviso nuevo.';
  }
}

interface NotificationRow {
  id: string;
  template_code: string;
  priority: string;
  payload: Record<string, unknown>;
  created_at: string;
  read_at: string | null;
}

const toDto = (r: NotificationRow) => ({
  id: r.id,
  templateCode: r.template_code,
  priority: r.priority,
  message: renderNotification(r.template_code, r.payload ?? {}),
  data: r.payload,
  createdAt: r.created_at,
  readAt: r.read_at,
});

const listQuery = z.object({
  unreadOnly: z.enum(['true', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
const uuid = z.string().uuid();

@Injectable()
export class NotificationsService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  private ctx(user: AuthUser) {
    return { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId };
  }

  async list(user: AuthUser, unreadOnly: boolean, limit: number) {
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      const items = await client.query<NotificationRow>(
        `SELECT id, template_code, priority::text, payload, created_at, read_at
           FROM integration.notification_jobs
          WHERE recipient_user_id = $1 AND notification_channel = 'IN_APP' ${unreadOnly ? 'AND read_at IS NULL' : ''}
          ORDER BY created_at DESC LIMIT $2`,
        [user.userId, limit],
      );
      const unread = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM integration.notification_jobs
          WHERE recipient_user_id = $1 AND notification_channel = 'IN_APP' AND read_at IS NULL`,
        [user.userId],
      );
      return { items: items.rows.map(toDto), unreadCount: unread.rows[0]?.n ?? 0 };
    });
  }

  async markRead(user: AuthUser, id: string) {
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      const res = await client.query<{ id: string; read_at: string }>(
        `UPDATE integration.notification_jobs SET read_at = COALESCE(read_at, now())
          WHERE id = $1 AND recipient_user_id = $2 AND notification_channel = 'IN_APP'
          RETURNING id, read_at`,
        [id, user.userId],
      );
      if (!res.rows[0]) throw new NotFoundException('Aviso no encontrado');
      return { id: res.rows[0].id, readAt: res.rows[0].read_at };
    });
  }

  async markAllRead(user: AuthUser) {
    return this.db.withTenantTx(this.ctx(user), async (client) => {
      const res = await client.query(
        `UPDATE integration.notification_jobs SET read_at = now()
          WHERE recipient_user_id = $1 AND notification_channel = 'IN_APP' AND read_at IS NULL`,
        [user.userId],
      );
      return { updated: res.rowCount ?? 0 };
    });
  }

  /** Para el puente de tiempo real: solo devuelve el aviso si pertenece al destinatario indicado. */
  async getForRecipient(tenantId: string, id: string, recipientUserId: string) {
    return this.db.withTenantTx({ tenantId, actorId: null, correlationId: null }, async (client) => {
      const res = await client.query<NotificationRow>(
        `SELECT id, template_code, priority::text, payload, created_at, read_at
           FROM integration.notification_jobs WHERE id = $1 AND recipient_user_id = $2 AND notification_channel = 'IN_APP'`,
        [id, recipientUserId],
      );
      return res.rows[0] ? toDto(res.rows[0]) : null;
    });
  }
}

/**
 * Puente bus → WebSocket. Cada instancia de la API crea una cola exclusiva y temporal enlazada a
 * notification.events y empuja el aviso al usuario destinatario. Es "mejor esfuerzo": el aviso
 * ya está persistido y se consulta por REST aunque el empuje falle o la API esté desconectada.
 * Sin RABBITMQ_URL (o con MESSAGING_REALTIME_BRIDGE=false) no se activa.
 */
@Injectable()
export class NotificationRealtimeBridge implements OnModuleInit, OnModuleDestroy {
  private broker: Broker | null = null;
  private channel: Channel | null = null;
  pushed = 0;
  /** Fase 9 (R5 de Fase 8): mensajes entrantes ingeridos fuera de la petición HTTP (worker, webhooks). */
  pushedInbound = 0;

  constructor(
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
    @Inject(RealtimeGateway) private readonly realtime: RealtimeGateway,
  ) {}

  onModuleInit(): void {
    const config = loadMessagingConfig();
    if (!config.url || process.env.MESSAGING_REALTIME_BRIDGE === 'false') return;
    this.broker = new Broker(config.url, 'omnicontact-api-realtime', consoleLogger, async (ch) => {
      await ch.assertExchange(EXCHANGES.NOTIFICATION, 'topic', { durable: true, arguments: { 'alternate-exchange': 'omnicontact.unrouted' } });
      await ch.assertExchange(EXCHANGES.OMNICHANNEL, 'topic', { durable: true, arguments: { 'alternate-exchange': 'omnicontact.unrouted' } });
    }, config);
    this.broker.on('connected', () => void this.subscribe());
    this.broker.start();
  }

  /** Espera la suscripción (útil en pruebas). */
  async ready(timeoutMs = 10_000): Promise<boolean> {
    const until = Date.now() + timeoutMs;
    while (!this.channel && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    return Boolean(this.channel);
  }

  private async subscribe(): Promise<void> {
    if (!this.broker) return;
    try {
      const ch = await this.broker.createChannel();
      ch.on('close', () => {
        if (this.channel === ch) this.channel = null;
      });
      ch.on('error', () => undefined);
      await ch.assertExchange('omnicontact.unrouted', 'fanout', { durable: true });
      await ch.assertExchange(EXCHANGES.NOTIFICATION, 'topic', { durable: true, arguments: { 'alternate-exchange': 'omnicontact.unrouted' } });
      const q = await ch.assertQueue('', { exclusive: true, autoDelete: true, durable: false });
      await ch.bindQueue(q.queue, EXCHANGES.NOTIFICATION, 'notification.created');
      await ch.assertExchange(EXCHANGES.OMNICHANNEL, 'topic', { durable: true, arguments: { 'alternate-exchange': 'omnicontact.unrouted' } });
      await ch.bindQueue(q.queue, EXCHANGES.OMNICHANNEL, 'channel.inbound.normalize');
      await ch.prefetch(50);
      await ch.consume(q.queue, (msg) => {
        if (msg) void this.onMessage(ch, msg);
      });
      this.channel = ch;
    } catch (err) {
      consoleLogger.log('warn', 'realtime_bridge.subscribe_failed', { error: safeErrorMessage(err) });
    }
  }

  private async onMessage(ch: Channel, msg: ConsumeMessage): Promise<void> {
    try {
      const env = parseEnvelope(JSON.parse(msg.content.toString('utf8')));
      if (env.eventType === 'ChannelMessageReceived') {
        // Solo identificadores: la bandeja vuelve a pedir el detalle con los permisos de cada asesor.
        // El alcance (supervisores, asignado o miembros de la cola) lo aplica emitConversationEvent.
        const m = env.payload as { messageId: string };
        await this.realtime.emitConversationEvent(env.tenantId, env.aggregateId, 'message.created', {
          inbound: true, messageId: m.messageId, source: 'BROKER',
        });
        this.pushedInbound += 1;
        return;
      }
      const p = env.payload as { notificationId: string; recipientUserId: string };
      const dto = await this.notifications.getForRecipient(env.tenantId, p.notificationId, p.recipientUserId);
      if (dto) {
        await this.realtime.emitToUser(env.tenantId, p.recipientUserId, 'notification.created', dto);
        this.pushed += 1;
      }
    } catch (err) {
      consoleLogger.log('warn', 'realtime_bridge.push_failed', { error: safeErrorMessage(err) });
    } finally {
      try {
        ch.ack(msg);
      } catch {
        /* canal cerrado */
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.channel?.close().catch(() => undefined);
    await this.broker?.close();
  }
}

@ApiTags('Notificaciones')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1/notifications')
export class NotificationsController {
  constructor(@Inject(NotificationsService) private readonly service: NotificationsService) {}

  @Get()
  @ApiOperation({ summary: 'Mis avisos internos (asignaciones, vencimientos, escalamientos, seguridad)' })
  list(@CurrentUser() user: AuthUser, @Query() query: unknown) {
    const q = listQuery.safeParse(query);
    if (!q.success) throw new BadRequestException('Parámetros inválidos');
    return this.service.list(user, q.data.unreadOnly === 'true', q.data.limit);
  }

  @Post('read-all')
  @ApiOperation({ summary: 'Marca todos mis avisos como leídos' })
  markAll(@CurrentUser() user: AuthUser) {
    return this.service.markAllRead(user);
  }

  @Post(':id/read')
  @ApiOperation({ summary: 'Marca un aviso propio como leído' })
  markRead(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    if (!uuid.safeParse(id).success) throw new NotFoundException('Aviso no encontrado');
    return this.service.markRead(user, id);
  }
}

@Module({
  controllers: [NotificationsController],
  providers: [NotificationsService, NotificationRealtimeBridge],
  exports: [NotificationsService, NotificationRealtimeBridge],
})
export class NotificationsModule {}
