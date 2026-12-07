import '../../load-env';
import { writeFileSync } from 'fs';
import { Pool } from 'pg';
import { EvidenceStore, LocalDevEvidenceStore, loadEvidenceStoreFromEnv } from '../evidence-store';
import { listStoreTenants, loadTenantFromDb, loadTenantFromStore, loadTrustedKeys, verifyExportManifests } from '../sources';
import { compareCheckpointSets, Finding, TenantReport, verifyTenant } from '../verify';

/**
 * Verificador independiente de la auditoría (Fase 3).
 *
 *   npm --workspace=apps/api run audit:verify -- --trusted-keys <archivo|carpeta> [opciones]
 *     --source db|store|both   de dónde leer (por defecto: both si hay almacenamiento, si no db)
 *     --store-dir <carpeta>    almacenamiento local de desarrollo (o --store env para usar AUDIT_EVIDENCE_*)
 *     --tenant <uuid>          una organización (por defecto todas)
 *     --out <archivo>          informe JSON
 *
 * Confía SOLO en las claves públicas de --trusted-keys (nunca en audit.signing_keys).
 * En la base usa el rol de solo lectura omnicontact_auditor_user. El informe no contiene el
 * contenido de los eventos: solo secuencias, identificadores y códigos.
 * Código de salida: 0 íntegro · 2 hallazgos · 1 error de ejecución.
 */
interface Args { source?: string; storeDir?: string; storeEnv: boolean; tenant?: string; trusted?: string; out?: string }

function parseArgs(argv: string[]): Args {
  const a: Args = { storeEnv: false };
  for (let i = 0; i < argv.length; i += 1) {
    const v = argv[i + 1];
    switch (argv[i]) {
      case '--source': a.source = v; i += 1; break;
      case '--store-dir': a.storeDir = v; i += 1; break;
      case '--store': if (v === 'env') a.storeEnv = true; i += 1; break;
      case '--tenant': a.tenant = v; i += 1; break;
      case '--trusted-keys': a.trusted = v; i += 1; break;
      case '--out': a.out = v; i += 1; break;
      default: throw new Error(`Argumento desconocido: ${argv[i]}`);
    }
  }
  return a;
}

export interface VerificationReport {
  generatedAt: string;
  source: string;
  storageKind: string | null;
  ok: boolean;
  tenants: Array<TenantReport & { crossCheck: Finding[]; exportsChecked: number }>;
}

