import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  Injectable,
  Logger,
  Module,
  NotFoundException,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { AuthUser, CurrentUser, RequireMfa } from '../../auth/auth.types';
import { findSodConflict } from '../../auth/mfa-policy';
import { assertNoPermissionConflict, loadRoles } from './role-permissions';
import { hasPermission, PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { DatabaseService } from '../../database/database.service';
import { enqueueDomainEvent } from '../../messaging/domain-events';
import { RealtimeGateway } from '../../realtime/realtime.gateway';

/**
 * Acceso de emergencia (break-glass) — Blueprint §3.2 y Manual M02 (Fase 1).
 * Política aprobada el 2026-12-02:
 *  - lo solicita un miembro con sesión verificada por MFA, con motivo (≥ 20 caracteres);
 *  - lo aprueba OTRA persona con permiso iam.break_glass.approve y sesión con MFA;
 *  - un solo rol por solicitud, 60 min por defecto, máximo 4 h, vence solo;
 *  - la solicitud pendiente caduca a los 60 min;
 *  - cada acción hecha con el acceso queda auditada (ver JwtAuthGuard);
 *  - siempre dentro de la organización (RLS): no hay acceso entre organizaciones.
 */
export const BREAK_GLASS_MAX_MINUTES = 240;
export const BREAK_GLASS_DEFAULT_MINUTES = 60;

const requestSchema = z.object({
  roleId: z.string().uuid('Rol inválido'),
  reason: z.string().trim().min(20, 'Describe el motivo de la emergencia (mínimo 20 caracteres)').max(1000),
  durationMinutes: z.number().int().min(5).max(BREAK_GLASS_MAX_MINUTES).default(BREAK_GLASS_DEFAULT_MINUTES),
});

const decisionSchema = z.object({
  decisionReason: z.string().trim().min(10, 'Indica el motivo de la decisión (mínimo 10 caracteres)').max(1000),
});

const revokeSchema = z.object({
  reason: z.string().trim().min(10, 'Indica el motivo de la revocación (mínimo 10 caracteres)').max(1000),
});

function parse<S extends z.ZodTypeAny>(schema: S, body: unknown): z.infer<S> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
  return parsed.data;
}

interface RequestRow {
  id: string;
  requester_user_id: string;
  role_id: string;
  role_code: string;
  reason: string;
  duration_minutes: number;
  status: string;
  request_expires_at: string;
  approver_user_id: string | null;
  decision_reason: string | null;
  decided_at: string | null;
  assignment_id: string | null;
  access_expires_at: string | null;
  revoked_at: string | null;
  revoke_reason: string | null;
  created_at: string;
}

const SELECT_REQUEST = `
  SELECT b.id, b.requester_user_id, b.role_id, r.code AS role_code, b.reason, b.duration_minutes, b.status,
         b.request_expires_at, b.approver_user_id, b.decision_reason, b.decided_at, b.assignment_id,
         b.access_expires_at, b.revoked_at, b.revoke_reason, b.created_at
    FROM iam.break_glass_requests b
    JOIN iam.roles r ON r.tenant_id = b.tenant_id AND r.id = b.role_id`;

