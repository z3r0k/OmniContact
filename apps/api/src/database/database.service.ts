import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';

import { registerPoolGauges } from '../observability/metrics';
import { poolTimeouts } from './availability';
import { guardPool } from './pool-guard';
import { currentTraceparent } from '../observability/trace-context';

export interface TenantContext {
  tenantId: string;
  actorId?: string | null;
  correlationId?: string | null;
  /** Instantánea única para lecturas que deben ser consistentes entre sí (p. ej. conciliación de KPI). */
  repeatableRead?: boolean;
}

export interface SessionState {
  active: boolean;
  scope: 'FULL' | 'MFA_ENROLLMENT';
  mfaVerified: boolean;
}

@Injectable()
export class DatabaseService implements OnModuleDestroy {
  private readonly appPool: Pool;
  private readonly analyticsPool: Pool;
  private readonly auditorPool: Pool;
  /** Caché corta del estado de sesión para no consultar la BD en cada request. */
  private readonly sessionCache = new Map<string, { state: SessionState; until: number }>();

  constructor() {
    const host = process.env.POSTGRES_HOST ?? 'localhost';
    const port = Number(process.env.POSTGRES_PORT ?? 5432);
    const database = process.env.POSTGRES_DB ?? 'omnicontact';
    // Fase 12: las contraseñas de respaldo solo existen para desarrollo local; en producción se exigen.
    if (process.env.NODE_ENV === 'production') {
      for (const k of ['OMNICONTACT_APP_PASSWORD', 'OMNICONTACT_ANALYTICS_PASSWORD', 'OMNICONTACT_AUDITOR_PASSWORD']) {
        if (!process.env[k]) throw new Error(`${k} es obligatoria en producción (gestor de secretos)`);
      }
    }

    // Rol operativo (NOBYPASSRLS, statement_timeout=15s, append-only en audit)
    this.appPool = new Pool({
      host,
      port,
      database,
      user: process.env.OMNICONTACT_APP_USER ?? 'omnicontact_app_user',
      password: process.env.OMNICONTACT_APP_PASSWORD ?? '',
      max: 20,
      idleTimeoutMillis: 30000,
      ...poolTimeouts(), // F13-15
    });

    // Rol BI solo lectura (default_transaction_read_only=on, NOBYPASSRLS)
    this.analyticsPool = new Pool({
      host,
      port,
      database,
      user: process.env.OMNICONTACT_ANALYTICS_USER ?? 'omnicontact_analytics_user',
      password: process.env.OMNICONTACT_ANALYTICS_PASSWORD ?? '',
      max: 10,
      idleTimeoutMillis: 30000,
      ...poolTimeouts(), // F13-15
    });

    // Rol auditor solo lectura (default_transaction_read_only=on, NOBYPASSRLS)
    this.auditorPool = new Pool({
      host,
      port,
      database,
      user: process.env.OMNICONTACT_AUDITOR_USER ?? 'omnicontact_auditor_user',
      password: process.env.OMNICONTACT_AUDITOR_PASSWORD ?? '',
      max: 5,
      idleTimeoutMillis: 30000,
      ...poolTimeouts(), // F13-15
    });

    guardPool('app', this.appPool);
    guardPool('analytics', this.analyticsPool);
    guardPool('auditor', this.auditorPool);
    registerPoolGauges('app', this.appPool);
    registerPoolGauges('analytics', this.analyticsPool);
    registerPoolGauges('auditor', this.auditorPool);
  }

  /**
   * Ejecuta una transacción operativa protegida por RLS usando SET LOCAL
   * (patrón obligatorio PgBouncer transaction pooling - Blueprint §17.5).
   */
  async withTenantTx<T>(ctx: TenantContext, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.runScopedTx(this.appPool, ctx, fn);
  }

  /**
   * Ejecuta consultas analíticas read-only protegidas por RLS y security_invoker.
   */
  async withAnalyticsTx<T>(ctx: TenantContext, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.runScopedTx(this.analyticsPool, ctx, fn);
  }

