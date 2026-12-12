import { BadRequestException, Body, Controller, Get, HttpStatus, Inject, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { Request, Response } from 'express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RateLimit } from '../common/rate-limit';
import { JwtAuthGuard } from './auth.guard';
import { AuthService, RequestMeta } from './auth.service';
import { PasswordService } from './password.service';
import { AllowMfaEnrollment, AuthUser, CurrentUser, RequireMfa } from './auth.types';

const loginSchema = z.object({
  email: z.string().email('Ingresa un correo electrónico válido'),
  password: z.string().min(1, 'La contraseña es requerida'),
  tenantSlug: z.string().min(2, 'Debes seleccionar una organización'),
});

const forgotSchema = z.object({ email: z.string().trim().email('Ingresa un correo electrónico válido').max(254) });
const setupSchema = z.object({
  token: z.string().trim().min(20, 'Falta el código del enlace').max(100),
  newPassword: z.string().min(1, 'Escribe la contraseña nueva').max(200),
});
const changeSchema = z.object({
  currentPassword: z.string().min(1, 'Escribe tu contraseña actual').max(200),
  newPassword: z.string().min(1, 'Escribe la contraseña nueva').max(200),
  mfaCode: z.string().trim().max(20).optional(),
});

const codeSchema = z.object({
  code: z.string().trim().min(6, 'Ingresa el código de verificación').max(20),
});

const verifySchema = codeSchema.extend({
  challengeToken: z.string().min(20, 'Falta el desafío de verificación'),
});

const revokeSchema = codeSchema.extend({
  reason: z.string().trim().min(10, 'Indica el motivo (mínimo 10 caracteres)').max(500),
});

function parse<S extends z.ZodTypeAny>(schema: S, body: unknown): z.infer<S> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
  return parsed.data;
}

function metaOf(req: Request & { correlationId?: string }): RequestMeta {
  return { ip: req.ip, userAgent: req.headers['user-agent'], correlationId: req.correlationId ?? null };
}

