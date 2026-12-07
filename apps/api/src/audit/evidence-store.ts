import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { dirname, join, relative, resolve, sep } from 'path';
import { sha256Hex, StorageKind } from './canonical';
import { AuditConfigError } from './signer';

/**
 * Almacenamiento de evidencias de auditoría (lotes, checkpoints y manifiestos firmados).
 *
 *  - DEV_LOCAL_NOT_WORM: carpeta local de DESARROLLO. Escribe sin sobrescribir y en solo
 *    lectura, pero cualquiera con acceso al disco puede borrar o cambiar los archivos:
 *    NO es WORM ni garantía de producción.
 *  - S3_OBJECT_LOCK: almacenamiento S3 compatible con Object Lock. Cada escritura verifica
 *    que el proveedor aplicó la retención pedida y falla si no lo hizo.
 */
export interface RetentionInfo {
  mode: 'NONE_DEV' | 'GOVERNANCE' | 'COMPLIANCE';
  retainUntil: Date | null;
}

export interface StoredObject {
  key: string;
  uri: string;
  sha256: string;
  retention: RetentionInfo;
}

export interface EvidenceStore {
  readonly kind: StorageKind;
  /** URI que tendrá el objeto (se conoce antes de escribirlo: los registros son inmutables). */
  uriFor(key: string): string;
  put(key: string, body: Buffer, contentType: string): Promise<StoredObject>;
  get(key: string): Promise<Buffer>;
  list(prefix: string): Promise<string[]>;
}

export class WormVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WormVerificationError';
  }
}

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._\-/]{0,400}$/;

function assertKey(key: string): void {
  if (!KEY_RE.test(key) || key.split('/').some((p) => p === '' || p === '.' || p === '..')) {
    throw new Error(`Clave de objeto inválida: ${key}`);
  }
}

export const DEV_STORE_URI_PREFIX = 'dev-local-not-worm://';

export class LocalDevEvidenceStore implements EvidenceStore {
  readonly kind: StorageKind = 'DEV_LOCAL_NOT_WORM';
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const marker = join(this.root, 'LEEME-DEV-NO-WORM.txt');
    if (!existsSync(marker)) {
      writeFileSync(marker,
        'Evidencias de auditoría de DESARROLLO (OmniContact, Fase 3).\n' +
        'Esta carpeta NO es almacenamiento WORM: los archivos se escriben sin sobrescribir y en solo lectura,\n' +
        'pero quien tenga acceso al disco puede borrarlos. En producción se usa S3 con Object Lock.\n',
        { mode: 0o444 });
    }
  }

  private pathOf(key: string): string {
    assertKey(key);
    const p = resolve(this.root, key);
    if (!p.startsWith(this.root + sep)) throw new Error('Clave fuera del almacenamiento');
    return p;
  }

  uriFor(key: string): string {
    assertKey(key);
    return DEV_STORE_URI_PREFIX + key;
  }

  async put(key: string, body: Buffer): Promise<StoredObject> {
    const p = this.pathOf(key);
    mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
    writeFileSync(p, body, { flag: 'wx', mode: 0o444 }); // nunca sobrescribe
    chmodSync(p, 0o444);
    return { key, uri: this.uriFor(key), sha256: sha256Hex(body), retention: { mode: 'NONE_DEV', retainUntil: null } };
  }

  async get(key: string): Promise<Buffer> {
    return readFileSync(this.pathOf(key));
  }

  async list(prefix: string): Promise<string[]> {
    const base = prefix ? this.pathOf(prefix.replace(/\/$/, '')) : this.root;
    if (!existsSync(base)) return [];
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else out.push(relative(this.root, full).split(sep).join('/'));
      }
    };
    walk(base);
    return out.filter((k) => k !== 'LEEME-DEV-NO-WORM.txt').sort();
  }
}

