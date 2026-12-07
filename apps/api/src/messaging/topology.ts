import type { Channel } from 'amqplib';
import { EXCHANGES, UNROUTED_EXCHANGE, UNROUTED_QUEUE } from './contracts';

/**
 * Topología RabbitMQ (Blueprint §16.3) — Fase 2.
 *
 *  - Un exchange `topic` durable por dominio. Todos tienen como exchange alterno
 *    `omnicontact.unrouted` (fanout → cola `unrouted.events`): un evento sin consumidor
 *    enlazado no se descarta en silencio. Esa cola tiene TTL de 7 días y tope de tamaño:
 *    el registro durable del evento es la Outbox (PUBLISHED), no la cola.
 *  - Por consumidor:
 *      <cola>             quorum, durable (cola de trabajo)
 *      <cola>.retry.<n>   durable; al vencer el TTL por mensaje devuelve el mensaje a <cola>
 *                         (dead-letter al exchange por defecto). Una cola por intento evita
 *                         que un mensaje con espera larga bloquee a uno con espera corta.
 *      <cola>.dlq         quorum, durable (cuarentena; el registro de negocio está en
 *                         integration.dead_letter_messages)
 */

export interface ConsumerBinding {
  exchange: string;
  pattern: string;
}

export interface ConsumerTopology {
  name: string;
  queue: string;
  bindings: ConsumerBinding[];
}

export const NOTIFICATIONS_CONSUMER: ConsumerTopology = {
  name: 'notifications-dispatcher',
  queue: 'notification.dispatch',
  bindings: [
    { exchange: EXCHANGES.CONVERSATION, pattern: 'conversation.assigned' },
    { exchange: EXCHANGES.CONVERSATION, pattern: 'conversation.transferred' },
    { exchange: EXCHANGES.CONVERSATION, pattern: 'case.#' },
    { exchange: EXCHANGES.CONVERSATION, pattern: 'workitem.#' },
    { exchange: EXCHANGES.AUDIT, pattern: 'security.alert.raised' },
    // Fase 5: revisión humana de QA y apelaciones
    { exchange: EXCHANGES.QA, pattern: 'qa.#' },
  ],
};

export const retryQueueName = (queue: string, attempt: number) => `${queue}.retry.${attempt}`;
export const dlqName = (queue: string) => `${queue}.dlq`;

export async function assertBaseTopology(ch: Channel): Promise<void> {
  await ch.assertExchange(UNROUTED_EXCHANGE, 'fanout', { durable: true });
  await ch.assertQueue(UNROUTED_QUEUE, {
    durable: true,
    arguments: { 'x-message-ttl': 7 * 24 * 3600 * 1000, 'x-max-length': 100_000, 'x-overflow': 'drop-head' },
  });
  await ch.bindQueue(UNROUTED_QUEUE, UNROUTED_EXCHANGE, '');
  for (const exchange of Object.values(EXCHANGES)) {
    await ch.assertExchange(exchange, 'topic', { durable: true, arguments: { 'alternate-exchange': UNROUTED_EXCHANGE } });
  }
}

export async function assertConsumerTopology(ch: Channel, topo: ConsumerTopology, maxAttempts: number): Promise<void> {
  await ch.assertQueue(topo.queue, { durable: true, arguments: { 'x-queue-type': 'quorum' } });
  for (const b of topo.bindings) await ch.bindQueue(topo.queue, b.exchange, b.pattern);
  for (let attempt = 1; attempt < maxAttempts; attempt++) {
    await ch.assertQueue(retryQueueName(topo.queue, attempt), {
      durable: true,
      arguments: { 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': topo.queue },
    });
  }
  await ch.assertQueue(dlqName(topo.queue), { durable: true, arguments: { 'x-queue-type': 'quorum' } });
}
