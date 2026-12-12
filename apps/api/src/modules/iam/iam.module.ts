import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  Injectable,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { AuthUser, CurrentUser, RequireMfa, RequireRoles } from '../../auth/auth.types';
import { MfaService } from '../../auth/mfa.service';
import { PasswordService } from '../../auth/password.service';
import { PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { DatabaseService } from '../../database/database.service';
import { enqueueDomainEvent } from '../../messaging/domain-events';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { PoolClient } from 'pg';
import { assertNoPermissionConflict, defaultPermissionsFor, loadRoles, permissionCodesFor } from './role-permissions';

const createUserSchema = z.object({
  email: z.string().email('Correo electrónico inválido'),
  fullName: z.string().min(2, 'Nombre completo requerido'),
  employeeCode: z.string().min(2).optional(),
  jobTitle: z.string().min(2).optional(),
  // Obsoleto (Fase 1): el MFA ya no es una casilla del administrador; lo activa el usuario enrolando un factor.
  mfaEnabled: z.boolean().optional(),
  /** D-4: una persona tiene un solo rol. Se acepta arreglo por compatibilidad; más de un rol → 409. */
  roleIds: z.array(z.string().uuid()).default([]),
});

const resetPasswordSchema = z.object({
  reason: z.string().trim().min(10, 'Indica el motivo (mínimo 10 caracteres)').max(500),
});

const assignRolesSchema = z.object({
  roleIds: z.array(z.string().uuid()),
});

const updateStatusSchema = z.object({
  membershipStatus: z.enum(['INVITED', 'ACTIVE', 'SUSPENDED', 'REVOKED']),
});

const createRoleSchema = z.object({
  code: z
    .string()
    .min(2)
    .max(60)
    .regex(/^[A-Z0-9_]+$/, 'El código debe usar MAYÚSCULAS, números y guión bajo (ej. QA_SUPERVISOR)'),
  name: z.string().min(2).max(100),
  description: z.string().max(300).optional(),
  permissionIds: z.array(z.string().uuid()).default([]),
});

const setRolePermissionsSchema = z.object({
  permissionIds: z.array(z.string().uuid()),
});

const resetMfaSchema = z.object({
  reason: z.string().trim().min(10, 'Indica el motivo del restablecimiento (mínimo 10 caracteres)').max(500),
});

@Injectable()
export class IamService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(MfaService) private readonly mfa: MfaService,
    @Inject(RealtimeGateway) private readonly realtime: RealtimeGateway,
    @Inject(PasswordService) private readonly passwords: PasswordService,
  ) {}

  /**
   * D-4: una persona tiene UN solo rol permanente (el acceso de emergencia es la única excepción).
   * Devuelve la lista normalizada (sin duplicados) y valida que el rol exista y no reúna
   * permisos incompatibles (Blueprint §3.3).
   */
  private async assertAssignableRole(client: PoolClient, roleIds: string[]): Promise<string[]> {
    const unique = Array.from(new Set(roleIds));
    if (unique.length > 1) {
      throw new ConflictException({
        message: 'Cada persona puede tener un solo rol. Si necesita capacidades combinadas, cree un rol nuevo con esos permisos.',
        code: 'SINGLE_ROLE_ONLY',
      });
    }
    if (unique.length === 0) return unique;
    const roles = await loadRoles(client, unique);
    if (roles.length !== unique.length) throw new NotFoundException('El rol no existe en esta organización');
    assertNoPermissionConflict(roles[0].permissionCodes, `Rol ${roles[0].code}`);
    return unique;
  }

  /** Tras revocar sesiones en la BD: invalida el caché y corta el tiempo real del usuario. */
  private async afterUserSessionsRevoked(tenantId: string, userIds: string[], reason: string): Promise<void> {
    this.db.clearSessionCache();
    for (const id of userIds) await this.realtime.disconnectUser(tenantId, id, reason);
  }

  async listUsers(user: AuthUser, search?: string, limit = 50, offset = 0) {
    const safeLimit = Math.min(Math.max(limit, 1), 100);
    const safeOffset = Math.max(offset, 0);

    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const params: unknown[] = [];
        let whereSql = '';
        if (search?.trim()) {
          params.push(`%${search.trim()}%`);
          whereSql = `WHERE u.full_name ILIKE $1 OR u.email::text ILIKE $1 OR COALESCE(m.employee_code, '') ILIKE $1 OR COALESCE(m.job_title, '') ILIKE $1`;
        }

        const totalRes = await client.query<{ total: string }>(
          `SELECT count(*) AS total
           FROM iam.user_tenant_memberships m
           JOIN iam.users u ON u.id = m.user_id
           ${whereSql}`,
          params,
        );

        params.push(safeLimit, safeOffset);
        const rowsRes = await client.query(
          `SELECT
             u.id, u.email::text AS email, u.full_name, u.locale, u.timezone,
             EXISTS (SELECT 1 FROM iam.mfa_factors f WHERE f.user_id = u.id AND f.status = 'ACTIVE') AS mfa_enabled,
             u.is_active, u.last_login_at,
             m.membership_status, m.employee_code, m.job_title, m.joined_at,
             COALESCE(
               json_agg(
                 DISTINCT jsonb_build_object('id', r.id, 'code', r.code, 'name', r.name, 'breakGlass', ura.is_break_glass)
               ) FILTER (WHERE r.id IS NOT NULL),
               '[]'::json
             ) AS roles
           FROM iam.user_tenant_memberships m
           JOIN iam.users u ON u.id = m.user_id
           LEFT JOIN iam.user_role_assignments ura ON ura.tenant_id = m.tenant_id AND ura.user_id = m.user_id
                 AND ura.valid_from <= now() AND (ura.valid_to IS NULL OR ura.valid_to > now())
           LEFT JOIN iam.roles r ON r.tenant_id = ura.tenant_id AND r.id = ura.role_id
           ${whereSql}
           GROUP BY u.id, u.email, u.full_name, u.locale, u.timezone, u.is_active, u.last_login_at,
                    m.tenant_id, m.id, m.membership_status, m.employee_code, m.job_title, m.joined_at
           ORDER BY m.joined_at DESC, u.full_name ASC
           LIMIT $${params.length - 1} OFFSET $${params.length}`,
          params,
        );

        const pw = await this.passwords.statusByUser(user.tenantId);
        return {
          items: rowsRes.rows.map((r: { id: string }) => {
            const s = pw.get(r.id);
            return {
              ...r,
              has_password: s?.has_password ?? true,
              password_changed_at: s?.password_changed_at ?? null,
              pending_password: s?.pending_purpose
                ? { purpose: s.pending_purpose, expiresAt: s.pending_expires_at, delivery: s.pending_delivery, deliveryStatus: s.pending_delivery_status }
                : null,
            };
          }),
          total: Number(totalRes.rows[0]?.total ?? 0),
          limit: safeLimit,
          offset: safeOffset,
        };
      },
    );
  }

  async createUser(user: AuthUser, body: z.infer<typeof createUserSchema>) {
    const created = await this.createMembership(user, body);
    if (created.linkedExistingIdentity) return created;
    // La persona elige su contraseña con un enlace de un solo uso (F13-21). Se emite tras confirmar el alta.
    const activation = await this.passwords.issueByAdmin(user, { userId: created.id, email: created.email, fullName: created.fullName }, 'ACTIVATION');
    return { ...created, activation };
  }

  /** Restablece la contraseña de otra persona: la anula, cierra sus sesiones y emite un enlace nuevo. */
  async resetUserPassword(user: AuthUser, targetUserId: string, reason: string) {
    const target = await this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => (await client.query<{ id: string; email: string; full_name: string }>(
        `SELECT u.id, u.email::text AS email, u.full_name FROM iam.user_tenant_memberships m JOIN iam.users u ON u.id = m.user_id
          WHERE m.user_id = $1`, [targetUserId])).rows[0],
    );
    if (!target) throw new NotFoundException(`Usuario ${targetUserId} no pertenece a este tenant`);
    const result = await this.passwords.issueByAdmin(user, { userId: target.id, email: target.email, fullName: target.full_name }, 'ADMIN_RESET', reason);
    await this.realtime.emitSecurityAlert(user.tenantId, { type: 'PASSWORD_RESET_BY_ADMIN', targetUserId, actorId: user.userId });
    return { userId: targetUserId, ...result };
  }

  private async createMembership(user: AuthUser, body: z.infer<typeof createUserSchema>) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const roleIds = await this.assertAssignableRole(client, body.roleIds);
        // Verificar si el usuario global ya existe por email
        const existing = await client.query<{ id: string }>(
          `SELECT id FROM iam.users WHERE lower(email::text) = lower($1) LIMIT 1`,
          [body.email.trim()],
        );

        let targetUserId: string;
        let linkedExistingIdentity = false;
        if (existing.rows[0]) {
          // GAP-M02-001: la identidad es global y puede pertenecer a otras organizaciones.
          // Un administrador de tenant NUNCA puede cambiar su contraseña, nombre ni MFA;
          // solo puede vincularla a su propia organización. (Además, el rol de BD ya no tiene UPDATE sobre iam.users.)
          targetUserId = existing.rows[0].id;
          linkedExistingIdentity = true;
        } else {
          const created = await client.query<{ id: string }>(
            `INSERT INTO iam.users (email, full_name, password_hash, locale, timezone, mfa_enabled, is_active)
             VALUES ($1, $2, NULL, 'es-CO', $3, false, true)
             RETURNING id`,
            [body.email.trim(), body.fullName.trim(), user.timezone ?? 'UTC'],
          );
          targetUserId = created.rows[0].id;
        }

        const empCode =
          body.employeeCode?.trim() ||
          `${user.tenantSlug.slice(0, 4).toUpperCase()}-${Date.now().toString().slice(-4)}`;

        await client.query(
          `INSERT INTO iam.user_tenant_memberships (tenant_id, user_id, membership_status, employee_code, job_title)
           VALUES ($1, $2, 'ACTIVE', $3, $4)
           ON CONFLICT (tenant_id, user_id) DO UPDATE SET
             membership_status = 'ACTIVE',
             employee_code = COALESCE(EXCLUDED.employee_code, iam.user_tenant_memberships.employee_code),
             job_title = COALESCE(EXCLUDED.job_title, iam.user_tenant_memberships.job_title),
             deactivated_at = NULL,
             updated_at = now()`,
          [user.tenantId, targetUserId, empCode, body.jobTitle?.trim() ?? 'Operador'],
        );

        if (roleIds.length > 0) {
          // Las asignaciones de emergencia se conservan como evidencia (vencen solas)
          await client.query(
            `DELETE FROM iam.user_role_assignments WHERE tenant_id = $1 AND user_id = $2 AND is_break_glass = false`,
            [user.tenantId, targetUserId],
          );
          for (const roleId of roleIds) {
            await client.query(
              `INSERT INTO iam.user_role_assignments (tenant_id, user_id, role_id, granted_by)
               VALUES ($1, $2, $3, $4)`,
              [user.tenantId, targetUserId, roleId, user.userId],
            );
          }
        }

        await client.query(
          `INSERT INTO audit.audit_events (
             tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, correlation_id
           ) VALUES ($1, 'USER', $2, 'IAM_USER_PROVISIONED', 'iam.user_tenant_memberships', $3, $4::jsonb, 'Alta/provisión de usuario desde consola Admin', $5)`,
          [
            user.tenantId,
            user.userId,
            targetUserId,
            JSON.stringify({ employeeCode: empCode, roleCount: roleIds.length, linkedExistingIdentity }),
            user.correlationId,
          ],
        );

        return {
          id: targetUserId,
          email: body.email.trim(),
          fullName: body.fullName.trim(),
          employeeCode: empCode,
          jobTitle: body.jobTitle?.trim() ?? 'Operador',
          roleIds,
          membershipStatus: 'ACTIVE',
          linkedExistingIdentity,
          note: linkedExistingIdentity
            ? 'El correo ya tenía una identidad registrada: se vinculó a esta organización conservando su contraseña actual.'
            : undefined,
        };
      },
    );
  }

  async setUserRoles(user: AuthUser, targetUserId: string, roleIds: string[]) {
    if (targetUserId === user.userId) {
      // Evita la auto-escalada de privilegios: otro administrador debe cambiar tus roles.
      throw new ForbiddenException({ message: 'No puedes modificar tus propios roles.', code: 'SELF_ROLE_CHANGE' });
    }
    const result = await this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        roleIds = await this.assertAssignableRole(client, roleIds);
        const memb = await client.query(
          `SELECT id FROM iam.user_tenant_memberships WHERE user_id = $1`,
          [targetUserId],
        );
        if (!memb.rows[0]) {
          throw new NotFoundException(`Usuario ${targetUserId} no pertenece a este tenant`);
        }

        await client.query(
          `DELETE FROM iam.user_role_assignments WHERE tenant_id = $1 AND user_id = $2 AND is_break_glass = false`,
          [user.tenantId, targetUserId],
        );

        for (const roleId of roleIds) {
          await client.query(
            `INSERT INTO iam.user_role_assignments (tenant_id, user_id, role_id, granted_by)
             VALUES ($1, $2, $3, $4)`,
            [user.tenantId, targetUserId, roleId, user.userId],
          );
        }

        await client.query(
          `INSERT INTO audit.audit_events (
             tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, correlation_id
           ) VALUES ($1, 'USER', $2, 'IAM_USER_ROLES_UPDATED', 'iam.user_role_assignments', $3, $4::jsonb, 'Actualización de roles de usuario', $5)`,
          [
            user.tenantId,
            user.userId,
            targetUserId,
            JSON.stringify({ roleIds }),
            user.correlationId,
          ],
        );

        // Los nuevos privilegios aplican de inmediato: se cierran las sesiones abiertas del usuario afectado.
        await client.query(
          `UPDATE iam.sessions SET revoked_at = now(), revoke_reason = 'ROLES_CHANGED'
           WHERE user_id = $1 AND revoked_at IS NULL`,
          [targetUserId],
        );

        return { userId: targetUserId, roleIds };
      },
    );
    await this.afterUserSessionsRevoked(user.tenantId, [targetUserId], 'ROLES_CHANGED');
    return result;
  }

  async updateMembershipStatus(
    user: AuthUser,
    targetUserId: string,
    membershipStatus: 'INVITED' | 'ACTIVE' | 'SUSPENDED' | 'REVOKED',
  ) {
    if (targetUserId === user.userId && membershipStatus !== 'ACTIVE') {
      throw new ForbiddenException({ message: 'No puedes suspender ni revocar tu propia membresía.', code: 'SELF_STATUS_CHANGE' });
    }
    const result = await this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const res = await client.query(
          `UPDATE iam.user_tenant_memberships
           SET membership_status = $2,
               deactivated_at = CASE WHEN $2 IN ('SUSPENDED','REVOKED') THEN now() ELSE NULL END,
               updated_at = now()
           WHERE user_id = $1
           RETURNING user_id, membership_status, deactivated_at`,
          [targetUserId, membershipStatus],
        );
        if (!res.rows[0]) {
          throw new NotFoundException(`Membresía de usuario ${targetUserId} no encontrada`);
        }

        await client.query(
          `INSERT INTO audit.audit_events (
             tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, correlation_id
           ) VALUES ($1, 'USER', $2, 'IAM_MEMBERSHIP_STATUS_CHANGED', 'iam.user_tenant_memberships', $3, $4::jsonb, 'Cambio de estado de membresía', $5)`,
          [
            user.tenantId,
            user.userId,
            targetUserId,
            JSON.stringify({ membershipStatus }),
            user.correlationId,
          ],
        );
        return res.rows[0];
      },
    );
    // El trigger de la BD revoca las sesiones; aquí se invalida el caché y se corta el tiempo real.
    if (membershipStatus === 'SUSPENDED' || membershipStatus === 'REVOKED') {
      await this.afterUserSessionsRevoked(user.tenantId, [targetUserId], `MEMBERSHIP_${membershipStatus}`);
    }
    return result;
  }

  /**
   * Restablece el segundo factor de OTRO usuario (pérdida de dispositivo y de códigos).
   * Exige sesión del administrador verificada con MFA, motivo y queda auditado y alertado.
   * El usuario deberá enrolar un factor nuevo en su próximo ingreso.
   */
  async resetUserMfa(user: AuthUser, targetUserId: string, reason: string) {
    if (targetUserId === user.userId) {
      throw new ForbiddenException({
        message: 'No puedes restablecer tu propio segundo factor; usa un código de recuperación o pide a otro administrador.',
        code: 'SELF_MFA_RESET',
      });
    }
    const result = await this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const memb = await client.query(`SELECT 1 FROM iam.user_tenant_memberships WHERE user_id = $1`, [targetUserId]);
        if (!memb.rows[0]) throw new NotFoundException(`Usuario ${targetUserId} no pertenece a este tenant`);
        const revokedFactors = await this.mfa.revokeFactors(client, targetUserId, user.userId, `ADMIN_RESET:${reason}`);
        const sessions = await client.query(
          `UPDATE iam.sessions SET revoked_at = now(), revoke_reason = 'MFA_RESET_BY_ADMIN'
            WHERE user_id = $1 AND revoked_at IS NULL RETURNING id`,
          [targetUserId],
        );
        await client.query(
          `INSERT INTO audit.audit_events (
             tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, correlation_id, data_classification
           ) VALUES ($1, 'USER', $2, 'IAM_USER_MFA_RESET', 'iam.mfa_factors', $3, $4::jsonb, $5, $6, 'RESTRICTED')`,
          [
            user.tenantId,
            user.userId,
            targetUserId,
            JSON.stringify({ revokedFactors, revokedSessions: sessions.rowCount ?? 0 }),
            reason,
            user.correlationId,
          ],
        );
        await enqueueDomainEvent(client, user.tenantId, 'SecurityAlertRaised', targetUserId, {
          alertType: 'MFA_RESET_BY_ADMIN', targetUserId, actorId: user.userId,
        });
        return { userId: targetUserId, revokedFactors, revokedSessions: sessions.rowCount ?? 0 };
      },
    );
    await this.afterUserSessionsRevoked(user.tenantId, [targetUserId], 'MFA_RESET_BY_ADMIN');
    await this.realtime.emitSecurityAlert(user.tenantId, {
      type: 'MFA_RESET_BY_ADMIN',
      targetUserId,
      actorId: user.userId,
      correlationId: user.correlationId,
    });
    return result;
  }

  async listRoles(user: AuthUser) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const res = await client.query(
          `SELECT
             r.id, r.code, r.name, r.description, r.is_system_role, r.created_at,
             COALESCE(array_agg(DISTINCT rp.permission_id) FILTER (WHERE rp.permission_id IS NOT NULL), ARRAY[]::uuid[]) AS permission_ids,
             COALESCE(array_agg(DISTINCT p.code) FILTER (WHERE p.code IS NOT NULL), ARRAY[]::text[]) AS permission_codes,
             (SELECT count(DISTINCT ura.user_id)::int
              FROM iam.user_role_assignments ura
              WHERE ura.tenant_id = r.tenant_id AND ura.role_id = r.id) AS users_count
           FROM iam.roles r
           LEFT JOIN iam.role_permissions rp ON rp.tenant_id = r.tenant_id AND rp.role_id = r.id
           LEFT JOIN iam.permissions p ON p.id = rp.permission_id
           GROUP BY r.tenant_id, r.id, r.code, r.name, r.description, r.is_system_role, r.created_at
           ORDER BY r.is_system_role DESC, r.code ASC
           LIMIT 100`,
        );
        return { items: res.rows };
      },
    );
  }

  async listPermissions(user: AuthUser) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const res = await client.query(
          `SELECT id, code, domain, action, description, is_sensitive
           FROM iam.permissions
           ORDER BY domain ASC, is_sensitive DESC, code ASC`,
        );
        return { items: res.rows };
      },
    );
  }

  async createRole(user: AuthUser, body: z.infer<typeof createRoleSchema>) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        // D-4: con un rol por persona, la segregación depende del contenido del rol
        assertNoPermissionConflict(await permissionCodesFor(client, body.permissionIds), `Rol ${body.code}`);
        const res = await client.query<{ id: string }>(
          `INSERT INTO iam.roles (tenant_id, code, name, description, is_system_role)
           VALUES ($1, $2, $3, $4, false)
           RETURNING *`,
          [user.tenantId, body.code, body.name.trim(), body.description?.trim() ?? null],
        );
        const roleId = res.rows[0].id;

        for (const permId of body.permissionIds) {
          await client.query(
            `INSERT INTO iam.role_permissions (tenant_id, role_id, permission_id)
             VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
            [user.tenantId, roleId, permId],
          );
        }

        await client.query(
          `INSERT INTO audit.audit_events (
             tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, correlation_id
           ) VALUES ($1, 'USER', $2, 'IAM_ROLE_CREATED', 'iam.roles', $3, $4::jsonb, 'Creación de rol RBAC', $5)`,
          [
            user.tenantId,
            user.userId,
            roleId,
            JSON.stringify({ code: body.code, name: body.name, permissionsCount: body.permissionIds.length }),
            user.correlationId,
          ],
        );

        return { ...res.rows[0], permission_ids: body.permissionIds };
      },
    );
  }

  async setRolePermissions(user: AuthUser, roleId: string, permissionIds: string[]) {
    const result = await this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const role = await client.query<{ code: string; is_system_role: boolean }>(
          `SELECT code, is_system_role FROM iam.roles WHERE id = $1`,
          [roleId],
        );
        if (!role.rows[0]) throw new NotFoundException(`Rol ${roleId} no encontrado en este tenant`);
        // Permisos efectivos resultantes = política base (roles de sistema) + los nuevos explícitos
        const explicit = await permissionCodesFor(client, permissionIds);
        assertNoPermissionConflict(
          [...defaultPermissionsFor(role.rows[0].code, role.rows[0].is_system_role), ...explicit],
          `Rol ${role.rows[0].code}`,
        );

        await client.query(
          `DELETE FROM iam.role_permissions WHERE tenant_id = $1 AND role_id = $2`,
          [user.tenantId, roleId],
        );

        for (const permId of permissionIds) {
          await client.query(
            `INSERT INTO iam.role_permissions (tenant_id, role_id, permission_id)
             VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
            [user.tenantId, roleId, permId],
          );
        }

        await client.query(
          `INSERT INTO audit.audit_events (
             tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, correlation_id
           ) VALUES ($1, 'USER', $2, 'IAM_ROLE_PERMISSIONS_UPDATED', 'iam.role_permissions', $3, $4::jsonb, 'Actualización de permisos RBAC del rol', $5)`,
          [
            user.tenantId,
            user.userId,
            roleId,
            JSON.stringify({ roleCode: role.rows[0].code, permissionsCount: permissionIds.length }),
            user.correlationId,
          ],
        );

        // Los permisos viajan en el token: quienes tienen el rol deben volver a ingresar (F1-03).
        const holders = await client.query<{ user_id: string }>(
          `UPDATE iam.sessions s SET revoked_at = now(), revoke_reason = 'ROLE_PERMISSIONS_CHANGED'
            WHERE s.revoked_at IS NULL
              AND s.user_id IN (SELECT ura.user_id FROM iam.user_role_assignments ura WHERE ura.role_id = $1)
            RETURNING s.user_id`,
          [roleId],
        );
        const affectedUserIds = Array.from(new Set(holders.rows.map((h) => h.user_id)));
        return { roleId, roleCode: role.rows[0].code, permissionIds, revokedSessions: holders.rowCount ?? 0, affectedUserIds };
      },
    );
    await this.afterUserSessionsRevoked(user.tenantId, result.affectedUserIds, 'ROLE_PERMISSIONS_CHANGED');
    const { affectedUserIds: _ignored, ...publicResult } = result;
    return publicResult;
  }
}

