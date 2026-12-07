import { PoolClient } from 'pg';
import { EVENT_CONTRACTS, EventPayload, EventType } from './contracts';

export interface EnqueueOptions {
  /** Idempotencia del productor: el mismo dedupeKey no genera un segundo evento. */
  dedupeKey?: string;
  /** Evento o comando que causó este evento (Blueprint §16.1). */
  causationId?: string | null;
  producer?: string;
}

/**
 * Escribe un evento de dominio en la Outbox DENTRO de la transacción del cambio de negocio
 * (Blueprint §15.5). Si la transacción se revierte, el evento tampoco existe.
 * El tenant debe coincidir con el contexto RLS de la transacción (lo verifica la función SQL).
 * El payload se valida contra el contrato antes de escribirse.
 *
 * @returns id del evento, o null si el dedupeKey ya existía.
 */
export async function enqueueDomainEvent<T extends EventType>(
  client: PoolClient,
  tenantId: string,
  eventType: T,
  aggregateId: string,
  payload: EventPayload<T>,
  options: EnqueueOptions = {},
): Promise<string | null> {
  const contract = EVENT_CONTRACTS[eventType];
  const parsed = contract.payload.parse(payload);
  const res = await client.query<{ id: string | null }>(
    `SELECT integration.enqueue_domain_event(
       $1::uuid, $2, $3, $4, $5, $6, $7::uuid, $8::jsonb, $9, $10::platform.data_classification, $11, $12
     ) AS id`,
    [
      tenantId,
      contract.exchange,
      contract.routingKey,
      eventType,
      contract.schemaVersion,
      contract.aggregateType,
      aggregateId,
      JSON.stringify(parsed),
      options.causationId ?? null,
      contract.classification,
      options.dedupeKey ?? null,
      options.producer ?? 'omnicontact-api',
    ],
  );
  return res.rows[0]?.id ?? null;
}
