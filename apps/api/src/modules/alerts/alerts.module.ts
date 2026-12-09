import {
  BadRequestException, Body, ConflictException, Controller, Get, Inject, Injectable, Module, NotFoundException, Param,
  ParseUUIDPipe, Post, Query, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { AuthUser, CurrentUser } from '../../auth/auth.types';
import { PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { DatabaseService } from '../../database/database.service';
import { usersWithAnyPermission } from '../../messaging/notification-dispatcher';

/**
 * Fase 10 — Alertas operativas (M19/P09): listado, detalle con historial y ciclo de vida
 * (reconocer, asignar responsable, en curso, resolver, descartar). Las de demostración (SEED_DEMO)
 * solo se listan aparte y no se operan. Cada transición queda en qa.alert_events y en auditoría.
 * Una alerta de sentimiento es una señal de apoyo: cerrarla exige notas y un resultado de revisión
 * humana (confirmada, falso positivo, no accionable), que alimenta la precisión operativa.
 */
const listQuery = z.object({
  status: z.enum(['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED', 'DISMISSED', 'ACTIVE']).optional(),
  type: z.string().regex(/^[A-Z_]{3,40}$/).optional(),
  origin: z.enum(['OPERATIONAL', 'SEED_DEMO']).default('OPERATIONAL'),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const notes = z.string().trim().min(5).max(1000);
const ackSchema = z.object({ notes: z.string().trim().max(1000).optional() }).strict();
const assignSchema = z.object({ assigneeUserId: z.string().uuid(), notes }).strict();
const resolveSchema = z.object({ notes, reviewOutcome: z.enum(['CONFIRMED', 'NOT_ACTIONABLE']) }).strict();
const dismissSchema = z.object({ notes, reviewOutcome: z.enum(['FALSE_POSITIVE', 'NOT_ACTIONABLE']) }).strict();

type Action = 'ACKNOWLEDGE' | 'ASSIGN' | 'START' | 'RESOLVE' | 'DISMISS';
const NEXT: Record<Action, { from: string[]; to: string | null; event: string }> = {
  ACKNOWLEDGE: { from: ['OPEN'], to: 'ACKNOWLEDGED', event: 'ACKNOWLEDGED' },
  ASSIGN: { from: ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'], to: null, event: 'ASSIGNED' },
  START: { from: ['ACKNOWLEDGED'], to: 'IN_PROGRESS', event: 'IN_PROGRESS' },
  RESOLVE: { from: ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'], to: 'RESOLVED', event: 'RESOLVED' },
  DISMISS: { from: ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'], to: 'DISMISSED', event: 'DISMISSED' },
};

const bad = (e: z.ZodError) => new BadRequestException(e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', '));

@Injectable()
export class AlertsService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  private ctx(user: AuthUser) {
    return { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId };
  }

  list(user: AuthUser, q: z.infer<typeof listQuery>) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const params: unknown[] = [q.origin];
      let where = `a.data_origin = $1`;
      if (q.status === 'ACTIVE') where += ` AND a.status IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS')`;
      else if (q.status) { params.push(q.status); where += ` AND a.status = $${params.length}`; }
      if (q.type) { params.push(q.type); where += ` AND a.alert_type = $${params.length}`; }
      params.push(q.limit);
      const res = await c.query(
        `SELECT a.id, a.alert_type, a.severity::text AS severity, a.status, a.priority, a.source, a.title, a.reason_summary,
                a.conversation_id, a.case_id, a.queue_id, q.name AS queue_name, a.assigned_supervisor_id, u.full_name AS owner_name,
                a.raised_at, a.ack_due_at, a.acknowledged_at, a.escalation_level, a.escalated_at, a.occurrence_count,
                a.last_occurred_at, a.resolved_at, a.review_outcome, a.data_origin,
                (a.status = 'OPEN' AND a.ack_due_at < now()) AS ack_overdue
           FROM qa.alerts a
           LEFT JOIN workforce.queues q ON q.tenant_id = a.tenant_id AND q.id = a.queue_id
           LEFT JOIN iam.users u ON u.id = a.assigned_supervisor_id
          WHERE ${where}
          ORDER BY (a.status IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS')) DESC, a.priority NULLS LAST, a.raised_at DESC
          LIMIT $${params.length}`,
        params,
      );
      const counts = await c.query<{ status: string; n: string }>(
        `SELECT status, count(*)::text AS n FROM qa.alerts WHERE data_origin = $1 GROUP BY status`, [q.origin]);
      return { origin: q.origin, items: res.rows, counts: Object.fromEntries(counts.rows.map((r) => [r.status, Number(r.n)])) };
    });
  }

  get(user: AuthUser, id: string) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const a = await c.query(
        `SELECT a.*, a.severity::text AS severity FROM qa.alerts a WHERE a.id = $1`, [id]);
      if (!a.rows[0]) throw new NotFoundException('Alerta no encontrada');
      const history = await c.query(
        `SELECT e.id, e.event_type, e.from_status, e.to_status, e.actor_type, e.actor_user_id, u.full_name AS actor_name,
                e.notes, e.details, e.created_at
           FROM qa.alert_events e LEFT JOIN iam.users u ON u.id = e.actor_user_id
          WHERE e.alert_id = $1 ORDER BY e.created_at, e.id`, [id]);
      return { alert: a.rows[0], history: history.rows };
    });
  }

  transition(user: AuthUser, id: string, action: Action, body: { notes?: string; assigneeUserId?: string; reviewOutcome?: string }) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const cur = await c.query<{ status: string; data_origin: string; assigned_supervisor_id: string | null; alert_type: string }>(
        `SELECT status, data_origin, assigned_supervisor_id, alert_type FROM qa.alerts WHERE id = $1 FOR UPDATE`, [id]);
      const a = cur.rows[0];
      if (!a) throw new NotFoundException('Alerta no encontrada');
      if (a.data_origin === 'SEED_DEMO') throw new ConflictException('Las alertas de demostración no se operan');
      const rule = NEXT[action];
      if (!rule.from.includes(a.status)) throw new ConflictException(`La alerta está ${a.status}: no admite ${action}`);
      let owner = a.assigned_supervisor_id;
      if (action === 'ASSIGN') {
        if (!(await this.canSupervise(c, body.assigneeUserId!))) {
          throw new BadRequestException('La persona asignada no supervisa en esta organización');
        }
        owner = body.assigneeUserId!;
      } else if (!owner) {
        owner = user.userId; // quien actúa primero queda como responsable
      }
      const to = rule.to ?? a.status;
      try {
        await c.query(
          `UPDATE qa.alerts SET status = $2, assigned_supervisor_id = $3,
                  acknowledged_at = CASE WHEN $4 = 'ACKNOWLEDGE' THEN now() ELSE acknowledged_at END,
                  acknowledged_by = CASE WHEN $4 = 'ACKNOWLEDGE' THEN $5::uuid ELSE acknowledged_by END,
                  resolved_at = CASE WHEN $2 IN ('RESOLVED', 'DISMISSED') THEN now() ELSE resolved_at END,
                  resolved_by = CASE WHEN $2 IN ('RESOLVED', 'DISMISSED') THEN $5::uuid ELSE resolved_by END,
                  resolution_notes = CASE WHEN $2 IN ('RESOLVED', 'DISMISSED') THEN $6 ELSE resolution_notes END,
                  review_outcome = COALESCE($7, review_outcome)
            WHERE id = $1`,
          [id, to, owner, action, user.userId, body.notes ?? null, body.reviewOutcome ?? null],
        );
      } catch (err) {
        if ((err as { code?: string }).code === '23514') throw new ConflictException((err as Error).message);
        throw err;
      }
      await c.query(
        `INSERT INTO qa.alert_events (tenant_id, alert_id, event_type, from_status, to_status, actor_type, actor_user_id, notes, details)
         VALUES ($1, $2, $3, $4, $5, 'USER', $6, $7, $8::jsonb)`,
        [user.tenantId, id, rule.event, a.status, to, user.userId, body.notes ?? null,
          JSON.stringify({ ownerUserId: owner, reviewOutcome: body.reviewOutcome ?? null })],
      );
      await c.query(
        `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
         VALUES ($1, 'USER', $2, $3, 'qa.alerts', $4, $5::jsonb, $6)`,
        [user.tenantId, user.userId, `ALERT_${rule.event}`, id,
          JSON.stringify({ from: a.status, to, ownerUserId: owner, reviewOutcome: body.reviewOutcome ?? null, alertType: a.alert_type }),
          user.correlationId],
      );
      return { id, status: to, ownerUserId: owner };
    });
  }

  private async canSupervise(c: PoolClient, userId: string): Promise<boolean> {
    const ids = await usersWithAnyPermission(c, [PERMISSIONS.CONVERSATION_MONITOR, PERMISSIONS.QA_MANAGE]);
    return ids.includes(userId);
  }
}

