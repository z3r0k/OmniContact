/**
 * Catálogo de KPI propuestos (Fase 11, Blueprint §12).
 *
 * Son PROPUESTAS de definición: fórmula, numerador/denominador, inclusiones, ventana,
 * zona horaria, fuente y latencia. No contienen metas. Un KPI solo se registra en el
 * diccionario del tenant cuando alguien lo propone declarando el owner (y los parámetros
 * de negocio si los requiere) y otra persona lo aprueba (cuatro ojos).
 *
 * Los parámetros de negocio (ventana de recontacto, umbral de abandono) NO tienen
 * valor por defecto: sin una versión APROBADA con parámetros, el KPI es NO_DISPONIBLE.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';

export const KPI_ENGINE_VERSION = 'KPI_ENGINE@1.0.0';

export type KpiDomain = 'OPERATIONAL' | 'HUMAN' | 'AI' | 'PROCESS';
export type KpiUnit = 'COUNT' | 'RATIO' | 'SECONDS' | 'MILLISECONDS' | 'USD';

export interface KpiCatalogEntry {
  code: string;
  domain: KpiDomain;
  name: string;
  objective: string;
  unit: KpiUnit;
  formula: string;
  numerator: string;
  denominator: string;
  inclusions: string;
  exclusions: string;
  observationWindow: string;
  timezonePolicy: string;
  granularity: string;
  source: string;
  latency: string;
  dimensions: string[];
  missingDataPolicy: string;
  /** Parámetros de negocio obligatorios (sin valor por defecto). */
  parameters?: z.ZodTypeAny;
  /** Si el KPI no tiene fuente operativa, se explica aquí y siempre es NO_DISPONIBLE. */
  unavailableSource?: string;
}

const TZ_WINDOW = 'Fecha local del tenant (o la zona indicada en la consulta). La ventana [desde 00:00, hasta+1 00:00) se convierte a UTC en PostgreSQL.';
const BY_START = 'Conversaciones cuya hora de inicio (started_at) cae en la ventana';
const OPERATIONAL_ONLY = 'Solo data_origin = OPERATIONAL. Se excluyen SEED_DEMO y SYNTHETIC_DEV.';
const CONV_DIMS = ['tenant', 'fecha', 'canal', 'cola', 'agente', 'complejidad'];
const AI_DIMS = ['tenant', 'fecha', 'canal', 'ai_agent', 'modelo'];
const ONLINE = 'En línea: se calcula al consultar sobre las tablas transaccionales (latencia de segundos).';
const NULL_POLICY = 'Denominador 0 → NO_DISPONIBLE (nunca 0). Se informan los casos excluidos por datos faltantes.';
const CONV_SRC = 'conversation.conversations';

const windowHours = z.object({ recontactWindowHours: z.number().int().min(1).max(24 * 90) }).strict();

