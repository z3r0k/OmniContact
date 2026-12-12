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
} from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { FetchLike } from '../ai/llm-provider';
import { DatabaseService } from '../database/database.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { AuthUser } from './auth.types';
import { MfaService } from './mfa.service';
import { composePasswordMail, PasswordMailConfig, passwordLink, readPasswordMailConfig, sendPasswordMail } from './password-mail';
import { passwordProblems } from './password-policy';

/** Vigencias aprobadas el 2026-12-11: 72 h para alta y restablecimiento por un administrador. */
export const ADMIN_TOKEN_TTL_SECONDS = 72 * 3600;
/** «Olvidé mi contraseña»: el enlace llega al buzón de la propia persona y se usa enseguida. */
export const SELF_RESET_TTL_SECONDS = 60 * 60;

export type AdminIssueResult =
  | { delivery: 'EMAIL'; deliveryStatus: 'SENT' | 'FAILED'; deliveryError: string | null; expiresAt: string }
  | { delivery: 'SHOWN_ONCE'; code: string; link: string | null; expiresAt: string };

const hashToken = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');
const newToken = () => randomBytes(32).toString('base64url');
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

interface PgError { code?: string; message?: string }

/**
 * F13-21 — Ciclo de vida de la contraseña. La base hace todo lo que toca contraseñas o enlaces
 * (migración 44); aquí se generan los enlaces, se aplican las reglas y se envían los correos.
 * Nunca se registran correos, enlaces ni contraseñas en los logs.
 */
