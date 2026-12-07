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
import { DatabaseError, PoolClient } from 'pg';
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { AuthUser, CurrentUser, RequireMfa } from '../../auth/auth.types';
import { PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { DatabaseService } from '../../database/database.service';

const reason = z.string().trim().min(10, 'El motivo debe tener al menos 10 caracteres').max(500);
const uuid = z.string().uuid();
const jurisdiction = z.string().trim().regex(/^[A-Z]{2}(-[A-Z0-9]{1,3})?$|^DEFAULT$/, 'Jurisdicción ISO 3166 (p. ej. CO) o DEFAULT');
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/, 'Hora HH:MM (24:00 permitido como fin)');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha AAAA-MM-DD');
const CASE_STATUSES = ['OPEN', 'TRIAGED', 'IN_PROGRESS', 'WAITING_CUSTOMER', 'ESCALATED', 'REOPENED'] as const;

const calendarSchema = z.object({
  code: z.string().trim().regex(/^[A-Z0-9][A-Z0-9_-]{1,63}$/, 'Código en mayúsculas, números, guion o guion bajo'),
  name: z.string().trim().min(3).max(200),
  jurisdiction,
  timezone: z.string().trim().min(3).max(64),
  effectiveFrom: date,
  effectiveTo: date.optional(),
  sourceReference: z.string().trim().max(500).optional(),
  hours: z.array(z.object({ isoDow: z.number().int().min(1).max(7), start: time, end: time })).min(1).max(70),
  exceptions: z.array(z.object({
    date,
    kind: z.enum(['HOLIDAY', 'CLOSURE', 'SPECIAL_HOURS']),
    start: time.optional(),
    end: time.optional(),
    description: z.string().trim().min(3).max(300),
  })).max(2000).default([]),
  reason,
});

const escalationSchema = z.object({
  level: z.number().int().min(1).max(10),
  triggerPct: z.number().int().min(1).max(500),
  targetUserId: uuid.optional(),
  targetTeamId: uuid.optional(),
});

const policySchema = z.object({
  /** Para crear una versión nueva de una política existente. */
  policyKey: uuid.optional(),
  name: z.string().trim().min(3).max(200),
  jurisdiction,
  pqrsType: z.enum(['PETITION', 'COMPLAINT', 'CLAIM', 'SUGGESTION', 'CONGRATULATION', 'OTHER']).optional(),
  categoryId: uuid.optional(),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT', 'CRITICAL']).optional(),
  productCode: z.string().trim().min(1).max(60).optional(),
  responsibleProcess: z.string().trim().min(1).max(200).optional(),
  firstResponseMinutes: z.number().int().min(1),
  resolutionMinutes: z.number().int().min(1),
  warningThresholdPct: z.number().int().min(1).max(99).default(80),
  calendarCode: z.string().trim().regex(/^[A-Z0-9][A-Z0-9_-]{1,63}$/).optional(),
  pauseOnStatuses: z.array(z.enum(CASE_STATUSES)).max(6).default([]),
  unassignedAlertMinutes: z.number().int().min(1).optional(),
  legalReference: z.string().trim().max(500).optional(),
  contractRef: z.string().trim().max(200).optional(),
  effectiveFrom: z.string().datetime({ offset: true }).optional(),
  escalations: z.array(escalationSchema).max(10).default([]),
  reason,
}).refine((b) => b.resolutionMinutes >= b.firstResponseMinutes, 'La resolución no puede ser menor que la primera respuesta');

const approveSchema = z.object({ approvalReference: z.string().trim().min(3).max(200), reason });
const reasonOnly = z.object({ reason });
const simulateSchema = z.object({
  calendarId: uuid,
  start: z.string().datetime({ offset: true }),
  businessMinutes: z.number().min(0).max(5_000_000).optional(),
  end: z.string().datetime({ offset: true }).optional(),
}).refine((b) => b.businessMinutes !== undefined || b.end !== undefined, 'Indique businessMinutes o end');

function parse<S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
  return parsed.data;
}

function assertUuid(id: string, what: string): void {
  if (!uuid.safeParse(id).success) throw new NotFoundException(`${what} no encontrado`);
}

