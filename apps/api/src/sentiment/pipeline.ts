import { PoolClient } from 'pg';
import { raiseAlert, Severity } from '../alerts/alerts';
import { MessagingLogger } from '../messaging/log';
import { WorkerDb } from '../messaging/worker-db';
import { DETECTOR_CODE, DETECTOR_VERSION, detect, SignalCode, ThresholdSet, thresholdFor } from './detector';

export interface SentimentRunResult { analyzed: number; skipped: number; shadow: number; active: number; alerts: number }

interface Policy { id: string; detector_version: string; thresholds: ThresholdSet; languages: string[]; channels: string[] }

/**
 * Fase 10 — Pipeline de señales de sentimiento (worker).
 *
 * Analiza los mensajes ENTRANTES de clientes (texto) con el detector léxico aprobado:
 *  - Sin política APPROVED para la versión vigente del detector, o fuera de su idioma/canal → modo
 *    SOMBRA: registra la señal pero no levanta alertas ni la muestra al asesor como verdad.
 *  - Con política aprobada → modo ACTIVO: si una señal alcanza su umbral se levanta (o deduplica) una
 *    alerta SENTIMENT_ESCALATION para supervisión humana, con evidencia por referencia.
 *  - Idioma no soportado o texto vacío → qa.sentiment_skips (cobertura explícita, no «neutral»).
 * Nunca analiza mensajes de asesores (la señal no evalúa personas) ni guarda extractos del texto.
 */
export class SentimentPipeline {
  constructor(
    private readonly db: WorkerDb,
    private readonly logger: MessagingLogger,
    private readonly options: { lookbackDays?: number; batchSize?: number } = {},
  ) {}

  async runOnce(at: Date = new Date(), opts: { messageIds?: string[] } = {}): Promise<SentimentRunResult> {
    const total: SentimentRunResult = { analyzed: 0, skipped: 0, shadow: 0, active: 0, alerts: 0 };
    const since = new Date(at.getTime() - (this.options.lookbackDays ?? 30) * 86_400_000);
    const tenants = await this.db.query<{ t: string }>('SELECT t FROM qa.sentiment_pending_tenants($1, $2) AS t', [DETECTOR_VERSION, since]);
    for (const { t } of tenants.rows) {
      const r = await this.db.withTenantTx(t, 'sentiment-pipeline', (c) => this.runTenant(c, t, since, at, opts.messageIds ?? null));
      for (const k of Object.keys(total) as Array<keyof SentimentRunResult>) total[k] += r[k];
    }
    if (total.analyzed + total.skipped > 0) this.logger.log('info', 'sentiment.pipeline.run', { ...total, detector: DETECTOR_VERSION });
    return total;
  }

