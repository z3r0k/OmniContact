import { Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';
import {
  currentKeyVersion,
  decryptSecret,
  encryptSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  matchTotpStep,
  otpauthUri,
} from './mfa-crypto';

/** Política de intentos del segundo factor. */
export const MFA_MAX_FAILED_ATTEMPTS = 5;
export const MFA_LOCK_MINUTES = 15;

export type MfaCheckOutcome =
  | { ok: true; method: 'TOTP' | 'RECOVERY_CODE'; factorId: string; recoveryCodesRemaining: number }
  | { ok: false; reason: 'NO_FACTOR' | 'LOCKED' | 'INVALID' | 'REUSED'; lockedUntil?: string | null; justLocked?: boolean };

interface FactorRow {
  id: string;
  status: 'PENDING' | 'ACTIVE' | 'REVOKED';
  secret_ciphertext: string;
  last_used_step: string | null;
  failed_attempts: number;
  locked_until: string | null;
  activated_at: string | null;
}

/**
 * Operaciones del segundo factor (TOTP + códigos de recuperación).
 * Todas reciben un cliente dentro de una transacción con contexto de tenant (RLS):
 * un factor nunca se lee ni se modifica fuera de su organización.
 */
@Injectable()
export class MfaService {
  async getActiveFactor(client: PoolClient, userId: string): Promise<FactorRow | null> {
    const res = await client.query<FactorRow>(
      `SELECT id, status, secret_ciphertext, last_used_step, failed_attempts, locked_until, activated_at
         FROM iam.mfa_factors WHERE user_id = $1 AND status = 'ACTIVE'`,
      [userId],
    );
    return res.rows[0] ?? null;
  }

  async status(client: PoolClient, userId: string) {
    const factor = await this.getActiveFactor(client, userId);
    if (!factor) return { enabled: false, factor: null, recoveryCodesRemaining: 0 };
    return {
      enabled: true,
      factor: { id: factor.id, type: 'TOTP', activatedAt: factor.activated_at },
      recoveryCodesRemaining: await this.remainingRecoveryCodes(client, factor.id),
    };
  }

  /** Crea (o reemplaza) un factor PENDIENTE. El secreto se devuelve una única vez. */
  async startEnrollment(client: PoolClient, tenantId: string, userId: string, accountLabel: string) {
    if (await this.getActiveFactor(client, userId)) return null;
    await client.query(
      `UPDATE iam.mfa_factors
          SET status = 'REVOKED', revoked_at = now(), revoke_reason = 'REPLACED_BY_NEW_ENROLLMENT', updated_at = now()
        WHERE user_id = $1 AND status = 'PENDING'`,
      [userId],
    );
    const secret = generateTotpSecret();
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO iam.mfa_factors (tenant_id, user_id, factor_type, status, secret_ciphertext, key_version)
       VALUES ($1, $2, 'TOTP', 'PENDING', $3, $4) RETURNING id`,
      [tenantId, userId, encryptSecret(secret, tenantId, userId), currentKeyVersion()],
    );
    return { factorId: inserted.rows[0].id, secret, otpauthUri: otpauthUri(secret, accountLabel) };
  }

  /** Activa el factor pendiente si el código es válido y emite los códigos de recuperación. */
  async confirmEnrollment(client: PoolClient, tenantId: string, userId: string, code: string) {
    const res = await client.query<FactorRow>(
      `SELECT id, status, secret_ciphertext, last_used_step, failed_attempts, locked_until, activated_at
         FROM iam.mfa_factors WHERE user_id = $1 AND status = 'PENDING' FOR UPDATE`,
      [userId],
    );
    const factor = res.rows[0];
    if (!factor) return { ok: false as const, reason: 'NO_FACTOR' as const };
    const check = await this.checkTotp(client, tenantId, userId, factor, code);
    if (!check.ok) return check;

    await client.query(
      `UPDATE iam.mfa_factors SET status = 'ACTIVE', activated_at = now(), updated_at = now() WHERE id = $1`,
      [factor.id],
    );
    const recoveryCodes = await this.issueRecoveryCodes(client, tenantId, userId, factor.id);
    return { ok: true as const, factorId: factor.id, recoveryCodes };
  }

  /**
   * Verifica un código TOTP o de recuperación contra el factor ACTIVO.
   * Los contadores de fallos se actualizan en la misma transacción: el llamador
   * debe confirmarla aunque el resultado sea negativo.
   */
  async verify(client: PoolClient, tenantId: string, userId: string, code: string): Promise<MfaCheckOutcome> {
    const res = await client.query<FactorRow>(
      `SELECT id, status, secret_ciphertext, last_used_step, failed_attempts, locked_until, activated_at
         FROM iam.mfa_factors WHERE user_id = $1 AND status = 'ACTIVE' FOR UPDATE`,
      [userId],
    );
    const factor = res.rows[0];
    if (!factor) return { ok: false, reason: 'NO_FACTOR' };
    if (factor.locked_until && new Date(factor.locked_until).getTime() > Date.now()) {
      return { ok: false, reason: 'LOCKED', lockedUntil: factor.locked_until };
    }

    const normalized = code.trim();
    if (/^\d{6}$/.test(normalized.replace(/\s+/g, ''))) {
      const check = await this.checkTotp(client, tenantId, userId, factor, normalized);
      if (!check.ok) return check;
      return { ok: true, method: 'TOTP', factorId: factor.id, recoveryCodesRemaining: await this.remainingRecoveryCodes(client, factor.id) };
    }

    const used = await client.query(
      `UPDATE iam.mfa_recovery_codes SET used_at = now()
        WHERE factor_id = $1 AND code_hash = $2 AND used_at IS NULL AND invalidated_at IS NULL
        RETURNING id`,
      [factor.id, hashRecoveryCode(normalized)],
    );
    if (!used.rows[0]) return this.registerFailure(client, factor, 'INVALID');
    await client.query(`UPDATE iam.mfa_factors SET failed_attempts = 0, updated_at = now() WHERE id = $1`, [factor.id]);
    return {
      ok: true,
      method: 'RECOVERY_CODE',
      factorId: factor.id,
      recoveryCodesRemaining: await this.remainingRecoveryCodes(client, factor.id),
    };
  }

  /** Invalida los códigos vigentes y emite 10 nuevos (se muestran una sola vez). */
  async regenerateRecoveryCodes(client: PoolClient, tenantId: string, userId: string, factorId: string) {
    await client.query(
      `UPDATE iam.mfa_recovery_codes SET invalidated_at = now()
        WHERE factor_id = $1 AND used_at IS NULL AND invalidated_at IS NULL`,
      [factorId],
    );
    return this.issueRecoveryCodes(client, tenantId, userId, factorId);
  }

  /** Revoca los factores vivos del usuario y anula sus códigos de recuperación. */
  async revokeFactors(client: PoolClient, userId: string, actorId: string, reason: string): Promise<number> {
    const res = await client.query<{ id: string }>(
      `UPDATE iam.mfa_factors
          SET status = 'REVOKED', revoked_at = now(), revoked_by = $2, revoke_reason = $3, updated_at = now()
        WHERE user_id = $1 AND status IN ('PENDING', 'ACTIVE')
        RETURNING id`,
      [userId, actorId, reason],
    );
    if (res.rows.length > 0) {
      await client.query(
        `UPDATE iam.mfa_recovery_codes SET invalidated_at = now()
          WHERE factor_id = ANY($1::uuid[]) AND used_at IS NULL AND invalidated_at IS NULL`,
        [res.rows.map((r) => r.id)],
      );
    }
    return res.rows.length;
  }

  // ----------------------------------------------------------------------

  private async checkTotp(
    client: PoolClient,
    tenantId: string,
    userId: string,
    factor: FactorRow,
    code: string,
  ): Promise<{ ok: true } | Extract<MfaCheckOutcome, { ok: false }>> {
    if (factor.locked_until && new Date(factor.locked_until).getTime() > Date.now()) {
      return { ok: false, reason: 'LOCKED', lockedUntil: factor.locked_until };
    }
    const secret = decryptSecret(factor.secret_ciphertext, tenantId, userId);
    const step = matchTotpStep(secret, code);
    if (step === null) return this.registerFailure(client, factor, 'INVALID');

    // Anti-replay atómico: solo se acepta un paso posterior al último usado.
    const accepted = await client.query(
      `UPDATE iam.mfa_factors
          SET last_used_step = $2, failed_attempts = 0, updated_at = now()
        WHERE id = $1 AND (last_used_step IS NULL OR last_used_step < $2)
        RETURNING id`,
      [factor.id, step],
    );
    if (!accepted.rows[0]) return this.registerFailure(client, factor, 'REUSED');
    return { ok: true };
  }

  private async registerFailure(
    client: PoolClient,
    factor: FactorRow,
    reason: 'INVALID' | 'REUSED',
  ): Promise<Extract<MfaCheckOutcome, { ok: false }>> {
    const res = await client.query<{ failed_attempts: number; locked_until: string | null }>(
      `UPDATE iam.mfa_factors
          SET failed_attempts = CASE WHEN failed_attempts + 1 >= $2 THEN 0 ELSE failed_attempts + 1 END,
              locked_until = CASE WHEN failed_attempts + 1 >= $2 THEN now() + make_interval(mins => $3) ELSE locked_until END,
              updated_at = now()
        WHERE id = $1
        RETURNING failed_attempts, locked_until`,
      [factor.id, MFA_MAX_FAILED_ATTEMPTS, MFA_LOCK_MINUTES],
    );
    const row = res.rows[0];
    const justLocked = Boolean(row?.locked_until && new Date(row.locked_until).getTime() > Date.now() && row.failed_attempts === 0);
    return { ok: false, reason: justLocked ? 'LOCKED' : reason, lockedUntil: row?.locked_until ?? null, justLocked };
  }

  private async issueRecoveryCodes(client: PoolClient, tenantId: string, userId: string, factorId: string) {
    const codes = generateRecoveryCodes();
    for (const c of codes) {
      await client.query(
        `INSERT INTO iam.mfa_recovery_codes (tenant_id, user_id, factor_id, code_hash) VALUES ($1, $2, $3, $4)`,
        [tenantId, userId, factorId, hashRecoveryCode(c)],
      );
    }
    return codes;
  }

  private async remainingRecoveryCodes(client: PoolClient, factorId: string): Promise<number> {
    const res = await client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM iam.mfa_recovery_codes WHERE factor_id = $1 AND used_at IS NULL AND invalidated_at IS NULL`,
      [factorId],
    );
    return Number(res.rows[0]?.n ?? 0);
  }
}
