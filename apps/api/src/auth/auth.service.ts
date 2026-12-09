import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import { PoolClient } from 'pg';
import { DatabaseService } from '../database/database.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { JWT_SECRET, JWT_TTL_SECONDS, MFA_ENROLLMENT_TTL_SECONDS } from './auth.guard';
import { AuthUser, SessionScope } from './auth.types';
import { MfaCheckOutcome, MfaService } from './mfa.service';
import { requiresMfa } from './mfa-policy';
import { resolveEffectivePermissions } from './permissions';
import { logoutPresence } from '../workforce/presence';

export interface TenantOption {
  id: string;
  slug: string;
  displayName: string;
  legalName: string;
  countryCode: string | null;
  industry: string | null;
}

export interface DemoAccount {
  email: string;
  fullName: string;
  tenantId: string;
  tenantSlug: string;
  tenantName: string;
  jobTitle: string;
  roles: string[];
}

export interface RequestMeta {
  ip?: string;
  userAgent?: string;
  correlationId?: string | null;
}

type SessionUser = Omit<AuthUser, 'correlationId'>;

export type LoginResult =
  | { kind: 'SESSION'; accessToken: string; expiresIn: number; user: SessionUser }
  | { kind: 'MFA_CHALLENGE'; challengeToken: string; expiresIn: number; methods: string[] }
  | { kind: 'MFA_ENROLLMENT'; enrollmentToken: string; expiresIn: number; user: SessionUser };

/** Identidad efectiva de un usuario en una organización, calculada en el servidor. */
interface Principal {
  userId: string;
  tenantId: string;
  tenantSlug: string;
  tenantName: string;
  email: string;
  fullName: string;
  timezone: string;
  roles: string[];
  /** Roles de sistema: los únicos a los que se aplica la política base de permisos (F1-09). */
  systemRoles: string[];
  explicitPermissions: string[];
  /** Vencimiento más próximo entre las asignaciones de rol vigentes (null = sin vencimiento). */
  rolesValidUntil: Date | null;
  breakGlassRequestIds: string[];
  hasActiveFactor: boolean;
  mfaRequired: boolean;
}

const CHALLENGE_AUDIENCE = 'omnicontact-mfa-challenge';
const CHALLENGE_TTL_SECONDS = 5 * 60;