@ApiTags('Alertas operativas')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1/alerts')
export class AlertsController {
  constructor(@Inject(AlertsService) private readonly service: AlertsService) {}

  @Get()
  @RequirePermissions(PERMISSIONS.CONVERSATION_MONITOR, PERMISSIONS.QA_MANAGE)
  @ApiOperation({ summary: 'Alertas operativas (las de demostración solo con origin=SEED_DEMO)' })
  list(@CurrentUser() user: AuthUser, @Query() query: unknown) {
    const p = listQuery.safeParse(query);
    if (!p.success) throw bad(p.error);
    return this.service.list(user, p.data);
  }

  @Get(':id')
  @RequirePermissions(PERMISSIONS.CONVERSATION_MONITOR, PERMISSIONS.QA_MANAGE)
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.get(user, id);
  }

  @Post(':id/acknowledge')
  @RequirePermissions(PERMISSIONS.CONVERSATION_MONITOR, PERMISSIONS.QA_MANAGE)
  acknowledge(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const p = ackSchema.safeParse(body ?? {});
    if (!p.success) throw bad(p.error);
    return this.service.transition(user, id, 'ACKNOWLEDGE', p.data);
  }

  @Post(':id/assign')
  @RequirePermissions(PERMISSIONS.CONVERSATION_MONITOR, PERMISSIONS.QA_MANAGE)
  assign(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const p = assignSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.transition(user, id, 'ASSIGN', p.data);
  }

  @Post(':id/start')
  @RequirePermissions(PERMISSIONS.CONVERSATION_MONITOR, PERMISSIONS.QA_MANAGE)
  start(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const p = ackSchema.safeParse(body ?? {});
    if (!p.success) throw bad(p.error);
    return this.service.transition(user, id, 'START', p.data);
  }

  @Post(':id/resolve')
  @RequirePermissions(PERMISSIONS.CONVERSATION_MONITOR, PERMISSIONS.QA_MANAGE)
  resolve(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const p = resolveSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.transition(user, id, 'RESOLVE', p.data);
  }

  @Post(':id/dismiss')
  @RequirePermissions(PERMISSIONS.CONVERSATION_MONITOR, PERMISSIONS.QA_MANAGE)
  dismiss(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const p = dismissSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.transition(user, id, 'DISMISS', p.data);
  }
}

@Module({ controllers: [AlertsController], providers: [AlertsService] })
export class AlertsModule {}
