import { randomUUID } from 'node:crypto';
import type { AntivirusScanner } from '../knowledge/antivirus';
import type { MessagingLogger } from '../messaging/log';
import type { WorkerDb } from '../messaging/worker-db';
import { readBrevoConfig } from './adapters/brevo-api';
import { fetchNewEmails, ImapReadConfig, parseInboundEmail, readEmailConfig } from './adapters/smtp-imap';
import { loadAccountSecretRefs, resolveSecrets } from './channel-secrets';
import { ingestMessage, ingestStatus, recordFailedInbound } from './inbound-pipeline';

/**
 * Fase 8 — Sondeo IMAP (worker). Por cuenta SMTP_IMAP activa (o BREVO_API con buzón de entrada `imap`): lee desde el cursor UID
 * (integration.channel_sync_cursors, stream «imap:<buzón>»), normaliza cada correo al contrato canónico,
 * analiza los adjuntos con el antivirus (falla cerrado: sin antivirus quedan PENDING/ERROR, nunca CLEAN)
 * y avanza el cursor EN LA MISMA transacción que el mensaje: un fallo a mitad no pierde ni duplica.
 * Los rebotes (DSN con nuestro Message-ID) marcan la entrega FAILED/BOUNCED.
 */
export class EmailPoller {
  constructor(
    private readonly db: WorkerDb,
    private readonly logger: MessagingLogger,
    private readonly scanner: AntivirusScanner | null,
    private readonly opts: { maxPerAccount?: number } = {},
  ) {}

  async runOnce(): Promise<{ accounts: number; ingested: number; bounces: number; ignored: number; errors: number }> {
    const totals = { accounts: 0, ingested: 0, bounces: 0, ignored: 0, errors: 0 };
    const accounts = await this.db.query<{ tenant_id: string; channel_account_id: string }>('SELECT * FROM channel.email_poll_accounts()');
    for (const a of accounts.rows) {
      totals.accounts += 1;
      try {
        const r = await this.pollAccount(a.tenant_id, a.channel_account_id);
        totals.ingested += r.ingested; totals.bounces += r.bounces; totals.ignored += r.ignored;
      } catch (err) {
        totals.errors += 1;
        const msg = String((err as Error).message).slice(0, 200);
        this.logger.log('error', 'channel.email.poll_failed', { channelAccountId: a.channel_account_id, error: msg });
        await this.db.withTenantTx(a.tenant_id, null, (c) => c.query(
          `INSERT INTO integration.channel_sync_cursors (tenant_id, channel_account_id, stream_name, cursor_value, sync_status, metadata)
           VALUES ($1, $2, 'imap:status', '{}', 'ERROR', jsonb_build_object('lastError', $3::text, 'at', now()))
           ON CONFLICT (tenant_id, channel_account_id, stream_name) DO UPDATE SET sync_status = 'ERROR', metadata = EXCLUDED.metadata, last_synced_at = now()`,
          [a.tenant_id, a.channel_account_id, msg])).catch(() => undefined);
      }
    }
    return totals;
  }

