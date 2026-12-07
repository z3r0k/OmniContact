import { AuditEventText, batchHash, CheckpointPayload, recomputeEventHash, sha256Hex, SignedEnvelope } from './canonical';
import { TrustedKey, verifySignature } from './signer';

/**
 * Verificación independiente de la auditoría (Fase 3).
 *
 * Lógica pura: recibe eventos (texto exacto), checkpoints firmados y las claves públicas de
 * CONFIANZA (distribuidas fuera de la base) y devuelve hallazgos. No usa funciones de
 * PostgreSQL ni la tabla audit.signing_keys, porque quien controle la base podría alterarlas.
 * Los hallazgos solo llevan secuencias, identificadores y códigos: nunca el contenido del evento.
 */
export type FindingCode =
  | 'EVENT_SEQUENCE_GAP'
  | 'EVENT_TENANT_MISMATCH'
  | 'PREV_HASH_MISMATCH'
  | 'HASH_MISMATCH'
  | 'UNSUPPORTED_HASH_VERSION'
  | 'TAIL_TRUNCATED'
  | 'CHECKPOINT_MALFORMED'
  | 'UNTRUSTED_KEY'
  | 'SIGNATURE_INVALID'
  | 'CHECKPOINT_TENANT_MISMATCH'
  | 'CHECKPOINT_GAP'
  | 'CHECKPOINT_CHAIN_BROKEN'
  | 'CHECKPOINT_EVENTS_MISSING'
  | 'CHECKPOINT_HEAD_MISMATCH'
  | 'CHECKPOINT_BATCH_MISMATCH'
  | 'BATCH_OBJECT_MISSING'
  | 'BATCH_OBJECT_ALTERED'
  | 'CHECKPOINT_MISSING_IN_STORE'
  | 'CHECKPOINT_MISSING_IN_DB'
  | 'CHECKPOINT_STORE_MISMATCH'
  | 'UNANCHORED_TAIL';

export interface Finding {
  code: FindingCode;
  severity: 'error' | 'info';
  seq?: number;
  checkpointId?: string;
  detail: string;
}

export interface TenantEvidence {
  tenantId: string;
  /** Eventos de la organización (desde la base con el rol auditor, o reconstruidos de los lotes). */
  events: AuditEventText[];
  /** Checkpoints firmados (sobre de firma). */
  checkpoints: SignedEnvelope[];
  /** Cabeza de la cadena según la base (solo modo base). */
  headSequence?: number | null;
  legacyUnsignedCheckpoints?: number;
}

export interface TenantReport {
  tenantId: string;
  ok: boolean;
  eventsChecked: number;
  maxSequence: number;
  checkpointsVerified: number;
  lastAnchoredSequence: number;
  unanchoredEvents: number;
  legacyUnsignedCheckpoints: number;
  findings: Finding[];
}

const MAX_FINDINGS = 200;

export function parseCheckpoint(env: SignedEnvelope): CheckpointPayload | null {
  try {
    const p = JSON.parse(env.payload) as CheckpointPayload;
    if (p.type !== 'omnicontact.audit.checkpoint' || p.v !== 1) return null;
    for (const k of ['fromSeq', 'toSeq', 'eventCount'] as const) if (!Number.isSafeInteger(p[k])) return null;
    return p;
  } catch {
    return null;
  }
}