@ApiTags('Admin — IAM (Usuarios, Roles y Permisos)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1/admin')
export class IamController {
  constructor(@Inject(IamService) private readonly service: IamService) {}

  @Get('users')
  @RequirePermissions(PERMISSIONS.IAM_USERS_MANAGE)
  @ApiOperation({ summary: 'Lista usuarios y membresías del tenant con sus roles asignados' })
  listUsers(
    @CurrentUser() user: AuthUser,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.service.listUsers(
      user,
      search,
      limit ? Number(limit) : 50,
      offset ? Number(offset) : 0,
    );
  }

  @Post('users')
  @RequireRoles('TENANT_ADMIN')
  @ApiOperation({ summary: 'Crea un usuario (contraseña bcrypt), su membresía y roles iniciales (Solo TENANT_ADMIN)' })
  createUser(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    if (body && typeof body === 'object' && 'password' in body) {
      throw new BadRequestException({ message: 'La contraseña la elige la persona con el enlace de activación; no se envía al crear la cuenta.', code: 'PASSWORD_SET_BY_USER' });
    }
    const parsed = createUserSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.createUser(user, parsed.data);
  }

  @Put('users/:userId/roles')
  @RequireRoles('TENANT_ADMIN')
  @ApiOperation({ summary: 'Asigna o actualiza los roles de un usuario en el tenant (Solo TENANT_ADMIN)' })
  setUserRoles(@CurrentUser() user: AuthUser, @Param('userId') userId: string, @Body() body: unknown) {
    const parsed = assignRolesSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.setUserRoles(user, userId, parsed.data.roleIds);
  }

