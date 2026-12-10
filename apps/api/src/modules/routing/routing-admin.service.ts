import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { AuthUser } from '../../auth/auth.types';
import { PERMISSIONS } from '../../auth/permissions';
import { DatabaseService } from '../../database/database.service';
import { loadConversationForRouting, loadPublishedPolicy, selectQueueAndCandidates } from '../../routing/candidates';
import { CLASSIFICATION_RANK, configSha256, DEFAULT_HARD_RULES, HardRulesConfig, overrideBlockers, parseHardRulesConfig, rankEligible } from '../../routing/hard-rules';

/**
 * F13-08 — Administración de colas, skills y políticas de enrutamiento.
 * Todo cambio toma el mismo candado por organización que el motor: una decisión en curso nunca ve una
 * configuración a medias, y no puede entrar una conversación en una cola que se está desactivando.
 * Nada se borra: colas, miembros y skills se desactivan; las versiones de política se retiran.
 */
const CHANNELS = ['WHATSAPP', 'TELEPHONY', 'EMAIL', 'VOICEBOT', 'WEB_CHAT', 'SOCIAL_FACEBOOK', 'SOCIAL_INSTAGRAM', 'SOCIAL_X', 'OTHER'] as const;
const code = z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9_]{1,59}$/, 'El código usa letras, números y guion bajo (2 a 60)');
const reason = z.string().trim().min(5, 'Indique el motivo (mínimo 5 caracteres)').max(500);
const unique = (a: string[]) => new Set(a).size === a.length;

const queueFields = {
  name: z.string().trim().min(3).max(120),
  description: z.string().trim().max(500).nullish(),
  channelTypes: z.array(z.enum(CHANNELS)).min(1, 'La cola atiende al menos un canal').refine(unique, 'Canales repetidos'),
  requiredSkillIds: z.array(z.string().uuid()).max(20).refine(unique, 'Habilidades repetidas').default([]),
  slaTargetSec: z.number().int().min(1).max(86_400),
  maxWaitSec: z.number().int().min(1).max(604_800),
  overflowQueueId: z.string().uuid().nullish(),
  priorityWeight: z.number().int().min(1).max(1000).default(100),
};
export const createQueueSchema = z.object({ code, ...queueFields });
export const updateQueueSchema = z.object(queueFields);
export const statusSchema = z.object({ isActive: z.boolean(), reason });
export const memberSchema = z.object({
  maxConcurrentChats: z.number().int().min(0).max(50),
  maxConcurrentEmails: z.number().int().min(0).max(50),
  maxConcurrentCalls: z.number().int().min(0).max(2),
  isActive: z.boolean().default(true),
});
const skillFields = {
  name: z.string().trim().min(2).max(120),
  category: z.enum(['LANGUAGE', 'CHANNEL', 'PRODUCT', 'TECHNICAL', 'COMPLIANCE', 'FUNCTIONAL']),
  description: z.string().trim().max(500).nullish(),
};
export const createSkillSchema = z.object({ code, ...skillFields });
export const updateSkillSchema = z.object(skillFields);
export const userSkillSchema = z.object({
  proficiencyLevel: z.number().int().min(1).max(5),
  isCertified: z.boolean(),
  certifiedUntil: z.string().datetime({ offset: true }).nullish(),
});

const policyConfigSchema = z.object({
  languageSkills: z.record(z.string().regex(/^[a-z]{2,3}$/, 'Idioma en código ISO (es, en…)'), z.array(code).min(1)),
  defaultAgentClearance: z.enum(Object.keys(CLASSIFICATION_RANK) as [string, ...string[]]),
  requireJurisdictionMatch: z.boolean(),
  requirePublishedShift: z.boolean(),
  shiftActivityTypes: z.array(z.enum(['PRODUCTION', 'BREAK', 'LUNCH', 'TRAINING', 'COACHING', 'MEETING'])).min(1).refine(unique),
  slaOverflow: z.boolean(),
  scoringWeights: z.object({ capacityHeadroom: z.number().min(0).max(1), skillProficiency: z.number().min(0).max(1) }).strict()
    .refine((w) => w.capacityHeadroom + w.skillProficiency > 0, 'Al menos un peso debe ser mayor que cero'),
}).strict();
export const draftPolicySchema = z.object({ config: policyConfigSchema, reason });
export const approvePolicySchema = z.object({ configSha256: z.string().regex(/^[0-9a-f]{64}$/), note: z.string().trim().max(500).optional() });
export const reasonSchema = z.object({ reason });
export const simulateSchema = z.object({ limit: z.number().int().min(1).max(50).default(25) });

