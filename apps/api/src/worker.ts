import './load-env';
// Fase 12: OpenTelemetry antes que cualquier otro módulo (las instrumentaciones parchean al cargar)
import { shutdownTelemetry } from './observability/otel';
import { AuditCheckpointService, loadAuditJobOptions } from './audit/checkpoint-service';
import { loadEvidenceStoreFromEnv } from './audit/evidence-store';
import { loadSignerFromEnv } from './audit/signer';
import { loadMessagingConfig } from './messaging/config';
import { componentLogger, consoleLogger } from './messaging/log';
import { WorkerDb } from './messaging/worker-db';
import { WorkerRuntime } from './messaging/worker-runtime';
import { loadAntivirusFromEnv } from './knowledge/antivirus';
import { loadEmbeddingProvider } from './knowledge/embeddings';
import { KnowledgeIngestionPipeline } from './knowledge/ingestion-pipeline';
import { loadKnowledgeStoreFromEnv } from './knowledge/storage';
import { OutboundDeliveryWorker } from './channels/delivery-worker';
import { EmailPoller } from './channels/email-poller';

/**
 * Proceso worker de OmniContact (Fase 2): `npm --workspace=apps/api run worker`.
 * Corre aparte de la API, con el rol de base de datos omnicontact_worker_user.
 */
async function main(): Promise<void> {
  const config = loadMessagingConfig();
  if (!config.url) {
    consoleLogger.log('error', 'worker.missing_config', { detail: 'Defina RABBITMQ_URL (ver .env.example)' });
    process.exit(1);
  }
  const db = new WorkerDb();
  // Fase 3: firma de checkpoints y evidencias. En producción la configuración falla cerrada
  // (exige KMS y almacenamiento con Object Lock); en desarrollo, sin configurar, se avisa y se omite.
  const signer = loadSignerFromEnv();
  const store = await loadEvidenceStoreFromEnv();
  let audit: AuditCheckpointService | null = null;
  if (signer && store) audit = new AuditCheckpointService(db, signer, store, componentLogger('audit'), loadAuditJobOptions());
  else if (signer || store) throw new Error('Configure juntos la clave de firma (AUDIT_SIGNING_KEY_*) y el almacenamiento (AUDIT_EVIDENCE_*)');
  else componentLogger('audit').log('warn', 'audit.checkpoints.disabled', { detail: 'Sin AUDIT_SIGNING_KEY_* ni AUDIT_EVIDENCE_DIR: no se firman checkpoints (solo desarrollo)' });
  // Fase 6: ingestión documental. El antivirus falla cerrado: si clamd no responde, nada avanza a extracción.
  const knowledge = new KnowledgeIngestionPipeline(db, componentLogger('knowledge'), loadKnowledgeStoreFromEnv(), loadAntivirusFromEnv(),
    loadEmbeddingProvider(), {
      isolation: { timeoutMs: Number(process.env.KNOWLEDGE_EXTRACT_TIMEOUT_MS ?? 60_000), maxHeapMb: Number(process.env.KNOWLEDGE_EXTRACT_MAX_HEAP_MB ?? 512) },
    });
  // Fase 8: entregas salientes y sondeo IMAP. Solo actúan sobre cuentas OPERATIONAL no bloqueadas.
  const channels = process.env.CHANNELS_WORKER_DISABLED === '1' ? null : {
    delivery: new OutboundDeliveryWorker(db, componentLogger('channels')),
    email: new EmailPoller(db, componentLogger('channels'), loadAntivirusFromEnv()),
    deliveryPollMs: Number(process.env.CHANNEL_DELIVERY_POLL_MS ?? 2_000),
    emailPollMs: Number(process.env.CHANNEL_EMAIL_POLL_MS ?? 30_000),
  };
  const runtime = new WorkerRuntime(db, config, consoleLogger, undefined, audit, knowledge, channels);
  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    consoleLogger.log('info', 'worker.shutdown', { signal });
    await runtime.stop();
    await db.close();
    await shutdownTelemetry(); // vacía trazas/métricas pendientes
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  await runtime.start();
}

main().catch((err) => {
  consoleLogger.log('error', 'worker.fatal', { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
