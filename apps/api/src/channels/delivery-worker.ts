import { randomUUID } from 'node:crypto';
import { PoolClient } from 'pg';
import { FetchLike } from '../ai/llm-provider';
import type { MessagingLogger } from '../messaging/log';
import type { WorkerDb } from '../messaging/worker-db';
import { brevoApiAdapter, readBrevoConfig } from './adapters/brevo-api';
import { metaWhatsappAdapter } from './adapters/meta-whatsapp';
import { deliveryMessageId, readEmailConfig, smtpImapAdapter } from './adapters/smtp-imap';
import { OutboundAdapter, SendRequest, SendResult } from './adapters/types';
import { loadAccountSecretRefs, resolveSecrets } from './channel-secrets';
import { loadSendFacts, TemplateRef } from './outbound-queue';
import { retryDelayMs } from './send-policy';

/**
 * Fase 8 — Worker de entregas salientes (WhatsApp y correo). Ciclo por organización:
 *  1. Reconciliación: SENDING con candado vencido → UNCONFIRMED (el proceso murió a mitad del envío;
 *     NO se reenvía a ciegas para no duplicar: lo decide una persona con «reintentar»).
 *  2. Reclamo atómico (FOR UPDATE SKIP LOCKED) → SENDING con candado.
 *  3. Por entrega: re-evaluar política (pudo llegar una baja), cupo de rate limit en la base, secretos,
 *     envío por el adaptador SIN conexión de base abierta, y registro del intento.
 *  Resultado: SENT | QUEUED (reintento con backoff+jitter) | DLQ (agotó intentos) | FAILED (permanente)
 *  | BLOCKED (política o secreto) | UNCONFIRMED (timeout ambiguo de WhatsApp o de la API de Brevo: el
 *  proveedor pudo aceptarlo).
 */
export const ADAPTERS: Record<string, OutboundAdapter> = {
  META_WHATSAPP_CLOUD: metaWhatsappAdapter,
  SMTP_IMAP: smtpImapAdapter,
  BREVO_API: brevoApiAdapter,
};

export interface DeliveryWorkerOptions {
  batchSize?: number;
  lockMs?: number;
  fetchImpl?: FetchLike;
  adapters?: Record<string, OutboundAdapter>;
  rand?: () => number;
}

interface Claimed {
  id: string;
  message_id: string;
  /** Texto exacto (microsegundos) para la FK compuesta del mensaje particionado. */
  message_created_at: string;
  conversation_id: string;
  channel_account_id: string;
  adapter_kind: string;
  attempts: number;
  max_attempts: number;
  idempotency_key: string;
  correlation_id: string | null;
}

export class OutboundDeliveryWorker {
  private readonly batchSize: number;
  private readonly lockMs: number;
  private readonly adapters: Record<string, OutboundAdapter>;

  constructor(private readonly db: WorkerDb, private readonly logger: MessagingLogger, private readonly opts: DeliveryWorkerOptions = {}) {
    this.batchSize = opts.batchSize ?? 20;
    this.lockMs = opts.lockMs ?? 120_000;
    this.adapters = opts.adapters ?? ADAPTERS;
  }