  @Patch('users/:userId/status')
  @RequireRoles('TENANT_ADMIN')
  @ApiOperation({ summary: 'Activa, suspende o revoca la membresía de un usuario (Solo TENANT_ADMIN)' })
  updateStatus(@CurrentUser() user: AuthUser, @Param('userId') userId: string, @Body() body: unknown) {
    const parsed = updateStatusSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.updateMembershipStatus(user, userId, parsed.data.membershipStatus);
  }

  @Post('users/:userId/mfa/reset')
  // iam.mfa.reset (TENANT_ADMIN y SECURITY_OFFICER); iam.users.manage se mantiene por compatibilidad con roles a la medida
  @RequirePermissions(PERMISSIONS.IAM_MFA_RESET, PERMISSIONS.IAM_USERS_MANAGE)
  @RequireMfa()
  @ApiOperation({ summary: 'Restablece el segundo factor de otro usuario (motivo obligatorio, auditado y alertado)' })
  resetUserMfa(@CurrentUser() user: AuthUser, @Param('userId') userId: string, @Body() body: unknown) {
    const parsed = resetMfaSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.resetUserMfa(user, userId, parsed.data.reason);
  }

  @Post('users/:userId/password/reset')
  @RequirePermissions(PERMISSIONS.IAM_USERS_MANAGE)
  @RequireMfa()
  @ApiOperation({ summary: 'Restablece la contraseña de otra persona: la anula, cierra sus sesiones y le envía un enlace (motivo obligatorio)' })
  resetUserPassword(@CurrentUser() user: AuthUser, @Param('userId', new ParseUUIDPipe()) userId: string, @Body() body: unknown) {
    const parsed = resetPasswordSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.resetUserPassword(user, userId, parsed.data.reason);
  }

