import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { Request, Response } from 'express';
import { DB_RETRY_AFTER_S, isDatabaseUnavailable } from '../../database/availability';

/** Códigos SQLSTATE cuyo mensaje es una regla de negocio redactada por nosotros y puede mostrarse al usuario. */
const BUSINESS_SQLSTATES = new Set(['42501', '22023', '55000', 'P0001']);

/** Rechazos del lector de cuerpos de Express (http-errors): llegan como Error corriente con su código 4xx. */
const BODY_ERRORS: Record<string, { status: number; title: string; detail: string }> = {
  'entity.too.large': { status: 413, title: 'PayloadTooLarge', detail: 'La petición supera el tamaño máximo permitido.' },
  'charset.unsupported': { status: 415, title: 'UnsupportedMediaType', detail: 'Juego de caracteres no admitido: usa UTF-8.' },
  'encoding.unsupported': { status: 415, title: 'UnsupportedMediaType', detail: 'Compresión de la petición no admitida.' },
  'request.size.invalid': { status: 400, title: 'BadRequest', detail: 'El tamaño de la petición no coincide con el declarado.' },
  'request.aborted': { status: 400, title: 'BadRequest', detail: 'La petición se interrumpió antes de completarse.' },
};

interface PgError {
  code?: string;
  message?: string;
  detail?: string;
  constraint?: string;
}

/**
 * Filtro global RFC 9457 (Problem Details) que traduce excepciones HTTP y
 * códigos de error de reglas de negocio PostgreSQL (RLS, SoD, máquina de
 * estados, guardrail IA, Legal Hold) a respuestas estructuradas y seguras.
 */
@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('GlobalExceptionFilter');

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request & { correlationId?: string }>();
    const correlationId = req.correlationId ?? (req.headers['x-correlation-id'] as string) ?? 'n/a';

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const payload = exception.getResponse();
      const detail =
        typeof payload === 'string'
          ? payload
          : (payload as { message?: string | string[] }).message ?? exception.message;
      // Código estable para que el cliente distinga casos (p. ej. MFA_REQUIRED, MFA_LOCKED)
      const code =
        typeof payload === 'object' && payload !== null && typeof (payload as { code?: unknown }).code === 'string'
          ? (payload as { code: string }).code
          : undefined;
      // Extensiones RFC 9457 explícitas (p. ej. identificador del rechazo de un archivo); nunca datos internos
      const extensions =
        typeof payload === 'object' && payload !== null && typeof (payload as { extensions?: unknown }).extensions === 'object'
          ? (payload as { extensions: Record<string, unknown> }).extensions
          : undefined;

      res.status(status).json({
        type: `https://omnicontact.dev/errors/http-${status}`,
        title: exception.name,
        status,
        ...(code ? { code } : {}),
        ...(extensions ? { extensions } : {}),
        detail: Array.isArray(detail) ? detail.join('; ') : detail,
        instance: req.url,
        correlationId,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const body = exception instanceof Error ? BODY_ERRORS[(exception as Error & { type?: string }).type ?? ''] : undefined;
    if (body) {
      res.status(body.status).json({
        type: `https://omnicontact.dev/errors/http-${body.status}`,
        title: body.title,
        status: body.status,
        detail: body.detail,
        instance: req.url,
        correlationId,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    // F13-15: base caída o inalcanzable → 503 con reintento sugerido, sin detalles internos.
    if (isDatabaseUnavailable(exception)) {
      this.logger.warn(`[${correlationId}] Base de datos no disponible: ${String((exception as PgError).code ?? 'sin código')}`);
      res.setHeader('Retry-After', String(DB_RETRY_AFTER_S));
      res.status(HttpStatus.SERVICE_UNAVAILABLE).json({
        type: 'https://omnicontact.dev/errors/service-unavailable',
        title: 'ServiceUnavailable',
        status: HttpStatus.SERVICE_UNAVAILABLE,
        code: 'DATABASE_UNAVAILABLE',
        detail: 'El servicio no está disponible en este momento. Intenta de nuevo en unos segundos.',
        instance: req.url,
        correlationId,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const pgErr = exception as PgError;
    if (pgErr?.code) {
      const mapped = this.mapPgError(pgErr);
      res.status(mapped.status).json({
        type: `https://omnicontact.dev/errors/pg-${pgErr.code}`,
        title: mapped.title,
        status: mapped.status,
        code: pgErr.code,
        // Solo se exponen mensajes de reglas de negocio; los errores técnicos se registran sin filtrarse al cliente.
        detail: BUSINESS_SQLSTATES.has(pgErr.code)
          ? (pgErr.message ?? 'Regla de negocio incumplida')
          : this.safeDbDetail(pgErr, correlationId),
        instance: req.url,
        correlationId,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    this.logger.error(
      `[${correlationId}] ${exception instanceof Error ? exception.stack ?? exception.message : String(exception)}`,
    );
    const message = 'Ocurrió un error interno. Comparte el código de correlación con soporte.';
    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      type: 'https://omnicontact.dev/errors/internal-error',
      title: 'InternalServerError',
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      detail: message,
      instance: req.url,
      correlationId,
      timestamp: new Date().toISOString(),
    });
  }

  private safeDbDetail(err: PgError, correlationId: string): string {
    this.logger.warn(`[${correlationId}] Error de BD ${err.code}: ${err.message}`);
    switch (err.code) {
      case '23505':
        return 'El registro ya existe (dato duplicado).';
      case '23503':
        return 'El registro hace referencia a un elemento inexistente o de otra organización.';
      case '23514':
        return 'Los datos enviados no cumplen las reglas de validación.';
      case '22P02':
        return 'Formato de dato inválido (revisa identificadores y valores).';
      case '22021':
      case '22P05':
        return 'El texto contiene caracteres no admitidos (por ejemplo, el carácter nulo).';
      case '22003':
        return 'Un número está fuera del rango permitido.';
      default:
        return 'No fue posible completar la operación en la base de datos.';
    }
  }

  private mapPgError(err: PgError): { status: number; title: string } {
    switch (err.code) {
      case '42501':
        return { status: HttpStatus.FORBIDDEN, title: 'PolicyOrPrivilegeViolation' };
      case '22023':
      case '22P02':
      case '22004':
        return { status: HttpStatus.UNPROCESSABLE_ENTITY, title: 'BusinessValidationError' };
      case '55000':
      case 'P0001':
      case '23505':
        return { status: HttpStatus.CONFLICT, title: 'BusinessRuleConflict' };
      case '23503':
      case '23514':
        return { status: HttpStatus.BAD_REQUEST, title: 'DataIntegrityError' };
      // Carácter nulo: 22021 en texto, 22P05 en JSON
      case '22021':
      case '22P05':
        return { status: HttpStatus.BAD_REQUEST, title: 'InvalidCharacter' };
      case '22003':
        return { status: HttpStatus.BAD_REQUEST, title: 'NumberOutOfRange' };
      default:
        return { status: HttpStatus.INTERNAL_SERVER_ERROR, title: 'DatabaseError' };
    }
  }
}
