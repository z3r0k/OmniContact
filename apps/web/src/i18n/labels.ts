/**
 * Diccionario de lenguaje claro: traduce los códigos técnicos del backend a
 * textos que cualquier persona de la operación entiende. Si un código no está
 * aquí, se muestra "humanizado" (sin guiones bajos) en lugar del código crudo.
 */

const DICTIONARY: Record<string, string> = {
  // Estados de conversación
  NEW: 'Nueva',
  CLASSIFYING: 'Analizando',
  BOT_ACTIVE: 'Atendida por el asistente virtual',
  WAITING_HUMAN: 'Espera a un asesor',
  QUEUED: 'En cola',
  ASSIGNED: 'Asignada',
  IN_PROGRESS: 'En atención',
  PENDING_CUSTOMER: 'Espera respuesta del cliente',
  RESOLVED: 'Resuelta',
  CLOSED: 'Cerrada',
  FAILED: 'Con error',
  ABANDONED: 'Abandonada',
  REOPENED: 'Reabierta',
  TRANSFERRED: 'Transferida',

  // Canales
  WHATSAPP: 'WhatsApp',
  TELEPHONY: 'Teléfono',
  EMAIL: 'Correo',
  VOICEBOT: 'Asistente de voz',
  WEB_CHAT: 'Chat web',
  SOCIAL: 'Redes sociales',
  OTHER: 'Otro',

  // Prioridad
  LOW: 'Baja',
  MEDIUM: 'Media',
  HIGH: 'Alta',
  URGENT: 'Urgente',
  CRITICAL: 'Crítica',

  // PQRS
  PETITION: 'Petición',
  COMPLAINT: 'Queja',
  CLAIM: 'Reclamo',
  SUGGESTION: 'Sugerencia',
  CONGRATULATION: 'Felicitación',

  // Casos y tareas
  OPEN: 'Abierto',
  TRIAGED: 'Clasificado',
  WAITING_CUSTOMER: 'Espera al cliente',
  ESCALATED: 'Escalado',
  CANCELLED: 'Cancelado',
  PENDING_APPROVAL: 'Espera aprobación',
  ON_TRACK: 'A tiempo',
  AT_RISK: 'Por vencer',
  BREACHED: 'Vencido',

  // Conocimiento
  DRAFT: 'Borrador',
  PROCESSING: 'Procesando',
  IN_REVIEW: 'En revisión',
  APPROVED: 'Aprobado',
  PUBLISHED: 'Publicado',
  EXPIRED: 'Reemplazado / vencido',
  REVOKED: 'Retirado',
  PENDING: 'Pendiente',
  SUBMITTED: 'Enviado a revisión',
  REJECTED: 'Rechazado',

  // IA: niveles de automatización y acciones
  LEVEL_A_AUTO_SEND: 'Respuesta automática permitida',
  LEVEL_B_ASSISTED: 'Sugerencia para el asesor',
  LEVEL_C_HUMAN_ONLY: 'Solo atención humana',
  LEVEL_D_BLOCKED: 'Bloqueada por seguridad',
  AUTO_SEND: 'Enviar automáticamente',
  SUGGEST_DRAFT: 'Proponer borrador',
  HANDOFF_HUMAN: 'Pasar a un asesor',
  ABSTAIN_BLOCK: 'No responder (sin evidencia)',
  REQUIRE_AUTH: 'Pedir autenticación',

  // Intenciones detectadas
  REFUND_POLICY_INQUIRY: 'Consulta de reembolso',
  UNAUTHORIZED_CARD_CHARGE: 'Cobro no reconocido',
  TOKEN_ACTIVATION_ISSUE: 'Problema con token o clave',
  GENERAL_SUPPORT_INQUIRY: 'Consulta general',
  SECURITY_POLICY_VIOLATION: 'Intento sospechoso',

  // QA
  COMPLETED: 'Completada',
  EXCEPTION_SKIPPED: 'Excluida (con motivo)',
  DISPUTED: 'Impugnada',
  CALIBRATED: 'Calibrada',
  OVERTURNED: 'Revocada en revisión',
  HUMAN_AGENT: 'Asesor',
  AI_AGENT: 'Asistente virtual',
  AI_AUTOMATED: 'Evaluación automática',
  HUMAN_QA: 'Revisión de calidad',
  FULL_AGREEMENT: 'Coincide totalmente',
  MINOR_VARIANCE: 'Diferencia menor',
  MAJOR_DISCREPANCY: 'Diferencia importante',

  // Alertas
  ACKNOWLEDGED: 'Reconocida',
  INTERVENED: 'Con intervención',
  REASSIGNED: 'Reasignada',
  FALSE_POSITIVE: 'Falsa alarma',
  DISMISSED: 'Descartada',
  NOT_ACTIONABLE: 'No accionable',
  CONFIRMED: 'Confirmada',
  ALERT_RAISED: 'Nueva alerta',
  ALERT_ESCALATED: 'Alerta escalada',
  SENTIMENT_ESCALATION: 'Señal de cliente en riesgo',

  // Capacitación
  RECOMMENDED: 'Sugerida',
  APPROVED_BY_TRAINER: 'Aprobada por formador',

  // Pronóstico (WFM)
  INSUFFICIENT_HISTORY: 'Histórico insuficiente',
  SIN_UMBRAL_APROBADO: 'Sin umbral aprobado',
  CUMPLE: 'Cumple el umbral',
  NO_CUMPLE: 'No cumple el umbral',
  INDETERMINADO: 'Indeterminado',
  SIN_OBJETIVO_DECLARADO: 'Sin objetivo de servicio declarado',
  CALCULADO: 'Calculada',
  NO_DISPONIBLE: 'No disponible',
  MEDIDO: 'Medido',
  NO_DECLARADO: 'No declarado',
  DECLARADO: 'Declarado',
  HEARTBEAT_TIMEOUT: 'Desconexión por inactividad',
  // Fase 11: diccionario KPI y conciliación
  SIN_DEFINICION_REGISTRADA: 'Sin definición registrada',
  SIN_PARAMETROS_APROBADOS: 'Faltan parámetros aprobados',
  SIN_POBLACION: 'Sin casos en el periodo',
  SIN_FUENTE: 'Sin fuente de datos',
  SIN_AUTOENVIO: 'Sin autoenvíos',
  SUPERSEDED: 'Reemplazada',
  RECONCILED: 'Conciliado',
  DISCREPANCY: 'Con diferencias',

  // Presencia
  AVAILABLE: 'Disponible',
  BUSY: 'Ocupado',
  BREAK: 'En pausa',
  TRAINING: 'En capacitación',
  ACW: 'Cerrando gestión',
  OFFLINE: 'Desconectado',

  // Usuarios / roles
  ACTIVE: 'Activo',
  INVITED: 'Invitado',
  SUSPENDED: 'Suspendido',
  TENANT_ADMIN: 'Administrador',
  SUPERVISOR: 'Supervisor',
  AGENT: 'Asesor',
  KB_EDITOR: 'Editor de conocimiento',
  KB_APPROVER: 'Aprobador de conocimiento',
  QA_LEAD: 'Líder de calidad',
  COORDINATOR: 'Coordinador',
  WFM_ANALYST: 'Analista de planeación',
  TRAINER: 'Formador',
  BI_ANALYST: 'Analista de datos',
  AUDITOR: 'Auditor',

  // Remitentes
  CONTACT: 'Cliente',
  SYSTEM: 'Sistema',
  INBOUND: 'Entrante',
  OUTBOUND: 'Saliente',
  INTERNAL: 'Nota interna',

  // Respuesta al cliente de un caso y su envío
  PENDING_REVIEW: 'Espera revisión',
  RETURNED: 'Devuelta para corregir',
  WITHDRAWN: 'Retirada por su autor',
  SENT: 'Enviada',
  DELIVERED: 'Entregada',
  READ: 'Leída',
  BLOCKED: 'Bloqueada: no se envió',
  UNCONFIRMED: 'Envío sin confirmar',
  INFO_REQUEST: 'Solicitud de información',

  // Colas, habilidades y políticas
  RETIRED: 'Retirada',
  LANGUAGE: 'Idioma',
  CHANNEL: 'Canal',
  PRODUCT: 'Producto',
  TECHNICAL: 'Técnica',
  COMPLIANCE: 'Cumplimiento',
  FUNCTIONAL: 'Funcional',
  PUBLIC: 'Públicos',
  CONFIDENTIAL: 'Confidenciales',
  RESTRICTED: 'Restringidos',
  PII_SENSITIVE: 'Personales sensibles',

  // Varios
  PASS: 'Correcto',
  HEALTHY: 'Operativo',
  GRANTED: 'Otorgado',
  NO_VERIFICADO: 'No verificado',
};

