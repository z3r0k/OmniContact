import { inflateRawSync } from 'zlib';

/**
 * Validación estructural de un archivo ANTES de almacenarlo (Fase 6, Blueprint §7.2 pasos 1-2).
 *
 * No ejecuta ni interpreta el contenido: identifica el formato por su firma de bytes (no por la
 * extensión ni por el MIME que declara el navegador), lee el directorio de los contenedores zip
 * sin descomprimirlos (detección de bombas) y busca marcadores de contenido activo (macros VBA,
 * objetos OLE, plantillas remotas, JavaScript y acciones en PDF). El antivirus corre después,
 * en el worker.
 */
export type DocFormat = 'PDF' | 'DOCX' | 'XLSX' | 'PPTX' | 'CSV' | 'TXT' | 'MARKDOWN' | 'HTML' | 'UNKNOWN';

export interface InspectionFinding {
  code: string;
  severity: 'INFO' | 'WARNING' | 'BLOCKER';
  detail?: string;
}

export interface InspectionLimits {
  maxBytes: number;
  maxZipEntries: number;
  maxUncompressedBytes: number;
  maxCompressionRatio: number;
}

export const DEFAULT_INSPECTION_LIMITS: InspectionLimits = {
  maxBytes: 20 * 1024 * 1024,
  maxZipEntries: 2_000,
  maxUncompressedBytes: 100 * 1024 * 1024,
  maxCompressionRatio: 100,
};

export interface InspectionResult {
  accepted: boolean;
  format: DocFormat;
  detectedMime: string | null;
  extension: string;
  safeFileName: string;
  rejection?: { code: string; detail: string };
  activeContent: InspectionFinding[];
  containerStats: Record<string, unknown>;
}

const EXT_FORMAT: Record<string, DocFormat> = {
  pdf: 'PDF', docx: 'DOCX', xlsx: 'XLSX', pptx: 'PPTX', csv: 'CSV', txt: 'TXT', md: 'MARKDOWN', markdown: 'MARKDOWN',
  html: 'HTML', htm: 'HTML',
};
export const FORMAT_MIME: Record<DocFormat, string> = {
  PDF: 'application/pdf',
  DOCX: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  XLSX: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  PPTX: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  CSV: 'text/csv', TXT: 'text/plain', MARKDOWN: 'text/markdown', HTML: 'text/html', UNKNOWN: 'application/octet-stream',
};
/** Formatos con macros o binarios heredados: nunca se aceptan (no se ejecutan ni se convierten). */
const MACRO_OR_LEGACY_EXT = new Set(['docm', 'dotm', 'xlsm', 'xltm', 'xlsb', 'xlam', 'pptm', 'potm', 'ppsm', 'ppam', 'doc', 'xls', 'ppt']);
/** MIME declarados genéricos: no aportan información (no se comparan). */
const GENERIC_MIME = new Set(['', 'application/octet-stream', 'binary/octet-stream', 'application/x-download']);

export function sanitizeFileName(name: string): string {
  const base = (name ?? '').split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').replace(/^\.+/, '').trim();
  return (clean || 'archivo').slice(0, 200);
}

