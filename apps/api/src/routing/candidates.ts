import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PoolClient } from 'pg';
import { PERMISSIONS } from '../auth/permissions';
import {
  CandidateFacts,
  ConversationFacts,
  evaluateCandidate,
  HardRulesConfig,
  parseHardRulesConfig,
  QueueFacts,
  RuleResult,
  weightedLoad,
} from './hard-rules';

/**
 * Fase 9 — Carga de hechos para las reglas duras, en la transacción del llamador (RLS del tenant).
 * La carga se calcula EN VIVO desde las conversaciones abiertas (no desde la última instantánea de
 * presencia), para que dos decisiones seguidas no superen la capacidad.
 */
export interface EvaluatedCandidate {
  userId: string;
  fullName: string;
  eligible: boolean;
  exclusionReasons: string[];
  ruleResults: RuleResult[];
  score: number | null;
  contributions: Record<string, number>;
  usedCapacity: number;
}

export interface ConversationRow {
  id: string;
  status: string;
  channel_type: string;
  queue_id: string | null;
  assigned_user_id: string | null;
  detected_language: string | null;
  data_classification: string | null;
  jurisdiction: string | null;
  waited_sec: number;
}

export async function loadConversationForRouting(client: PoolClient, conversationId: string, lock: boolean): Promise<ConversationRow> {
  const r = await client.query<ConversationRow>(
    `SELECT id, status::text, channel_type::text, queue_id, assigned_user_id, detected_language, data_classification::text,
            metadata->>'jurisdiction' AS jurisdiction,
            GREATEST(0, extract(epoch FROM now() - COALESCE(queued_at, started_at, created_at)))::int AS waited_sec
       FROM conversation.conversations WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`,
    [conversationId],
  );
  if (!r.rows[0]) throw new NotFoundException(`Conversación ${conversationId} no encontrada`);
  return r.rows[0];
}

export async function loadPublishedPolicy(client: PoolClient, policyVersionId?: string) {
  const r = await client.query<{ id: string; status: string; hard_rules_config: unknown; model_id: string | null }>(
    policyVersionId
      ? `SELECT id, status, hard_rules_config, model_id FROM routing.routing_policy_versions WHERE id = $1`
      : `SELECT id, status, hard_rules_config, model_id FROM routing.routing_policy_versions
          WHERE status = 'PUBLISHED' ORDER BY published_at DESC NULLS LAST, version_number DESC, created_at DESC LIMIT 1`,
    policyVersionId ? [policyVersionId] : [],
  );
  const p = r.rows[0];
  if (!p) return null;
  const parsed = parseHardRulesConfig(p.hard_rules_config);
  return { id: p.id, status: p.status, declaredModelId: p.model_id, config: parsed.config, warnings: parsed.warnings };
}

export async function loadQueue(client: PoolClient, queueId: string, channelType: string) {
  const q = await client.query<{ id: string; required_skill_ids: string[] | null; channel_types: string[]; max_wait_sec: number | null; overflow_queue_id: string | null; is_active: boolean }>(
    `SELECT id, required_skill_ids, channel_types::text[] AS channel_types, max_wait_sec, overflow_queue_id, is_active FROM workforce.queues WHERE id = $1`,
    [queueId],
  );
  const row = q.rows[0];
  if (!row || !row.is_active) throw new NotFoundException('La cola indicada no existe o está inactiva');
  const facts: QueueFacts = { servesChannel: (row.channel_types ?? []).includes(channelType), requiredSkillIds: row.required_skill_ids ?? [] };
  return { ...row, facts };
}

/**
 * Evalúa candidatos: los miembros de la cola o, si se indican `userIds`, esas personas (aunque no sean
 * miembros: la regla QUEUE_MEMBERSHIP lo dirá). Con `queueId` nulo, la membresía de cola no aplica.
 */