export function verifyTenant(input: TenantEvidence, trusted: Map<string, TrustedKey>): TenantReport {
  const findings: Finding[] = [];
  const add = (f: Finding) => {
    if (findings.length < MAX_FINDINGS) findings.push(f);
  };

  // 1. Cadena de eventos -------------------------------------------------------------
  const events = [...input.events].sort((a, b) => Number(a.chain_sequence_no) - Number(b.chain_sequence_no));
  const bySeq = new Map<number, AuditEventText>();
  let expectedSeq = 1;
  let expectedPrev = 'GENESIS';
  for (const e of events) {
    const seq = Number(e.chain_sequence_no);
    bySeq.set(seq, e);
    if (e.tenant_id !== input.tenantId) add({ code: 'EVENT_TENANT_MISMATCH', severity: 'error', seq, detail: 'Evento de otra organización' });
    if (seq !== expectedSeq) {
      add({ code: 'EVENT_SEQUENCE_GAP', severity: 'error', seq: expectedSeq, detail: `Faltan eventos ${expectedSeq}..${seq - 1}` });
    }
    if (e.prev_event_hash !== expectedPrev) {
      add({ code: 'PREV_HASH_MISMATCH', severity: 'error', seq,
        detail: seq === expectedSeq ? 'prev_event_hash no enlaza con el evento anterior' : 'El evento enlaza con uno que ya no está' });
    }
    const recomputed = recomputeEventHash(e);
    if (recomputed === null) add({ code: 'UNSUPPORTED_HASH_VERSION', severity: 'error', seq, detail: `hash_version ${e.hash_version}` });
    else if (recomputed !== e.event_hash) add({ code: 'HASH_MISMATCH', severity: 'error', seq, detail: `Contenido alterado (v${e.hash_version})` });
    expectedSeq = seq + 1;
    expectedPrev = e.event_hash;
  }
  const maxSequence = events.length ? Number(events[events.length - 1].chain_sequence_no) : 0;
  if (input.headSequence !== undefined && input.headSequence !== null && input.headSequence !== maxSequence) {
    add({ code: 'TAIL_TRUNCATED', severity: 'error', seq: maxSequence + 1,
      detail: `La cabeza de la cadena indica ${input.headSequence} eventos y hay ${maxSequence}` });
  }

  // 2. Checkpoints firmados ----------------------------------------------------------
  const parsed: Array<{ env: SignedEnvelope; p: CheckpointPayload }> = [];
  for (const env of input.checkpoints) {
    const p = parseCheckpoint(env);
    if (!p) {
      add({ code: 'CHECKPOINT_MALFORMED', severity: 'error', detail: 'Payload de checkpoint ilegible' });
      continue;
    }
    parsed.push({ env, p });
  }
  parsed.sort((a, b) => a.p.fromSeq - b.p.fromSeq);

  let verified = 0;
  let nextFrom = 1;
  let prevHash = 'GENESIS';
  let lastAnchored = 0;
  for (const { env, p } of parsed) {
    const cid = p.checkpointId;
    const key = trusted.get(env.keyId);
    if (!key || key.algorithm !== env.algorithm) {
      add({ code: 'UNTRUSTED_KEY', severity: 'error', checkpointId: cid, detail: `Clave ${env.keyId} fuera del almacén de confianza` });
    } else if (!verifySignature(env.algorithm, key.publicKeyPem, Buffer.from(env.payload, 'utf8'), env.signature)) {
      add({ code: 'SIGNATURE_INVALID', severity: 'error', checkpointId: cid, detail: 'Firma inválida' });
    } else if (p.keyId !== env.keyId || p.algorithm !== env.algorithm) {
      add({ code: 'CHECKPOINT_MALFORMED', severity: 'error', checkpointId: cid, detail: 'El sobre y el payload citan claves distintas' });
    } else {
      verified += 1;
    }
    if (p.tenantId !== input.tenantId) add({ code: 'CHECKPOINT_TENANT_MISMATCH', severity: 'error', checkpointId: cid, detail: 'Checkpoint de otra organización' });
    if (p.fromSeq !== nextFrom) {
      add({ code: 'CHECKPOINT_GAP', severity: 'error', checkpointId: cid, seq: nextFrom, detail: `Se esperaba inicio en ${nextFrom} y empieza en ${p.fromSeq}` });
    }
    if (p.prevCheckpointHash !== prevHash) {
      add({ code: 'CHECKPOINT_CHAIN_BROKEN', severity: 'error', checkpointId: cid, detail: 'No enlaza con el checkpoint anterior' });
    }
    const range: AuditEventText[] = [];
    for (let s = p.fromSeq; s <= p.toSeq; s += 1) {
      const e = bySeq.get(s);
      if (e) range.push(e);
    }
    if (range.length !== p.toSeq - p.fromSeq + 1 || range.length !== p.eventCount) {
      add({ code: 'CHECKPOINT_EVENTS_MISSING', severity: 'error', checkpointId: cid, seq: p.fromSeq,
        detail: `El checkpoint firmó ${p.eventCount} eventos (${p.fromSeq}..${p.toSeq}) y hay ${range.length}` });
    } else {
      if (range[range.length - 1].event_hash !== p.headEventHash) {
        add({ code: 'CHECKPOINT_HEAD_MISMATCH', severity: 'error', checkpointId: cid, seq: p.toSeq, detail: 'El último evento no coincide con el firmado' });
      }
      if (batchHash(range.map((e) => e.event_hash)) !== p.batchHash) {
        add({ code: 'CHECKPOINT_BATCH_MISMATCH', severity: 'error', checkpointId: cid, seq: p.fromSeq, detail: 'Los hashes del lote no coinciden con los firmados' });
      }
    }
    nextFrom = p.toSeq + 1;
    prevHash = sha256Hex(env.payload);
    lastAnchored = Math.max(lastAnchored, p.toSeq);
  }

  const unanchored = Math.max(0, maxSequence - lastAnchored);
  if (unanchored > 0) {
    add({ code: 'UNANCHORED_TAIL', severity: 'info', seq: lastAnchored + 1,
      detail: `${unanchored} evento(s) aún sin checkpoint firmado (se anclan en el próximo ciclo)` });
  }

  return {
    tenantId: input.tenantId,
    ok: !findings.some((f) => f.severity === 'error'),
    eventsChecked: events.length,
    maxSequence,
    checkpointsVerified: verified,
    lastAnchoredSequence: lastAnchored,
    unanchoredEvents: unanchored,
    legacyUnsignedCheckpoints: input.legacyUnsignedCheckpoints ?? 0,
    findings,
  };
}

