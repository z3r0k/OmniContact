import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NOTIFICATION_CODE_TEXT, renderNotification } from '../src/modules/notifications/notifications.module';

/**
 * F13-22 — El texto de los avisos no muestra códigos del sistema. Los códigos se leen de su origen en la API,
 * no de una lista copiada: si alguien añade un tipo de alerta y no le pone texto, esta prueba falla.
 */
const SRC = join(__dirname, '../src');
const read = (f: string) => readFileSync(join(SRC, f), 'utf8');
const codesIn = (text: string) => [...text.matchAll(/'([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)'/g)].map((m) => m[1]);
const RAW = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/;

describe('F13-22 — avisos en lenguaje claro', () => {
  it('cada código que la API pone en un aviso tiene texto', () => {
    const origin = {
      kind: codesIn(read('messaging/monitors.ts').match(/kind: ('[A-Z_]+'(?: \| '[A-Z_]+')*);/)![1]),
      alertType: [
        ...codesIn(read('modules/iam/iam.module.ts').match(/alertType: '[A-Z_]+'/g)!.join(' ')),
        ...codesIn(read('modules/iam/break-glass.module.ts').match(/this\.audit\(client, [^,]+, '[A-Z_]+'/g)!.join(' ')),
      ],
      code: codesIn(read('audit/checkpoint-service.ts').match(/new AuditIntegrityError\('[A-Z_]+'/g)!.join(' ')),
    };
    expect(origin.kind.length).toBeGreaterThanOrEqual(3); // si el patrón deja de encontrarlos, la prueba no vale
    expect(origin.alertType.length).toBeGreaterThanOrEqual(5);
    expect(origin.code.length).toBeGreaterThanOrEqual(3);
    const missing = Object.entries(origin).flatMap(([field, list]) => list.filter((c) => !NOTIFICATION_CODE_TEXT[field]?.[c]).map((c) => `${field}: ${c}`));
    expect(missing).toEqual([]);
  });

  it('los avisos se leen sin códigos, también con un código desconocido', () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['MESSAGING_ALERT', { kind: 'CONSUMER_DLQ', value: 3 }],
      ['MESSAGING_ALERT', { kind: 'NUEVO_TIPO_SIN_TEXTO' }],
      ['SECURITY_ALERT', { alertType: 'MFA_RESET_BY_ADMIN' }],
      ['SECURITY_ALERT', { alertType: 'BREAK_GLASS_REQUESTED' }],
      ['SECURITY_ALERT', { alertType: 'OTRO_TIPO' }],
      ['AUDIT_INTEGRITY_ALERT', { code: 'HASH_MISMATCH', seq: 9 }],
      ['QA_APPEAL_RESOLVED', { decision: 'PARTIALLY_ADJUSTED' }],
    ];
    for (const [template, data] of cases) expect(renderNotification(template, data)).not.toMatch(RAW);
    expect(renderNotification('MESSAGING_ALERT', { kind: 'CONSUMER_DLQ' })).toBe('Alerta de mensajería: hay mensajes en cuarentena tras fallar su procesamiento.');
    expect(renderNotification('SECURITY_ALERT', { alertType: 'OTRO_TIPO' })).toBe('Alerta de seguridad: revisa la bitácora de auditoría.');
  });
});