/** Operaciones S3 que necesita el almacenamiento WORM (permite sustituir el SDK en pruebas). */
export interface S3LikeClient {
  bucketObjectLockEnabled(bucket: string): Promise<boolean>;
  putObject(input: {
    bucket: string; key: string; body: Buffer; contentType: string; checksumSha256Base64: string;
    lockMode: 'GOVERNANCE' | 'COMPLIANCE'; retainUntil: Date;
  }): Promise<{ versionId?: string }>;
  getObjectRetention(input: { bucket: string; key: string; versionId?: string }): Promise<{ mode?: string; retainUntil?: Date }>;
  getObject(input: { bucket: string; key: string }): Promise<Buffer>;
  listKeys(input: { bucket: string; prefix: string }): Promise<string[]>;
}

export interface S3WormOptions {
  bucket: string;
  mode: 'GOVERNANCE' | 'COMPLIANCE';
  retentionDays: number;
}

export class S3ObjectLockEvidenceStore implements EvidenceStore {
  readonly kind: StorageKind = 'S3_OBJECT_LOCK';
  private ready = false;

  constructor(private readonly client: S3LikeClient, private readonly opts: S3WormOptions) {
    if (!Number.isInteger(opts.retentionDays) || opts.retentionDays < 1) {
      throw new AuditConfigError('AUDIT_WORM_RETENTION_DAYS debe ser un entero positivo aprobado por legal');
    }
  }

  private async ensureReady(): Promise<void> {
    if (this.ready) return;
    if (!(await this.client.bucketObjectLockEnabled(this.opts.bucket))) {
      throw new WormVerificationError('El bucket no tiene Object Lock habilitado: no se escriben evidencias');
    }
    this.ready = true;
  }

  uriFor(key: string): string {
    assertKey(key);
    return `s3://${this.opts.bucket}/${key}`;
  }

  async put(key: string, body: Buffer, contentType: string): Promise<StoredObject> {
    assertKey(key);
    await this.ensureReady();
    const sha256 = sha256Hex(body);
    const retainUntil = new Date(Date.now() + this.opts.retentionDays * 86_400_000);
    const { versionId } = await this.client.putObject({
      bucket: this.opts.bucket, key, body, contentType,
      checksumSha256Base64: Buffer.from(sha256, 'hex').toString('base64'),
      lockMode: this.opts.mode, retainUntil,
    });
    // No basta con pedir la retención: se comprueba que el proveedor la aplicó.
    const applied = await this.client.getObjectRetention({ bucket: this.opts.bucket, key, versionId });
    if (applied.mode !== this.opts.mode || !applied.retainUntil || applied.retainUntil.getTime() < retainUntil.getTime() - 1_000) {
      throw new WormVerificationError(`El proveedor no aplicó la retención ${this.opts.mode} al objeto ${key}`);
    }
    return { key, uri: this.uriFor(key), sha256, retention: { mode: this.opts.mode, retainUntil: applied.retainUntil } };
  }

  get(key: string): Promise<Buffer> {
    assertKey(key);
    return this.client.getObject({ bucket: this.opts.bucket, key });
  }

  list(prefix: string): Promise<string[]> {
    return this.client.listKeys({ bucket: this.opts.bucket, prefix });
  }
}

/**
 * Adaptador al SDK de AWS S3 (o S3 compatible con Object Lock).
 * NO PROBADO contra un proveedor real: el proveedor se elige en la Fase 12 y el paquete
 * @aws-sdk/client-s3 se instala entonces. Sin él, la configuración S3 falla al arrancar.
 */
