/**
 * Fase 12 — arranque de OpenTelemetry (trazas + métricas) para la API y el worker.
 *
 * Debe importarse justo después de './load-env' y antes que cualquier otro módulo: las
 * instrumentaciones (http, express, nestjs, pg, amqplib) parchean los módulos al cargarlos.
 *
 * Activación: solo si OTEL_EXPORTER_OTLP_ENDPOINT está definido y OTEL_SDK_DISABLED !== 'true'.
 * Sin configuración, el SDK no arranca y la API de métricas/trazas queda en modo no-op.
 *
 * Privacidad (sin PII ni contenido completo):
 *  - Las consultas SQL se registran sin valores de parámetros (enhancedDatabaseReporting=false).
 *  - Las URL se registran sin query string (UrlRedactionProcessor) y sin cabeceras.
 *  - No se capturan cuerpos HTTP ni payloads AMQP.
 */
import { NodeSDK } from '@opentelemetry/sdk-node';
import { BatchSpanProcessor, ParentBasedSampler, TraceIdRatioBasedSampler } from '@opentelemetry/sdk-trace';
import type { Span, SpanProcessor, ReadableSpan } from '@opentelemetry/sdk-trace';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { ExpressInstrumentation } from '@opentelemetry/instrumentation-express';
import { NestInstrumentation } from '@opentelemetry/instrumentation-nestjs-core';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { AmqplibInstrumentation } from '@opentelemetry/instrumentation-amqplib';
import type { Context } from '@opentelemetry/api';

/** Atributos de URL que pueden llevar tokens o datos en la query string. */
const URL_ATTRIBUTES = ['url.full', 'http.url', 'http.target', 'url.query'];

/** Quita la query string y el fragmento de una URL o ruta. */
export function stripQuery(value: string): string {
  const cut = value.search(/[?#]/);
  return cut === -1 ? value : value.slice(0, cut);
}

/** Elimina query strings de los atributos de URL al iniciar el span (antes de exportarlo). */
export class UrlRedactionProcessor implements SpanProcessor {
  onStart(span: Span, _parent: Context): void {
    const attrs = (span as unknown as { attributes?: Record<string, unknown> }).attributes ?? {};
    for (const key of URL_ATTRIBUTES) {
      const v = attrs[key];
      if (typeof v !== 'string') continue;
      if (key === 'url.query') span.setAttribute(key, '[redactado]');
      else span.setAttribute(key, stripQuery(v));
    }
  }
  onEnd(_span: ReadableSpan): void {}
  forceFlush(): Promise<void> { return Promise.resolve(); }
  shutdown(): Promise<void> { return Promise.resolve(); }
}

const IGNORED_PATHS = [/^\/api\/v1\/health/, /^\/healthz/];

export function otelEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OTEL_SDK_DISABLED !== 'true' && !!env.OTEL_EXPORTER_OTLP_ENDPOINT;
}

let sdk: NodeSDK | null = null;

export function startTelemetry(env: NodeJS.ProcessEnv = process.env): boolean {
  if (sdk || !otelEnabled(env)) return false;
  const ratio = Number(env.OTEL_TRACES_SAMPLER_RATIO ?? '1');
  sdk = new NodeSDK({
    serviceName: env.OTEL_SERVICE_NAME ?? 'omnicontact-api',
    resource: resourceFromAttributes({
      'service.version': '2.0.0',
      'deployment.environment.name': env.DEPLOYMENT_ENVIRONMENT ?? env.NODE_ENV ?? 'development',
    }),
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 1) }),
    spanProcessors: [new UrlRedactionProcessor(), new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })],
    metricReaders: [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter(),
        exportIntervalMillis: Number(env.OTEL_METRIC_EXPORT_INTERVAL ?? 15000),
      }),
    ],
    instrumentations: [
      new HttpInstrumentation({
        ignoreIncomingRequestHook: (req) => IGNORED_PATHS.some((re) => re.test(req.url ?? '')),
        // Las llamadas salientes a proveedores (IA, canales) se trazan, pero sin cabeceras ni cuerpo.
      }),
      new ExpressInstrumentation(),
      new NestInstrumentation(),
      // requireParentSpan: los sondeos periódicos del worker no generan trazas raíz sin contexto.
      new PgInstrumentation({ enhancedDatabaseReporting: false, requireParentSpan: true }),
      new AmqplibInstrumentation(),
    ],
  });
  sdk.start();
  // Sin manejadores de señales aquí: reemplazarían la terminación por defecto del proceso.
  // La API y el worker llaman a shutdownTelemetry() en su propio apagado ordenado.
  return true;
}

export async function shutdownTelemetry(): Promise<void> {
  if (!sdk) return;
  const s = sdk;
  sdk = null;
  await s.shutdown().catch(() => undefined);
}

// Efecto al importar: arranca si está configurado.
startTelemetry();