  async runOnce(): Promise<{ sent: number; retried: number; failed: number; blocked: number; unconfirmed: number }> {
    const totals = { sent: 0, retried: 0, failed: 0, blocked: 0, unconfirmed: 0 };
    const tenants = await this.db.query<{ t: string }>('SELECT channel.delivery_pending_tenants() AS t');
    for (const { t: tenantId } of tenants.rows) {
      const correlationId = `delivery-worker:${randomUUID()}`;
      const claimed = await this.db.withTenantTx(tenantId, correlationId, async (client) => {
        const stale = await client.query<{ id: string }>(
          `UPDATE channel.outbound_deliveries SET status = 'UNCONFIRMED', status_at = now(), updated_at = now(), locked_until = NULL,
                  last_error_code = 'SEND_OUTCOME_UNKNOWN', last_error_message = 'El proceso de envío no confirmó el resultado'
            WHERE status = 'SENDING' AND locked_until < now() RETURNING id`,
        );
        for (const s of stale.rows) await this.audit(client, tenantId, s.id, 'CHANNEL_DELIVERY_UNCONFIRMED', { reason: 'STALE_SENDING_LOCK' }, correlationId);
        totals.unconfirmed += stale.rowCount ?? 0;
        const r = await client.query<Claimed>(
          `UPDATE channel.outbound_deliveries d
              SET status = 'SENDING', attempts = d.attempts + 1, locked_until = now() + ($1::int * interval '1 millisecond'), updated_at = now()
            WHERE d.id IN (
              SELECT id FROM channel.outbound_deliveries
               WHERE status = 'QUEUED' AND next_attempt_at <= now() AND adapter_kind = ANY($3::text[])
               ORDER BY next_attempt_at LIMIT $2 FOR UPDATE SKIP LOCKED)
            RETURNING d.id, d.message_id, d.message_created_at::text AS message_created_at, d.conversation_id, d.channel_account_id, d.adapter_kind,
                      d.attempts, d.max_attempts, d.idempotency_key, d.correlation_id`,
          [this.lockMs, this.batchSize, Object.keys(this.adapters)],
        );
        return r.rows;
      });
      for (const d of claimed) {
        const outcome = await this.deliver(tenantId, d).catch((err) => {
          this.logger.log('error', 'channel.delivery.unexpected', { deliveryId: d.id, error: String((err as Error).message).slice(0, 200) });
          return 'error' as const;
        });
        if (outcome === 'SENT') totals.sent += 1;
        else if (outcome === 'QUEUED' || outcome === 'THROTTLED') totals.retried += 1;
        else if (outcome === 'BLOCKED') totals.blocked += 1;
        else if (outcome === 'UNCONFIRMED') totals.unconfirmed += 1;
        else totals.failed += 1;
      }
    }
    return totals;
  }

