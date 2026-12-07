import '../src/load-env';
import 'reflect-metadata';
import { DatabaseService } from '../src/database/database.service';
import { currentKeyVersion, decryptSecret, encryptSecret } from '../src/auth/mfa-crypto';
import { DEV_MFA_ACCOUNTS, devMfaSecretFor } from './dev-mfa-fixture';

/**
 * Enrola el factor TOTP de la fixture en las cuentas demo privilegiadas (solo desarrollo).
 * Idempotente y no destructivo:
 *  - sin factor activo        → crea uno con el secreto de la fixture;
 *  - con el factor de fixture → no hace nada;
 *  - con OTRO factor activo   → no lo toca (alguien lo enroló a mano) y lo informa.
 */
export async function seedDevMfa(log: (msg: string) => void = console.log): Promise<void> {
  if (process.env.NODE_ENV === 'production' || process.env.ENABLE_DEMO_LOGIN === 'false') {
    throw new Error('dev-seed-mfa está prohibido en producción o con ENABLE_DEMO_LOGIN=false');
  }
  const db = new DatabaseService();
  try {
    for (const acc of DEV_MFA_ACCOUNTS) {
      const tenants = await db.authQuery<{ id: string; slug: string }>('SELECT id, slug FROM iam.auth_list_login_tenants($1::text)', [acc.email]);
      const tenant = tenants.rows.find((t) => t.slug === acc.tenantSlug);
      if (!tenant) {
        log(`[dev-seed-mfa] ${acc.tenantSlug}: cuenta no encontrada, se omite`);
        continue;
      }
      const outcome = await db.withTenantTx({ tenantId: tenant.id, actorId: null, correlationId: 'dev-seed-mfa' }, async (client) => {
        const u = await client.query<{ user_id: string }>(
          `SELECT m.user_id FROM iam.user_tenant_memberships m JOIN iam.users u ON u.id = m.user_id
            WHERE lower(u.email::text) = lower($1)`,
          [acc.email],
        );
        const userId = u.rows[0]?.user_id;
        if (!userId) return 'sin membresía';
        const secret = devMfaSecretFor(acc.email);
        const existing = await client.query<{ secret_ciphertext: string }>(
          `SELECT secret_ciphertext FROM iam.mfa_factors WHERE user_id = $1 AND status = 'ACTIVE'`,
          [userId],
        );
        if (existing.rows[0]) {
          let same = false;
          try {
            same = decryptSecret(existing.rows[0].secret_ciphertext, tenant.id, userId) === secret;
          } catch {
            same = false;
          }
          return same ? 'ya tenía el factor de la fixture' : 'tiene OTRO factor activo: no se modifica';
        }
        await client.query(
          `UPDATE iam.mfa_factors SET status = 'REVOKED', revoked_at = now(), revoke_reason = 'DEV_FIXTURE_REPLACED_PENDING', updated_at = now()
            WHERE user_id = $1 AND status = 'PENDING'`,
          [userId],
        );
        await client.query(
          `INSERT INTO iam.mfa_factors (tenant_id, user_id, factor_type, status, secret_ciphertext, key_version, activated_at)
           VALUES ($1, $2, 'TOTP', 'ACTIVE', $3, $4, now())`,
          [tenant.id, userId, encryptSecret(secret, tenant.id, userId), currentKeyVersion()],
        );
        await client.query(
          `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, reason, correlation_id)
           VALUES ($1, 'SYSTEM', NULL, 'DEV_MFA_FIXTURE_ENROLLED', 'iam.mfa_factors', $2, 'Fixture de desarrollo/pruebas (no productiva)', 'dev-seed-mfa')`,
          [tenant.id, userId],
        );
        return 'factor de la fixture enrolado';
      });
      log(`[dev-seed-mfa] ${acc.tenantSlug}: ${outcome}`);
    }
  } finally {
    await db.onModuleDestroy();
  }
}

if (require.main === module) {
  seedDevMfa().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