  /**
   * Ejecuta consultas de auditoría y verificación de cadena SHA-256 en modo read-only.
   */
  async withAuditorTx<T>(ctx: TenantContext, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.runScopedTx(this.auditorPool, ctx, fn);
  }

  /**
   * Consultas previas al contexto de tenant (login, webhooks públicos).
   * Usa el rol de aplicación sin privilegios elevados: solo puede invocar las
   * funciones SECURITY DEFINER acotadas del script 20 (iam.auth_*, channel.resolve_webhook_account).
   * Ya no se usa el superusuario "postgres" desde la API (GAP-M02-002).
   */
  async authQuery<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<QueryResult<T>> {
    return this.appPool.query<T>(text, params);
  }

  /**
   * Estado de la sesión en el servidor (revocación, vencimiento, membresía, alcance y MFA).
   * Caché de 5 s por proceso; las revocaciones hechas por esta instancia la invalidan al instante.
   */
  async getSessionState(sessionId: string): Promise<SessionState> {
    const now = Date.now();
    const cached = this.sessionCache.get(sessionId);
    if (cached && cached.until > now) return cached.state;
    const res = await this.appPool.query<{ active: boolean; session_scope: string; mfa_verified: boolean }>(
      'SELECT * FROM iam.auth_session_state($1::uuid)',
      [sessionId],
    );
    const row = res.rows[0];
    const state: SessionState = row
      ? { active: Boolean(row.active), scope: row.session_scope === 'MFA_ENROLLMENT' ? 'MFA_ENROLLMENT' : 'FULL', mfaVerified: Boolean(row.mfa_verified) }
      : { active: false, scope: 'FULL', mfaVerified: false };
    this.sessionCache.set(sessionId, { state, until: now + 5_000 });
    if (this.sessionCache.size > 5_000) this.sessionCache.clear();
    return state;
  }

  async isSessionActive(sessionId: string): Promise<boolean> {
    return (await this.getSessionState(sessionId)).active;
  }

  async revokeSession(sessionId: string, reason: string): Promise<void> {
    await this.appPool.query('SELECT iam.auth_revoke_session($1::uuid, $2::text)', [sessionId, reason]);
    this.sessionCache.set(sessionId, {
      state: { active: false, scope: 'FULL', mfaVerified: false },
      until: Date.now() + 60_000,
    });
  }

  /** Invalida el caché tras revocaciones masivas (cambio de roles, permisos o membresía). */
  clearSessionCache(): void {
    this.sessionCache.clear();
  }

  /** Comprobación mínima para la salud pública. */
  async ping(): Promise<void> {
    await this.appPool.query('SELECT 1');
  }

  /** Detalle del servidor para el registro interno de arranque; no se expone por HTTP. */
  async describeServer(): Promise<{ version: string; extensions: string[]; database: string }> {
    const ver = await this.appPool.query<{ version: string; db: string }>(
      'SELECT version(), current_database() AS db',
    );
    const ext = await this.appPool.query<{ extname: string }>(
      `SELECT extname FROM pg_extension WHERE extname IN ('pgcrypto','pg_trgm','citext','vector','pg_stat_statements') ORDER BY extname`,
    );
    return {
      version: ver.rows[0]?.version ?? 'unknown',
      database: ver.rows[0]?.db ?? 'omnicontact',
      extensions: ext.rows.map((r) => r.extname),
    };
  }

  private async runScopedTx<T>(
    pool: Pool,
    ctx: TenantContext,
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query(ctx.repeatableRead ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN');
      // Fase 12: el traceparent viaja en la misma consulta; el trigger de la Outbox lo copia a cada evento.
      await client.query(
        "SELECT platform.set_tenant_context($1::uuid, $2::uuid, $3::text), set_config('app.traceparent', $4::text, true)",
        [ctx.tenantId, ctx.actorId ?? null, ctx.correlationId ?? null, currentTraceparent()],
      );
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([
      this.appPool.end(),
      this.analyticsPool.end(),
      this.auditorPool.end(),
    ]);
  }
}
