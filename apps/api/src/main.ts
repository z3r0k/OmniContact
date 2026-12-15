import './load-env';
// Fase 12: OpenTelemetry antes que cualquier otro módulo (las instrumentaciones parchean al cargar)
import { shutdownTelemetry } from './observability/otel';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { randomUUID } from 'crypto';
import { context, trace } from '@opentelemetry/api';
import { getRPCMetadata } from '@opentelemetry/core';
import { NextFunction, Request, Response } from 'express';
import { AppModule } from './app.module';
import { GlobalExceptionFilter } from './common/filters/http-exception.filter';
import { apiDocsEnabled, httpCors, JSON_BODY_LIMIT, parseTrustProxy } from './common/http-edge';
import { CorrelationInterceptor } from './common/interceptors/correlation.interceptor';
import { DatabaseService } from './database/database.service';
import { ClusterIoAdapter, realtimeAdapterKind } from './realtime/cluster-adapter';


export async function createConfiguredApp() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: ['error', 'warn', 'log'],
    rawBody: true, // necesario para verificar la firma HMAC de los webhooks
  });

  app.use(helmet({ contentSecurityPolicy: false }));
  // Lista explícita de orígenes para la aplicación; el widget de chat web se autoriza por cuenta de canal
  app.enableCors(httpCors);

  app.getHttpAdapter().getInstance().set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY));
  // Correlation ID como middleware: se asigna ANTES de los guards de autenticación,
  // de modo que la auditoría y los errores de requests autenticados conserven la trazabilidad (M26).
  app.use((req: Request & { correlationId?: string }, res: Response, next: NextFunction) => {
    const incoming = req.headers['x-correlation-id'];
    const id = typeof incoming === 'string' && /^[\w.:-]{8,100}$/.test(incoming.trim()) ? incoming.trim() : randomUUID();
    req.correlationId = id;
    res.setHeader('x-correlation-id', id);
    // Fase 12: el correlation ID (validado arriba: [\w.:-]{8,100}) une logs, auditoría y trazas.
    // Se marca el span HTTP raíz (metadatos RPC de la instrumentación http), no el del middleware.
    (getRPCMetadata(context.active())?.span ?? trace.getActiveSpan())?.setAttribute('omnicontact.correlation_id', id);
    next();
  });

  // Después del correlation ID, para que un cuerpo rechazado también lo lleve
  app.useBodyParser('json', { limit: JSON_BODY_LIMIT });

  // F13-11: eventos de tiempo real compartidos entre instancias (PostgreSQL LISTEN/NOTIFY)
  if (realtimeAdapterKind() === 'postgres') app.useWebSocketAdapter(new ClusterIoAdapter(app));

  app.useGlobalFilters(new GlobalExceptionFilter());
  app.useGlobalInterceptors(new CorrelationInterceptor());

  if (!apiDocsEnabled()) return app;
  const swaggerConfig = new DocumentBuilder()
    .setTitle('OmniContact AI Contact Center API')
    .setDescription(
      'API REST Empresarial v2.0 — Modular Monolith NestJS conectado a PostgreSQL 18 + pgvector con aislamiento RLS estricto',
    )
    .setVersion('2.0.0')
    .addBearerAuth()
    .build();

  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('api/docs', app, document);

  return app;
}

async function bootstrap() {
  const app = await createConfiguredApp();
  const port = Number(process.env.API_PORT ?? 3001);
  await app.listen(port);
  console.log(`OmniContact API lista en http://localhost:${port}${apiDocsEnabled() ? ` (Swagger: http://localhost:${port}/api/docs)` : ''}`);
  // La versión y las extensiones solo se registran aquí: la salud pública no las revela (F13-12)
  void app.get(DatabaseService).describeServer().then(
    (d) => console.log(JSON.stringify({ ts: new Date().toISOString(), level: 'info', component: 'api', event: 'api.database', ...d })),
    () => console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'error', component: 'api', event: 'api.database_unavailable' })),
  );
  // Fase 12: apagado ordenado (despliegue rolling / docker stop): deja de aceptar peticiones,
  // cierra pools y conexiones, vacía la telemetría y termina con código 0.
  let stopping = false;
  const shutdown = async (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    console.log(JSON.stringify({ ts: new Date().toISOString(), level: 'info', component: 'api', event: 'api.shutdown', signal }));
    const force = setTimeout(() => process.exit(1), 15_000);
    force.unref();
    await app.close().catch(() => undefined);
    await shutdownTelemetry();
    process.exit(0);
  };
  process.once('SIGTERM', (s) => void shutdown(s));
  process.once('SIGINT', (s) => void shutdown(s));
}

if (require.main === module) {
  bootstrap().catch((err) => {
    console.error('Error fatal iniciando OmniContact API:', err);
    process.exit(1);
  });
}
