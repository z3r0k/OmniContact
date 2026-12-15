/**
 * F13-13 — Las conversaciones de la semilla de demostración (SEED_DEMO) y las sintéticas de desarrollo
 * (SYNTHETIC_DEV) no son operación real: no entran en la historia del pronóstico ni en el denominador de calidad.
 * OPERATIONAL y CASE_OUTBOUND (respuestas reales a casos) sí cuentan.
 */
export const NON_OPERATIONAL_ORIGINS = ['SEED_DEMO', 'SYNTHETIC_DEV'] as const;

/** Condición SQL para una conversación operativa, con el alias de la tabla `conversation.conversations`. */
export const isOperationalConversation = (alias: string) =>
  `${alias}.data_origin NOT IN (${NON_OPERATIONAL_ORIGINS.map((o) => `'${o}'`).join(', ')})`;