@Injectable()
export class BreakGlassService {
  private readonly logger = new Logger(BreakGlassService.name);

  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(RealtimeGateway) private readonly realtime: RealtimeGateway,
  ) {}

  async request(user: AuthUser, body: z.infer<typeof requestSchema>) {
    const created = await this.tx(user, async (client) => {
      await this.expireStale(client);
      const role = await client.query<{ code: string }>(`SELECT code FROM iam.roles WHERE id = $1`, [body.roleId]);
      if (!role.rows[0]) throw new NotFoundException('El rol no existe en esta organización');
      if (user.roles.includes(role.rows[0].code)) {
        throw new ConflictException({ message: 'Ya tienes ese rol; no se requiere acceso de emergencia.', code: 'BREAK_GLASS_ROLE_HELD' });
      }
      const pending = await client.query(
        `SELECT 1 FROM iam.break_glass_requests
          WHERE requester_user_id = $1 AND role_id = $2 AND status IN ('PENDING', 'APPROVED')`,
        [user.userId, body.roleId],
      );
      if (pending.rows[0]) {
        throw new ConflictException({ message: 'Ya existe una solicitud abierta para ese rol.', code: 'BREAK_GLASS_DUPLICATE' });
      }
      const ins = await client.query<{ id: string }>(
        `INSERT INTO iam.break_glass_requests (tenant_id, requester_user_id, role_id, reason, duration_minutes, correlation_id)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [user.tenantId, user.userId, body.roleId, body.reason, body.durationMinutes, user.correlationId],
      );
      const id = ins.rows[0].id;
      await this.audit(client, user, 'BREAK_GLASS_REQUESTED', id, body.reason, {
        roleCode: role.rows[0].code,
        durationMinutes: body.durationMinutes,
      });
      return this.getRow(client, id);
    });
    await this.alert(user, 'BREAK_GLASS_REQUESTED', created);
    return created;
  }

  async list(user: AuthUser) {
    return this.tx(user, async (client) => {
      await this.expireStale(client);
      const canApprove = hasPermission(user, PERMISSIONS.BREAK_GLASS_APPROVE);
      const res = await client.query<RequestRow>(
        `${SELECT_REQUEST} ${canApprove ? '' : 'WHERE b.requester_user_id = $1'} ORDER BY b.created_at DESC LIMIT 100`,
        canApprove ? [] : [user.userId],
      );
      return { items: res.rows };
    });
  }

  async approve(user: AuthUser, id: string, decisionReason: string) {
    this.assertNotActingUnderBreakGlass(user);
    const approved = await this.tx(user, async (client) => {
      await this.expireStale(client);
      const row = await this.lockRow(client, id);
      if (row.status !== 'PENDING') {
        throw new ConflictException({ message: `La solicitud está en estado ${row.status}.`, code: 'BREAK_GLASS_NOT_PENDING' });
      }
      if (row.requester_user_id === user.userId) {
        throw new ForbiddenException({ message: 'Nadie puede aprobar su propio acceso de emergencia.', code: 'BREAK_GLASS_SELF_APPROVAL' });
      }
      // La combinación resultante tampoco puede violar la segregación de funciones
      const current = await client.query<{ role_id: string; code: string }>(
        `SELECT r.id AS role_id, r.code FROM iam.user_role_assignments ura JOIN iam.roles r ON r.tenant_id = ura.tenant_id AND r.id = ura.role_id
          WHERE ura.user_id = $1 AND ura.valid_from <= now() AND (ura.valid_to IS NULL OR ura.valid_to > now())`,
        [row.requester_user_id],
      );
      const conflict = findSodConflict([...current.rows.map((c) => c.code), row.role_code]);
      if (conflict) {
        throw new ConflictException({ message: `El acceso violaría la segregación de funciones: ${conflict}`, code: 'SOD_CONFLICT' });
      }
      // Con un rol por persona (D-4) la segregación también se valida sobre los permisos combinados
      const combined = await loadRoles(client, [...current.rows.map((c) => c.role_id), row.role_id]);
      assertNoPermissionConflict(combined.flatMap((r) => r.permissionCodes), 'El acceso de emergencia');

      const assignment = await client.query<{ id: string; valid_to: string }>(
        `INSERT INTO iam.user_role_assignments
           (tenant_id, user_id, role_id, granted_by, valid_from, valid_to, is_break_glass, break_glass_reason, scope_attributes)
         VALUES ($1, $2, $3, $4, now(), now() + make_interval(mins => $5), true, $6, jsonb_build_object('breakGlassRequestId', $7::text))
         RETURNING id, valid_to`,
        [user.tenantId, row.requester_user_id, row.role_id, user.userId, row.duration_minutes, row.reason, id],
      );
      await client.query(
        `UPDATE iam.break_glass_requests
            SET status = 'APPROVED', approver_user_id = $2, decision_reason = $3, decided_at = now(),
                assignment_id = $4, access_expires_at = $5, updated_at = now()
          WHERE id = $1`,
        [id, user.userId, decisionReason, assignment.rows[0].id, assignment.rows[0].valid_to],
      );
      // El solicitante vuelve a ingresar (con MFA) para obtener el rol en una sesión nueva y acotada
      await client.query(
        `UPDATE iam.sessions SET revoked_at = now(), revoke_reason = 'BREAK_GLASS_GRANTED'
          WHERE user_id = $1 AND revoked_at IS NULL`,
        [row.requester_user_id],
      );
      await this.audit(client, user, 'BREAK_GLASS_APPROVED', id, decisionReason, {
        requesterUserId: row.requester_user_id,
        roleCode: row.role_code,
        accessExpiresAt: assignment.rows[0].valid_to,
        assignmentId: assignment.rows[0].id,
      });
      return this.getRow(client, id);
    });
    await this.afterRevocation(user.tenantId, approved.requester_user_id, 'BREAK_GLASS_GRANTED');
    await this.alert(user, 'BREAK_GLASS_APPROVED', approved);
    return approved;
  }

  async reject(user: AuthUser, id: string, decisionReason: string) {
    this.assertNotActingUnderBreakGlass(user);
    const rejected = await this.tx(user, async (client) => {
      await this.expireStale(client);
      const row = await this.lockRow(client, id);
      if (row.status !== 'PENDING') {
        throw new ConflictException({ message: `La solicitud está en estado ${row.status}.`, code: 'BREAK_GLASS_NOT_PENDING' });
      }
      if (row.requester_user_id === user.userId) {
        throw new ForbiddenException({ message: 'Nadie puede decidir su propia solicitud.', code: 'BREAK_GLASS_SELF_APPROVAL' });
      }
      await client.query(
        `UPDATE iam.break_glass_requests
            SET status = 'REJECTED', approver_user_id = $2, decision_reason = $3, decided_at = now(), updated_at = now()
          WHERE id = $1`,
        [id, user.userId, decisionReason],
      );
      await this.audit(client, user, 'BREAK_GLASS_REJECTED', id, decisionReason, { requesterUserId: row.requester_user_id, roleCode: row.role_code });
      return this.getRow(client, id);
    });
    await this.alert(user, 'BREAK_GLASS_REJECTED', rejected);
    return rejected;
  }

  /** Termina un acceso aprobado antes de su vencimiento (aprobador/seguridad o el propio solicitante). */
  async revoke(user: AuthUser, id: string, reason: string) {
    const revoked = await this.tx(user, async (client) => {
      await this.expireStale(client);
      const row = await this.lockRow(client, id);
      const isOwner = row.requester_user_id === user.userId;
      if (!isOwner && !hasPermission(user, PERMISSIONS.BREAK_GLASS_APPROVE)) {
        throw new ForbiddenException('No tienes permiso para revocar este acceso de emergencia');
      }
      if (!isOwner) this.assertNotActingUnderBreakGlass(user);
      if (row.status !== 'APPROVED') {
        throw new ConflictException({ message: `La solicitud está en estado ${row.status}.`, code: 'BREAK_GLASS_NOT_ACTIVE' });
      }
      await client.query(
        `UPDATE iam.user_role_assignments
            SET valid_to = GREATEST(now(), valid_from + interval '1 millisecond')
          WHERE id = $1 AND is_break_glass = true`,
        [row.assignment_id],
      );
      await client.query(
        `UPDATE iam.break_glass_requests
            SET status = 'REVOKED', revoked_at = now(), revoked_by = $2, revoke_reason = $3, updated_at = now()
          WHERE id = $1`,
        [id, user.userId, reason],
      );
      await client.query(
        `UPDATE iam.sessions SET revoked_at = now(), revoke_reason = 'BREAK_GLASS_REVOKED'
          WHERE user_id = $1 AND revoked_at IS NULL`,
        [row.requester_user_id],
      );
      await this.audit(client, user, 'BREAK_GLASS_REVOKED', id, reason, { requesterUserId: row.requester_user_id, roleCode: row.role_code });
      return this.getRow(client, id);
    });
    await this.afterRevocation(user.tenantId, revoked.requester_user_id, 'BREAK_GLASS_REVOKED');
    await this.alert(user, 'BREAK_GLASS_REVOKED', revoked);
    return revoked;
  }

  // ----------------------------------------------------------------------

  /** Un acceso de emergencia no sirve para aprobar ni revocar otros accesos de emergencia. */
  private assertNotActingUnderBreakGlass(user: AuthUser): void {
    if (user.breakGlassRequestIds && user.breakGlassRequestIds.length > 0) {
      throw new ForbiddenException({
        message: 'Una sesión de emergencia no puede decidir accesos de emergencia.',
        code: 'BREAK_GLASS_CHAINING',
      });
    }
  }

  private async expireStale(client: PoolClient): Promise<void> {
    await client.query(
      `UPDATE iam.break_glass_requests SET status = 'EXPIRED', updated_at = now()
        WHERE (status = 'PENDING' AND request_expires_at <= now())
           OR (status = 'APPROVED' AND access_expires_at <= now())`,
    );
  }

  private async lockRow(client: PoolClient, id: string): Promise<RequestRow> {
    const res = await client.query<RequestRow>(`${SELECT_REQUEST} WHERE b.id = $1 FOR UPDATE OF b`, [id]);
    if (!res.rows[0]) throw new NotFoundException('Solicitud de acceso de emergencia no encontrada');
    return res.rows[0];
  }

  private async getRow(client: PoolClient, id: string): Promise<RequestRow> {
    const res = await client.query<RequestRow>(`${SELECT_REQUEST} WHERE b.id = $1`, [id]);
    return res.rows[0];
  }

  private async afterRevocation(tenantId: string, userId: string, reason: string): Promise<void> {
    this.db.clearSessionCache();
    await this.realtime.disconnectUser(tenantId, userId, reason);
  }

  private async alert(user: AuthUser, type: string, row: RequestRow): Promise<void> {
    // Alerta en tiempo real para administración/seguridad/auditoría y log estructurado sin PII.
    // La notificación fuera de la plataforma depende de M25 (Fase 2).
    this.logger.warn(
      JSON.stringify({
        event: type,
        tenantId: user.tenantId,
        actorId: user.userId,
        requestId: row.id,
        requesterUserId: row.requester_user_id,
        roleCode: row.role_code,
        status: row.status,
        correlationId: user.correlationId,
      }),
    );
    await this.realtime.emitSecurityAlert(user.tenantId, {
      type,
      requestId: row.id,
      requesterUserId: row.requester_user_id,
      roleCode: row.role_code,
      status: row.status,
      accessExpiresAt: row.access_expires_at,
      actorId: user.userId,
      correlationId: user.correlationId,
    });
  }

  private async audit(client: PoolClient, user: AuthUser, action: string, requestId: string, reason: string, after: Record<string, unknown>) {
    await client.query(
      `INSERT INTO audit.audit_events (
         tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, correlation_id, data_classification
       ) VALUES ($1, 'USER', $2, $3, 'iam.break_glass_requests', $4, $5::jsonb, $6, $7, 'RESTRICTED')`,
      [user.tenantId, user.userId, action, requestId, JSON.stringify(after), reason, user.correlationId],
    );
    // M25: la alerta queda persistida (Outbox → notificación IN_APP) aunque nadie esté conectado
    await enqueueDomainEvent(client, user.tenantId, 'SecurityAlertRaised', requestId, {
      alertType: action,
      requestId,
      requesterUserId: typeof after.requesterUserId === 'string' ? after.requesterUserId : user.userId,
      roleCode: typeof after.roleCode === 'string' ? after.roleCode : null,
      actorId: user.userId,
    });
  }

  private tx<T>(user: AuthUser, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.db.withTenantTx({ tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId }, fn);
  }
}

@ApiTags('Admin — Acceso de emergencia (break-glass)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1/admin/break-glass')
export class BreakGlassController {
  constructor(@Inject(BreakGlassService) private readonly service: BreakGlassService) {}

  @Post('requests')
  @RequireMfa()
  @ApiOperation({ summary: 'Solicita un rol temporal de emergencia (motivo obligatorio, máx. 4 h)' })
  request(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.service.request(user, parse(requestSchema, body));
  }

  @Get('requests')
  @ApiOperation({ summary: 'Lista solicitudes: todas para aprobadores; las propias para el resto' })
  list(@CurrentUser() user: AuthUser) {
    return this.service.list(user);
  }

  @Post('requests/:id/approve')
  @RequirePermissions(PERMISSIONS.BREAK_GLASS_APPROVE)
  @RequireMfa()
  @ApiOperation({ summary: 'Aprueba una solicitud (otra persona, con MFA); crea la asignación temporal' })
  approve(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.service.approve(user, id, parse(decisionSchema, body).decisionReason);
  }

  @Post('requests/:id/reject')
  @RequirePermissions(PERMISSIONS.BREAK_GLASS_APPROVE)
  @RequireMfa()
  @ApiOperation({ summary: 'Rechaza una solicitud pendiente' })
  reject(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.service.reject(user, id, parse(decisionSchema, body).decisionReason);
  }

  @Post('requests/:id/revoke')
  @RequireMfa()
  @ApiOperation({ summary: 'Termina un acceso de emergencia vigente (aprobador o el propio solicitante)' })
  revoke(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.service.revoke(user, id, parse(revokeSchema, body).reason);
  }
}

@Module({
  controllers: [BreakGlassController],
  providers: [BreakGlassService],
})
export class BreakGlassModule {}
