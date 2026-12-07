import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Inject,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { AuthUser, CurrentUser, RequireMfa } from '../../auth/auth.types';
import { PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { DatabaseService } from '../../database/database.service';

const reasonSchema = z.object({ reason: z.string().trim().min(10, 'El motivo debe tener al menos 10 caracteres').max(500) });
const uuid = z.string().uuid();
const outboxQuery = z.object({
  status: z.enum(['PENDING', 'PUBLISHING', 'PUBLISHED', 'FAILED', 'DLQ', 'ARCHIVED']).optional(),
  legacy: z.enum(['true', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
const dlqQuery = z.object({
  status: z.enum(['QUARANTINED', 'REPROCESS_REQUESTED', 'REPROCESSED', 'DISCARDED']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

function parse<S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
  return parsed.data;
}

/**
 * Operación de la mensajería por organización (Fase 2): métricas de backlog y antigüedad,
 * inventario de la Outbox (sin payloads), cuarentena (DLQ) y reprocesamiento controlado.
 * Todas las acciones exigen integration.messaging.manage + MFA, motivo y quedan auditadas.
 * El reenvío lo ejecuta el worker; la API solo registra la decisión.
 */
@Injectable()
export class MessagingAdminService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  private tx<T>(user: AuthUser, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.db.withTenantTx({ tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId }, fn);
  }

  private audit(client: PoolClient, user: AuthUser, action: string, resourceType: string, id: string, after: Record<string, unknown>, reason: string) {
    return client.query(
      `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, correlation_id)
       VALUES ($1, 'USER', $2, $3, $4, $5, $6::jsonb, $7, $8)`,
      [user.tenantId, user.userId, action, resourceType, id, JSON.stringify(after), reason, user.correlationId],
    );
  }

  async metrics(user: AuthUser) {
    const alertSeconds = Number(process.env.MESSAGING_BACKLOG_ALERT_SECONDS ?? 300);
    return this.tx(user, async (client) => {
      const o = await client.query<{
        pending: number; failed: number; publisher_dead: number; published_last_hour: number;
        legacy_pending: number; archived: number; oldest_pending_at: string | null; oldest_age_seconds: number | null; cutover: string;
      }>(
        `SELECT count(*) FILTER (WHERE o.publish_status IN ('PENDING','FAILED','PUBLISHING') AND o.created_at >= s.publisher_cutover_at)::int AS pending,
                count(*) FILTER (WHERE o.publish_status = 'FAILED' AND o.created_at >= s.publisher_cutover_at)::int AS failed,
                count(*) FILTER (WHERE o.publish_status = 'DLQ')::int AS publisher_dead,
                count(*) FILTER (WHERE o.publish_status = 'PUBLISHED' AND o.published_at > now() - interval '1 hour')::int AS published_last_hour,
                count(*) FILTER (WHERE o.publish_status IN ('PENDING','FAILED','PUBLISHING') AND o.created_at < s.publisher_cutover_at)::int AS legacy_pending,
                count(*) FILTER (WHERE o.publish_status = 'ARCHIVED')::int AS archived,
                min(o.created_at) FILTER (WHERE o.publish_status IN ('PENDING','FAILED','PUBLISHING') AND o.created_at >= s.publisher_cutover_at) AS oldest_pending_at,
                floor(extract(epoch FROM now() - min(o.created_at) FILTER (
                  WHERE o.publish_status IN ('PENDING','FAILED','PUBLISHING') AND o.created_at >= s.publisher_cutover_at)))::int AS oldest_age_seconds,
                max(s.publisher_cutover_at) AS cutover
           FROM integration.messaging_settings s
           LEFT JOIN integration.outbox_events o ON true`,
      );
      const d = await client.query<{ status: string; n: number }>(
        `SELECT status, count(*)::int AS n FROM integration.dead_letter_messages GROUP BY status`,
      );
      const inbox = await client.query<{ consumer_name: string; n: number }>(
        `SELECT consumer_name, count(*)::int AS n FROM integration.inbox_deduplication
          WHERE processed_at > now() - interval '1 hour' GROUP BY consumer_name ORDER BY consumer_name`,
      );
      const m = o.rows[0];
      const deadLetters = Object.fromEntries(d.rows.map((r) => [r.status, r.n]));
      const alerts: Array<{ kind: string; value: number }> = [];
      if ((m.oldest_age_seconds ?? 0) > alertSeconds) alerts.push({ kind: 'BACKLOG_STALE', value: m.oldest_age_seconds ?? 0 });
      if (m.publisher_dead > 0) alerts.push({ kind: 'PUBLISHER_DLQ', value: m.publisher_dead });
      if ((deadLetters.QUARANTINED ?? 0) > 0) alerts.push({ kind: 'CONSUMER_DLQ', value: deadLetters.QUARANTINED });
      if (m.legacy_pending > 0) alerts.push({ kind: 'LEGACY_PENDING_REQUIRES_PLAN', value: m.legacy_pending });
      return {
        outbox: {
          pending: m.pending,
          failed: m.failed,
          publisherDeadLetter: m.publisher_dead,
          publishedLastHour: m.published_last_hour,
          oldestPendingAt: m.oldest_pending_at,
          oldestPendingAgeSeconds: m.oldest_age_seconds ?? 0,
          legacyPending: m.legacy_pending,
          archived: m.archived,
          publisherCutoverAt: m.cutover,
        },
        deadLetters,
        inboxProcessedLastHour: Object.fromEntries(inbox.rows.map((r) => [r.consumer_name, r.n])),
        alertThresholdSeconds: alertSeconds,
        alerts,
      };
    });
  }

  async listOutbox(user: AuthUser, q: z.infer<typeof outboxQuery>) {
    return this.tx(user, async (client) => {
      const res = await client.query(
        `SELECT o.id, o.event_type, o.schema_version, o.exchange_name, o.routing_key, o.aggregate_type, o.aggregate_id,
                o.aggregate_version, o.publish_status, o.retry_count, o.next_attempt_at, o.published_at, o.last_error,
                o.correlation_id, o.producer, o.created_at, (o.created_at < s.publisher_cutover_at) AS legacy
           FROM integration.outbox_events o CROSS JOIN integration.messaging_settings s
          WHERE ($1::text IS NULL OR o.publish_status = $1)
            AND ($2::boolean IS NULL OR (o.created_at < s.publisher_cutover_at) = $2)
          ORDER BY o.created_at DESC LIMIT $3`,
        [q.status ?? null, q.legacy === undefined ? null : q.legacy === 'true', q.limit],
      );
      return { items: res.rows };
    });
  }

  async listDeadLetters(user: AuthUser, q: z.infer<typeof dlqQuery>) {
    return this.tx(user, async (client) => {
      const res = await client.query(
        `SELECT id, consumer_name, event_id, event_type, schema_version, error_class, error_code, last_error, attempts,
                status, correlation_id, resolved_by_user_id, resolution_reason, resolved_at, reprocess_count, created_at, updated_at
           FROM integration.dead_letter_messages
          WHERE ($1::text IS NULL OR status = $1)
          ORDER BY created_at DESC LIMIT $2`,
        [q.status ?? null, q.limit],
      );
      return { items: res.rows };
    });
  }

  async resolveDeadLetter(user: AuthUser, id: string, action: 'REPROCESS' | 'DISCARD', reason: string) {
    return this.tx(user, async (client) => {
      const cur = await client.query<{ status: string; event_id: string; consumer_name: string }>(
        `SELECT status, event_id, consumer_name FROM integration.dead_letter_messages WHERE id = $1 FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new NotFoundException('Mensaje en cuarentena no encontrado');
      if (cur.rows[0].status !== 'QUARANTINED') {
        throw new ConflictException({ message: `El mensaje está en estado ${cur.rows[0].status}`, code: 'DEAD_LETTER_NOT_QUARANTINED' });
      }
      const status = action === 'REPROCESS' ? 'REPROCESS_REQUESTED' : 'DISCARDED';
      const res = await client.query(
        `UPDATE integration.dead_letter_messages
            SET status = $2, resolved_by_user_id = $3, resolution_reason = $4, resolved_at = now(), updated_at = now()
          WHERE id = $1 RETURNING id, status, event_id, consumer_name, resolved_at`,
        [id, status, user.userId, reason],
      );
      await this.audit(client, user, action === 'REPROCESS' ? 'MESSAGING_DLQ_REPROCESS_REQUESTED' : 'MESSAGING_DLQ_DISCARDED',
        'integration.dead_letter_messages', id, { eventId: cur.rows[0].event_id, consumer: cur.rows[0].consumer_name, status }, reason);
      return res.rows[0];
    });
  }

  async retryOutbox(user: AuthUser, id: string, reason: string) {
    return this.tx(user, async (client) => {
      const cur = await client.query<{ publish_status: string; legacy: boolean; event_type: string }>(
        `SELECT o.publish_status, (o.created_at < s.publisher_cutover_at) AS legacy, o.event_type
           FROM integration.outbox_events o CROSS JOIN integration.messaging_settings s WHERE o.id = $1 FOR UPDATE OF o`, [id]);
      const row = cur.rows[0];
      if (!row) throw new NotFoundException('Evento no encontrado');
      if (row.legacy) {
        throw new ConflictException({
          message: 'Evento anterior al publicador: requiere el plan de recuperación aprobado (no se reintenta uno por uno).',
          code: 'LEGACY_EVENT_REQUIRES_PLAN',
        });
      }
      if (row.publish_status !== 'DLQ') {
        throw new ConflictException({ message: `Solo se reintentan eventos en DLQ (estado actual ${row.publish_status})`, code: 'OUTBOX_NOT_DEAD' });
      }
      await client.query(
        `UPDATE integration.outbox_events SET publish_status = 'FAILED', retry_count = 0, next_attempt_at = now(), last_error = NULL
          WHERE id = $1`, [id]);
      await this.audit(client, user, 'MESSAGING_OUTBOX_RETRY_REQUESTED', 'integration.outbox_events', id, { eventType: row.event_type }, reason);
      return { id, publishStatus: 'FAILED', nextAttemptAt: 'now' };
    });
  }
}

@ApiTags('Admin — Mensajería')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1/admin/messaging')
export class MessagingAdminController {
  constructor(@Inject(MessagingAdminService) private readonly service: MessagingAdminService) {}

  @Get('metrics')
  @RequirePermissions(PERMISSIONS.MESSAGING_MANAGE)
  @ApiOperation({ summary: 'Backlog, antigüedad, fallos, DLQ y alertas de la mensajería de la organización' })
  metrics(@CurrentUser() user: AuthUser) {
    return this.service.metrics(user);
  }

  @Get('outbox')
  @RequirePermissions(PERMISSIONS.MESSAGING_MANAGE)
  @ApiOperation({ summary: 'Inventario de eventos de la Outbox (sin payload)' })
  outbox(@CurrentUser() user: AuthUser, @Query() query: unknown) {
    return this.service.listOutbox(user, parse(outboxQuery, query));
  }

  @Post('outbox/:id/retry')
  @RequirePermissions(PERMISSIONS.MESSAGING_MANAGE)
  @RequireMfa()
  @ApiOperation({ summary: 'Reintenta la publicación de un evento en DLQ del publicador (motivo obligatorio)' })
  retryOutbox(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    if (!uuid.safeParse(id).success) throw new NotFoundException('Evento no encontrado');
    return this.service.retryOutbox(user, id, parse(reasonSchema, body).reason);
  }

  @Get('dead-letters')
  @RequirePermissions(PERMISSIONS.MESSAGING_MANAGE)
  @ApiOperation({ summary: 'Mensajes en cuarentena (DLQ) de los consumidores' })
  deadLetters(@CurrentUser() user: AuthUser, @Query() query: unknown) {
    return this.service.listDeadLetters(user, parse(dlqQuery, query));
  }

  @Post('dead-letters/:id/reprocess')
  @RequirePermissions(PERMISSIONS.MESSAGING_MANAGE)
  @RequireMfa()
  @ApiOperation({ summary: 'Solicita reprocesar un mensaje en cuarentena (lo reenvía el worker; la Inbox evita duplicados)' })
  reprocess(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    if (!uuid.safeParse(id).success) throw new NotFoundException('Mensaje en cuarentena no encontrado');
    return this.service.resolveDeadLetter(user, id, 'REPROCESS', parse(reasonSchema, body).reason);
  }

  @Post('dead-letters/:id/discard')
  @RequirePermissions(PERMISSIONS.MESSAGING_MANAGE)
  @RequireMfa()
  @ApiOperation({ summary: 'Descarta un mensaje en cuarentena (queda registrado con motivo)' })
  discard(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    if (!uuid.safeParse(id).success) throw new NotFoundException('Mensaje en cuarentena no encontrado');
    return this.service.resolveDeadLetter(user, id, 'DISCARD', parse(reasonSchema, body).reason);
  }
}

@Module({
  controllers: [MessagingAdminController],
  providers: [MessagingAdminService],
})
export class MessagingAdminModule {}