export async function runVerification(opts: {
  source: 'db' | 'store' | 'both';
  store: EvidenceStore | null;
  trustedKeysPath: string;
  tenant?: string;
  pool?: Pool;
}): Promise<VerificationReport> {
  const trusted = loadTrustedKeys(opts.trustedKeysPath);
  const useDb = opts.source !== 'store';
  const useStore = opts.source !== 'db';
  if (useStore && !opts.store) throw new Error('Falta el almacenamiento de evidencias (--store-dir o --store env)');
  if (useDb && !opts.pool) throw new Error('Falta la conexión a la base');

  let tenants: string[];
  if (opts.tenant) tenants = [opts.tenant];
  else if (useDb) tenants = (await opts.pool!.query<{ t: string }>('SELECT t::text FROM audit.audited_tenant_ids() AS t')).rows.map((r) => r.t);
  else tenants = await listStoreTenants(opts.store!);
  if (useDb && useStore && !opts.tenant) tenants = [...new Set([...tenants, ...(await listStoreTenants(opts.store!))])].sort();

  const reports: VerificationReport['tenants'] = [];
  for (const tenantId of tenants) {
    let dbPart: Awaited<ReturnType<typeof loadTenantFromDb>> | null = null;
    if (useDb) {
      const client = await opts.pool!.connect();
      try {
        await client.query('BEGIN READ ONLY');
        await client.query('SELECT platform.set_tenant_context($1::uuid, NULL, $2)', [tenantId, 'audit-verifier']);
        dbPart = await loadTenantFromDb(client, tenantId);
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    }
    const storePart = useStore ? await loadTenantFromStore(opts.store!, tenantId) : null;

    // La cadena completa se verifica con los eventos de la base; en modo «store» con los lotes.
    const evidence = dbPart ? dbPart.evidence : storePart!.evidence;
    const report = verifyTenant(evidence, trusted);
    const crossCheck: Finding[] = [];
    if (storePart) {
      crossCheck.push(...storePart.findings);
      if (dbPart) {
        crossCheck.push(...compareCheckpointSets(dbPart.dbCheckpoints, storePart.storeCheckpoints));
        // Los lotes externos deben coincidir con los eventos de la base (detecta reescritura en la base)
        const fromStore = verifyTenant({ ...storePart.evidence, headSequence: undefined }, trusted);
        crossCheck.push(...fromStore.findings.filter((f) => f.severity === 'error'));
        const byId = new Map(dbPart.evidence.events.map((e) => [e.id, e.event_hash]));
        for (const e of storePart.evidence.events) {
          if (byId.get(e.id) !== e.event_hash) {
            crossCheck.push({ code: 'CHECKPOINT_STORE_MISMATCH', severity: 'error', seq: Number(e.chain_sequence_no),
              detail: 'El evento de la base difiere del archivado (o fue eliminado)' });
          }
        }
      }
    }
    const exp = storePart ? await verifyExportManifests(opts.store!, tenantId, trusted) : { checked: 0, findings: [] };
    crossCheck.push(...exp.findings);
    reports.push({ ...report, ok: report.ok && !crossCheck.some((f) => f.severity === 'error'), crossCheck: crossCheck.slice(0, 200), exportsChecked: exp.checked });
  }
  return {
    generatedAt: new Date().toISOString(),
    source: opts.source,
    storageKind: opts.store?.kind ?? null,
    ok: reports.every((r) => r.ok),
    tenants: reports,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.trusted) throw new Error('--trusted-keys es obligatorio: el verificador no confía en claves guardadas en la base');
  const store = args.storeDir ? new LocalDevEvidenceStore(args.storeDir) : args.storeEnv ? await loadEvidenceStoreFromEnv() : null;
  const source = (args.source ?? (store ? 'both' : 'db')) as 'db' | 'store' | 'both';
  if (!['db', 'store', 'both'].includes(source)) throw new Error('--source debe ser db, store o both');
  const pool = source === 'store' ? undefined : new Pool({
    host: process.env.POSTGRES_HOST ?? 'localhost',
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB ?? 'omnicontact',
    user: process.env.OMNICONTACT_AUDITOR_USER ?? 'omnicontact_auditor_user',
    password: process.env.OMNICONTACT_AUDITOR_PASSWORD ?? '',
    max: 2,
    application_name: 'omnicontact-audit-verifier',
  });
  try {
    const report = await runVerification({ source, store, trustedKeysPath: args.trusted, tenant: args.tenant, pool });
    if (args.out) writeFileSync(args.out, JSON.stringify(report, null, 2) + '\n');
    for (const t of report.tenants) {
      const errors = [...t.findings, ...t.crossCheck].filter((f) => f.severity === 'error');
      console.log(JSON.stringify({
        tenantId: t.tenantId, ok: t.ok, events: t.eventsChecked, checkpointsVerified: t.checkpointsVerified,
        lastAnchoredSequence: t.lastAnchoredSequence, unanchoredEvents: t.unanchoredEvents,
        legacyUnsignedCheckpoints: t.legacyUnsignedCheckpoints, exportsChecked: t.exportsChecked,
        errors: errors.slice(0, 10).map((f) => ({ code: f.code, seq: f.seq, checkpointId: f.checkpointId })),
      }));
    }
    console.log(JSON.stringify({ result: report.ok ? 'INTEGRA' : 'HALLAZGOS', source: report.source, storageKind: report.storageKind }));
    process.exitCode = report.ok ? 0 : 2;
  } finally {
    await pool?.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(JSON.stringify({ level: 'error', event: 'audit.verify.failed', error: err instanceof Error ? err.message : String(err) }));
    process.exit(1);
  });
}
