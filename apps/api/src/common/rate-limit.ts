import { CanActivate, ExecutionContext, HttpException, HttpStatus, Inject, Injectable, mixin, Type } from '@nestjs/common';
import { createHash } from 'crypto';
import { Request } from 'express';
import { DatabaseService } from '../database/database.service';
import { componentLogger } from '../messaging/log';

const log = componentLogger('rate-limit');

/**
 * Límite de solicitudes por IP + ruta (Blueprint §19.2).
 *
 * M26-004 — El contador vive en PostgreSQL (`platform.rate_limit_hit`, migración 45), compartido por todas las
 * instancias de la API: con dos o más réplicas, quien reparte intentos entre ellas no multiplica su cupo.
 * Ventana deslizante aproximada (ventana actual + la anterior ponderada). Solo se guarda una huella SHA-256 de
 * IP, ruta y límite; nunca la IP.
 *
 * Si la base no responde, se usa el contador en memoria de esta instancia: se sigue limitando, con el alcance
 * de antes. `RATE_LIMIT_STORE=memory` fuerza la memoria (solo fuera de producción; lo usa la suite general de
 * pruebas, donde cada archivo levanta su propia API).
 */
export function rateLimitStore(): 'database' | 'memory' {
  const v = (process.env.RATE_LIMIT_STORE ?? 'database').trim().toLowerCase();
  if (v !== 'database' && v !== 'memory') throw new Error('RATE_LIMIT_STORE debe ser «database» o «memory»');
  if (v === 'memory' && process.env.NODE_ENV === 'production') {
    throw new Error('RATE_LIMIT_STORE=memory no se admite en producción: con varias instancias el límite no se comparte');
  }
  return v;
}

export function rateLimitKey(ip: string | undefined, route: string, maxRequests: number, windowMs: number): string {
  return createHash('sha256').update(`${ip ?? 'sin-ip'}|${route}|${maxRequests}|${windowMs}`).digest('hex');
}

export function RateLimit(maxRequests: number, windowMs: number): Type<CanActivate> {
  @Injectable()
  class RateLimitGuard implements CanActivate {
    private readonly hits = new Map<string, number[]>();
    private readonly store = rateLimitStore();

    constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

    async canActivate(context: ExecutionContext): Promise<boolean> {
      if (process.env.DISABLE_RATE_LIMIT === 'true') return true;
      const req = context.switchToHttp().getRequest<Request>();
      const key = rateLimitKey(req.ip, req.route?.path ?? req.path, maxRequests, windowMs);
      const count = this.store === 'database' ? await this.shared(key) : this.local(key);
      if (count > maxRequests) {
        throw new HttpException(
          'Demasiadas solicitudes. Espera un momento antes de intentarlo de nuevo.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      return true;
    }

    private async shared(key: string): Promise<number> {
      try {
        const r = await this.db.authQuery<{ n: number }>('SELECT platform.rate_limit_hit($1, $2) AS n', [key, windowMs]);
        return Number(r.rows[0]?.n ?? 0);
      } catch (err) {
        log.log('warn', 'rate_limit.shared_unavailable', { code: String((err as { code?: unknown }).code ?? 'UNKNOWN').slice(0, 20) });
        return this.local(key);
      }
    }

    private local(key: string): number {
      const now = Date.now();
      const recent = (this.hits.get(key) ?? []).filter((t) => now - t < windowMs);
      recent.push(now);
      this.hits.set(key, recent);
      if (this.hits.size > 10_000) this.hits.clear();
      return recent.length;
    }
  }
  return mixin(RateLimitGuard);
}
