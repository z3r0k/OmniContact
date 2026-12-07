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
import { recordSensitiveRead } from '../../common/access-audit';
import { DatabaseService } from '../../database/database.service';

const reason = z.string().trim().min(10, 'El motivo debe tener al menos 10 caracteres').max(500);
const uuid = z.string().uuid();
const DATA_CATEGORIES = [
  'MESSAGES', 'CALL_RECORDINGS', 'TRANSCRIPTS', 'KNOWLEDGE_DOCUMENTS', 'AI_INTERACTIONS', 'EMBEDDINGS',
  'AUDIT_EVENTS', 'CONTACT_PII', 'METRICS_AGGREGATES', 'EXPORTS_TEMP',
] as const;

const exportSchema = z.object({
  fromTimestamp: z.string().datetime({ offset: true }),
  toTimestamp: z.string().datetime({ offset: true }),
  reason,
}).refine((b) => new Date(b.toTimestamp) >= new Date(b.fromTimestamp), 'toTimestamp debe ser posterior a fromTimestamp');

const policySchema = z.object({
  dataCategory: z.enum(DATA_CATEGORIES),
  jurisdiction: z.string().trim().regex(/^[A-Z]{2}(-[A-Z0-9]{1,3})?$|^DEFAULT$/, 'Jurisdicción ISO 3166 (p. ej. CO) o DEFAULT'),
  retentionDays: z.number().int().min(1).max(36_500),
  dispositionAction: z.enum(['ARCHIVE_WORM', 'ANONYMIZE', 'HARD_DELETE', 'CRYPTO_SHRED']),
  legalBasis: z.string().trim().min(5).max(500),
  purpose: z.string().trim().min(5).max(500),
  contractRef: z.string().trim().max(200).optional(),
  reason,
});
const approveSchema = z.object({ approvalReference: z.string().trim().min(3).max(200), reason });
const holdSchema = z.object({
  holdCode: z.string().trim().regex(/^[A-Z0-9][A-Z0-9-]{2,60}$/, 'Código en mayúsculas, números y guiones'),
  scopeType: z.enum(['TENANT_WIDE', 'CONTACT', 'CONVERSATION', 'PQRS_CASE', 'DATA_CATEGORY']),
  targetResourceId: z.string().trim().max(100).optional(),
  dataCategory: z.enum(DATA_CATEGORIES).optional(),
  legalMatterRef: z.string().trim().min(3).max(200),
  reason,
}).refine((b) => b.scopeType !== 'DATA_CATEGORY' || b.dataCategory, 'DATA_CATEGORY requiere dataCategory')
  .refine((b) => ['TENANT_WIDE', 'DATA_CATEGORY'].includes(b.scopeType) || b.targetResourceId, 'El alcance requiere targetResourceId');
const reasonOnly = z.object({ reason });
const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });

function parse<S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
  return parsed.data;
}

function assertUuid(id: string, what: string): void {
  if (!uuid.safeParse(id).success) throw new NotFoundException(`${what} no encontrado`);
}

/** Las reglas de gobierno viven en la base (triggers del script 26); aquí se traducen a 409. */
function asConflict(err: unknown): never {
  if (err instanceof DatabaseError && ['42501', '23514', '23505', 'P0001'].includes(err.code ?? '')) {
    throw new ConflictException({ message: err.message, code: err.code === '23505' ? 'DUPLICATE' : 'GOVERNANCE_RULE' });
  }
  throw err;
}

/**
 * Evidencias de auditoría y gobierno de retención (Fase 3, GAP-M23-001).
 *  - Lectura de checkpoints y exportaciones: audit.events.read (rol auditor de solo lectura) y auditada.
 *  - Solicitud de exportación: audit.events.read + MFA + motivo; la ejecuta y firma el worker.
 *  - Retención y legal hold: audit.retention.manage + MFA + motivo. Cuatro ojos para aprobar.
 *    Los cambios los audita la base (trigger) con el motivo de app.audit_reason.
 */
@Injectable()
export class AuditGovernanceService {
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

