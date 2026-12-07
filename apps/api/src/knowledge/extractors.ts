import { XMLParser } from 'fast-xml-parser';
import { parseDocument } from 'htmlparser2';
import type { ChildNode, Element } from 'domhandler';
import { Block, ExtractionResult, Finding, SourceUnit } from './document-model';
import { DocFormat, listZipEntries, readZipEntry, ZipEntry } from './inspection';

/**
 * Extractores por formato (Fase 6, Blueprint §7.3). Se ejecutan SOLO dentro del proceso aislado
 * (extraction-runner): límites de memoria y tiempo, sin red ni secretos en el entorno.
 * Ningún extractor ejecuta macros, scripts ni fórmulas: se leen valores almacenados y texto.
 * OCR: no hay motor aprobado; un PDF escaneado se marca NOT_EXTRACTED (requiere OCR).
 */
export interface ExtractOptions {
  maxPages: number;
  maxCells: number;
  maxRows: number;
  maxUnitChars: number;
  maxEntryBytes: number;
  includeSlideNotes: boolean;
}

export const DEFAULT_EXTRACT_OPTIONS: ExtractOptions = {
  maxPages: 500,
  maxCells: 200_000,
  maxRows: 100_000,
  maxUnitChars: 20_000,
  maxEntryBytes: 50 * 1024 * 1024,
  includeSlideNotes: false,
};

export class ExtractionError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export async function extractDocument(format: DocFormat, buf: Buffer, opts: ExtractOptions = DEFAULT_EXTRACT_OPTIONS): Promise<ExtractionResult> {
  switch (format) {
    case 'PDF': return extractPdf(buf, opts);
    case 'DOCX': return extractDocx(buf, opts);
    case 'PPTX': return extractPptx(buf, opts);
    case 'XLSX': return extractXlsx(buf, opts);
    case 'CSV': return extractCsv(buf, opts);
    case 'TXT': return extractTxt(buf, opts);
    case 'MARKDOWN': return extractMarkdown(decodeText(buf).text, opts);
    case 'HTML': return extractHtml(buf, opts);
    default: throw new ExtractionError('UNSUPPORTED_FORMAT', `Sin extractor para ${format}`);
  }
}

const unit = (kind: SourceUnit['kind'], id: string, label: string, text: string, opts: ExtractOptions): SourceUnit => ({
  kind, id, label, charCount: text.replace(/\s+/g, '').length, text: text.length > opts.maxUnitChars ? `${text.slice(0, opts.maxUnitChars)}…` : text,
});

// ------------------------------------------------------------------ texto plano
export function decodeText(buf: Buffer): { text: string; encoding: string; bom: boolean } {
  const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const body = bom ? buf.subarray(3) : buf;
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(body), encoding: 'utf-8', bom };
  } catch {
    return { text: new TextDecoder('windows-1252').decode(body), encoding: 'windows-1252', bom };
  }
}

function extractTxt(buf: Buffer, opts: ExtractOptions): ExtractionResult {
  const { text, encoding } = decodeText(buf);
  const lines = text.split(/\r?\n/);
  const blocks: Block[] = [];
  let start = -1;
  const flush = (end: number) => {
    if (start < 0) return;
    const t = lines.slice(start, end).join('\n').trim();
    if (t) blocks.push({ kind: 'paragraph', text: t, locator: { lines: [start + 1, end] } });
    start = -1;
  };
  lines.forEach((l, i) => {
    if (l.trim() === '') flush(i);
    else if (start < 0) start = i;
  });
  flush(lines.length);
  const findings: Finding[] = encoding !== 'utf-8' ? [{ code: 'ENCODING_LEGACY', severity: 'INFO', detail: `Codificación ${encoding}` }] : [];
  return { format: 'TXT', parser: 'omnicontact-text', parserVersion: '1.0.0', mode: 'TEXT_EXTRACTION', blocks,
    units: [unit('section', 'texto', 'Texto completo', text, opts)], findings, metadata: { encoding, lines: lines.length } };
}

// ------------------------------------------------------------------ Markdown
const ACTIVE_HTML = /<(script|iframe|object|embed|style)\b[\s\S]*?(<\/\1>|\/>|$)/gi;

