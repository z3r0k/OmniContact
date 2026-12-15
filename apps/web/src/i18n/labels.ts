/**
 * Diccionario de lenguaje claro: traduce los códigos técnicos del backend a
 * textos que cualquier persona de la operación entiende. Si un código no está
 * aquí, se muestra "humanizado" (sin guiones bajos) en lugar del código crudo.
 */

import { translateAction } from './audit-actions';
import { CODES } from './codes';

/** Texto propio de un código del sistema, o `null` si no lo tiene. */
export function translate(code: string): string | null {
  const key = code.toUpperCase();
  if (CODES[key]) return CODES[key];
  if (key.startsWith('CAPTURE_')) return CODES[key.slice('CAPTURE_'.length)] ?? null; // calidad: huecos de captura
  if (key.startsWith('LLM_UNAVAILABLE_')) return 'El proveedor de IA no respondió';
  return translateAction(key);
}

export function humanize(code: string | null | undefined): string {
  if (!code) return '—';
  const known = translate(String(code));
  if (known) return known;
  const text = String(code).replace(/_/g, ' ').toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * F13-22 — Motor de evaluación. Puede ser compuesto («QA_RULES+<motor semántico>»): cada parte del sistema se
 * traduce y el motor semántico, que identifica a un proveedor o modelo aprobado, se muestra tal cual.
 */
export function engineLabel(code: string | null | undefined): string {
  if (!code) return '—';
  return code.split('+').map((part) => translate(part) ?? part).join(' + ');
}

/** Código definido por la organización (p. ej. un segmento de clientes): legible, sin inventarle un nombre. */
export function legible(code: string): string {
  return code.split('_').filter(Boolean).map((w) => (w.length <= 3 ? w : w[0] + w.slice(1).toLowerCase())).join(' ');
}

/** El borrador de cierre guarda códigos en su primera frase; se traducen al mostrarlo y no se toca lo que escribieron las personas. */
export function explainAcwDraft(text: string | null | undefined): string {
  return (text ?? '').replace(/^Canal: ([A-Z_]+)\. Motivo detectado: ([A-Z0-9_]+|no clasificado)\. Estado: ([A-Z_]+)\./,
    (_, canal, motivo, estado) => `Canal: ${humanize(canal)}. Motivo detectado: ${motivo === 'no clasificado' ? motivo : humanize(motivo)}. Estado: ${humanize(estado)}.`);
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
