import { generateKeyPairSync, randomBytes } from 'crypto';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join, resolve, sep } from 'path';
import { publicKeySha256 } from '../signer';

/**
 * Genera una clave Ed25519 de DESARROLLO para firmar checkpoints de auditoría.
 *   npm --workspace=apps/api run audit:keygen -- [carpeta]   (por defecto ~/.omnicontact/audit-keys)
 *
 * Escribe <id>.private.pem (chmod 600) y <id>.public.json (clave de confianza para el
 * verificador). Nunca imprime la clave privada. Prohibido en producción (allí: KMS).
 */
function main(): void {
  if (process.env.NODE_ENV === 'production') throw new Error('audit:keygen es solo para desarrollo: en producción la clave vive en el KMS');
  const repoRoot = resolve(__dirname, '..', '..', '..', '..', '..');
  const dir = resolve(process.argv[2] ?? join(homedir(), '.omnicontact', 'audit-keys'));
  if (dir === repoRoot || dir.startsWith(repoRoot + sep)) throw new Error('La carpeta de claves debe estar fuera del repositorio');
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const keyId = `dev-audit-${date}-${randomBytes(3).toString('hex')}`;
  const privFile = join(dir, `${keyId}.private.pem`);
  const pubFile = join(dir, `${keyId}.public.json`);
  if (existsSync(privFile)) throw new Error('Ya existe una clave con ese id');

  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  writeFileSync(privFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  writeFileSync(pubFile, JSON.stringify({ keyId, algorithm: 'Ed25519', publicKeyPem, custody: 'DEV_LOCAL_FILE' }, null, 2) + '\n',
    { mode: 0o644, flag: 'wx' });

  console.log(JSON.stringify({
    keyId,
    algorithm: 'Ed25519',
    publicKeySha256: publicKeySha256(publicKeyPem),
    privateKeyFile: privFile,
    trustedPublicKeyFile: pubFile,
    env: { AUDIT_SIGNING_KEY_ID: keyId, AUDIT_SIGNING_KEY_FILE: privFile },
  }, null, 2));
}

main();