export function inspectUpload(buf: Buffer, originalName: string, declaredMime: string | undefined,
  limits: InspectionLimits = DEFAULT_INSPECTION_LIMITS): InspectionResult {
  const safeFileName = sanitizeFileName(originalName);
  const extension = (safeFileName.includes('.') ? safeFileName.split('.').pop()! : '').toLowerCase();
  const base = { format: 'UNKNOWN' as DocFormat, detectedMime: null as string | null, extension, safeFileName,
    activeContent: [] as InspectionFinding[], containerStats: {} as Record<string, unknown> };
  const reject = (code: string, detail: string, extra: Partial<InspectionResult> = {}): InspectionResult =>
    ({ ...base, ...extra, accepted: false, rejection: { code, detail } });

  if (buf.length === 0) return reject('EMPTY_FILE', 'El archivo está vacío');
  if (buf.length > limits.maxBytes) return reject('FILE_TOO_LARGE', `Supera el máximo de ${limits.maxBytes} bytes`);
  if (MACRO_OR_LEGACY_EXT.has(extension)) {
    return reject(['doc', 'xls', 'ppt'].includes(extension) ? 'UNSUPPORTED_LEGACY_FORMAT' : 'ACTIVE_CONTENT_MACRO',
      `La extensión .${extension} no se acepta (formato con macros o binario heredado)`);
  }
  const expected = EXT_FORMAT[extension];
  if (!expected) return reject('UNSUPPORTED_EXTENSION', `Extensión no admitida: .${extension || '(ninguna)'}`);

  const sniff = sniffFormat(buf, limits);
  base.containerStats = sniff.stats;
  base.activeContent = sniff.findings;
  base.format = sniff.format;
  base.detectedMime = sniff.format === 'UNKNOWN' ? sniff.mime : FORMAT_MIME[sniff.format];
  if (sniff.rejection) return reject(sniff.rejection.code, sniff.rejection.detail);

  // Formatos de texto: la extensión decide entre CSV/TXT/Markdown; el contenido no puede ser HTML disfrazado
  let format = sniff.format;
  if (format === 'TXT' && ['CSV', 'TXT', 'MARKDOWN'].includes(expected)) format = expected;
  if (format !== expected) {
    return reject('MIME_MISMATCH', `La extensión .${extension} no corresponde al contenido real (${sniff.format === 'UNKNOWN' ? sniff.mime : sniff.format})`,
      { format: sniff.format });
  }
  const declared = (declaredMime ?? '').toLowerCase().split(';')[0].trim();
  if (!GENERIC_MIME.has(declared) && !mimeCompatible(declared, format)) {
    return reject('MIME_MISMATCH', `El tipo declarado (${declared}) no corresponde al contenido real (${format})`, { format });
  }
  const blocker = base.activeContent.find((f) => f.severity === 'BLOCKER');
  if (blocker) return reject(blocker.code, blocker.detail ?? 'Contenido activo no permitido', { format, detectedMime: FORMAT_MIME[format] });
  return { ...base, format, detectedMime: FORMAT_MIME[format], accepted: true };
}

function mimeCompatible(declared: string, format: DocFormat): boolean {
  if (declared === FORMAT_MIME[format]) return true;
  const aliases: Partial<Record<DocFormat, string[]>> = {
    CSV: ['text/csv', 'application/csv', 'text/comma-separated-values', 'application/vnd.ms-excel', 'text/plain'],
    TXT: ['text/plain'],
    MARKDOWN: ['text/markdown', 'text/x-markdown', 'text/plain'],
    HTML: ['text/html', 'application/xhtml+xml'],
    PDF: ['application/pdf', 'application/x-pdf'],
  };
  return (aliases[format] ?? []).includes(declared);
}

interface Sniff {
  format: DocFormat;
  mime: string;
  stats: Record<string, unknown>;
  findings: InspectionFinding[];
  rejection?: { code: string; detail: string };
}

