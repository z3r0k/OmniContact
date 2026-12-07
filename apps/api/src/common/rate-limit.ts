import { CanActivate, ExecutionContext, HttpException, HttpStatus, Injectable, mixin, Type } from '@nestjs/common';
import { Request } from 'express';

/**
 * Limitador simple en memoria por IP + ruta (Blueprint §19.2 rate limiting).
 * Suficiente para una instancia; en despliegue con varias réplicas debe moverse a Redis.
 */
export function RateLimit(maxRequests: number, windowMs: number): Type<CanActivate> {
  @Injectable()
  class RateLimitGuard implements CanActivate {
    private readonly hits = new Map<string, number[]>();

    canActivate(context: ExecutionContext): boolean {
      if (process.env.DISABLE_RATE_LIMIT === 'true') return true;
      const req = context.switchToHttp().getRequest<Request>();
      const key = `${req.ip}:${req.route?.path ?? req.path}`;
      const now = Date.now();
      const recent = (this.hits.get(key) ?? []).filter((t) => now - t < windowMs);
      recent.push(now);
      this.hits.set(key, recent);
      if (this.hits.size > 10_000) this.hits.clear();
      if (recent.length > maxRequests) {
        throw new HttpException(
          'Demasiadas solicitudes. Espera un momento antes de intentarlo de nuevo.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      return true;
    }
  }
  return mixin(RateLimitGuard);
}
