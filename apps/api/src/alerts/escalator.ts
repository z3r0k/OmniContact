import { MessagingLogger } from '../messaging/log';
import { WorkerDb } from '../messaging/worker-db';
import { escalateOverdue, MAX_ESCALATION_LEVEL } from './alerts';

/** Fase 10 — Escalamiento de alertas abiertas sin reconocer (worker). */
export class AlertEscalator {
  constructor(private readonly db: WorkerDb, private readonly logger: MessagingLogger) {}

  async runOnce(at: Date = new Date()): Promise<number> {
    const tenants = await this.db.query<{ t: string }>('SELECT t FROM qa.alert_escalation_due_tenants($1::smallint) AS t', [MAX_ESCALATION_LEVEL]);
    let total = 0;
    for (const { t } of tenants.rows) total += await this.db.withTenantTx(t, 'alert-escalator', (c) => escalateOverdue(c, t, at));
    if (total > 0) this.logger.log('info', 'alerts.escalated', { count: total });
    return total;
  }
}