export function humanize(code: string | null | undefined): string {
  if (!code) return '—';
  const key = String(code).toUpperCase();
  if (DICTIONARY[key]) return DICTIONARY[key];
  const text = String(code).replace(/_/g, ' ').toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export const CONVERSATION_STATUS_OPTIONS = [
  'WAITING_HUMAN', 'QUEUED', 'ASSIGNED', 'IN_PROGRESS', 'PENDING_CUSTOMER', 'RESOLVED', 'CLOSED', 'ABANDONED',
];
export const CHANNEL_OPTIONS = ['WHATSAPP', 'WEB_CHAT', 'TELEPHONY', 'EMAIL', 'VOICEBOT'];
export const PRESENCE_OPTIONS = ['AVAILABLE', 'BUSY', 'BREAK', 'TRAINING', 'ACW', 'OFFLINE'];

/** Explicación en lenguaje claro de los motivos de exclusión del enrutamiento. */
export function explainRoutingReason(reason: string): string {
  if (reason.startsWith('FALTA_SKILL_CERTIFICADA')) return 'No tiene la habilidad certificada que pide la cola';
  if (reason.startsWith('NO_DISPONIBLE_')) return `No está disponible (${humanize(reason.replace('NO_DISPONIBLE_', ''))})`;
  if (reason.startsWith('SIN_CAPACIDAD_PARA_')) return `No atiende ${humanize(reason.replace('SIN_CAPACIDAD_PARA_', ''))}`;
  // Fase 9: reglas de idioma, privacidad, jurisdicción, turno y canal
  if (reason.startsWith('FALTA_SKILL_IDIOMA_')) return `No tiene certificado el idioma de la conversación (${reason.replace('FALTA_SKILL_IDIOMA_', '')})`;
  if (reason.startsWith('HABILITACION_INSUFICIENTE_')) return `No está habilitado para datos ${humanize(reason.replace('HABILITACION_INSUFICIENTE_', ''))}`;
  if (reason.startsWith('JURISDICCION_NO_HABILITADA_')) return `No está habilitado para la jurisdicción ${reason.replace('JURISDICCION_NO_HABILITADA_', '')}`;
  if (reason.startsWith('COLA_NO_ATIENDE_')) return `La cola no atiende ${humanize(reason.replace('COLA_NO_ATIENDE_', ''))}`;
  if (reason.startsWith('ELIGIBLE_')) return `Aptos: ${reason.replace('ELIGIBLE_', '').replace('_OF_', ' de ')}`;
  if (reason.startsWith('POLICY_WARNING_')) return `Aviso de la política: ${reason.replace('POLICY_WARNING_', '')}`;
  if (reason.startsWith('CAPACIDAD_DE_CANAL_COMPLETA')) return 'Ya atiende el máximo de conversaciones de este canal';
  const map: Record<string, string> = {
    SIN_PERMISO_ATENCION: 'No tiene permiso para atender conversaciones',
    NO_ES_MIEMBRO_DE_LA_COLA: 'No pertenece a la cola',
    FUERA_DE_TURNO_PUBLICADO: 'Está fuera de su turno publicado',
    SIN_CAPACIDAD_CONFIGURADA: 'No tiene capacidad configurada',
    SLA_MAX_WAIT_EXCEEDED: 'Se superó la espera máxima de la cola',
    SLA_OVERFLOW_QUEUE: 'Se desbordó a la cola de respaldo',
    NO_OVERFLOW_QUEUE_CONFIGURED: 'La cola no tiene cola de respaldo configurada',
    OVERFLOW_QUEUE_DOES_NOT_SERVE_CHANNEL: 'La cola de respaldo no atiende este canal',
    LANGUAGE_RULE_NOT_CONFIGURED_IN_POLICY: 'La política no define qué habilidad cubre este idioma (regla no evaluada)',
    POLICY_DECLARED_MODEL_NOT_ENABLED: 'La política menciona un modelo que no está habilitado: se usaron solo reglas',
    SIN_REGISTRO_DE_PRESENCIA: 'No ha marcado su estado de disponibilidad',
    CAPACIDAD_COMPLETA: 'Ya tiene su carga máxima',
    MEMBRESIA_INACTIVA: 'Usuario inactivo',
    HARD_RULES_PASSED: 'Cumple todas las reglas obligatorias',
    HIGHEST_EXPLAINABLE_SCORE: 'Mejor puntaje (menor carga y mayor dominio)',
    NO_ELIGIBLE_AGENT: 'Ningún asesor cumple las reglas',
    DETERMINISTIC_QUEUE_FALLBACK: 'Se dejó en cola para el siguiente asesor disponible',
  };
  return map[reason] ?? humanize(reason);
}

/** Por qué no se pudo enviar (o no se sabe si llegó) una respuesta al cliente. */
export function explainDeliveryReason(code: string | null | undefined): string {
  if (!code) return '';
  if (code.startsWith('RETRIES_EXHAUSTED')) return 'Se agotaron los reintentos automáticos: el proveedor no respondió';
  if (code.startsWith('SMTP_5') || code === 'SMTP_RECIPIENT_REJECTED') return 'El servidor de correo rechazó el mensaje';
  if (code.startsWith('SECRET') || code === 'AUTH_INVALID') return 'La cuenta del canal no tiene una credencial válida: avise al administrador';
  const map: Record<string, string> = {
    CONTACT_OPTED_OUT: 'El cliente se dio de baja de este canal. Use otro medio',
    NO_VERIFIED_EMAIL: 'El cliente no tiene un correo verificado. Verifíquelo en su ficha',
    RECIPIENT_NOT_VERIFIED: 'El correo del cliente dejó de estar verificado',
    RECIPIENT_IDENTITY_MISSING: 'El cliente no tiene un identificador para este canal',
    NO_EMAIL_CHANNEL: 'La organización no tiene una cuenta de correo configurada',
    CASE_WITHOUT_CONVERSATION: 'El caso no nació de una conversación',
    CONVERSATION_OF_ANOTHER_CONTACT: 'La conversación de origen es de otro cliente',
    TEXT_TOO_LONG_FOR_CHANNEL: 'El texto supera el máximo de este canal',
    WHATSAPP_OUTSIDE_SERVICE_WINDOW_TEMPLATE_REQUIRED: 'Pasaron más de 24 horas desde el último mensaje del cliente por WhatsApp',
    WEBCHAT_SESSION_NOT_ACTIVE: 'El cliente ya cerró el chat web',
    WEBCHAT_NOTICE_NOT_ACCEPTED: 'El cliente no aceptó el aviso del chat web',
    CHANNEL_SEED_DEMO_NOT_CONNECTED: 'El canal es de demostración y no está conectado',
    CHANNEL_BLOCKED_BY_DECISION: 'El canal está bloqueado por decisión de la organización',
    CHANNEL_PRODUCTION_NOT_AUTHORIZED: 'El envío a clientes reales aún no está autorizado',
    CHANNEL_ACCOUNT_INACTIVE: 'La cuenta del canal está inactiva',
    GENERIC_ADAPTER_INBOUND_ONLY: 'Esta conexión solo recibe mensajes',
    CHANNEL_ADAPTER_UNSUPPORTED: 'El canal no tiene una conexión de envío',
    SEND_OUTCOME_UNKNOWN: 'El envío se interrumpió y no se sabe si llegó',
    TIMEOUT: 'El proveedor no contestó a tiempo y no se sabe si llegó',
    BOUNCED: 'El correo fue devuelto por el servidor del cliente',
  };
  return map[code] ?? humanize(code);
}
