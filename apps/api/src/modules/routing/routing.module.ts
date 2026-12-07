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
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { AuthUser, CurrentUser } from '../../auth/auth.types';
import { PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { DatabaseService } from '../../database/database.service';
import { enqueueDomainEvent } from '../../messaging/domain-events';
import { RealtimeGateway } from '../../realtime/realtime.gateway';

/**
 * M13 Colas/presencia + M14 Smart Routing (Blueprint §8).
 *
 * Etapa 1 — reglas duras no negociables: membresía activa en la cola, presencia
 * enrutable, capacidad disponible, capacidad por canal y skills certificadas
 * requeridas por la cola.
 * Etapa 2 — puntaje explicable SOLO entre elegibles con variables permitidas
 * (carga y nivel de skill). No se usan atributos personales, sentimiento ni
 * desempeño histórico sin ajuste (§8.1). Si no hay elegibles: fallback
 * determinista a cola (QUEUED) registrando el motivo.
 */

const ROUTING_MODEL_ID = 'RULES_HARD_FILTER_V1';
const ALLOWED_FEATURES = ['capacity_headroom', 'skill_proficiency_avg'];
const SCORE_WEIGHTS = { capacityHeadroom: 0.6, skillProficiency: 0.4 };

const decideSchema = z.object({
  conversationId: z.string().uuid(),
  queueId: z.string().uuid().optional(),
  /** Modo sombra: calcula y registra la decisión sin asignar (Blueprint §8.3). */
  shadowMode: z.boolean().default(false),
});

const overrideSchema = z.object({
  newAgentId: z.string().uuid(),
  reason: z.string().min(5, 'El motivo del cambio manual es obligatorio (mínimo 5 caracteres)'),
});

const presenceSchema = z.object({
  presenceState: z.enum(['AVAILABLE', 'BUSY', 'BREAK', 'TRAINING', 'ACW', 'OFFLINE']),
  maxCapacityScore: z.number().min(1).max(20).optional(),
});

const ROUTABLE_STATES = new Set(['AVAILABLE', 'BUSY']);
const CAN_BE_ASSIGNED_FROM = new Set(['NEW', 'CLASSIFYING', 'BOT_ACTIVE', 'WAITING_HUMAN', 'QUEUED', 'TRANSFERRED', 'REOPENED']);
const CAN_BE_QUEUED_FROM = new Set([
  'NEW', 'CLASSIFYING', 'BOT_ACTIVE', 'WAITING_HUMAN', 'ASSIGNED', 'IN_PROGRESS', 'PENDING_CUSTOMER', 'TRANSFERRED', 'REOPENED', 'FAILED',
]);

interface CandidateEval {
  userId: string;
  fullName: string;
  eligible: boolean;
  exclusionReasons: string[];
  score: number | null;
  contributions: Record<string, number>;
}

@Injectable()
export class RoutingService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(RealtimeGateway) private readonly realtime: RealtimeGateway,
  ) {}

  /** Evalúa a todos los miembros de la cola contra las reglas duras y calcula puntaje explicable. */
  async evaluateCandidates(client: PoolClient, queueId: string, channelType: string): Promise<CandidateEval[]> {
    const queue = await client.query<{ required_skill_ids: string[] | null }>(
      `SELECT required_skill_ids FROM workforce.queues WHERE id = $1 AND is_active = true`,
      [queueId],
    );
    if (!queue.rows[0]) throw new NotFoundException('La cola indicada no existe o está inactiva');
    const required = queue.rows[0].required_skill_ids ?? [];

    const members = await client.query<{
      user_id: string;
      full_name: string;
      membership_status: string;
      max_concurrent_chats: number | null;
      max_concurrent_emails: number | null;
      max_concurrent_calls: number | null;
      presence_state: string | null;
      is_routable: boolean | null;
      used_capacity_score: string | null;
      max_capacity_score: string | null;
      certified_skill_ids: string[] | null;
      avg_proficiency: string | null;
    }>(
      `SELECT qm.user_id, u.full_name, m.membership_status,
              qm.max_concurrent_chats, qm.max_concurrent_emails, qm.max_concurrent_calls,
              snap.presence_state, snap.is_routable, snap.used_capacity_score, snap.max_capacity_score,
              sk.certified_skill_ids, sk.avg_proficiency
       FROM workforce.queue_members qm
       JOIN iam.user_tenant_memberships m ON m.tenant_id = qm.tenant_id AND m.user_id = qm.user_id
       JOIN iam.users u ON u.id = qm.user_id
       LEFT JOIN LATERAL (
         SELECT s.presence_state, s.is_routable, s.used_capacity_score, s.max_capacity_score
         FROM workforce.agent_capacity_snapshots s
         WHERE s.tenant_id = qm.tenant_id AND s.user_id = qm.user_id
         ORDER BY s.captured_at DESC LIMIT 1
       ) snap ON true
       LEFT JOIN LATERAL (
         SELECT array_agg(us.skill_id) FILTER (WHERE us.is_certified AND (us.certified_until IS NULL OR us.certified_until > now())) AS certified_skill_ids,
                avg(us.proficiency_level) FILTER (WHERE us.skill_id = ANY($2::uuid[])) AS avg_proficiency
         FROM workforce.user_skills us
         WHERE us.tenant_id = qm.tenant_id AND us.user_id = qm.user_id
       ) sk ON true
       WHERE qm.queue_id = $1 AND qm.is_active = true`,
      [queueId, required],
    );

    return members.rows.map((r) => {
      const reasons: string[] = [];
      if (r.membership_status !== 'ACTIVE') reasons.push('MEMBRESIA_INACTIVA');
      if (!r.presence_state) reasons.push('SIN_REGISTRO_DE_PRESENCIA');
      else if (!ROUTABLE_STATES.has(r.presence_state) || r.is_routable === false) reasons.push(`NO_DISPONIBLE_${r.presence_state}`);
      const used = Number(r.used_capacity_score ?? 0);
      const max = Number(r.max_capacity_score ?? 0);
      if (r.presence_state && max > 0 && used >= max) reasons.push('CAPACIDAD_COMPLETA');
      const channelCap =
        channelType === 'TELEPHONY' || channelType === 'VOICEBOT'
          ? r.max_concurrent_calls
          : channelType === 'EMAIL'
            ? r.max_concurrent_emails
            : r.max_concurrent_chats;
      if (channelCap !== null && channelCap <= 0) reasons.push(`SIN_CAPACIDAD_PARA_${channelType}`);
      const certified = new Set(r.certified_skill_ids ?? []);
      const missing = required.filter((id) => !certified.has(id));
      if (missing.length > 0) reasons.push(`FALTA_SKILL_CERTIFICADA(${missing.length})`);

      const eligible = reasons.length === 0;
      const headroom = max > 0 ? Math.max(0, 1 - used / max) : 0;
      const proficiency = r.avg_proficiency ? Number(r.avg_proficiency) / 5 : required.length === 0 ? 1 : 0;
      const contributions = {
        capacity_headroom: Number((headroom * SCORE_WEIGHTS.capacityHeadroom).toFixed(4)),
        skill_proficiency_avg: Number((proficiency * SCORE_WEIGHTS.skillProficiency).toFixed(4)),
      };
      return {
        userId: r.user_id,
        fullName: r.full_name,
        eligible,
        exclusionReasons: reasons,
        score: eligible ? Number((contributions.capacity_headroom + contributions.skill_proficiency_avg).toFixed(4)) : null,
        contributions,
      };
    });
  }

  async decide(user: AuthUser, body: z.infer<typeof decideSchema>) {
    const started = Date.now();
    const result = await this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const conv = await client.query<{ id: string; status: string; channel_type: string; queue_id: string | null }>(
          `SELECT id, status::text, channel_type::text, queue_id FROM conversation.conversations WHERE id = $1`,
          [body.conversationId],
        );
        if (!conv.rows[0]) throw new NotFoundException(`Conversación ${body.conversationId} no encontrada`);
        const c = conv.rows[0];
        if (!body.shadowMode && !CAN_BE_ASSIGNED_FROM.has(c.status) && !CAN_BE_QUEUED_FROM.has(c.status)) {
          throw new BadRequestException(`La conversación está en estado ${c.status} y no puede enrutarse`);
        }

        const policy = await client.query<{ id: string }>(
          `SELECT id FROM routing.routing_policy_versions
           WHERE status = 'PUBLISHED' ORDER BY published_at DESC NULLS LAST, version_number DESC LIMIT 1`,
        );
        if (!policy.rows[0]) {
          throw new BadRequestException('No hay una política de enrutamiento publicada en esta organización');
        }

        // Colas candidatas: la indicada, la actual o las activas que atienden el canal (por prioridad).
        const queueIds: string[] = [];
        if (body.queueId) queueIds.push(body.queueId);
        else if (c.queue_id) queueIds.push(c.queue_id);
        else {
          const qs = await client.query<{ id: string }>(
            `SELECT id FROM workforce.queues
             WHERE is_active = true AND $1::channel.channel_type = ANY(channel_types)
             ORDER BY priority_weight DESC NULLS LAST, name LIMIT 5`,
            [c.channel_type],
          );
          queueIds.push(...qs.rows.map((q) => q.id));
        }
        if (queueIds.length === 0) {
          throw new BadRequestException(`No existe una cola activa que atienda el canal ${c.channel_type}`);
        }

        let selectedQueue = queueIds[0];
        let candidates: CandidateEval[] = [];
        for (const qid of queueIds) {
          const evals = await this.evaluateCandidates(client, qid, c.channel_type);
          if (candidates.length === 0) {
            candidates = evals;
            selectedQueue = qid;
          }
          if (evals.some((e) => e.eligible)) {
            candidates = evals;
            selectedQueue = qid;
            break;
          }
        }

        const eligible = candidates.filter((e) => e.eligible).sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
        const winner = eligible[0] ?? null;
        const fallbackUsed = !winner;
        const reasonCodes = winner
          ? ['HARD_RULES_PASSED', `ELIGIBLE_${eligible.length}_OF_${candidates.length}`, 'HIGHEST_EXPLAINABLE_SCORE']
          : ['NO_ELIGIBLE_AGENT', 'DETERMINISTIC_QUEUE_FALLBACK'];

        const decision = await client.query<{ id: string }>(
          `INSERT INTO routing.routing_decisions (
             tenant_id, conversation_id, policy_version_id, selected_queue_id, selected_agent_id,
             model_id, model_version, winning_score, allowed_features_used, reason_codes,
             fallback_used, fallback_reason, is_shadow_evaluation, latency_ms
           ) VALUES ($1, $2, $3, $4, $5, $6, '1.0', $7, $8::jsonb, $9::text[], $10, $11, $12, $13)
           RETURNING *`,
          [
            user.tenantId,
            c.id,
            policy.rows[0].id,
            selectedQueue,
            winner?.userId ?? null,
            ROUTING_MODEL_ID,
            winner?.score ?? null,
            JSON.stringify({ features: ALLOWED_FEATURES, weights: SCORE_WEIGHTS }),
            reasonCodes,
            fallbackUsed,
            fallbackUsed ? 'Ningún asesor cumple las reglas duras; la conversación queda en cola' : null,
            body.shadowMode,
            Date.now() - started,
          ],
        );

        for (const cand of candidates) {
          await client.query(
            `INSERT INTO routing.routing_candidates (
               tenant_id, routing_decision_id, candidate_user_id, candidate_queue_id,
               is_eligible, exclusion_reasons, predicted_score, feature_contributions
             ) VALUES ($1, $2, $3, $4, $5, $6::text[], $7, $8::jsonb)`,
            [
              user.tenantId,
              decision.rows[0].id,
              cand.userId,
              selectedQueue,
              cand.eligible,
              cand.exclusionReasons,
              cand.score,
              JSON.stringify(cand.contributions),
            ],
          );
        }

        let conversationStatus = c.status;
        let assignedToWinner = false;
        if (!body.shadowMode) {
          if (winner && CAN_BE_ASSIGNED_FROM.has(c.status)) {
            assignedToWinner = true;
            const upd = await client.query<{ status: string }>(
              `UPDATE conversation.conversations SET assigned_user_id = $2, queue_id = $3, status = 'ASSIGNED'
               WHERE id = $1 RETURNING status::text`,
              [c.id, winner.userId, selectedQueue],
            );
            conversationStatus = upd.rows[0].status;
          } else if (CAN_BE_QUEUED_FROM.has(c.status)) {
            const upd = await client.query<{ status: string }>(
              `UPDATE conversation.conversations
               SET queue_id = $2, assigned_user_id = NULL,
                   status = CASE WHEN status = 'QUEUED' THEN status ELSE 'QUEUED' END
               WHERE id = $1 RETURNING status::text`,
              [c.id, selectedQueue],
            );
            conversationStatus = upd.rows[0].status;
          }
        }

        await client.query(
          `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
           VALUES ($1, 'USER', $2, 'ROUTING_DECISION_MADE', 'routing.routing_decisions', $3, $4::jsonb, $5)`,
          [
            user.tenantId,
            user.userId,
            decision.rows[0].id,
            JSON.stringify({
              conversationId: c.id,
              selectedQueueId: selectedQueue,
              selectedAgentId: winner?.userId ?? null,
              fallbackUsed,
              shadowMode: body.shadowMode,
              eligible: eligible.length,
              evaluated: candidates.length,
            }),
            user.correlationId,
          ],
        );
        if (!body.shadowMode) {
          await enqueueDomainEvent(client, user.tenantId, 'RoutingDecisionMade', c.id, {
            decisionId: decision.rows[0].id, conversationId: c.id, selectedAgentId: winner?.userId ?? null,
            selectedQueueId: selectedQueue ?? null, fallbackUsed, actorId: user.userId,
          });
          if (assignedToWinner && winner) {
            await enqueueDomainEvent(client, user.tenantId, 'ConversationAssigned', c.id, {
              conversationId: c.id, assignedUserId: winner.userId, queueId: selectedQueue ?? null, source: 'ROUTING', actorId: user.userId,
            });
          }
        }

        return {
          decision: decision.rows[0],
          conversationStatus,
          selectedAgent: winner ? { userId: winner.userId, fullName: winner.fullName, score: winner.score } : null,
          candidates,
        };
      },
    );

    if (!body.shadowMode) {
      await this.realtime.emitConversationEvent(user.tenantId, body.conversationId, 'routing.decision', {
        decisionId: result.decision.id,
        selectedAgentId: result.selectedAgent?.userId ?? null,
      });
    }
    return result;
  }

  async getDecision(user: AuthUser, id: string) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const d = await client.query(
          `SELECT rd.*, q.name AS selected_queue_name, u.full_name AS selected_agent_name
           FROM routing.routing_decisions rd
           LEFT JOIN workforce.queues q ON q.tenant_id = rd.tenant_id AND q.id = rd.selected_queue_id
           LEFT JOIN iam.users u ON u.id = rd.selected_agent_id
           WHERE rd.id = $1`,
          [id],
        );
        if (!d.rows[0]) throw new NotFoundException(`Decisión de enrutamiento ${id} no encontrada`);
        const cands = await client.query(
          `SELECT rc.candidate_user_id, u.full_name, rc.is_eligible, rc.exclusion_reasons, rc.predicted_score, rc.feature_contributions
           FROM routing.routing_candidates rc JOIN iam.users u ON u.id = rc.candidate_user_id
           WHERE rc.routing_decision_id = $1 ORDER BY rc.is_eligible DESC, rc.predicted_score DESC NULLS LAST`,
          [id],
        );
        const overrides = await client.query(
          `SELECT ro.*, u.full_name AS override_by_name FROM routing.routing_overrides ro
           JOIN iam.users u ON u.id = ro.override_by_user_id
           WHERE ro.routing_decision_id = $1 ORDER BY ro.overridden_at DESC`,
          [id],
        );
        return { decision: d.rows[0], candidates: cands.rows, overrides: overrides.rows };
      },
    );
  }

  async override(user: AuthUser, decisionId: string, body: z.infer<typeof overrideSchema>) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const d = await client.query<{ conversation_id: string; selected_queue_id: string | null; channel_type: string }>(
          `SELECT rd.conversation_id, rd.selected_queue_id, cv.channel_type::text
           FROM routing.routing_decisions rd
           JOIN conversation.conversations cv ON cv.tenant_id = rd.tenant_id AND cv.id = rd.conversation_id
           WHERE rd.id = $1`,
          [decisionId],
        );
        if (!d.rows[0]) throw new NotFoundException(`Decisión de enrutamiento ${decisionId} no encontrada`);
        const { conversation_id, selected_queue_id, channel_type } = d.rows[0];

        if (selected_queue_id) {
          const evals = await this.evaluateCandidates(client, selected_queue_id, channel_type);
          const target = evals.find((e) => e.userId === body.newAgentId);
          if (!target) throw new BadRequestException('El asesor elegido no es miembro de la cola de esta conversación');
          // §8.3: el override puede saltar disponibilidad/capacidad con motivo, pero NUNCA la skill requerida.
          if (target.exclusionReasons.some((r) => r.startsWith('FALTA_SKILL') || r === 'MEMBRESIA_INACTIVA')) {
            throw new BadRequestException(
              `No se puede asignar: el asesor no cumple una regla dura (${target.exclusionReasons.join(', ')})`,
            );
          }
        }

        const ov = await client.query(
          `INSERT INTO routing.routing_overrides (tenant_id, routing_decision_id, conversation_id, override_by_user_id, new_queue_id, new_agent_id, override_reason)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
          [user.tenantId, decisionId, conversation_id, user.userId, selected_queue_id, body.newAgentId, body.reason],
        );
        await client.query(
          `UPDATE conversation.conversations
           SET assigned_user_id = $2,
               status = CASE WHEN status IN ('NEW','CLASSIFYING','BOT_ACTIVE','WAITING_HUMAN','QUEUED','TRANSFERRED','REOPENED') THEN 'ASSIGNED' ELSE status END
           WHERE id = $1`,
          [conversation_id, body.newAgentId],
        );
        await client.query(
          `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, correlation_id)
           VALUES ($1, 'USER', $2, 'ROUTING_OVERRIDE', 'routing.routing_overrides', $3, $4::jsonb, $5, $6)`,
          [user.tenantId, user.userId, ov.rows[0].id, JSON.stringify({ decisionId, newAgentId: body.newAgentId }), body.reason, user.correlationId],
        );
        await enqueueDomainEvent(client, user.tenantId, 'ConversationAssigned', conversation_id, {
          conversationId: conversation_id, assignedUserId: body.newAgentId, queueId: selected_queue_id ?? null, source: 'OVERRIDE', actorId: user.userId,
        });
        return ov.rows[0];
      },
    );
  }

  /** M13: el asesor registra su presencia; se recalcula su carga real desde las conversaciones abiertas. */
  async setPresence(user: AuthUser, body: z.infer<typeof presenceSchema>) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const load = await client.query<{ voice: number; chat: number; email: number }>(
          `SELECT
             count(*) FILTER (WHERE channel_type IN ('TELEPHONY','VOICEBOT'))::int AS voice,
             count(*) FILTER (WHERE channel_type IN ('WHATSAPP','WEB_CHAT','OTHER'))::int AS chat,
             count(*) FILTER (WHERE channel_type = 'EMAIL')::int AS email
           FROM conversation.conversations
           WHERE assigned_user_id = $1 AND status IN ('ASSIGNED','IN_PROGRESS','PENDING_CUSTOMER')`,
          [user.userId],
        );
        const prev = await client.query<{ max_capacity_score: string }>(
          `SELECT max_capacity_score FROM workforce.agent_capacity_snapshots WHERE user_id = $1 ORDER BY captured_at DESC LIMIT 1`,
          [user.userId],
        );
        const l = load.rows[0];
        const used = l.voice * 1 + l.chat * 0.5 + l.email * 0.25;
        const max = body.maxCapacityScore ?? Number(prev.rows[0]?.max_capacity_score ?? 3);
        const routable = ROUTABLE_STATES.has(body.presenceState) && used < max;
        const snap = await client.query(
          `INSERT INTO workforce.agent_capacity_snapshots (
             tenant_id, user_id, presence_state, active_voice_count, active_chat_count, active_email_count,
             max_capacity_score, used_capacity_score, is_routable
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
          [user.tenantId, user.userId, body.presenceState, l.voice, l.chat, l.email, max, used, routable],
        );
        void this.realtime.emitToMonitors(
          user.tenantId,
          'presence.updated',
          { userId: user.userId, presenceState: body.presenceState, isRoutable: routable },
          user.userId,
        );
        return snap.rows[0];
      },
    );
  }
}

