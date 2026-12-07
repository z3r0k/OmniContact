import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import jwt from 'jsonwebtoken';
import { DatabaseService } from '../database/database.service';
import {
  ALLOW_MFA_ENROLLMENT_KEY,
  AuthenticatedRequest,
  AuthUser,
  REQUIRE_MFA_KEY,
  ROLES_KEY,
} from './auth.types';
import { PERMISSIONS_KEY } from './permissions';

const DEV_FALLBACK_SECRET = 'omnicontact-dev-jwt-secret-change-in-prod';

function resolveJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (secret && secret.length >= 32) return secret;
  if (process.env.NODE_ENV === 'production') {
    // Blueprint §19.2: secretos fuera del repositorio. Nunca arrancar en producción con el secreto de desarrollo.
    throw new Error('JWT_SECRET (>= 32 caracteres) es obligatorio en producción');
  }
  return secret ?? DEV_FALLBACK_SECRET;
}

export const JWT_SECRET = resolveJwtSecret();
export const JWT_TTL_SECONDS = Number(process.env.JWT_TTL_SECONDS ?? 8 * 3600);
/** Vida de la sesión restringida para enrolar MFA. */
export const MFA_ENROLLMENT_TTL_SECONDS = 15 * 60;

export type VerifiedToken = Omit<AuthUser, 'correlationId'> & { exp?: number };

/**
 * Verifica firma y vigencia del token y lo contrasta con el estado de la sesión
 * en el servidor (revocación, membresía, alcance y MFA). Lanza 401 si no es válido.
 */
export async function verifyAccessToken(token: string, db: DatabaseService): Promise<VerifiedToken> {
  let decoded: VerifiedToken & { sid?: string; iat?: number };
  try {
    decoded = jwt.verify(token, JWT_SECRET) as typeof decoded;
  } catch {
    throw new UnauthorizedException('Tu sesión no es válida o expiró. Inicia sesión de nuevo.');
  }
  // Los tokens con audiencia (p. ej. el desafío MFA) nunca son tokens de acceso.
  if ((decoded as { aud?: unknown }).aud !== undefined) {
    throw new UnauthorizedException('Tu sesión no es válida. Inicia sesión de nuevo.');
  }
  const sessionId = decoded.sid ?? decoded.sessionId;
  if (!sessionId) {
    throw new UnauthorizedException('Tu sesión fue cerrada o revocada. Inicia sesión de nuevo.');
  }
  const state = await db.getSessionState(sessionId);
  if (!state.active) {
    throw new UnauthorizedException('Tu sesión fue cerrada o revocada. Inicia sesión de nuevo.');
  }
  // El token debe coincidir con lo registrado en el servidor: un token no puede
  // "ascender" de alcance ni declarar un MFA que la sesión no superó.
  const tokenScope = decoded.sessionScope ?? 'FULL';
  if (tokenScope !== state.scope || (decoded.mfaVerified === true && !state.mfaVerified)) {
    throw new UnauthorizedException('Tu sesión no es válida. Inicia sesión de nuevo.');
  }
  return { ...decoded, sessionId, sessionScope: state.scope, mfaVerified: state.mfaVerified };
}

@Injectable()
export class JwtAuthGuard implements CanActivate {
  private readonly logger = new Logger('JwtAuthGuard');

  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(DatabaseService) private readonly db: DatabaseService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException('Se requiere iniciar sesión (token Bearer)');
    }

    const decoded = await verifyAccessToken(authHeader.slice(7).trim(), this.db);
    req.user = { ...decoded, correlationId: req.correlationId ?? 'n/a' };

    const handlers = [context.getHandler(), context.getClass()];

    // Sesión restringida: solo los endpoints de enrolamiento MFA (GAP-M02-006)
    const allowEnrollment = this.reflector.getAllAndOverride<boolean>(ALLOW_MFA_ENROLLMENT_KEY, handlers) === true;
    if (req.user.sessionScope === 'MFA_ENROLLMENT' && !allowEnrollment) {
      throw new ForbiddenException({
        message: 'Debes configurar la verificación en dos pasos antes de continuar.',
        code: 'MFA_ENROLLMENT_REQUIRED',
      });
    }

    // Defensa en profundidad: una cuenta privilegiada nunca opera sin MFA verificado
    if (req.user.sessionScope === 'FULL' && req.user.mfaRequired && !req.user.mfaVerified) {
      throw new ForbiddenException({ message: 'Esta cuenta requiere verificación en dos pasos.', code: 'MFA_REQUIRED' });
    }
    const requireMfa = this.reflector.getAllAndOverride<boolean>(REQUIRE_MFA_KEY, handlers) === true;
    if (requireMfa && !req.user.mfaVerified) {
      throw new ForbiddenException({
        message: 'Esta acción requiere una sesión verificada en dos pasos.',
        code: 'MFA_REQUIRED',
      });
    }

    // Roles explícitos (usado por la administración de identidades)
    const requiredRoles = this.reflector.getAllAndOverride<string[]>(ROLES_KEY, handlers);
    if (requiredRoles && requiredRoles.length > 0) {
      const hasRole = requiredRoles.some((role) => req.user.roles.includes(role));
      if (!hasRole) {
        throw new ForbiddenException(`Acceso denegado: requiere alguno de los roles [${requiredRoles.join(', ')}]`);
      }
    }

    // Capacidades RBAC (Blueprint §3.2): basta una de las listadas
    const requiredPerms = this.reflector.getAllAndOverride<string[]>(PERMISSIONS_KEY, handlers);
    if (requiredPerms && requiredPerms.length > 0) {
      const ok = requiredPerms.some((p) => req.user.permissions.includes(p));
      if (!ok) {
        throw new ForbiddenException(
          `No tienes permiso para esta acción (requiere: ${requiredPerms.join(' o ')})`,
        );
      }
    }

    // Break-glass: cada acción queda registrada antes de ejecutarse. Si no se
    // puede auditar, la acción se rechaza (el acceso de emergencia no elude auditoría).
    if (req.user.breakGlassRequestIds && req.user.breakGlassRequestIds.length > 0) {
      await this.auditBreakGlassAction(req);
    }

    return true;
  }

  private async auditBreakGlassAction(req: AuthenticatedRequest): Promise<void> {
    const user = req.user;
    const route = (req.route?.path as string | undefined) ?? req.path;
    try {
      await this.db.withTenantTx(
        { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
        (client) =>
          client.query(
            `INSERT INTO audit.audit_events (
               tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason,
               ip_address, correlation_id, data_classification
             ) VALUES ($1, 'USER', $2, 'BREAK_GLASS_ACTION', 'http.route', $3, $4::jsonb,
                       'Acción ejecutada bajo acceso de emergencia', NULLIF($5, '')::inet, $6, 'RESTRICTED')`,
            [
              user.tenantId,
              user.userId,
              `${req.method} ${route}`,
              JSON.stringify({ breakGlassRequestIds: user.breakGlassRequestIds, sessionId: user.sessionId }),
              req.ip ?? '',
              user.correlationId,
            ],
          ),
      );
    } catch (err) {
      this.logger.error(`[${user.correlationId}] No se pudo auditar una acción break-glass: ${(err as Error).message}`);
      throw new ForbiddenException('No fue posible registrar la acción de emergencia; se bloqueó por seguridad.');
    }
  }
}