function sniffFormat(buf: Buffer, limits: InspectionLimits): Sniff {
  const head = buf.subarray(0, 8);
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return inspectPdf(buf);
  if (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) return inspectOoxml(buf, limits);
  if (head.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))) {
    return { format: 'UNKNOWN', mime: 'application/x-ole-storage', stats: {}, findings: [],
      rejection: { code: 'UNSUPPORTED_LEGACY_OR_ENCRYPTED', detail: 'Documento Office binario heredado o cifrado: no se procesa' } };
  }
  if (head[0] === 0x4d && head[1] === 0x5a) {
    return { format: 'UNKNOWN', mime: 'application/x-msdownload', stats: {}, findings: [],
      rejection: { code: 'EXECUTABLE', detail: 'El contenido es un ejecutable' } };
  }
  if (head.subarray(0, 4).toString('latin1') === '\x7fELF') {
    return { format: 'UNKNOWN', mime: 'application/x-elf', stats: {}, findings: [],
      rejection: { code: 'EXECUTABLE', detail: 'El contenido es un ejecutable' } };
  }
  const text = classifyText(buf);
  if (!text) {
    return { format: 'UNKNOWN', mime: 'application/octet-stream', stats: {}, findings: [],
      rejection: { code: 'UNRECOGNIZED_CONTENT', detail: 'Contenido binario no reconocido' } };
  }
  return { format: text.html ? 'HTML' : 'TXT', mime: text.html ? 'text/html' : 'text/plain', stats: { encoding: text.encoding }, findings: [] };
}

/** Texto: sin bytes NUL; UTF-8 válido o Latin-1 imprimible. HTML si empieza como documento HTML. */
export function classifyText(buf: Buffer): { encoding: 'utf-8' | 'latin1'; html: boolean } | null {
  const sample = buf.subarray(0, 64 * 1024);
  if (sample.includes(0)) return null;
  let encoding: 'utf-8' | 'latin1' = 'utf-8';
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(sample.length < buf.length ? trimPartialUtf8(sample) : sample);
  } catch {
    encoding = 'latin1';
    let control = 0;
    for (const b of sample) if (b < 0x09 || (b > 0x0d && b < 0x20)) control += 1;
    if (control > sample.length * 0.01) return null;
  }
  const start = sample.toString('latin1').replace(/^﻿|^\xef\xbb\xbf/, '').trimStart().slice(0, 200).toLowerCase();
  const html = start.startsWith('<!doctype html') || start.startsWith('<html') || /^<\?xml[^>]*>\s*<html/.test(start);
  return { encoding, html };
}

function trimPartialUtf8(b: Buffer): Buffer {
  let end = b.length;
  for (let i = 1; i <= 3 && end - i >= 0; i += 1) {
    const c = b[end - i];
    if ((c & 0xc0) === 0xc0) return b.subarray(0, end - i);
    if ((c & 0x80) === 0) break;
  }
  return b;
}