export async function evaluateCandidates(
  client: PoolClient,
  conv: ConversationRow,
  queueId: string | null,
  cfg: HardRulesConfig,
  userIds?: string[],
): Promise<EvaluatedCandidate[]> {
  const queue = queueId ? await loadQueue(client, queueId, conv.channel_type) : null;
  const qf: QueueFacts = queue?.facts ?? { servesChannel: true, requiredSkillIds: [] };
  const rows = await client.query<{
    user_id: string; full_name: string; membership_status: string | null; abac_attributes: Record<string, unknown> | null;
    queue_member_active: boolean; max_chats: number | null; max_emails: number | null; max_calls: number | null;
    presence_state: string | null; is_routable: boolean | null; max_capacity_score: string | null;
    voice: number; chat: number; email: number;
    certified_skill_ids: string[] | null; certified_skill_codes: string[] | null; avg_proficiency: string | null;
    has_inbox: boolean; in_shift: boolean;
  }>(
    `WITH cand AS (
       SELECT DISTINCT u.id AS user_id
         FROM iam.users u
        WHERE ($2::uuid[] IS NOT NULL AND u.id = ANY($2::uuid[]))
           OR ($2::uuid[] IS NULL AND u.id IN (SELECT qm.user_id FROM workforce.queue_members qm WHERE qm.queue_id = $1 AND qm.is_active = true))
     )
     SELECT u.id AS user_id, u.full_name, m.membership_status, m.abac_attributes,
            COALESCE(qm.is_active, false) AS queue_member_active,
            qm.max_concurrent_chats AS max_chats, qm.max_concurrent_emails AS max_emails, qm.max_concurrent_calls AS max_calls,
            snap.presence_state, snap.is_routable, snap.max_capacity_score,
            load.voice, load.chat, load.email,
            sk.certified_skill_ids, sk.certified_skill_codes, sk.avg_proficiency,
            EXISTS (SELECT 1 FROM iam.user_role_assignments ura
                      JOIN iam.role_permissions rp ON rp.role_id = ura.role_id
                      JOIN iam.permissions p ON p.id = rp.permission_id
                     WHERE ura.user_id = u.id AND ura.valid_from <= now() AND (ura.valid_to IS NULL OR ura.valid_to > now())
                       AND ura.is_break_glass = false AND p.code = $4) AS has_inbox,
            EXISTS (SELECT 1 FROM wfm.workforce_schedules ws
                     WHERE ws.user_id = u.id AND ws.is_published AND ws.data_origin <> 'SEED_DEMO' AND ws.activity_type = ANY($5::text[])
                       AND now() >= ws.shift_start AND now() < ws.shift_end) AS in_shift
       FROM cand
       JOIN iam.users u ON u.id = cand.user_id
       LEFT JOIN iam.user_tenant_memberships m ON m.user_id = u.id
       LEFT JOIN workforce.queue_members qm ON qm.queue_id = $1 AND qm.user_id = u.id
       LEFT JOIN LATERAL (
         SELECT s.presence_state, s.is_routable, s.max_capacity_score FROM workforce.agent_capacity_snapshots s
          WHERE s.user_id = u.id ORDER BY s.captured_at DESC LIMIT 1) snap ON true
       LEFT JOIN LATERAL (
         SELECT count(*) FILTER (WHERE cv.channel_type IN ('TELEPHONY','VOICEBOT'))::int AS voice,
                count(*) FILTER (WHERE cv.channel_type IN ('WHATSAPP','WEB_CHAT','OTHER'))::int AS chat,
                count(*) FILTER (WHERE cv.channel_type = 'EMAIL')::int AS email
           FROM conversation.conversations cv
          WHERE cv.assigned_user_id = u.id AND cv.status IN ('ASSIGNED','IN_PROGRESS','PENDING_CUSTOMER') AND cv.id <> $3) load ON true
       LEFT JOIN LATERAL (
         SELECT array_agg(us.skill_id) FILTER (WHERE us.is_certified AND (us.certified_until IS NULL OR us.certified_until > now())) AS certified_skill_ids,
                array_agg(s.code) FILTER (WHERE us.is_certified AND (us.certified_until IS NULL OR us.certified_until > now())) AS certified_skill_codes,
                avg(us.proficiency_level) FILTER (WHERE us.skill_id = ANY($6::uuid[])) AS avg_proficiency
           FROM workforce.user_skills us JOIN workforce.skills s ON s.tenant_id = us.tenant_id AND s.id = us.skill_id
          WHERE us.user_id = u.id) sk ON true
      ORDER BY u.id`,
    [queueId, userIds ?? null, conv.id, PERMISSIONS.INBOX_HANDLE, cfg.shiftActivityTypes, qf.requiredSkillIds],
  );
  const convFacts: ConversationFacts = {
    channelType: conv.channel_type, language: conv.detected_language, classification: conv.data_classification, jurisdiction: conv.jurisdiction,
  };
  return rows.rows.map((r) => {
    const [channelCap, channelLoad] = conv.channel_type === 'TELEPHONY' || conv.channel_type === 'VOICEBOT' ? [r.max_calls, r.voice]
      : conv.channel_type === 'EMAIL' ? [r.max_emails, r.email] : [r.max_chats, r.chat];
    const abac = r.abac_attributes ?? {};
    const facts: CandidateFacts = {
      membershipActive: r.membership_status === 'ACTIVE',
      queueMemberActive: queueId ? r.queue_member_active : true,
      hasInboxPermission: r.has_inbox,
      presenceState: r.presence_state,
      isRoutable: r.is_routable,
      usedCapacity: weightedLoad(r.voice, r.chat, r.email),
      maxCapacity: Number(r.max_capacity_score ?? 0),
      channelCapacity: channelCap,
      channelLoad,
      certifiedSkillIds: r.certified_skill_ids ?? [],
      certifiedSkillCodes: r.certified_skill_codes ?? [],
      avgProficiency: r.avg_proficiency !== null ? Number(r.avg_proficiency) : null,
      clearance: typeof abac.dataClearance === 'string' ? abac.dataClearance : null,
      jurisdictions: Array.isArray(abac.jurisdictions) ? (abac.jurisdictions as unknown[]).map(String) : null,
      inPublishedShift: r.in_shift,
    };
    const ev = evaluateCandidate(convFacts, qf, facts, cfg);
    return { userId: r.user_id, fullName: r.full_name, usedCapacity: facts.usedCapacity, ...ev };
  });
}

export interface QueueSelection {
  selectedQueue: string;
  candidates: EvaluatedCandidate[];
  overflowFrom: string | null;
  reasonExtra: string[];
}

/**
 * Cola y candidatos para una conversación con una configuración dada. Lo usan la decisión real, el modo
 * sombra y la simulación de una política, de modo que la simulación ejercita el mismo camino. Solo lee.
 */
export async function selectQueueAndCandidates(client: PoolClient, c: ConversationRow, cfg: HardRulesConfig, requestedQueueId?: string): Promise<QueueSelection> {
  // Colas candidatas: la indicada, la actual o las activas que atienden el canal (por prioridad).
  const queueIds: string[] = [];
  if (requestedQueueId) {
    const q = await loadQueue(client, requestedQueueId, c.channel_type);
    if (!q.facts.servesChannel) throw new BadRequestException(`La cola indicada no atiende el canal ${c.channel_type}`);
    queueIds.push(requestedQueueId);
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
  if (queueIds.length === 0) throw new BadRequestException(`No existe una cola activa que atienda el canal ${c.channel_type}`);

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
  return { selectedQueue, candidates, overflowFrom, reasonExtra };
}
