/**
 * F13-21 — Reglas de la contraseña que elige una persona (aprobadas el 2026-12-11).
 * - Mínimo 12 caracteres y como mucho 72 bytes (bcrypt ignora lo que pase de 72).
 * - No puede ser la clave de las cuentas demo ni contener el correo o el nombre.
 * - Sin caducidad periódica ni reglas de composición: la longitud protege más y no empuja a patrones.
 * Que sea distinta de la actual lo comprueba la base, que es la única que puede comparar.
 */
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_BYTES = 72;

/** Claves publicadas en este repositorio (semillas y documentación): nunca valen como contraseña real. */
const PUBLISHED = ['omnicontact2026!'];

export function passwordProblems(password: string, who: { email?: string | null; fullName?: string | null } = {}): string[] {
  const problems: string[] = [];
  if ([...password].length < PASSWORD_MIN_LENGTH) problems.push(`Debe tener al menos ${PASSWORD_MIN_LENGTH} caracteres.`);
  if (Buffer.byteLength(password, 'utf8') > PASSWORD_MAX_BYTES) problems.push(`Debe ocupar como mucho ${PASSWORD_MAX_BYTES} bytes (unos 70 caracteres sin tildes).`);
  if (password.trim() !== password) problems.push('No puede empezar ni terminar con espacios.');
  const lower = password.toLocaleLowerCase('es');
  if (PUBLISHED.includes(lower)) problems.push('Es una clave publicada de demostración.');
  const local = who.email?.split('@')[0]?.toLocaleLowerCase('es') ?? '';
  if (local.length >= 4 && lower.includes(local)) problems.push('No puede contener tu correo.');
  const names = (who.fullName ?? '').toLocaleLowerCase('es').split(/[^\p{L}]+/u).filter((w) => w.length >= 4);
  if (names.some((n) => lower.includes(n))) problems.push('No puede contener tu nombre.');
  return problems;
}