export const KPI_CATALOG: KpiCatalogEntry[] = [
  // ----------------------------- Operativos ---------------------------------
  {
    code: 'OPS_RECEIVED', domain: 'OPERATIONAL', name: 'Conversaciones recibidas', unit: 'COUNT',
    objective: 'Medir la demanda total que llega por los canales.',
    formula: 'count(conversaciones)', numerator: 'Conversaciones iniciadas en la ventana', denominator: 'No aplica (conteo)',
    inclusions: `${BY_START}, cualquier estado y canal.`, exclusions: OPERATIONAL_ONLY,
    observationWindow: 'Rango de fechas de la consulta (máx. 366 días).', timezonePolicy: TZ_WINDOW, granularity: 'Total, día, canal, cola',
    source: CONV_SRC, latency: ONLINE, dimensions: CONV_DIMS, missingDataPolicy: 'Conteo: 0 es un valor real cuando no hubo conversaciones.',
  },
  {
    code: 'OPS_OFFERED', domain: 'OPERATIONAL', name: 'Ofrecidas a atención humana', unit: 'COUNT',
    objective: 'Medir cuántas conversaciones requirieron un asesor.',
    formula: 'count(conversaciones con queued_at o assigned_at)', numerator: 'Conversaciones que entraron a cola humana o fueron asignadas', denominator: 'No aplica (conteo)',
    inclusions: BY_START, exclusions: OPERATIONAL_ONLY, observationWindow: 'Rango de la consulta.', timezonePolicy: TZ_WINDOW,
    granularity: 'Total, día, canal, cola', source: CONV_SRC, latency: ONLINE, dimensions: CONV_DIMS, missingDataPolicy: 'Conteo.',
  },
  {
    code: 'OPS_HANDLED', domain: 'OPERATIONAL', name: 'Atendidas por asesor', unit: 'COUNT',
    objective: 'Medir las conversaciones que un asesor tomó.',
    formula: 'count(conversaciones con assigned_at)', numerator: 'Conversaciones con asignación a asesor', denominator: 'No aplica (conteo)',
    inclusions: BY_START, exclusions: OPERATIONAL_ONLY, observationWindow: 'Rango de la consulta.', timezonePolicy: TZ_WINDOW,
    granularity: 'Total, día, canal, cola, agente', source: CONV_SRC, latency: ONLINE, dimensions: CONV_DIMS, missingDataPolicy: 'Conteo.',
  },
  {
    code: 'OPS_RESOLVED', domain: 'OPERATIONAL', name: 'Resueltas', unit: 'COUNT',
    objective: 'Medir las conversaciones cerradas con resolución.',
    formula: 'count(conversaciones con resolved_at)', numerator: 'Conversaciones con resolved_at', denominator: 'No aplica (conteo)',
    inclusions: BY_START, exclusions: OPERATIONAL_ONLY, observationWindow: 'Rango de la consulta.', timezonePolicy: TZ_WINDOW,
    granularity: 'Total, día, canal, cola, agente', source: CONV_SRC, latency: ONLINE, dimensions: CONV_DIMS, missingDataPolicy: 'Conteo.',
  },
  {
    code: 'OPS_SERVICE_LEVEL', domain: 'OPERATIONAL', name: 'Nivel de servicio', unit: 'RATIO',
    objective: 'Medir la proporción de conversaciones asignadas dentro del umbral declarado.',
    formula: 'asignadas con (assigned_at − queued_at) ≤ umbral / conversaciones en cola con desenlace y objetivo declarado',
    numerator: 'Conversaciones en cola asignadas dentro del umbral vigente al encolarse',
    denominator: 'Conversaciones en cola con desenlace (asignadas o terminadas sin asignación) y con objetivo declarado',
    inclusions: `${BY_START}. Umbral: wfm.service_level_targets de la cola (si existe) o del canal, el vigente en queued_at.`,
    exclusions: `${OPERATIONAL_ONLY} Conversaciones aún en cola (sin desenlace) y sin objetivo declarado (se informan aparte).`,
    observationWindow: 'Rango de la consulta.', timezonePolicy: TZ_WINDOW, granularity: 'Total, día, canal, cola',
    source: `${CONV_SRC} + wfm.service_level_targets`, latency: ONLINE, dimensions: CONV_DIMS.filter((d) => d !== 'agente'),
    missingDataPolicy: `${NULL_POLICY} Sin objetivo declarado → NO_DISPONIBLE (SIN_OBJETIVO_DECLARADO).`,
  },
  {
    code: 'OPS_ASA_SEC', domain: 'OPERATIONAL', name: 'Tiempo medio hasta asignación (ASA)', unit: 'SECONDS',
    objective: 'Medir la espera en cola hasta que un asesor toma la conversación.',
    formula: 'Σ(assigned_at − queued_at) / n', numerator: 'Suma de esperas en segundos', denominator: 'Conversaciones con queued_at y assigned_at ≥ queued_at',
    inclusions: BY_START, exclusions: `${OPERATIONAL_ONLY} Conversaciones asignadas sin pasar por cola.`, observationWindow: 'Rango de la consulta.',
    timezonePolicy: TZ_WINDOW, granularity: 'Total, día, canal, cola', source: CONV_SRC, latency: ONLINE, dimensions: CONV_DIMS.filter((d) => d !== 'agente'),
    missingDataPolicy: NULL_POLICY,
  },
  {
    code: 'OPS_AHT_SEC', domain: 'OPERATIONAL', name: 'Tiempo medio de atención (AHT)', unit: 'SECONDS',
    objective: 'Medir el tiempo de asesor por conversación atendida.',
    formula: '(Σ duración de asignaciones con ciclo de vida + Σ ACW medido) / conversaciones atendidas con todas sus asignaciones cerradas',
    numerator: 'Segundos de asignación (assigned_at→released_at) más ACW medido por el servidor',
    denominator: 'Conversaciones atendidas cuyas asignaciones tienen ciclo de vida y están todas cerradas',
    inclusions: `${BY_START}. Asignaciones con lifecycle_tracked = true (Fase 10b). ACW de ai.acw_records con fuente SERVER_MEASURED.`,
    exclusions: `${OPERATIONAL_ONLY} Conversaciones con asignaciones abiertas o sin ciclo de vida (se informan).`,
    observationWindow: 'Rango de la consulta.', timezonePolicy: TZ_WINDOW, granularity: 'Total, día, canal, cola, agente',
    source: `${CONV_SRC} + conversation.conversation_assignments + ai.acw_records`, latency: ONLINE, dimensions: CONV_DIMS,
    missingDataPolicy: `${NULL_POLICY} Se informa la cobertura de ACW medido.`,
  },
  {
    code: 'OPS_ACW_AVG_SEC', domain: 'OPERATIONAL', name: 'ACW promedio', unit: 'SECONDS',
    objective: 'Medir el trabajo posterior a la conversación.',
    formula: 'Σ acw_duration_sec / n', numerator: 'Segundos de ACW medidos por el servidor', denominator: 'Registros ACW con fuente SERVER_MEASURED',
    inclusions: BY_START, exclusions: `${OPERATIONAL_ONLY} ACW sin medición del servidor.`, observationWindow: 'Rango de la consulta.',
    timezonePolicy: TZ_WINDOW, granularity: 'Total, día, canal, cola, agente', source: 'ai.acw_records', latency: ONLINE, dimensions: CONV_DIMS,
    missingDataPolicy: NULL_POLICY,
  },
  {
    code: 'OPS_ACW_P90_SEC', domain: 'OPERATIONAL', name: 'ACW percentil 90', unit: 'SECONDS',
    objective: 'Detectar colas largas de ACW.',
    formula: 'percentile_cont(0.90) de acw_duration_sec', numerator: 'Percentil 90', denominator: 'Registros ACW con fuente SERVER_MEASURED',
    inclusions: BY_START, exclusions: OPERATIONAL_ONLY, observationWindow: 'Rango de la consulta.', timezonePolicy: TZ_WINDOW,
    granularity: 'Total, canal', source: 'ai.acw_records', latency: ONLINE, dimensions: CONV_DIMS, missingDataPolicy: NULL_POLICY,
  },
  {
    code: 'OPS_TRANSFER_RATE', domain: 'OPERATIONAL', name: 'Tasa de transferencia', unit: 'RATIO',
    objective: 'Medir cuántas conversaciones atendidas se transfirieron.',
    formula: 'atendidas con transfer_count > 0 / atendidas', numerator: 'Atendidas con al menos una transferencia', denominator: 'Atendidas (assigned_at)',
    inclusions: BY_START, exclusions: OPERATIONAL_ONLY, observationWindow: 'Rango de la consulta.', timezonePolicy: TZ_WINDOW,
    granularity: 'Total, día, canal, cola, agente', source: `${CONV_SRC} (transfer_count mantenido por trigger)`, latency: ONLINE, dimensions: CONV_DIMS,
    missingDataPolicy: NULL_POLICY,
  },
  {
    code: 'OPS_REOPEN_RATE', domain: 'OPERATIONAL', name: 'Tasa de reapertura', unit: 'RATIO',
    objective: 'Medir resoluciones que se reabrieron.',
    formula: 'resueltas con reopened_count > 0 / resueltas', numerator: 'Resueltas reabiertas al menos una vez', denominator: 'Resueltas',
    inclusions: BY_START, exclusions: OPERATIONAL_ONLY, observationWindow: 'Rango de la consulta; la reapertura se observa hasta el momento de la consulta.',
    timezonePolicy: TZ_WINDOW, granularity: 'Total, día, canal, cola, agente', source: `${CONV_SRC} (reopened_count mantenido por trigger)`, latency: ONLINE,
    dimensions: CONV_DIMS, missingDataPolicy: NULL_POLICY,
  },
  {
    code: 'OPS_ABANDON_RATE', domain: 'OPERATIONAL', name: 'Tasa de abandono', unit: 'RATIO',
    objective: 'Medir conversaciones que dejaron la cola sin ser atendidas.',
    formula: 'en cola terminadas sin asignación tras ≥ minQueueWaitSec / en cola con desenlace',
    numerator: 'Conversaciones en cola que terminaron sin assigned_at y esperaron al menos minQueueWaitSec',
    denominator: 'Conversaciones en cola con desenlace (asignadas o terminadas)',
    inclusions: `${BY_START}. Fin = resolved_at o closed_at.`, exclusions: `${OPERATIONAL_ONLY} Abandonos cortos (< minQueueWaitSec) salen del numerador y del denominador.`,
    observationWindow: 'Rango de la consulta.', timezonePolicy: TZ_WINDOW, granularity: 'Total, día, canal, cola',
    source: CONV_SRC, latency: ONLINE, dimensions: CONV_DIMS.filter((d) => d !== 'agente'),
    missingDataPolicy: `${NULL_POLICY} Sin versión aprobada con minQueueWaitSec → NO_DISPONIBLE.`,
    parameters: z.object({ minQueueWaitSec: z.number().int().min(0).max(3600) }).strict(),
  },
  {
    code: 'OPS_FCR_RATE', domain: 'OPERATIONAL', name: 'Resolución en primer contacto (FCR)', unit: 'RATIO',
    objective: 'Medir resoluciones sin reapertura ni nuevo contacto del mismo cliente dentro de la ventana.',
    formula: 'resueltas sin reapertura y sin nueva conversación del mismo contacto en recontactWindowHours / resueltas con ventana completa',
    numerator: 'Resueltas sin reapertura ni recontacto en la ventana', denominator: 'Resueltas cuya ventana de observación ya terminó',
    inclusions: `${BY_START}. Recontacto: otra conversación OPERATIONAL del mismo contact_id, cualquier canal.`,
    exclusions: `${OPERATIONAL_ONLY} Resueltas con ventana aún abierta (se informan como pendientes).`,
    observationWindow: 'Rango de la consulta + recontactWindowHours posteriores a cada resolución.', timezonePolicy: TZ_WINDOW,
    granularity: 'Total, canal, cola, agente', source: CONV_SRC, latency: `${ONLINE} Cada resolución se incorpora cuando su ventana termina.`,
    dimensions: CONV_DIMS, missingDataPolicy: `${NULL_POLICY} Sin versión aprobada con recontactWindowHours → NO_DISPONIBLE.`, parameters: windowHours,
  },
  {
    code: 'OPS_RECONTACT_RATE', domain: 'OPERATIONAL', name: 'Tasa de recontacto', unit: 'RATIO',
    objective: 'Medir clientes que vuelven a contactar tras una resolución.',
    formula: 'resueltas con nueva conversación del mismo contacto en recontactWindowHours / resueltas con ventana completa',
    numerator: 'Resueltas seguidas de otra conversación del mismo contacto dentro de la ventana', denominator: 'Resueltas cuya ventana terminó',
    inclusions: BY_START, exclusions: `${OPERATIONAL_ONLY} Resueltas con ventana abierta.`,
    observationWindow: 'Rango de la consulta + recontactWindowHours.', timezonePolicy: TZ_WINDOW, granularity: 'Total, canal, cola',
    source: CONV_SRC, latency: ONLINE, dimensions: CONV_DIMS, missingDataPolicy: `${NULL_POLICY} Sin versión aprobada → NO_DISPONIBLE.`, parameters: windowHours,
  },
  // ------------------------------ Proceso -----------------------------------
  {
    code: 'PROC_BACKLOG_OPEN', domain: 'PROCESS', name: 'Conversaciones abiertas (backlog)', unit: 'COUNT',
    objective: 'Medir el trabajo pendiente en este momento.',
    formula: 'count(conversaciones no terminadas)', numerator: 'Conversaciones en estado no terminal', denominator: 'No aplica (instantánea)',
    inclusions: 'Todas las conversaciones abiertas al momento de la consulta (no depende de la ventana).', exclusions: OPERATIONAL_ONLY,
    observationWindow: 'Instantánea al momento de la consulta.', timezonePolicy: 'No aplica (instantánea).', granularity: 'Total, canal, cola',
    source: CONV_SRC, latency: ONLINE, dimensions: ['tenant', 'canal', 'cola'], missingDataPolicy: 'Conteo.',
  },
  {
    code: 'PROC_PQRS_OPEN', domain: 'PROCESS', name: 'Casos PQRS abiertos', unit: 'COUNT',
    objective: 'Medir el backlog de casos.',
    formula: 'count(casos no resueltos/cerrados/cancelados)', numerator: 'Casos abiertos', denominator: 'No aplica (instantánea)',
    inclusions: 'Casos abiertos al momento de la consulta.', exclusions: OPERATIONAL_ONLY, observationWindow: 'Instantánea.',
    timezonePolicy: 'No aplica (instantánea).', granularity: 'Total', source: 'cases.pqrs_cases', latency: ONLINE, dimensions: ['tenant'], missingDataPolicy: 'Conteo.',
  },
  {
    code: 'PROC_PQRS_OVERDUE_RATE', domain: 'PROCESS', name: 'Casos PQRS vencidos', unit: 'RATIO',
    objective: 'Medir incumplimiento del plazo en el backlog.',
    formula: 'abiertos con due_at < ahora / abiertos con due_at', numerator: 'Casos abiertos vencidos', denominator: 'Casos abiertos con fecha de vencimiento',
    inclusions: 'Casos abiertos al momento de la consulta.', exclusions: `${OPERATIONAL_ONLY} Casos sin due_at (se informan).`,
    observationWindow: 'Instantánea.', timezonePolicy: 'No aplica (instantánea).', granularity: 'Total', source: 'cases.pqrs_cases (due_at calculado por SLA, Fase 4)',
    latency: ONLINE, dimensions: ['tenant'], missingDataPolicy: NULL_POLICY,
  },
  // -------------------------------- IA --------------------------------------
  {
    code: 'AI_INTERACTIONS', domain: 'AI', name: 'Interacciones de IA', unit: 'COUNT',
    objective: 'Medir el uso del asistente.', formula: 'count(ai_interactions)', numerator: 'Interacciones registradas', denominator: 'No aplica (conteo)',
    inclusions: 'Interacciones creadas en la ventana (created_at).', exclusions: `${OPERATIONAL_ONLY} Se excluyen corridas del Golden Set (SYNTHETIC_DEV).`,
    observationWindow: 'Rango de la consulta.', timezonePolicy: TZ_WINDOW, granularity: 'Total, día, canal, ai_agent',
    source: 'ai.ai_interactions', latency: ONLINE, dimensions: AI_DIMS, missingDataPolicy: 'Conteo.',
  },
  {
    code: 'AI_HANDOFF_RATE', domain: 'AI', name: 'Tasa de derivación a humano', unit: 'RATIO',
    objective: 'Medir cuántas interacciones la política deriva a una persona.',
    formula: "proposed_action = 'HANDOFF_HUMAN' / interacciones", numerator: 'Interacciones con acción HANDOFF_HUMAN', denominator: 'Interacciones',
    inclusions: 'Interacciones en la ventana.', exclusions: OPERATIONAL_ONLY, observationWindow: 'Rango de la consulta.', timezonePolicy: TZ_WINDOW,
    granularity: 'Total, canal, ai_agent', source: 'ai.ai_interactions', latency: ONLINE, dimensions: AI_DIMS, missingDataPolicy: NULL_POLICY,
  },
  {
    code: 'AI_ABSTENTION_RATE', domain: 'AI', name: 'Tasa de abstención', unit: 'RATIO',
    objective: 'Medir cuándo el asistente no responde por falta de evidencia o bloqueo.',
    formula: 'abstained / interacciones', numerator: 'Interacciones con abstained = true', denominator: 'Interacciones',
    inclusions: 'Interacciones en la ventana.', exclusions: OPERATIONAL_ONLY, observationWindow: 'Rango de la consulta.', timezonePolicy: TZ_WINDOW,
    granularity: 'Total, canal, ai_agent', source: 'ai.ai_interactions', latency: ONLINE, dimensions: AI_DIMS, missingDataPolicy: NULL_POLICY,
  },
  {
    code: 'AI_CITATION_COVERAGE', domain: 'AI', name: 'Cobertura de citas', unit: 'RATIO',
    objective: 'Medir respuestas factuales respaldadas por una fuente verificable.',
    formula: 'respuestas factuales no abstenidas con ≥1 cita acl_verified / respuestas factuales no abstenidas',
    numerator: 'Respuestas con al menos una cita operativa con ACL verificada', denominator: 'Respuestas factuales no abstenidas',
    inclusions: 'Interacciones en la ventana.', exclusions: `${OPERATIONAL_ONLY} Abstenciones.`, observationWindow: 'Rango de la consulta.',
    timezonePolicy: TZ_WINDOW, granularity: 'Total, canal, ai_agent', source: 'ai.ai_interactions + ai.ai_source_citations', latency: ONLINE,
    dimensions: AI_DIMS, missingDataPolicy: NULL_POLICY,
  },
  {
    code: 'AI_GROUNDEDNESS_PASS_RATE', domain: 'AI', name: 'Respuestas fundamentadas', unit: 'RATIO',
    objective: 'Medir respuestas que superan la verificación de fundamento.',
    formula: 'groundedness_passed / evaluadas no abstenidas', numerator: 'Respuestas con groundedness_passed = true', denominator: 'Respuestas no abstenidas con verificación',
    inclusions: 'Interacciones en la ventana.', exclusions: `${OPERATIONAL_ONLY} Abstenciones (se registran como no fundamentadas y sesgarían la tasa).`,
    observationWindow: 'Rango de la consulta.', timezonePolicy: TZ_WINDOW, granularity: 'Total, canal, ai_agent', source: 'ai.ai_interactions',
    latency: ONLINE, dimensions: AI_DIMS, missingDataPolicy: NULL_POLICY,
  },
  {
    code: 'AI_DRAFT_REJECTION_RATE', domain: 'AI', name: 'Rechazo de borradores por asesor', unit: 'RATIO',
    objective: 'Medir cuántas sugerencias descartan los asesores.',
    formula: 'borradores rechazados / borradores decididos', numerator: 'SUGGEST_DRAFT con rejected_by_user_id', denominator: 'SUGGEST_DRAFT aprobados o rechazados',
    inclusions: 'Interacciones en la ventana.', exclusions: `${OPERATIONAL_ONLY} Borradores sin decisión (se informan).`, observationWindow: 'Rango de la consulta.',
    timezonePolicy: TZ_WINDOW, granularity: 'Total, canal, ai_agent', source: 'ai.ai_interactions', latency: ONLINE, dimensions: AI_DIMS, missingDataPolicy: NULL_POLICY,
  },
  {
    code: 'AI_AUTOSEND_PRECISION', domain: 'AI', name: 'Precisión del autoenvío', unit: 'RATIO',
    objective: 'Medir si los autoenvíos evaluados eran correctos.',
    formula: "autoenviadas con feedback ACCURATE o EDITED_MINOR / autoenviadas con feedback", numerator: 'Autoenvíos evaluados como correctos', denominator: 'Autoenvíos con feedback',
    inclusions: 'Interacciones en la ventana.', exclusions: OPERATIONAL_ONLY, observationWindow: 'Rango de la consulta; el feedback se observa hasta la consulta.',
    timezonePolicy: TZ_WINDOW, granularity: 'Total, ai_agent', source: 'ai.ai_interactions + ai.ai_feedback', latency: ONLINE, dimensions: AI_DIMS,
    missingDataPolicy: `${NULL_POLICY} El autoenvío está desactivado: sin autoenvíos el KPI es NO_DISPONIBLE.`,
  },
  {
    code: 'AI_LATENCY_P50_MS', domain: 'AI', name: 'Latencia p50', unit: 'MILLISECONDS',
    objective: 'Medir el tiempo típico de respuesta del asistente.', formula: 'percentile_cont(0.50) de latency_ms', numerator: 'Percentil 50', denominator: 'Interacciones',
    inclusions: 'Interacciones en la ventana; latencia medida por el servidor de extremo a extremo.', exclusions: OPERATIONAL_ONLY, observationWindow: 'Rango de la consulta.',
    timezonePolicy: TZ_WINDOW, granularity: 'Total, canal, ai_agent', source: 'ai.ai_interactions', latency: ONLINE, dimensions: AI_DIMS, missingDataPolicy: NULL_POLICY,
  },
  {
    code: 'AI_LATENCY_P95_MS', domain: 'AI', name: 'Latencia p95', unit: 'MILLISECONDS',
    objective: 'Medir la cola de latencia del asistente.', formula: 'percentile_cont(0.95) de latency_ms', numerator: 'Percentil 95', denominator: 'Interacciones',
    inclusions: 'Interacciones en la ventana.', exclusions: OPERATIONAL_ONLY, observationWindow: 'Rango de la consulta.', timezonePolicy: TZ_WINDOW,
    granularity: 'Total, canal, ai_agent', source: 'ai.ai_interactions', latency: ONLINE, dimensions: AI_DIMS, missingDataPolicy: NULL_POLICY,
  },
  {
    code: 'AI_COST_PER_INTERACTION_USD', domain: 'AI', name: 'Costo por interacción', unit: 'USD',
    objective: 'Medir el costo del proveedor por interacción.',
    formula: 'Σ cost_estimate_usd / interacciones con costo', numerator: 'Costo en USD con fuente de tarifa registrada', denominator: "Interacciones con cost_source ≠ 'UNAVAILABLE'",
    inclusions: 'Interacciones en la ventana con costo calculado (tarifa × tokens observados).', exclusions: `${OPERATIONAL_ONLY} Interacciones sin costo (se informa la cobertura).`,
    observationWindow: 'Rango de la consulta.', timezonePolicy: TZ_WINDOW, granularity: 'Total, canal, ai_agent', source: 'ai.ai_interactions',
    latency: ONLINE, dimensions: AI_DIMS, missingDataPolicy: `${NULL_POLICY} El costo puede venir de una tarifa no verificada: se informa cost_source.`,
  },
  {
    code: 'AI_CONTAINMENT_RATE', domain: 'AI', name: 'Contención', unit: 'RATIO',
    objective: 'Medir conversaciones resueltas por el asistente sin humano ni recontacto.',
    formula: 'conversaciones con autoenvío, sin asignación humana, resueltas y sin recontacto en recontactWindowHours / conversaciones con autoenvío observables',
    numerator: 'Conversaciones contenidas', denominator: 'Conversaciones con al menos un autoenvío, ya asignadas a humano o con ventana de observación terminada',
    inclusions: BY_START, exclusions: `${OPERATIONAL_ONLY} Conversaciones con ventana abierta.`, observationWindow: 'Rango + recontactWindowHours.',
    timezonePolicy: TZ_WINDOW, granularity: 'Total, canal', source: `${CONV_SRC} + ai.ai_interactions`, latency: ONLINE, dimensions: AI_DIMS,
    missingDataPolicy: `${NULL_POLICY} Sin autoenvíos o sin versión aprobada → NO_DISPONIBLE.`, parameters: windowHours,
  },
  {
    code: 'AI_RETRIEVAL_HIT_RATE', domain: 'AI', name: 'Acierto de recuperación', unit: 'RATIO',
    objective: 'Medir si la búsqueda trae el documento correcto.',
    formula: 'consultas con documento relevante en el top-k / consultas evaluadas', numerator: 'Consultas con acierto', denominator: 'Consultas con juicio de relevancia',
    inclusions: '—', exclusions: '—', observationWindow: '—', timezonePolicy: TZ_WINDOW, granularity: '—', source: 'Sin fuente operativa',
    latency: '—', dimensions: AI_DIMS, missingDataPolicy: 'Siempre NO_DISPONIBLE hasta que exista una fuente.',
    unavailableSource: 'No se registra un juicio de relevancia por consulta en operación; solo existe en el Golden Set (datos sintéticos).',
  },
];

export const KPI_BY_CODE = new Map(KPI_CATALOG.map((k) => [k.code, k]));

/** Huella de la definición: si el motor cambia la fórmula, la versión aprobada queda marcada como desactualizada. */
export function definitionHash(entry: KpiCatalogEntry, parameters: Record<string, unknown>): string {
  const { parameters: _schema, ...text } = entry;
  return createHash('sha256').update(JSON.stringify({ engine: KPI_ENGINE_VERSION, text, parameters })).digest('hex');
}