// ------------------------------------------------------------------ PDF
const PDF_ACTIVE: Array<[RegExp, string, string]> = [
  [/\/JavaScript\b|\/JS\s*[(<\[]/, 'ACTIVE_CONTENT_PDF_JAVASCRIPT', 'El PDF contiene JavaScript'],
  [/\/Launch\b/, 'ACTIVE_CONTENT_PDF_LAUNCH', 'El PDF contiene una acción para ejecutar programas'],
  [/\/EmbeddedFile\b/, 'ACTIVE_CONTENT_PDF_EMBEDDED_FILE', 'El PDF contiene archivos incrustados'],
  [/\/RichMedia\b/, 'ACTIVE_CONTENT_PDF_RICHMEDIA', 'El PDF contiene contenido multimedia activo'],
  [/\/XFA\b/, 'ACTIVE_CONTENT_PDF_XFA', 'El PDF contiene formularios XFA'],
  [/\/SubmitForm\b|\/ImportData\b/, 'ACTIVE_CONTENT_PDF_FORM_ACTION', 'El PDF contiene acciones de envío de formularios'],
];

function inspectPdf(buf: Buffer): Sniff {
  const s = buf.toString('latin1');
  const findings: InspectionFinding[] = [];
  for (const [re, code, detail] of PDF_ACTIVE) if (re.test(s)) findings.push({ code, severity: 'BLOCKER', detail });
  if (/\/OpenAction\b|\/AA\b/.test(s) && !findings.length) {
    findings.push({ code: 'PDF_AUTO_ACTION', severity: 'WARNING', detail: 'Acción automática al abrir (sin JavaScript detectado); no se ejecuta' });
  }
  const objectStreams = (s.match(/\/ObjStm\b/g) ?? []).length;
  if (objectStreams > 0) {
    findings.push({ code: 'PDF_OBJECT_STREAMS', severity: 'INFO',
      detail: 'Objetos comprimidos no inspeccionados por esta revisión estructural (los analiza el antivirus)' });
  }
  const stats = { pdfVersion: s.slice(5, 8), objectStreams, encrypted: /\/Encrypt\b/.test(s) };
  if (stats.encrypted) {
    return { format: 'PDF', mime: FORMAT_MIME.PDF, stats, findings,
      rejection: { code: 'ENCRYPTED_DOCUMENT', detail: 'El PDF está cifrado o protegido: no se puede extraer' } };
  }
  return { format: 'PDF', mime: FORMAT_MIME.PDF, stats, findings };
}

// ------------------------------------------------------------------ ZIP / OOXML
export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  encrypted: boolean;
}

export class ZipStructureError extends Error {}

/** Lee el directorio central sin descomprimir nada. */
export function listZipEntries(buf: Buffer, maxEntries: number): ZipEntry[] {
  const min = Math.max(0, buf.length - 65_557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipStructureError('Contenedor zip sin directorio central (corrupto o truncado)');
  const total = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdOffset === 0xffffffff) throw new ZipStructureError('ZIP64 no admitido');
  if (total > maxEntries) throw new ZipStructureError(`Demasiadas entradas en el contenedor (${total})`);
  if (cdOffset + cdSize > buf.length) throw new ZipStructureError('Directorio central fuera del archivo (corrupto)');
  const entries: ZipEntry[] = [];
  let p = cdOffset;
  for (let i = 0; i < total; i += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new ZipStructureError('Entrada del directorio central inválida');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const uncompressedSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localHeaderOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    entries.push({ name, method, compressedSize, uncompressedSize, localHeaderOffset, encrypted: (flags & 1) === 1 });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Descomprime UNA entrada con tope de salida (nunca más de `maxOut` bytes). */
export function readZipEntry(buf: Buffer, e: ZipEntry, maxOut: number): Buffer {
  const o = e.localHeaderOffset;
  if (o + 30 > buf.length || buf.readUInt32LE(o) !== 0x04034b50) throw new ZipStructureError(`Cabecera local inválida: ${e.name}`);
  const start = o + 30 + buf.readUInt16LE(o + 26) + buf.readUInt16LE(o + 28);
  const data = buf.subarray(start, start + e.compressedSize);
  if (e.method === 0) return data.subarray(0, maxOut);
  if (e.method !== 8) throw new ZipStructureError(`Método de compresión no admitido (${e.method}) en ${e.name}`);
  return inflateRawSync(data, { maxOutputLength: maxOut });
}

function inspectOoxml(buf: Buffer, limits: InspectionLimits): Sniff {
  const findings: InspectionFinding[] = [];
  let entries: ZipEntry[];
  try {
    entries = listZipEntries(buf, limits.maxZipEntries);
  } catch (err) {
    return { format: 'UNKNOWN', mime: 'application/zip', stats: {}, findings,
      rejection: { code: 'CORRUPT_CONTAINER', detail: (err as Error).message } };
  }
  const totalUncompressed = entries.reduce((a, e) => a + e.uncompressedSize, 0);
  const worst = entries.reduce((m, e) => Math.max(m, e.compressedSize > 0 ? e.uncompressedSize / e.compressedSize : 0), 0);
  const stats = { entries: entries.length, totalUncompressed, maxRatio: Math.round(worst) };
  const fail = (code: string, detail: string): Sniff => ({ format: 'UNKNOWN', mime: 'application/zip', stats, findings, rejection: { code, detail } });
  if (entries.some((e) => e.encrypted)) return fail('ENCRYPTED_DOCUMENT', 'Contenedor con entradas cifradas');
  if (entries.some((e) => e.name.includes('..') || e.name.startsWith('/'))) return fail('CORRUPT_CONTAINER', 'Rutas no válidas dentro del contenedor');
  if (totalUncompressed > limits.maxUncompressedBytes) {
    return fail('DECOMPRESSION_BOMB', `El contenido descomprimido declararía ${totalUncompressed} bytes (máximo ${limits.maxUncompressedBytes})`);
  }
  if (entries.some((e) => e.uncompressedSize > 1_000_000 && e.compressedSize > 0 && e.uncompressedSize / e.compressedSize > limits.maxCompressionRatio)) {
    return fail('DECOMPRESSION_BOMB', `Relación de compresión anómala (${Math.round(worst)}:1)`);
  }
  const byName = new Map(entries.map((e) => [e.name, e]));
  const ct = byName.get('[Content_Types].xml');
  if (!ct) return fail('UNSUPPORTED_FORMAT', 'Zip sin [Content_Types].xml: no es un documento Office abierto');
  let types: string;
  try {
    types = readZipEntry(buf, ct, 1_000_000).toString('utf8');
  } catch (err) {
    return fail('CORRUPT_CONTAINER', (err as Error).message);
  }
  let format: DocFormat = 'UNKNOWN';
  if (byName.has('word/document.xml') || /wordprocessingml\.document\.main/.test(types)) format = 'DOCX';
  else if (byName.has('xl/workbook.xml') || /spreadsheetml\.sheet\.main/.test(types)) format = 'XLSX';
  else if (byName.has('ppt/presentation.xml') || /presentationml\.presentation\.main/.test(types)) format = 'PPTX';
  // Contenido activo
  if (entries.some((e) => /vbaProject\.bin$/i.test(e.name)) || /macroEnabled|vbaProject/i.test(types)) {
    findings.push({ code: 'ACTIVE_CONTENT_MACRO', severity: 'BLOCKER', detail: 'El documento contiene macros VBA' });
  }
  if (entries.some((e) => /(^|\/)activeX\//i.test(e.name))) {
    findings.push({ code: 'ACTIVE_CONTENT_ACTIVEX', severity: 'BLOCKER', detail: 'El documento contiene controles ActiveX' });
  }
  if (entries.some((e) => /(^|\/)embeddings\/.*(oleObject|\.bin$|\.exe$)/i.test(e.name))) {
    findings.push({ code: 'ACTIVE_CONTENT_EMBEDDED_OBJECT', severity: 'BLOCKER', detail: 'El documento contiene objetos OLE incrustados' });
  }
  for (const e of entries.filter((x) => x.name.endsWith('.rels') && x.uncompressedSize < 1_000_000)) {
    let rels = '';
    try {
      rels = readZipEntry(buf, e, 1_000_000).toString('utf8');
    } catch {
      return fail('CORRUPT_CONTAINER', `Relaciones ilegibles: ${e.name}`);
    }
    if (/attachedTemplate[^>]*TargetMode="External"|TargetMode="External"[^>]*attachedTemplate/i.test(rels)) {
      findings.push({ code: 'ACTIVE_CONTENT_REMOTE_TEMPLATE', severity: 'BLOCKER', detail: 'Plantilla remota (puede descargar contenido activo)' });
    } else if (/TargetMode="External"/i.test(rels)) {
      findings.push({ code: 'EXTERNAL_LINKS', severity: 'INFO', detail: 'Vínculos externos (no se siguen)' });
    }
  }
  if (format === 'UNKNOWN') return fail('UNSUPPORTED_FORMAT', 'Contenedor zip que no es DOCX, XLSX ni PPTX');
  return { format, mime: FORMAT_MIME[format], stats, findings: dedupe(findings) };
}

function dedupe(f: InspectionFinding[]): InspectionFinding[] {
  const seen = new Set<string>();
  return f.filter((x) => (seen.has(x.code) ? false : (seen.add(x.code), true)));
}
