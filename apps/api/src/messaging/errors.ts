import { BrokerUnavailableError } from './broker';
import { ContractError } from './contracts';
import { HandlerTimeoutError } from './worker-db';

/** El manejador declara que el mensaje nunca podrá procesarse (no se reintenta). */
export class PermanentHandlerError extends Error {
  constructor(message: string, readonly code = 'PERMANENT_HANDLER_ERROR') {
    super(message);
    this.name = 'PermanentHandlerError';
  }
}

export type ErrorClass = 'TRANSIENT' | 'POISON';

export interface ClassifiedError {
  errorClass: ErrorClass;
  code: string;
}

// Clases SQLSTATE transitorias: conexión, recursos, operador/serialización/bloqueo/cancelación
const TRANSIENT_SQLSTATES = new Set(['40001', '40P01', '55P03', '57014', '57P01', '57P02', '57P03', '58000', '58030']);

/**
 * Distingue error transitorio (se reintenta con backoff) de mensaje venenoso (DLQ inmediata).
 * Ante la duda se considera transitorio: se reintenta hasta el máximo y luego va a DLQ
 * como RETRIES_EXHAUSTED, sin perderse.
 */
export function classifyError(err: unknown): ClassifiedError {
  if (err instanceof ContractError) return { errorClass: 'POISON', code: err.code };
  if (err instanceof PermanentHandlerError) return { errorClass: 'POISON', code: err.code };
  if (err instanceof SyntaxError) return { errorClass: 'POISON', code: 'INVALID_JSON' };
  if (err instanceof HandlerTimeoutError) return { errorClass: 'TRANSIENT', code: 'HANDLER_TIMEOUT' };
  if (err instanceof BrokerUnavailableError) return { errorClass: 'TRANSIENT', code: 'BROKER_UNAVAILABLE' };
  const sqlstate = (err as { code?: unknown })?.code;
  if (typeof sqlstate === 'string' && /^[0-9A-Z]{5}$/.test(sqlstate)) {
    if (sqlstate.startsWith('08') || sqlstate.startsWith('53') || TRANSIENT_SQLSTATES.has(sqlstate)) {
      return { errorClass: 'TRANSIENT', code: `SQLSTATE_${sqlstate}` };
    }
    // Datos inválidos, integridad o errores de programa: reintentar no lo arregla.
    if (sqlstate.startsWith('22') || sqlstate.startsWith('23') || sqlstate.startsWith('42')) {
      return { errorClass: 'POISON', code: `SQLSTATE_${sqlstate}` };
    }
    return { errorClass: 'TRANSIENT', code: `SQLSTATE_${sqlstate}` };
  }
  if (typeof sqlstate === 'string') return { errorClass: 'TRANSIENT', code: sqlstate.slice(0, 40) }; // ECONNREFUSED, ETIMEDOUT…
  return { errorClass: 'TRANSIENT', code: 'UNCLASSIFIED' };
}
