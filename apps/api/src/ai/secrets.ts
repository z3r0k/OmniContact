import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, resolve, sep } from 'node:path';

/**
 * Fase 7 — Resolución de credenciales de proveedores IA a partir de una REFERENCIA guardada en la base.
 * La base nunca guarda el secreto. Esquemas:
 *   env://NOMBRE_VARIABLE   variable de entorno del proceso (recomendado en producción)
 *   file://ruta/absoluta    archivo 0600 dentro de AI_SECRETS_DIR (solo fuera de producción)
 *   sm://…                  gestor de secretos: adaptador NO configurado → el proveedor queda inutilizable
 * El valor resuelto nunca se registra ni se devuelve en respuestas.
 */

export type SecretErrorCode = 'SECRET_REF_INVALID' | 'SECRET_NOT_FOUND' | 'SECRET_BACKEND_NOT_CONFIGURED' | 'SECRET_FILE_INSECURE' | 'SECRET_SCHEME_FORBIDDEN';

export class SecretUnavailableError extends Error {
  constructor(public readonly code: SecretErrorCode, message: string) {
    super(message);
    this.name = 'SecretUnavailableError';
  }
}

export const defaultSecretsDir = (): string => resolve(process.env.AI_SECRETS_DIR ?? `${homedir()}/.omnicontact/ai-secrets`);

export function isProductionRuntime(): boolean {
  return process.env.NODE_ENV === 'production';
}

/** Entorno de ejecución contra el que se compara `ai_model_providers.environment`. */
export function runtimeEnvironment(): 'production' | 'test' | 'development' {
  if (process.env.NODE_ENV === 'production') return 'production';
  if (process.env.NODE_ENV === 'test' || process.env.VITEST) return 'test';
  return 'development';
}

const REF_RE = /^(env|file|sm):\/\/([A-Za-z0-9_./-]{1,200})$/;

/** Valida la forma de una referencia (para el registro desde la API). No resuelve el secreto. */
export function parseSecretRef(ref: string): { scheme: 'env' | 'file' | 'sm'; target: string } {
  const m = REF_RE.exec(ref);
  if (!m) throw new SecretUnavailableError('SECRET_REF_INVALID', 'La referencia de credencial debe ser env://VARIABLE, file:///ruta o sm://nombre');
  const scheme = m[1] as 'env' | 'file' | 'sm';
  const target = m[2];
  if (scheme === 'env' && !/^[A-Z][A-Z0-9_]{2,100}$/.test(target)) {
    throw new SecretUnavailableError('SECRET_REF_INVALID', 'env:// requiere un nombre de variable en mayúsculas');
  }
  if (scheme === 'file' && (!isAbsolute(target) || target.includes('..'))) {
    throw new SecretUnavailableError('SECRET_REF_INVALID', 'file:// requiere una ruta absoluta sin ".."');
  }
  return { scheme, target };
}

export function resolveSecret(ref: string, opts: { secretsDir?: string; production?: boolean } = {}): string {
  const { scheme, target } = parseSecretRef(ref);
  const production = opts.production ?? isProductionRuntime();
  if (scheme === 'sm') {
    throw new SecretUnavailableError('SECRET_BACKEND_NOT_CONFIGURED', 'No hay adaptador de gestor de secretos configurado (decisión pendiente)');
  }
  if (scheme === 'env') {
    const value = process.env[target];
    if (!value) throw new SecretUnavailableError('SECRET_NOT_FOUND', `La variable ${target} no está definida`);
    return value.trim();
  }
  if (production) {
    throw new SecretUnavailableError('SECRET_SCHEME_FORBIDDEN', 'file:// no se admite en producción');
  }
  const dir = opts.secretsDir ?? defaultSecretsDir();
  const full = resolve(target);
  if (!(full === dir || full.startsWith(dir + sep))) {
    throw new SecretUnavailableError('SECRET_SCHEME_FORBIDDEN', 'El archivo de credencial debe estar dentro de AI_SECRETS_DIR');
  }
  let st;
  try {
    st = statSync(full);
  } catch {
    throw new SecretUnavailableError('SECRET_NOT_FOUND', 'Archivo de credencial inexistente');
  }
  if (!st.isFile()) throw new SecretUnavailableError('SECRET_NOT_FOUND', 'La referencia no apunta a un archivo');
  if ((st.mode & 0o077) !== 0) {
    throw new SecretUnavailableError('SECRET_FILE_INSECURE', 'El archivo de credencial es legible por otros usuarios (se exige 0600)');
  }
  const value = readFileSync(full, 'utf8').trim();
  if (!value) throw new SecretUnavailableError('SECRET_NOT_FOUND', 'Archivo de credencial vacío');
  return value;
}