async function createAwsS3Client(region: string, endpoint?: string): Promise<S3LikeClient> {
  const moduleName = '@aws-sdk/client-s3';
  let sdk: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  try {
    sdk = await import(moduleName);
  } catch {
    throw new AuditConfigError('AUDIT_EVIDENCE_STORE=s3-object-lock requiere instalar @aws-sdk/client-s3 (Fase 12, proveedor por decidir)');
  }
  const s3 = new sdk.S3Client({ region, endpoint, forcePathStyle: Boolean(endpoint) });
  return {
    async bucketObjectLockEnabled(bucket) {
      const r = await s3.send(new sdk.GetObjectLockConfigurationCommand({ Bucket: bucket }));
      return r?.ObjectLockConfiguration?.ObjectLockEnabled === 'Enabled';
    },
    async putObject(i) {
      const r = await s3.send(new sdk.PutObjectCommand({
        Bucket: i.bucket, Key: i.key, Body: i.body, ContentType: i.contentType, ChecksumSHA256: i.checksumSha256Base64,
        ObjectLockMode: i.lockMode, ObjectLockRetainUntilDate: i.retainUntil,
      }));
      return { versionId: r?.VersionId };
    },
    async getObjectRetention(i) {
      const r = await s3.send(new sdk.GetObjectRetentionCommand({ Bucket: i.bucket, Key: i.key, VersionId: i.versionId }));
      return { mode: r?.Retention?.Mode, retainUntil: r?.Retention?.RetainUntilDate ? new Date(r.Retention.RetainUntilDate) : undefined };
    },
    async getObject(i) {
      const r = await s3.send(new sdk.GetObjectCommand({ Bucket: i.bucket, Key: i.key }));
      return Buffer.from(await r.Body.transformToByteArray());
    },
    async listKeys(i) {
      const keys: string[] = [];
      let token: string | undefined;
      do {
        const r = await s3.send(new sdk.ListObjectsV2Command({ Bucket: i.bucket, Prefix: i.prefix, ContinuationToken: token }));
        for (const o of r?.Contents ?? []) keys.push(o.Key);
        token = r?.IsTruncated ? r.NextContinuationToken : undefined;
      } while (token);
      return keys.sort();
    },
  };
}

const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..');

/**
 * AUDIT_EVIDENCE_STORE = dev-local (por defecto fuera de producción) | s3-object-lock.
 * Devuelve null si no hay almacenamiento configurado (solo desarrollo).
 */
export async function loadEvidenceStoreFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<EvidenceStore | null> {
  const production = env.NODE_ENV === 'production';
  const kind = env.AUDIT_EVIDENCE_STORE ?? (production ? 's3-object-lock' : 'dev-local');
  if (kind === 'dev-local') {
    if (production) throw new AuditConfigError('El almacenamiento local no es WORM: en producción use s3-object-lock');
    if (!env.AUDIT_EVIDENCE_DIR) return null;
    const dir = resolve(env.AUDIT_EVIDENCE_DIR);
    if (dir === REPO_ROOT || dir.startsWith(REPO_ROOT + sep)) {
      throw new AuditConfigError('AUDIT_EVIDENCE_DIR debe estar fuera del repositorio');
    }
    return new LocalDevEvidenceStore(dir);
  }
  if (kind === 's3-object-lock') {
    const bucket = env.AUDIT_S3_BUCKET;
    const region = env.AUDIT_S3_REGION;
    const mode = env.AUDIT_WORM_MODE;
    const days = Number(env.AUDIT_WORM_RETENTION_DAYS);
    if (!bucket || !region) throw new AuditConfigError('Defina AUDIT_S3_BUCKET y AUDIT_S3_REGION');
    if (mode !== 'GOVERNANCE' && mode !== 'COMPLIANCE') {
      throw new AuditConfigError('Defina AUDIT_WORM_MODE (GOVERNANCE o COMPLIANCE): es una decisión de infraestructura y legal');
    }
    if (!env.AUDIT_WORM_RETENTION_DAYS) {
      throw new AuditConfigError('Defina AUDIT_WORM_RETENTION_DAYS: el plazo lo aprueba legal, no tiene valor por defecto');
    }
    const client = await createAwsS3Client(region, env.AUDIT_S3_ENDPOINT || undefined);
    return new S3ObjectLockEvidenceStore(client, { bucket, mode, retentionDays: days });
  }
  throw new AuditConfigError(`AUDIT_EVIDENCE_STORE desconocido: ${kind}`);
}
