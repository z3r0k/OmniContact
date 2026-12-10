/**
 * Log estructurado (JSON por línea) para la mensajería. Solo identificadores, códigos y
 * conteos: nunca payloads, textos de clientes ni credenciales.
 */
import { logTraceFields } from '../observability/trace-context';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface MessagingLogger {
  log(level: LogLevel, event: string, fields?: Record<string, unknown>): void;
}

/** Logger JSON por componente (messaging, audit…). */
export function componentLogger(component: string): MessagingLogger {
  return {
    log(level, event, fields = {}) {
      if (level === 'debug' && process.env.MESSAGING_DEBUG !== 'true') return;
      const line = JSON.stringify({ ts: new Date().toISOString(), level, component, event, ...logTraceFields(), ...fields });
      if (level === 'error' || level === 'warn') console.error(line);
      else console.log(line);
    },
  };
}

export const consoleLogger: MessagingLogger = componentLogger('messaging');

/** Recorta y limpia mensajes de error antes de persistirlos (sin saltos ni datos largos). */
export function safeErrorMessage(err: unknown, max = 500): string {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return msg.replace(/\s+/g, ' ').replace(/amqps?:\/\/[^@\s]*@/g, 'amqp://***@').slice(0, max);
}