/** Las reglas de gobierno viven en la base (triggers del script 27); aquí se traducen a 409. */
function asConflict(err: unknown): never {
  if (err instanceof DatabaseError && ['42501', '23514', '23505', '23503', 'P0001', 'P0002', '22023'].includes(err.code ?? '')) {
    throw new ConflictException({ message: err.message, code: err.code === '23505' ? 'DUPLICATE' : 'SLA_RULE' });
  }
  throw err;
}

/**
 * Calendarios laborales y políticas SLA versionadas (Fase 4, GAP-M11-001; Blueprint §5.3).
 * No trae plazos ni festivos de ninguna jurisdicción: se configuran como datos, en borrador, y
 * otra persona los aprueba con la referencia de la decisión de negocio/legal (cuatro ojos).
 * Aprobada una versión, es inmutable: un cambio es una versión nueva. Los casos ya radicados
 * conservan la versión con la que se calcularon.
 */
@Injectable()
export class SlaService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  private ctx(user: AuthUser) {
    return { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId };
  }

  private async govern<T>(user: AuthUser, why: string, fn: (c: PoolClient) => Promise<T>): Promise<T> {
    try {
      return await this.db.withTenantTx(this.ctx(user), async (c) => {
        await c.query(`SELECT set_config('app.audit_reason', $1, true)`, [why]);
        return fn(c);
      });
    } catch (err) {
      return asConflict(err);
    }
  }

  listCalendars(user: AuthUser) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const rows = await c.query(
        `SELECT bc.id, bc.code, bc.version, bc.name, bc.jurisdiction, bc.timezone, bc.status, bc.effective_from, bc.effective_to,
                bc.source_reference, bc.created_by_user_id, bc.approved_by_user_id, bc.approval_reference, bc.approved_at, bc.retired_at,
                (SELECT count(*)::int FROM cases.business_calendar_hours h WHERE h.calendar_id = bc.id) AS hour_ranges,
                (SELECT count(*)::int FROM cases.business_calendar_exceptions e WHERE e.calendar_id = bc.id) AS exceptions
           FROM cases.business_calendars bc ORDER BY bc.jurisdiction, bc.code, bc.version DESC`);
      return { items: rows.rows };
    });
  }

  getCalendar(user: AuthUser, id: string) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const cal = await c.query(`SELECT * FROM cases.business_calendars WHERE id = $1`, [id]);
      if (!cal.rows[0]) throw new NotFoundException('Calendario no encontrado');
      const hours = await c.query(
        `SELECT iso_dow, to_char(start_time, 'HH24:MI') AS start, to_char(end_time, 'HH24:MI') AS "end"
           FROM cases.business_calendar_hours WHERE calendar_id = $1 ORDER BY iso_dow, start_time`, [id]);
      const exc = await c.query(
        `SELECT exception_date::text AS date, kind, to_char(start_time, 'HH24:MI') AS start, to_char(end_time, 'HH24:MI') AS "end", description
           FROM cases.business_calendar_exceptions WHERE calendar_id = $1 ORDER BY exception_date, start_time`, [id]);
      return { calendar: cal.rows[0], hours: hours.rows, exceptions: exc.rows };
    });
  }

  proposeCalendar(user: AuthUser, b: z.infer<typeof calendarSchema>) {
    for (const h of b.hours) if (h.end !== '24:00' && h.end <= h.start) throw new BadRequestException('Cada franja debe terminar después de empezar');
    for (const e of b.exceptions) {
      if (e.kind === 'HOLIDAY' && (e.start || e.end)) throw new BadRequestException('Un festivo es de día completo (sin horas)');
      if (e.kind === 'SPECIAL_HOURS' && !(e.start && e.end)) throw new BadRequestException('El horario especial requiere inicio y fin');
      if (Boolean(e.start) !== Boolean(e.end)) throw new BadRequestException('Indique inicio y fin, o ninguno');
    }
    return this.govern(user, b.reason, async (c) => {
      const v = await c.query<{ v: number }>(
        `SELECT COALESCE(max(version), 0) + 1 AS v FROM cases.business_calendars WHERE code = $1`, [b.code]);
      const ins = await c.query(
        `INSERT INTO cases.business_calendars (tenant_id, code, version, name, jurisdiction, timezone, status, effective_from, effective_to,
           source_reference, created_by_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, 'DRAFT', $7::date, $8::date, $9, $10) RETURNING *`,
        [user.tenantId, b.code, v.rows[0].v, b.name, b.jurisdiction, b.timezone, b.effectiveFrom, b.effectiveTo ?? null,
          b.sourceReference ?? null, user.userId]);
      const id = ins.rows[0].id;
      for (const h of b.hours) {
        await c.query(
          `INSERT INTO cases.business_calendar_hours (tenant_id, calendar_id, iso_dow, start_time, end_time) VALUES ($1, $2, $3, $4::time, $5::time)`,
          [user.tenantId, id, h.isoDow, h.start, h.end]);
      }
      for (const e of b.exceptions) {
        await c.query(
          `INSERT INTO cases.business_calendar_exceptions (tenant_id, calendar_id, exception_date, kind, start_time, end_time, description)
           VALUES ($1, $2, $3::date, $4, $5::time, $6::time, $7)`,
          [user.tenantId, id, e.date, e.kind, e.start ?? null, e.end ?? null, e.description]);
      }
      return ins.rows[0];
    });
  }

  /** Aprueba (cuatro ojos) y cierra la vigencia del calendario anterior de la misma jurisdicción. */
  approveCalendar(user: AuthUser, id: string, b: z.infer<typeof approveSchema>) {
    return this.govern(user, b.reason, async (c) => {
      const cur = await c.query<{ jurisdiction: string; effective_from: string; status: string }>(
        `SELECT jurisdiction, effective_from::text, status FROM cases.business_calendars WHERE id = $1 FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new NotFoundException('Calendario no encontrado');
      if (cur.rows[0].status !== 'DRAFT') throw new ConflictException(`El calendario está ${cur.rows[0].status}`);
      await c.query(
        `UPDATE cases.business_calendars SET effective_to = $2::date
          WHERE jurisdiction = $1 AND id <> $3 AND status IN ('APPROVED', 'SYNTHETIC') AND effective_to IS NULL AND effective_from < $2::date`,
        [cur.rows[0].jurisdiction, cur.rows[0].effective_from, id]);
      const res = await c.query(
        `UPDATE cases.business_calendars SET status = 'APPROVED', approved_by_user_id = $2, approval_reference = $3 WHERE id = $1 RETURNING *`,
        [id, user.userId, b.approvalReference]);
      return res.rows[0];
    });
  }

  retireCalendar(user: AuthUser, id: string, why: string) {
    return this.govern(user, why, async (c) => {
      const res = await c.query(`UPDATE cases.business_calendars SET status = 'RETIRED' WHERE id = $1 AND status <> 'RETIRED' RETURNING *`, [id]);
      if (!res.rows[0]) throw new NotFoundException('Calendario no encontrado o ya retirado');
      return res.rows[0];
    });
  }

  listPolicies(user: AuthUser, includeRetired: boolean) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const rows = await c.query(
        `SELECT p.id, p.policy_key, p.version, p.status, p.name, p.jurisdiction, p.pqrs_type, p.category_id, p.priority, p.product_code,
                p.responsible_process, p.first_response_minutes, p.resolution_minutes, p.warning_threshold_pct, p.calendar_code,
                p.pause_on_statuses, p.unassigned_alert_minutes, p.legal_reference, p.legacy_legal_reference_unverified, p.contract_ref,
                p.effective_from, p.effective_to, p.is_active, p.created_by_user_id, p.approved_by_user_id, p.approval_reference,
                p.approved_at, p.retired_at,
                COALESCE((SELECT json_agg(json_build_object('level', e.escalation_level, 'triggerPct', e.trigger_pct_elapsed,
                          'targetUserId', e.target_user_id, 'targetTeamId', e.target_team_id) ORDER BY e.escalation_level)
                            FROM cases.escalation_policies e WHERE e.sla_policy_id = p.id AND e.is_active), '[]'::json) AS escalations
           FROM cases.sla_policies p
          WHERE $1 OR p.status <> 'RETIRED'
          ORDER BY p.jurisdiction, p.name, p.version DESC`, [includeRetired]);
      return { items: rows.rows };
    });
  }

  proposePolicy(user: AuthUser, b: z.infer<typeof policySchema>) {
    return this.govern(user, b.reason, async (c) => {
      let version = 1;
      if (b.policyKey) {
        const prev = await c.query<{ v: number }>(`SELECT max(version) AS v FROM cases.sla_policies WHERE policy_key = $1`, [b.policyKey]);
        if (!prev.rows[0]?.v) throw new NotFoundException('Política a versionar no encontrada');
        version = Number(prev.rows[0].v) + 1;
      }
      const ins = await c.query(
        `INSERT INTO cases.sla_policies (tenant_id, policy_key, version, status, name, jurisdiction, pqrs_type, category_id, priority,
           product_code, responsible_process, first_response_minutes, resolution_minutes, warning_threshold_pct, calendar_code,
           pause_on_statuses, unassigned_alert_minutes, legal_reference, contract_ref, effective_from, created_by_user_id, is_active)
         VALUES ($1, COALESCE($2::uuid, gen_random_uuid()), $3, 'DRAFT', $4, $5, $6::cases.pqrs_type, $7, $8::cases.priority_level,
           $9, $10, $11, $12, $13, $14, $15::cases.case_status[], $16, $17, $18, COALESCE($19::timestamptz, now()), $20, false)
         RETURNING *`,
        [user.tenantId, b.policyKey ?? null, version, b.name, b.jurisdiction, b.pqrsType ?? null, b.categoryId ?? null, b.priority ?? null,
          b.productCode ?? null, b.responsibleProcess ?? null, b.firstResponseMinutes, b.resolutionMinutes, b.warningThresholdPct,
          b.calendarCode ?? null, b.pauseOnStatuses, b.unassignedAlertMinutes ?? null, b.legalReference ?? null, b.contractRef ?? null,
          b.effectiveFrom ?? null, user.userId]);
      for (const e of b.escalations) {
        await c.query(
          `INSERT INTO cases.escalation_policies (tenant_id, name, sla_policy_id, escalation_level, trigger_pct_elapsed, target_team_id, target_user_id,
             notification_channels)
           VALUES ($1, $2, $3, $4, $5, $6, $7, ARRAY['IN_APP'])`,
          [user.tenantId, `${b.name} — nivel ${e.level}`, ins.rows[0].id, e.level, e.triggerPct, e.targetTeamId ?? null, e.targetUserId ?? null]);
      }
      return ins.rows[0];
    });
  }

  /** Aprueba (cuatro ojos) y cierra la vigencia de la versión anterior de la misma política. */
  approvePolicy(user: AuthUser, id: string, b: z.infer<typeof approveSchema>) {
    return this.govern(user, b.reason, async (c) => {
      const res = await c.query<{ policy_key: string; effective_from: string }>(
        `UPDATE cases.sla_policies SET status = 'APPROVED', approved_by_user_id = $2, approval_reference = $3
          WHERE id = $1 AND status = 'DRAFT' RETURNING *`, [id, user.userId, b.approvalReference]);
      if (!res.rows[0]) throw new NotFoundException('Borrador de política no encontrado');
      await c.query(
        `UPDATE cases.sla_policies SET effective_to = $2
          WHERE policy_key = $1 AND id <> $3 AND status IN ('APPROVED', 'SYNTHETIC_PENDING_LEGAL') AND effective_to IS NULL AND effective_from < $2`,
        [res.rows[0].policy_key, res.rows[0].effective_from, id]);
      return res.rows[0];
    });
  }

  retirePolicy(user: AuthUser, id: string, why: string) {
    return this.govern(user, why, async (c) => {
      const res = await c.query(`UPDATE cases.sla_policies SET status = 'RETIRED' WHERE id = $1 AND status <> 'RETIRED' RETURNING *`, [id]);
      if (!res.rows[0]) throw new NotFoundException('Política no encontrada o ya retirada');
      return res.rows[0];
    });
  }

  simulate(user: AuthUser, b: z.infer<typeof simulateSchema>) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      try {
        const cal = await c.query(`SELECT id, code, version, status, timezone FROM cases.business_calendars WHERE id = $1`, [b.calendarId]);
        if (!cal.rows[0]) throw new NotFoundException('Calendario no encontrado');
        const out: Record<string, unknown> = { calendar: cal.rows[0], start: b.start };
        if (b.businessMinutes !== undefined) {
          const r = await c.query<{ due: Date }>(`SELECT cases.business_add_minutes($1, $2::timestamptz, $3) AS due`, [b.calendarId, b.start, b.businessMinutes]);
          out.businessMinutes = b.businessMinutes;
          out.dueAt = r.rows[0].due;
        }
        if (b.end !== undefined) {
          const r = await c.query<{ m: string }>(`SELECT cases.business_minutes_between($1, $2::timestamptz, $3::timestamptz)::text AS m`, [b.calendarId, b.start, b.end]);
          out.end = b.end;
          out.businessMinutesBetween = Number(r.rows[0].m);
        }
        return out;
      } catch (err) {
        return asConflict(err);
      }
    });
  }
}

@ApiTags('PQRS — calendarios hábiles y políticas SLA')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1/sla')
export class SlaController {
  constructor(@Inject(SlaService) private readonly service: SlaService) {}

  @Get('calendars')
  @RequirePermissions(PERMISSIONS.SLA_MANAGE, PERMISSIONS.WORK_ITEMS_DECIDE)
  calendars(@CurrentUser() user: AuthUser) {
    return this.service.listCalendars(user);
  }

  @Get('calendars/:id')
  @RequirePermissions(PERMISSIONS.SLA_MANAGE, PERMISSIONS.WORK_ITEMS_DECIDE)
  calendar(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    assertUuid(id, 'Calendario');
    return this.service.getCalendar(user, id);
  }

  @Post('calendars')
  @RequirePermissions(PERMISSIONS.SLA_MANAGE)
  @RequireMfa()
  @ApiOperation({ summary: 'Propone un calendario (borrador, versión nueva si el código existe). No aplica hasta que otra persona lo apruebe' })
  proposeCalendar(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.service.proposeCalendar(user, parse(calendarSchema, body));
  }

  @Post('calendars/:id/approve')
  @RequirePermissions(PERMISSIONS.SLA_MANAGE)
  @RequireMfa()
  @ApiOperation({ summary: 'Aprueba un calendario con la referencia de la decisión (cuatro ojos)' })
  approveCalendar(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    assertUuid(id, 'Calendario');
    return this.service.approveCalendar(user, id, parse(approveSchema, body));
  }

  @Post('calendars/:id/retire')
  @RequirePermissions(PERMISSIONS.SLA_MANAGE)
  @RequireMfa()
  retireCalendar(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    assertUuid(id, 'Calendario');
    return this.service.retireCalendar(user, id, parse(reasonOnly, body).reason);
  }

  @Get('policies')
  @RequirePermissions(PERMISSIONS.SLA_MANAGE, PERMISSIONS.WORK_ITEMS_DECIDE)
  policies(@CurrentUser() user: AuthUser, @Query('includeRetired') includeRetired?: string) {
    return this.service.listPolicies(user, includeRetired === 'true');
  }

  @Post('policies')
  @RequirePermissions(PERMISSIONS.SLA_MANAGE)
  @RequireMfa()
  @ApiOperation({ summary: 'Propone una política SLA (o una versión nueva con policyKey). Minutos hábiles; sin plazos por defecto' })
  proposePolicy(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.service.proposePolicy(user, parse(policySchema, body));
  }

  @Post('policies/:id/approve')
  @RequirePermissions(PERMISSIONS.SLA_MANAGE)
  @RequireMfa()
  @ApiOperation({ summary: 'Aprueba un borrador de política (cuatro ojos) y cierra la vigencia de la versión anterior' })
  approvePolicy(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    assertUuid(id, 'Política');
    return this.service.approvePolicy(user, id, parse(approveSchema, body));
  }

  @Post('policies/:id/retire')
  @RequirePermissions(PERMISSIONS.SLA_MANAGE)
  @RequireMfa()
  retirePolicy(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    assertUuid(id, 'Política');
    return this.service.retirePolicy(user, id, parse(reasonOnly, body).reason);
  }

  @Post('simulate')
  @RequirePermissions(PERMISSIONS.SLA_MANAGE, PERMISSIONS.WORK_ITEMS_DECIDE)
  @ApiOperation({ summary: 'Calcula un vencimiento o los minutos hábiles entre dos instantes con un calendario (solo lectura)' })
  simulate(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.service.simulate(user, parse(simulateSchema, body));
  }
}

@Module({
  controllers: [SlaController],
  providers: [SlaService],
})
export class SlaModule {}