  private async readAsAuditor<T>(user: AuthUser, action: string, fn: (c: PoolClient) => Promise<T>): Promise<T> {
    await this.db.withTenantTx(this.ctx(user), (c) => recordSensitiveRead(c, user, action, 'audit.evidence', 'list'));
    return this.db.withAuditorTx(this.ctx(user), fn);
  }

  listCheckpoints(user: AuthUser, limit: number) {
    return this.readAsAuditor(user, 'AUDIT_CHECKPOINTS_LISTED', async (c) => {
      const rows = await c.query(
        `SELECT id, from_sequence_no, to_sequence_no, event_count, head_event_hash, merkle_or_batch_hash AS batch_hash,
                integrity_status, signature_algorithm, signing_key_id, storage_kind, worm_storage_uri, batch_object_uri,
                batch_object_sha256, prev_checkpoint_hash, created_at
           FROM audit.audit_hash_checkpoints
          ORDER BY (integrity_status = 'SIGNED') DESC, to_sequence_no DESC, created_at DESC LIMIT $1`, [limit]);
      const head = await c.query(`SELECT last_sequence_no FROM audit.tenant_hash_chain_heads`);
      const summary = await c.query<{ integrity_status: string; n: number; last_to: string | null }>(
        `SELECT integrity_status, count(*)::int AS n, max(to_sequence_no)::text AS last_to
           FROM audit.audit_hash_checkpoints GROUP BY integrity_status`);
      const signed = summary.rows.find((r) => r.integrity_status === 'SIGNED');
      const headSeq = Number(head.rows[0]?.last_sequence_no ?? 0);
      return {
        headSequence: headSeq,
        lastAnchoredSequence: Number(signed?.last_to ?? 0),
        unanchoredEvents: Math.max(0, headSeq - Number(signed?.last_to ?? 0)),
        signedCount: signed?.n ?? 0,
        legacyUnsignedCount: summary.rows.find((r) => r.integrity_status === 'LEGACY_UNSIGNED')?.n ?? 0,
        storageNotice: 'dev-local-not-worm:// es almacenamiento de DESARROLLO y no es WORM',
        items: rows.rows,
      };
    });
  }

  listExports(user: AuthUser, limit: number) {
    return this.readAsAuditor(user, 'AUDIT_EXPORTS_LISTED', async (c) => {
      const rows = await c.query(
        `SELECT id, export_kind, status, integrity_status, from_timestamp, to_timestamp, from_sequence_no, to_sequence_no,
                row_count, export_format, storage_kind, destination_worm_uri, export_sha256, manifest_uri, signing_key_id,
                retention_mode, retain_until, error_code, requested_by_user_id, checkpoint_id, created_at, completed_at
           FROM audit.audit_export_jobs ORDER BY created_at DESC LIMIT $1`, [limit]);
      return { items: rows.rows };
    });
  }