@ApiTags('Smart Routing, Colas y Presencia')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1')
export class RoutingController {
  constructor(@Inject(RoutingService) private readonly service: RoutingService) {}

  @Post('routing/decisions')
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE, PERMISSIONS.ROUTING_OVERRIDE)
  @ApiOperation({ summary: 'Enruta una conversación: reglas duras + puntaje explicable + fallback a cola' })
  decide(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const parsed = decideSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.decide(user, parsed.data);
  }

  @Get('routing/decisions/:id')
  @RequirePermissions(PERMISSIONS.CONVERSATION_MONITOR, PERMISSIONS.ROUTING_OVERRIDE)
  @ApiOperation({ summary: 'Detalle explicable: candidatos, exclusiones, puntaje y overrides' })
  get(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.getDecision(user, id);
  }

  @Post('routing/decisions/:id/override')
  @RequirePermissions(PERMISSIONS.ROUTING_OVERRIDE)
  @ApiOperation({ summary: 'Cambio manual de asignación con motivo obligatorio y auditoría' })
  override(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    const parsed = overrideSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.override(user, id, parsed.data);
  }

  @Post('workforce/presence')
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE)
  @ApiOperation({ summary: 'Registra el estado de presencia del asesor y su carga real' })
  presence(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const parsed = presenceSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.setPresence(user, parsed.data);
  }
}

@Module({
  controllers: [RoutingController],
  providers: [RoutingService],
  exports: [RoutingService],
})
export class RoutingModule {}
