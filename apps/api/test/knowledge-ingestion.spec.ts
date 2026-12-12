import { INestApplication } from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseService } from '../src/database/database.service';
import { ClamdScanner } from '../src/knowledge/antivirus';
import { loadEmbeddingProvider } from '../src/knowledge/embeddings';
import { KnowledgeIngestionPipeline } from '../src/knowledge/ingestion-pipeline';
import { LocalEncryptedStore, loadKnowledgeStoreFromEnv } from '../src/knowledge/storage';
import { WorkerDb } from '../src/messaging/worker-db';
import { createConfiguredApp } from '../src/main';
import { adminTokens, freshTotp, login, loginFull } from './helpers/auth';
import { createUserWithPassword } from './helpers/users';

/** F13-21: la clave demo publicada ya no vale para cuentas nuevas; esta es solo de prueba. */
const NEW_USER_PASSWORD = 'ClaveDePrueba2026!';
import * as F from './helpers/knowledge-fixtures';

/**
 * Fase 6 — Knowledge Studio y pipeline documental con API, worker, PostgreSQL y ClamAV REALES.
 * Archivos SINTÉTICOS construidos por la prueba. El antivirus es un clamd desechable indicado
 * explícitamente con CLAMAV_TEST_HOST/CLAMAV_TEST_PORT (nunca el de desarrollo por defecto);
 * sin él, la suite se omite y así se informa.
 */
const ACME = '11111111-1111-1111-1111-111111111111';
const run = randomBytes(3).toString('hex').toUpperCase();
const marker = `ref${run.toLowerCase()}`;
const AV_PORT = process.env.CLAMAV_TEST_PORT;
const workerErrors: string[] = [];
const silent = { log: (level: string, event: string, data?: Record<string, unknown>) => {
  if (level === 'error') workerErrors.push(`${event} ${JSON.stringify(data)}`);
} };