  @Get('roles')
  @RequirePermissions(PERMISSIONS.IAM_USERS_MANAGE, PERMISSIONS.IAM_ROLES_MANAGE)
  @ApiOperation({ summary: 'Lista roles del tenant con sus permisos asignados y conteo de usuarios' })
  listRoles(@CurrentUser() user: AuthUser) {
    return this.service.listRoles(user);
  }

  @Get('permissions')
  @RequirePermissions(PERMISSIONS.IAM_ROLES_MANAGE)
  @ApiOperation({ summary: 'Catálogo completo de permisos RBAC/ABAC agrupables por dominio' })
  listPermissions(@CurrentUser() user: AuthUser) {
    return this.service.listPermissions(user);
  }

  @Post('roles')
  @RequireRoles('TENANT_ADMIN')
  @ApiOperation({ summary: 'Crea un rol RBAC en el tenant y asigna permisos iniciales (Solo TENANT_ADMIN)' })
  createRole(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const parsed = createRoleSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.createRole(user, parsed.data);
  }

  @Put('roles/:roleId/permissions')
  @RequireRoles('TENANT_ADMIN')
  @ApiOperation({ summary: 'Actualiza los permisos asignados a un rol (Solo TENANT_ADMIN)' })
  setRolePermissions(@CurrentUser() user: AuthUser, @Param('roleId') roleId: string, @Body() body: unknown) {
    const parsed = setRolePermissionsSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.setRolePermissions(user, roleId, parsed.data.permissionIds);
  }
}

@Module({
  controllers: [IamController],
  providers: [IamService],
  exports: [IamService],
})
export class IamModule {}
