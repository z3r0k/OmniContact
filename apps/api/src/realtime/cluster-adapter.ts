import { INestApplicationContext, Logger } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/postgres-adapter';
import { Pool } from 'pg';
import type { Server, ServerOptions } from 'socket.io';
import { poolTimeouts } from '../database/availability';
import { guardPool } from '../database/pool-guard';

/**
 * F13-11 — Tiempo real con varias instancias de la API.
 *
 * Con el adaptador en memoria de Socket.IO, un evento emitido por una instancia solo llegaba a los escritorios
 * conectados a esa misma instancia. El adaptador oficial para PostgreSQL reparte los eventos entre instancias con
 * LISTEN/NOTIFY, sin infraestructura nueva. Los mensajes de más de 8 000 bytes pasan por la tabla
 * realtime.socket_io_attachments (migración 46), que el propio adaptador limpia cada 30 s.
 *
 * Con el adaptador, `fetchSockets()` devuelve también los sockets de las demás instancias, y su `emit` y
 * `disconnect` funcionan a distancia: las salas y las comprobaciones por principal de RealtimeGateway no cambian.
 * `REALTIME_ADAPTER=memory` conserva el comportamiento anterior (solo fuera de producción).
 *
 * Límite conocido: cada instancia descubre a las demás por latidos. El aviso inicial se pierde si la otra aún no
 * escucha, así que tras arrancar una instancia pasa hasta un latido (2 s) antes de que `fetchSockets()` la incluya;
 * en ese lapso un aviso dirigido a escritorios de la instancia nueva puede no llegar (el escritorio se resincroniza al
 * recargar su bandeja). Medido en el entorno desechable: con el latido por defecto de 5 s el lapso era de hasta 5 s.
 */
export const REALTIME_HEARTBEAT_MS = 2_000;
export function realtimeAdapterKind(): 'postgres' | 'memory' {
  const v = (process.env.REALTIME_ADAPTER ?? 'postgres').trim().toLowerCase();
  if (v !== 'postgres' && v !== 'memory') throw new Error('REALTIME_ADAPTER debe ser «postgres» o «memory»');
  if (v === 'memory' && process.env.NODE_ENV === 'production') {
    throw new Error('REALTIME_ADAPTER=memory no se admite en producción: con varias instancias los eventos no se comparten');
  }
  return v;
}

export class ClusterIoAdapter extends IoAdapter {
  private readonly logger2 = new Logger('ClusterIoAdapter');
  private readonly pool: Pool;
  private io?: Server;

  constructor(app: INestApplicationContext) {
    super(app);
    this.pool = new Pool({
      host: process.env.POSTGRES_HOST ?? 'localhost',
      port: Number(process.env.POSTGRES_PORT ?? 5432),
      database: process.env.POSTGRES_DB ?? 'omnicontact',
      user: process.env.OMNICONTACT_APP_USER ?? 'omnicontact_app_user',
      password: process.env.OMNICONTACT_APP_PASSWORD ?? '',
      max: 4, // una conexión fija para LISTEN y el resto para avisos y adjuntos
      idleTimeoutMillis: 30_000,
      application_name: 'omnicontact-realtime',
      ...poolTimeouts(),
    });
    guardPool('realtime', this.pool);
  }

  createIOServer(port: number | undefined, options?: ServerOptions): Server {
    const server = super.createIOServer(port, options) as Server;
    this.io = server;
    server.adapter(createAdapter(this.pool, {
      tableName: 'realtime.socket_io_attachments',
      channelPrefix: 'omnicontact.realtime',
      heartbeatInterval: REALTIME_HEARTBEAT_MS,
      heartbeatTimeout: REALTIME_HEARTBEAT_MS * 3,
      // Solo el código: el mensaje de pg podría incluir datos de la conexión
      errorHandler: (err: Error & { code?: string }) => this.logger2.warn(`Adaptador de tiempo real: ${String(err.code ?? err.name)}`),
    }));
    return server;
  }

  /**
   * La librería obtiene su conexión LISTEN en segundo plano al crear cada espacio de nombres. Si se cierra antes de
   * tenerla, no la libera y `pool.end()` espera para siempre (visto en la batería: una API creada y cerrada enseguida
   * dejó la prueba colgada 120 s). Por eso, ANTES de cerrar, se espera a que exista (máximo 3 s).
   *
   * La espera va en `close` y no en `dispose`: al cerrar, la librería devuelve la conexión y deja el campo vacío, así
   * que después del cierre «vacío» ya no significa «conectando» y la espera duraba siempre los 3 s (§22: el apagado
   * pasó de menos de 1 s a 3,3 s sin tráfico).
   */
  override async close(server: Parameters<IoAdapter['close']>[0]): Promise<void> {
    const connecting = () => [...((server as unknown as { _nsps?: Map<string, { adapter?: { client?: { client?: unknown } } }> })._nsps?.values() ?? [])]
      .some((n) => n.adapter?.client !== undefined && n.adapter.client.client === undefined);
    const deadline = Date.now() + 3_000;
    while (connecting() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    await super.close(server);
  }

  /** Cierra el pool del adaptador con tope de 3 s: el apagado no queda colgado si la base no responde. */
  async dispose(): Promise<void> {
    await super.dispose?.();
    const ended = await Promise.race([
      this.pool.end().then(() => true, () => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), 3_000).unref()),
    ]);
    if (!ended) this.logger2.warn('El pool del adaptador de tiempo real no cerró en 3 s; se continúa el apagado');
  }
}