  private async deliver(tenantId: string, d: Claimed): Promise<string> {
    const correlationId = d.correlation_id ?? `delivery:${d.id}`;
    const adapter = this.adapters[d.adapter_kind];

    // Preparación en una transacción corta: política, cupo, secretos y armado del mensaje
    const prep = await this.db.withTenantTx(tenantId, correlationId, async (client) => {
      const msg = await client.query<{ body_text: string | null; content_type: string; body_structured: { template?: TemplateRef; subject?: string } | null }>(
        `SELECT body_text, content_type, body_structured FROM conversation.messages WHERE id = $1 AND created_at = $2::timestamptz`,
        [d.message_id, d.message_created_at],
      );
      const template = msg.rows[0]?.content_type === 'TEMPLATE' ? msg.rows[0].body_structured?.template ?? null : null;
      const facts = await loadSendFacts(client, d.conversation_id, template);
      if (!facts.decision.allowed) return { kind: 'BLOCK' as const, reason: facts.decision.reason };

      const refs = await loadAccountSecretRefs(client, d.channel_account_id);
      const secrets = resolveSecrets(refs, adapter.sendSecrets);
      if (!secrets.ok) return { kind: 'BLOCK' as const, reason: secrets.reason };

      const rl = (facts.config.rateLimit ?? {}) as { perSecond?: number; perMinute?: number };
      const rlc = await client.query<{ rate_limit_config: { perSecond?: number; perMinute?: number } }>(
        `SELECT rate_limit_config FROM channel.channel_accounts WHERE id = $1`, [d.channel_account_id]);
      const perSecond = Number(rlc.rows[0]?.rate_limit_config?.perSecond ?? rl.perSecond ?? 10);
      const perMinute = Number(rlc.rows[0]?.rate_limit_config?.perMinute ?? rl.perMinute ?? 300);
      const slot = await client.query<{ ok: boolean }>('SELECT channel.take_send_slot($1, $2, $3, $4) AS ok', [tenantId, d.channel_account_id, perSecond, perMinute]);
      if (!slot.rows[0].ok) return { kind: 'THROTTLE' as const };

      const req: SendRequest = {
        deliveryId: d.id,
        idempotencyKey: d.idempotency_key,
        to: facts.recipient!,
        text: msg.rows[0]?.body_text ?? '',
        template,
      };
      if (d.adapter_kind === 'SMTP_IMAP' || d.adapter_kind === 'BREVO_API') {
        const production = process.env.NODE_ENV === 'production';
        const cfg = d.adapter_kind === 'SMTP_IMAP' ? readEmailConfig(facts.config, production) : readBrevoConfig(facts.config, production);
        if (!cfg.ok) return { kind: 'BLOCK' as const, reason: cfg.reason };
        const th = await client.query<{ external_conversation_id: string | null; last_in: string | null; subject: string | null }>(
          `SELECT c.external_conversation_id,
                  (SELECT m.external_message_id FROM conversation.messages m WHERE m.conversation_id = c.id AND m.direction = 'INBOUND'
                    ORDER BY m.sent_at DESC LIMIT 1) AS last_in,
                  (SELECT m.body_structured->>'subject' FROM conversation.messages m WHERE m.conversation_id = c.id AND m.direction = 'INBOUND'
                    AND m.body_structured ? 'subject' ORDER BY m.sent_at ASC LIMIT 1) AS subject
             FROM conversation.conversations c WHERE c.id = $1`,
          [d.conversation_id],
        );
        const t = th.rows[0];
        const refsChain = [t?.external_conversation_id, t?.last_in].filter((x, i, a): x is string => Boolean(x) && a.indexOf(x) === i);
        // F13-07: la respuesta de un caso lleva su propio asunto, con el número de radicado
        const own = msg.rows[0]?.body_structured?.subject;
        const subject = own ? own : t?.subject ? (/^re:/i.test(t.subject) ? t.subject : `Re: ${t.subject}`) : 'Respuesta a su solicitud';
        // Brevo asigna su propio Message-ID (se guarda el devuelto); SMTP usa el nuestro, estable entre reintentos
        const messageId = 'messageIdDomain' in cfg.cfg ? deliveryMessageId(d.id, cfg.cfg.messageIdDomain) : '';
        req.email = { subject, inReplyTo: t?.last_in ?? null, references: refsChain, messageId };
      }
      return {
        kind: 'SEND' as const,
        req,
        account: { id: d.channel_account_id, tenantId, channelType: facts.channelType, provider: facts.provider, adapterKind: d.adapter_kind, config: facts.config, secrets: secrets.values },
      };
    });

    if (prep.kind === 'THROTTLE') {
      // Cupo local agotado: no es un intento contra el proveedor, se devuelve el contador
      await this.db.withTenantTx(tenantId, correlationId, (c) => c.query(
        `UPDATE channel.outbound_deliveries SET status = 'QUEUED', attempts = attempts - 1, locked_until = NULL,
                next_attempt_at = now() + interval '1 second', updated_at = now() WHERE id = $1 AND status = 'SENDING'`, [d.id]));
      return 'THROTTLED';
    }
    if (prep.kind === 'BLOCK') {
      await this.db.withTenantTx(tenantId, correlationId, async (c) => {
        await c.query(
          `UPDATE channel.outbound_deliveries SET status = 'BLOCKED', block_reason = $2, attempts = attempts - 1, locked_until = NULL,
                  status_at = now(), updated_at = now() WHERE id = $1 AND status = 'SENDING'`, [d.id, prep.reason]);
        await this.audit(c, tenantId, d.id, 'CHANNEL_DELIVERY_BLOCKED', { reason: prep.reason, stage: 'PRE_SEND' }, correlationId);
      });
      this.logger.log('warn', 'channel.delivery.blocked', { deliveryId: d.id, reason: prep.reason });
      return 'BLOCKED';
    }

    let result: SendResult;
    try {
      result = await adapter.send(prep.account, prep.req, { fetchImpl: this.opts.fetchImpl });
    } catch (err) {
      result = { ok: false, retryable: true, code: 'ADAPTER_ERROR', message: String((err as Error).message).slice(0, 200), httpStatus: null, retryAfterMs: null, latencyMs: 0 };
    }
    return this.record(tenantId, d, result, correlationId);
  }

