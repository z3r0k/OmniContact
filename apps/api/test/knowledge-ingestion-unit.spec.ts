import { createHash, randomBytes } from 'crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { assessQuality, chunkBlocks } from '../src/knowledge/document-model';
import { extractMarkdown } from '../src/knowledge/extractors';
import { DEFAULT_INSPECTION_LIMITS, inspectUpload } from '../src/knowledge/inspection';
import { runExtractionIsolated } from '../src/knowledge/isolate';
import { LocalEncryptedStore, StorageIntegrityError } from '../src/knowledge/storage';
import * as F from './helpers/knowledge-fixtures';

/**
 * Fase 6 — validación de archivos, extracción aislada, localizadores, calidad y almacenamiento cifrado.
 * Todo con fixtures SINTÉTICAS construidas en memoria; la extracción corre en el proceso aislado real.
 */
const inspect = (buf: Buffer, name: string, mime = '') => inspectUpload(buf, name, mime, DEFAULT_INSPECTION_LIMITS);

async function extract(buf: Buffer, name: string, mime = '') {
  const i = inspect(buf, name, mime);
  expect(i.accepted, `${name}: ${i.rejection?.code}`).toBe(true);
  const o = await runExtractionIsolated(i.format, buf);
  if (!o.ok) throw new Error(`${name}: ${o.code} ${o.message}`);
  return { result: o.result, quality: assessQuality(o.result, false), chunks: chunkBlocks('Prueba', o.result.blocks) };
}

describe('Fase 6 — validación estructural de cargas (MIME real, extensión, contenido activo, bombas)', () => {
  it.each([
    ['ejecutable disfrazado de PDF', () => F.exeAsPdf(), 'manual.pdf', 'application/pdf', 'EXECUTABLE'],
    ['HTML disfrazado de texto', () => F.htmlWithScript(), 'nota.txt', 'text/plain', 'MIME_MISMATCH'],
    ['texto declarado como PDF', () => F.txtFile(), 'nota.txt', 'application/pdf', 'MIME_MISMATCH'],
    ['PDF con extensión .docx', () => F.textPdf(), 'politica.docx', '', 'MIME_MISMATCH'],
    ['PDF con JavaScript', () => F.javascriptPdf(), 'politica.pdf', 'application/pdf', 'ACTIVE_CONTENT_PDF_JAVASCRIPT'],
    ['archivo vacío', () => Buffer.alloc(0), 'vacio.txt', 'text/plain', 'EMPTY_FILE'],
    ['extensión no admitida', () => F.txtFile(), 'script.sh', 'text/plain', 'UNSUPPORTED_EXTENSION'],
  ])('rechaza %s', (_label, build, name, mime, code) => {
    const r = inspect(build(), name, mime);
    expect(r.accepted).toBe(false);
    expect(r.rejection?.code).toBe(code);
  });

  it('rechaza macros por extensión (.docm) y por contenido (vbaProject.bin dentro de un .docx)', async () => {
    expect(inspect(await F.buildDocx(), 'proc.docm').rejection?.code).toBe('ACTIVE_CONTENT_MACRO');
    const r = inspect(await F.buildDocx({ macro: true }), 'proc.docx');
    expect(r.accepted).toBe(false);
    expect(r.rejection?.code).toBe('ACTIVE_CONTENT_MACRO');
    expect(r.activeContent.map((f) => f.code)).toContain('ACTIVE_CONTENT_MACRO');
  });

  it('rechaza plantilla remota, bomba de descompresión y contenedor truncado sin descomprimirlos', async () => {
    expect(inspect(await F.buildDocx({ remoteTemplate: true }), 'p.docx').rejection?.code).toBe('ACTIVE_CONTENT_REMOTE_TEMPLATE');
    const bomb = await F.buildDocx({ bombBytes: 5_000_000 });
    expect(bomb.length).toBeLessThan(100_000);
    expect(inspect(bomb, 'b.docx').rejection?.code).toBe('DECOMPRESSION_BOMB');
    const big = await F.buildDocx({ bombBytes: 120_000_000 });
    expect(inspect(big, 'b.docx').rejection?.code).toBe('DECOMPRESSION_BOMB');
    expect(inspect((await F.buildDocx()).subarray(0, 600), 't.docx').rejection?.code).toBe('CORRUPT_CONTAINER');
  });

  it('rechaza archivos mayores al límite configurado', () => {
    const r = inspectUpload(Buffer.alloc(2048, 0x61), 'grande.txt', 'text/plain', { ...DEFAULT_INSPECTION_LIMITS, maxBytes: 1024 });
    expect(r.rejection?.code).toBe('FILE_TOO_LARGE');
  });

  it('acepta los ocho formatos con su tipo real y nombre saneado', async () => {
    const cases: Array<[Buffer, string, string]> = [
      [F.textPdf(), '../../etc/Política final.pdf', 'PDF'], [await F.buildDocx(), 'p.docx', 'DOCX'], [await F.buildXlsx(), 't.xlsx', 'XLSX'],
      [await F.buildPptx(), 'c.pptx', 'PPTX'], [F.csvFile(), 'm.csv', 'CSV'], [F.txtFile(), 'c.txt', 'TXT'], [F.markdownFile(), 'g.md', 'MARKDOWN'],
      [F.htmlWithScript(), 'faq.html', 'HTML'],
    ];
    for (const [buf, name, format] of cases) {
      const r = inspect(buf, name);
      expect(r.accepted, `${name}: ${r.rejection?.code}`).toBe(true);
      expect(r.format).toBe(format);
      expect(r.safeFileName).not.toContain('/');
    }
  });
});

