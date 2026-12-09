import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalMessageSchema, completeEvent, consentKeywords } from '../src/channels/canonical';
import { checkChannelDraft, CHANNEL_AGENT_PROFILES } from '../src/channels/channel-agents';
import { mapMetaError, parseMetaTemplates, parseMetaWebhook, readMetaConfig, verifyMetaChallenge, verifyMetaSignature } from '../src/channels/adapters/meta-whatsapp';
import { mapBrevoError, normalizeBrevoMessageId, parseBrevoWebhook, readBrevoConfig, verifyBrevoWebhookToken } from '../src/channels/adapters/brevo-api';
import { deliveryMessageId, mapSmtpError, parseInboundEmail, readEmailConfig } from '../src/channels/adapters/smtp-imap';
import { evaluateSendPolicy, nextDeliveryStatus, retryDelayMs, SendFacts } from '../src/channels/send-policy';

/** Fase 8 — Pruebas unitarias de contrato, política, firma y normalización (sin red ni base). Datos sintéticos. */
const NOW = new Date('2026-12-07T12:00:00Z');
const base: SendFacts = {
  adapterKind: 'META_WHATSAPP_CLOUD', integrationMode: 'PROVIDER_SANDBOX', accountActive: true, dataOrigin: 'OPERATIONAL',
  channelConsent: 'NONE', lastInboundAt: new Date(NOW.getTime() - 60_000), isTemplate: false, templateApproved: false,
  webchatSessionActive: false, webchatAiNoticeAccepted: false, now: NOW,
};

