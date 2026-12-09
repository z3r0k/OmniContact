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
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { AuthUser, CurrentUser } from '../../auth/auth.types';
import { PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { DatabaseService } from '../../database/database.service';
import { enqueueDomainEvent } from '../../messaging/domain-events';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { EvaluatedCandidate, evaluateCandidates, loadConversationForRouting, loadPublishedPolicy, loadQueue } from '../../routing/candidates';
import { configSha256, overrideBlockers, rankEligible, ROUTING_ENGINE_ID } from '../../routing/hard-rules';
import { changePresence, heartbeat, heartbeatTimeoutSec as heartbeatTimeoutSecValue } from '../../workforce/presence';
import { setAssignmentSource } from '../../routing/assignment-source';

/**
 * M13 Colas/presencia + M14 Smart Routing (Blueprint §8) — Fase 9.
 *
 * Etapa 1 — reglas duras (src/routing/hard-rules.ts): membresía en la organización, permiso de atención,
 * membresía de cola, canal, idioma, skill certificada, presencia, capacidad (carga EN VIVO), turno,
 * privacidad y jurisdicción. Configurables por versión de política solo donde el Blueprint lo permite;
 * las obligatorias no se pueden relajar.
 * Etapa 2 — puntaje explicable SOLO entre elegibles con variables permitidas (holgura de capacidad y nivel
 * de skill). Sin atributos personales, sin sentimiento, sin desempeño histórico, SIN ML (no aprobado).
 * Fallback determinista a cola; desbordamiento por SLA a overflow_queue_id. Modo sombra: calcula y
 * registra sin asignar, también con una versión de política no publicada.
 * Concurrencia: las decisiones de una organización se serializan (candado transaccional) y la
 * conversación se bloquea FOR UPDATE: dos decisiones simultáneas no asignan dos veces ni superan capacidad.
 */

const decideSchema = z.object({
  conversationId: z.string().uuid(),
  queueId: z.string().uuid().optional(),
  /** Modo sombra: calcula y registra la decisión sin asignar (Blueprint §8.3). */
  shadowMode: z.boolean().default(false),
  /** Solo en modo sombra: evalúa una versión de política no publicada (borrador / sombra). */
  policyVersionId: z.string().uuid().optional(),
});

const overrideSchema = z.object({
  newAgentId: z.string().uuid(),
  reason: z.string().trim().min(5, 'El motivo del cambio manual es obligatorio (mínimo 5 caracteres)'),
});

const presenceSchema = z.object({
  presenceState: z.enum(['AVAILABLE', 'BUSY', 'BREAK', 'TRAINING', 'ACW', 'OFFLINE']),
  maxCapacityScore: z.number().min(1).max(20).optional(),
});

const ROUTABLE_STATES = new Set(['AVAILABLE', 'BUSY']);
const CAN_BE_ASSIGNED_FROM = new Set(['NEW', 'CLASSIFYING', 'BOT_ACTIVE', 'WAITING_HUMAN', 'QUEUED', 'TRANSFERRED', 'REOPENED']);
const ACTIVELY_HANDLED = new Set(['ASSIGNED', 'IN_PROGRESS', 'PENDING_CUSTOMER']);

@Injectable()
export class RoutingService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(RealtimeGateway) private readonly realtime: RealtimeGateway,
  ) {}

  async decide(user: AuthUser, body: z.infer<typeof decideSchema>) {
    if (body.policyVersionId && !body.shadowMode) {
      throw new BadRequestException('Una versión de política no publicada solo puede evaluarse en modo sombra');
    }
    const started = Date.now();
    const result = await this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        // Serializa decisiones de la organización: la carga se recalcula en vivo y nadie la ve a medias
        if (!body.shadowMode) await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('routing:' || $1, 0))`, [user.tenantId]);
        const c = await loadConversationForRouting(client, body.conversationId, !body.shadowMode);
        if (!body.shadowMode) {
          if (c.assigned_user_id && ACTIVELY_HANDLED.has(c.status)) {
            throw new ConflictException('La conversación ya está asignada y en atención; use transferencia u override con motivo');
          }
          if (!CAN_BE_ASSIGNED_FROM.has(c.status) && c.status !== 'FAILED') {
            throw new BadRequestException(`La conversación está en estado ${c.status} y no puede enrutarse`);
          }
        }

        const policy = await loadPublishedPolicy(client, body.policyVersionId);
        if (!policy) {
          throw new BadRequestException(body.policyVersionId ? 'Versión de política no encontrada' : 'No hay una política de enrutamiento publicada en esta organización');
        }
        const cfg = policy.config;

        // Colas candidatas: la indicada, la actual o las activas que atienden el canal (por prioridad).
        const queueIds: string[] = [];
        if (body.queueId) {
          const q = await loadQueue(client, body.queueId, c.channel_type);
          if (!q.facts.servesChannel) throw new BadRequestException(`La cola indicada no atiende el canal ${c.channel_type}`);
          queueIds.push(body.queueId);
        } else if (c.queue_id) queueIds.push(c.queue_id);
        else {
          const qs = await client.query<{ id: string }>(
            `SELECT id FROM workforce.queues
             WHERE is_active = true AND $1::channel.channel_type = ANY(channel_types)
             ORDER BY priority_weight DESC NULLS LAST, name, id LIMIT 5`,
            [c.channel_type],
          );
          queueIds.push(...qs.rows.map((q) => q.id));
        }
        if (queueIds.length === 0) {
          throw new BadRequestException(`No existe una cola activa que atienda el canal ${c.channel_type}`);
        }

        let selectedQueue = queueIds[0];
        let candidates: EvaluatedCandidate[] = [];
        for (const qid of queueIds) {
          const evals = await evaluateCandidates(client, c, qid, cfg);
          if (candidates.length === 0) { candidates = evals; selectedQueue = qid; }
          if (evals.some((e) => e.eligible)) { candidates = evals; selectedQueue = qid; break; }
        }

        // SLA: sin elegibles y espera superada → desbordamiento determinista a la cola de overflow
        let overflowFrom: string | null = null;
        const reasonExtra: string[] = [];
        if (!candidates.some((e) => e.eligible) && cfg.slaOverflow) {
          const q = await loadQueue(client, selectedQueue, c.channel_type);
          if (q.max_wait_sec && c.waited_sec > q.max_wait_sec) {
            reasonExtra.push('SLA_MAX_WAIT_EXCEEDED');
            if (q.overflow_queue_id) {
              const ovQ = await loadQueue(client, q.overflow_queue_id, c.channel_type);
              if (ovQ.facts.servesChannel) {
                overflowFrom = selectedQueue;
                selectedQueue = q.overflow_queue_id;
                candidates = await evaluateCandidates(client, c, selectedQueue, cfg);
                reasonExtra.push('SLA_OVERFLOW_QUEUE');
              } else reasonExtra.push('OVERFLOW_QUEUE_DOES_NOT_SERVE_CHANNEL');
            } else reasonExtra.push('NO_OVERFLOW_QUEUE_CONFIGURED');
          }
        }

        const eligible = rankEligible(candidates);
        const winner = eligible[0] ?? null;
        const fallbackUsed = !winner;
        const reasonCodes = winner
          ? ['HARD_RULES_PASSED', `ELIGIBLE_${eligible.length}_OF_${candidates.length}`, 'HIGHEST_EXPLAINABLE_SCORE']
          : ['NO_ELIGIBLE_AGENT', 'DETERMINISTIC_QUEUE_FALLBACK'];
        reasonCodes.push(...reasonExtra);
        if (candidates.some((x) => x.ruleResults.some((r) => r.rule === 'LANGUAGE' && r.detail.endsWith('_SIN_MAPA_EN_POLITICA')))) {
          reasonCodes.push('LANGUAGE_RULE_NOT_CONFIGURED_IN_POLICY');
        }
        if (policy.declaredModelId && policy.declaredModelId !== ROUTING_ENGINE_ID) reasonCodes.push('POLICY_DECLARED_MODEL_NOT_ENABLED');
        reasonCodes.push(...policy.warnings.map((w) => `POLICY_WARNING_${w}`));

        const policyConfig = { ...cfg, policyStatus: policy.status, declaredModelId: policy.declaredModelId, engine: ROUTING_ENGINE_ID };
        const decision = await client.query<{ id: string }>(
          `INSERT INTO routing.routing_decisions (
             tenant_id, conversation_id, policy_version_id, selected_queue_id, selected_agent_id,
             model_id, model_version, winning_score, allowed_features_used, reason_codes,
             fallback_used, fallback_reason, is_shadow_evaluation, latency_ms,
             policy_config, policy_config_sha256, overflow_from_queue_id, waited_sec_at_decision
           ) VALUES ($1, $2, $3, $4, $5, $6, '2.0', $7, $8::jsonb, $9::text[], $10, $11, $12, $13, $14::jsonb, $15, $16, $17)
           RETURNING *`,
          [
            user.tenantId, c.id, policy.id, selectedQueue, winner?.userId ?? null, ROUTING_ENGINE_ID, winner?.score ?? null,
            JSON.stringify({ features: ['capacity_headroom', 'skill_proficiency_avg'], weights: cfg.scoringWeights }),
            reasonCodes, fallbackUsed,
            fallbackUsed ? 'Ningún asesor cumple las reglas duras; la conversación queda en cola' : null,
            body.shadowMode, Date.now() - started, JSON.stringify(policyConfig), configSha256(cfg), overflowFrom, c.waited_sec,
          ],
        );

        for (const cand of candidates) {
          await client.query(
            `INSERT INTO routing.routing_candidates (
               tenant_id, routing_decision_id, candidate_user_id, candidate_queue_id,
               is_eligible, exclusion_reasons, predicted_score, feature_contributions, rule_results
             ) VALUES ($1, $2, $3, $4, $5, $6::text[], $7, $8::jsonb, $9::jsonb)`,
            [user.tenantId, decision.rows[0].id, cand.userId, selectedQueue, cand.eligible, cand.exclusionReasons, cand.score,
              JSON.stringify(cand.contributions), JSON.stringify(cand.ruleResults)],
          );
        }

        let conversationStatus = c.status;
        let assignedToWinner = false;
        if (!body.shadowMode) {
          if (winner && CAN_BE_ASSIGNED_FROM.has(c.status)) {
            assignedToWinner = true;
            await setAssignmentSource(client, 'SMART_ROUTING');
            const upd = await client.query<{ status: string }>(
              `UPDATE conversation.conversations SET assigned_user_id = $2, queue_id = $3, status = 'ASSIGNED'
               WHERE id = $1 RETURNING status::text`,
              [c.id, winner.userId, selectedQueue],
            );
            conversationStatus = upd.rows[0].status;
          } else {
            const upd = await client.query<{ status: string }>(
              `UPDATE conversation.conversations
               SET queue_id = $2, assigned_user_id = NULL, status = 'QUEUED'
               WHERE id = $1 RETURNING status::text`,
              [c.id, selectedQueue],
            );
            conversationStatus = upd.rows[0].status;
          }
        }

        await client.query(
          `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
           VALUES ($1, 'USER', $2, $3, 'routing.routing_decisions', $4, $5::jsonb, $6)`,
          [
            user.tenantId, user.userId, body.shadowMode ? 'ROUTING_SHADOW_EVALUATION' : 'ROUTING_DECISION_MADE', decision.rows[0].id,
            JSON.stringify({
              conversationId: c.id, selectedQueueId: selectedQueue, selectedAgentId: winner?.userId ?? null, fallbackUsed,
              shadowMode: body.shadowMode, policyVersionId: policy.id, eligible: eligible.length, evaluated: candidates.length, overflowFrom,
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
          candidates: candidates.map(({ usedCapacity: _u, ...x }) => x),
          previousAgentId: body.shadowMode ? null : c.assigned_user_id,
        };
      },
    );

    if (!body.shadowMode) {
      await this.realtime.emitConversationEvent(user.tenantId, body.conversationId, 'routing.decision', {
        decisionId: result.decision.id,
        selectedAgentId: result.selectedAgent?.userId ?? null,
      });
      await this.realtime.emitConversationEvent(user.tenantId, body.conversationId, result.selectedAgent ? 'conversation.assigned' : 'conversation.updated', {
        status: result.conversationStatus, assignedUserId: result.selectedAgent?.userId ?? null, source: 'ROUTING',
      });
      const prev = result.previousAgentId;
      if (prev && prev !== (result.selectedAgent?.userId ?? null)) {
        await this.realtime.emitToUser(user.tenantId, prev, 'conversation.unassigned', { conversationId: body.conversationId, reason: 'ROUTING' });
      }
    }
    const { previousAgentId: _p, ...out } = result;
    return out;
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
          `SELECT rc.candidate_user_id, u.full_name, rc.is_eligible, rc.exclusion_reasons, rc.predicted_score, rc.feature_contributions, rc.rule_results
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

  /** Decisiones de una conversación (las más recientes primero) para explicar la asignación en el escritorio. */
  async listForConversation(user: AuthUser, conversationId: string) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const r = await client.query(
          `SELECT rd.id, rd.decided_at, rd.is_shadow_evaluation, rd.fallback_used, rd.reason_codes, rd.winning_score,
                  rd.model_id, rd.policy_version_id, rd.overflow_from_queue_id, q.name AS selected_queue_name, u.full_name AS selected_agent_name,
                  (SELECT count(*) FROM routing.routing_candidates rc WHERE rc.routing_decision_id = rd.id)::int AS evaluated,
                  (SELECT count(*) FROM routing.routing_candidates rc WHERE rc.routing_decision_id = rd.id AND rc.is_eligible)::int AS eligible,
                  (SELECT json_agg(json_build_object('by', ou.full_name, 'reason', ro.override_reason, 'at', ro.overridden_at) ORDER BY ro.overridden_at)
                     FROM routing.routing_overrides ro JOIN iam.users ou ON ou.id = ro.override_by_user_id WHERE ro.routing_decision_id = rd.id) AS overrides
             FROM routing.routing_decisions rd
             LEFT JOIN workforce.queues q ON q.tenant_id = rd.tenant_id AND q.id = rd.selected_queue_id
             LEFT JOIN iam.users u ON u.id = rd.selected_agent_id
            WHERE rd.conversation_id = $1 ORDER BY rd.decided_at DESC LIMIT 20`,
          [conversationId],
        );
        return { items: r.rows };
      },
    );
  }

  async override(user: AuthUser, decisionId: string, body: z.infer<typeof overrideSchema>) {
    const res = await this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('routing:' || $1, 0))`, [user.tenantId]);
        const d = await client.query<{ conversation_id: string; selected_queue_id: string | null; policy_version_id: string; is_shadow_evaluation: boolean }>(
          `SELECT conversation_id, selected_queue_id, policy_version_id, is_shadow_evaluation FROM routing.routing_decisions WHERE id = $1`,
          [decisionId],
        );
        if (!d.rows[0]) throw new NotFoundException(`Decisión de enrutamiento ${decisionId} no encontrada`);
        if (d.rows[0].is_shadow_evaluation) throw new BadRequestException('Una evaluación en modo sombra no admite override');
        const { conversation_id, selected_queue_id } = d.rows[0];
        const conv = await loadConversationForRouting(client, conversation_id, true);
        if (['RESOLVED', 'CLOSED', 'ABANDONED'].includes(conv.status)) throw new ConflictException(`La conversación está ${conv.status}`);
        const policy = await loadPublishedPolicy(client, d.rows[0].policy_version_id);
        if (!policy) throw new BadRequestException('La versión de política de la decisión ya no existe');

        const [target] = await evaluateCandidates(client, conv, selected_queue_id, policy.config, [body.newAgentId]);
        if (!target) throw new BadRequestException('El asesor elegido no existe');
        // §8.3: el override puede saltar disponibilidad/capacidad con motivo, NUNCA las demás reglas duras.
        const blockers = overrideBlockers(target.ruleResults);
        if (blockers.length) {
          throw new BadRequestException(`No se puede asignar: el asesor no cumple reglas duras (${blockers.map((b) => b.detail).join(', ')})`);
        }
        const bypassed = target.ruleResults.filter((r) => r.outcome === 'FAIL').map((r) => r.detail);
        const previousAgentId = conv.assigned_user_id;

        const ov = await client.query(
          `INSERT INTO routing.routing_overrides (tenant_id, routing_decision_id, conversation_id, override_by_user_id, new_queue_id, new_agent_id, override_reason)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
          [user.tenantId, decisionId, conversation_id, user.userId, selected_queue_id, body.newAgentId, body.reason],
        );
        await setAssignmentSource(client, 'SUPERVISOR_ASSIGN');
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
          [user.tenantId, user.userId, ov.rows[0].id, JSON.stringify({ decisionId, newAgentId: body.newAgentId, previousAgentId, bypassedRules: bypassed }), body.reason, user.correlationId],
        );
        await enqueueDomainEvent(client, user.tenantId, 'ConversationAssigned', conversation_id, {
          conversationId: conversation_id, assignedUserId: body.newAgentId, queueId: selected_queue_id ?? null, source: 'OVERRIDE', actorId: user.userId,
        });
        return { ...ov.rows[0], bypassedRules: bypassed, previousAgentId };
      },
    );
    await this.realtime.emitConversationEvent(user.tenantId, res.conversation_id, 'conversation.assigned', {
      assignedUserId: body.newAgentId, source: 'OVERRIDE',
    });
    if (res.previousAgentId && res.previousAgentId !== body.newAgentId) {
      await this.realtime.emitToUser(user.tenantId, res.previousAgentId, 'conversation.unassigned', {
        conversationId: res.conversation_id, reason: 'OVERRIDE',
      });
    }
    return res;
  }

  /** M13: el asesor registra su presencia; se recalcula su carga real desde las conversaciones abiertas. */
  async setPresence(user: AuthUser, body: z.infer<typeof presenceSchema>) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        // Historial de presencia medido por el servidor (cierra el intervalo anterior)
        const transition = await changePresence(client, user.tenantId, user.userId, body.presenceState, 'AGENT_DESKTOP');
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
        return { ...snap.rows[0], presenceChanged: transition.changed, heartbeatTimeoutSec: heartbeatTimeoutSecValue() };
      },
    );
  }

  /** Latido del escritorio: mantiene vigente la presencia; sin latidos, el worker la cierra. */
  presenceHeartbeat(user: AuthUser) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => ({ ...(await heartbeat(client, user.tenantId, user.userId)), heartbeatTimeoutSec: heartbeatTimeoutSecValue() }),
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

  @Get('routing/conversations/:conversationId/decisions')
  @RequirePermissions(PERMISSIONS.CONVERSATION_MONITOR, PERMISSIONS.ROUTING_OVERRIDE)
  @ApiOperation({ summary: 'Historial explicable de decisiones de una conversación (supervisión)' })
  listForConversation(@CurrentUser() user: AuthUser, @Param('conversationId') conversationId: string) {
    return this.service.listForConversation(user, conversationId);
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

  @Post('workforce/presence/heartbeat')
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE)
  @ApiOperation({ summary: 'Latido del escritorio del asesor (mantiene vigente su presencia)' })
  presenceHeartbeat(@CurrentUser() user: AuthUser) {
    return this.service.presenceHeartbeat(user);
  }
}

@Module({
  controllers: [RoutingController],
  providers: [RoutingService],
  exports: [RoutingService],
})
export class RoutingModule {}