describe('Fase 6 — extracción en proceso aislado con estructura y localizadores', () => {
  it('PDF con texto: páginas, títulos y localizador de página', async () => {
    const { result, quality, chunks } = await extract(F.textPdf(), 'p.pdf', 'application/pdf');
    expect(result.mode).toBe('TEXT_EXTRACTION');
    expect(result.parser).toBe('pdfjs-dist');
    expect(result.units.map((u) => u.id)).toEqual(['page-1', 'page-2']);
    expect(result.blocks.filter((b) => b.kind === 'heading').map((b) => b.text)).toEqual(['Politica de reembolsos sintetica', 'Excepciones']);
    expect(quality.status).toBe('PASSED');
    expect(chunks.map((c) => c.pageNumber)).toContain(1);
    expect(chunks.map((c) => c.pageNumber)).toContain(2);
  });

  it('PDF escaneado: «requiere OCR», NO extraído y bloqueado (sin OCR en esta fase)', async () => {
    const { result, quality, chunks } = await extract(F.scannedPdf(), 's.pdf', 'application/pdf');
    expect(result.mode).toBe('NOT_EXTRACTED');
    expect(quality.status).toBe('BLOCKED');
    expect(quality.extractionMode).toBe('NOT_EXTRACTED');
    expect(quality.findings.find((f) => f.code === 'OCR_REQUIRED')?.severity).toBe('BLOCKER');
    expect(chunks).toHaveLength(0);
  });

  it('PDF corrupto: el proceso aislado informa CORRUPT_STRUCTURE sin afectar al llamador', async () => {
    const o = await runExtractionIsolated('PDF', F.corruptPdf());
    expect(o.ok).toBe(false);
    if (!o.ok) expect(o.code).toBe('CORRUPT_STRUCTURE');
  });

  it('DOCX: títulos, listas y tabla con cabecera (T1)', async () => {
    const { result, chunks } = await extract(await F.buildDocx(), 'p.docx');
    const kinds = result.blocks.map((b) => b.kind);
    expect(kinds).toEqual(expect.arrayContaining(['heading', 'paragraph', 'list', 'table']));
    const table = result.blocks.find((b) => b.kind === 'table')!;
    expect(table.header).toEqual(['Canal', 'Tiempo objetivo']);
    expect(table.rows).toHaveLength(3);
    expect(chunks.find((c) => c.tableIdentifier === 'T1')?.content).toContain('| Canal | Tiempo objetivo |');
  });

  it('XLSX: hoja, rango A1, valores almacenados de fórmulas y hoja oculta advertida', async () => {
    const { result, quality, chunks } = await extract(await F.buildXlsx(), 't.xlsx');
    const t = chunks.find((c) => c.sheetName === 'Tarifas')!;
    expect(t.cellRange).toBe('A2:D4');
    expect(t.content).toContain('41.65');
    expect(quality.status).toBe('WARNINGS');
    expect(quality.findings.map((f) => f.code)).toEqual(expect.arrayContaining(['HIDDEN_SHEETS', 'FORMULAS_AS_STORED_VALUES']));
    expect(result.units.find((u) => u.label.includes('Tarifas'))?.text).toContain('=B4+C4');
  });

  it('PPTX: diapositivas en orden, título y tabla con localizador de diapositiva', async () => {
    const { result, chunks } = await extract(await F.buildPptx(), 'c.pptx');
    expect(result.blocks[0].text).toBe('Diapositiva 1: Campaña sintética de portabilidad');
    const table = chunks.find((c) => c.tableIdentifier === 'T1')!;
    expect(table.slideNumber).toBe(2);
    expect(table.content).toContain('Básico');
  });

  it('CSV, Markdown, TXT y HTML: tablas, líneas y contenido activo eliminado (no ejecutado)', async () => {
    const csv = await extract(F.csvFile(), 'm.csv', 'text/csv');
    expect(csv.chunks[0].cellRange).toBe('A2:C4');
    const md = await extract(F.markdownFile(), 'g.md');
    expect(md.result.blocks.find((b) => b.kind === 'table')?.header).toEqual(['Paso', 'Responsable']);
    const txt = await extract(F.txtFile(), 'c.txt', 'text/plain');
    expect(txt.result.blocks[0].locator).toHaveProperty('lines');
    const html = await extract(F.htmlWithScript(), 'faq.html', 'text/html');
    expect(html.quality.findings.map((f) => f.code)).toContain('ACTIVE_CONTENT_REMOVED');
    const all = html.result.blocks.map((b) => b.text).join(' ');
    expect(all).not.toContain('alert(1)');
    expect(all).toContain('Preguntas frecuentes sintéticas');
  });

  it('límite de tiempo: el proceso hijo se termina y se informa EXTRACTION_RESOURCE_LIMIT', async () => {
    const o = await runExtractionIsolated('XLSX', await F.buildXlsx(), { timeoutMs: 5, maxHeapMb: 256 });
    expect(o.ok).toBe(false);
    if (!o.ok) expect(o.code).toBe('EXTRACTION_RESOURCE_LIMIT');
  });

  it('calidad: Markdown manual vacío queda BLOQUEADO; con datos personales, ADVERTENCIA (solo conteos)', () => {
    expect(assessQuality(extractMarkdown('# T'), true).status).toBe('BLOCKED');
    const q = assessQuality(extractMarkdown('# Contacto\n\nEscriba a cliente.sintetico@ejemplo.invalid o llame al 3001234567 para más información.'), true);
    expect(q.status).toBe('WARNINGS');
    expect(q.extractionMode).toBe('MANUAL');
    expect(JSON.stringify(q)).not.toContain('cliente.sintetico@ejemplo.invalid');
  });
});