@Injectable()
export class PasswordService {
  private readonly logger = new Logger(PasswordService.name);
  /** Configuración del correo; null = no se envía y el enlace se muestra una vez al administrador. */
  readonly mail: PasswordMailConfig | null = readPasswordMailConfig();
  /** Solo pruebas: doble identificado del proveedor de correo. */
  fetchImpl?: FetchLike;
  /** Solo pruebas: permite esperar el envío en segundo plano de «olvidé mi contraseña». */
  lastBackground: Promise<void> = Promise.resolve();

  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(MfaService) private readonly mfa: MfaService,
    @Inject(RealtimeGateway) private readonly realtime: RealtimeGateway,
  ) {}

  /** Alta o restablecimiento hecho por un administrador. */
  async issueByAdmin(
    admin: AuthUser,
    target: { userId: string; email: string; fullName: string },
    purpose: 'ACTIVATION' | 'ADMIN_RESET',
    reason?: string,
  ): Promise<AdminIssueResult> {
    const token = newToken();
    const delivery = this.mail ? 'EMAIL' : 'SHOWN_ONCE';
    let row: { token_id: string; expires_at: Date; revoked_sessions: number } | undefined;
    try {
      const r = await this.db.authQuery<{ token_id: string; expires_at: Date; revoked_sessions: number }>(
        'SELECT * FROM iam.auth_issue_password_token($1::uuid, $2::text, $3::text, $4::int, $5::uuid, $6::uuid, $7::text, $8::text)',
        [target.userId, purpose, hashToken(token), ADMIN_TOKEN_TTL_SECONDS, admin.userId, admin.tenantId, delivery, reason ?? null],
      );
      row = r.rows[0];
    } catch (e) {
      this.throwIssueError(e as PgError);
    }
    if (!row) throw new HttpException('No se pudo emitir el enlace.', HttpStatus.INTERNAL_SERVER_ERROR);
    if (purpose === 'ADMIN_RESET') {
      this.db.clearSessionCache();
      await this.realtime.disconnectUser(admin.tenantId, target.userId, 'PASSWORD_RESET_BY_ADMIN');
    }
    const expiresAt = new Date(row.expires_at);
    if (!this.mail) {
      return { delivery: 'SHOWN_ONCE', code: token, link: process.env.PUBLIC_WEB_URL ? passwordLink(process.env.PUBLIC_WEB_URL.replace(/\/+$/, ''), token) : null, expiresAt: expiresAt.toISOString() };
    }
    const sent = await this.deliver(row.token_id, purpose, target, admin.tenantName, token, expiresAt);
    return { delivery: 'EMAIL', deliveryStatus: sent.ok ? 'SENT' : 'FAILED', deliveryError: sent.ok ? null : sent.code, expiresAt: expiresAt.toISOString() };
  }

  /**
   * «Olvidé mi contraseña». Responde siempre igual y enseguida: no revela si el correo existe.
   * El trabajo sigue en segundo plano.
   */
  requestReset(email: string): void {
    this.lastBackground = this.resetInBackground(email.trim()).catch((e: Error) => {
      this.logger.error(`Restablecimiento no completado: ${e.name}`);
    });
  }

  private async resetInBackground(email: string): Promise<void> {
    if (!this.mail) {
      this.logger.warn('Se pidió restablecer una contraseña, pero el correo de contraseñas no está configurado (PASSWORD_MAIL_PROVIDER)');
      return;
    }
    const u = await this.db.authQuery<{ user_id: string; email: string; full_name: string }>(
      'SELECT * FROM iam.auth_user_for_password_reset($1::text)', [email],
    );
    const target = u.rows[0];
    if (!target) return;
    const token = newToken();
    const r = await this.db.authQuery<{ token_id: string; expires_at: Date }>(
      'SELECT * FROM iam.auth_issue_password_token($1::uuid, $2::text, $3::text, $4::int, NULL, NULL, $5::text, NULL)',
      [target.user_id, 'SELF_RESET', hashToken(token), SELF_RESET_TTL_SECONDS, 'EMAIL'],
    );
    const row = r.rows[0];
    if (!row) return; // límite de pedidos por hora: sin aviso, para no revelar nada
    await this.deliver(row.token_id, 'SELF_RESET', { email: target.email, fullName: target.full_name }, null, token, new Date(row.expires_at));
  }

  /** Usa un enlace para fijar la contraseña. */
  async setWithToken(token: string, newPassword: string): Promise<{ purpose: string }> {
    const invalid = () => new BadRequestException({ message: 'El enlace no es válido, ya se usó o venció. Pide uno nuevo.', code: 'PASSWORD_TOKEN_INVALID' });
    if (!TOKEN_RE.test(token)) throw invalid();
    const hash = hashToken(token);
    const owner = await this.db.authQuery<{ email: string; full_name: string; purpose: string }>(
      'SELECT * FROM iam.auth_password_token_owner($1::text)', [hash],
    );
    const who = owner.rows[0];
    if (!who) throw invalid();
    this.assertPolicy(newPassword, { email: who.email, fullName: who.full_name });
    try {
      const r = await this.db.authQuery<{ user_id: string; purpose: string }>(
        'SELECT * FROM iam.auth_consume_password_token($1::text, $2::text)', [hash, newPassword],
      );
      this.db.clearSessionCache();
      return { purpose: r.rows[0].purpose };
    } catch (e) {
      const m = (e as PgError).message ?? '';
      if (m.includes('PASSWORD_REUSED')) throw new BadRequestException({ message: 'La contraseña nueva debe ser distinta de la actual.', code: 'PASSWORD_REUSED' });
      if (m.includes('PASSWORD_TOKEN_INVALID')) throw invalid();
      throw e;
    }
  }

  /** Cambiar la propia contraseña. Cierra todas las sesiones, también la actual. */
  async changeOwn(user: AuthUser, current: string, next: string, mfaCode?: string): Promise<{ revokedSessions: number }> {
    const locked = await this.db.authQuery<{ locked_until: string | null }>('SELECT iam.auth_login_locked_until($1::text) AS locked_until', [user.email]);
    if (locked.rows[0]?.locked_until) {
      throw new HttpException({ message: 'Demasiados intentos fallidos. Espera unos minutos.', code: 'AUTH_LOCKED' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    this.assertPolicy(next, { email: user.email, fullName: user.fullName });
    if (user.mfaEnabled) {
      if (!mfaCode?.trim()) throw new BadRequestException({ message: 'Escribe el código de tu aplicación de verificación.', code: 'MFA_CODE_REQUIRED' });
      const check = await this.db.withTenantTx({ tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
        (client) => this.mfa.verify(client, user.tenantId, user.userId, mfaCode.trim()));
      // 400 y no 401: un 401 haría creer a la pantalla que la sesión venció
      if (!check.ok) throw new BadRequestException({ message: 'El código de verificación no es correcto.', code: 'MFA_INVALID_CODE' });
    }
    try {
      const r = await this.db.authQuery<{ n: number }>('SELECT iam.auth_change_password($1::uuid, $2::text, $3::text) AS n', [user.userId, current, next]);
      this.db.clearSessionCache();
      await this.realtime.disconnectUser(user.tenantId, user.userId, 'PASSWORD_CHANGED');
      return { revokedSessions: r.rows[0].n };
    } catch (e) {
      const m = (e as PgError).message ?? '';
      if (m.includes('PASSWORD_CURRENT_INVALID')) {
        await this.db.authQuery('SELECT iam.auth_register_login_failure($1::text)', [user.email]);
        throw new BadRequestException({ message: 'La contraseña actual no es correcta.', code: 'PASSWORD_CURRENT_INVALID' });
      }
      if (m.includes('PASSWORD_REUSED')) throw new BadRequestException({ message: 'La contraseña nueva debe ser distinta de la actual.', code: 'PASSWORD_REUSED' });
      throw e;
    }
  }

  /** Estado de contraseña y enlaces pendientes de las personas de la organización (sin huellas ni enlaces). */
  async statusByUser(tenantId: string) {
    const r = await this.db.authQuery<{
      user_id: string; has_password: boolean; password_changed_at: string | null; pending_purpose: string | null;
      pending_expires_at: string | null; pending_delivery: string | null; pending_delivery_status: string | null;
    }>('SELECT * FROM iam.auth_password_status($1::uuid)', [tenantId]);
    return new Map(r.rows.map((x) => [x.user_id, x]));
  }

  private assertPolicy(password: string, who: { email: string; fullName: string }) {
    const problems = passwordProblems(password, who);
    if (problems.length) throw new BadRequestException({ message: problems.join(' '), code: 'PASSWORD_POLICY', extensions: { problems } });
  }

  private async deliver(tokenId: string, purpose: 'ACTIVATION' | 'ADMIN_RESET' | 'SELF_RESET',
    target: { email: string; fullName: string }, tenantName: string | null, token: string, expiresAt: Date) {
    const cfg = this.mail!;
    const mail = composePasswordMail(purpose, { fullName: target.fullName, tenantName, link: passwordLink(cfg.publicWebUrl, token), expiresAt });
    const sent = await sendPasswordMail(cfg, target.email, mail, tokenId, this.fetchImpl);
    await this.db.authQuery('SELECT iam.auth_record_password_token_delivery($1::uuid, $2::text, $3::text, $4::text)',
      [tokenId, sent.ok ? 'SENT' : 'FAILED', sent.ok ? sent.providerMessageId : null, sent.ok ? null : sent.code]);
    if (!sent.ok) this.logger.warn(`Correo de contraseña no enviado (${purpose}): ${sent.code}`);
    return sent;
  }

  private throwIssueError(e: PgError): never {
    const m = e.message ?? '';
    if (m.includes('PASSWORD_USER_NOT_FOUND')) throw new NotFoundException('La persona no pertenece a esta organización o está inactiva.');
    if (m.includes('PASSWORD_SHARED_IDENTITY')) {
      throw new ConflictException({ message: 'Esta persona también pertenece a otra organización: solo ella puede restablecer su contraseña desde «¿Olvidaste tu contraseña?».', code: 'PASSWORD_SHARED_IDENTITY' });
    }
    if (m.includes('PASSWORD_SELF_RESET_BY_ADMIN')) {
      throw new ForbiddenException({ message: 'No puedes restablecer tu propia contraseña: cámbiala desde tu perfil.', code: 'PASSWORD_SELF_RESET_BY_ADMIN' });
    }
    if (m.includes('PASSWORD_ISSUER_NOT_MEMBER')) throw new ForbiddenException('No perteneces a esta organización.');
    if (m.includes('PASSWORD_ALREADY_SET')) throw new ConflictException({ message: 'La persona ya eligió su contraseña.', code: 'PASSWORD_ALREADY_SET' });
    throw e;
  }
}
