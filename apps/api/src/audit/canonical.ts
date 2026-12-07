import { createHash } from 'crypto';

/**
 * Formato canónico de los eventos de auditoría (Fase 3).
 *
 * El verificador independiente recalcula los hashes AQUÍ, sin usar funciones de la base.
 * Debe coincidir byte a byte con audit.event_canonical_v1/v2 (script 26).
 * Los campos llegan como texto exacto de PostgreSQL (EVENT_TEXT_COLUMNS), así no depende de
 * cómo el driver convierte fechas (milisegundos) o JSON.
 */
export interface AuditEventText {
  tenant_id: string;
  id: string;
  chain_sequence_no: string;
  actor_type: string;
  actor_id: string | null;
  action: string;
  resource_type: string;
  resource_id: string;
  before_redacted: string | null;
  after_redacted: string | null;
  reason: string | null;
  ip_address: string | null;
  user_agent: string | null;
  correlation_id: string | null;
  trace_id: string | null;
  data_classification: string;
  occurred_at: string;
  created_at: string;
  prev_event_hash: string;
  event_hash: string;
  hash_version: string;
}

export const EVENT_TEXT_FIELDS: Array<keyof AuditEventText> = [
  'tenant_id', 'id', 'chain_sequence_no', 'actor_type', 'actor_id', 'action', 'resource_type', 'resource_id',
  'before_redacted', 'after_redacted', 'reason', 'ip_address', 'user_agent', 'correlation_id', 'trace_id',
  'data_classification', 'occurred_at', 'created_at', 'prev_event_hash', 'event_hash', 'hash_version',
];

const UTC_MICROS = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

/** Columnas de audit.audit_events como texto exacto (exportación y verificador). */
export const EVENT_TEXT_COLUMNS = `
  e.tenant_id::text AS tenant_id, e.id::text AS id, e.chain_sequence_no::text AS chain_sequence_no,
  e.actor_type, e.actor_id::text AS actor_id, e.action, e.resource_type, e.resource_id,
  e.before_redacted::text AS before_redacted, e.after_redacted::text AS after_redacted, e.reason,
  e.ip_address::text AS ip_address, e.user_agent, e.correlation_id, e.trace_id,
  e.data_classification::text AS data_classification,
  to_char(e.occurred_at AT TIME ZONE 'UTC', ${UTC_MICROS}) AS occurred_at,
  to_char(e.created_at AT TIME ZONE 'UTC', ${UTC_MICROS}) AS created_at,
  e.prev_event_hash, e.event_hash, e.hash_version::text AS hash_version`;

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(typeof data === 'string' ? Buffer.from(data, 'utf8') : data).digest('hex');
}

function field(v: string | null): string {
  return v === null ? '~' : `${Buffer.byteLength(v, 'utf8')}:${v}`;
}

/** v1 (script 15): concat_ws('|', ...) con COALESCE(..., '') en los campos opcionales. */
export function canonicalV1(e: AuditEventText): string {
  return [
    e.tenant_id, e.id, e.chain_sequence_no, e.actor_type, e.actor_id ?? '', e.action, e.resource_type, e.resource_id,
    e.before_redacted ?? '', e.after_redacted ?? '', e.occurred_at, e.prev_event_hash,
  ].join('|');
}

/** v2 (script 26): 20 campos con prefijo de longitud en bytes; NULL = '~'. */
export function canonicalV2(e: AuditEventText): string {
  return 'OCA2|' + [
    e.tenant_id, e.id, e.chain_sequence_no, e.actor_type, e.actor_id, e.action, e.resource_type, e.resource_id,
    e.before_redacted, e.after_redacted, e.reason, e.ip_address, e.user_agent, e.correlation_id, e.trace_id,
    e.data_classification, e.occurred_at, e.created_at, e.prev_event_hash, e.hash_version,
  ].map(field).join('');
}

export function recomputeEventHash(e: AuditEventText): string | null {
  if (e.hash_version === '1') return sha256Hex(canonicalV1(e));
  if (e.hash_version === '2') return sha256Hex(canonicalV2(e));
  return null;
}

/** Hash del lote: SHA-256 de los event_hash en orden, separados por salto de línea. */
export function batchHash(eventHashes: string[]): string {
  return sha256Hex(eventHashes.join('\n'));
}

/** JSON canónico: claves ordenadas, sin espacios. Solo para valores simples (texto, números, listas, objetos). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new Error('canonicalJson: solo enteros seguros');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).filter((k) => obj[k] !== undefined).sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

/** Serialización JSONL del lote: una línea por evento, campos en orden fijo. */
export function eventsToJsonl(events: AuditEventText[]): Buffer {
  const lines = events.map((e) => canonicalJson(Object.fromEntries(EVENT_TEXT_FIELDS.map((k) => [k, e[k]]))));
  return Buffer.from(lines.join('\n') + (lines.length ? '\n' : ''), 'utf8');
}

export function parseJsonl(buf: Buffer): AuditEventText[] {
  return buf.toString('utf8').split('\n').filter((l) => l.length > 0).map((l) => JSON.parse(l) as AuditEventText);
}

export interface CheckpointPayload {
  v: 1;
  type: 'omnicontact.audit.checkpoint';
  checkpointId: string;
  tenantId: string;
  fromSeq: number;
  toSeq: number;
  eventCount: number;
  headEventHash: string;
  batchHash: string;
  batchObject: string;
  batchSha256: string;
  prevCheckpointHash: string;
  hashVersions: number[];
  createdAt: string;
  keyId: string;
  algorithm: SignatureAlgorithm;
  storageKind: StorageKind;
}

export type SignatureAlgorithm = 'Ed25519' | 'ECDSA_P256_SHA256';
export type StorageKind = 'DEV_LOCAL_NOT_WORM' | 'S3_OBJECT_LOCK';

/** Objeto que se guarda en el almacenamiento: payload exacto que se firmó + firma. */
export interface SignedEnvelope {
  format: 'omnicontact.audit.checkpoint/1' | 'omnicontact.audit.export-manifest/1';
  payload: string;
  signature: string;
  keyId: string;
  algorithm: SignatureAlgorithm;
}
