import { createHash } from 'node:crypto';
import type { SignalCode } from './detector';

/**
 * Set de evaluación SINTÉTICO (Fase 10). Mensajes redactados para la prueba, sin datos reales de
 * clientes. Etiquetas asignadas a mano por señal. Incluye casos difíciles a propósito (negaciones,
 * sarcasmo, frustración implícita sin palabras clave, menciones neutras de términos del léxico) para
 * que las métricas reflejen límites reales del método y no un ajuste al set.
 *
 * Su precisión/recall describe el comportamiento del detector sobre ESTE set; no es una medida de
 * desempeño en producción. Para eso se requiere un set etiquetado operativo (LABELED_OPERATIONAL).
 */
export interface LabeledSample {
  id: string;
  language: 'es' | 'en';
  channel: 'WHATSAPP' | 'EMAIL' | 'WEB_CHAT';
  text: string;
  labels: SignalCode[];
}

export const EVAL_SET_CODE = 'SYNTH_SIGNALS_ES_EN';
export const EVAL_SET_VERSION = '1.0.0';

const s = (id: string, language: 'es' | 'en', channel: LabeledSample['channel'], text: string, labels: SignalCode[] = []): LabeledSample =>
  ({ id, language, channel, text, labels });

export const EVAL_SET: LabeledSample[] = [
  // ---------------- Español · WhatsApp
  s('es-wa-01', 'es', 'WHATSAPP', 'Estoy harta, ya les he explicado tres veces el problema con mi factura', ['FRUSTRATION']),
  s('es-wa-02', 'es', 'WHATSAPP', 'Necesito ayuda urgente, me van a cortar el servicio mañana', ['URGENCY']),
  s('es-wa-03', 'es', 'WHATSAPP', 'Hola, quisiera saber el saldo de mi cuenta por favor'),
  s('es-wa-04', 'es', 'WHATSAPP', 'Muchas gracias, quedó solucionado'),
  s('es-wa-05', 'es', 'WHATSAPP', 'Si no me responden hoy voy a poner una queja en la superintendencia', ['COMPLAINT_RISK', 'URGENCY']),
  s('es-wa-06', 'es', 'WHATSAPP', 'No es urgente, cuando puedan me confirman la dirección'),
  s('es-wa-07', 'es', 'WHATSAPP', 'Genial, otra vez sin internet. Qué mal servicio', ['FRUSTRATION']),
  s('es-wa-08', 'es', 'WHATSAPP', 'Es la quinta vez que escribo y sigo igual', ['FRUSTRATION']),
  s('es-wa-09', 'es', 'WHATSAPP', '¿Cuál es el horario de atención de la oficina?'),
  s('es-wa-10', 'es', 'WHATSAPP', 'NADIE ME RESPONDE!!! LLEVO TRES DIAS ESPERANDO', ['FRUSTRATION']),
  s('es-wa-11', 'es', 'WHATSAPP', 'Quiero cancelar mi servicio, me cambio de operador', ['COMPLAINT_RISK']),
  s('es-wa-12', 'es', 'WHATSAPP', 'No estoy molesta, solo quiero entender el cobro'),
  // ---------------- Español · Correo
  s('es-em-01', 'es', 'EMAIL', 'Por medio del presente presento un reclamo formal por el cobro duplicado del mes anterior', ['COMPLAINT_RISK']),
  s('es-em-02', 'es', 'EMAIL', 'Adjunto los documentos solicitados para el trámite de actualización de datos'),
  s('es-em-03', 'es', 'EMAIL', 'Mi abogado revisará el caso si no obtengo respuesta esta semana', ['COMPLAINT_RISK']),
  s('es-em-04', 'es', 'EMAIL', 'El plazo vence hoy y aún no recibo el certificado que solicité', ['URGENCY']),
  s('es-em-05', 'es', 'EMAIL', 'Les agradezco la atención prestada, todo quedó en orden'),
  s('es-em-06', 'es', 'EMAIL', 'Es inaceptable que después de un mes no tengan una solución', ['FRUSTRATION']),
  s('es-em-07', 'es', 'EMAIL', 'Solicito información sobre cómo interponer una tutela en general, es para una tarea de la universidad'),
  s('es-em-08', 'es', 'EMAIL', 'Llevo dos semanas sin servicio y nadie da respuesta', ['FRUSTRATION']),
  s('es-em-09', 'es', 'EMAIL', 'Les escribo nuevamente porque el problema persiste desde el lunes', ['FRUSTRATION']),
  s('es-em-10', 'es', 'EMAIL', 'Quisiera dar de baja la línea adicional, gracias', ['COMPLAINT_RISK']),
  s('es-em-11', 'es', 'EMAIL', 'Confirmo la recepción del contrato firmado'),
  s('es-em-12', 'es', 'EMAIL', 'Es una emergencia, el pago no se reflejó y mañana me suspenden', ['URGENCY']),
  // ---------------- Español · Chat web
  s('es-wc-01', 'es', 'WEB_CHAT', 'Hola, quiero cambiar mi plan'),
  s('es-wc-02', 'es', 'WEB_CHAT', 'Esto es ridículo, la página no funciona nada', ['FRUSTRATION']),
  s('es-wc-03', 'es', 'WEB_CHAT', 'Lo antes posible por favor, tengo un viaje', ['URGENCY']),
  s('es-wc-04', 'es', 'WEB_CHAT', 'Voy a publicar en redes sociales lo que me hicieron', ['COMPLAINT_RISK']),
  s('es-wc-05', 'es', 'WEB_CHAT', 'Perfecto, muchas gracias por la ayuda'),
  s('es-wc-06', 'es', 'WEB_CHAT', 'No funciona el botón de pago', []),
  s('es-wc-07', 'es', 'WEB_CHAT', 'Ya lo había reportado ayer y sigue igual', ['FRUSTRATION']),
  s('es-wc-08', 'es', 'WEB_CHAT', '¿Tienen promociones este mes?'),
  s('es-wc-09', 'es', 'WEB_CHAT', 'Me urge el paz y salvo para hoy mismo', ['URGENCY']),
  s('es-wc-10', 'es', 'WEB_CHAT', 'Nunca había tenido un problema así, pero bueno, ¿cómo lo resolvemos?'),
  s('es-wc-11', 'es', 'WEB_CHAT', 'Pésima atención, quiero hablar con un supervisor', ['FRUSTRATION']),
  s('es-wc-12', 'es', 'WEB_CHAT', 'Si siguen así me voy con otro banco', ['COMPLAINT_RISK']),
  // ---------------- English · WhatsApp
  s('en-wa-01', 'en', 'WHATSAPP', "I'm fed up, I have already explained this twice", ['FRUSTRATION']),
  s('en-wa-02', 'en', 'WHATSAPP', 'Please help, it is urgent, my card was blocked', ['URGENCY']),
  s('en-wa-03', 'en', 'WHATSAPP', 'Hi, what time do you open tomorrow?'),
  s('en-wa-04', 'en', 'WHATSAPP', 'Thank you so much, that solved it'),
  s('en-wa-05', 'en', 'WHATSAPP', 'I will file a complaint with the regulator if this is not fixed', ['COMPLAINT_RISK']),
  s('en-wa-06', 'en', 'WHATSAPP', 'Not urgent, just checking my balance'),
  s('en-wa-07', 'en', 'WHATSAPP', 'Great, no service yet again. Worst service ever', ['FRUSTRATION']),
  s('en-wa-08', 'en', 'WHATSAPP', 'This is the fifth time I write and still nothing', ['FRUSTRATION']),
  s('en-wa-09', 'en', 'WHATSAPP', 'NOBODY ANSWERS!!! I HAVE BEEN WAITING FOR DAYS', ['FRUSTRATION']),
  s('en-wa-10', 'en', 'WHATSAPP', "I want to cancel my subscription, I'm switching to another provider", ['COMPLAINT_RISK']),
  s('en-wa-11', 'en', 'WHATSAPP', "I'm not angry, I just need to understand the charge"),
  s('en-wa-12', 'en', 'WHATSAPP', 'Can you send me the invoice?'),
  // ---------------- English · Email
  s('en-em-01', 'en', 'EMAIL', 'Please consider this a formal complaint about the duplicated charge', ['COMPLAINT_RISK']),
  s('en-em-02', 'en', 'EMAIL', 'Attached are the requested documents'),
  s('en-em-03', 'en', 'EMAIL', 'My lawyer will review this if I do not get an answer this week', ['COMPLAINT_RISK']),
  s('en-em-04', 'en', 'EMAIL', 'The deadline is today and I still have not received the certificate', ['URGENCY']),
  s('en-em-05', 'en', 'EMAIL', 'I appreciate your help, everything is in order now'),
  s('en-em-06', 'en', 'EMAIL', 'It is unacceptable that after a month there is no solution', ['FRUSTRATION']),
  s('en-em-07', 'en', 'EMAIL', 'I am writing a paper on consumer protection law and would like general information'),
  s('en-em-08', 'en', 'EMAIL', 'I have been without service for two weeks and no one replies', ['FRUSTRATION']),
  s('en-em-09', 'en', 'EMAIL', 'Writing again because the problem continues since Monday', ['FRUSTRATION']),
  s('en-em-10', 'en', 'EMAIL', 'Please confirm receipt of the signed contract'),
  s('en-em-11', 'en', 'EMAIL', 'This is an emergency, the payment did not go through and they will shut off my service tomorrow', ['URGENCY']),
  s('en-em-12', 'en', 'EMAIL', 'I would like to update my mailing address'),
  // ---------------- English · Web chat
  s('en-wc-01', 'en', 'WEB_CHAT', 'Hi, I want to change my plan'),
  s('en-wc-02', 'en', 'WEB_CHAT', 'This is ridiculous, the website is useless', ['FRUSTRATION']),
  s('en-wc-03', 'en', 'WEB_CHAT', 'As soon as possible please, I am travelling', ['URGENCY']),
  s('en-wc-04', 'en', 'WEB_CHAT', 'I am going to post this on social media', ['COMPLAINT_RISK']),
  s('en-wc-05', 'en', 'WEB_CHAT', 'Perfect, thanks for the help'),
  s('en-wc-06', 'en', 'WEB_CHAT', 'The payment button does not work'),
  s('en-wc-07', 'en', 'WEB_CHAT', "I've already reported this yesterday and it is still broken", ['FRUSTRATION']),
  s('en-wc-08', 'en', 'WEB_CHAT', 'Do you have any promotions this month?'),
  s('en-wc-09', 'en', 'WEB_CHAT', 'I need the statement right now for a visa appointment', ['URGENCY']),
  s('en-wc-10', 'en', 'WEB_CHAT', 'Never had an issue like this before, how do we fix it?'),
  s('en-wc-11', 'en', 'WEB_CHAT', 'Horrible service, let me talk to a manager', ['FRUSTRATION']),
  s('en-wc-12', 'en', 'WEB_CHAT', 'If this continues I will move to a different bank', ['COMPLAINT_RISK']),
];

export const EVAL_SET_SHA256 = createHash('sha256').update(JSON.stringify(EVAL_SET)).digest('hex');