describe('Fase 8 — política de envío por canal', () => {
  it('bloquea seed, bloqueado por decisión, producción e inactiva', () => {
    expect(evaluateSendPolicy({ ...base, dataOrigin: 'SEED_DEMO' }).reason).toBe('CHANNEL_SEED_DEMO_NOT_CONNECTED');
    expect(evaluateSendPolicy({ ...base, integrationMode: 'BLOCKED_BY_DECISION' }).reason).toBe('CHANNEL_BLOCKED_BY_DECISION');
    expect(evaluateSendPolicy({ ...base, integrationMode: 'PRODUCTION' }).reason).toBe('CHANNEL_PRODUCTION_NOT_AUTHORIZED');
    expect(evaluateSendPolicy({ ...base, accountActive: false }).reason).toBe('CHANNEL_ACCOUNT_INACTIVE');
  });
  it('WhatsApp: texto libre dentro de 24 h; fuera exige plantilla aprobada + opt-in; opt-out bloquea todo', () => {
    expect(evaluateSendPolicy(base).allowed).toBe(true);
    const old = { ...base, lastInboundAt: new Date(NOW.getTime() - 25 * 3600_000) };
    expect(evaluateSendPolicy(old).reason).toBe('WHATSAPP_OUTSIDE_SERVICE_WINDOW_TEMPLATE_REQUIRED');
    expect(evaluateSendPolicy({ ...old, isTemplate: true }).reason).toBe('TEMPLATE_NOT_APPROVED');
    expect(evaluateSendPolicy({ ...old, isTemplate: true, templateApproved: true }).reason).toBe('WHATSAPP_OPT_IN_REQUIRED');
    expect(evaluateSendPolicy({ ...old, isTemplate: true, templateApproved: true, channelConsent: 'GRANTED' }).allowed).toBe(true);
    expect(evaluateSendPolicy({ ...base, channelConsent: 'REVOKED' }).reason).toBe('CONTACT_OPTED_OUT');
    expect(evaluateSendPolicy({ ...base, lastInboundAt: null }).reason).toBe('WHATSAPP_OUTSIDE_SERVICE_WINDOW_TEMPLATE_REQUIRED');
  });
  it('chat web exige sesión activa y aviso de IA; genérico es solo de entrada', () => {
    const wc = { ...base, adapterKind: 'OMNICONTACT_WEBCHAT', integrationMode: 'LOCAL_SANDBOX' };
    expect(evaluateSendPolicy(wc).reason).toBe('WEBCHAT_SESSION_NOT_ACTIVE');
    expect(evaluateSendPolicy({ ...wc, webchatSessionActive: true }).reason).toBe('WEBCHAT_NOTICE_NOT_ACCEPTED');
    expect(evaluateSendPolicy({ ...wc, webchatSessionActive: true, webchatAiNoticeAccepted: true }).allowed).toBe(true);
    expect(evaluateSendPolicy({ ...base, adapterKind: 'GENERIC_HMAC' }).reason).toBe('GENERIC_ADAPTER_INBOUND_ONLY');
    expect(evaluateSendPolicy({ ...base, adapterKind: 'SMTP_IMAP', channelConsent: 'REVOKED' }).reason).toBe('CONTACT_OPTED_OUT');
  });
  it('estados monótonos: fuera de orden, duplicados y FAILED tardío', () => {
    expect(nextDeliveryStatus('SENT', 'READ')).toMatchObject({ status: 'READ', applied: true });
    expect(nextDeliveryStatus('READ', 'DELIVERED')).toMatchObject({ status: 'READ', applied: false, reason: 'OUT_OF_ORDER_OR_DUPLICATE' });
    expect(nextDeliveryStatus('DELIVERED', 'DELIVERED').applied).toBe(false);
    expect(nextDeliveryStatus('DELIVERED', 'FAILED')).toMatchObject({ applied: false, reason: 'FAILED_AFTER_DELIVERED_IGNORED' });
    expect(nextDeliveryStatus('SENT', 'FAILED')).toMatchObject({ status: 'FAILED', applied: true });
    expect(nextDeliveryStatus('FAILED', 'DELIVERED')).toMatchObject({ status: 'DELIVERED', applied: true });
    expect(nextDeliveryStatus('BLOCKED', 'SENT').applied).toBe(false);
  });
  it('backoff exponencial con jitter, tope y Retry-After', () => {
    expect(retryDelayMs(1, () => 0.5)).toBe(1000);
    expect(retryDelayMs(4, () => 0.5)).toBe(8000);
    expect(retryDelayMs(30, () => 0.5)).toBe(300_000);
    expect(retryDelayMs(1, () => 0, 20_000)).toBe(20_000);
    expect(retryDelayMs(3, () => 0)).toBe(2000);
    expect(retryDelayMs(3, () => 0.999)).toBeLessThan(8000);
  });
});

describe('Fase 8 — contrato canónico y consentimiento', () => {
  it('solo el mensaje que ES la palabra clave cuenta', () => {
    expect(consentKeywords('STOP').optOutKeyword).toBe(true);
    expect(consentKeywords('  Baja. ').optOutKeyword).toBe(true);
    expect(consentKeywords('¿Cómo cancelo mi plan?').optOutKeyword).toBe(false);
    expect(consentKeywords('ALTA').optInKeyword).toBe(true);
  });
  it('el evento completo valida contra el esquema v1 con referencia protegida del payload', () => {
    const p = parseMetaWebhook(metaMessage('wamid.UNIT1', 'Hola'), '1234567890', NOW);
    const ev = completeEvent(p.messages[0], {
      tenantId: '11111111-1111-1111-1111-111111111111', channelAccountId: '22222222-2222-2222-2222-222222222222',
      channelType: 'WHATSAPP', provider: 'META_WHATSAPP_CLOUD', correlationId: 'corr-unit-1',
    });
    const v = canonicalMessageSchema.parse(ev);
    expect(v.contractVersion).toBe('channel-canonical-v1');
    expect(v.rawPayloadRef).toMatch(/^vault:\/\/raw-payloads\//);
    expect(v.contactIdentifiers[0]).toEqual({ type: 'WHATSAPP_ID', value: '+573001112233' });
  });
});

function metaMessage(id: string, text: string, phoneNumberId = '1234567890') {
  return {
    object: 'whatsapp_business_account',
    entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId, display_phone_number: '15550000000' },
      contacts: [{ wa_id: '573001112233', profile: { name: 'Cliente Sintético' } }],
      messages: [{ id, from: '573001112233', timestamp: String(Math.floor(NOW.getTime() / 1000)), type: 'text', text: { body: text } }],
    } }] }],
  };
}