  async requestExport(user: AuthUser, body: z.infer<typeof exportSchema>) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const res = await c.query<{ id: string; status: string; created_at: string }>(
        `INSERT INTO audit.audit_export_jobs (tenant_id, requested_by_user_id, from_timestamp, to_timestamp, export_format,
                                              status, integrity_status, export_kind, reason)
         VALUES ($1, $2, $3, $4, 'JSONL', 'QUEUED', 'PENDING', 'ON_DEMAND', $5)
         RETURNING id, status, created_at`,
        [user.tenantId, user.userId, body.fromTimestamp, body.toTimestamp, body.reason]);
      await c.query(
        `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, correlation_id, data_classification)
         VALUES ($1, 'USER', $2, 'AUDIT_EXPORT_REQUESTED', 'audit.audit_export_jobs', $3, $4::jsonb, $5, $6, 'RESTRICTED')`,
        [user.tenantId, user.userId, res.rows[0].id, JSON.stringify({ fromTimestamp: body.fromTimestamp, toTimestamp: body.toTimestamp }),
          body.reason, user.correlationId]);
      return { ...res.rows[0], note: 'El worker genera el archivo y su manifiesto firmado' };
    });
  }

  listPolicies(user: AuthUser) {
    return this.readAsAuditor(user, 'RETENTION_POLICIES_LISTED', async (c) => ({
      items: (await c.query(
        `SELECT id, data_category, jurisdiction, retention_days, disposition_action, legal_basis, purpose, contract_ref,
                approval_status, approval_reference, approved_by_legal_user_id, approved_at, created_by_user_id,
                is_active, retired_at, created_at, updated_at
           FROM audit.retention_policies ORDER BY data_category, jurisdiction, created_at DESC`)).rows,
      notice: 'SYNTHETIC_PENDING_LEGAL: plazos de desarrollo sin validar por legal; no habilitan disposición.',
    }));
  }

  proposePolicy(user: AuthUser, b: z.infer<typeof policySchema>) {
    return this.govern(user, b.reason, async (c) => (await c.query(
      `INSERT INTO audit.retention_policies (tenant_id, data_category, jurisdiction, retention_days, disposition_action,
                                             legal_basis, purpose, contract_ref, approval_status, created_by_user_id, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'DRAFT', $9, false)
       RETURNING id, approval_status`,
      [user.tenantId, b.dataCategory, b.jurisdiction, b.retentionDays, b.dispositionAction, b.legalBasis, b.purpose,
        b.contractRef ?? null, user.userId])).rows[0]);
  }

  approvePolicy(user: AuthUser, id: string, b: z.infer<typeof approveSchema>) {
    return this.govern(user, b.reason, async (c) => {
      const draft = await c.query<{ data_category: string; jurisdiction: string; approval_status: string }>(
        `SELECT data_category, jurisdiction, approval_status FROM audit.retention_policies WHERE id = $1 FOR UPDATE`, [id]);
      if (!draft.rows[0]) throw new NotFoundException('Política no encontrada');
      if (draft.rows[0].approval_status !== 'DRAFT') {
        throw new ConflictException({ message: 'Solo se aprueban borradores', code: 'POLICY_NOT_DRAFT' });
      }
      // La política vigente (aprobada o sintética) de la misma categoría y jurisdicción se retira primero.
      const retired = await c.query<{ id: string }>(
        `UPDATE audit.retention_policies SET approval_status = 'RETIRED'
          WHERE data_category = $1 AND jurisdiction = $2 AND approval_status IN ('APPROVED', 'SYNTHETIC_PENDING_LEGAL')
          RETURNING id`, [draft.rows[0].data_category, draft.rows[0].jurisdiction]);
      const res = await c.query(
        `UPDATE audit.retention_policies
            SET approval_status = 'APPROVED', approved_by_legal_user_id = $2, approval_reference = $3
          WHERE id = $1 RETURNING id, approval_status, approved_at`, [id, user.userId, b.approvalReference]);
      return { ...res.rows[0], retiredPolicyIds: retired.rows.map((r) => r.id) };
    });
  }

  retirePolicy(user: AuthUser, id: string, why: string) {
    return this.govern(user, why, async (c) => {
      const res = await c.query(
        `UPDATE audit.retention_policies SET approval_status = 'RETIRED' WHERE id = $1 AND approval_status <> 'RETIRED'
         RETURNING id, approval_status, retired_at`, [id]);
      if (!res.rows[0]) throw new NotFoundException('Política no encontrada o ya retirada');
      return res.rows[0];
    });
  }

  listHolds(user: AuthUser) {
    return this.readAsAuditor(user, 'LEGAL_HOLDS_LISTED', async (c) => ({
      items: (await c.query(
        `SELECT id, hold_code, scope_type, target_resource_id, data_category, legal_matter_ref, is_active,
                placed_by_user_id, placed_at, released_by_user_id, released_at
           FROM audit.legal_holds ORDER BY is_active DESC, placed_at DESC LIMIT 200`)).rows,
    }));
  }

  placeHold(user: AuthUser, b: z.infer<typeof holdSchema>) {
    return this.govern(user, b.reason, async (c) => (await c.query(
      `INSERT INTO audit.legal_holds (tenant_id, hold_code, scope_type, target_resource_id, data_category, legal_matter_ref,
                                      reason, placed_by_user_id, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true) RETURNING id, hold_code, is_active, placed_at`,
      [user.tenantId, b.holdCode, b.scopeType, b.targetResourceId ?? null, b.dataCategory ?? null, b.legalMatterRef,
        b.reason, user.userId])).rows[0]);
  }

  releaseHold(user: AuthUser, id: string, why: string) {
    return this.govern(user, why, async (c) => {
      const res = await c.query(
        `UPDATE audit.legal_holds SET is_active = false, released_by_user_id = $2 WHERE id = $1 AND is_active
         RETURNING id, hold_code, is_active, released_at`, [id, user.userId]);
      if (!res.rows[0]) throw new NotFoundException('Legal hold no encontrado o ya liberado');
      return res.rows[0];
    });
  }
}

