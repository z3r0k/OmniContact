/**
 * Fase 12 — propagación del contexto de traza W3C a través de la Outbox.
 * La traza se corta naturalmente en la Outbox (escritura transaccional, publicación asíncrona);
 * se reanuda guardando el `traceparent` del span activo en la fila del evento y extrayéndolo al publicar.
 */
import { context, propagation, ROOT_CONTEXT, trace, SpanKind, SpanStatusCode } from '@opentelemetry/api';
import type { Context } from '@opentelemetry/api';

const TRACEPARENT_RE = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;

export function isValidTraceparent(v: unknown): v is string {
  return typeof v === 'string' && TRACEPARENT_RE.test(v) && !/^00-0{32}-/.test(v) && !/-0{16}-/.test(v);
}

/** traceparent W3C del span activo, o '' si no hay traza (para set_config). */
export function currentTraceparent(): string {
  const span = trace.getActiveSpan();
  if (!span) return '';
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return isValidTraceparent(carrier.traceparent) ? carrier.traceparent : '';
}

/** Contexto padre reconstruido desde un traceparent guardado (o la raíz si no es válido). */
export function contextFromTraceparent(traceparent: string | null | undefined): Context {
  if (!isValidTraceparent(traceparent)) return ROOT_CONTEXT;
  return propagation.extract(ROOT_CONTEXT, { traceparent });
}

/** Ejecuta `fn` dentro de un span hijo del traceparent dado (no-op si el SDK está apagado). */
export async function inSpanFrom<T>(
  traceparent: string | null | undefined,
  name: string,
  attributes: Record<string, string | number | boolean>,
  fn: () => Promise<T>,
): Promise<T> {
  const tracer = trace.getTracer('omnicontact');
  return tracer.startActiveSpan(name, { kind: SpanKind.INTERNAL, attributes }, contextFromTraceparent(traceparent), async (span) => {
    try {
      return await fn();
    } catch (err) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.name : 'Error' });
      throw err;
    } finally {
      span.end();
    }
  });
}

/** Identificadores de la traza activa para los logs JSON (vacío si no hay traza). */
export function logTraceFields(): { traceId?: string; spanId?: string } {
  const sc = trace.getActiveSpan()?.spanContext();
  if (!sc || !trace.isSpanContextValid(sc)) return {};
  return { traceId: sc.traceId, spanId: sc.spanId };
}