  private async record(tenantId: string, d: Claimed, r: SendResult, correlationId: string): Promise<string> {
    return this.db.withTenantTx(tenantId, correlationId, async (client) => {
      let next: string;
      let attemptStatus: string;
      let nextAt: Date | null = null;
      if (r.ok) {
        next = 'SENT';
        attemptStatus = 'SENT';
      } else if (r.code === 'TIMEOUT' && (d.adapter_kind === 'META_WHATSAPP_CLOUD' || d.adapter_kind === 'BREVO_API')) {
        // WhatsApp no ofrece clave de idempotencia: un timeout es ambiguo y reintentar podría duplicar
        next = 'UNCONFIRMED';
        attemptStatus = 'FAILED_RETRYABLE';
      } else if (r.retryable && d.attempts < d.max_attempts) {
        next = 'QUEUED';
        attemptStatus = r.code === 'RATE_LIMITED' ? 'RATE_LIMITED' : 'FAILED_RETRYABLE';
        nextAt = new Date(Date.now() + retryDelayMs(d.attempts, this.opts.rand, r.retryAfterMs));
      } else if (r.retryable) {
        next = 'DLQ';
        attemptStatus = r.code === 'RATE_LIMITED' ? 'RATE_LIMITED' : 'FAILED_RETRYABLE';
      } else {
        next = 'FAILED';
        attemptStatus = 'FAILED_PERMANENT';
      }

      await client.query(
        `INSERT INTO channel.channel_delivery_attempts (tenant_id, channel_account_id, conversation_id, message_id, message_created_at,
           attempt_number, idempotency_key, provider_message_id, http_status_code, delivery_status, error_code, error_message, latency_ms, next_retry_at)
         VALUES ($1, $2, $3, $4, $5::timestamptz, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (tenant_id, idempotency_key, attempt_number) DO NOTHING`,
        [tenantId, d.channel_account_id, d.conversation_id, d.message_id, d.message_created_at, d.attempts, d.idempotency_key,
          r.ok ? r.providerMessageId : null, r.httpStatus, attemptStatus, r.ok ? null : r.code, r.ok ? null : r.message, Math.max(0, Math.round(r.latencyMs)), nextAt],
      );
      // Solo si sigue en SENDING (un operador pudo intervenir); un callback temprano no se pisa
      await client.query(
        `UPDATE channel.outbound_deliveries
            SET status = CASE WHEN status = 'SENDING' THEN $2 ELSE status END,
                provider_message_id = COALESCE($3, provider_message_id),
                next_attempt_at = COALESCE($4, next_attempt_at), locked_until = NULL,
                last_error_code = $5, last_error_message = $6, status_at = now(), updated_at = now()
          WHERE id = $1`,
        [d.id, next, r.ok ? r.providerMessageId : null, nextAt, r.ok ? null : r.code, r.ok ? null : r.message],
      );
      if (r.ok) {
        await client.query(`UPDATE conversation.messages SET external_message_id = COALESCE(external_message_id, $3) WHERE id = $1 AND created_at = $2::timestamptz`,
          [d.message_id, d.message_created_at, r.providerMessageId]);
        await client.query(
          `INSERT INTO conversation.message_delivery_statuses (tenant_id, message_id, message_created_at, provider_message_id, status)
           VALUES ($1, $2, $3::timestamptz, $4, 'SENT')`, [tenantId, d.message_id, d.message_created_at, r.providerMessageId]);
      }
      if (next === 'FAILED' || next === 'DLQ' || next === 'UNCONFIRMED') {
        await this.audit(client, tenantId, d.id, `CHANNEL_DELIVERY_${next}`, { code: r.ok ? null : r.code, attempts: d.attempts, adapterKind: d.adapter_kind }, correlationId);
      }
      this.logger.log(r.ok ? 'info' : 'warn', 'channel.delivery.attempt', {
        deliveryId: d.id, adapterKind: d.adapter_kind, attempt: d.attempts, outcome: next, code: r.ok ? null : r.code, latencyMs: r.latencyMs,
      });
      return next;
    });
  }

  private async audit(client: PoolClient, tenantId: string, deliveryId: string, action: string, detail: Record<string, unknown>, correlationId: string) {
    await client.query(
      `INSERT INTO audit.audit_events (tenant_id, actor_type, action, resource_type, resource_id, after_redacted, correlation_id)
       VALUES ($1, 'SYSTEM', $2, 'channel.outbound_deliveries', $3, $4::jsonb, $5)`,
      [tenantId, action, deliveryId, JSON.stringify(detail), correlationId],
    );
  }
}