@ApiTags('Auditoría — evidencias, retención y legal hold')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1/audit')
export class AuditGovernanceController {
  constructor(@Inject(AuditGovernanceService) private readonly service: AuditGovernanceService) {}

  @Get('checkpoints')
  @RequirePermissions(PERMISSIONS.AUDIT_READ)
  @ApiOperation({ summary: 'Checkpoints de la cadena (firmados y legado sin firma) y eventos aún sin anclar' })
  checkpoints(@CurrentUser() user: AuthUser, @Query() q: unknown) {
    return this.service.listCheckpoints(user, parse(listQuery, q).limit);
  }

  @Get('exports')
  @RequirePermissions(PERMISSIONS.AUDIT_READ)
  @ApiOperation({ summary: 'Exportaciones de evidencias (lotes de checkpoint y solicitudes bajo demanda)' })
  exports(@CurrentUser() user: AuthUser, @Query() q: unknown) {
    return this.service.listExports(user, parse(listQuery, q).limit);
  }

  @Post('exports')
  @RequirePermissions(PERMISSIONS.AUDIT_READ)
  @RequireMfa()
  @ApiOperation({ summary: 'Solicita una exportación firmada de la auditoría (motivo obligatorio; la ejecuta el worker)' })
  requestExport(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.service.requestExport(user, parse(exportSchema, body));
  }

  @Get('retention-policies')
  @RequirePermissions(PERMISSIONS.AUDIT_READ)
  policies(@CurrentUser() user: AuthUser) {
    return this.service.listPolicies(user);
  }

  @Post('retention-policies')
  @RequirePermissions(PERMISSIONS.AUDIT_RETENTION)
  @RequireMfa()
  @ApiOperation({ summary: 'Propone una política de retención (borrador; no aplica hasta que otra persona la apruebe)' })
  propose(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.service.proposePolicy(user, parse(policySchema, body));
  }

  @Post('retention-policies/:id/approve')
  @RequirePermissions(PERMISSIONS.AUDIT_RETENTION)
  @RequireMfa()
  @ApiOperation({ summary: 'Aprueba un borrador con la referencia del concepto legal (cuatro ojos)' })
  approve(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    assertUuid(id, 'Política');
    return this.service.approvePolicy(user, id, parse(approveSchema, body));
  }

  @Post('retention-policies/:id/retire')
  @RequirePermissions(PERMISSIONS.AUDIT_RETENTION)
  @RequireMfa()
  retire(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    assertUuid(id, 'Política');
    return this.service.retirePolicy(user, id, parse(reasonOnly, body).reason);
  }

  @Get('legal-holds')
  @RequirePermissions(PERMISSIONS.AUDIT_READ)
  holds(@CurrentUser() user: AuthUser) {
    return this.service.listHolds(user);
  }

  @Post('legal-holds')
  @RequirePermissions(PERMISSIONS.AUDIT_RETENTION)
  @RequireMfa()
  @ApiOperation({ summary: 'Coloca un legal hold (bloquea borrados del alcance)' })
  placeHold(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.service.placeHold(user, parse(holdSchema, body));
  }

  @Post('legal-holds/:id/release')
  @RequirePermissions(PERMISSIONS.AUDIT_RETENTION)
  @RequireMfa()
  releaseHold(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    assertUuid(id, 'Legal hold');
    return this.service.releaseHold(user, id, parse(reasonOnly, body).reason);
  }
}

@Module({
  controllers: [AuditGovernanceController],
  providers: [AuditGovernanceService],
})
export class AuditGovernanceModule {}
