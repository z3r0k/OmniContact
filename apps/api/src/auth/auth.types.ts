import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import { Request } from 'express';

/** FULL: sesión normal. MFA_ENROLLMENT: solo sirve para enrolar el segundo factor. */
export type SessionScope = 'FULL' | 'MFA_ENROLLMENT';

export interface AuthUser {
  userId: string;
  tenantId: string;
  tenantSlug: string;
  tenantName: string;
  email: string;
  fullName: string;
  roles: string[];
  permissions: string[];
  timezone: string;
  /** El usuario tiene un factor MFA activo en esta organización. */
  mfaEnabled?: boolean;
  /** La sesión superó el segundo factor. */
  mfaVerified?: boolean;
  /** La política exige MFA para este usuario (rol privilegiado, permiso sensible o break-glass). */
  mfaRequired?: boolean;
  sessionScope?: SessionScope;
  /** Solicitudes de break-glass cuyo acceso está vigente en esta sesión. */
  breakGlassRequestIds?: string[];
  /** Identificador de sesión revocable (iam.sessions.id) */
  sessionId?: string;
  correlationId: string;
}

export interface AuthenticatedRequest extends Request {
  user: AuthUser;
  correlationId?: string;
}

export const ROLES_KEY = 'omnicontact_roles';
export const RequireRoles = (...roles: string[]) => SetMetadata(ROLES_KEY, roles);

/** Permite el acceso con una sesión de alcance MFA_ENROLLMENT (solo endpoints de enrolamiento). */
export const ALLOW_MFA_ENROLLMENT_KEY = 'omnicontact_allow_mfa_enrollment';
export const AllowMfaEnrollment = () => SetMetadata(ALLOW_MFA_ENROLLMENT_KEY, true);

/** Exige que la sesión haya superado MFA aunque el usuario no sea privilegiado. */
export const REQUIRE_MFA_KEY = 'omnicontact_require_mfa';
export const RequireMfa = () => SetMetadata(REQUIRE_MFA_KEY, true);

export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthUser => {
    const req = ctx.switchToHttp().getRequest<AuthenticatedRequest>();
    return req.user;
  },
);