/** Las cuentas de demostración solo se exponen fuera de producción (Blueprint §19.1: enumeración/abuso). */
export function demoLoginEnabled(): boolean {
  if (process.env.ENABLE_DEMO_LOGIN !== undefined) return process.env.ENABLE_DEMO_LOGIN === 'true';
  return process.env.NODE_ENV !== 'production';
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(MfaService) private readonly mfa: MfaService,
    @Inject(RealtimeGateway) private readonly realtime: RealtimeGateway,
  ) {}

  async listTenants(email?: string): Promise<TenantOption[]> {
    // En producción se exige el correo para no exponer el catálogo completo de clientes.
    const normalized = email?.trim() ? email.trim() : null;
    if (!normalized && !demoLoginEnabled()) return [];
    const { rows } = await this.db.authQuery<{
      id: string; slug: string; display_name: string; legal_name: string; country_code: string | null; industry: string | null;
    }>('SELECT * FROM iam.auth_list_login_tenants($1::text)', [normalized]);
    return rows.map((r) => ({
      id: r.id,
      slug: r.slug,
      displayName: r.display_name,
      legalName: r.legal_name,
      countryCode: r.country_code,
      industry: r.industry,
    }));
  }

  async listDemoAccounts(): Promise<DemoAccount[]> {
    if (!demoLoginEnabled()) {
      throw new NotFoundException('Las cuentas de demostración no están disponibles en este ambiente');
    }
    const { rows } = await this.db.authQuery<{
      email: string; full_name: string; tenant_id: string; tenant_slug: string; tenant_name: string; job_title: string; roles: string[];
    }>('SELECT * FROM iam.auth_demo_accounts()');
    return rows.map((r) => ({
      email: r.email,
      fullName: r.full_name,
      tenantId: r.tenant_id,
      tenantSlug: r.tenant_slug,
      tenantName: r.tenant_name,
      jobTitle: r.job_title,
      roles: r.roles,
    }));
  }

  // ------------------------------------------------------------------------
  // Ingreso
  // ------------------------------------------------------------------------

  /**
   * Primer paso: contraseña. Resultado:
   *  - SESSION: usuario sin MFA requerido ni factor enrolado.
   *  - MFA_CHALLENGE: tiene factor activo; debe presentar el código (segundo paso).
   *  - MFA_ENROLLMENT: la política exige MFA y aún no hay factor; sesión restringida para enrolarlo.
   */
  async createSession(email: string, password: string, tenantSlug: string, meta: RequestMeta = {}): Promise<LoginResult> {
    const locked = await this.db.authQuery<{ locked_until: string | null }>(
      'SELECT iam.auth_login_locked_until($1::text) AS locked_until',
      [email],
    );
    if (locked.rows[0]?.locked_until) {
      throw new HttpException(
        { message: 'Demasiados intentos fallidos. Espera unos minutos antes de intentarlo de nuevo.', code: 'AUTH_LOCKED' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const { rows } = await this.db.authQuery<{ user_id: string; tenant_id: string }>(
      'SELECT user_id, tenant_id FROM iam.auth_authenticate($1::text, $2::text, $3::text)',
      [email.trim(), password, tenantSlug.trim()],
    );
    const account = rows[0];
    if (!account) {
      const lockedNow = await this.db.authQuery<{ locked_until: string | null }>(
        'SELECT iam.auth_register_login_failure($1::text) AS locked_until',
        [email],
      );
      if (lockedNow.rows[0]?.locked_until) {
        // Sin datos personales en el log: solo el hecho y la correlación
        this.logger.warn(`[${meta.correlationId ?? 'n/a'}] Cuenta bloqueada temporalmente por intentos fallidos de ingreso`);
      }
      throw new UnauthorizedException(
        'Usuario, contraseña u organización inválidos (verifica que tengas acceso a la organización elegida).',
      );
    }
    await this.db.authQuery('SELECT iam.auth_clear_login_failures($1::text)', [email]);

    return this.db.withTenantTx(
      { tenantId: account.tenant_id, actorId: account.user_id, correlationId: meta.correlationId ?? null },
      async (client) => {
        const principal = await this.loadPrincipal(client, account.tenant_id, account.user_id);
        if (!principal) throw new UnauthorizedException('Tu acceso a esta organización no está activo.');

        if (principal.hasActiveFactor) {
          const challengeId = randomUUID();
          await client.query(
            `INSERT INTO iam.mfa_challenges (tenant_id, id, user_id, expires_at, ip_address, user_agent)
             VALUES ($1, $2, $3, now() + make_interval(secs => $4), NULLIF($5, '')::inet, left($6, 300))`,
            [principal.tenantId, challengeId, principal.userId, CHALLENGE_TTL_SECONDS, meta.ip ?? '', meta.userAgent ?? ''],
          );
          await this.audit(client, principal, 'AUTH_MFA_CHALLENGE_ISSUED', 'iam.mfa_challenges', challengeId, {}, meta);
          const challengeToken = jwt.sign(
            { cid: challengeId, tid: principal.tenantId, uid: principal.userId },
            JWT_SECRET,
            { audience: CHALLENGE_AUDIENCE, expiresIn: CHALLENGE_TTL_SECONDS },
          );
          return { kind: 'MFA_CHALLENGE', challengeToken, expiresIn: CHALLENGE_TTL_SECONDS, methods: ['TOTP', 'RECOVERY_CODE'] };
        }

        if (principal.mfaRequired) {
          const issued = await this.issueSession(client, principal, { scope: 'MFA_ENROLLMENT', mfaVerified: false }, meta);
          return { kind: 'MFA_ENROLLMENT', enrollmentToken: issued.accessToken, expiresIn: issued.expiresIn, user: issued.user };
        }

        const issued = await this.issueSession(client, principal, { scope: 'FULL', mfaVerified: false }, meta);
        return { kind: 'SESSION', ...issued };
      },
    );
  }

  /** Segundo paso: código TOTP o de recuperación contra el desafío emitido. */
  async verifyMfaChallenge(challengeToken: string, code: string, meta: RequestMeta = {}) {
    let claims: { cid: string; tid: string; uid: string };
    try {
      claims = jwt.verify(challengeToken, JWT_SECRET, { audience: CHALLENGE_AUDIENCE }) as typeof claims;
    } catch {
      throw new UnauthorizedException({ message: 'El desafío de verificación venció. Inicia sesión de nuevo.', code: 'MFA_CHALLENGE_INVALID' });
    }

    const outcome = await this.db.withTenantTx(
      { tenantId: claims.tid, actorId: claims.uid, correlationId: meta.correlationId ?? null },
      async (client) => {
        const ch = await client.query<{ attempts: number; max_attempts: number; expired: boolean; consumed: boolean }>(
          `SELECT attempts, max_attempts, expires_at <= now() AS expired, consumed_at IS NOT NULL AS consumed
             FROM iam.mfa_challenges WHERE id = $1 AND user_id = $2 FOR UPDATE`,
          [claims.cid, claims.uid],
        );
        const challenge = ch.rows[0];
        if (!challenge || challenge.expired || challenge.consumed || challenge.attempts >= challenge.max_attempts) {
          return { kind: 'CHALLENGE_INVALID' as const };
        }

        const principal = await this.loadPrincipal(client, claims.tid, claims.uid);
        if (!principal) return { kind: 'CHALLENGE_INVALID' as const };

        const check = await this.mfa.verify(client, claims.tid, claims.uid, code);
        if (!check.ok) {
          await client.query(
            `UPDATE iam.mfa_challenges
                SET attempts = attempts + 1,
                    consumed_at = CASE WHEN attempts + 1 >= max_attempts THEN now() ELSE consumed_at END
              WHERE id = $1`,
            [claims.cid],
          );
          await this.auditMfaFailure(client, principal, check, meta);
          return { kind: 'FAILED' as const, check };
        }

        await client.query(`UPDATE iam.mfa_challenges SET consumed_at = now() WHERE id = $1`, [claims.cid]);
        await this.audit(
          client,
          principal,
          check.method === 'RECOVERY_CODE' ? 'AUTH_MFA_RECOVERY_CODE_USED' : 'AUTH_MFA_VERIFIED',
          'iam.mfa_factors',
          check.factorId,
          { method: check.method, recoveryCodesRemaining: check.recoveryCodesRemaining },
          meta,
        );
        const issued = await this.issueSession(client, principal, { scope: 'FULL', mfaVerified: true }, meta);
        return { kind: 'OK' as const, issued, recoveryCodesRemaining: check.recoveryCodesRemaining, method: check.method };
      },
    );

    if (outcome.kind === 'CHALLENGE_INVALID') {
      throw new UnauthorizedException({ message: 'El desafío de verificación no es válido o venció. Inicia sesión de nuevo.', code: 'MFA_CHALLENGE_INVALID' });
    }
    if (outcome.kind === 'FAILED') this.throwMfaFailure(outcome.check);
    return {
      ...outcome.issued,
      mfa: { method: outcome.method, recoveryCodesRemaining: outcome.recoveryCodesRemaining },
    };
  }

  // ------------------------------------------------------------------------
  // Gestión del segundo factor por el propio usuario
  // ------------------------------------------------------------------------

  async mfaStatus(user: AuthUser) {
    return this.withUserTx(user, async (client) => ({
      ...(await this.mfa.status(client, user.userId)),
      required: Boolean(user.mfaRequired),
      sessionVerified: Boolean(user.mfaVerified),
    }));
  }

  async startEnrollment(user: AuthUser, meta: RequestMeta) {
    return this.withUserTx(user, async (client) => {
      const started = await this.mfa.startEnrollment(client, user.tenantId, user.userId, user.email);
      if (!started) {
        throw new ConflictException({ message: 'Ya tienes la verificación en dos pasos activa.', code: 'MFA_ALREADY_ENABLED' });
      }
      await this.audit(client, this.principalOf(user), 'AUTH_MFA_ENROLLMENT_STARTED', 'iam.mfa_factors', started.factorId, { type: 'TOTP' }, meta);
      return started;
    });
  }

  /** Activa el factor, emite códigos de recuperación y reemplaza la sesión por una completa verificada. */
  async confirmEnrollment(user: AuthUser, code: string, meta: RequestMeta) {
    const outcome = await this.withUserTx(user, async (client) => {
      const res = await this.mfa.confirmEnrollment(client, user.tenantId, user.userId, code);
      if (!res.ok) {
        await this.auditMfaFailure(client, this.principalOf(user), res, meta);
        return { kind: 'FAILED' as const, check: res };
      }
      await this.audit(client, this.principalOf(user), 'AUTH_MFA_ENROLLED', 'iam.mfa_factors', res.factorId, { type: 'TOTP' }, meta);
      if (user.sessionId) await this.revokeSessionInTx(client, user.sessionId, 'MFA_ENROLLED');
      const principal = await this.loadPrincipal(client, user.tenantId, user.userId);
      if (!principal) throw new UnauthorizedException('Tu acceso a esta organización no está activo.');
      const issued = await this.issueSession(client, principal, { scope: 'FULL', mfaVerified: true }, meta);
      return { kind: 'OK' as const, issued, recoveryCodes: res.recoveryCodes };
    });
    if (outcome.kind === 'FAILED') this.throwMfaFailure(outcome.check);
    if (user.sessionId) await this.afterSessionRevoked(user.sessionId);
    return { ...outcome.issued, recoveryCodes: outcome.recoveryCodes };
  }

  async regenerateRecoveryCodes(user: AuthUser, code: string, meta: RequestMeta) {
    const outcome = await this.withUserTx(user, async (client) => {
      const check = await this.mfa.verify(client, user.tenantId, user.userId, code);
      if (!check.ok || check.method !== 'TOTP') {
        const failed: MfaCheckOutcome = check.ok ? { ok: false, reason: 'INVALID' } : check;
        await this.auditMfaFailure(client, this.principalOf(user), failed, meta);
        return { kind: 'FAILED' as const, check: failed };
      }
      const codes = await this.mfa.regenerateRecoveryCodes(client, user.tenantId, user.userId, check.factorId);
      await this.audit(client, this.principalOf(user), 'AUTH_MFA_RECOVERY_CODES_REGENERATED', 'iam.mfa_factors', check.factorId, { count: codes.length }, meta);
      return { kind: 'OK' as const, codes };
    });
    if (outcome.kind === 'FAILED') this.throwMfaFailure(outcome.check);
    return { recoveryCodes: outcome.codes };
  }

  /** El usuario retira su propio factor (con un código válido). Se cierran todas sus sesiones. */
  async revokeOwnFactor(user: AuthUser, code: string, reason: string, meta: RequestMeta) {
    const outcome = await this.withUserTx(user, async (client) => {
      const check = await this.mfa.verify(client, user.tenantId, user.userId, code);
      if (!check.ok) {
        await this.auditMfaFailure(client, this.principalOf(user), check, meta);
        return { kind: 'FAILED' as const, check };
      }
      await this.mfa.revokeFactors(client, user.userId, user.userId, `SELF:${reason}`);
      await client.query(
        `UPDATE iam.sessions SET revoked_at = now(), revoke_reason = 'MFA_FACTOR_REVOKED' WHERE user_id = $1 AND revoked_at IS NULL`,
        [user.userId],
      );
      await this.audit(client, this.principalOf(user), 'AUTH_MFA_FACTOR_REVOKED', 'iam.mfa_factors', check.factorId, { by: 'SELF' }, { ...meta, reason });
      return { kind: 'OK' as const };
    });
    if (outcome.kind === 'FAILED') this.throwMfaFailure(outcome.check);
    this.db.clearSessionCache();
    await this.realtime.disconnectUser(user.tenantId, user.userId, 'MFA_FACTOR_REVOKED');
    return { status: 'revoked' };
  }

  // ------------------------------------------------------------------------
  // Cierre de sesión
  // ------------------------------------------------------------------------

  async logout(user: AuthUser): Promise<{ status: string }> {
    if (!user.sessionId) throw new ForbiddenException('Sesión sin identificador revocable');
    await this.db.revokeSession(user.sessionId, 'LOGOUT');
    await this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        await client.query(
          `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, correlation_id)
           VALUES ($1, 'USER', $2, 'AUTH_SESSION_REVOKED', 'iam.sessions', $3, $4)`,
          [user.tenantId, user.userId, user.sessionId, user.correlationId],
        );
        // Fase 10 (ampliación): el cierre de sesión cierra el intervalo de presencia vigente
        await logoutPresence(client, user.tenantId, user.userId);
      },
    );
    await this.realtime.disconnectSession(user.sessionId, 'LOGOUT');
    return { status: 'logged_out' };
  }

  async getTenantSettings(user: AuthUser) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const tenant = await client.query(
          `SELECT id, slug::text, legal_name, display_name, status, default_timezone, default_locale, country_code, industry, data_residency_region
           FROM platform.tenants WHERE id = $1`,
          [user.tenantId],
        );
        const settings = await client.query(
          `SELECT setting_key, setting_value, version, is_active, updated_at
           FROM platform.tenant_settings WHERE is_active = true ORDER BY setting_key LIMIT 50`,
        );
        const flags = await client.query(
          `SELECT flag_key, is_enabled, rollout_percentage, conditions
           FROM platform.feature_flags ORDER BY flag_key LIMIT 50`,
        );
        return { tenant: tenant.rows[0] ?? null, settings: settings.rows, featureFlags: flags.rows };
      },
    );
  }

  // ------------------------------------------------------------------------
  // Internos
  // ------------------------------------------------------------------------

  /**
   * Calcula la identidad efectiva en la organización: membresía activa, roles
   * vigentes (respetando valid_from/valid_to), permisos explícitos, break-glass
   * vigente y estado del factor MFA.
   */
  async loadPrincipal(client: PoolClient, tenantId: string, userId: string): Promise<Principal | null> {
    const base = await client.query<{
      email: string; full_name: string; timezone: string | null; tenant_slug: string; tenant_name: string; default_timezone: string | null;
    }>(
      `SELECT u.email::text, u.full_name, u.timezone, t.slug::text AS tenant_slug, t.display_name AS tenant_name, t.default_timezone
         FROM iam.user_tenant_memberships m
         JOIN iam.users u ON u.id = m.user_id AND u.is_active = true
         JOIN platform.tenants t ON t.id = m.tenant_id AND t.status IN ('ACTIVE', 'TRIAL')
        WHERE m.tenant_id = $1 AND m.user_id = $2 AND m.membership_status = 'ACTIVE'`,
      [tenantId, userId],
    );
    const b = base.rows[0];
    if (!b) return null;

    const assignments = await client.query<{
      role_id: string; code: string; is_system_role: boolean; valid_to: string | null; is_break_glass: boolean; id: string;
    }>(
      `SELECT ura.id, ura.role_id, r.code, r.is_system_role, ura.valid_to, ura.is_break_glass
         FROM iam.user_role_assignments ura
         JOIN iam.roles r ON r.tenant_id = ura.tenant_id AND r.id = ura.role_id
        WHERE ura.user_id = $1 AND ura.valid_from <= now() AND (ura.valid_to IS NULL OR ura.valid_to > now())`,
      [userId],
    );
    const roleIds = assignments.rows.map((a) => a.role_id);
    const perms = roleIds.length
      ? await client.query<{ code: string }>(
          `SELECT DISTINCT p.code FROM iam.role_permissions rp JOIN iam.permissions p ON p.id = rp.permission_id
            WHERE rp.role_id = ANY($1::uuid[])`,
          [roleIds],
        )
      : { rows: [] as Array<{ code: string }> };

    const bgAssignmentIds = assignments.rows.filter((a) => a.is_break_glass).map((a) => a.id);
    const bg = bgAssignmentIds.length
      ? await client.query<{ id: string }>(
          `SELECT id FROM iam.break_glass_requests
            WHERE requester_user_id = $1 AND status = 'APPROVED' AND access_expires_at > now()
              AND assignment_id = ANY($2::uuid[])`,
          [userId, bgAssignmentIds],
        )
      : { rows: [] as Array<{ id: string }> };

    const validTos = assignments.rows.filter((a) => a.valid_to).map((a) => new Date(a.valid_to as string).getTime());
    const factor = await this.mfa.getActiveFactor(client, userId);
    const roles = Array.from(new Set(assignments.rows.map((a) => a.code))).sort();
    const systemRoles = Array.from(new Set(assignments.rows.filter((a) => a.is_system_role).map((a) => a.code))).sort();
    const explicitPermissions = perms.rows.map((p) => p.code);
    const breakGlassRequestIds = bg.rows.map((r) => r.id);

    return {
      userId,
      tenantId,
      tenantSlug: b.tenant_slug,
      tenantName: b.tenant_name,
      email: b.email,
      fullName: b.full_name,
      timezone: b.timezone ?? b.default_timezone ?? 'UTC',
      roles,
      systemRoles,
      explicitPermissions,
      rolesValidUntil: validTos.length ? new Date(Math.min(...validTos)) : null,
      breakGlassRequestIds,
      hasActiveFactor: Boolean(factor),
      mfaRequired: requiresMfa({ roles: systemRoles, explicitPermissions, hasBreakGlass: breakGlassRequestIds.length > 0 }),
    };
  }

  /**
   * Emite una sesión. Su vencimiento nunca supera el de la asignación de rol más
   * próxima a vencer (incluido el break-glass): al expirar el rol, expira la sesión.
   */
  private async issueSession(
    client: PoolClient,
    principal: Principal,
    opts: { scope: SessionScope; mfaVerified: boolean },
    meta: RequestMeta,
  ): Promise<{ accessToken: string; expiresIn: number; user: SessionUser }> {
    const ttl = opts.scope === 'MFA_ENROLLMENT' ? MFA_ENROLLMENT_TTL_SECONDS : JWT_TTL_SECONDS;
    let expiresAt = Date.now() + ttl * 1000;
    if (opts.scope === 'FULL' && principal.rolesValidUntil) expiresAt = Math.min(expiresAt, principal.rolesValidUntil.getTime());
    const expiresIn = Math.max(1, Math.floor((expiresAt - Date.now()) / 1000));

    const sessionId = randomUUID();
    const restricted = opts.scope === 'MFA_ENROLLMENT';
    const user: SessionUser = {
      userId: principal.userId,
      tenantId: principal.tenantId,
      tenantSlug: principal.tenantSlug,
      tenantName: principal.tenantName,
      email: principal.email,
      fullName: principal.fullName,
      roles: principal.roles,
      // La sesión de enrolamiento no tiene capacidades: solo puede configurar el segundo factor.
      permissions: restricted ? [] : resolveEffectivePermissions(principal.systemRoles, principal.explicitPermissions),
      timezone: principal.timezone,
      mfaEnabled: principal.hasActiveFactor || opts.mfaVerified,
      mfaVerified: opts.mfaVerified,
      mfaRequired: principal.mfaRequired,
      sessionScope: opts.scope,
      breakGlassRequestIds: restricted ? [] : principal.breakGlassRequestIds,
      sessionId,
    };

    await client.query(
      `SELECT iam.auth_open_session_v2($1::uuid, $2::uuid, $3::uuid, to_timestamp($4::double precision / 1000), $5::text, $6::boolean, $7::text, $8::text)`,
      [principal.tenantId, principal.userId, sessionId, expiresAt, opts.scope, opts.mfaVerified, meta.ip ?? null, meta.userAgent ?? null],
    );
    await this.audit(client, principal, 'AUTH_SESSION_OPENED', 'iam.sessions', sessionId, {
      roles: principal.roles,
      scope: opts.scope,
      mfaVerified: opts.mfaVerified,
      breakGlass: user.breakGlassRequestIds,
      expiresAt: new Date(expiresAt).toISOString(),
    }, meta);

    const accessToken = jwt.sign({ ...user, sid: sessionId }, JWT_SECRET, { expiresIn });
    return { accessToken, expiresIn, user };
  }

  private async withUserTx<T>(user: AuthUser, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.db.withTenantTx({ tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId }, fn);
  }

  private principalOf(user: AuthUser): Principal {
    return {
      userId: user.userId,
      tenantId: user.tenantId,
      tenantSlug: user.tenantSlug,
      tenantName: user.tenantName,
      email: user.email,
      fullName: user.fullName,
      timezone: user.timezone,
      roles: user.roles,
      systemRoles: user.roles,
      explicitPermissions: [],
      rolesValidUntil: null,
      breakGlassRequestIds: user.breakGlassRequestIds ?? [],
      hasActiveFactor: Boolean(user.mfaEnabled),
      mfaRequired: Boolean(user.mfaRequired),
    };
  }

  private async revokeSessionInTx(client: PoolClient, sessionId: string, reason: string): Promise<void> {
    await client.query(
      `UPDATE iam.sessions SET revoked_at = COALESCE(revoked_at, now()), revoke_reason = COALESCE(revoke_reason, $2) WHERE id = $1`,
      [sessionId, reason],
    );
  }

  private async afterSessionRevoked(sessionId: string): Promise<void> {
    this.db.clearSessionCache();
    await this.realtime.disconnectSession(sessionId, 'SESSION_REPLACED');
  }

  private async audit(
    client: PoolClient,
    principal: Pick<Principal, 'tenantId' | 'userId'>,
    action: string,
    resourceType: string,
    resourceId: string,
    after: Record<string, unknown>,
    meta: RequestMeta & { reason?: string },
  ): Promise<void> {
    await client.query(
      `INSERT INTO audit.audit_events (
         tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason,
         ip_address, user_agent, correlation_id, data_classification
       ) VALUES ($1, 'USER', $2, $3, $4, $5, $6::jsonb, $7, NULLIF($8, '')::inet, left($9, 300), $10, 'RESTRICTED')`,
      [
        principal.tenantId,
        principal.userId,
        action,
        resourceType,
        resourceId,
        JSON.stringify(after),
        meta.reason ?? null,
        meta.ip ?? '',
        meta.userAgent ?? null,
        meta.correlationId ?? null,
      ],
    );
  }

  private async auditMfaFailure(
    client: PoolClient,
    principal: Pick<Principal, 'tenantId' | 'userId'>,
    check: Extract<MfaCheckOutcome, { ok: false }>,
    meta: RequestMeta,
  ): Promise<void> {
    const action = check.justLocked ? 'AUTH_MFA_LOCKED' : 'AUTH_MFA_VERIFICATION_FAILED';
    await this.audit(client, principal, action, 'iam.mfa_factors', principal.userId, { reason: check.reason }, meta);
    if (check.justLocked) {
      this.logger.warn(`[${meta.correlationId ?? 'n/a'}] Segundo factor bloqueado temporalmente por intentos fallidos`);
    }
  }

  private throwMfaFailure(check: Extract<MfaCheckOutcome, { ok: false }>): never {
    switch (check.reason) {
      case 'LOCKED':
        throw new HttpException(
          { message: 'Demasiados códigos incorrectos. La verificación quedó bloqueada unos minutos.', code: 'MFA_LOCKED' },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      case 'REUSED':
        throw new UnauthorizedException({ message: 'Ese código ya se usó. Espera el siguiente código.', code: 'MFA_CODE_REUSED' });
      case 'NO_FACTOR':
        throw new BadRequestException({ message: 'No hay un factor de verificación por confirmar.', code: 'MFA_NO_FACTOR' });
      default:
        throw new UnauthorizedException({ message: 'El código de verificación no es correcto.', code: 'MFA_INVALID_CODE' });
    }
  }
}