describe('Fase 6 — almacenamiento privado cifrado (AES-256-GCM)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'omnicontact-kstore-unit-'));
  const store = new LocalEncryptedStore(dir, randomBytes(32), 'clave-unit');
  const T1 = '11111111-1111-1111-1111-111111111111';
  const T2 = '22222222-2222-2222-2222-222222222222';
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('cifra en reposo, verifica el hash al leer y separa por tenant', async () => {
    const content = Buffer.from('Contenido sintético confidencial de prueba para cifrado en reposo');
    const obj = await store.put(T1, 'original', content);
    expect(obj.sha256).toBe(createHash('sha256').update(content).digest('hex'));
    expect(obj.uri.startsWith(`dev-local-encrypted://${T1}/original/`)).toBe(true);
    const raw = readFileSync(store.physicalPath(obj.uri));
    expect(raw.includes(Buffer.from('confidencial'))).toBe(false);
    expect((await store.get(T1, obj.uri, obj.sha256)).equals(content)).toBe(true);
    await expect(store.get(T2, obj.uri)).rejects.toThrow();
    await expect(store.get(T1, obj.uri, '0'.repeat(64))).rejects.toBeInstanceOf(StorageIntegrityError);
    await expect(store.get(T1, `dev-local-encrypted://${T1}/../${T2}/x.bin`)).rejects.toThrow();
  });

  it('detecta manipulación del archivo cifrado', async () => {
    const obj = await store.put(T1, 'artifact', Buffer.from('artefacto sintético'));
    const path = store.physicalPath(obj.uri);
    const raw = readFileSync(path);
    raw[raw.length - 1] ^= 0xff;
    writeFileSync(path, raw);
    await expect(store.get(T1, obj.uri)).rejects.toBeInstanceOf(StorageIntegrityError);
  });
});
