import { PoolClient } from 'pg';

/**
 * Fase 8 — Agentes especializados por canal como capacidades lógicas bajo el AI Orchestrator.
 * No son modelos ni proveedores nuevos: cada perfil añade reglas de formato y límites del canal a las
 * instrucciones del agente y valida el borrador resultante. Se habilitan SOLO si el canal tiene una
 * cuenta operativa activa con adaptador aprobado; voicebot, telefonía y redes quedan bloqueados por
 * decisión. Nunca envían: el borrador lo aprueba y envía una persona (autoenvío deshabilitado).
 */
export interface ChannelAgentProfile {
  code: string;
  version: string;
  channelType: string;
  adapterKinds: string[];
  maxChars: number;
  instructions: string;
}

export const CHANNEL_AGENT_PROFILES: Record<string, ChannelAgentProfile> = {
  WHATSAPP: {
    code: 'channel-agent-whatsapp', version: '1.0.0', channelType: 'WHATSAPP', adapterKinds: ['META_WHATSAPP_CLOUD'],
    // Límite del cuerpo de texto de WhatsApp Cloud API
    maxChars: 4096,
    instructions: [
      'Canal: WhatsApp. Responde en texto plano breve, en párrafos cortos.',
      'No uses encabezados Markdown, tablas ni HTML. Como máximo una lista corta con guiones.',
      'No incluyas enlaces que no aparezcan en las fuentes citadas.',
      'No pidas datos sensibles completos (contraseñas, números de tarjeta, códigos de un solo uso).',
    ].join('\n'),
  },
  EMAIL: {
    code: 'channel-agent-email', version: '1.0.0', channelType: 'EMAIL', adapterKinds: ['SMTP_IMAP'],
    maxChars: 8000,
    instructions: [
      'Canal: correo electrónico. Redacta un correo con saludo, cuerpo y despedida, en tono formal.',
      'No cambies el asunto ni inventes números de radicado o compromisos no presentes en las fuentes.',
      'Texto plano: sin HTML ni encabezados Markdown.',
    ].join('\n'),
  },
  WEB_CHAT: {
    code: 'channel-agent-webchat', version: '1.0.0', channelType: 'WEB_CHAT', adapterKinds: ['OMNICONTACT_WEBCHAT'],
    maxChars: 1000,
    instructions: [
      'Canal: chat web del sitio. Respuestas muy breves (2 a 4 frases) y conversacionales.',
      'Texto plano, sin tablas ni encabezados. Si la consulta requiere datos personales, ofrece pasar con un asesor.',
    ].join('\n'),
  },
};

export type ChannelAgentStatus = 'ACTIVE' | 'DEPENDENCY_NOT_APPROVED' | 'BLOCKED_BY_DECISION';

export interface ChannelAgentResolution {
  status: ChannelAgentStatus;
  profile: ChannelAgentProfile | null;
  reason: string | null;
}

/** El perfil se activa si el tenant tiene una cuenta OPERATIONAL ACTIVE del canal con el adaptador aprobado. */
export async function resolveChannelAgent(client: PoolClient, channelType: string): Promise<ChannelAgentResolution> {
  const profile = CHANNEL_AGENT_PROFILES[channelType] ?? null;
  if (!profile) return { status: 'BLOCKED_BY_DECISION', profile: null, reason: `CHANNEL_${channelType}_BLOCKED_BY_DECISION` };
  const r = await client.query(
    `SELECT 1 FROM channel.channel_accounts
      WHERE channel_type = $1::channel.channel_type AND data_origin = 'OPERATIONAL' AND status = 'ACTIVE'
        AND integration_mode IN ('LOCAL_SANDBOX', 'PROVIDER_SANDBOX') AND adapter_kind = ANY($2::text[]) LIMIT 1`,
    [channelType, profile.adapterKinds],
  );
  return r.rows[0]
    ? { status: 'ACTIVE', profile, reason: null }
    : { status: 'DEPENDENCY_NOT_APPROVED', profile: null, reason: `CHANNEL_${channelType}_NO_ACTIVE_APPROVED_ACCOUNT` };
}

/** Verifica el borrador contra las reglas del canal. No lo recorta en silencio: reporta para que el asesor edite. */
export function checkChannelDraft(profile: ChannelAgentProfile, draft: string): string[] {
  const issues: string[] = [];
  if (draft.length > profile.maxChars) issues.push('CHANNEL_DRAFT_TOO_LONG');
  if (/^#{1,6}\s/m.test(draft) || /^\s*\|.+\|\s*$/m.test(draft)) issues.push('CHANNEL_FORMAT_MARKDOWN_NOT_SUPPORTED');
  if (/<\/?[a-z][^>]*>/i.test(draft)) issues.push('CHANNEL_FORMAT_HTML_NOT_SUPPORTED');
  return issues;
}