const OPEN = `status::text NOT IN ('RESOLVED', 'CLOSED', 'ABANDONED', 'FAILED')`;

interface VersionRow {
  id: string; policy_id: string; version_number: number; status: string; hard_rules_config: unknown; created_by: string | null;
  approved_by: string | null; published_at: Date | null; simulated_at: Date | null;
}

@Injectable()
export class RoutingAdminService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  private read<T>(user: AuthUser, fn: (c: PoolClient) => Promise<T>) {
    return this.db.withTenantTx({ tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId }, fn);
  }

  private write<T>(user: AuthUser, fn: (c: PoolClient) => Promise<T>) {
    return this.read(user, async (c) => {
      await c.query(`SELECT pg_advisory_xact_lock(hashtextextended('routing:' || $1, 0))`, [user.tenantId]);
      return fn(c);
    });
  }

  private audit(c: PoolClient, user: AuthUser, action: string, type: string, id: string, before: unknown, after: unknown, why?: string) {
    return c.query(
      `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, before_redacted, after_redacted, reason, correlation_id)
       VALUES ($1, 'USER', $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9)`,
      [user.tenantId, user.userId, action, type, id, before === null ? null : JSON.stringify(before), JSON.stringify(after), why ?? null, user.correlationId]);
  }

  // --- Colas --------------------------------------------------------------------------------------

  listQueues(user: AuthUser) {
    return this.read(user, async (c) => {
      const r = await c.query(
        `SELECT q.id, q.code, q.name, q.description, q.channel_types::text[] AS channel_types, q.required_skill_ids, q.sla_target_sec, q.max_wait_sec,
                q.overflow_queue_id, o.name AS overflow_queue_name, q.priority_weight, q.is_active, q.updated_at,
                (SELECT count(*) FROM workforce.queue_members m WHERE m.queue_id = q.id AND m.is_active)::int AS active_members,
                count(cv.id) FILTER (WHERE cv.assigned_user_id IS NULL)::int AS waiting,
                count(cv.id) FILTER (WHERE cv.assigned_user_id IS NOT NULL)::int AS in_attention
           FROM workforce.queues q
           LEFT JOIN workforce.queues o ON o.id = q.overflow_queue_id
           LEFT JOIN conversation.conversations cv ON cv.queue_id = q.id AND cv.${OPEN}
          GROUP BY q.tenant_id, q.id, o.name ORDER BY q.is_active DESC, q.name, q.id`);
      return { items: r.rows };
    });
  }

  /** Las referencias de una cola son de la misma organización, están activas y tienen sentido. */
  private async checkQueueRefs(c: PoolClient, b: z.infer<typeof updateQueueSchema>, selfId: string | null) {
    if (b.requiredSkillIds.length) {
      const s = await c.query(`SELECT 1 FROM workforce.skills WHERE id = ANY($1::uuid[]) AND is_active`, [b.requiredSkillIds]);
      if (s.rowCount !== b.requiredSkillIds.length) throw new BadRequestException('Alguna habilidad exigida no existe o está inactiva');
    }
    if (b.overflowQueueId) {
      if (b.overflowQueueId === selfId) throw new BadRequestException('Una cola no puede desbordarse en sí misma');
      const o = await c.query(`SELECT 1 FROM workforce.queues WHERE id = $1 AND is_active AND channel_types::text[] && $2::text[]`, [b.overflowQueueId, b.channelTypes]);
      if (!o.rowCount) throw new BadRequestException('La cola de respaldo no existe, está inactiva o no comparte ningún canal');
    }
  }

  createQueue(user: AuthUser, b: z.infer<typeof createQueueSchema>) {
    return this.write(user, async (c) => {
      await this.checkQueueRefs(c, b, null);
      const r = await c.query<{ id: string }>(
        `INSERT INTO workforce.queues (tenant_id, code, name, description, channel_types, required_skill_ids, sla_target_sec, max_wait_sec, overflow_queue_id, priority_weight)
         VALUES ($1, $2, $3, $4, $5::text[]::channel.channel_type[], $6::uuid[], $7, $8, $9, $10) ON CONFLICT (tenant_id, code) DO NOTHING RETURNING id`,
        [user.tenantId, b.code, b.name, b.description ?? null, b.channelTypes, b.requiredSkillIds, b.slaTargetSec, b.maxWaitSec, b.overflowQueueId ?? null, b.priorityWeight]);
      if (!r.rows[0]) throw new ConflictException(`Ya existe una cola con el código ${b.code}`);
      await this.audit(c, user, 'QUEUE_CREATED', 'workforce.queues', r.rows[0].id, null, b);
      return { id: r.rows[0].id };
    });
  }

  private async lockQueue(c: PoolClient, id: string) {
    const r = await c.query(
      `SELECT name, description, channel_types::text[] AS "channelTypes", required_skill_ids AS "requiredSkillIds", sla_target_sec AS "slaTargetSec",
              max_wait_sec AS "maxWaitSec", overflow_queue_id AS "overflowQueueId", priority_weight AS "priorityWeight", is_active AS "isActive"
         FROM workforce.queues WHERE id = $1 FOR UPDATE`, [id]);
    if (!r.rows[0]) throw new NotFoundException('Cola no encontrada');
    return r.rows[0] as Record<string, unknown> & { channelTypes: string[]; isActive: boolean; name: string };
  }

  updateQueue(user: AuthUser, id: string, b: z.infer<typeof updateQueueSchema>) {
    return this.write(user, async (c) => {
      const before = await this.lockQueue(c, id);
      await this.checkQueueRefs(c, b, id);
      const removed = before.channelTypes.filter((x) => !(b.channelTypes as string[]).includes(x));
      if (removed.length) {
        const w = await c.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM conversation.conversations WHERE queue_id = $1 AND assigned_user_id IS NULL AND ${OPEN} AND channel_type::text = ANY($2::text[])`, [id, removed]);
        if (w.rows[0].n > 0) throw new ConflictException({ message: `Hay ${w.rows[0].n} conversación(es) en espera por los canales que quiere quitar`, code: 'QUEUE_HAS_WAITING' });
      }
      await c.query(
        `UPDATE workforce.queues SET name = $2, description = $3, channel_types = $4::text[]::channel.channel_type[], required_skill_ids = $5::uuid[],
                sla_target_sec = $6, max_wait_sec = $7, overflow_queue_id = $8, priority_weight = $9 WHERE id = $1`,
        [id, b.name, b.description ?? null, b.channelTypes, b.requiredSkillIds, b.slaTargetSec, b.maxWaitSec, b.overflowQueueId ?? null, b.priorityWeight]);
      await this.audit(c, user, 'QUEUE_UPDATED', 'workforce.queues', id, before, b);
      return { id };
    });
  }

  setQueueStatus(user: AuthUser, id: string, b: z.infer<typeof statusSchema>) {
    return this.write(user, async (c) => {
      const q = await this.lockQueue(c, id);
      if (q.isActive === b.isActive) return { id, isActive: b.isActive };
      if (!b.isActive) {
        const n = (await c.query<{ waiting: number; overflow_of: string[] | null }>(
          `SELECT (SELECT count(*) FROM conversation.conversations WHERE queue_id = $1 AND assigned_user_id IS NULL AND ${OPEN})::int AS waiting,
                  (SELECT array_agg(name ORDER BY name) FROM workforce.queues WHERE overflow_queue_id = $1 AND is_active AND id <> $1) AS overflow_of`, [id])).rows[0];
        if (n.waiting > 0) throw new ConflictException({ message: `No se puede desactivar: tiene ${n.waiting} conversación(es) en espera. Transfiéralas o atiéndalas antes`, code: 'QUEUE_HAS_WAITING' });
        // El motor fallaría al desbordar hacia una cola inactiva
        if (n.overflow_of?.length) throw new ConflictException({ message: `No se puede desactivar: es la cola de respaldo de ${n.overflow_of.join(', ')}`, code: 'QUEUE_IS_OVERFLOW' });
      }
      await c.query(`UPDATE workforce.queues SET is_active = $2 WHERE id = $1`, [id, b.isActive]);
      await this.audit(c, user, b.isActive ? 'QUEUE_ACTIVATED' : 'QUEUE_DEACTIVATED', 'workforce.queues', id, { isActive: q.isActive }, { isActive: b.isActive }, b.reason);
      return { id, isActive: b.isActive };
    });
  }

  listMembers(user: AuthUser, queueId: string) {
    return this.read(user, async (c) => {
      if (!(await c.query(`SELECT 1 FROM workforce.queues WHERE id = $1`, [queueId])).rowCount) throw new NotFoundException('Cola no encontrada');
      const r = await c.query(
        `SELECT m.user_id, u.full_name, m.max_concurrent_chats, m.max_concurrent_emails, m.max_concurrent_calls, m.is_active,
                (SELECT count(*) FROM conversation.conversations cv WHERE cv.queue_id = m.queue_id AND cv.assigned_user_id = m.user_id AND cv.${OPEN})::int AS in_attention
           FROM workforce.queue_members m JOIN iam.users u ON u.id = m.user_id WHERE m.queue_id = $1 ORDER BY m.is_active DESC, u.full_name`, [queueId]);
      return { items: r.rows };
    });
  }

  private async assertMember(c: PoolClient, userId: string) {
    const m = await c.query(`SELECT 1 FROM iam.user_tenant_memberships WHERE user_id = $1 AND membership_status = 'ACTIVE'`, [userId]);
    if (!m.rowCount) throw new NotFoundException('La persona no pertenece a esta organización o no está activa');
  }

  setMember(user: AuthUser, queueId: string, userId: string, b: z.infer<typeof memberSchema>) {
    return this.write(user, async (c) => {
      await this.lockQueue(c, queueId);
      const before = (await c.query(
        `SELECT max_concurrent_chats AS "maxConcurrentChats", max_concurrent_emails AS "maxConcurrentEmails", max_concurrent_calls AS "maxConcurrentCalls", is_active AS "isActive"
           FROM workforce.queue_members WHERE queue_id = $1 AND user_id = $2`, [queueId, userId])).rows[0] ?? null;
      if (b.isActive) await this.assertMember(c, userId);
      else if (!before) throw new NotFoundException('La persona no es miembro de la cola');
      await c.query(
        `INSERT INTO workforce.queue_members (tenant_id, queue_id, user_id, max_concurrent_chats, max_concurrent_emails, max_concurrent_calls, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (tenant_id, queue_id, user_id) DO UPDATE SET max_concurrent_chats = EXCLUDED.max_concurrent_chats,
           max_concurrent_emails = EXCLUDED.max_concurrent_emails, max_concurrent_calls = EXCLUDED.max_concurrent_calls, is_active = EXCLUDED.is_active`,
        [user.tenantId, queueId, userId, b.maxConcurrentChats, b.maxConcurrentEmails, b.maxConcurrentCalls, b.isActive]);
      await this.audit(c, user, b.isActive ? 'QUEUE_MEMBER_SET' : 'QUEUE_MEMBER_REMOVED', 'workforce.queues', queueId, before, { userId, ...b });
      return { queueId, userId, ...b };
    });
  }

  // --- Skills -------------------------------------------------------------------------------------

  listSkills(user: AuthUser) {
    return this.read(user, async (c) => ({
      items: (await c.query(
        `SELECT s.id, s.code, s.name, s.category, s.description, s.is_active,
                count(us.id) FILTER (WHERE us.is_certified AND (us.certified_until IS NULL OR us.certified_until > now()))::int AS certified_people,
                (SELECT count(*) FROM workforce.queues q WHERE q.is_active AND s.id = ANY(q.required_skill_ids))::int AS required_by_queues
           FROM workforce.skills s LEFT JOIN workforce.user_skills us ON us.skill_id = s.id
          GROUP BY s.tenant_id, s.id ORDER BY s.is_active DESC, s.category, s.name`)).rows,
    }));
  }

  createSkill(user: AuthUser, b: z.infer<typeof createSkillSchema>) {
    return this.write(user, async (c) => {
      const r = await c.query<{ id: string }>(
        `INSERT INTO workforce.skills (tenant_id, code, name, category, description) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (tenant_id, code) DO NOTHING RETURNING id`,
        [user.tenantId, b.code, b.name, b.category, b.description ?? null]);
      if (!r.rows[0]) throw new ConflictException(`Ya existe una habilidad con el código ${b.code}`);
      await this.audit(c, user, 'SKILL_CREATED', 'workforce.skills', r.rows[0].id, null, b);
      return { id: r.rows[0].id };
    });
  }

  private async lockSkill(c: PoolClient, id: string) {
    const r = await c.query<{ code: string; name: string; category: string; description: string | null; is_active: boolean }>(
      `SELECT code, name, category, description, is_active FROM workforce.skills WHERE id = $1 FOR UPDATE`, [id]);
    if (!r.rows[0]) throw new NotFoundException('Habilidad no encontrada');
    return r.rows[0];
  }

  updateSkill(user: AuthUser, id: string, b: z.infer<typeof updateSkillSchema>) {
    return this.write(user, async (c) => {
      const before = await this.lockSkill(c, id);
      await c.query(`UPDATE workforce.skills SET name = $2, category = $3, description = $4 WHERE id = $1`, [id, b.name, b.category, b.description ?? null]);
      await this.audit(c, user, 'SKILL_UPDATED', 'workforce.skills', id, before, b);
      return { id };
    });
  }

  setSkillStatus(user: AuthUser, id: string, b: z.infer<typeof statusSchema>) {
    return this.write(user, async (c) => {
      const s = await this.lockSkill(c, id);
      if (s.is_active === b.isActive) return { id, isActive: b.isActive };
      if (!b.isActive) {
        const q = await c.query<{ name: string }>(`SELECT name FROM workforce.queues WHERE is_active AND $1::uuid = ANY(required_skill_ids) ORDER BY name`, [id]);
        if (q.rowCount) throw new ConflictException({ message: `No se puede desactivar: la exigen las colas ${q.rows.map((x) => x.name).join(', ')}`, code: 'SKILL_IN_USE' });
        const p = await loadPublishedPolicy(c);
        if (p && Object.values(p.config.languageSkills).some((codes) => codes.includes(s.code))) {
          throw new ConflictException({ message: 'No se puede desactivar: la política en vigor la usa para un idioma', code: 'SKILL_IN_USE' });
        }
      }
      await c.query(`UPDATE workforce.skills SET is_active = $2 WHERE id = $1`, [id, b.isActive]);
      await this.audit(c, user, b.isActive ? 'SKILL_ACTIVATED' : 'SKILL_DEACTIVATED', 'workforce.skills', id, { isActive: s.is_active }, { isActive: b.isActive }, b.reason);
      return { id, isActive: b.isActive };
    });
  }

  /** Personas activas de la organización, si pueden atender y qué habilidades tienen. */
  listPeople(user: AuthUser) {
    return this.read(user, async (c) => ({
      items: (await c.query(
        `SELECT u.id, u.full_name,
                EXISTS (SELECT 1 FROM iam.user_role_assignments ura JOIN iam.role_permissions rp ON rp.role_id = ura.role_id JOIN iam.permissions p ON p.id = rp.permission_id
                         WHERE ura.user_id = u.id AND ura.valid_from <= now() AND (ura.valid_to IS NULL OR ura.valid_to > now()) AND ura.is_break_glass = false AND p.code = $1) AS can_attend,
                COALESCE((SELECT json_agg(json_build_object('skillId', s.id, 'code', s.code, 'name', s.name, 'proficiencyLevel', us.proficiency_level, 'isCertified', us.is_certified,
                            'certifiedUntil', us.certified_until, 'isCurrent', us.is_certified AND (us.certified_until IS NULL OR us.certified_until > now())) ORDER BY s.name)
                            FROM workforce.user_skills us JOIN workforce.skills s ON s.id = us.skill_id WHERE us.user_id = u.id), '[]'::json) AS skills
           FROM iam.user_tenant_memberships m JOIN iam.users u ON u.id = m.user_id WHERE m.membership_status = 'ACTIVE' ORDER BY u.full_name, u.id`,
        [PERMISSIONS.INBOX_HANDLE])).rows,
    }));
  }

  private async currentUserSkill(c: PoolClient, userId: string, skillId: string) {
    return (await c.query(
      `SELECT proficiency_level AS "proficiencyLevel", is_certified AS "isCertified", certified_until AS "certifiedUntil" FROM workforce.user_skills WHERE user_id = $1 AND skill_id = $2`,
      [userId, skillId])).rows[0] ?? null;
  }

  setUserSkill(user: AuthUser, userId: string, skillId: string, b: z.infer<typeof userSkillSchema>) {
    return this.write(user, async (c) => {
      await this.assertMember(c, userId);
      if (!(await this.lockSkill(c, skillId)).is_active) throw new ConflictException('La habilidad está inactiva');
      if (!b.isCertified && b.certifiedUntil) throw new BadRequestException('Sin certificación no hay fecha de vencimiento');
      const before = await this.currentUserSkill(c, userId, skillId);
      await c.query(
        `INSERT INTO workforce.user_skills (tenant_id, user_id, skill_id, proficiency_level, is_certified, certified_until) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (tenant_id, user_id, skill_id) DO UPDATE SET proficiency_level = EXCLUDED.proficiency_level, is_certified = EXCLUDED.is_certified, certified_until = EXCLUDED.certified_until`,
        [user.tenantId, userId, skillId, b.proficiencyLevel, b.isCertified, b.certifiedUntil ?? null]);
      await this.audit(c, user, 'USER_SKILL_SET', 'iam.users', userId, before, { skillId, ...b });
      return { userId, skillId, ...b };
    });
  }

  removeUserSkill(user: AuthUser, userId: string, skillId: string) {
    return this.write(user, async (c) => {
      const before = await this.currentUserSkill(c, userId, skillId);
      if (!before) throw new NotFoundException('La persona no tiene esa habilidad');
      await c.query(`DELETE FROM workforce.user_skills WHERE user_id = $1 AND skill_id = $2`, [userId, skillId]);
      await this.audit(c, user, 'USER_SKILL_REMOVED', 'iam.users', userId, before, { skillId });
      return { userId, skillId };
    });
  }

  // --- Políticas ----------------------------------------------------------------------------------

  listPolicies(user: AuthUser) {
    return this.read(user, async (c) => {
      const active = await loadPublishedPolicy(c);
      const r = await c.query(
        `SELECT v.id, p.name AS policy_name, v.version_number, v.status, v.hard_rules_config, v.change_reason, v.created_by, cu.full_name AS created_by_name, v.created_at,
                au.full_name AS activated_by_name, ap.full_name AS approved_by_name, v.published_at, v.retired_at, v.simulated_at, v.simulation_summary
           FROM routing.routing_policy_versions v JOIN routing.routing_policies p ON p.id = v.policy_id
           LEFT JOIN iam.users cu ON cu.id = v.created_by LEFT JOIN iam.users ap ON ap.id = v.approved_by LEFT JOIN iam.users au ON au.id = v.activated_by
          ORDER BY (v.id = $1) DESC, (v.status = 'DRAFT') DESC, v.published_at DESC NULLS LAST, v.created_at DESC LIMIT 60`, [active?.id ?? null]);
      return {
        activeVersionId: active?.id ?? null,
        defaults: DEFAULT_HARD_RULES,
        items: r.rows.map(({ hard_rules_config: raw, created_by: by, ...v }) => {
          const config = parseHardRulesConfig(raw).config;
          return {
            ...v, config, config_sha256: configSha256(config), is_effective: v.id === active?.id, is_mine: by === user.userId,
            // Restituible: estuvo en vigor y quien lo pide no es quien la creó
            can_restore: v.status === 'RETIRED' && v.published_at !== null && by !== null && by !== user.userId,
          };
        }),
      };
    });
  }

  private async lockVersion(c: PoolClient, id: string): Promise<VersionRow> {
    const r = await c.query<VersionRow>(
      `SELECT id, policy_id, version_number, status, hard_rules_config, created_by, approved_by, published_at, simulated_at
         FROM routing.routing_policy_versions WHERE id = $1 FOR UPDATE`, [id]);
    if (!r.rows[0]) throw new NotFoundException('Versión de política no encontrada');
    return r.rows[0];
  }

  private async checkLanguageSkills(c: PoolClient, cfg: HardRulesConfig) {
    const codes = [...new Set(Object.values(cfg.languageSkills).flat())];
    if (!codes.length) return;
    const ok = (await c.query<{ code: string }>(`SELECT code FROM workforce.skills WHERE is_active AND code = ANY($1::text[])`, [codes])).rows.map((r) => r.code);
    const missing = codes.filter((x) => !ok.includes(x));
    if (missing.length) throw new BadRequestException(`Habilidades de idioma inexistentes o inactivas: ${missing.join(', ')}`);
  }

  createDraft(user: AuthUser, b: z.infer<typeof draftPolicySchema>) {
    return this.write(user, async (c) => {
      const cfg = parseHardRulesConfig(b.config).config;
      await this.checkLanguageSkills(c, cfg);
      const active = await loadPublishedPolicy(c);
      const policyId = active
        ? (await c.query<{ policy_id: string }>(`SELECT policy_id FROM routing.routing_policy_versions WHERE id = $1`, [active.id])).rows[0].policy_id
        : (await c.query<{ id: string }>(
            `INSERT INTO routing.routing_policies (tenant_id, code, name, created_by) VALUES ($1, 'ROUTING_MAIN', 'Política de enrutamiento', $2)
             ON CONFLICT (tenant_id, code) DO UPDATE SET updated_at = now() RETURNING id`, [user.tenantId, user.userId])).rows[0].id;
      const r = await c.query<{ id: string; version_number: number }>(
        `INSERT INTO routing.routing_policy_versions (tenant_id, policy_id, version_number, status, hard_rules_config, created_by, change_reason)
         SELECT $1, $2, COALESCE(max(version_number), 0) + 1, 'DRAFT', $3::jsonb, $4, $5 FROM routing.routing_policy_versions WHERE policy_id = $2
         RETURNING id, version_number`, [user.tenantId, policyId, JSON.stringify(cfg), user.userId, b.reason]);
      await this.audit(c, user, 'ROUTING_POLICY_DRAFTED', 'routing.routing_policy_versions', r.rows[0].id, null, { version: r.rows[0].version_number, configSha256: configSha256(cfg) }, b.reason);
      return { id: r.rows[0].id, versionNumber: r.rows[0].version_number, status: 'DRAFT', configSha256: configSha256(cfg) };
    });
  }

  updateDraft(user: AuthUser, id: string, b: z.infer<typeof draftPolicySchema>) {
    return this.write(user, async (c) => {
      const v = await this.lockVersion(c, id);
      if (v.status !== 'DRAFT') throw new ConflictException(`La versión está ${v.status}: solo se edita un borrador`);
      // Si otra persona editara el borrador, podría acabar aprobando su propio cambio
      if (v.created_by !== user.userId) throw new ForbiddenException('Solo quien creó el borrador puede editarlo');
      const cfg = parseHardRulesConfig(b.config).config;
      await this.checkLanguageSkills(c, cfg);
      await c.query(
        `UPDATE routing.routing_policy_versions SET hard_rules_config = $2::jsonb, change_reason = $3, simulated_at = NULL, simulation_summary = NULL WHERE id = $1`,
        [id, JSON.stringify(cfg), b.reason]);
      await this.audit(c, user, 'ROUTING_POLICY_DRAFT_EDITED', 'routing.routing_policy_versions', id,
        { configSha256: configSha256(parseHardRulesConfig(v.hard_rules_config).config) }, { configSha256: configSha256(cfg) }, b.reason);
      return { id, status: 'DRAFT', configSha256: configSha256(cfg) };
    });
  }

  /**
   * Compara el borrador con la política en vigor sobre conversaciones reales (primero las que esperan, luego
   * las más recientes), con las personas y la carga de este momento. No asigna ni crea decisiones.
   * `habilitados` cuenta a quien cumple todo salvo disponibilidad y carga: así la comparación sirve también
   * fuera del horario de atención.
   */
  simulate(user: AuthUser, id: string, b: z.infer<typeof simulateSchema>) {
    return this.read(user, async (c) => {
      const v = await this.lockVersion(c, id);
      if (v.status !== 'DRAFT') throw new ConflictException(`La versión está ${v.status}: solo se simula un borrador`);
      const draft = parseHardRulesConfig(v.hard_rules_config).config;
      const active = await loadPublishedPolicy(c);
      const convs = await c.query<{ id: string }>(
        `SELECT id FROM conversation.conversations WHERE data_origin NOT IN ('SEED_DEMO', 'CASE_OUTBOUND')
          ORDER BY (assigned_user_id IS NULL AND ${OPEN}) DESC, created_at DESC LIMIT $1`, [b.limit]);
      const evaluate = async (conversationId: string, cfg: HardRulesConfig) => {
        const conv = await loadConversationForRouting(c, conversationId, false);
        try {
          const s = await selectQueueAndCandidates(c, conv, cfg);
          const win = rankEligible(s.candidates)[0] ?? null;
          return { channel: conv.channel_type, queueId: s.selectedQueue as string | null, agentId: win?.userId ?? null, agent: win?.fullName ?? null,
            qualified: s.candidates.filter((x) => overrideBlockers(x.ruleResults).length === 0).length };
        } catch (e) {
          if (e instanceof BadRequestException || e instanceof NotFoundException) return { channel: conv.channel_type, queueId: null, agentId: null, agent: null, qualified: 0 };
          throw e;
        }
      };
      const items = [];
      for (const { id: conversationId } of convs.rows) {
        const current = await evaluate(conversationId, active?.config ?? DEFAULT_HARD_RULES);
        const proposed = await evaluate(conversationId, draft);
        items.push({ conversationId, channel: current.channel, current, proposed,
          changed: current.agentId !== proposed.agentId || current.queueId !== proposed.queueId || current.qualified !== proposed.qualified });
      }
      const summary = {
        comparedWithVersionId: active?.id ?? null, evaluated: items.length, changed: items.filter((i) => i.changed).length,
        assignedNow: items.filter((i) => i.current.agentId).length, assignedProposed: items.filter((i) => i.proposed.agentId).length,
        withoutQualifiedNow: items.filter((i) => i.current.qualified === 0).length, withoutQualifiedProposed: items.filter((i) => i.proposed.qualified === 0).length,
      };
      await c.query(`UPDATE routing.routing_policy_versions SET simulated_at = now(), simulation_summary = $2::jsonb WHERE id = $1`, [id, JSON.stringify(summary)]);
      await this.audit(c, user, 'ROUTING_POLICY_SIMULATED', 'routing.routing_policy_versions', id, null, { ...summary, configSha256: configSha256(draft) });
      return { summary, items };
    });
  }

  /** Pone una versión en vigor y retira las demás: el motor usa una sola. */
  private async activate(c: PoolClient, user: AuthUser, v: VersionRow) {
    await this.checkLanguageSkills(c, parseHardRulesConfig(v.hard_rules_config).config);
    const prev = await loadPublishedPolicy(c);
    await c.query(`UPDATE routing.routing_policy_versions SET status = 'RETIRED', retired_at = now() WHERE status = 'PUBLISHED' AND id <> $1`, [v.id]);
    await c.query(
      `UPDATE routing.routing_policy_versions SET status = 'PUBLISHED', published_at = now(), retired_at = NULL, activated_by = $2, approved_by = COALESCE(approved_by, $2) WHERE id = $1`,
      [v.id, user.userId]);
    return prev?.id ?? null;
  }

  approve(user: AuthUser, id: string, b: z.infer<typeof approvePolicySchema>) {
    return this.write(user, async (c) => {
      const v = await this.lockVersion(c, id);
      if (v.status !== 'DRAFT') throw new ConflictException(`La versión está ${v.status}: solo se aprueba un borrador`);
      this.assertOther(v, user);
      const hash = configSha256(parseHardRulesConfig(v.hard_rules_config).config);
      if (hash !== b.configSha256) throw new ConflictException('El borrador cambió desde que lo revisó: vuelva a cargarlo');
      if (!v.simulated_at) throw new ConflictException({ message: 'Simule el borrador antes de aprobarlo', code: 'POLICY_NOT_SIMULATED' });
      const replaced = await this.activate(c, user, v);
      await this.audit(c, user, 'ROUTING_POLICY_APPROVED', 'routing.routing_policy_versions', id, { effectiveVersionId: replaced }, { effectiveVersionId: id, configSha256: hash, createdBy: v.created_by }, b.note);
      return { id, status: 'PUBLISHED', replacedVersionId: replaced };
    });
  }

  restore(user: AuthUser, id: string, b: z.infer<typeof reasonSchema>) {
    return this.write(user, async (c) => {
      const v = await this.lockVersion(c, id);
      if (v.status !== 'RETIRED' || !v.published_at) throw new ConflictException('Solo se restituye una versión retirada que ya estuvo en vigor');
      this.assertOther(v, user);
      const replaced = await this.activate(c, user, v);
      await this.audit(c, user, 'ROUTING_POLICY_RESTORED', 'routing.routing_policy_versions', id, { effectiveVersionId: replaced }, { effectiveVersionId: id, createdBy: v.created_by }, b.reason);
      return { id, status: 'PUBLISHED', replacedVersionId: replaced };
    });
  }

  discard(user: AuthUser, id: string, b: z.infer<typeof reasonSchema>) {
    return this.write(user, async (c) => {
      const v = await this.lockVersion(c, id);
      if (v.status !== 'DRAFT') throw new ConflictException(`La versión está ${v.status}: solo se descarta un borrador`);
      await c.query(`UPDATE routing.routing_policy_versions SET status = 'RETIRED', retired_at = now() WHERE id = $1`, [id]);
      await this.audit(c, user, 'ROUTING_POLICY_DISCARDED', 'routing.routing_policy_versions', id, { status: 'DRAFT' }, { status: 'RETIRED' }, b.reason);
      return { id, status: 'RETIRED' };
    });
  }

  private assertOther(v: VersionRow, user: AuthUser) {
    if (!v.created_by) throw new ConflictException('La versión no registra quién la creó: cree un borrador nuevo con esa configuración');
    if (v.created_by === user.userId) throw new ForbiddenException({ message: 'Quien crea la versión no puede ponerla en vigor: debe hacerlo otra persona', code: 'POLICY_SAME_PERSON' });
  }
}