export function extractMarkdown(source: string, opts: ExtractOptions = DEFAULT_EXTRACT_OPTIONS): ExtractionResult {
  const findings: Finding[] = [];
  const metadata: Record<string, unknown> = {};
  let text = source.replace(/\r\n/g, '\n');
  let offset = 0;
  // Frontmatter (--- … ---): pares clave: valor
  if (text.startsWith('---\n')) {
    const end = text.indexOf('\n---', 4);
    if (end < 0) {
      findings.push({ code: 'FRONTMATTER_INVALID', severity: 'WARNING', detail: 'Frontmatter sin cierre' });
    } else {
      const fm: Record<string, string> = {};
      let valid = true;
      for (const line of text.slice(4, end).split('\n')) {
        if (!line.trim() || line.trim().startsWith('#')) continue;
        const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
        if (m) fm[m[1]] = m[2].replace(/^["']|["']$/g, '');
        else if (!/^\s+/.test(line)) valid = false;
      }
      if (!valid) findings.push({ code: 'FRONTMATTER_INVALID', severity: 'WARNING', detail: 'Frontmatter con líneas no válidas' });
      metadata.frontmatter = fm;
      offset = text.slice(0, end + 4).split('\n').length;
      text = text.slice(end + 4).replace(/^\n/, '');
    }
  }
  let removed = 0;
  text = text.replace(ACTIVE_HTML, () => {
    removed += 1;
    return '';
  });
  let unsafeLinks = 0;
  text = text.replace(/\[([^\]]*)\]\(\s*(javascript|data|vbscript):[^)]*\)/gi, (_m, label: string) => {
    unsafeLinks += 1;
    return label;
  });
  if (removed) findings.push({ code: 'ACTIVE_CONTENT_REMOVED', severity: 'WARNING', detail: `${removed} bloque(s) HTML activo(s) eliminado(s); no se ejecutan` });
  if (unsafeLinks) findings.push({ code: 'UNSAFE_LINKS_REMOVED', severity: 'WARNING', detail: `${unsafeLinks} enlace(s) javascript:/data: eliminados` });

  const lines = text.split('\n');
  const blocks: Block[] = [];
  let i = 0;
  const ln = (k: number) => k + 1 + offset;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const h = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      blocks.push({ kind: 'heading', level: h[1].length, text: h[2], locator: { lines: [ln(i), ln(i)] } });
      i += 1;
      continue;
    }
    if (/^\s*(```|~~~)/.test(line)) {
      const fence = line.trim().slice(0, 3);
      let j = i + 1;
      while (j < lines.length && !lines[j].trim().startsWith(fence)) j += 1;
      blocks.push({ kind: 'paragraph', text: lines.slice(i, Math.min(j + 1, lines.length)).join('\n'), locator: { lines: [ln(i), ln(Math.min(j, lines.length - 1))] } });
      i = j + 1;
      continue;
    }
    if (line.trim().startsWith('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1])) {
      const cells = (l: string) => l.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
      const header = cells(line);
      let j = i + 2;
      const rows: string[][] = [];
      while (j < lines.length && lines[j].trim().startsWith('|')) {
        rows.push(cells(lines[j]));
        j += 1;
      }
      blocks.push({ kind: 'table', text: [header, ...rows].map((r) => r.join(' ')).join('\n'), header, rows,
        locator: { lines: [ln(i), ln(j - 1)], table: `T${blocks.filter((b) => b.kind === 'table').length + 1}` } });
      i = j;
      continue;
    }
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      let j = i;
      const items: string[] = [];
      while (j < lines.length && (/^\s*([-*+]|\d+[.)])\s+/.test(lines[j]) || (/^\s{2,}\S/.test(lines[j]) && items.length))) {
        items.push(lines[j].replace(/^\s*([-*+]|\d+[.)])\s+/, '').trim());
        j += 1;
      }
      blocks.push({ kind: 'list', text: items.join('\n'), locator: { lines: [ln(i), ln(j - 1)] } });
      i = j;
      continue;
    }
    let j = i;
    while (j < lines.length && lines[j].trim() && !/^(#{1,6})\s/.test(lines[j]) && !/^\s*([-*+]|\d+[.)])\s+/.test(lines[j]) && !lines[j].trim().startsWith('|')) j += 1;
    if (j === i) j = i + 1;
    blocks.push({ kind: 'paragraph', text: lines.slice(i, j).join('\n').trim(), locator: { lines: [ln(i), ln(j - 1)] } });
    i = j;
  }
  return { format: 'MARKDOWN', parser: 'omnicontact-markdown', parserVersion: '1.0.0', mode: 'TEXT_EXTRACTION', blocks,
    units: [unit('section', 'markdown', 'Markdown original', source, opts)], findings, metadata };
}

// ------------------------------------------------------------------ CSV
function detectDelimiter(text: string): string {
  const sample = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 20);
  let best = ',';
  let bestScore = -1;
  for (const d of [',', ';', '\t', '|']) {
    const counts = sample.map((l) => l.split(d).length - 1);
    if (!counts.length || counts[0] === 0) continue;
    const consistent = counts.filter((c) => c === counts[0]).length / counts.length;
    const score = consistent * 100 + counts[0];
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  return best;
}

export function parseCsv(text: string, delimiter: string, maxRows: number): { rows: string[][]; lineOfRow: number[]; truncated: boolean } {
  const rows: string[][] = [];
  const lineOfRow: number[] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else {
        if (c === '\n') line += 1;
        field += c;
      }
      continue;
    }
    if (c === '"' && field === '') quoted = true;
    else if (c === delimiter) {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      if (row.some((f) => f.trim() !== '')) {
        rows.push(row);
        lineOfRow.push(rowLine);
        if (rows.length >= maxRows) return { rows, lineOfRow, truncated: true };
      }
      row = [];
      line += 1;
      rowLine = line;
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== '')) {
    rows.push(row);
    lineOfRow.push(rowLine);
  }
  return { rows, lineOfRow, truncated: false };
}

function columnType(values: string[]): string {
  const v = values.map((x) => x.trim()).filter(Boolean).slice(0, 500);
  if (!v.length) return 'empty';
  if (v.every((x) => /^-?\d+$/.test(x))) return 'integer';
  if (v.every((x) => /^-?\d+([.,]\d+)?$/.test(x))) return 'decimal';
  if (v.every((x) => /^(\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4})/.test(x))) return 'date';
  if (v.every((x) => /^(true|false|sí|si|no|yes)$/i.test(x))) return 'boolean';
  return 'text';
}

function extractCsv(buf: Buffer, opts: ExtractOptions): ExtractionResult {
  const { text, encoding, bom } = decodeText(buf);
  const delimiter = detectDelimiter(text);
  const { rows, lineOfRow, truncated } = parseCsv(text, delimiter, opts.maxRows);
  const findings: Finding[] = [];
  if (truncated) findings.push({ code: 'EXTRACTION_TRUNCATED', severity: 'WARNING', detail: `Solo se procesaron ${opts.maxRows} filas` });
  const width = Math.max(0, ...rows.map((r) => r.length));
  if (rows.some((r) => r.length !== width)) findings.push({ code: 'CSV_RAGGED_ROWS', severity: 'WARNING', detail: 'Filas con distinto número de columnas' });
  const first = rows[0] ?? [];
  const hasHeader = rows.length > 1 && first.every((c) => c.trim() !== '' && !/^-?\d+([.,]\d+)?$/.test(c.trim()))
    && new Set(first.map((c) => c.trim().toLowerCase())).size === first.length;
  const header = hasHeader ? first.map((c) => c.trim()) : Array.from({ length: width }, (_, i) => `Columna ${i + 1}`);
  const data = hasHeader ? rows.slice(1) : rows;
  const numbers = hasHeader ? lineOfRow.slice(1) : lineOfRow;
  const types = header.map((_, i) => columnType(data.map((r) => r[i] ?? '')));
  const blocks: Block[] = data.length || hasHeader ? [{
    kind: 'table', text: [header, ...data].map((r) => r.join(' ')).join('\n'), header, rows: data, rowNumbers: numbers, firstColumn: 1,
    locator: { table: 'T1', rows: numbers.length ? [numbers[0], numbers[numbers.length - 1]] : undefined },
  }] : [];
  const delimName: Record<string, string> = { ',': 'coma', ';': 'punto y coma', '\t': 'tabulador', '|': 'barra vertical' };
  return { format: 'CSV', parser: 'omnicontact-csv', parserVersion: '1.0.0', mode: 'TEXT_EXTRACTION', blocks,
    units: [unit('sheet', 'csv', 'Tabla CSV', text, opts)], findings,
    metadata: { delimiter: delimName[delimiter], encoding, bom, hasHeader, columns: header.map((h, i) => ({ name: h, type: types[i] })), rows: data.length } };
}

// ------------------------------------------------------------------ HTML
const HTML_REMOVED = new Set(['script', 'style', 'noscript', 'iframe', 'object', 'embed', 'template', 'svg', 'math', 'head', 'frame', 'frameset', 'applet']);
const HTML_BLOCK = new Set(['p', 'div', 'section', 'article', 'blockquote', 'pre', 'header', 'footer', 'main', 'nav', 'aside', 'dd', 'dt',
  'figure', 'figcaption', 'address', 'li', 'form', 'fieldset', 'details', 'summary', 'body', 'html', 'center']);

function extractHtml(buf: Buffer, opts: ExtractOptions): ExtractionResult {
  const { text: html, encoding } = decodeText(buf);
  const dom = parseDocument(html, { decodeEntities: true, lowerCaseTags: true });
  const counts = { scripts: 0, handlers: 0, jsLinks: 0, embedded: 0 };
  const blocks: Block[] = [];
  let title = '';
  let para = '';
  let ordinal = 0;
  const flush = () => {
    const t = para.replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
    if (t) blocks.push({ kind: 'paragraph', text: t, locator: { paragraphs: [ordinal, ordinal] } });
    if (t) ordinal += 1;
    para = '';
  };
  const audit = (el: Element) => {
    for (const [k, v] of Object.entries(el.attribs ?? {})) {
      if (/^on/i.test(k)) counts.handlers += 1;
      if (/^\s*(javascript|vbscript|data):/i.test(v) && ['href', 'src', 'action', 'formaction'].includes(k.toLowerCase())) counts.jsLinks += 1;
    }
  };
  const textOf = (nodes: ChildNode[]): string => nodes.map((n) => {
    if (n.type === 'text') return (n as unknown as { data: string }).data;
    if (n.type === 'tag' || n.type === 'script' || n.type === 'style') {
      const el = n as Element;
      audit(el);
      if (HTML_REMOVED.has(el.name)) {
        if (el.name === 'script') counts.scripts += 1;
        else if (['iframe', 'object', 'embed', 'applet', 'frame'].includes(el.name)) counts.embedded += 1;
        return '';
      }
      if (el.name === 'br') return '\n';
      return textOf(el.children);
    }
    return '';
  }).join('');
  const walk = (nodes: ChildNode[]) => {
    for (const n of nodes) {
      if (n.type === 'text') {
        para += (n as unknown as { data: string }).data;
        continue;
      }
      if (n.type !== 'tag' && n.type !== 'script' && n.type !== 'style') continue;
      const el = n as Element;
      audit(el);
      if (el.name === 'title') {
        title = textOf(el.children).trim();
        continue;
      }
      if (el.name === 'head') {
        const t = el.children.find((c) => c.type === 'tag' && (c as Element).name === 'title') as Element | undefined;
        if (t) title = textOf(t.children).trim();
        counts.scripts += (el.children.filter((c) => c.type === 'script').length);
        continue;
      }
      if (HTML_REMOVED.has(el.name)) {
        if (el.name === 'script') counts.scripts += 1;
        else if (['iframe', 'object', 'embed', 'applet', 'frame'].includes(el.name)) counts.embedded += 1;
        continue;
      }
      const h = /^h([1-6])$/.exec(el.name);
      if (h) {
        flush();
        const t = textOf(el.children).replace(/\s+/g, ' ').trim();
        if (t) blocks.push({ kind: 'heading', level: Number(h[1]), text: t, locator: { paragraphs: [ordinal, ordinal] } });
        ordinal += 1;
      } else if (el.name === 'ul' || el.name === 'ol') {
        flush();
        const items = el.children.filter((c) => c.type === 'tag' && (c as Element).name === 'li')
          .map((li) => textOf((li as Element).children).replace(/\s+/g, ' ').trim()).filter(Boolean);
        if (items.length) blocks.push({ kind: 'list', text: items.join('\n'), locator: { paragraphs: [ordinal, ordinal] } });
        ordinal += 1;
      } else if (el.name === 'table') {
        flush();
        const rows: string[][] = [];
        const collect = (ns: ChildNode[]) => {
          for (const c of ns) {
            if (c.type !== 'tag') continue;
            const e = c as Element;
            if (e.name === 'tr') {
              rows.push(e.children.filter((x) => x.type === 'tag' && ['td', 'th'].includes((x as Element).name))
                .map((x) => textOf((x as Element).children).replace(/\s+/g, ' ').trim()));
            } else if (['thead', 'tbody', 'tfoot'].includes(e.name)) collect(e.children);
          }
        };
        collect(el.children);
        const tableNo = blocks.filter((b) => b.kind === 'table').length + 1;
        if (rows.length) {
          blocks.push({ kind: 'table', text: rows.map((r) => r.join(' ')).join('\n'), header: rows[0], rows: rows.slice(1),
            locator: { table: `T${tableNo}`, paragraphs: [ordinal, ordinal] } });
        }
        ordinal += 1;
      } else if (el.name === 'br') {
        para += '\n';
      } else if (HTML_BLOCK.has(el.name)) {
        flush();
        walk(el.children);
        flush();
      } else {
        walk(el.children);
      }
    }
  };
  walk(dom.children);
  flush();
  const findings: Finding[] = [];
  const active = counts.scripts + counts.handlers + counts.jsLinks + counts.embedded;
  if (active) {
    findings.push({ code: 'ACTIVE_CONTENT_REMOVED', severity: 'WARNING',
      detail: `Eliminado sin ejecutar: ${counts.scripts} script(s), ${counts.handlers} manejador(es) de eventos, ${counts.jsLinks} enlace(s) javascript:, ${counts.embedded} objeto(s) incrustado(s)` });
  }
  const plain = blocks.map((b) => b.text).join('\n\n');
  return { format: 'HTML', parser: 'htmlparser2', parserVersion: '10.0.0', mode: 'TEXT_EXTRACTION', blocks,
    units: [unit('section', 'html', title || 'Documento HTML', plain, opts)], findings, metadata: { encoding, title: title || null, activeContent: counts } };
}

// ------------------------------------------------------------------ XML (OOXML)
type XNode = Record<string, unknown>;
const xml = new XMLParser({ preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '@_', trimValues: false,
  processEntities: true, htmlEntities: false, parseTagValue: false, parseAttributeValue: false });

function parseXml(s: string, name: string): XNode[] {
  if (/<!DOCTYPE/i.test(s)) throw new ExtractionError('CORRUPT_STRUCTURE', `${name} declara DOCTYPE (no permitido en OOXML)`);
  try {
    return xml.parse(s) as XNode[];
  } catch (err) {
    throw new ExtractionError('CORRUPT_STRUCTURE', `${name}: XML inválido (${(err as Error).message.slice(0, 120)})`);
  }
}
const tagOf = (n: XNode) => Object.keys(n).find((k) => k !== ':@') ?? '';
const kids = (n: XNode): XNode[] => (Array.isArray(n[tagOf(n)]) ? (n[tagOf(n)] as XNode[]) : []);
const attr = (n: XNode, a: string): string | undefined => (n[':@'] as Record<string, string> | undefined)?.[`@_${a}`];
function find(nodes: XNode[], tag: string): XNode | undefined {
  return nodes.find((n) => tagOf(n) === tag);
}
function findDeep(nodes: XNode[], tag: string, out: XNode[] = []): XNode[] {
  for (const n of nodes) {
    if (tagOf(n) === tag) out.push(n);
    findDeep(kids(n), tag, out);
  }
  return out;
}

class OoxmlPackage {
  private readonly entries: Map<string, ZipEntry>;

  constructor(private readonly buf: Buffer, private readonly opts: ExtractOptions) {
    try {
      this.entries = new Map(listZipEntries(buf, 5_000).map((e) => [e.name, e]));
    } catch (err) {
      throw new ExtractionError('CORRUPT_STRUCTURE', (err as Error).message);
    }
  }
  has(name: string): boolean {
    return this.entries.has(name);
  }
  names(): string[] {
    return [...this.entries.keys()];
  }
  text(name: string): string | null {
    const e = this.entries.get(name);
    if (!e) return null;
    if (e.uncompressedSize > this.opts.maxEntryBytes) throw new ExtractionError('EXTRACTION_RESOURCE_LIMIT', `${name} supera el tamaño permitido`);
    try {
      return readZipEntry(this.buf, e, this.opts.maxEntryBytes).toString('utf8');
    } catch (err) {
      throw new ExtractionError('CORRUPT_STRUCTURE', `${name}: ${(err as Error).message}`);
    }
  }
  xml(name: string): XNode[] | null {
    const t = this.text(name);
    return t === null ? null : parseXml(t, name);
  }
  rels(name: string): Map<string, { target: string; type: string; external: boolean }> {
    const dir = name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : '';
    const relName = `${dir ? `${dir}/` : ''}_rels/${name.slice(name.lastIndexOf('/') + 1)}.rels`;
    const out = new Map<string, { target: string; type: string; external: boolean }>();
    const nodes = this.xml(relName);
    if (!nodes) return out;
    for (const r of findDeep(nodes, 'Relationship')) {
      const external = attr(r, 'TargetMode') === 'External';
      const target = attr(r, 'Target') ?? '';
      out.set(attr(r, 'Id') ?? '', { type: attr(r, 'Type') ?? '', external,
        target: external ? target : normalizePath(target.startsWith('/') ? target.slice(1) : `${dir ? `${dir}/` : ''}${target}`) });
    }
    return out;
  }
}

function normalizePath(p: string): string {
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '..') out.pop();
    else if (seg && seg !== '.') out.push(seg);
  }
  return out.join('/');
}

/** Texto de un párrafo WordprocessingML (runs, tabulaciones, saltos, hipervínculos, inserciones). */
function wText(nodes: XNode[]): string {
  let s = '';
  for (const n of nodes) {
    const t = tagOf(n);
    if (t === '#text') s += String(n['#text']);
    else if (t === 'w:t') s += kids(n).map((k) => String(k['#text'] ?? '')).join('');
    else if (t === 'w:tab') s += '\t';
    else if (t === 'w:br' || t === 'w:cr') s += '\n';
    else if (['w:r', 'w:hyperlink', 'w:ins', 'w:smartTag', 'w:fldSimple', 'w:sdt', 'w:sdtContent', 'w:customXml'].includes(t)) s += wText(kids(n));
  }
  return s;
}

async function extractDocx(buf: Buffer, opts: ExtractOptions): Promise<ExtractionResult> {
  const pkg = new OoxmlPackage(buf, opts);
  const doc = pkg.xml('word/document.xml');
  if (!doc) throw new ExtractionError('CORRUPT_STRUCTURE', 'Falta word/document.xml');
  const body = find(kids(find(doc, 'w:document') ?? {}), 'w:body');
  if (!body) throw new ExtractionError('CORRUPT_STRUCTURE', 'Documento sin cuerpo (w:body)');
  const blocks: Block[] = [];
  const findings: Finding[] = [];
  let p = 0;
  let tables = 0;
  let nested = 0;
  let list: { items: string[]; from: number } | null = null;
  const flushList = () => {
    if (list) blocks.push({ kind: 'list', text: list.items.join('\n'), locator: { paragraphs: [list.from, p - 1] } });
    list = null;
  };
  const visit = (nodes: XNode[]) => {
    for (const n of nodes) {
      const t = tagOf(n);
      if (t === 'w:p') {
        const pPr = find(kids(n), 'w:pPr');
        const style = pPr ? attr(find(kids(pPr), 'w:pStyle') ?? {}, 'w:val') ?? '' : '';
        const outline = pPr ? attr(find(kids(pPr), 'w:outlineLvl') ?? {}, 'w:val') : undefined;
        const isList = pPr ? Boolean(find(kids(pPr), 'w:numPr')) || /^(List|Lista|Vi[ñn]eta)/i.test(style) : false;
        const text = wText(kids(n)).replace(/[ \t]+$/g, '').trim();
        const hm = /^(?:heading|t[ií]tulo|titulo|ttulo)\s*(\d)$/i.exec(style);
        const level = hm ? Number(hm[1]) : /^title$/i.test(style) ? 1 : /^subtitle$/i.test(style) ? 2 : outline !== undefined ? Number(outline) + 1 : 0;
        if (!text) {
          p += 1;
          continue;
        }
        if (level >= 1 && level <= 6) {
          flushList();
          blocks.push({ kind: 'heading', level, text, locator: { paragraphs: [p, p] } });
        } else if (isList) {
          if (!list) list = { items: [], from: p };
          list.items.push(text);
        } else {
          flushList();
          blocks.push({ kind: 'paragraph', text, locator: { paragraphs: [p, p] } });
        }
        p += 1;
      } else if (t === 'w:tbl') {
        flushList();
        tables += 1;
        const rows = findDeep(kids(n), 'w:tr').filter((tr) => !hasAncestorTable(kids(n), tr));
        const data = rows.map((tr) => kids(tr).filter((c) => tagOf(c) === 'w:tc').map((tc) => {
          if (findDeep(kids(tc), 'w:tbl').length) nested += 1;
          return findDeep(kids(tc), 'w:p').map((pp) => wText(kids(pp)).trim()).filter(Boolean).join(' ');
        }));
        blocks.push({ kind: 'table', text: data.map((r) => r.join(' ')).join('\n'), header: data[0] ?? [], rows: data.slice(1),
          locator: { table: `T${tables}`, paragraphs: [p, p] } });
        p += 1;
      } else if (t === 'w:sdt') {
        visit(kids(find(kids(n), 'w:sdtContent') ?? {}));
      } else if (t === 'w:customXml' || t === 'w:ins') {
        visit(kids(n));
      }
    }
  };
  visit(kids(body));
  flushList();
  // Notas al pie (ids 0 y -1 son separadores)
  const fn = pkg.xml('word/footnotes.xml');
  if (fn) {
    const notes = findDeep(fn, 'w:footnote').filter((f) => Number(attr(f, 'w:id')) > 0)
      .map((f) => `Nota ${attr(f, 'w:id')}: ${findDeep(kids(f), 'w:p').map((pp) => wText(kids(pp)).trim()).filter(Boolean).join(' ')}`);
    if (notes.length) blocks.push({ kind: 'notes', text: notes.join('\n'), locator: { paragraphs: [p, p] } });
  }
  const sourceTables = findDeep(kids(body), 'w:tbl').length;
  if (nested) findings.push({ code: 'TABLE_NESTED_FLATTENED', severity: 'WARNING', detail: `${nested} tabla(s) anidada(s) convertidas a texto` });
  if (sourceTables !== tables + nested) {
    findings.push({ code: 'TABLE_LOSS', severity: 'WARNING', detail: `Tablas en el original: ${sourceTables}; extraídas: ${tables}` });
  }
  const media = pkg.names().filter((n) => n.startsWith('word/media/')).length;
  if (media) findings.push({ code: 'IMAGES_NOT_EXTRACTED', severity: 'INFO', detail: `${media} imagen(es) sin OCR` });
  if (pkg.has('word/comments.xml')) findings.push({ code: 'COMMENTS_OMITTED', severity: 'INFO', detail: 'Comentarios de revisión no incluidos' });
  const core = pkg.text('docProps/core.xml');
  const title = core ? /<dc:title>([^<]*)<\/dc:title>/.exec(core)?.[1] ?? null : null;
  // Unidades del original: secciones por título
  const units: SourceUnit[] = [];
  let current = { label: 'Inicio', text: [] as string[] };
  const pushUnit = () => {
    if (current.text.length || units.length === 0) units.push(unit('section', `s${units.length + 1}`, current.label, current.text.join('\n'), opts));
  };
  for (const b of blocks) {
    if (b.kind === 'heading') {
      pushUnit();
      current = { label: b.text, text: [] };
    } else current.text.push(b.text);
  }
  pushUnit();
  return { format: 'DOCX', parser: 'omnicontact-ooxml-docx', parserVersion: '1.0.0', mode: 'TEXT_EXTRACTION', blocks, units: units.filter((u) => u.charCount || units.length === 1),
    findings, metadata: { title, paragraphs: p, tables, footnotes: Boolean(fn) } };
}

function hasAncestorTable(root: XNode[], target: XNode): boolean {
  // true si `target` (w:tr) pertenece a una tabla anidada dentro de `root`
  const nestedTables = findDeep(root, 'w:tbl');
  return nestedTables.some((t) => findDeep(kids(t), 'w:tr').includes(target));
}

// ------------------------------------------------------------------ PPTX
function aText(nodes: XNode[]): string[] {
  return findDeep(nodes, 'a:p').map((p) => kids(p).map((r) => {
    const t = tagOf(r);
    if (t === 'a:r' || t === 'a:fld') return findDeep(kids(r), 'a:t').map((x) => kids(x).map((k) => String(k['#text'] ?? '')).join('')).join('');
    if (t === 'a:br') return '\n';
    return '';
  }).join('').trim()).filter(Boolean);
}

async function extractPptx(buf: Buffer, opts: ExtractOptions): Promise<ExtractionResult> {
  const pkg = new OoxmlPackage(buf, opts);
  const pres = pkg.xml('ppt/presentation.xml');
  if (!pres) throw new ExtractionError('CORRUPT_STRUCTURE', 'Falta ppt/presentation.xml');
  const rels = pkg.rels('ppt/presentation.xml');
  const order = findDeep(pres, 'p:sldId').map((s) => rels.get(attr(s, 'r:id') ?? '')?.target).filter((x): x is string => Boolean(x));
  const slides = order.length ? order : pkg.names().filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => Number(/(\d+)\.xml$/.exec(a)![1]) - Number(/(\d+)\.xml$/.exec(b)![1]));
  const blocks: Block[] = [];
  const units: SourceUnit[] = [];
  const findings: Finding[] = [];
  let notesOmitted = 0;
  let hidden = 0;
  let tableNo = 0;
  for (const [i, name] of slides.entries()) {
    const n = i + 1;
    const x = pkg.xml(name);
    if (!x) {
      findings.push({ code: 'CORRUPT_STRUCTURE', severity: 'WARNING', detail: `Falta la diapositiva ${n}`, locator: { slide: n } });
      continue;
    }
    const sld = find(x, 'p:sld');
    if (sld && attr(sld, 'show') === '0') hidden += 1;
    const tree = findDeep(x, 'p:spTree')[0];
    const shapes = tree ? findDeep(kids(tree), 'p:sp') : [];
    let title = '';
    const body: string[] = [];
    for (const sp of shapes) {
      const ph = findDeep(kids(sp), 'p:ph')[0];
      const type = ph ? attr(ph, 'type') ?? 'body' : '';
      const lines = aText(kids(find(kids(sp), 'p:txBody') ?? {}));
      if (['title', 'ctrTitle'].includes(type) && !title) title = lines.join(' ');
      else body.push(...lines);
    }
    blocks.push({ kind: 'heading', level: 2, text: `Diapositiva ${n}${title ? `: ${title}` : ''}`, locator: { slide: n } });
    if (body.length) blocks.push({ kind: body.length > 1 ? 'list' : 'paragraph', text: body.join('\n'), locator: { slide: n } });
    const unitText = [title, ...body];
    for (const tbl of tree ? findDeep(kids(tree), 'a:tbl') : []) {
      tableNo += 1;
      const rows = findDeep(kids(tbl), 'a:tr').map((tr) => kids(tr).filter((c) => tagOf(c) === 'a:tc').map((tc) => aText(kids(tc)).join(' ')));
      blocks.push({ kind: 'table', text: rows.map((r) => r.join(' ')).join('\n'), header: rows[0] ?? [], rows: rows.slice(1),
        locator: { slide: n, table: `T${tableNo}` } });
      unitText.push(...rows.map((r) => r.join(' | ')));
    }
    const notesTarget = [...pkg.rels(name).values()].find((r) => /\/notesSlide$/.test(r.type))?.target;
    if (notesTarget) {
      const notes = aText(pkg.xml(notesTarget) ?? []).filter((l) => !/^\d+$/.test(l));
      if (notes.length && opts.includeSlideNotes) {
        blocks.push({ kind: 'notes', text: notes.join('\n'), locator: { slide: n } });
        unitText.push(`[Notas] ${notes.join(' ')}`);
      } else if (notes.length) notesOmitted += 1;
    }
    units.push(unit('slide', `slide-${n}`, `Diapositiva ${n}`, unitText.filter(Boolean).join('\n'), opts));
  }
  if (!slides.length) throw new ExtractionError('CORRUPT_STRUCTURE', 'La presentación no tiene diapositivas');
  const empty = units.filter((u) => u.charCount === 0).map((u) => u.label);
  if (empty.length) findings.push({ code: 'EMPTY_UNITS', severity: 'WARNING', detail: `Sin texto: ${empty.join(', ')}` });
  if (notesOmitted) findings.push({ code: 'NOTES_OMITTED', severity: 'INFO', detail: `${notesOmitted} diapositiva(s) con notas del orador no incluidas (configurable)` });
  if (hidden) findings.push({ code: 'HIDDEN_SLIDES', severity: 'WARNING', detail: `${hidden} diapositiva(s) oculta(s) incluidas en la extracción` });
  const media = pkg.names().filter((x) => x.startsWith('ppt/media/')).length;
  if (media) findings.push({ code: 'IMAGES_NOT_EXTRACTED', severity: 'INFO', detail: `${media} imagen(es) sin OCR` });
  return { format: 'PPTX', parser: 'omnicontact-ooxml-pptx', parserVersion: '1.0.0', mode: 'TEXT_EXTRACTION', blocks, units, findings,
    metadata: { slides: slides.length, tables: tableNo, notesIncluded: opts.includeSlideNotes } };
}

// ------------------------------------------------------------------ XLSX
function cellText(v: unknown, formulas: { n: number }): { text: string; formula?: string } {
  if (v === null || v === undefined) return { text: '' };
  if (v instanceof Date) return { text: isNaN(v.getTime()) ? '' : v.toISOString().replace('T00:00:00.000Z', '') };
  if (typeof v !== 'object') return { text: String(v) };
  const o = v as Record<string, unknown>;
  if ('formula' in o || 'sharedFormula' in o) {
    formulas.n += 1;
    const r = cellText(o.result, formulas);
    return { text: r.text, formula: String(o.formula ?? o.sharedFormula ?? '') };
  }
  if (Array.isArray(o.richText)) return { text: (o.richText as Array<{ text: string }>).map((t) => t.text).join('') };
  if ('text' in o) return { text: String(o.text ?? '') };
  if ('error' in o) return { text: String(o.error) };
  return { text: '' };
}

async function extractXlsx(buf: Buffer, opts: ExtractOptions): Promise<ExtractionResult> {
  // exceljs solo lee valores almacenados: no recalcula fórmulas ni ejecuta macros
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ExcelJS = require('exceljs') as typeof import('exceljs');
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf as unknown as ArrayBuffer);
  } catch (err) {
    throw new ExtractionError('CORRUPT_STRUCTURE', `Libro ilegible: ${(err as Error).message.slice(0, 160)}`);
  }
  const blocks: Block[] = [];
  const units: SourceUnit[] = [];
  const findings: Finding[] = [];
  const formulas = { n: 0 };
  let cells = 0;
  let truncated = false;
  const hiddenSheets: string[] = [];
  wb.eachSheet((ws) => {
    if (truncated) return;
    if (ws.state && ws.state !== 'visible') hiddenSheets.push(ws.name);
    const rows: Array<{ n: number; cells: Map<number, string> }> = [];
    let minCol = Infinity;
    let maxCol = 0;
    const raw: string[] = [];
    ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      if (truncated) return;
      const m = new Map<number, string>();
      row.eachCell({ includeEmpty: false }, (cell, col) => {
        cells += 1;
        if (cells > opts.maxCells) {
          truncated = true;
          return;
        }
        const c = cellText(cell.value, formulas);
        if (c.text.trim() === '') return;
        m.set(col, c.text);
        minCol = Math.min(minCol, col);
        maxCol = Math.max(maxCol, col);
        raw.push(`${cell.address}: ${c.text}${c.formula ? ` [=${c.formula}]` : ''}`);
      });
      if (m.size) rows.push({ n: rowNumber, cells: m });
    });
    const sheetText = raw.join('\n');
    units.push(unit('sheet', `sheet-${ws.id}`, `Hoja «${ws.name}»`, sheetText, opts));
    if (!rows.length) return;
    const span = (r: { cells: Map<number, string> }) => Array.from({ length: maxCol - minCol + 1 }, (_, i) => r.cells.get(minCol + i) ?? '');
    blocks.push({ kind: 'heading', level: 2, text: `Hoja: ${ws.name}`, locator: { sheet: ws.name } });
    blocks.push({ kind: 'table', text: rows.map((r) => span(r).join(' ')).join('\n'), header: span(rows[0]), rows: rows.slice(1).map(span),
      rowNumbers: rows.slice(1).map((r) => r.n), firstColumn: minCol,
      locator: { sheet: ws.name, table: `${ws.name}!T1`, rows: [rows[0].n, rows[rows.length - 1].n] } });
  });
  if (truncated) findings.push({ code: 'EXTRACTION_TRUNCATED', severity: 'WARNING', detail: `Se alcanzó el máximo de ${opts.maxCells} celdas` });
  if (hiddenSheets.length) findings.push({ code: 'HIDDEN_SHEETS', severity: 'WARNING', detail: `Hojas ocultas incluidas: ${hiddenSheets.join(', ')}` });
  if (formulas.n) findings.push({ code: 'FORMULAS_AS_STORED_VALUES', severity: 'INFO', detail: `${formulas.n} fórmula(s): se usa el valor almacenado; no se recalculan` });
  const empty = units.filter((u) => u.charCount === 0).map((u) => u.label);
  if (empty.length && empty.length < units.length) findings.push({ code: 'EMPTY_UNITS', severity: 'INFO', detail: `Sin datos: ${empty.join(', ')}` });
  return { format: 'XLSX', parser: 'exceljs', parserVersion: '4.4.0', mode: 'TEXT_EXTRACTION', blocks, units, findings,
    metadata: { sheets: units.length, cells, formulas: formulas.n } };
}

// ------------------------------------------------------------------ PDF
async function extractPdf(buf: Buffer, opts: ExtractOptions): Promise<ExtractionResult> {
  // pdfjs-dist es ESM: import dinámico real (no transformado a require)
  const dynamicImport = new Function('s', 'return import(s)') as (s: string) => Promise<typeof import('pdfjs-dist')>;
  const pdfjs = await dynamicImport('pdfjs-dist/legacy/build/pdf.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
  const standardFontDataUrl = require.resolve('pdfjs-dist/package.json').replace(/package\.json$/, 'standard_fonts/');
  let doc: Awaited<ReturnType<typeof pdfjs.getDocument>['promise']>;
  try {
    doc = await pdfjs.getDocument({ data: new Uint8Array(buf), isEvalSupported: false, disableFontFace: true, useSystemFonts: false,
      verbosity: 0, standardFontDataUrl, enableXfa: false, stopAtErrors: false }).promise;
  } catch (err) {
    const name = (err as { name?: string }).name ?? '';
    if (name === 'PasswordException') throw new ExtractionError('ENCRYPTED_DOCUMENT', 'PDF protegido con contraseña');
    throw new ExtractionError('CORRUPT_STRUCTURE', `PDF ilegible: ${(err as Error).message.slice(0, 160)}`);
  }
  const imageOps = new Set([pdfjs.OPS.paintImageXObject, pdfjs.OPS.paintInlineImageXObject, pdfjs.OPS.paintImageMaskXObject,
    pdfjs.OPS.paintImageXObjectRepeat].filter((x) => typeof x === 'number'));
  const pages = Math.min(doc.numPages, opts.maxPages);
  const blocks: Block[] = [];
  const units: SourceUnit[] = [];
  const findings: Finding[] = [];
  const scanned: number[] = [];
  const empty: number[] = [];
  const failed: number[] = [];
  for (let n = 1; n <= pages; n += 1) {
    let lines: Array<{ text: string; height: number }> = [];
    let hasImage = false;
    try {
      const page = await doc.getPage(n);
      const tc = await page.getTextContent();
      let cur = '';
      let h = 0;
      for (const it of tc.items as Array<{ str?: string; hasEOL?: boolean; height?: number }>) {
        if (typeof it.str !== 'string') continue;
        cur += it.str;
        h = Math.max(h, it.height ?? 0);
        if (it.hasEOL) {
          lines.push({ text: cur, height: h });
          cur = '';
          h = 0;
        }
      }
      if (cur) lines.push({ text: cur, height: h });
      lines = lines.map((l) => ({ ...l, text: l.text.replace(/\s+/g, ' ').trim() }));
      const ops = await page.getOperatorList();
      hasImage = ops.fnArray.some((f: number) => imageOps.has(f));
      page.cleanup();
    } catch (err) {
      failed.push(n);
      units.push(unit('page', `page-${n}`, `Página ${n}`, '', opts));
      findings.push({ code: 'PAGE_EXTRACTION_FAILED', severity: 'WARNING', detail: (err as Error).message.slice(0, 120), locator: { page: n } });
      continue;
    }
    const pageText = lines.map((l) => l.text).filter(Boolean).join('\n');
    units.push(unit('page', `page-${n}`, `Página ${n}`, pageText, opts));
    if (pageText.replace(/\s+/g, '').length < 10) {
      if (hasImage) scanned.push(n);
      else empty.push(n);
      continue;
    }
    // Títulos: líneas cortas con letra claramente mayor que la mediana de la página
    // Mediana ponderada por caracteres: el tamaño del cuerpo de texto, aunque la página tenga pocas líneas
    const weighted = lines.filter((l) => l.height > 0 && l.text).sort((a, b) => a.height - b.height);
    const totalChars = weighted.reduce((a, l) => a + l.text.length, 0);
    let acc = 0;
    const median = weighted.find((l) => (acc += l.text.length) >= totalChars / 2)?.height ?? 0;
    let para: string[] = [];
    const flush = () => {
      if (para.length) blocks.push({ kind: 'paragraph', text: para.join('\n'), locator: { page: n } });
      para = [];
    };
    for (const l of lines) {
      if (!l.text) {
        flush();
        continue;
      }
      if (median > 0 && l.height >= median * 1.3 && l.text.length <= 120) {
        flush();
        blocks.push({ kind: 'heading', level: 2, text: l.text, locator: { page: n } });
      } else para.push(l.text);
    }
    flush();
  }
  if (doc.numPages > pages) findings.push({ code: 'EXTRACTION_TRUNCATED', severity: 'WARNING', detail: `Solo se procesaron ${pages} de ${doc.numPages} páginas` });
  if (scanned.length) {
    findings.push({ code: 'OCR_REQUIRED', severity: scanned.length === pages ? 'BLOCKER' : 'WARNING',
      detail: `Página(s) escaneada(s) sin texto: ${scanned.join(', ')}. No hay motor OCR aprobado; ese contenido no se extrajo`, locator: { pages: scanned } });
  }
  if (empty.length) findings.push({ code: 'EMPTY_PAGES', severity: 'WARNING', detail: `Página(s) vacía(s): ${empty.join(', ')}`, locator: { pages: empty } });
  if (failed.length === pages) findings.push({ code: 'CORRUPT_STRUCTURE', severity: 'BLOCKER', detail: 'No se pudo leer ninguna página' });
  findings.push({ code: 'PDF_TABLES_AS_TEXT', severity: 'INFO', detail: 'Las tablas de un PDF se extraen como texto por página (sin estructura de celdas)' });
  const extracted = blocks.length > 0;
  await doc.destroy();
  return { format: 'PDF', parser: 'pdfjs-dist', parserVersion: pdfjs.version, mode: extracted ? 'TEXT_EXTRACTION' : 'NOT_EXTRACTED', blocks, units, findings,
    metadata: { pages: doc.numPages, processedPages: pages, scannedPages: scanned, emptyPages: empty, ocrApplied: false } };
}