describe('Fase 8 — adaptador WhatsApp Cloud API (unidad)', () => {
  const secret = 'app-secret-sintetico-unidad';
  const raw = JSON.stringify(metaMessage('wamid.UNIT2', 'Hola'));
  const sig = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
  it('firma X-Hub-Signature-256: válida, ausente, secreto equivocado y cuerpo alterado', () => {
    expect(verifyMetaSignature(raw, sig, secret)).toBe(true);
    expect(verifyMetaSignature(raw, undefined, secret)).toBe(false);
    expect(verifyMetaSignature(raw, sig, 'otro')).toBe(false);
    expect(verifyMetaSignature(raw.replace('Hola', 'Hola!'), sig, secret)).toBe(false);
  });
  it('verificación hub.challenge', () => {
    expect(verifyMetaChallenge({ 'hub.mode': 'subscribe', 'hub.verify_token': 'vt', 'hub.challenge': '12345' }, 'vt')).toBe('12345');
    expect(verifyMetaChallenge({ 'hub.mode': 'subscribe', 'hub.verify_token': 'malo', 'hub.challenge': '12345' }, 'vt')).toBeNull();
  });
  it('ignora cambios de otro phone_number_id; normaliza estados con ID compuesto', () => {
    expect(parseMetaWebhook(metaMessage('wamid.X', 'Hola', '999999'), '1234567890').messages).toHaveLength(0);
    const st = parseMetaWebhook({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
      metadata: { phone_number_id: '1234567890' },
      statuses: [{ id: 'wamid.S', status: 'failed', timestamp: '1765100000', errors: [{ code: 131026, title: 'Undeliverable' }] }],
    } }] }] }, '1234567890');
    expect(st.statuses[0]).toMatchObject({ providerEventId: 'wamid.S:FAILED', status: 'FAILED', error: { code: '131026' } });
  });
  it('errores: rate limit, token vencido, ventana, caída del proveedor', () => {
    expect(mapMetaError(429, {}, 1, '7')).toMatchObject({ retryable: true, code: 'RATE_LIMITED', retryAfterMs: 7000 });
    expect(mapMetaError(400, { error: { code: 130429 } }, 1, null)).toMatchObject({ retryable: true, code: 'RATE_LIMITED' });
    expect(mapMetaError(401, { error: { code: 190, message: 'Error validating access token: Session has expired' } }, 1, null))
      .toMatchObject({ retryable: false, code: 'AUTH_TOKEN_INVALID_OR_EXPIRED' });
    expect(mapMetaError(400, { error: { code: 131047 } }, 1, null)).toMatchObject({ retryable: false, code: 'WHATSAPP_OUTSIDE_SERVICE_WINDOW' });
    expect(mapMetaError(503, null, 1, null)).toMatchObject({ retryable: true, code: 'PROVIDER_UNAVAILABLE' });
  });
  it('anti-SSRF: solo graph.facebook.com o un stub local fuera de producción', () => {
    expect(readMetaConfig({ graphApiVersion: 'v21.0', phoneNumberId: '1234567890' })?.graphBaseUrl).toBe('https://graph.facebook.com');
    expect(readMetaConfig({ graphApiVersion: 'v21.0', phoneNumberId: '1234567890', graphBaseUrl: 'https://evil.example' })).toBeNull();
    expect(readMetaConfig({ graphApiVersion: 'v21.0', phoneNumberId: '1234567890', graphBaseUrl: 'http://127.0.0.1:9999' })).not.toBeNull();
    expect(readMetaConfig({ graphApiVersion: 'latest', phoneNumberId: '1234567890' })).toBeNull();
  });
  it('plantillas: estado del proveedor y número de parámetros', () => {
    const t = parseMetaTemplates({ data: [
      { name: 'aviso_caso', language: 'es', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Hola {{1}}, su caso {{2}} avanzó' }] },
      { name: 'promo', language: 'es', status: 'REJECTED', category: 'MARKETING', components: [] },
    ] });
    expect(t).toEqual([
      expect.objectContaining({ name: 'aviso_caso', status: 'APPROVED', parameterCount: 2 }),
      expect.objectContaining({ name: 'promo', status: 'REJECTED', parameterCount: 0 }),
    ]);
  });
});

