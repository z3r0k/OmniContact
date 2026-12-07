import {
  BadRequestException,
  NotFoundException,
  Body,
  Controller,
  Get,
  Inject,
  Injectable,
  Module,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { AuthUser, CurrentUser } from '../../auth/auth.types';
import { PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { recordSensitiveRead } from '../../common/access-audit';
import { DatabaseService } from '../../database/database.service';

@Injectable()
export class AdminService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  /**
   * Fase 3: la consulta de la propia auditoría también se audita. El rol auditor es de solo
   * lectura, así que el registro va antes, con el rol de la aplicación; si falla, no se lee.
   */
  private recordAuditRead(user: AuthUser, action: string, resourceId: string, details: Record<string, unknown> = {}) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      (client) => recordSensitiveRead(client, user, action, 'audit.audit_events', resourceId, details),
    );
  }

  async getAuditEvents(user: AuthUser, limit = 40) {
    await this.recordAuditRead(user, 'AUDIT_EVENTS_LISTED', 'list', { limit });
    // Ejecutado con rol auditor independiente read-only (omnicontact_auditor_user)
    return this.db.withAuditorTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const events = await client.query(
            `SELECT id, chain_sequence_no, actor_type, actor_id, action, resource_type, resource_id,
                    after_redacted, reason, correlation_id, prev_event_hash, event_hash, occurred_at
             FROM audit.audit_events
             ORDER BY chain_sequence_no DESC
             LIMIT $1`,
            [Math.min(Math.max(limit, 1), 100)],
        );
        const chain = await client.query(`SELECT * FROM audit.verify_hash_chain($1::uuid)`, [user.tenantId]);
        return {
          chainVerification: chain.rows[0] ?? null,
          events: events.rows,
        };
      },
    );
  }

  async getAuditEvent(user: AuthUser, id: string) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new NotFoundException(`Evento de auditoría ${id} no encontrado`);
    await this.recordAuditRead(user, 'AUDIT_EVENT_VIEWED', id);
    return this.db.withAuditorTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const res = await client.query(`SELECT * FROM audit.audit_events WHERE id = $1`, [id]);
        if (!res.rows[0]) throw new NotFoundException(`Evento de auditoría ${id} no encontrado`);
        return res.rows[0];
      },
    );
  }

  async verifyHashChain(user: AuthUser) {
    await this.recordAuditRead(user, 'AUDIT_CHAIN_VERIFIED', 'chain');
    return this.db.withAuditorTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const res = await client.query(`SELECT * FROM audit.verify_hash_chain($1::uuid)`, [user.tenantId]);
        return res.rows[0];
      },
    );
  }

  async getRlsAudit(user: AuthUser) {
    return this.db.withAuditorTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const res = await client.query(
          `SELECT audit_status, count(*)::int AS tables_count FROM platform.run_rls_audit_check() GROUP BY audit_status`,
        );
        return { summary: res.rows };
      },
    );
  }

  async getAdminOverview(user: AuthUser) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const users = await client.query(
            `SELECT u.id, u.email::text, u.full_name, m.membership_status, m.employee_code, m.job_title, u.mfa_enabled
             FROM iam.user_tenant_memberships m
             JOIN iam.users u ON u.id = m.user_id
             ORDER BY m.employee_code ASC LIMIT 40`,
          );
        const roles = await client.query(`SELECT id, code, name, is_system_role FROM iam.roles ORDER BY is_system_role DESC, code ASC LIMIT 30`);
        const channels = await client.query(
            `SELECT id, channel_type, provider, account_name, address_identifier, status, updated_at
             FROM channel.channel_accounts ORDER BY created_at DESC LIMIT 30`,
          );
        const models = await client.query(
            `SELECT d.id, p.provider_code, p.region, d.model_name, d.model_version, d.capability_type,
                    d.input_cost_per_1k_usd, d.output_cost_per_1k_usd, d.is_active, d.kill_switch_engaged,
                    p.approval_status, p.environment, d.data_origin, d.pricing_source
             FROM ai.ai_model_deployments d
             JOIN ai.ai_model_providers p ON p.tenant_id = d.tenant_id AND p.id = d.provider_id
             ORDER BY d.created_at DESC LIMIT 30`,
          );
        const retention = await client.query(
            `SELECT id, data_category, jurisdiction, retention_days, disposition_action, legal_basis, is_active
             FROM audit.retention_policies ORDER BY data_category, jurisdiction LIMIT 30`,
          );
        const legalHolds = await client.query(
            `SELECT id, hold_code, scope_type, target_resource_id, data_category, legal_matter_ref, reason, is_active, placed_at
             FROM audit.legal_holds ORDER BY is_active DESC, placed_at DESC LIMIT 20`,
          );

        return {
          users: users.rows,
          roles: roles.rows,
          channelAccounts: channels.rows,
          aiModels: models.rows,
          retentionPolicies: retention.rows,
          legalHolds: legalHolds.rows,
        };
      },
    );
  }
}

@ApiTags('Audit, Channels & Admin Governance')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1')
export class AdminController {
  constructor(@Inject(AdminService) private readonly service: AdminService) {}

  @Get('audit/events')
  @RequirePermissions(PERMISSIONS.AUDIT_READ)
  @ApiOperation({ summary: 'Consulta bitácora append-only y verificación SHA-256 (omnicontact_auditor_user)' })
  auditEvents(@CurrentUser() user: AuthUser, @Query('limit') limit?: string) {
    return this.service.getAuditEvents(user, limit ? Number(limit) : 40);
  }

  @Get('audit/events/:id')
  @RequirePermissions(PERMISSIONS.AUDIT_READ)
  @ApiOperation({ summary: 'Detalle de un evento de auditoría (solo lectura, rol auditor)' })
  auditEvent(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.getAuditEvent(user, id);
  }

  @Get('audit/verify-chain')
  @RequirePermissions(PERMISSIONS.AUDIT_READ)
  @ApiOperation({ summary: 'Verificación criptográfica independiente audit.verify_hash_chain()' })
  verifyChain(@CurrentUser() user: AuthUser) {
    return this.service.verifyHashChain(user);
  }

  @Get('audit/rls-check')
  @RequirePermissions(PERMISSIONS.AUDIT_READ)
  @ApiOperation({ summary: 'Auditoría en vivo de ENABLE + FORCE RLS en todas las tablas tenant-scoped' })
  rlsCheck(@CurrentUser() user: AuthUser) {
    return this.service.getRlsAudit(user);
  }

  @Get('admin/overview')
  @RequirePermissions(PERMISSIONS.TENANT_SETTINGS_READ, PERMISSIONS.AUDIT_READ)
  @ApiOperation({ summary: 'Usuarios, roles, canales, modelos IA, retención y Legal Holds del tenant' })
  adminOverview(@CurrentUser() user: AuthUser) {
    return this.service.getAdminOverview(user);
  }
}

@Module({
  controllers: [AdminController],
  providers: [AdminService],
  exports: [AdminService],
})
export class AdminModule {}
