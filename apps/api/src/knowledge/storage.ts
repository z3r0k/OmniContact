import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join, resolve, sep } from 'path';

/**
 * Almacenamiento privado de originales y artefactos de Knowledge Studio (Fase 6, Blueprint §7.7).
 *
 * Interfaz neutral respecto del proveedor. En desarrollo: carpeta local con permisos 0700 y
 * cada objeto cifrado con AES-256-GCM (IV aleatorio, etiqueta de autenticación). La clave vive
 * FUERA de la carpeta de objetos. No existe URL pública: la lectura pasa por la API con una
 * concesión de un solo uso. En producción la configuración falla cerrada hasta conectar el
 * proveedor aprobado (S3 con SSE-KMS u otro), decisión pendiente.
 */
export interface StoredObject {
  uri: string;
  sha256: string;
  sizeBytes: number;
  kind: string;
  keyId: string;
}

export interface KnowledgeObjectStore {
  readonly kind: string;
  /** Guarda el contenido cifrado. `tenantId` forma parte de la ruta y del AAD (no se mezclan organizaciones). */
  put(tenantId: string, purpose: 'original' | 'artifact', content: Buffer): Promise<StoredObject>;
  /** Lee, descifra y verifica el SHA-256 esperado (si no coincide, falla). */
  get(tenantId: string, uri: string, expectedSha256?: string): Promise<Buffer>;
}

export class StorageIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageIntegrityError';
  }
}

export class KnowledgeStorageConfigError extends Error {}

const MAGIC = Buffer.from('OCKS1'); // OmniContact Knowledge Store v1
export const DEV_STORE_SCHEME = 'dev-local-encrypted://';

export class LocalEncryptedStore implements KnowledgeObjectStore {
  readonly kind = 'DEV_LOCAL_ENCRYPTED';

  constructor(private readonly root: string, private readonly key: Buffer, readonly keyId: string) {
    if (key.length !== 32) throw new KnowledgeStorageConfigError('La clave de almacenamiento debe tener 32 bytes');
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
  }

  async put(tenantId: string, purpose: 'original' | 'artifact', content: Buffer): Promise<StoredObject> {
    assertUuid(tenantId);
    const sha256 = createHash('sha256').update(content).digest('hex');
    const day = new Date().toISOString().slice(0, 10);
    const rel = `${tenantId}/${purpose}/${day}/${randomUUID()}.bin`;
    const path = this.resolve(rel);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(`${tenantId}|${rel}|${sha256}`));
    const body = Buffer.concat([cipher.update(content), cipher.final()]);
    const tag = cipher.getAuthTag();
    const shaBuf = Buffer.from(sha256, 'hex');
    // Escritura atómica: archivo temporal y renombrado
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, Buffer.concat([MAGIC, iv, tag, shaBuf, body]), { mode: 0o600 });
    renameSync(tmp, path);
    return { uri: `${DEV_STORE_SCHEME}${rel}`, sha256, sizeBytes: content.length, kind: this.kind, keyId: this.keyId };
  }

  async get(tenantId: string, uri: string, expectedSha256?: string): Promise<Buffer> {
    assertUuid(tenantId);
    if (!uri.startsWith(DEV_STORE_SCHEME)) throw new StorageIntegrityError('Ubicación de almacenamiento no reconocida');
    const rel = uri.slice(DEV_STORE_SCHEME.length);
    if (!rel.startsWith(`${tenantId}/`)) throw new StorageIntegrityError('El objeto no pertenece a la organización');
    const raw = readFileSync(this.resolve(rel));
    if (raw.length < MAGIC.length + 12 + 16 + 32 || !raw.subarray(0, MAGIC.length).equals(MAGIC)) {
      throw new StorageIntegrityError('Objeto con formato inválido');
    }
    let o = MAGIC.length;
    const iv = raw.subarray(o, (o += 12));
    const tag = raw.subarray(o, (o += 16));
    const sha256 = raw.subarray(o, (o += 32)).toString('hex');
    const decipher = createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAAD(Buffer.from(`${tenantId}|${rel}|${sha256}`));
    decipher.setAuthTag(tag);
    let plain: Buffer;
    try {
      plain = Buffer.concat([decipher.update(raw.subarray(o)), decipher.final()]);
    } catch {
      throw new StorageIntegrityError('El objeto fue alterado o la clave no corresponde (autenticación GCM fallida)');
    }
    const actual = createHash('sha256').update(plain).digest('hex');
    if (actual !== sha256 || (expectedSha256 && actual !== expectedSha256)) {
      throw new StorageIntegrityError('El SHA-256 del objeto no coincide con el registrado');
    }
    return plain;
  }

  /** Ruta física (solo pruebas de cifrado en reposo). */
  physicalPath(uri: string): string {
    return this.resolve(uri.slice(DEV_STORE_SCHEME.length));
  }

  private resolve(rel: string): string {
    const p = resolve(this.root, rel);
    if (!p.startsWith(resolve(this.root) + sep)) throw new StorageIntegrityError('Ruta fuera del almacenamiento');
    return p;
  }
}

function assertUuid(v: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) {
    throw new StorageIntegrityError('Identificador de organización inválido');
  }
}

/**
 * Configuración por entorno:
 *  - KNOWLEDGE_STORE = dev-local-encrypted (por defecto fuera de producción).
 *  - KNOWLEDGE_STORE_DIR (por defecto ~/.omnicontact/knowledge-store-dev).
 *  - KNOWLEDGE_STORE_KEY: 64 caracteres hex. Sin ella, en desarrollo se crea una clave en
 *    ~/.omnicontact/knowledge-store-dev.key (0600), fuera de la carpeta de objetos.
 * En producción no hay adaptador aprobado: falla cerrada.
 */
export function loadKnowledgeStoreFromEnv(env: NodeJS.ProcessEnv = process.env): KnowledgeObjectStore {
  const production = env.NODE_ENV === 'production';
  const kind = env.KNOWLEDGE_STORE ?? (production ? 'unconfigured' : 'dev-local-encrypted');
  if (kind !== 'dev-local-encrypted' || production) {
    throw new KnowledgeStorageConfigError(
      'No hay proveedor de almacenamiento de objetos aprobado para Knowledge Studio: el almacenamiento local cifrado es solo de desarrollo');
  }
  const root = env.KNOWLEDGE_STORE_DIR ?? join(homedir(), '.omnicontact', 'knowledge-store-dev');
  let keyHex = env.KNOWLEDGE_STORE_KEY?.trim();
  if (!keyHex) {
    const keyFile = env.KNOWLEDGE_STORE_KEY_FILE ?? join(homedir(), '.omnicontact', 'knowledge-store-dev.key');
    if (!existsSync(keyFile)) {
      mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
      try {
        writeFileSync(keyFile, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
      } catch (err) {
        // Otro proceso (API o worker) la creó al mismo tiempo: se usa la existente
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }
    keyHex = readFileSync(keyFile, 'utf8').trim();
  }
  if (!/^[0-9a-f]{64}$/i.test(keyHex)) throw new KnowledgeStorageConfigError('KNOWLEDGE_STORE_KEY debe tener 64 caracteres hexadecimales');
  const key = Buffer.from(keyHex, 'hex');
  const keyId = `dev-ks-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
  return new LocalEncryptedStore(root, key, keyId);
}