describe('Fase 8 — adaptador de correo (unidad)', () => {
  const mail = (headers: string[], body: string) => Buffer.from([...headers, '', body].join('\r\n'));
  it('exige TLS salvo servidor local de prueba; producción siempre TLS', () => {
    const cfg = { smtp: { host: '127.0.0.1', port: 3025 }, imap: { host: '127.0.0.1', port: 3143 }, username: 'u', fromAddress: 'soporte@omni.test' };
    expect(readEmailConfig(cfg, false).ok).toBe(true);
    expect(readEmailConfig({ ...cfg, smtp: { host: 'smtp.example.com', port: 587 } }, false)).toEqual({ ok: false, reason: 'EMAIL_TLS_REQUIRED' });
    expect(readEmailConfig(cfg, true)).toEqual({ ok: false, reason: 'EMAIL_TLS_REQUIRED' });
  });
  it('hilo por References / In-Reply-To y palabra clave en la primera línea', async () => {
    const p = await parseInboundEmail(mail([
      'From: Cliente <cliente@externo.test>', 'To: soporte@omni.test', 'Subject: Re: Reclamo', 'Message-ID: <c2@externo.test>',
      'In-Reply-To: <od-x@omni.test>', 'References: <c1@externo.test> <od-x@omni.test>', 'Content-Type: text/plain; charset=utf-8',
    ], 'baja\r\n\r\n> texto citado'), 'soporte@omni.test');
    expect(p.kind).toBe('MESSAGE');
    if (p.kind !== 'MESSAGE') return;
    expect(p.message.externalConversationId).toBe('<c1@externo.test>');
    expect(p.message.consentContext.optOutKeyword).toBe(true);
    expect(p.message.content.subject).toBe('Re: Reclamo');
  });
  it('rebote (DSN) con nuestro Message-ID → BOUNCE; correo propio → ignorado', async () => {
    const id = '0b6f6a2e-9a55-4b5a-8a3e-1d2f3c4b5a69';
    const dsn = await parseInboundEmail(mail([
      'From: MAILER-DAEMON@omni.test', 'To: soporte@omni.test', 'Subject: Undelivered Mail', 'Message-ID: <dsn1@omni.test>',
      'Content-Type: multipart/report; report-type=delivery-status; boundary="b"',
    ], ['--b', 'Content-Type: text/plain', '', 'No se entregó', '--b', 'Content-Type: message/delivery-status', '',
      'Status: 5.1.1', 'Diagnostic-Code: smtp; 550 5.1.1 user unknown', '--b', 'Content-Type: text/rfc822-headers', '',
      `Message-ID: ${deliveryMessageId(id, 'omni.test')}`, '--b--'].join('\r\n')), 'soporte@omni.test');
    expect(dsn).toMatchObject({ kind: 'BOUNCE', deliveryIds: [id] });
    const own = await parseInboundEmail(mail(['From: soporte@omni.test', 'Message-ID: <o@omni.test>'], 'x'), 'soporte@omni.test');
    expect(own).toEqual({ kind: 'IGNORED', reason: 'OWN_MESSAGE' });
  });
  it('errores SMTP: 4xx reintentable, 5xx permanente, autenticación', () => {
    expect(mapSmtpError({ responseCode: 451 }, 1)).toMatchObject({ retryable: true });
    expect(mapSmtpError({ responseCode: 550 }, 1)).toMatchObject({ retryable: false, code: 'SMTP_550' });
    expect(mapSmtpError({ code: 'EAUTH' }, 1)).toMatchObject({ retryable: false, code: 'AUTH_INVALID' });
    expect(mapSmtpError({ code: 'ECONNREFUSED' }, 1)).toMatchObject({ retryable: true, code: 'PROVIDER_UNAVAILABLE' });
  });
});