  async pollAccount(tenantId: string, accountId: string) {
    const setup = await this.db.withTenantTx(tenantId, null, async (client) => {
      const acc = await client.query<{ channel_type: string; provider: string; adapter_kind: string; config: Record<string, unknown> }>(
        `SELECT channel_type::text, provider, adapter_kind, config FROM channel.channel_accounts WHERE id = $1`, [accountId]);
      const refs = await loadAccountSecretRefs(client, accountId);
      const cur = await client.query<{ cursor_value: string }>(
        `SELECT cursor_value FROM integration.channel_sync_cursors WHERE channel_account_id = $1 AND stream_name = $2`,
        [accountId, `imap:${String(acc.rows[0]?.config?.mailbox ?? 'INBOX')}`]);
      return { acc: acc.rows[0], refs, cursor: cur.rows[0]?.cursor_value ?? null };
    });
    const production = process.env.NODE_ENV === 'production';
    let cfg: ImapReadConfig;
    if (setup.acc.adapter_kind === 'BREVO_API') {
      const b = readBrevoConfig(setup.acc.config, production);
      if (!b.ok) throw new Error(b.reason);
      if (!b.cfg.inbound) throw new Error('BREVO_INBOUND_NOT_CONFIGURED');
      cfg = b.cfg.inbound;
    } else {
      const parsed = readEmailConfig(setup.acc.config, production);
      if (!parsed.ok) throw new Error(parsed.reason);
      cfg = parsed.cfg;
    }
    const sec = resolveSecrets(setup.refs, ['IMAP_AUTH']);
    if (!sec.ok) throw new Error(sec.reason);
    const stream = `imap:${cfg.mailbox}`;
    const cursor = setup.cursor ? (JSON.parse(setup.cursor) as { uidValidity: string | null; lastUid: number }) : { uidValidity: null, lastUid: 0 };
    const startFrom = setup.acc.config.imapStartFrom === 'ALL' ? 'ALL' : 'NEW_ONLY';
    const batch = await fetchNewEmails(cfg, sec.values.IMAP_AUTH!, cursor, this.opts.maxPerAccount ?? 50, startFrom);
    const account = { id: accountId, channelType: setup.acc.channel_type, provider: setup.acc.provider };
    const saveCursor = (client: import('pg').PoolClient, lastUid: number) => client.query(
      `INSERT INTO integration.channel_sync_cursors (tenant_id, channel_account_id, stream_name, cursor_value, sync_status, metadata)
       VALUES ($1, $2, $3, $4, 'OK', jsonb_build_object('resynced', $5::boolean))
       ON CONFLICT (tenant_id, channel_account_id, stream_name) DO UPDATE
         SET cursor_value = EXCLUDED.cursor_value, sync_status = 'OK', last_synced_at = now(), metadata = EXCLUDED.metadata`,
      [tenantId, accountId, stream, JSON.stringify({ uidValidity: batch.uidValidity, lastUid }), batch.resynced]);

    const out = { ingested: 0, bounces: 0, ignored: 0 };
    if (batch.items.length === 0) {
      await this.db.withTenantTx(tenantId, null, (c) => saveCursor(c, batch.lastUid));
      return out;
    }
    for (const item of batch.items) {
      const correlationId = `email-poll:${randomUUID()}`;
      const p = await parseInboundEmail(item.source, cfg.fromAddress);
      // Antivirus fuera de la transacción (puede tardar); el resultado se guarda con el mensaje
      const storage: Array<{ storageUri: string; avStatus: 'CLEAN' | 'INFECTED' | 'ERROR' | 'PENDING' } | null> = [];
      if (p.kind === 'MESSAGE') {
        for (const [i, content] of p.attachmentContents.entries()) {
          let avStatus: 'CLEAN' | 'INFECTED' | 'ERROR' | 'PENDING' = 'PENDING';
          if (this.scanner) {
            const scan = await this.scanner.scan(content).catch(() => ({ result: 'ERROR' as const }));
            avStatus = scan.result === 'CLEAN' ? 'CLEAN' : scan.result === 'INFECTED' ? 'INFECTED' : 'ERROR';
          }
          // Referencia al origen en el buzón (RFC 5092); el contenido no se copia a otro almacén
          storage.push({ storageUri: `imap://${accountId}/${encodeURIComponent(cfg.mailbox)};UIDVALIDITY=${batch.uidValidity}/;UID=${item.uid}/;SECTION=att${i}`, avStatus });
        }
      }
      const ctx = { tenantId, actorId: null, correlationId };
      try {
        await this.db.withTenantTx(tenantId, correlationId, async (client) => {
          if (p.kind === 'MESSAGE') {
            await ingestMessage(client, ctx, account, p.message, { signatureVerified: false, attachmentStorage: storage });
            out.ingested += 1;
          } else if (p.kind === 'BOUNCE') {
            for (const deliveryId of p.deliveryIds) {
              await ingestStatus(client, ctx, account, {
                kind: 'STATUS', eventType: 'message.status', providerEventId: `${p.providerEventId}:${deliveryId}`, providerMessageId: `od-${deliveryId}`,
                status: 'FAILED', occurredAt: new Date().toISOString(), error: { code: 'BOUNCED', title: p.diagnostic }, providerMetadata: { source: 'DSN' },
              }, { deliveryId });
            }
            out.bounces += 1;
          } else {
            out.ignored += 1;
          }
          await saveCursor(client, item.uid);
        });
      } catch (err) {
        // El mensaje queda FAILED (reprocesable) y el cursor avanza: un correo malformado no bloquea el buzón
        this.logger.log('error', 'channel.email.ingest_failed', { channelAccountId: accountId, uid: item.uid, error: String((err as Error).message).slice(0, 200) });
        await this.db.withTenantTx(tenantId, correlationId, async (client) => {
          await recordFailedInbound(client, ctx, account, p.kind === 'MESSAGE' ? p.message.providerEventId : `imap-uid:${batch.uidValidity}:${item.uid}`, false, String((err as Error).message));
          await saveCursor(client, item.uid);
        });
      }
    }
    return out;
  }
}
