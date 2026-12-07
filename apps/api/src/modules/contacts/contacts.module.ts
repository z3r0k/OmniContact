import {
  BadRequestException,
  Body,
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
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { recordSensitiveRead } from '../../common/access-audit';
import { AuthUser, CurrentUser } from '../../auth/auth.types';
import { PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { DatabaseService } from '../../database/database.service';
import { contactScopeSql, isRestrictedToAssigned } from '../../auth/record-scope';

const createContactSchema = z.object({
  fullName: z.string().min(2),
  organizationName: z.string().optional(),
  preferredChannel: z.enum(['WHATSAPP', 'TELEPHONY', 'EMAIL', 'VOICEBOT', 'WEB_CHAT', 'OTHER']).default('WHATSAPP'),
  externalCustomerId: z.string().optional(),
});

const verifySchema = z.object({
  evidence: z.string().min(5, 'Describe cómo se verificó la identidad (mínimo 5 caracteres)'),
});

const mergeSchema = z.object({
  sourceContactId: z.string().uuid(),
  reason: z.string().min(5),
});

@Injectable()
export class ContactsService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  async list(user: AuthUser, search?: string, limit = 25, offset = 0) {
    const safeLimit = Math.min(Math.max(limit, 1), 100);
    const safeOffset = Math.max(offset, 0);

    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const params: unknown[] = [];
        const where: string[] = [];
        if (search) {
          params.push(`%${search}%`);
          where.push(`(full_name ILIKE $1 OR external_customer_id ILIKE $1 OR organization_name ILIKE $1)`);
        }
        // D-2: quien no supervisa solo ve los contactos de sus conversaciones o casos asignados
        if (isRestrictedToAssigned(user)) {
          params.push(user.userId);
          where.push(contactScopeSql('contact_id', params.length));
        }
        const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
        const totalRes = await client.query<{ total: string }>(
          `SELECT count(*) AS total FROM analytics.v_contact_360 ${whereSql}`,
          params,
        );
        params.push(safeLimit, safeOffset);
        const rowsRes = await client.query(
          `SELECT * FROM analytics.v_contact_360 ${whereSql}
           ORDER BY last_interaction_at DESC NULLS LAST, created_at DESC
           LIMIT $${params.length - 1} OFFSET $${params.length}`,
          params,
        );
        return {
          items: rowsRes.rows,
          total: Number(totalRes.rows[0]?.total ?? 0),
          limit: safeLimit,
          offset: safeOffset,
        };
      },
    );
  }

  async getById(user: AuthUser, id: string) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const restricted = isRestrictedToAssigned(user);
        const profile = await client.query(
          `SELECT * FROM analytics.v_contact_360 WHERE contact_id = $1 ${restricted ? `AND ${contactScopeSql('contact_id', 2)}` : ''}`,
          restricted ? [id, user.userId] : [id],
        );
        if (!profile.rows[0]) throw new NotFoundException(`Contacto ${id} no encontrado o fuera de tu alcance`);
        await recordSensitiveRead(client, user, 'CONTACT_360_VIEWED', 'crm.contacts', id);
        // D-2: dentro del 360, el asesor solo ve SUS conversaciones y casos con este contacto
        const ownerFilter = restricted ? 'AND assigned_user_id = $2' : '';
        const ownerParams = restricted ? [id, user.userId] : [id];

        const identities = await client.query(
            `SELECT id, identity_type, raw_value, normalized_value, source_channel, is_primary, is_verified, verified_at
             FROM crm.contact_identities WHERE contact_id = $1 ORDER BY is_primary DESC`,
            [id],
        );
        const consents = await client.query(
            `SELECT id, consent_purpose, channel_type, status, legal_basis, policy_version, granted_at
             FROM crm.consent_records WHERE contact_id = $1 ORDER BY created_at DESC`,
            [id],
        );
        const conversations = await client.query(
            `SELECT id, channel_type, status, priority, detected_intent, started_at, closed_at
             FROM conversation.conversations WHERE contact_id = $1 ${ownerFilter} ORDER BY started_at DESC LIMIT 20`,
            ownerParams,
        );
        const cases = await client.query(
            `SELECT id, case_number, pqrs_type, priority, status, subject, due_at
             FROM cases.pqrs_cases WHERE contact_id = $1 ${ownerFilter} ORDER BY received_at DESC LIMIT 20`,
            ownerParams,
        );

        return {
          profile: profile.rows[0],
          identities: identities.rows,
          consents: consents.rows,
          conversations: conversations.rows,
          cases: cases.rows,
        };
      },
    );
  }

  async create(user: AuthUser, body: z.infer<typeof createContactSchema>) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const res = await client.query(
          `INSERT INTO crm.contacts (tenant_id, full_name, organization_name, preferred_channel, external_customer_id)
           VALUES ($1, $2, $3, $4::channel.channel_type, $5)
           RETURNING *`,
          [
            user.tenantId,
            body.fullName,
            body.organizationName ?? null,
            body.preferredChannel,
            body.externalCustomerId ?? null,
          ],
        );
        return res.rows[0];
      },
    );
  }

  /** Verificación de identidad por un asesor autorizado (Blueprint §5.5): deja origen, fecha y auditoría. */
  async verifyIdentity(user: AuthUser, contactId: string, identityId: string, evidence: string) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        if (isRestrictedToAssigned(user)) {
          const inScope = await client.query(`SELECT 1 FROM crm.contacts c WHERE c.id = $1 AND ${contactScopeSql('c.id', 2)}`, [contactId, user.userId]);
          if (!inScope.rows[0]) throw new NotFoundException('Identidad no encontrada para este contacto');
        }
        const res = await client.query(
          `UPDATE crm.contact_identities
           SET is_verified = true, verified_at = now(), match_method = 'MANUAL', confidence_score = 1
           WHERE id = $1 AND contact_id = $2 RETURNING *`,
          [identityId, contactId],
        );
        if (!res.rows[0]) throw new NotFoundException('Identidad no encontrada para este contacto');
        await client.query(
          `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, correlation_id)
           VALUES ($1, 'USER', $2, 'CONTACT_IDENTITY_VERIFIED', 'crm.contact_identities', $3, $4::jsonb, $5, $6)`,
          [user.tenantId, user.userId, identityId, JSON.stringify({ contactId, identityType: res.rows[0].identity_type }), evidence, user.correlationId],
        );
        return res.rows[0];
      },
    );
  }

  async merge(user: AuthUser, targetContactId: string, body: z.infer<typeof mergeSchema>) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        await client.query(
          `SELECT crm.merge_contacts($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text)`,
          [user.tenantId, body.sourceContactId, targetContactId, user.userId, body.reason],
        );
        return { merged: true, sourceContactId: body.sourceContactId, targetContactId };
      },
    );
  }
}