describe('Fase 8 — agentes por canal (capacidad lógica, sin envío)', () => {
  it('reporta formato y longitud sin recortar en silencio', () => {
    expect(checkChannelDraft(CHANNEL_AGENT_PROFILES.WHATSAPP, 'Hola, su caso avanza.')).toEqual([]);
    expect(checkChannelDraft(CHANNEL_AGENT_PROFILES.WHATSAPP, '# Título\ntexto')).toContain('CHANNEL_FORMAT_MARKDOWN_NOT_SUPPORTED');
    expect(checkChannelDraft(CHANNEL_AGENT_PROFILES.WEB_CHAT, 'x'.repeat(1001))).toContain('CHANNEL_DRAFT_TOO_LONG');
    expect(checkChannelDraft(CHANNEL_AGENT_PROFILES.EMAIL, '<p>Hola</p>')).toContain('CHANNEL_FORMAT_HTML_NOT_SUPPORTED');
    expect(CHANNEL_AGENT_PROFILES.VOICEBOT).toBeUndefined();
  });
});

describe('Fase 8 — adaptador BREVO_API (unitario)', () => {
  it('configuración: solo host oficial o stub local fuera de producción; IMAP opcional con TLS fuera de localhost', () => {
    const ok = readBrevoConfig({ fromAddress: 'soporte@omni.test' }, false);
    expect(ok.ok && ok.cfg.apiBaseUrl).toBe('https://api.brevo.com');
    expect(ok.ok && ok.cfg.inbound).toBeNull();
    expect(readBrevoConfig({ fromAddress: 'soporte@omni.test', apiBaseUrl: 'http://127.0.0.1:9999' }, false).ok).toBe(true);
    expect(readBrevoConfig({ fromAddress: 'soporte@omni.test', apiBaseUrl: 'http://127.0.0.1:9999' }, true)).toEqual({ ok: false, reason: 'BREVO_API_BASE_NOT_ALLOWED' });
    expect(readBrevoConfig({ fromAddress: 'soporte@omni.test', apiBaseUrl: 'https://api.brevo.com.evil.test' }, false).ok).toBe(false);
    expect(readBrevoConfig({ fromAddress: 'soporte@omni.test', apiBaseUrl: 'http://10.0.0.5' }, false).ok).toBe(false);
    expect(readBrevoConfig({ fromAddress: 'sin-arroba' }, false).ok).toBe(false);
    expect(readBrevoConfig({ fromAddress: 'a@omni.test', imap: { host: 'imap.omni.test', port: 143, secure: false }, username: 'a' }, false)).toEqual({ ok: false, reason: 'EMAIL_TLS_REQUIRED' });
    const withImap = readBrevoConfig({ fromAddress: 'a@omni.test', imap: { host: 'imap.omni.test', port: 993, secure: true }, username: 'a@omni.test' }, true);
    expect(withImap.ok && withImap.cfg.inbound?.imap).toEqual({ host: 'imap.omni.test', port: 993, secure: true });
  });

  it('webhook: mapeo de eventos documentados, lote, message-id sin ángulos y bajas', () => {
    const mid = '201798300811.5787683@relay.domain.com';
    const r = parseBrevoWebhook([
      { event: 'request', 'message-id': `<${mid}>`, ts_event: 1765108800 },
      { event: 'delivered', 'message-id': mid, ts_epoch: 1765108801000 },
      { event: 'click', 'message-id': mid },
      { event: 'hard_bounce', 'message-id': mid, reason: 'user unknown\r\nX-Inyectada: 1' },
      { event: 'invalid_email', 'message-id': mid },
      { event: 'blocked', 'message-id': mid },
      { event: 'error', 'message-id': mid },
      { event: 'spam', 'message-id': mid },
      { event: 'unsubscribed', 'message-id': mid },
      { event: 'soft_bounce', 'message-id': mid },
      { event: 'deferred', 'message-id': mid },
      { event: 'unique_proxy_open', 'message-id': mid },
      { event: 'delivered' },
    ], NOW);
    expect(r.statuses.map((s) => [s.status, s.error?.code ?? null])).toEqual([
      ['SENT', null], ['DELIVERED', null], ['READ', null], ['FAILED', 'BOUNCED'], ['FAILED', 'INVALID_EMAIL'], ['FAILED', 'PROVIDER_BLOCKED'], ['FAILED', 'PROVIDER_ERROR'],
    ]);
    expect(r.statuses.every((s) => s.providerMessageId === mid)).toBe(true);
    expect(r.statuses[0].occurredAt).toBe('2025-12-07T12:00:00.000Z');
    expect(r.statuses[1].occurredAt).toBe('2025-12-07T12:00:01.000Z');
    expect(r.statuses[3].error?.title).not.toMatch(/[\r\n]/);
    expect(r.optOuts.map((o) => o.reason)).toEqual(['SPAM_COMPLAINT', 'UNSUBSCRIBED']);
    expect(r.ignored).toBe(4);
    expect(new Set(r.statuses.map((s) => s.providerEventId)).size).toBe(r.statuses.length);
    expect(normalizeBrevoMessageId(' <a@b> ')).toBe('a@b');
  });

  it('errores de envío: 429 con reset, créditos, clave, 5xx', () => {
    expect(mapBrevoError(429, {}, 1, '12')).toMatchObject({ retryable: true, code: 'RATE_LIMITED', retryAfterMs: 12_000 });
    expect(mapBrevoError(400, { code: 'not_enough_credits', message: 'x' }, 1, null)).toMatchObject({ retryable: false, code: 'BREVO_INSUFFICIENT_CREDITS' });
    expect(mapBrevoError(401, { code: 'unauthorized', message: 'Key not found' }, 1, null)).toMatchObject({ retryable: false, code: 'AUTH_TOKEN_INVALID_OR_EXPIRED' });
    expect(mapBrevoError(400, { code: 'invalid_parameter', message: 'sender invalid' }, 1, null)).toMatchObject({ retryable: false, code: 'BREVO_INVALID_PARAMETER' });
    expect(mapBrevoError(503, null, 1, null)).toMatchObject({ retryable: true, code: 'PROVIDER_UNAVAILABLE' });
  });

  it('token del webhook en tiempo constante; política de correo igual a SMTP (baja bloquea)', () => {
    expect(verifyBrevoWebhookToken('abc', 'abc')).toBe(true);
    expect(verifyBrevoWebhookToken('abd', 'abc')).toBe(false);
    expect(verifyBrevoWebhookToken(undefined, 'abc')).toBe(false);
    expect(verifyBrevoWebhookToken('', '')).toBe(false);
    const f = { ...base, adapterKind: 'BREVO_API', integrationMode: 'PROVIDER_SANDBOX' };
    expect(evaluateSendPolicy(f)).toEqual({ allowed: true, reason: null });
    expect(evaluateSendPolicy({ ...f, channelConsent: 'REVOKED' })).toEqual({ allowed: false, reason: 'CONTACT_OPTED_OUT' });
    expect(evaluateSendPolicy({ ...f, integrationMode: 'PRODUCTION' })).toEqual({ allowed: false, reason: 'CHANNEL_PRODUCTION_NOT_AUTHORIZED' });
  });
});