@ApiTags('Auth & Tenant')
@Controller('api/v1')
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly authService: AuthService,
    @Inject(PasswordService) private readonly passwords: PasswordService,
  ) {}

  @Post('auth/password/forgot')
  @UseGuards(RateLimit(5, 15 * 60_000))
  @ApiOperation({ summary: 'Pide un enlace para restablecer la contraseña. Responde 202 siempre, exista o no el correo' })
  forgotPassword(@Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    this.passwords.requestReset(parse(forgotSchema, body).email);
    res.status(HttpStatus.ACCEPTED);
    return { message: 'Si el correo pertenece a una cuenta activa, recibirás un enlace para elegir una contraseña nueva. Si no te llega en unos minutos o tu cuenta está inactiva, comunícate con el administrador.' };
  }

  @Post('auth/password/setup')
  // Los enlaces tienen 256 bits: el límite frena abusos, no adivinanzas
  @UseGuards(RateLimit(30, 15 * 60_000))
  @ApiOperation({ summary: 'Elige la contraseña con un enlace de un solo uso (alta o restablecimiento). Cierra todas las sesiones' })
  setPassword(@Body() body: unknown) {
    const data = parse(setupSchema, body);
    return this.passwords.setWithToken(data.token, data.newPassword);
  }

  @Post('auth/password/change')
  @UseGuards(JwtAuthGuard, RateLimit(5, 15 * 60_000))
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Cambia la propia contraseña (pide la actual y el segundo factor si está activo). Cierra todas las sesiones' })
  changePassword(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const data = parse(changeSchema, body);
    return this.passwords.changeOwn(user, data.currentPassword, data.newPassword, data.mfaCode);
  }

  @Get('auth/tenants')
  @ApiOperation({ summary: 'Lista los tenants activos disponibles para el selector de inicio de sesión' })
  getTenants(@Query('email') email?: string) {
    return this.authService.listTenants(email);
  }

  @Get('auth/demo-accounts')
  @ApiOperation({ summary: 'Lista cuentas de desarrollo multi-tenant disponibles para pruebas' })
  getDemoAccounts() {
    return this.authService.listDemoAccounts();
  }

  @Post('auth/session')
  @UseGuards(RateLimit(20, 60_000))
  @ApiOperation({
    summary: 'Primer paso de ingreso (contraseña). 201: sesión. 202: falta el segundo factor (desafío o enrolamiento obligatorio).',
  })
  async createSession(@Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const data = parse(loginSchema, body);
    const result = await this.authService.createSession(data.email, data.password, data.tenantSlug, metaOf(req));
    if (result.kind === 'SESSION') {
      return { accessToken: result.accessToken, expiresIn: result.expiresIn, user: result.user };
    }
    res.status(HttpStatus.ACCEPTED);
    if (result.kind === 'MFA_CHALLENGE') {
      return { mfaRequired: true, challengeToken: result.challengeToken, methods: result.methods, expiresIn: result.expiresIn };
    }
    return {
      mfaEnrollmentRequired: true,
      enrollmentToken: result.enrollmentToken,
      expiresIn: result.expiresIn,
      user: result.user,
    };
  }

  @Post('auth/mfa/verify')
  @UseGuards(RateLimit(20, 60_000))
  @ApiOperation({ summary: 'Segundo paso de ingreso: código TOTP o código de recuperación' })
  verifyMfa(@Body() body: unknown, @Req() req: Request) {
    const data = parse(verifySchema, body);
    return this.authService.verifyMfaChallenge(data.challengeToken, data.code, metaOf(req));
  }

  @Get('auth/mfa')
  @UseGuards(JwtAuthGuard)
  @AllowMfaEnrollment()
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Estado de la verificación en dos pasos del usuario actual' })
  mfaStatus(@CurrentUser() user: AuthUser) {
    return this.authService.mfaStatus(user);
  }

  @Post('auth/mfa/enrollment')
  @UseGuards(JwtAuthGuard, RateLimit(10, 60_000))
  @AllowMfaEnrollment()
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Inicia el enrolamiento TOTP: devuelve el secreto una única vez' })
  startEnrollment(@CurrentUser() user: AuthUser, @Req() req: Request) {
    return this.authService.startEnrollment(user, metaOf(req));
  }

  @Post('auth/mfa/enrollment/confirm')
  @UseGuards(JwtAuthGuard, RateLimit(20, 60_000))
  @AllowMfaEnrollment()
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Confirma el enrolamiento con un código; devuelve sesión verificada y códigos de recuperación' })
  confirmEnrollment(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: Request) {
    return this.authService.confirmEnrollment(user, parse(codeSchema, body).code, metaOf(req));
  }

  @Post('auth/mfa/recovery-codes')
  @UseGuards(JwtAuthGuard, RateLimit(10, 60_000))
  @RequireMfa()
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Regenera los códigos de recuperación (requiere código TOTP vigente)' })
  regenerateRecoveryCodes(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: Request) {
    return this.authService.regenerateRecoveryCodes(user, parse(codeSchema, body).code, metaOf(req));
  }

  @Post('auth/mfa/revoke')
  @UseGuards(JwtAuthGuard, RateLimit(10, 60_000))
  @RequireMfa()
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Retira el propio factor (requiere código y motivo); cierra todas las sesiones' })
  revokeOwnFactor(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: Request) {
    const data = parse(revokeSchema, body);
    return this.authService.revokeOwnFactor(user, data.code, data.reason, metaOf(req));
  }

  @Post('auth/logout')
  @UseGuards(JwtAuthGuard)
  @AllowMfaEnrollment()
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Cierra la sesión y revoca el token en el servidor (iam.sessions)' })
  logout(@CurrentUser() user: AuthUser) {
    return this.authService.logout(user);
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  @AllowMfaEnrollment()
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Retorna identidad, tenant activo, roles y permisos del usuario actual' })
  getMe(@CurrentUser() user: AuthUser) {
    return user;
  }

  @Get('tenant/settings')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Configuración, metadata y feature flags del tenant autenticado (RLS)' })
  getTenantSettings(@CurrentUser() user: AuthUser) {
    return this.authService.getTenantSettings(user);
  }
}