@ApiTags('Contacts 360')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1/contacts')
export class ContactsController {
  constructor(@Inject(ContactsService) private readonly service: ContactsService) {}

  @Get()
  @RequirePermissions(PERMISSIONS.CONTACTS_READ)
  @ApiOperation({ summary: 'Lista perfiles Contact 360 consolidados del tenant activo' })
  list(
    @CurrentUser() user: AuthUser,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.service.list(user, search, limit ? Number(limit) : 25, offset ? Number(offset) : 0);
  }

  @Get(':id')
  @RequirePermissions(PERMISSIONS.CONTACTS_READ)
  @ApiOperation({ summary: 'Vista Contact 360 completa (identidades, consentimientos, conversaciones y PQRS)' })
  getById(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.getById(user, id);
  }

  @Post()
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE, PERMISSIONS.CASES_MANAGE)
  create(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const parsed = createContactSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.create(user, parsed.data);
  }

  @Post(':id/identities/:identityId/verify')
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE)
  @ApiOperation({ summary: 'Marca una identidad como verificada con evidencia (auditado)' })
  verifyIdentity(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('identityId') identityId: string,
    @Body() body: unknown,
  ) {
    const parsed = verifySchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.verifyIdentity(user, id, identityId, parsed.data.evidence);
  }

  @Post(':id/merge')
  @RequirePermissions(PERMISSIONS.CONTACTS_MERGE)
  @ApiOperation({ summary: 'Fusión auditada de contactos Contact 360 (audit + outbox)' })
  merge(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    const parsed = mergeSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.merge(user, id, parsed.data);
  }
}

@Module({
  controllers: [ContactsController],
  providers: [ContactsService],
  exports: [ContactsService],
})
export class ContactsModule {}
