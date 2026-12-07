import { createHmac } from 'crypto';
import { base32Encode } from '../src/auth/mfa-crypto';

/**
 * Fixture de MFA SOLO PARA DESARROLLO Y PRUEBAS AUTOMATIZADAS.
 *
 * Las cuentas demo privilegiadas reciben un secreto TOTP derivado de su correo,
 * igual que su contraseña demo es conocida. Así las pruebas pueden completar el
 * segundo factor de forma reproducible. Nunca se carga en producción: el script
 * dev-seed-mfa.ts se niega a ejecutarse con NODE_ENV=production o ENABLE_DEMO_LOGIN=false.
 */
export const DEV_MFA_ACCOUNTS: Array<{ email: string; tenantSlug: string }> = [
  { email: 'admin@acmefin.co', tenantSlug: 'acme-fin-co' },
  { email: 'admin@novahealth.mx', tenantSlug: 'nova-health-mx' },
  // Cierre Fase 1 (D-3): segundo aprobador de break-glass y auditor de solo lectura
  { email: 'seguridad@acmefin.co', tenantSlug: 'acme-fin-co' },
  { email: 'auditor@acmefin.co', tenantSlug: 'acme-fin-co' },
  { email: 'seguridad@novahealth.mx', tenantSlug: 'nova-health-mx' },
  { email: 'auditor@novahealth.mx', tenantSlug: 'nova-health-mx' },
];

export function devMfaSecretFor(email: string): string {
  return base32Encode(createHmac('sha1', 'omnicontact-dev-mfa-fixture-not-for-production').update(email.toLowerCase()).digest());
}