/** Lotes del almacenamiento: comprueba el hash de cada archivo contra el checkpoint firmado. */
export function checkBatchObjects(
  checkpoints: SignedEnvelope[],
  batches: Map<string, Buffer | undefined>,
): Finding[] {
  const out: Finding[] = [];
  for (const env of checkpoints) {
    const p = parseCheckpoint(env);
    if (!p) continue;
    const body = batches.get(p.batchObject);
    if (!body) out.push({ code: 'BATCH_OBJECT_MISSING', severity: 'error', checkpointId: p.checkpointId, detail: 'Falta el archivo del lote' });
    else if (sha256Hex(body) !== p.batchSha256) {
      out.push({ code: 'BATCH_OBJECT_ALTERED', severity: 'error', checkpointId: p.checkpointId, detail: 'El archivo del lote fue modificado' });
    }
  }
  return out;
}

/** Compara los checkpoints de la base con los del almacenamiento externo. */
export function compareCheckpointSets(db: SignedEnvelope[], store: SignedEnvelope[]): Finding[] {
  const out: Finding[] = [];
  const idOf = (e: SignedEnvelope) => parseCheckpoint(e)?.checkpointId ?? `?${sha256Hex(e.payload).slice(0, 12)}`;
  const dbMap = new Map(db.map((e) => [idOf(e), e]));
  const stMap = new Map(store.map((e) => [idOf(e), e]));
  for (const [id, e] of dbMap) {
    const s = stMap.get(id);
    if (!s) out.push({ code: 'CHECKPOINT_MISSING_IN_STORE', severity: 'error', checkpointId: id, detail: 'Está en la base y no en el almacenamiento' });
    else if (s.payload !== e.payload || s.signature !== e.signature || s.keyId !== e.keyId) {
      out.push({ code: 'CHECKPOINT_STORE_MISMATCH', severity: 'error', checkpointId: id, detail: 'La base y el almacenamiento difieren' });
    }
  }
  for (const id of stMap.keys()) {
    if (!dbMap.has(id)) out.push({ code: 'CHECKPOINT_MISSING_IN_DB', severity: 'error', checkpointId: id, detail: 'Está en el almacenamiento y no en la base (¿borrado?)' });
  }
  return out;
}
