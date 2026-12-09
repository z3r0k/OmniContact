import { PoolClient } from 'pg';
import { enqueueDomainEvent } from '../messaging/domain-events';

/**
 * Fase 10 — Alertas operativas (M19). Funciones compartidas por la API y el worker; siempre dentro de
 * una transacción con contexto de tenant (RLS).
 *
 * Ciclo: OPEN (raised) → ACKNOWLEDGED → IN_PROGRESS → RESOLVED | DISMISSED. La base valida las
 * transiciones (trg_alert_lifecycle) y el historial (qa.alert_events) es de solo inserción.
 * Deduplicación: una sola alerta abierta por `dedupe_key`; una reaparición incrementa el contador,
 * puede subir la severidad y queda en el historial con su evidencia.
 * Escalamiento: si nadie reconoce antes de `ack_due_at`, sube el nivel y la prioridad y se avisa.
 */
export type Severity = 'INFO' | 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
export type AlertType = 'SENTIMENT_ESCALATION' | 'SLA_WARNING' | 'SLA_BREACH' | 'QA_CRITICAL_FAIL' | 'AI_PROMPT_INJECTION'
  | 'AI_ABSTENTION_SPIKE' | 'CONNECTOR_DEGRADED' | 'QUEUE_OVERFLOW' | 'SECURITY_ANOMALY';

/** Plazo de reconocimiento por severidad (minutos). Valores operativos PROPUESTOS, pendientes de aprobación. */
export const ACK_WINDOW_MIN: Record<Severity, number> = { CRITICAL: 5, HIGH: 15, MEDIUM: 60, LOW: 240, INFO: 1440 };
export const PRIORITY_OF: Record<Severity, number> = { CRITICAL: 1, HIGH: 2, MEDIUM: 3, LOW: 4, INFO: 4 };
export const MAX_ESCALATION_LEVEL = 3;

export interface RaiseInput {
  alertType: AlertType;
  severity: Severity;
  source: string;
  dedupeKey: string;
  title: string;
  reasonSummary: string;
  evidence: Record<string, unknown>;
  conversationId?: string | null;
  caseId?: string | null;
  queueId?: string | null;
}

export async function raiseAlert(client: PoolClient, tenantId: string, a: RaiseInput, at: Date = new Date()) {
  const ackDue = new Date(at.getTime() + ACK_WINDOW_MIN[a.severity] * 60_000);
  const ins = await client.query<{ id: string }>(
    `INSERT INTO qa.alerts (tenant_id, alert_type, severity, status, conversation_id, case_id, queue_id, title, reason_summary,
                            evidence_payload, raised_at, source, dedupe_key, priority, ack_due_at, last_occurred_at, data_origin)
     VALUES ($1, $2, $3::qa.alert_severity, 'OPEN', $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14, $10, 'OPERATIONAL')
     ON CONFLICT (tenant_id, dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS')
     DO NOTHING RETURNING id`,
    [tenantId, a.alertType, a.severity, a.conversationId ?? null, a.caseId ?? null, a.queueId ?? null, a.title.slice(0, 200),
      a.reasonSummary.slice(0, 1000), JSON.stringify(a.evidence), at, a.source, a.dedupeKey, PRIORITY_OF[a.severity], ackDue],
  );
  if (ins.rows[0]) {
    const alertId = ins.rows[0].id;
    await client.query(
      `INSERT INTO qa.alert_events (tenant_id, alert_id, event_type, to_status, actor_type, details)
       VALUES ($1, $2, 'RAISED', 'OPEN', 'SYSTEM', $3::jsonb)`,
      [tenantId, alertId, JSON.stringify({ severity: a.severity, source: a.source, evidence: a.evidence })],
    );
    await enqueueDomainEvent(client, tenantId, 'OperationalAlertRaised', alertId,
      { alertId, alertType: a.alertType, severity: a.severity, priority: PRIORITY_OF[a.severity] },
      { producer: 'omnicontact-alerts', dedupeKey: `alert-raised:${alertId}` });
    return { alertId, created: true };
  }
  // Ya hay una alerta abierta con esa clave: se registra la reaparición
  const upd = await client.query<{ id: string; severity: Severity }>(
    `UPDATE qa.alerts SET occurrence_count = occurrence_count + 1, last_occurred_at = $3,
            severity = GREATEST(severity, $4::qa.alert_severity), priority = LEAST(priority, $5)
      WHERE tenant_id = $1 AND dedupe_key = $2 AND status IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS')
      RETURNING id, severity::text AS severity`,
    [tenantId, a.dedupeKey, at, a.severity, PRIORITY_OF[a.severity]],
  );
  const alertId = upd.rows[0].id;
  await client.query(
    `INSERT INTO qa.alert_events (tenant_id, alert_id, event_type, actor_type, details)
     VALUES ($1, $2, 'REOCCURRED', 'SYSTEM', $3::jsonb)`,
    [tenantId, alertId, JSON.stringify({ severity: a.severity, evidence: a.evidence })],
  );
  return { alertId, created: false };
}

/** Escala las alertas abiertas cuyo reconocimiento venció. Devuelve cuántas escaló. */
export async function escalateOverdue(client: PoolClient, tenantId: string, at: Date = new Date()): Promise<number> {
  const due = await client.query<{ id: string; alert_type: string; severity: Severity; escalation_level: number; priority: number }>(
    `SELECT id, alert_type, severity::text AS severity, escalation_level, priority FROM qa.alerts
      WHERE status = 'OPEN' AND data_origin <> 'SEED_DEMO' AND ack_due_at < $1 AND escalation_level < $2
      ORDER BY ack_due_at LIMIT 200 FOR UPDATE SKIP LOCKED`,
    [at, MAX_ESCALATION_LEVEL],
  );
  for (const a of due.rows) {
    const level = a.escalation_level + 1;
    const priority = Math.max(1, a.priority - 1);
    const nextDue = new Date(at.getTime() + ACK_WINDOW_MIN[a.severity] * 60_000);
    await client.query(
      `UPDATE qa.alerts SET escalation_level = $2, escalated_at = $3, priority = $4, ack_due_at = $5 WHERE id = $1`,
      [a.id, level, at, priority, nextDue],
    );
    await client.query(
      `INSERT INTO qa.alert_events (tenant_id, alert_id, event_type, from_status, to_status, actor_type, details)
       VALUES ($1, $2, 'ESCALATED', 'OPEN', 'OPEN', 'SYSTEM', $3::jsonb)`,
      [tenantId, a.id, JSON.stringify({ escalationLevel: level, priority, nextAckDueAt: nextDue.toISOString() })],
    );
    await enqueueDomainEvent(client, tenantId, 'OperationalAlertEscalated', a.id,
      { alertId: a.id, alertType: a.alert_type, escalationLevel: level },
      { producer: 'omnicontact-alerts', dedupeKey: `alert-escalated:${a.id}:${level}` });
  }
  return due.rows.length;
}
