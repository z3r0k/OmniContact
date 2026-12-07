import { PoolClient } from 'pg';
import { EventPayload, EventType } from './contracts';
import { enqueueDomainEvent } from './domain-events';
import { MessagingLogger } from './log';
import { WorkerDb } from './worker-db';

type AlertType = 'RESOLUTION_WARNING' | 'RESOLUTION_BREACHED' | 'FIRST_RESPONSE_OVERDUE' | 'UNASSIGNED' | 'ESCALATION';

interface OpenCase {
  id: string;
  case_number: string;
  assigned_user_id: string | null;
  first_responded_at: Date | null;
  instance_id: string;
  sla_policy_id: string;
  policy_version: number;
  first_response_due_at: Date;
  resolution_due_at: Date;
  first_response_at: Date | null;
  current_escalation_level: number;
  warning_threshold_pct: number;
  unassigned_alert_minutes: number | null;
  consumed_pct: string;
  state: string;
  unassigned_business_minutes: string | null;
}

interface EscalationRule {
  escalation_level: number;
  trigger_pct_elapsed: number;
  target_user_id: string | null;
  target_team_id: string | null;
}

/**
 * Monitor SLA hábil (Fase 4, GAP-M11-001). Para cada caso abierto con SLA calculado con
 * calendario (calc_mode = BUSINESS_CALENDAR) y no pausado, evalúa en el instante `at`:
 *  - proximidad (consumo >= umbral de la política) y vencimiento de la resolución;
 *  - primera respuesta vencida sin respuesta registrada;
 *  - caso sin responsable tras los minutos hábiles que fija la política (si los fija);
 *  - escalamiento por niveles de cases.escalation_policies (% consumido).
 * Cada alerta se emite UNA vez: dedupeKey del evento + índice único de cases.sla_alerts, en la
 * misma transacción, con su evento de auditoría. Publica por la Outbox de la Fase 2.
 * No cambia el estado del caso ni lo cierra.
 */
export class SlaMonitor {
  constructor(
    private readonly db: WorkerDb,
    private readonly logger: MessagingLogger,
  ) {}

  /**
   * @param at instante de evaluación (por defecto, ahora).
   * @param options.caseIds limita la evaluación a esos casos (pruebas y reproceso dirigido).
   */
  async runOnce(at: Date = new Date(), options: { caseIds?: string[] } = {}): Promise<number> {
    const tenants = await this.db.query<{ t: string }>('SELECT t FROM cases.sla_due_tenants() AS t');
    let created = 0;
    for (const { t } of tenants.rows) {
      created += await this.db.withTenantTx(t, 'sla-monitor', (client) => this.evaluateTenant(client, t, at, options.caseIds ?? null));
    }
    if (created > 0) this.logger.log('info', 'monitor.sla_alerts_emitted', { count: created });
    return created;
  }

