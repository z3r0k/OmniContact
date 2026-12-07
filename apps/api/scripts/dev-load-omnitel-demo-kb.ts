import '../src/load-env';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import request from 'supertest';
import { createConfiguredApp } from '../src/main';
import { isProductionRuntime } from '../src/ai/secrets';
import { DatabaseService } from '../src/database/database.service';
import { loginFull } from '../test/helpers/login';

/**
 * SOLO DESARROLLO. Carga la base de conocimiento SINTÉTICA «OmniTel Demo» (docs/demo/knowledge/omnitel-demo)
 * en el tenant acme-fin-co por el flujo normal de Knowledge Studio:
 *   kb.editor@acmefin.co carga (202) → worker de desarrollo: antivirus, extracción, calidad, fragmentos → BORRADOR
 *   kb.editor envía a revisión → supervisor@acmefin.co (otra persona) aprueba y publica.
 * Idempotente por título: si el documento ya existe, no se vuelve a cargar.
 */
const DIR = resolve(__dirname, '../../../docs/demo/knowledge/omnitel-demo');
const TENANT_ID = '11111111-1111-1111-1111-111111111111';
const TYPE_BY_CODE: Record<string, string> = {
  PLN: 'PRODUCT_MANUAL', FAC: 'PROCEDURE', REC: 'PROCEDURE', POR: 'PROCEDURE', ROB: 'PROCEDURE', CAN: 'POLICY',
  ROA: 'PRODUCT_MANUAL', SOP: 'TROUBLESHOOTING', PQR: 'PROCEDURE', DAT: 'POLICY', ESC: 'POLICY',
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (isProductionRuntime()) throw new Error('Este script no se ejecuta en producción');
  const app = await createConfiguredApp();
  await app.init();
  const db = app.get(DatabaseService);
  try {
    const server = app.getHttpServer();
    const editor = await loginFull(server, 'kb.editor@acmefin.co', 'acme-fin-co');
    const approver = await loginFull(server, 'supervisor@acmefin.co', 'acme-fin-co');
    const as = (t: string) => ({ post: (u: string, b?: object) => request(server).post(u).set('Authorization', `Bearer ${t}`).send(b ?? {}) });

    const files = readdirSync(DIR).filter((f) => /^\d{2}-.*\.md$/.test(f)).sort();
    const pending: Array<{ file: string; title: string; documentId: string; versionId: string }> = [];
    const results: Array<Record<string, unknown>> = [];

    for (const f of files) {
      const text = readFileSync(join(DIR, f), 'utf8');
      const title = text.split('\n')[0].replace(/^#\s*/, '').trim();
      const head = (k: string) => new RegExp(`\\|\\s*${k}\\s*\\|\\s*([^|]+)\\|`).exec(text)?.[1].trim() ?? '';
      const code = head('Código');
      const exists = await db.withTenantTx({ tenantId: TENANT_ID, correlationId: 'dev-load-omnitel' }, async (c) =>
        (await c.query(`SELECT 1 FROM knowledge.knowledge_documents d JOIN knowledge.knowledge_document_versions v ON v.document_id = d.id WHERE v.title = $1 LIMIT 1`, [title])).rowCount);
      if (exists) { results.push({ file: f, result: 'YA_EXISTE' }); continue; }
      const meta = {
        title, documentType: TYPE_BY_CODE[code.split('-')[1]] ?? 'OTHER', classification: head('Clasificación'),
        allowedRoles: ['AGENT', 'SUPERVISOR', 'AI_BOT'], allowedChannels: ['WHATSAPP', 'WEB_CHAT', 'EMAIL', 'TELEPHONY'],
        language: 'es', validFrom: '2026-12-01T00:00:00-05:00', validTo: '2027-12-31T23:59:59-05:00',
        changeSummary: `Base de conocimiento SINTÉTICA de demostración (operador ficticio OmniTel Demo), ${code}`,
      };
      const r = await request(server).post('/api/v1/knowledge/uploads').set('Authorization', `Bearer ${editor}`)
        .field('metadata', JSON.stringify(meta)).attach('file', Buffer.from(text, 'utf8'), { filename: f, contentType: 'text/markdown' });
      if (r.status !== 202) { results.push({ file: f, result: `CARGA_${r.status}`, detail: r.body?.detail ?? r.body?.message }); continue; }
      pending.push({ file: f, title, documentId: r.body.documentId, versionId: r.body.versionId });
    }

    // Espera a que el worker de desarrollo termine la ingestión (máx. 5 min)
    const deadline = Date.now() + 300_000;
    const state = new Map<string, { status: string; quality: string; av: string | null; chunks: number }>();
    while (Date.now() < deadline) {
      for (const p of pending) {
        const s = await db.withTenantTx({ tenantId: TENANT_ID, correlationId: 'dev-load-omnitel' }, async (c) =>
          (await c.query<{ status: string; quality: string; av: string | null; chunks: string }>(
            `SELECT v.status::text AS status, v.quality_status AS quality, sf.av_result AS av,
                    (SELECT count(*) FROM knowledge.document_chunks ch WHERE ch.document_version_id = v.id) AS chunks
             FROM knowledge.knowledge_document_versions v
             LEFT JOIN knowledge.knowledge_source_files sf ON sf.tenant_id = v.tenant_id AND sf.id = v.source_file_id
             WHERE v.id = $1`, [p.versionId])).rows[0]);
        state.set(p.versionId, { status: s.status, quality: s.quality, av: s.av, chunks: Number(s.chunks) });
      }
      if ([...state.values()].every((s) => s.status !== 'PROCESSING')) break;
      await sleep(3000);
    }

    for (const p of pending) {
      const s = state.get(p.versionId)!;
      if (s.status !== 'DRAFT') { results.push({ file: p.file, result: `INGESTION_${s.status}`, ...s }); continue; }
      const sub = await as(editor).post(`/api/v1/knowledge/documents/${p.documentId}/submit-review`);
      if (sub.status !== 201) { results.push({ file: p.file, result: `REVISION_${sub.status}`, detail: sub.body?.detail, ...s }); continue; }
      let ap = await as(approver).post(`/api/v1/knowledge/documents/${p.documentId}/approve`);
      if (ap.status !== 201 && s.quality === 'WARNINGS') {
        ap = await as(approver).post(`/api/v1/knowledge/documents/${p.documentId}/approve`, {
          acknowledgeQualityWarnings: true, reason: 'Documento sintético de demostración revisado; advertencias de formato aceptadas' });
      }
      if (ap.status !== 201) { results.push({ file: p.file, result: `APROBAR_${ap.status}`, detail: ap.body?.detail, ...s }); continue; }
      const pub = await as(approver).post(`/api/v1/knowledge/documents/${p.documentId}/publish`);
      results.push({ file: p.file, result: pub.status === 201 ? 'PUBLICADO' : `PUBLICAR_${pub.status}`, detail: pub.status === 201 ? undefined : pub.body?.detail, ...s });
    }
    console.log(JSON.stringify({ results }));
  } finally {
    await app.close();
  }
}

main().catch((e) => {
  console.error(JSON.stringify({ level: 'error', event: 'dev.load_omnitel.failed', error: e instanceof Error ? e.message : String(e) }));
  process.exit(1);
});
