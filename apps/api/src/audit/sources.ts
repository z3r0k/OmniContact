import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { PoolClient } from 'pg';
import { AuditEventText, EVENT_TEXT_COLUMNS, parseJsonl, recomputeEventHash, sha256Hex, SignatureAlgorithm, SignedEnvelope } from './canonical';
import { EvidenceStore } from './evidence-store';
import { TrustedKey, verifySignature } from './signer';
import { checkBatchObjects, Finding, parseCheckpoint, TenantEvidence } from './verify';

/** Lee la evidencia de una organización desde la base (transacción del rol auditor con su contexto). */
export async function loadTenantFromDb(client: PoolClient, tenantId: string): Promise<{ evidence: TenantEvidence; dbCheckpoints: SignedEnvelope[] }> {
  const events = await client.query<AuditEventText>(
    `SELECT ${EVENT_TEXT_COLUMNS} FROM audit.audit_events e ORDER BY e.chain_sequence_no`);
  const head = await client.query<{ n: string }>('SELECT last_sequence_no::text AS n FROM audit.tenant_hash_chain_heads');
  const cps = await client.query<{ signed_payload: string; kms_signature: string; signing_key_id: string; signature_algorithm: SignatureAlgorithm }>(
    `SELECT signed_payload, kms_signature, signing_key_id, signature_algorithm FROM audit.audit_hash_checkpoints
      WHERE integrity_status = 'SIGNED' ORDER BY to_sequence_no`);
  const legacy = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM audit.audit_hash_checkpoints WHERE integrity_status = 'LEGACY_UNSIGNED'`);
  const dbCheckpoints: SignedEnvelope[] = cps.rows.map((r) => ({
    format: 'omnicontact.audit.checkpoint/1', payload: r.signed_payload, signature: r.kms_signature,
    keyId: r.signing_key_id, algorithm: r.signature_algorithm,
  }));
  return {
    evidence: {
      tenantId,
      events: events.rows,
      checkpoints: dbCheckpoints,
      headSequence: head.rows[0] ? Number(head.rows[0].n) : null,
      legacyUnsignedCheckpoints: legacy.rows[0]?.n ?? 0,
    },
    dbCheckpoints,
  };
}

export async function listStoreTenants(store: EvidenceStore): Promise<string[]> {
  const keys = await store.list('tenants');
  return [...new Set(keys.map((k) => k.split('/')[1]).filter(Boolean))].sort();
}

/**
 * Lee la evidencia SOLO desde el almacenamiento (sin la base): checkpoints firmados y los
 * eventos reconstruidos de sus lotes. Devuelve además los hallazgos sobre los archivos.
 */
export async function loadTenantFromStore(store: EvidenceStore, tenantId: string): Promise<{ evidence: TenantEvidence; storeCheckpoints: SignedEnvelope[]; findings: Finding[] }> {
  const keys = await store.list(`tenants/${tenantId}`);
  const storeCheckpoints: SignedEnvelope[] = [];
  const findings: Finding[] = [];
  for (const k of keys.filter((x) => x.includes('/checkpoints/') && x.endsWith('.json'))) {
    try {
      storeCheckpoints.push(JSON.parse((await store.get(k)).toString('utf8')) as SignedEnvelope);
    } catch {
      findings.push({ code: 'CHECKPOINT_MALFORMED', severity: 'error', detail: `Archivo de checkpoint ilegible: ${k}` });
    }
  }
  const batches = new Map<string, Buffer | undefined>();
  for (const env of storeCheckpoints) {
    const p = parseCheckpoint(env);
    if (!p) continue;
    batches.set(p.batchObject, keys.includes(p.batchObject) ? await store.get(p.batchObject) : undefined);
  }
  findings.push(...checkBatchObjects(storeCheckpoints, batches));
  const events: AuditEventText[] = [];
  for (const body of batches.values()) if (body) events.push(...parseJsonl(body));
  return { evidence: { tenantId, events, checkpoints: storeCheckpoints }, storeCheckpoints, findings };
}

/** Manifiestos de exportación bajo demanda: firma, hash del archivo y cadena interna. */
export async function verifyExportManifests(store: EvidenceStore, tenantId: string, trusted: Map<string, TrustedKey>): Promise<{ checked: number; findings: Finding[] }> {
  const keys = await store.list(`tenants/${tenantId}/exports`);
  const findings: Finding[] = [];
  let checked = 0;
  for (const mk of keys.filter((k) => k.endsWith('.manifest.json'))) {
    checked += 1;
    let env: SignedEnvelope;
    let m: { exportId: string; tenantId: string; fileObject: string; fileSha256: string; prevEventHash: string; firstSeq: number; rowCount: number };
    try {
      env = JSON.parse((await store.get(mk)).toString('utf8')) as SignedEnvelope;
      m = JSON.parse(env.payload);
    } catch {
      findings.push({ code: 'CHECKPOINT_MALFORMED', severity: 'error', detail: `Manifiesto ilegible: ${mk}` });
      continue;
    }
    const key = trusted.get(env.keyId);
    if (!key || key.algorithm !== env.algorithm) {
      findings.push({ code: 'UNTRUSTED_KEY', severity: 'error', checkpointId: m.exportId, detail: 'Manifiesto firmado con clave no confiable' });
      continue;
    }
    if (!verifySignature(env.algorithm, key.publicKeyPem, Buffer.from(env.payload, 'utf8'), env.signature)) {
      findings.push({ code: 'SIGNATURE_INVALID', severity: 'error', checkpointId: m.exportId, detail: 'Firma del manifiesto inválida' });
      continue;
    }
    if (m.tenantId !== tenantId) findings.push({ code: 'CHECKPOINT_TENANT_MISMATCH', severity: 'error', checkpointId: m.exportId, detail: 'Exportación de otra organización' });
    if (!keys.includes(m.fileObject)) {
      findings.push({ code: 'BATCH_OBJECT_MISSING', severity: 'error', checkpointId: m.exportId, detail: 'Falta el archivo exportado' });
      continue;
    }
    const body = await store.get(m.fileObject);
    if (sha256Hex(body) !== m.fileSha256) {
      findings.push({ code: 'BATCH_OBJECT_ALTERED', severity: 'error', checkpointId: m.exportId, detail: 'El archivo exportado fue modificado' });
      continue;
    }
    let prev = m.prevEventHash;
    let seq = m.firstSeq;
    for (const e of parseJsonl(body)) {
      if (Number(e.chain_sequence_no) !== seq || e.prev_event_hash !== prev || recomputeEventHash(e) !== e.event_hash) {
        findings.push({ code: 'HASH_MISMATCH', severity: 'error', checkpointId: m.exportId, seq: Number(e.chain_sequence_no), detail: 'Cadena interna de la exportación inválida' });
        break;
      }
      prev = e.event_hash;
      seq += 1;
    }
  }
  return { checked, findings };
}

/** Almacén de claves de confianza: archivo JSON o carpeta con archivos *.public.json. */
export function loadTrustedKeys(path: string): Map<string, TrustedKey> {
  const files = statSync(path).isDirectory()
    ? readdirSync(path).filter((f) => f.endsWith('.public.json')).map((f) => join(path, f))
    : [path];
  const map = new Map<string, TrustedKey>();
  for (const f of files) {
    const raw = JSON.parse(readFileSync(f, 'utf8')) as TrustedKey | TrustedKey[];
    for (const k of Array.isArray(raw) ? raw : [raw]) {
      if (!k.keyId || !k.publicKeyPem || !k.algorithm) throw new Error(`Clave de confianza incompleta en ${f}`);
      if (/PRIVATE KEY/.test(k.publicKeyPem)) throw new Error(`${f} contiene una clave PRIVADA: el verificador solo usa claves públicas`);
      map.set(k.keyId, k);
    }
  }
  if (map.size === 0) throw new Error('No se encontraron claves de confianza (*.public.json)');
  return map;
}