describe.skipIf(!AV_PORT)('Fase 6 — pipeline documental (API, worker, base y ClamAV reales)', () => {
  let app: INestApplication;
  let db: DatabaseService;
  const workerDb = new WorkerDb();
  const store = loadKnowledgeStoreFromEnv() as LocalEncryptedStore;
  const scanner = new ClamdScanner(process.env.CLAMAV_TEST_HOST ?? '127.0.0.1', Number(AV_PORT), 30_000);
  const pipeline = new KnowledgeIngestionPipeline(workerDb, silent, store, scanner, loadEmbeddingProvider(), { avRetryBaseMs: 1, maxJobsPerTenant: 100 });
  let editor: string;
  let novaEditor: string;
  let approver: string;
  let agent: string;
  const doc: Record<string, { documentId: string; versionId: string; sha256: string; sourceFileId: string }> = {};

  const http = () => app.getHttpServer();
  const api = (token: string) => ({
    get: (url: string) => request(http()).get(url).set('Authorization', `Bearer ${token}`),
    post: (url: string, body?: object) => request(http()).post(url).set('Authorization', `Bearer ${token}`).send(body ?? {}),
  });
  const q = <R = any>(sql: string, params: unknown[] = []) =>
    db.withTenantTx({ tenantId: ACME, actorId: null, correlationId: `test-f6-${run}` }, async (c) => (await c.query(sql, params)).rows as R[]);
  const sqlError = async (sql: string, params: unknown[] = []) => {
    try {
      await q(sql, params);
      return null;
    } catch (err) {
      return (err as { code?: string }).code ?? 'ERR';
    }
  };
  const upload = (token: string, name: string, buf: Buffer, mime: string, meta: object, documentId?: string) =>
    request(http()).post(documentId ? `/api/v1/knowledge/documents/${documentId}/uploads` : '/api/v1/knowledge/uploads')
      .set('Authorization', `Bearer ${token}`)
      .field('metadata', JSON.stringify(meta))
      .attach('file', buf, { filename: name, contentType: mime || 'application/octet-stream' });
  const meta = (title: string, extra: object = {}) => ({ title: `${title} ${run}`, documentType: 'PROCEDURE', classification: 'INTERNAL',
    allowedRoles: ['AGENT', 'SUPERVISOR'], allowedChannels: ['WHATSAPP', 'WEB_CHAT'], ...extra });
  const countStored = (dir: string): number => {
    let n = 0;
    try {
      for (const e of readdirSync(dir)) {
        const p = join(dir, e);
        n += statSync(p).isDirectory() ? countStored(p) : 1;
      }
    } catch {
      /* carpeta aún sin crear */
    }
    return n;
  };
  const version = async (id: string) => (await q(`SELECT * FROM knowledge.knowledge_document_versions WHERE id = $1`, [id]))[0];
  const accepted = async (key: string, token: string, name: string, buf: Buffer, mime: string, m: object, documentId?: string) => {
    const r = await upload(token, name, buf, mime, m, documentId);
    expect(r.status, `${name}: ${JSON.stringify(r.body)}`).toBe(202);
    doc[key] = r.body;
    return r.body;
  };

  beforeAll(async () => {
    app = await createConfiguredApp();
    await app.init();
    db = app.get(DatabaseService);
    editor = await loginFull(http(), 'kb.editor@acmefin.co', 'acme-fin-co');
    approver = await loginFull(http(), 'supervisor@acmefin.co', 'acme-fin-co');
    agent = await loginFull(http(), 'agente1@acmefin.co', 'acme-fin-co');
    novaEditor = await novaKbEditor();
    // Tareas pendientes de corridas anteriores (base reutilizada): se procesan antes para que los conteos sean exactos
    await pipeline.runOnce();
  });

  /** Editor de conocimiento SINTÉTICO en el otro tenant (NOVA), para probar el aislamiento con permisos equivalentes. */
  async function novaKbEditor(): Promise<string> {
    const roles = await api(adminTokens().novaAdmin).get('/api/v1/admin/roles');
    let role = (roles.body.items as Array<{ id: string; code: string }>).find((r) => r.code === 'KB_EDITOR');
    if (!role) {
      const perms = await api(adminTokens().novaAdmin).get('/api/v1/admin/permissions');
      const list = (perms.body.items ?? perms.body) as Array<{ id: string; code: string }>;
      const edit = list.find((x) => x.code === 'knowledge.documents.edit')!;
      const r = await api(adminTokens().novaAdmin).post('/api/v1/admin/roles', { code: 'KB_EDITOR', name: 'Editor de conocimiento', permissionIds: [edit.id] });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      role = { id: r.body.id ?? r.body.role?.id, code: 'KB_EDITOR' };
    }
    const email = `f6.kb.${run.toLowerCase()}@novahealth.mx`;
    const created = await createUserWithPassword(http(), adminTokens().novaAdmin, { email, fullName: 'Editor KB sintético', roleIds: [role.id] }, NEW_USER_PASSWORD);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const first = await login(http(), email, 'nova-health-mx', NEW_USER_PASSWORD);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const probe = await api(first.body.accessToken).get('/api/v1/knowledge/documents?limit=1');
    if (probe.status === 200) return first.body.accessToken;
    const start = await api(first.body.accessToken).post('/api/v1/auth/mfa/enrollment');
    const confirm = await api(first.body.accessToken).post('/api/v1/auth/mfa/enrollment/confirm', { code: await freshTotp(start.body.secret) });
    expect(confirm.status, JSON.stringify(confirm.body)).toBe(201);
    return confirm.body.accessToken;
  }

  afterAll(async () => {
    if (workerErrors.length) console.error('Errores del worker durante la prueba:\n' + workerErrors.join('\n'));
    await workerDb.close();
    await app?.close();
  });

  it('carga autenticada de los ocho formatos: 202, original cifrado y verificable por hash, versión en PROCESSING', async () => {
    const anon = await request(http()).post('/api/v1/knowledge/uploads').attach('file', F.txtFile(), { filename: 'a.txt', contentType: 'text/plain' });
    expect(anon.status).toBe(401);
    const agentUp = await upload(agent, 'a.txt', F.txtFile(), 'text/plain', meta('Agente'));
    expect(agentUp.status).toBe(403);

    const pdf = F.textPdf();
    await accepted('pdf', editor, 'politica-reembolsos.pdf', pdf, 'application/pdf', meta('Reembolsos PDF'));
    await accepted('docx', editor, 'bloqueo-tarjeta.docx', await F.buildDocx({ marker }), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', meta('Bloqueo DOCX'));
    await accepted('xlsx', editor, 'tarifas.xlsx', await F.buildXlsx(), '', meta('Tarifas XLSX'));
    await accepted('pptx', editor, 'portabilidad.pptx', await F.buildPptx(), '', meta('Portabilidad PPTX'));
    await accepted('csv', editor, 'sla.csv', F.csvFile(), 'text/csv', meta('SLA CSV'));
    await accepted('txt', editor, 'cierre.txt', F.txtFile(), 'text/plain', meta('Cierre TXT'));
    await accepted('md', editor, 'cancelacion.md', F.markdownFile(), 'text/markdown', meta('Cancelación MD'));
    await accepted('html', editor, 'faq.html', F.htmlWithScript(), 'text/html', meta('FAQ HTML'));
    await accepted('secret', editor, 'interno.docx', await F.buildDocx({ marker }), '', meta('Solo supervisores', { allowedRoles: ['SUPERVISOR'] }));

    expect(doc.pdf.sha256).toBe(createHash('sha256').update(pdf).digest('hex'));
    const [sf] = await q(`SELECT * FROM knowledge.knowledge_source_files WHERE id = $1`, [doc.pdf.sourceFileId]);
    expect(sf).toMatchObject({ status: 'RECEIVED', av_result: 'PENDING', detected_format: 'PDF', storage_kind: 'DEV_LOCAL_ENCRYPTED', sha256: doc.pdf.sha256 });
    expect(sf.storage_uri.startsWith(`dev-local-encrypted://${ACME}/original/`)).toBe(true);
    // Cifrado en reposo y verificación de integridad
    const raw = readFileSync(store.physicalPath(sf.storage_uri));
    expect(raw.includes(Buffer.from('reembolsos'))).toBe(false);
    expect(createHash('sha256').update(await store.get(ACME, sf.storage_uri, sf.sha256)).digest('hex')).toBe(doc.pdf.sha256);
    const v = await version(doc.pdf.versionId);
    expect(v).toMatchObject({ status: 'PROCESSING', source_kind: 'FILE_UPLOAD', extraction_mode: 'PENDING', quality_status: 'PENDING', data_origin: 'OPERATIONAL' });
    const [job] = await q(`SELECT status, stage, source_file_id FROM knowledge.document_ingestion_jobs WHERE document_version_id = $1`, [doc.pdf.versionId]);
    expect(job).toMatchObject({ status: 'QUEUED', stage: 'AV_SCAN', source_file_id: doc.pdf.sourceFileId });
    // Sin extracción todavía: no se puede enviar a revisión
    expect((await api(editor).post(`/api/v1/knowledge/documents/${doc.pdf.documentId}/submit-review`)).status).toBe(409);
  });

  it('archivos inválidos o maliciosos: 422 con código, registro del rechazo y NADA almacenado', async () => {
    const before = countStored(process.env.KNOWLEDGE_STORE_DIR!);
    const cases: Array<[string, Buffer, string, string]> = [
      ['manual.pdf', F.exeAsPdf(), 'application/pdf', 'EXECUTABLE'],
      ['nota.txt', F.htmlWithScript(), 'text/plain', 'MIME_MISMATCH'],
      ['nota2.txt', F.txtFile(), 'application/pdf', 'MIME_MISMATCH'],
      ['macro.docm', await F.buildDocx(), '', 'ACTIVE_CONTENT_MACRO'],
      ['macro-oculta.docx', await F.buildDocx({ macro: true }), '', 'ACTIVE_CONTENT_MACRO'],
      ['js.pdf', F.javascriptPdf(), 'application/pdf', 'ACTIVE_CONTENT_PDF_JAVASCRIPT'],
      ['bomba.docx', await F.buildDocx({ bombBytes: 5_000_000 }), '', 'DECOMPRESSION_BOMB'],
      ['truncado.docx', (await F.buildDocx()).subarray(0, 600), '', 'CORRUPT_CONTAINER'],
    ];
    for (const [name, buf, mime, code] of cases) {
      const r = await upload(editor, name, buf, mime, meta(`Rechazo ${name}`));
      expect(r.status, `${name}: ${JSON.stringify(r.body)}`).toBe(422);
      expect(r.body.code, name).toBe(code);
      const [sf] = await q(`SELECT status, rejection_code, storage_uri, sha256, av_result FROM knowledge.knowledge_source_files WHERE id = $1`,
        [r.body.extensions?.sourceFileId]);
      expect(sf, name).toMatchObject({ status: 'REJECTED', rejection_code: code, storage_uri: null, av_result: 'NOT_SCANNED',
        sha256: createHash('sha256').update(buf).digest('hex') });
    }
    expect(countStored(process.env.KNOWLEDGE_STORE_DIR!)).toBe(before);
    // ACL explícita obligatoria y documentos de demostración no versionables por carga
    const noAcl = await upload(editor, 'a.txt', F.txtFile(), 'text/plain', { title: `Sin ACL ${run}` });
    expect(noAcl.status).toBe(400);
    const [seed] = await q<{ id: string }>(`SELECT id FROM knowledge.knowledge_documents WHERE data_origin = 'SEED_DEMO' LIMIT 1`);
    expect((await upload(editor, 'a.txt', F.txtFile(), 'text/plain', {}, seed.id)).status).toBe(409);
  });

  it('archivos ocultos dentro de la carga: EICAR detectado por ClamAV → cuarentena y versión revocada', async () => {
    await accepted('eicar', editor, 'eicar.txt', F.EICAR(), 'text/plain', meta('EICAR'));
    await accepted('corrupt', editor, 'corrupto.pdf', F.corruptPdf(), 'application/pdf', meta('PDF corrupto'));
    await accepted('scanned', editor, 'escaneado.pdf', F.scannedPdf(), 'application/pdf', meta('PDF escaneado'));
    const r = await pipeline.runOnce();
    expect(workerErrors, workerErrors.join('\n')).toHaveLength(0);
    expect(r.quarantined).toBe(1);
    expect(r.ready).toBe(9);
    expect(r.blocked).toBe(2);
    const [sf] = await q(`SELECT status, av_result, av_signature, av_engine, av_engine_version FROM knowledge.knowledge_source_files WHERE id = $1`, [doc.eicar.sourceFileId]);
    expect(sf).toMatchObject({ status: 'QUARANTINED', av_result: 'INFECTED', av_engine: 'CLAMAV' });
    expect(sf.av_signature).toMatch(/Eicar/i);
    expect(sf.av_engine_version).toMatch(/^ClamAV /);
    expect(await version(doc.eicar.versionId)).toMatchObject({ status: 'REVOKED', quality_status: 'BLOCKED', extraction_mode: 'NOT_EXTRACTED' });
    const [job] = await q(`SELECT status, av_scan_result FROM knowledge.document_ingestion_jobs WHERE document_version_id = $1`, [doc.eicar.versionId]);
    expect(job).toMatchObject({ status: 'QUARANTINED', av_scan_result: 'INFECTED' });
    expect((await q(`SELECT 1 FROM knowledge.document_chunks WHERE document_version_id = $1`, [doc.eicar.versionId]))).toHaveLength(0);
    expect((await api(editor).post(`/api/v1/knowledge/versions/${doc.eicar.versionId}/original/download-grant`)).status).toBe(409);
    const audit = await q(`SELECT action FROM audit.audit_events WHERE resource_id = $1 AND action = 'KNOWLEDGE_FILE_QUARANTINED'`, [doc.eicar.sourceFileId]);
    expect(audit).toHaveLength(1);
  });

  it('extracción con estructura y localizadores verificables; archivos limpios marcados por el antivirus', async () => {
    for (const k of ['pdf', 'docx', 'xlsx', 'pptx', 'csv', 'txt', 'md', 'html']) {
      const v = await version(doc[k].versionId);
      expect(v, k).toMatchObject({ status: 'DRAFT', extraction_mode: 'TEXT_EXTRACTION', embedding_model_version: 'DEV_DETERMINISTIC_1536_V0', ocr_applied: false });
      expect(['PASSED', 'WARNINGS'], k).toContain(v.quality_status);
      expect(v.markdown_uri.startsWith('dev-local-encrypted://')).toBe(true);
      const [sf] = await q(`SELECT status, av_result FROM knowledge.knowledge_source_files WHERE id = $1`, [doc[k].sourceFileId]);
      expect(sf, k).toEqual({ status: 'CLEAN', av_result: 'CLEAN' });
      const arts = await q<{ artifact_type: string }>(`SELECT artifact_type FROM knowledge.document_extraction_artifacts WHERE document_version_id = $1`, [doc[k].versionId]);
      expect(arts.map((a) => a.artifact_type).sort(), k).toEqual(['MARKDOWN', 'PII_REPORT', 'QUALITY_REPORT', 'STRUCTURE_JSON']);
    }
    const chunks = async (k: string) => q(`SELECT * FROM knowledge.document_chunks WHERE document_version_id = $1 ORDER BY chunk_index`, [doc[k].versionId]);
    expect((await chunks('pdf')).map((c) => c.page_number)).toEqual(expect.arrayContaining([1, 2]));
    const x = (await chunks('xlsx')).find((c) => c.sheet_name === 'Tarifas');
    expect(x).toMatchObject({ cell_range: 'A2:D4', table_identifier: 'Tarifas!T1' });
    expect((await chunks('pptx')).find((c) => c.table_identifier === 'T1')?.slide_number).toBe(2);
    expect((await chunks('csv'))[0].cell_range).toBe('A2:C4');
    expect((await chunks('docx')).some((c) => c.table_identifier === 'T1' && c.content_text.includes('| Canal | Tiempo objetivo |'))).toBe(true);
    // La ACL de cada fragmento es la de su versión y no se mezclan versiones ni tenants
    const secret = await chunks('secret');
    expect(secret.length).toBeGreaterThan(0);
    expect(secret.every((c) => c.allowed_roles.join() === 'SUPERVISOR' && c.tenant_id === ACME && c.document_version_id === doc.secret.versionId)).toBe(true);
    const [emb] = await q(`SELECT DISTINCT e.embedding_model_version, m.is_production FROM knowledge.document_chunk_embeddings e
      JOIN knowledge.embedding_models m ON m.code = e.embedding_model_version WHERE e.document_version_id = $1`, [doc.pdf.versionId]);
    expect(emb).toEqual({ embedding_model_version: 'DEV_DETERMINISTIC_1536_V0', is_production: false });
  });

  it('calidad: PDF escaneado «requiere OCR» y PDF corrupto quedan BLOQUEADOS y no pueden enviarse a revisión', async () => {
    for (const [k, code] of [['scanned', 'OCR_REQUIRED'], ['corrupt', 'CORRUPT_STRUCTURE']] as const) {
      const v = await version(doc[k].versionId);
      expect(v, k).toMatchObject({ status: 'DRAFT', quality_status: 'BLOCKED', extraction_mode: 'NOT_EXTRACTED' });
      expect(v.quality_findings.map((f: { code: string }) => f.code), k).toContain(code);
      expect((await q(`SELECT 1 FROM knowledge.document_chunks WHERE document_version_id = $1`, [doc[k].versionId])), k).toHaveLength(0);
      const s = await api(editor).post(`/api/v1/knowledge/documents/${doc[k].documentId}/submit-review`);
      expect(s.status, k).toBe(409);
    }
    const review = await api(editor).get(`/api/v1/knowledge/versions/${doc.scanned.versionId}/review`);
    expect(review.status).toBe(200);
    expect(review.body.version.extraction_mode).toBe('NOT_EXTRACTED');
    expect(review.body.sourceFile).toMatchObject({ status: 'CLEAN', av_result: 'CLEAN', detected_format: 'PDF' });
    // Una nueva carga reemplaza el borrador bloqueado (que queda REVOCADO, sin borrarse)
    const replaced = await accepted('scanned2', editor, 'texto.pdf', F.textPdf(), 'application/pdf', {}, doc.scanned.documentId);
    expect(replaced.versionNumber).toBe(2);
    expect((await version(doc.scanned.versionId)).status).toBe('REVOKED');
    const v2 = await version(replaced.versionId);
    expect(v2.supersedes_version_id).toBe(doc.scanned.versionId);
    expect(v2.allowed_roles).toEqual(['AGENT', 'SUPERVISOR']);
    expect((await pipeline.runOnce()).ready).toBe(1);
    expect(await version(replaced.versionId)).toMatchObject({ status: 'DRAFT', quality_status: 'PASSED', extraction_mode: 'TEXT_EXTRACTION' });
  });

  it('revisión: original frente a Markdown, unidades por hoja, hallazgos y embeddings marcados como pendientes', async () => {
    const r = await api(approver).get(`/api/v1/knowledge/versions/${doc.xlsx.versionId}/review`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.originalUnits.map((u: { label: string }) => u.label)).toEqual(expect.arrayContaining(['Hoja «Tarifas»']));
    expect(r.body.markdown).toContain('| Plan | Cargo mensual | Impuesto | Total |');
    expect(r.body.version.quality_findings.map((f: { code: string }) => f.code)).toContain('HIDDEN_SHEETS');
    expect(r.body.embeddings).toMatchObject({ model: 'DEV_DETERMINISTIC_1536_V0', isProduction: false });
    expect(r.body.embeddings.notice).toMatch(/pendiente/);
    expect(r.body.chunks[0]).toHaveProperty('locator_metadata');
    const audit = await q(`SELECT 1 FROM audit.audit_events WHERE action = 'KNOWLEDGE_VERSION_REVIEWED' AND resource_id = $1`, [doc.xlsx.versionId]);
    expect(audit.length).toBeGreaterThan(0);
    expect((await api(agent).get(`/api/v1/knowledge/versions/${doc.xlsx.versionId}/review`)).status).toBe(403);
    expect((await api(novaEditor).get(`/api/v1/knowledge/versions/${doc.xlsx.versionId}/review`)).status).toBe(404);
  });

  it('aprobación con SoD y calidad: advertencias exigen reconocimiento con motivo; publicación inmutable', async () => {
    // DOCX sin advertencias
    expect((await api(editor).post(`/api/v1/knowledge/documents/${doc.docx.documentId}/submit-review`)).status).toBe(201);
    expect((await api(editor).post(`/api/v1/knowledge/documents/${doc.docx.documentId}/approve`)).status).toBe(403);
    expect((await api(approver).post(`/api/v1/knowledge/documents/${doc.docx.documentId}/approve`)).status).toBe(201);
    expect((await api(approver).post(`/api/v1/knowledge/documents/${doc.docx.documentId}/publish`)).status).toBe(201);
    // XLSX con advertencias (hoja oculta)
    expect((await api(editor).post(`/api/v1/knowledge/documents/${doc.xlsx.documentId}/submit-review`)).status).toBe(201);
    const noAck = await api(approver).post(`/api/v1/knowledge/documents/${doc.xlsx.documentId}/approve`);
    expect(noAck.status, JSON.stringify(noAck.body)).toBe(409);
    expect((await api(approver).post(`/api/v1/knowledge/documents/${doc.xlsx.documentId}/approve`, { acknowledgeQualityWarnings: true })).status).toBe(400);
    const ack = await api(approver).post(`/api/v1/knowledge/documents/${doc.xlsx.documentId}/approve`,
      { acknowledgeQualityWarnings: true, reason: 'La hoja oculta es una nota sintética sin datos operativos' });
    expect(ack.status, JSON.stringify(ack.body)).toBe(201);
    expect(ack.body.quality_acknowledged_by).toBeTruthy();
    expect((await api(approver).post(`/api/v1/knowledge/documents/${doc.xlsx.documentId}/publish`)).status).toBe(201);
    // Solo supervisores
    await api(editor).post(`/api/v1/knowledge/documents/${doc.secret.documentId}/submit-review`);
    await api(approver).post(`/api/v1/knowledge/documents/${doc.secret.documentId}/approve`);
    expect((await api(approver).post(`/api/v1/knowledge/documents/${doc.secret.documentId}/publish`)).status).toBe(201);
    // Inmutabilidad: ni contenido, ni ACL, ni archivo fuente de una versión publicada
    expect(await sqlError(`UPDATE knowledge.knowledge_document_versions SET content_markdown = 'alterado' WHERE id = $1`, [doc.docx.versionId])).not.toBeNull();
    expect(await sqlError(`UPDATE knowledge.knowledge_document_versions SET allowed_roles = ARRAY['AGENT'] WHERE id = $1`, [doc.secret.versionId])).not.toBeNull();
    expect(await sqlError(`DELETE FROM knowledge.document_chunks WHERE document_version_id = $1`, [doc.docx.versionId])).not.toBeNull();
    expect(await sqlError(`UPDATE knowledge.document_chunks SET allowed_roles = ARRAY['AGENT'] WHERE document_version_id = $1`, [doc.secret.versionId])).not.toBeNull();
  });

  it('ACL cruzada en la recuperación: el agente no obtiene documentos solo de supervisores', async () => {
    // La base de pruebas es persistente y acumula copias casi idénticas de estos documentos. Con términos
    // genéricos, la fusión RRF favorece a las copias viejas (puntúan en las ramas léxica y vectorial) y las
    // de esta corrida pueden quedar fuera del top-N. El marcador único solo coincide léxicamente con los
    // documentos de esta ejecución, así que la prueba mide la ACL y no el orden entre duplicados.
    const term = marker;
    const asSup = await api(approver).get(`/api/v1/knowledge/search?q=${encodeURIComponent(term)}&channelType=WHATSAPP&limit=20`);
    expect(asSup.status).toBe(200);
    expect(asSup.body.embeddingIsProduction).toBe(false);
    const supDocs = asSup.body.results.map((r: { document_id: string }) => r.document_id);
    expect(supDocs).toEqual(expect.arrayContaining([doc.docx.documentId, doc.secret.documentId]));
    const asAgent = await api(agent).get(`/api/v1/knowledge/search?q=${encodeURIComponent(term)}&channelType=WHATSAPP&limit=20`);
    const agentDocs = asAgent.body.results.map((r: { document_id: string }) => r.document_id);
    expect(agentDocs).toContain(doc.docx.documentId);
    expect(agentDocs).not.toContain(doc.secret.documentId);
    const hit = asAgent.body.results.find((r: { document_id: string }) => r.document_id === doc.docx.documentId);
    expect(hit.version_number).toBe(1);
    // Otro tenant no ve nada
    const nova = await api(novaEditor).get(`/api/v1/knowledge/search?q=${encodeURIComponent(term)}&limit=20`);
    expect(nova.status).toBe(200);
    expect(nova.body.results.map((r: { document_id: string }) => r.document_id)).not.toContain(doc.docx.documentId);
  });

  it('descarga del original: enlace de un solo uso, cabeceras seguras, hash verificable; sin autorización no hay enlace', async () => {
    expect((await api(agent).post(`/api/v1/knowledge/versions/${doc.docx.versionId}/original/download-grant`)).status).toBe(403);
    expect((await api(novaEditor).post(`/api/v1/knowledge/versions/${doc.docx.versionId}/original/download-grant`)).status).toBe(404);
    const [seedV] = await q<{ id: string }>(`SELECT id FROM knowledge.knowledge_document_versions WHERE data_origin = 'SEED_DEMO' LIMIT 1`);
    expect((await api(approver).post(`/api/v1/knowledge/versions/${seedV.id}/original/download-grant`)).status).toBe(404);

    const g = await api(editor).post(`/api/v1/knowledge/versions/${doc.docx.versionId}/original/download-grant`);
    expect(g.status, JSON.stringify(g.body)).toBe(201);
    expect(g.body).toMatchObject({ singleUse: true, sha256: doc.docx.sha256, fileName: 'bloqueo-tarjeta.docx' });
    expect(new Date(g.body.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(300_000 + 5_000);
    const d = await request(http()).get(g.body.url).buffer(true).parse((res, cb) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => cb(null, Buffer.concat(parts)));
    });
    expect(d.status).toBe(200);
    expect(createHash('sha256').update(d.body as Buffer).digest('hex')).toBe(doc.docx.sha256);
    expect(d.headers['x-content-sha256']).toBe(doc.docx.sha256);
    expect(d.headers['content-type']).toBe('application/octet-stream');
    expect(d.headers['content-disposition']).toMatch(/^attachment;/);
    expect(d.headers['x-content-type-options']).toBe('nosniff');
    expect(d.headers['content-security-policy']).toContain('sandbox');
    expect(d.headers['cache-control']).toBe('no-store');
    expect((await request(http()).get(g.body.url)).status).toBe(410);
    expect((await request(http()).get(`/api/v1/knowledge/downloads/${randomBytes(32).toString('base64url')}`)).status).toBe(404);
    expect((await request(http()).get('/api/v1/knowledge/downloads/..%2F..%2Fetc')).status).toBe(404);
    const audit = await q(`SELECT after_redacted FROM audit.audit_events WHERE action = 'KNOWLEDGE_ORIGINAL_DOWNLOADED' AND resource_id = $1`, [g.body.grantId]);
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0])).not.toContain('bloqueo-tarjeta');
    // Enlace vencido
    const token = randomBytes(32).toString('base64url');
    const [me] = await q<{ id: string }>(`SELECT id FROM iam.users WHERE email = 'kb.editor@acmefin.co'`);
    await q(`INSERT INTO knowledge.knowledge_download_grants (tenant_id, document_version_id, object_kind, storage_uri, file_name, sha256, granted_to,
               token_sha256, created_at, expires_at)
             SELECT $1, $2, 'ORIGINAL', original_storage_uri, 'x.docx', original_sha256, $3, $4, now() - interval '10 minutes', now() - interval '1 second'
               FROM knowledge.knowledge_document_versions WHERE id = $2`,
      [ACME, doc.docx.versionId, me.id, createHash('sha256').update(token).digest('hex')]);
    expect((await request(http()).get(`/api/v1/knowledge/downloads/${token}`)).status).toBe(410);
    // Las concesiones no se reutilizan ni se borran
    expect(await sqlError(`UPDATE knowledge.knowledge_download_grants SET consumed_at = NULL WHERE id = $1`, [g.body.grantId])).not.toBeNull();
    expect(await sqlError(`DELETE FROM knowledge.knowledge_download_grants WHERE id = $1`, [g.body.grantId])).not.toBeNull();
  });

  it('revocación: los fragmentos y embeddings dejan de recuperarse de inmediato (no hay caché)', async () => {
    const term = 'tarifas plan premium cargo mensual';
    const before = await api(approver).get(`/api/v1/knowledge/search?q=${encodeURIComponent(term)}&channelType=WHATSAPP&limit=20`);
    expect(before.body.results.map((r: { document_id: string }) => r.document_id)).toContain(doc.xlsx.documentId);
    const rv = await api(approver).post(`/api/v1/knowledge/documents/${doc.xlsx.documentId}/revoke`, { reason: 'Tarifas sintéticas reemplazadas' });
    expect(rv.status).toBe(201);
    expect(rv.body.status).toBe('REVOKED');
    const act = await q(`SELECT count(*) FILTER (WHERE is_active)::int AS active FROM knowledge.document_chunks WHERE document_version_id = $1`, [doc.xlsx.versionId]);
    expect(act[0].active).toBe(0);
    const emb = await q(`SELECT count(*) FILTER (WHERE is_active)::int AS active FROM knowledge.document_chunk_embeddings WHERE document_version_id = $1`, [doc.xlsx.versionId]);
    expect(emb[0].active).toBe(0);
    const after = await api(approver).get(`/api/v1/knowledge/search?q=${encodeURIComponent(term)}&channelType=WHATSAPP&limit=20`);
    expect(after.body.results.map((r: { document_id: string }) => r.document_id)).not.toContain(doc.xlsx.documentId);
    expect(await sqlError(`UPDATE knowledge.document_chunks SET is_active = true WHERE document_version_id = $1`, [doc.xlsx.versionId])).not.toBeNull();
  });

  it('vigencia: una versión publicada vence (worker) y deja de recuperarse; no se publica algo ya vencido', async () => {
    const validTo = new Date(Date.now() + 15_000).toISOString();
    await accepted('exp', editor, 'temporal.md', Buffer.from(`# Promoción temporal ${run}\n\nPromoción sintética de temporada zafiro${run.toLowerCase()} con vigencia corta para pruebas.\n`),
      'text/markdown', meta('Promoción temporal', { validTo }));
    expect((await pipeline.runOnce()).ready).toBe(1);
    await api(editor).post(`/api/v1/knowledge/documents/${doc.exp.documentId}/submit-review`);
    await api(approver).post(`/api/v1/knowledge/documents/${doc.exp.documentId}/approve`);
    expect((await api(approver).post(`/api/v1/knowledge/documents/${doc.exp.documentId}/publish`)).status).toBe(201);
    const term = `promoción temporada zafiro${run.toLowerCase()}`;
    const found = await api(agent).get(`/api/v1/knowledge/search?q=${encodeURIComponent(term)}&channelType=WHATSAPP`);
    expect(found.body.results.map((r: { document_id: string }) => r.document_id)).toContain(doc.exp.documentId);
    await new Promise((r) => setTimeout(r, Math.max(0, new Date(validTo).getTime() - Date.now() + 500)));
    // Aun antes del worker, la búsqueda ya filtra por vigencia
    const filtered = await api(agent).get(`/api/v1/knowledge/search?q=${encodeURIComponent(term)}&channelType=WHATSAPP`);
    expect(filtered.body.results.map((r: { document_id: string }) => r.document_id)).not.toContain(doc.exp.documentId);
    expect((await pipeline.runOnce()).expired).toBeGreaterThanOrEqual(1);
    expect((await version(doc.exp.versionId)).status).toBe('EXPIRED');
    const act = await q(`SELECT count(*) FILTER (WHERE is_active)::int AS active FROM knowledge.document_chunks WHERE document_version_id = $1`, [doc.exp.versionId]);
    expect(act[0].active).toBe(0);
    // Publicar con vigencia ya terminada: bloqueado por la base
    await accepted('exp2', editor, 'vencido.md', Buffer.from(`# Vencido ${run}\n\nContenido sintético cuya vigencia termina antes de publicarse.\n`), 'text/markdown',
      meta('Vencido', { validTo: new Date(Date.now() + 4_000).toISOString() }));
    await pipeline.runOnce();
    await api(editor).post(`/api/v1/knowledge/documents/${doc.exp2.documentId}/submit-review`);
    await api(approver).post(`/api/v1/knowledge/documents/${doc.exp2.documentId}/approve`);
    await new Promise((r) => setTimeout(r, 4_500));
    expect((await api(approver).post(`/api/v1/knowledge/documents/${doc.exp2.documentId}/publish`)).status).toBe(409);
  });

  it('antivirus no disponible: falla cerrado (sin extracción) y reintenta; con clamd disponible continúa', async () => {
    await accepted('noav', editor, 'sin-av.txt', F.txtFile(), 'text/plain', meta('Sin antivirus'));
    // El reintento debe vencer después de que termine esta pasada: con 1 ms, según la velocidad de la máquina, se podía
    // reclamarlo en la misma pasada hasta agotar los intentos
    const RETRY_MS = 1_000;
    const down = new KnowledgeIngestionPipeline(workerDb, silent, store, new ClamdScanner('127.0.0.1', 1, 2_000), loadEmbeddingProvider(), { avRetryBaseMs: RETRY_MS });
    expect((await down.runOnce()).avUnavailable).toBeGreaterThanOrEqual(1);
    const [sf] = await q(`SELECT status, av_result FROM knowledge.knowledge_source_files WHERE id = $1`, [doc.noav.sourceFileId]);
    expect(sf).toEqual({ status: 'SCANNING', av_result: 'UNAVAILABLE' });
    expect(await version(doc.noav.versionId)).toMatchObject({ status: 'PROCESSING', extraction_mode: 'PENDING' });
    expect(await q(`SELECT 1 FROM knowledge.document_chunks WHERE document_version_id = $1`, [doc.noav.versionId])).toHaveLength(0);
    const [job] = await q(`SELECT status, attempts FROM knowledge.document_ingestion_jobs WHERE document_version_id = $1`, [doc.noav.versionId]);
    expect(job).toEqual({ status: 'QUEUED', attempts: 1 });
    await new Promise((r) => setTimeout(r, RETRY_MS + 200));
    await pipeline.runOnce();
    expect(await version(doc.noav.versionId)).toMatchObject({ status: 'DRAFT', quality_status: 'PASSED' });
  });

  it('límite de recursos del extractor: la tarea queda BLOQUEADA con el motivo, sin afectar al worker', async () => {
    await accepted('limit', editor, 'limite.xlsx', await F.buildXlsx(), '', meta('Límite'));
    const tight = new KnowledgeIngestionPipeline(workerDb, silent, store, scanner, loadEmbeddingProvider(), { isolation: { timeoutMs: 5, maxHeapMb: 256 } });
    expect((await tight.runOnce()).blocked).toBeGreaterThanOrEqual(1);
    const v = await version(doc.limit.versionId);
    expect(v).toMatchObject({ status: 'DRAFT', quality_status: 'BLOCKED', extraction_mode: 'NOT_EXTRACTED' });
    expect(v.quality_findings[0].code).toBe('EXTRACTION_RESOURCE_LIMIT');
  });

  it('Markdown manual: original cifrado con hash, extracción MANUAL y calidad evaluada; el seed queda marcado como demo', async () => {
    const content = `# Guía manual ${run}\n\nTexto sintético redactado en Knowledge Studio para verificar el almacenamiento del original.`;
    const r = await api(editor).post('/api/v1/knowledge/documents', { title: `Manual ${run}`, contentMarkdown: content, allowedRoles: ['AGENT'] });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.quality.status).toBe('PASSED');
    expect(r.body.version).toMatchObject({ source_kind: 'MANUAL_MARKDOWN', extraction_mode: 'MANUAL', quality_status: 'PASSED',
      original_sha256: createHash('sha256').update(content).digest('hex') });
    expect((await store.get(ACME, r.body.version.original_storage_uri, r.body.version.original_sha256)).toString('utf8')).toBe(content);
    const list = await api(editor).get('/api/v1/knowledge/documents?origin=SEED_DEMO&limit=100');
    expect(list.body.items.length).toBeGreaterThan(0);
    expect(list.body.items.every((i: { is_demo: boolean; extraction_mode: string }) => i.is_demo && i.extraction_mode === 'LEGACY_UNVERIFIED')).toBe(true);
    const [jobs] = await q(`SELECT count(*) FILTER (WHERE av_scan_result = 'NOT_EXECUTED_SEED')::int AS seed, count(*) FILTER (WHERE data_origin = 'SEED_DEMO' AND av_scan_result = 'CLEAN')::int AS fake
                              FROM knowledge.document_ingestion_jobs`);
    expect(jobs.seed).toBeGreaterThan(0);
    expect(jobs.fake).toBe(0);
  });
});
