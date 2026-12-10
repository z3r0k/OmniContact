import { createHash } from 'crypto';
import { PERMISSIONS } from '../auth/permissions';
import { Broker, sendToQueueConfirmed } from './broker';
import { MessagingConfig } from './config';
import { enqueueDomainEvent } from './domain-events';
import { EventHandler } from './event-consumer';
import { MessagingLogger, safeErrorMessage } from './log';
import { usersWithAnyPermission } from './notification-dispatcher';
import { WorkerDb } from './worker-db';
import { recordBacklogSample } from '../observability/metrics';

/** UUID determinista (para deduplicar avisos operativos por ventana de tiempo). */
export function deterministicUuid(seed: string): string {
  const h = createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Vencimientos (Fase 2, tarea 7): detecta casos PQRS y tareas próximos a vencer o vencidos
 * y escribe el evento en la Outbox con dedupeKey (uno por registro, tipo y fecha de vencimiento).
 * Fase 4: los casos con SLA hábil (calc_mode = BUSINESS_CALENDAR) los evalúa SlaMonitor con el
 * umbral de su política; aquí quedan solo los casos legado (minutos corridos) y las tareas.
 */
export class DueDateMonitor {
  constructor(
    private readonly db: WorkerDb,
    private readonly config: MessagingConfig,
    private readonly logger: MessagingLogger,
  ) {}

  async runOnce(): Promise<number> {
    const tenants = await this.db.query<{ t: string }>('SELECT t FROM integration.active_tenant_ids() AS t');
    let created = 0;
    for (const { t } of tenants.rows) {
      created += await this.db.withTenantTx(t, 'due-date-monitor', async (client) => {
        let n = 0;
        const cases = await client.query<{ id: string; case_number: string; due_at: Date; assigned_user_id: string | null; overdue: boolean }>(
          `SELECT id, case_number, due_at, assigned_user_id, due_at <= now() AS overdue
             FROM cases.pqrs_cases
            WHERE status::text NOT IN ('RESOLVED','CLOSED','CANCELLED') AND due_at IS NOT NULL
              AND due_at <= now() + make_interval(mins => $1)
              AND NOT EXISTS (SELECT 1 FROM cases.sla_instances si
                               WHERE si.tenant_id = pqrs_cases.tenant_id AND si.case_id = pqrs_cases.id
                                 AND si.calc_mode = 'BUSINESS_CALENDAR')
            ORDER BY due_at LIMIT 500`,
          [this.config.dueWarningMinutes],
        );
        for (const c of cases.rows) {
          const type = c.overdue ? 'CaseSlaBreached' : 'CaseSlaWarning';
          const id = await enqueueDomainEvent(client, t, type, c.id,
            { caseId: c.id, caseNumber: c.case_number, dueAt: new Date(c.due_at).toISOString(), assignedUserId: c.assigned_user_id },
            { producer: 'omnicontact-worker', dedupeKey: `${type}:${c.id}:${new Date(c.due_at).getTime()}` });
          if (id) n += 1;
        }
        const items = await client.query<{ id: string; due_at: Date; assigned_coordinator_id: string | null; overdue: boolean }>(
          `SELECT id, due_at, assigned_coordinator_id, due_at <= now() AS overdue
             FROM cases.work_items
            WHERE status::text NOT IN ('RESOLVED','CLOSED','CANCELLED') AND due_at IS NOT NULL
              AND due_at <= now() + make_interval(mins => $1)
            ORDER BY due_at LIMIT 500`,
          [this.config.dueWarningMinutes],
        );
        for (const w of items.rows) {
          const type = w.overdue ? 'WorkItemOverdue' : 'WorkItemDueSoon';
          const id = await enqueueDomainEvent(client, t, type, w.id,
            { workItemId: w.id, dueAt: new Date(w.due_at).toISOString(), assignedUserId: w.assigned_coordinator_id },
            { producer: 'omnicontact-worker', dedupeKey: `${type}:${w.id}:${new Date(w.due_at).getTime()}` });
          if (id) n += 1;
        }
        return n;
      });
    }
    if (created > 0) this.logger.log('info', 'monitor.due_events_enqueued', { count: created });
    return created;
  }
}

export interface BacklogAlert {
  tenantId: string;
  kind: 'BACKLOG_STALE' | 'PUBLISHER_DLQ' | 'CONSUMER_DLQ';
  value: number;
}

/**
 * "Nada atascado en silencio": revisa antigüedad del backlog de la Outbox, eventos que el
 * publicador no pudo entregar y mensajes en cuarentena. Registra un log de alerta y deja un
 * aviso IN_APP a quienes operan la mensajería. El aviso se escribe DIRECTO en la base (no por
 * el bus), porque el bus puede ser justamente lo que falla. Un aviso por tipo y hora.
 */
export class BacklogMonitor {
  constructor(
    private readonly db: WorkerDb,
    private readonly config: MessagingConfig,
    private readonly logger: MessagingLogger,
  ) {}

  async runOnce(now = new Date()): Promise<BacklogAlert[]> {
    const alerts: BacklogAlert[] = [];
    const backlog = await this.db.query<{ tenant_id: string; pending: string; oldest_pending_at: Date | null; dead: string }>(
      'SELECT tenant_id, pending, oldest_pending_at, dead FROM integration.outbox_global_backlog()',
    );
    recordBacklogSample(backlog.rows.map((b) => ({
      pending: Number(b.pending),
      dead: Number(b.dead),
      oldestPendingSeconds: b.oldest_pending_at ? Math.max(0, Math.floor((now.getTime() - new Date(b.oldest_pending_at).getTime()) / 1000)) : 0,
    })));
    for (const b of backlog.rows) {
      const ageSec = b.oldest_pending_at ? Math.floor((now.getTime() - new Date(b.oldest_pending_at).getTime()) / 1000) : 0;
      if (ageSec > this.config.backlogAlertSeconds) alerts.push({ tenantId: b.tenant_id, kind: 'BACKLOG_STALE', value: ageSec });
      if (Number(b.dead) > 0) alerts.push({ tenantId: b.tenant_id, kind: 'PUBLISHER_DLQ', value: Number(b.dead) });
    }
    const tenants = await this.db.query<{ t: string }>('SELECT t FROM integration.active_tenant_ids() AS t');
    for (const { t } of tenants.rows) {
      const q = await this.db.withTenantTx(t, 'backlog-monitor', (client) =>
        client.query<{ n: number }>(`SELECT count(*)::int AS n FROM integration.dead_letter_messages WHERE status = 'QUARANTINED'`));
      if ((q.rows[0]?.n ?? 0) > 0) alerts.push({ tenantId: t, kind: 'CONSUMER_DLQ', value: q.rows[0].n });
    }

    const hourBucket = now.toISOString().slice(0, 13);
    for (const a of alerts) {
      this.logger.log('warn', 'monitor.messaging_alert', { tenantId: a.tenantId, kind: a.kind, value: a.value });
      try {
        await this.db.withTenantTx(a.tenantId, 'backlog-monitor', async (client) => {
          const recipients = await usersWithAnyPermission(client, [PERMISSIONS.MESSAGING_MANAGE]);
          const sourceId = deterministicUuid(`${a.tenantId}:${a.kind}:${hourBucket}`);
          for (const userId of recipients) {
            await client.query(
              `INSERT INTO integration.notification_jobs (
                 tenant_id, recipient_user_id, notification_channel, template_code, payload, priority, status, sent_at, source_event_id
               ) VALUES ($1, $2, 'IN_APP', 'MESSAGING_ALERT', $3::jsonb, 'HIGH', 'SENT', now(), $4)
               ON CONFLICT (tenant_id, source_event_id, recipient_user_id, template_code) WHERE source_event_id IS NOT NULL DO NOTHING`,
              [a.tenantId, userId, JSON.stringify({ kind: a.kind, value: a.value, hour: hourBucket }), sourceId],
            );
          }
        });
      } catch (err) {
        this.logger.log('error', 'monitor.alert_notification_failed', { tenantId: a.tenantId, kind: a.kind, error: safeErrorMessage(err) });
      }
    }
    return alerts;
  }
}

/**
 * Reprocesamiento controlado: solo mensajes que una persona autorizada marcó
 * REPROCESS_REQUESTED (con motivo y auditoría) desde la API. Se reenvían a la cola de trabajo
 * del consumidor con el contador de intentos reiniciado. La Inbox impide efectos duplicados.
 */
export class DeadLetterReprocessor {
  constructor(
    private readonly db: WorkerDb,
    private readonly broker: Broker,
    private readonly config: MessagingConfig,
    private readonly logger: MessagingLogger,
    private readonly handlers: EventHandler[],
  ) {}

  async runOnce(): Promise<number> {
    if (!this.broker.isConnected) return 0;
    const tenants = await this.db.query<{ t: string }>('SELECT t FROM integration.dead_letter_due_tenants() AS t');
    let n = 0;
    for (const { t } of tenants.rows) {
      const rows = await this.db.withTenantTx(t, 'dlq-reprocessor', (client) =>
        client.query<{ id: string; consumer_name: string; event_id: string; envelope: Record<string, unknown>; correlation_id: string | null }>(
          `SELECT id, consumer_name, event_id, envelope, correlation_id FROM integration.dead_letter_messages
            WHERE status = 'REPROCESS_REQUESTED' ORDER BY updated_at LIMIT 100`));
      for (const r of rows.rows) {
        const handler = this.handlers.find((h) => h.topology.name === r.consumer_name);
        if (!handler) {
          this.logger.log('error', 'dlq.unknown_consumer', { tenantId: t, deadLetterId: r.id, consumer: r.consumer_name });
          continue;
        }
        try {
          await sendToQueueConfirmed(this.broker.confirmChannel(), handler.topology.queue, Buffer.from(JSON.stringify(r.envelope)), {
            messageId: r.event_id,
            type: String(r.envelope.eventType ?? ''),
            contentType: 'application/json',
            correlationId: r.correlation_id ?? undefined,
            headers: { 'x-attempt': 1, 'x-reprocess-of': r.id },
          }, this.config.publisherConfirmTimeoutMs);
          await this.db.withTenantTx(t, r.correlation_id, (client) =>
            client.query(
              `UPDATE integration.dead_letter_messages SET status = 'REPROCESSED', reprocess_count = reprocess_count + 1, updated_at = now()
                WHERE id = $1 AND status = 'REPROCESS_REQUESTED'`, [r.id]));
          n += 1;
          this.logger.log('info', 'dlq.reprocessed', { tenantId: t, deadLetterId: r.id, eventId: r.event_id, consumer: r.consumer_name });
        } catch (err) {
          this.logger.log('warn', 'dlq.reprocess_failed', { tenantId: t, deadLetterId: r.id, error: safeErrorMessage(err) });
          break;
        }
      }
    }
    return n;
  }
}
