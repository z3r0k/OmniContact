import './load-env';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { randomUUID } from 'crypto';
import { NextFunction, Request, Response } from 'express';
import { AppModule } from './app.module';
import { GlobalExceptionFilter } from './common/filters/http-exception.filter';
import { CorrelationInterceptor } from './common/interceptors/correlation.interceptor';


export async function createConfiguredApp() {
  const app = await NestFactory.create(AppModule, {
    logger: ['error', 'warn', 'log'],
    rawBody: true, // necesario para verificar la firma HMAC de los webhooks
  });

  app.use(helmet({ contentSecurityPolicy: false }));
  app.enableCors({
    // Nunca '*' con credenciales: lista explícita de orígenes (Blueprint §19.2 CORS)
    origin: (process.env.CORS_ORIGIN ?? 'http://localhost:5173,http://localhost:4173').split(','),
    credentials: true,
    exposedHeaders: ['x-correlation-id'],
  });

  app.getHttpAdapter().getInstance().set('trust proxy', process.env.TRUST_PROXY === 'true');
  // Correlation ID como middleware: se asigna ANTES de los guards de autenticación,
  // de modo que la auditoría y los errores de requests autenticados conserven la trazabilidad (M26).
  app.use((req: Request & { correlationId?: string }, res: Response, next: NextFunction) => {
    const incoming = req.headers['x-correlation-id'];
    const id = typeof incoming === 'string' && /^[\w.:-]{8,100}$/.test(incoming.trim()) ? incoming.trim() : randomUUID();
    req.correlationId = id;
    res.setHeader('x-correlation-id', id);
    next();
  });

  app.useGlobalFilters(new GlobalExceptionFilter());
  app.useGlobalInterceptors(new CorrelationInterceptor());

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
  console.log(`OmniContact API lista en http://localhost:${port} (Swagger: http://localhost:${port}/api/docs)`);
}

if (require.main === module) {
  bootstrap().catch((err) => {
    console.error('Error fatal iniciando OmniContact API:', err);
    process.exit(1);
  });
}