  private async runTenant(client: PoolClient, tenantId: string, since: Date, at: Date, ids: string[] | null): Promise<SentimentRunResult> {
    const r: SentimentRunResult = { analyzed: 0, skipped: 0, shadow: 0, active: 0, alerts: 0 };
    const pol = (await client.query<Policy>(
      `SELECT id, detector_version, thresholds, languages, channels::text[] AS channels
         FROM qa.sentiment_policies WHERE status = 'APPROVED'`,
    )).rows[0];
    // Una política aprobada para otra versión del detector no habilita esta versión
    const policy = pol && pol.detector_version === DETECTOR_VERSION ? pol : null;
    const msgs = await client.query<{ id: string; conversation_id: string; body_text: string | null; channel_type: string; lang: string | null; queue_id: string | null }>(
      `SELECT m.id, m.conversation_id, m.body_text, m.channel_type::text AS channel_type,
              COALESCE(m.locale, cv.detected_language) AS lang, cv.queue_id
         FROM conversation.messages m
         JOIN conversation.conversations cv ON cv.tenant_id = m.tenant_id AND cv.id = m.conversation_id
        WHERE m.direction = 'INBOUND' AND m.sender_type = 'CONTACT' AND m.body_text IS NOT NULL AND m.created_at >= $1
          AND NOT EXISTS (SELECT 1 FROM qa.sentiment_events se WHERE se.message_id = m.id AND se.detector_version = $2)
          AND NOT EXISTS (SELECT 1 FROM qa.sentiment_skips sk WHERE sk.message_id = m.id AND sk.detector_version = $2)
          AND ($3::uuid[] IS NULL OR m.id = ANY ($3::uuid[]))
        ORDER BY m.created_at LIMIT $4`,
      [since, DETECTOR_VERSION, ids, this.options.batchSize ?? 200],
    );
    for (const m of msgs.rows) {
      const d = detect(m.body_text, m.lang);
      if (d.status !== 'ANALYZED') {
        await client.query(
          `INSERT INTO qa.sentiment_skips (tenant_id, message_id, conversation_id, detector_version, reason, language, channel_type)
           VALUES ($1, $2, $3, $4, $5, $6, $7::channel.channel_type) ON CONFLICT DO NOTHING`,
          [tenantId, m.id, m.conversation_id, DETECTOR_VERSION, d.status, d.language, m.channel_type],
        );
        r.skipped += 1;
        continue;
      }
      const lang = d.language!;
      const active = Boolean(policy && policy.languages.includes(lang) && (policy.channels.length === 0 || policy.channels.includes(m.channel_type)));
      const signals = d.signals.map((s) => {
        const threshold = active ? thresholdFor(policy!.thresholds, s.signal, lang, m.channel_type) : null;
        return { ...s, threshold, exceeded: threshold !== null && s.score >= threshold };
      });
      const score = (sig: SignalCode) => d.signals.find((x) => x.signal === sig)?.score ?? 0;
      const ev = await client.query<{ id: string }>(
        `INSERT INTO qa.sentiment_events (tenant_id, conversation_id, message_id, modality, sentiment_label, sentiment_score,
           frustration_score, urgency_score, escalation_risk_score, language, model_version, evidence_excerpt, detected_at,
           detector_code, detector_version, policy_version_id, mode, channel_type, signals, data_origin)
         VALUES ($1, $2, $3, 'TEXT', $4, $5, $6, $7, $8, $9, $10, NULL, $11, $12, $10, $13, $14, $15::channel.channel_type, $16::jsonb, 'OPERATIONAL')
         ON CONFLICT DO NOTHING RETURNING id`,
        [tenantId, m.conversation_id, m.id, d.label, d.sentimentScore, score('FRUSTRATION'), score('URGENCY'), score('COMPLAINT_RISK'),
          lang, DETECTOR_VERSION, at, DETECTOR_CODE, active ? policy!.id : null, active ? 'ACTIVE' : 'SHADOW', m.channel_type,
          JSON.stringify(signals)],
      );
      r.analyzed += 1;
      if (active) r.active += 1; else r.shadow += 1;
      const exceeded = signals.filter((s) => s.exceeded);
      if (!ev.rows[0] || exceeded.length === 0) continue;
      const kinds = exceeded.map((s) => s.signal);
      const severity: Severity = kinds.includes('COMPLAINT_RISK') || kinds.length >= 2 ? 'HIGH' : 'MEDIUM';
      const alert = await raiseAlert(client, tenantId, {
        alertType: 'SENTIMENT_ESCALATION', severity, source: 'SENTIMENT_DETECTOR', dedupeKey: `sentiment:${m.conversation_id}`,
        title: `Señal de cliente: ${kinds.join(' + ')}`,
        reasonSummary: exceeded.map((s) => `${s.signal} ${s.score.toFixed(2)} ≥ ${s.threshold!.toFixed(2)} (${s.rules.filter((x) => !x.negated).map((x) => x.code).join(', ')})`).join('; ')
          + '. Señal de apoyo: requiere revisión humana; no es base de sanciones.',
        evidence: { messageId: m.id, conversationId: m.conversation_id, sentimentEventId: ev.rows[0].id, detectorVersion: DETECTOR_VERSION,
          policyVersionId: policy!.id, language: lang, channel: m.channel_type,
          signals: exceeded.map((s) => ({ signal: s.signal, score: s.score, threshold: s.threshold, rules: s.rules })) },
        conversationId: m.conversation_id, queueId: m.queue_id,
      }, at);
      await client.query(`UPDATE qa.sentiment_events SET alert_id = $2 WHERE id = $1`, [ev.rows[0].id, alert.alertId]);
      r.alerts += 1;
    }
    return r;
  }
}
