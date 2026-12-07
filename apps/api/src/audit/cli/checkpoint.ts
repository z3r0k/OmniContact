import '../../load-env';
import { componentLogger } from '../../messaging/log';
import { WorkerDb } from '../../messaging/worker-db';
import { AuditCheckpointService, loadAuditJobOptions } from '../checkpoint-service';
import { loadEvidenceStoreFromEnv } from '../evidence-store';
import { loadSignerFromEnv } from '../signer';

/**
 * Ejecuta UN ciclo de checkpoints firmados y exportaciones pendientes, sin broker.
 *   npm --workspace=apps/api run audit:checkpoint
 * Mismo código que el ciclo periódico del worker. Rol de base: omnicontact_worker_user.
 */
async function main(): Promise<void> {
  const signer = loadSignerFromEnv();
  const store = await loadEvidenceStoreFromEnv();
  if (!signer || !store) throw new Error('Configure AUDIT_SIGNING_KEY_FILE/AUDIT_SIGNING_KEY_ID y AUDIT_EVIDENCE_DIR (ver .env.example)');
  const db = new WorkerDb();
  try {
    const svc = new AuditCheckpointService(db, signer, store, componentLogger('audit'), loadAuditJobOptions());
    await svc.ensureSigningKey();
    let total = 0;
    for (;;) {
      const n = await svc.runOnce();
      total += n;
      if (n === 0) break;
    }
    const exports = await svc.processExports();
    console.log(JSON.stringify({ checkpointsCreated: total, exportsCompleted: exports, storageKind: store.kind }));
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ level: 'error', event: 'audit.checkpoint_cli.failed', error: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});
