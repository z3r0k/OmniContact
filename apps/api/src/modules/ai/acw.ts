import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Inject,
  Injectable,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { AuthUser, CurrentUser } from '../../auth/auth.types';
import { PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { DatabaseService } from '../../database/database.service';
import { agentScopeSql } from '../conversations/conversations.module';
import { AcwBaseline, compareWithBaseline, editDistancePct, nearestRank } from '../../ai/acw-metrics';

/**
 * Fase 9 — ACW (trabajo posterior a la conversación).
 *
 *  - Borrador EXTRACTIVO (sin LLM): solo hechos del timeline, con evidencia por referencia
 *    (ids de mensajes y tareas), nunca compromisos inventados.
 *  - Campos estructurados (motivo, submotivo, producto, resultado, compromisos, tareas).
 *    Los compromisos los declara el asesor; si cita un mensaje, debe ser de esta conversación.
 *  - Historial de versiones inmutable (ai.acw_record_versions: solo INSERT).
 *  - Duración MEDIDA POR EL SERVIDOR: desde que la conversación quedó resuelta (resolved_at, o
 *    closed_at si se cerró sin pasar por RESOLVED) hasta la confirmación. Lo que envíe el cliente
 *    se ignora (se informa `clientDurationIgnored`).
 *  - Una vez confirmado o rechazado, el registro no cambia (409).
 */

const code = z.string().trim().min(2).max(80).regex(/^[A-Za-z0-9_.-]+$/, 'Código con letras, números, punto, guion o guion bajo');

const structuredSchema = z.object({
  reasonCode: code.optional(),
  subReasonCode: code.optional(),
  productCode: code.optional(),
  outcomeCode: code.optional(),
  commitments: z.array(z.object({
    text: z.string().trim().min(3).max(500),
    dueAt: z.string().datetime().optional(),
    evidenceMessageId: z.string().uuid().optional(),
  })).max(20).optional(),
}).strict();

export const acwSchema = z.object({
  conversationId: z.string().uuid(),
  humanFinalSummary: z.string().trim().min(10).max(4000).optional(),
  finalDisposition: z.string().trim().max(200).optional(),
  approvalStatus: z.enum(['DRAFT', 'ACCEPTED', 'EDITED_ACCEPTED', 'REJECTED']).default('DRAFT'),
  structured: structuredSchema.optional(),
  /** Obsoleto (Fase 9): la duración la mide el servidor. Se acepta para no romper clientes y se ignora. */
  acwDurationSec: z.number().int().min(0).max(36_000).optional(),
});

const baselineSchema = z.object({
  kpiCode: z.enum(['ACW_MEDIAN_SEC', 'ACW_P90_SEC']),
  baselineValue: z.number().min(0).max(36_000),
  method: z.string().trim().min(10).max(1000),
  source: z.string().trim().min(3).max(500),
  validFrom: z.string().datetime().optional(),
});

const metricsQuery = z.object({
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
});

const FINAL_KIND = { ACCEPTED: 'FINAL_ACCEPTED', EDITED_ACCEPTED: 'FINAL_EDITED', REJECTED: 'REJECTED' } as const;

interface AcwRow {
  id: string;
  approval_status: string;
  ai_draft_summary: string;
  human_final_summary: string | null;
  reason_code: string | null;
  sub_reason_code: string | null;
  product_code: string | null;
  outcome_code: string | null;
  commitments_json: unknown[];
  followup_tasks_json: unknown[];
  draft_evidence: Record<string, unknown> | null;
}

@Injectable()
export class AcwService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  private async assertScope(client: PoolClient, user: AuthUser, conversationId: string) {
    const scope = agentScopeSql(user, 'cv', 2);
    const res = await client.query(
      `SELECT 1 FROM conversation.conversations cv WHERE cv.id = $1 ${scope ? `AND ${scope}` : ''}`,
      scope ? [conversationId, user.userId] : [conversationId],
    );
    if (!res.rows[0]) throw new NotFoundException(`Conversación ${conversationId} no encontrada o fuera de tu alcance`);
  }

  /** Borrador extractivo + sugerencias estructuradas con su evidencia (referencias, no copias). */
  private async buildDraft(client: PoolClient, conversationId: string) {
    const conv = await client.query<{ detected_intent: string | null; status: string; channel_type: string }>(
      `SELECT detected_intent, status::text, channel_type::text FROM conversation.conversations WHERE id = $1`,
      [conversationId],
    );
    const c = conv.rows[0];
    const msgs = await client.query<{ id: string; direction: string; body_text: string | null }>(
      `SELECT id, direction::text, body_text FROM conversation.messages
       WHERE conversation_id = $1 AND direction IN ('INBOUND','OUTBOUND') ORDER BY sent_at ASC`,
      [conversationId],
    );
    const wi = await client.query<{ id: string; title: string; status: string }>(
      `SELECT id, title, status::text FROM cases.work_items WHERE conversation_id = $1 AND status NOT IN ('RESOLVED','CLOSED','CANCELLED')`,
      [conversationId],
    );
    const inbound = msgs.rows.filter((m) => m.direction === 'INBOUND');
    const outbound = msgs.rows.filter((m) => m.direction === 'OUTBOUND');
    const first = inbound[0];
    const last = outbound[outbound.length - 1];
    const text = [
      `Canal: ${c.channel_type}. Motivo detectado: ${c.detected_intent ?? 'no clasificado'}. Estado: ${c.status}.`,
      `El cliente consultó: "${first?.body_text?.slice(0, 200) ?? 'sin mensajes del cliente registrados'}".`,
      `Última respuesta del asesor: "${last?.body_text?.slice(0, 200) ?? 'sin respuesta registrada'}".`,
      `Mensajes: ${inbound.length} del cliente y ${outbound.length} del asesor.`,
      wi.rows.length > 0 ? `Tareas pendientes: ${wi.rows.map((w) => w.title).join('; ')}.` : 'No hay tareas de seguimiento pendientes.',
    ].join(' ');
    const evidence = {
      reasonCode: c.detected_intent ? { source: 'conversation.detected_intent' } : null,
      firstInboundMessageId: first?.id ?? null,
      lastOutboundMessageId: last?.id ?? null,
      workItemIds: wi.rows.map((w) => w.id),
      messageCounts: { inbound: inbound.length, outbound: outbound.length },
    };
    return {
      text,
      suggestedReason: c.detected_intent ?? null,
      followupTasks: wi.rows.map((w) => ({ workItemId: w.id, title: w.title, status: w.status, source: 'WORK_ITEM' })),
      evidence,
    };
  }

  private async nextVersion(client: PoolClient, user: AuthUser, rec: { id: string }, conversationId: string, v: {
    kind: string; summary: string | null; structured: Record<string, unknown>; evidence: unknown; author: 'SYSTEM' | 'USER';
  }) {
    const n = await client.query<{ n: number }>(
      `SELECT COALESCE(max(version_number), 0)::int + 1 AS n FROM ai.acw_record_versions WHERE acw_record_id = $1`,
      [rec.id],
    );
    await client.query(
      `INSERT INTO ai.acw_record_versions (tenant_id, acw_record_id, conversation_id, version_number, version_kind,
         summary_text, structured, evidence, author_type, author_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10)`,
      [user.tenantId, rec.id, conversationId, n.rows[0].n, v.kind, v.summary, JSON.stringify(v.structured),
        JSON.stringify(v.evidence ?? []), v.author, v.author === 'USER' ? user.userId : null],
    );
    return n.rows[0].n;
  }

  /** Valida que los mensajes citados como evidencia pertenezcan a esta conversación. */
  private async assertEvidence(client: PoolClient, conversationId: string, structured?: z.infer<typeof structuredSchema>) {
    const ids = (structured?.commitments ?? []).map((c) => c.evidenceMessageId).filter((x): x is string => Boolean(x));
    if (!ids.length) return;
    const r = await client.query<{ n: number }>(
      `SELECT count(DISTINCT id)::int AS n FROM conversation.messages WHERE conversation_id = $1 AND id = ANY($2::uuid[])`,
      [conversationId, ids],
    );
    if (r.rows[0].n !== new Set(ids).size) throw new BadRequestException('Un compromiso cita un mensaje que no es de esta conversación');
  }

  async upsert(user: AuthUser, body: z.infer<typeof acwSchema>) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        await this.assertScope(client, user, body.conversationId);
        await this.assertEvidence(client, body.conversationId, body.structured);
        const conv = await client.query<{ status: string; resolved_at: string | null; closed_at: string | null }>(
          `SELECT status::text, resolved_at, closed_at FROM conversation.conversations WHERE id = $1 FOR UPDATE`,
          [body.conversationId],
        );
        const status = conv.rows[0].status;

        let rec = (await client.query<AcwRow>(
          `SELECT * FROM ai.acw_records WHERE conversation_id = $1 FOR UPDATE`, [body.conversationId],
        )).rows[0];
        if (rec && rec.approval_status !== 'DRAFT') {
          throw new ConflictException(`El resumen de cierre ya fue ${rec.approval_status === 'REJECTED' ? 'rechazado' : 'confirmado'}; su historial es inmutable`);
        }

        if (!rec) {
          const d = await this.buildDraft(client, body.conversationId);
          rec = (await client.query<AcwRow>(
            `INSERT INTO ai.acw_records (tenant_id, conversation_id, agent_user_id, ai_draft_summary, suggested_disposition,
               followup_tasks_json, reason_code, draft_evidence)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, $5, $7::jsonb) RETURNING *`,
            [user.tenantId, body.conversationId, user.userId, d.text, d.suggestedReason ?? 'SIN_CLASIFICAR',
              JSON.stringify(d.followupTasks), JSON.stringify(d.evidence)],
          )).rows[0];
          await this.nextVersion(client, user, rec, body.conversationId, {
            kind: 'SYSTEM_DRAFT', summary: d.text, author: 'SYSTEM', evidence: d.evidence,
            structured: { reasonCode: d.suggestedReason, followupTasks: d.followupTasks },
          });
        }

        const s = body.structured ?? {};
        const merged = {
          reasonCode: s.reasonCode ?? rec.reason_code,
          subReasonCode: s.subReasonCode ?? rec.sub_reason_code,
          productCode: s.productCode ?? rec.product_code,
          outcomeCode: s.outcomeCode ?? rec.outcome_code,
          commitments: s.commitments ?? rec.commitments_json ?? [],
        };
        const humanTouched = Boolean(body.humanFinalSummary || body.structured || body.finalDisposition);

        if (body.approvalStatus === 'DRAFT') {
          if (!humanTouched) return this.view(rec, null, Boolean(body.acwDurationSec));
          const upd = await client.query<AcwRow>(
            `UPDATE ai.acw_records SET human_final_summary = COALESCE($2, human_final_summary), final_disposition = COALESCE($3, final_disposition),
               reason_code = $4, sub_reason_code = $5, product_code = $6, outcome_code = $7, commitments_json = $8::jsonb, updated_at = now()
             WHERE id = $1 RETURNING *`,
            [rec.id, body.humanFinalSummary ?? null, body.finalDisposition ?? null, merged.reasonCode, merged.subReasonCode,
              merged.productCode, merged.outcomeCode, JSON.stringify(merged.commitments)],
          );
          await this.nextVersion(client, user, rec, body.conversationId, {
            kind: 'HUMAN_EDIT', summary: upd.rows[0].human_final_summary, structured: merged, author: 'USER',
            evidence: (merged.commitments as Array<{ evidenceMessageId?: string }>).map((c) => c.evidenceMessageId).filter(Boolean),
          });
          return this.view(upd.rows[0], null, Boolean(body.acwDurationSec));
        }

        // Confirmación o rechazo: solo tras resolver/cerrar la conversación (la duración se mide desde ahí)
        if (!['RESOLVED', 'CLOSED'].includes(status)) {
          throw new ConflictException('El resumen de cierre se confirma cuando la conversación está resuelta o cerrada');
        }
        if (body.approvalStatus === 'EDITED_ACCEPTED' && !body.humanFinalSummary && !rec.human_final_summary) {
          throw new BadRequestException('Para confirmar con edición envía el texto final (humanFinalSummary)');
        }
        if (body.approvalStatus !== 'REJECTED' && !merged.reasonCode) {
          throw new BadRequestException('Indica el motivo (structured.reasonCode): no hay motivo detectado que confirmar');
        }
        const finalSummary = body.approvalStatus === 'ACCEPTED' ? rec.ai_draft_summary
          : body.approvalStatus === 'EDITED_ACCEPTED' ? (body.humanFinalSummary ?? rec.human_final_summary) : null;
        const editPct = body.approvalStatus === 'EDITED_ACCEPTED' && finalSummary ? editDistancePct(rec.ai_draft_summary, finalSummary) : null;

        const fin = await client.query<AcwRow & { acw_duration_sec: number | null }>(
          `UPDATE ai.acw_records r SET
             approval_status = $2, human_final_summary = $3, final_disposition = COALESCE($4, final_disposition),
             reason_code = $5, sub_reason_code = $6, product_code = $7, outcome_code = $8, commitments_json = $9::jsonb,
             human_edit_distance_pct = $10, acw_completed_at = now(),
             acw_duration_sec = GREATEST(0, extract(epoch FROM now() - COALESCE(cv.resolved_at, cv.closed_at)))::int,
             acw_duration_source = CASE WHEN COALESCE(cv.resolved_at, cv.closed_at) IS NULL THEN NULL ELSE 'SERVER_MEASURED' END,
             updated_at = now()
           FROM conversation.conversations cv
           WHERE r.id = $1 AND cv.id = r.conversation_id RETURNING r.*`,
          [rec.id, body.approvalStatus, finalSummary, body.finalDisposition ?? null, merged.reasonCode, merged.subReasonCode,
            merged.productCode, merged.outcomeCode, JSON.stringify(merged.commitments), editPct],
        );
        const version = await this.nextVersion(client, user, rec, body.conversationId, {
          kind: FINAL_KIND[body.approvalStatus], summary: finalSummary, structured: merged, author: 'USER',
          evidence: (merged.commitments as Array<{ evidenceMessageId?: string }>).map((c) => c.evidenceMessageId).filter(Boolean),
        });
        await client.query(
          `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
           VALUES ($1, 'USER', $2, $3, 'ai.acw_records', $4, $5::jsonb, $6)`,
          [user.tenantId, user.userId, body.approvalStatus === 'REJECTED' ? 'ACW_REJECTED' : 'ACW_APPROVED', rec.id,
            JSON.stringify({ approvalStatus: body.approvalStatus, edited: body.approvalStatus === 'EDITED_ACCEPTED', editDistancePct: editPct,
              acwDurationSec: fin.rows[0].acw_duration_sec, durationSource: 'SERVER_MEASURED', version }),
            user.correlationId],
        );
        return this.view(fin.rows[0], version, Boolean(body.acwDurationSec));
      },
    );
  }

  private view(r: AcwRow, finalVersion: number | null, clientDurationIgnored: boolean) {
    return { ...r, finalVersion, clientDurationIgnored, engineMode: 'ACW_EXTRACTIVO_SIN_LLM' };
  }

  async versions(user: AuthUser, conversationId: string) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        await this.assertScope(client, user, conversationId);
        const r = await client.query(
          `SELECT v.version_number, v.version_kind, v.summary_text, v.structured, v.evidence, v.author_type, v.author_user_id, v.created_at
             FROM ai.acw_record_versions v WHERE v.conversation_id = $1 ORDER BY v.version_number`,
          [conversationId],
        );
        return { items: r.rows };
      },
    );
  }

  /** Mediana y p90 de ACW medidos por el servidor; comparación solo contra una línea base declarada. */
  async metrics(user: AuthUser, q: z.infer<typeof metricsQuery>) {
    const to = q.to ? new Date(q.to) : new Date();
    const from = q.from ? new Date(q.from) : new Date(to.getTime() - 30 * 86_400_000);
    if (from >= to) throw new BadRequestException('El rango de fechas es inválido');
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const r = await client.query<{ d: number }>(
          `SELECT acw_duration_sec AS d FROM ai.acw_records
            WHERE acw_duration_source = 'SERVER_MEASURED' AND approval_status <> 'DRAFT' AND acw_duration_sec IS NOT NULL
              AND acw_completed_at >= $1 AND acw_completed_at < $2 ORDER BY acw_duration_sec`,
          [from, to],
        );
        const legacy = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ai.acw_records
            WHERE acw_duration_source IS DISTINCT FROM 'SERVER_MEASURED' AND acw_duration_sec IS NOT NULL
              AND acw_completed_at >= $1 AND acw_completed_at < $2`,
          [from, to],
        );
        const sorted = r.rows.map((x) => Number(x.d));
        const median = nearestRank(sorted, 0.5);
        const p90 = nearestRank(sorted, 0.9);
        const latest = async (kpi: AcwBaseline['kpiCode']): Promise<AcwBaseline | null> => {
          const b = await client.query<{ baseline_value: string; method: string; source: string; valid_from: Date }>(
            `SELECT baseline_value, method, source, valid_from FROM analytics.kpi_baselines
              WHERE kpi_code = $1 AND valid_from <= $2 ORDER BY valid_from DESC, created_at DESC LIMIT 1`,
            [kpi, to],
          );
          const x = b.rows[0];
          return x ? { kpiCode: kpi, value: Number(x.baseline_value), method: x.method, source: x.source, validFrom: x.valid_from.toISOString() } : null;
        };
        return {
          window: { from: from.toISOString(), to: to.toISOString() },
          durationSource: 'SERVER_MEASURED',
          percentileMethod: 'NEAREST_RANK',
          n: sorted.length,
          medianSec: median,
          p90Sec: p90,
          excludedClientReported: legacy.rows[0].n,
          comparisons: [
            compareWithBaseline('ACW_MEDIAN_SEC', median, await latest('ACW_MEDIAN_SEC')),
            compareWithBaseline('ACW_P90_SEC', p90, await latest('ACW_P90_SEC')),
          ],
        };
      },
    );
  }

  async declareBaseline(user: AuthUser, b: z.infer<typeof baselineSchema>) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const r = await client.query(
          `INSERT INTO analytics.kpi_baselines (tenant_id, kpi_code, baseline_value, unit, method, source, valid_from, declared_by)
           VALUES ($1, $2, $3, 'SECONDS', $4, $5, COALESCE($6::timestamptz, now()), $7) RETURNING *`,
          [user.tenantId, b.kpiCode, b.baselineValue, b.method, b.source, b.validFrom ?? null, user.userId],
        );
        await client.query(
          `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
           VALUES ($1, 'USER', $2, 'KPI_BASELINE_DECLARED', 'analytics.kpi_baselines', $3, $4::jsonb, $5)`,
          [user.tenantId, user.userId, r.rows[0].id, JSON.stringify({ kpiCode: b.kpiCode, baselineValue: b.baselineValue, source: b.source }), user.correlationId],
        );
        return r.rows[0];
      },
    );
  }

  async listBaselines(user: AuthUser) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => ({
        items: (await client.query(
          `SELECT id, kpi_code, baseline_value, unit, method, source, valid_from, declared_by, created_at
             FROM analytics.kpi_baselines ORDER BY valid_from DESC`,
        )).rows,
      }),
    );
  }
}

const bad = (e: z.ZodError) => new BadRequestException(e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', '));

@ApiTags('AI Agent Assist')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1/ai/acw')
export class AcwController {
  constructor(@Inject(AcwService) private readonly service: AcwService) {}

  @Post('summarize')
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE)
  @ApiOperation({ summary: 'Borrador ACW extractivo, edición estructurada o confirmación (duración medida por el servidor)' })
  summarize(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const p = acwSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.upsert(user, p.data);
  }

  @Get('metrics')
  @RequirePermissions(PERMISSIONS.METRICS_READ)
  @ApiOperation({ summary: 'Mediana y p90 de ACW (servidor) y comparación con línea base declarada, si existe' })
  metrics(@CurrentUser() user: AuthUser, @Query() query: unknown) {
    const p = metricsQuery.safeParse(query);
    if (!p.success) throw bad(p.error);
    return this.service.metrics(user, p.data);
  }

  @Get('baselines')
  @RequirePermissions(PERMISSIONS.METRICS_READ)
  baselines(@CurrentUser() user: AuthUser) {
    return this.service.listBaselines(user);
  }

  @Post('baselines')
  @RequirePermissions(PERMISSIONS.TENANT_SETTINGS_WRITE)
  @ApiOperation({ summary: 'Declara una línea base de ACW (método y fuente obligatorios)' })
  declare(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const p = baselineSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.declareBaseline(user, p.data);
  }

  @Get(':conversationId/versions')
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE, PERMISSIONS.CONVERSATION_MONITOR)
  versions(@CurrentUser() user: AuthUser, @Param('conversationId', ParseUUIDPipe) conversationId: string) {
    return this.service.versions(user, conversationId);
  }
}
