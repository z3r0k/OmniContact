import { createPrivateKey, createPublicKey, KeyObject, sign as cryptoSign, verify as cryptoVerify } from 'crypto';
import { readFileSync, statSync } from 'fs';
import { sha256Hex, SignatureAlgorithm } from './canonical';

/**
 * Firma de checkpoints y manifiestos (Fase 3).
 *
 * La clave privada NUNCA va en la base, en el repositorio ni en logs.
 *  - Desarrollo: archivo PEM fuera del repositorio (custodia DEV_LOCAL_FILE, id con prefijo «dev-»).
 *  - Producción: KMS / HSM del proveedor (custodia KMS). El adaptador se conecta cuando se
 *    elija el proveedor (Fase 12); hasta entonces la configuración de producción no arranca.
 */
export type KeyCustody = 'DEV_LOCAL_FILE' | 'KMS';

export interface CheckpointSigner {
  readonly keyId: string;
  readonly algorithm: SignatureAlgorithm;
  readonly custody: KeyCustody;
  publicKeyPem(): string;
  sign(data: Buffer): Promise<string>;
}

export class AuditConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuditConfigError';
  }
}

const KEY_ID_RE = /^[a-z0-9][a-z0-9._-]{2,80}$/;

function algorithmOf(key: KeyObject): SignatureAlgorithm {
  if (key.asymmetricKeyType === 'ed25519') return 'Ed25519';
  if (key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1') return 'ECDSA_P256_SHA256';
  throw new AuditConfigError('Clave de firma no soportada: use Ed25519 o ECDSA P-256');
}

/** Firmante de DESARROLLO con clave en archivo local (fuera del repositorio). */
export class LocalFileSigner implements CheckpointSigner {
  readonly custody: KeyCustody = 'DEV_LOCAL_FILE';
  readonly algorithm: SignatureAlgorithm;
  private readonly privateKey: KeyObject;
  private readonly publicPem: string;

  constructor(readonly keyId: string, keyFile: string, passphrase?: string) {
    if (!KEY_ID_RE.test(keyId) || !keyId.startsWith('dev-')) {
      throw new AuditConfigError('AUDIT_SIGNING_KEY_ID debe empezar por «dev-» con una clave en archivo local');
    }
    let st;
    try {
      st = statSync(keyFile);
    } catch {
      throw new AuditConfigError('AUDIT_SIGNING_KEY_FILE no existe o no es legible');
    }
    if ((st.mode & 0o077) !== 0) {
      throw new AuditConfigError('AUDIT_SIGNING_KEY_FILE es legible por otros usuarios: aplique chmod 600');
    }
    try {
      this.privateKey = createPrivateKey({ key: readFileSync(keyFile), passphrase });
    } catch {
      throw new AuditConfigError('AUDIT_SIGNING_KEY_FILE no contiene una clave privada PEM válida');
    }
    this.algorithm = algorithmOf(this.privateKey);
    this.publicPem = createPublicKey(this.privateKey).export({ type: 'spki', format: 'pem' }).toString();
  }

  publicKeyPem(): string {
    return this.publicPem;
  }

  async sign(data: Buffer): Promise<string> {
    const sig = this.algorithm === 'Ed25519'
      ? cryptoSign(null, data, this.privateKey)
      : cryptoSign('sha256', data, { key: this.privateKey, dsaEncoding: 'der' });
    return sig.toString('base64');
  }
}

export function publicKeySha256(pem: string): string {
  const der = createPublicKey(pem).export({ type: 'spki', format: 'der' });
  return sha256Hex(der);
}

/** Verificación con la clave PÚBLICA (no requiere acceso a la privada). */
export function verifySignature(algorithm: SignatureAlgorithm, publicKeyPem: string, data: Buffer, signatureB64: string): boolean {
  try {
    const key = createPublicKey(publicKeyPem);
    if (algorithmOf(key) !== algorithm) return false;
    const sig = Buffer.from(signatureB64, 'base64');
    return algorithm === 'Ed25519'
      ? cryptoVerify(null, data, key, sig)
      : cryptoVerify('sha256', data, { key, dsaEncoding: 'der' }, sig);
  } catch {
    return false;
  }
}

/**
 * Firmante según el entorno:
 *   AUDIT_SIGNER=dev-file (por defecto fuera de producción) | kms
 * Devuelve null si la firma de checkpoints no está configurada (solo desarrollo).
 */
export function loadSignerFromEnv(env: NodeJS.ProcessEnv = process.env): CheckpointSigner | null {
  const production = env.NODE_ENV === 'production';
  const kind = env.AUDIT_SIGNER ?? (production ? 'kms' : 'dev-file');
  if (kind === 'kms') {
    // No se inventa integración: el adaptador KMS/HSM se implementa al elegir proveedor (Fase 12).
    throw new AuditConfigError('AUDIT_SIGNER=kms requiere el adaptador del KMS del proveedor elegido (pendiente, Fase 12)');
  }
  if (kind !== 'dev-file') throw new AuditConfigError(`AUDIT_SIGNER desconocido: ${kind}`);
  if (production) throw new AuditConfigError('La clave en archivo local es solo para desarrollo: en producción use KMS');
  const keyFile = env.AUDIT_SIGNING_KEY_FILE;
  const keyId = env.AUDIT_SIGNING_KEY_ID;
  if (!keyFile && !keyId) return null;
  if (!keyFile || !keyId) throw new AuditConfigError('Defina AUDIT_SIGNING_KEY_FILE y AUDIT_SIGNING_KEY_ID juntos');
  return new LocalFileSigner(keyId, keyFile, env.AUDIT_SIGNING_KEY_PASSPHRASE || undefined);
}

export interface TrustedKey {
  keyId: string;
  algorithm: SignatureAlgorithm;
  publicKeyPem: string;
}