  private async evaluateTenant(client: PoolClient, tenantId: string, at: Date, caseIds: string[] | null): Promise<number> {
    const cases = await client.query<OpenCase>(
      `SELECT pc.id, pc.case_number, pc.assigned_user_id, pc.first_responded_at,
              si.id AS instance_id, si.sla_policy_id, si.policy_version, si.first_response_due_at, si.resolution_due_at,
              si.first_response_at, si.current_escalation_level, si.warning_threshold_pct,
              sp.unassigned_alert_minutes, s.consumed_pct::text AS consumed_pct, s.state,
              CASE WHEN pc.assigned_user_id IS NULL AND sp.unassigned_alert_minutes IS NOT NULL
                   THEN cases.business_minutes_between(si.calendar_id, pc.received_at, $1)::text END AS unassigned_business_minutes
         FROM cases.sla_instances si
         JOIN cases.pqrs_cases pc ON pc.tenant_id = si.tenant_id AND pc.id = si.case_id
         JOIN cases.sla_policies sp ON sp.tenant_id = si.tenant_id AND sp.id = si.sla_policy_id
         CROSS JOIN LATERAL cases.sla_snapshot(pc.id, $1) s
        WHERE si.calc_mode = 'BUSINESS_CALENDAR' AND NOT si.is_paused
          AND pc.status NOT IN ('RESOLVED', 'CLOSED', 'CANCELLED')
          AND ($2::uuid[] IS NULL OR pc.id = ANY ($2::uuid[]))
        ORDER BY si.resolution_due_at
        LIMIT 500`,
      [at, caseIds],
    );
    let n = 0;
    for (const c of cases.rows) {
      const pct = Number(c.consumed_pct);
      const dueAt = new Date(c.resolution_due_at).toISOString();
      if (c.state === 'BREACHED') {
        if (await this.emit(client, tenantId, c, at, 'RESOLUTION_BREACHED', 0, c.resolution_due_at, pct, 'CaseSlaBreached',
          { caseId: c.id, caseNumber: c.case_number, dueAt, assignedUserId: c.assigned_user_id })) {
          n += 1;
          await client.query(`UPDATE cases.sla_instances SET breached_at = COALESCE(breached_at, resolution_due_at) WHERE id = $1`, [c.instance_id]);
        }
      } else if (c.state === 'AT_RISK') {
        if (await this.emit(client, tenantId, c, at, 'RESOLUTION_WARNING', 0, c.resolution_due_at, pct, 'CaseSlaWarning',
          { caseId: c.id, caseNumber: c.case_number, dueAt, assignedUserId: c.assigned_user_id })) n += 1;
      }

      if (!c.first_response_at && !c.first_responded_at && at >= new Date(c.first_response_due_at)) {
        if (await this.emit(client, tenantId, c, at, 'FIRST_RESPONSE_OVERDUE', 0, c.first_response_due_at, pct, 'CaseFirstResponseOverdue',
          { caseId: c.id, caseNumber: c.case_number, dueAt: new Date(c.first_response_due_at).toISOString(), assignedUserId: c.assigned_user_id })) {
          n += 1;
          await client.query(
            `UPDATE cases.sla_instances SET first_response_breached_at = COALESCE(first_response_breached_at, first_response_due_at),
                    first_response_met = false WHERE id = $1 AND first_response_at IS NULL`, [c.instance_id]);
        }
      }

      if (c.unassigned_business_minutes !== null && c.unassigned_alert_minutes !== null
          && Number(c.unassigned_business_minutes) >= c.unassigned_alert_minutes) {
        if (await this.emit(client, tenantId, c, at, 'UNASSIGNED', 0, null, pct, 'CaseUnassigned',
          { caseId: c.id, caseNumber: c.case_number, businessMinutesUnassigned: Number(c.unassigned_business_minutes) })) n += 1;
      }

      const rules = await client.query<EscalationRule>(
        `SELECT escalation_level, trigger_pct_elapsed, target_user_id, target_team_id
           FROM cases.escalation_policies
          WHERE sla_policy_id = $1 AND is_active AND trigger_pct_elapsed <= $2::numeric AND escalation_level > $3
          ORDER BY escalation_level`,
        [c.sla_policy_id, pct, c.current_escalation_level],
      );
      for (const r of rules.rows) {
        if (await this.emit(client, tenantId, c, at, 'ESCALATION', r.escalation_level, null, pct, 'CaseSlaEscalated', {
          caseId: c.id, caseNumber: c.case_number, escalationLevel: r.escalation_level, consumedPct: pct,
          targetUserId: r.target_user_id, targetTeamId: r.target_team_id, assignedUserId: c.assigned_user_id, dueAt,
        }, r)) {
          n += 1;
          await client.query(
            `UPDATE cases.sla_instances SET current_escalation_level = GREATEST(current_escalation_level, $2) WHERE id = $1`,
            [c.instance_id, r.escalation_level]);
        }
      }
    }
    return n;
  }

  /** Emite una alerta si no existía: evento (Outbox) + fila en cases.sla_alerts + auditoría. */
  private async emit<T extends EventType>(
    client: PoolClient, tenantId: string, c: OpenCase, at: Date, type: AlertType, level: number,
    referenceDue: Date | null, pct: number, eventType: T, payload: EventPayload<T>, rule?: EscalationRule,
  ): Promise<boolean> {
    const ref = referenceDue ? new Date(referenceDue).getTime() : 'none';
    const eventId = await enqueueDomainEvent(client, tenantId, eventType, c.id, payload,
      { producer: 'omnicontact-worker', dedupeKey: `sla-alert:${c.id}:${type}:${level}:${ref}` });
    if (!eventId) return false;
    const ins = await client.query<{ id: string }>(
      `INSERT INTO cases.sla_alerts (tenant_id, case_id, sla_instance_id, alert_type, escalation_level, reference_due_at,
                                     evaluated_at, consumed_pct, policy_id, policy_version, target_user_id, target_team_id, outbox_event_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (tenant_id, case_id, alert_type, escalation_level, COALESCE(reference_due_at, '-infinity'::timestamptz)) DO NOTHING
       RETURNING id`,
      [tenantId, c.id, c.instance_id, type, level, referenceDue, at, pct, c.sla_policy_id, c.policy_version,
        rule?.target_user_id ?? null, rule?.target_team_id ?? null, eventId],
    );
    if (!ins.rows[0]) throw new Error(`Alerta SLA ${type} duplicada sin evento duplicado (caso ${c.id})`);
    await client.query(
      `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted)
       VALUES ($1, 'SYSTEM', NULL, $2, 'cases.pqrs_cases', $3, $4::jsonb)`,
      [tenantId, `PQRS_SLA_${type}`, c.id, JSON.stringify({
        alertId: ins.rows[0].id, escalationLevel: level, consumedPct: pct, policyId: c.sla_policy_id, policyVersion: c.policy_version,
        referenceDueAt: referenceDue ? new Date(referenceDue).toISOString() : null, evaluatedAt: at.toISOString(), outboxEventId: eventId,
      })],
    );
    return true;
  }
}
