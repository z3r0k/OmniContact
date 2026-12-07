/**
 * Modelo documental común a todos los extractores (Fase 6, Blueprint §7.3-§7.5).
 *
 * Un extractor produce BLOQUES (título, párrafo, lista, tabla, notas) con su LOCALIZADOR
 * (página, hoja y rango, diapositiva, tabla, líneas o párrafos del original). De los bloques
 * salen el Markdown normalizado, los fragmentos (chunks) y el informe de calidad. El Markdown
 * nunca se usa para reconstruir localizadores: siempre vienen del original.
 */
export interface Locator {
  page?: number;
  pages?: number[];
  sheet?: string;
  range?: string;
  slide?: number;
  table?: string;
  lines?: [number, number];
  paragraphs?: [number, number];
  rows?: [number, number];
}

export interface Block {
  kind: 'heading' | 'paragraph' | 'list' | 'table' | 'notes';
  text: string;
  level?: number;
  header?: string[];
  rows?: string[][];
  /** Para hojas/CSV: número de fila del original de cada fila de `rows` (1-based). */
  rowNumbers?: number[];
  /** Para hojas/CSV: primera columna (1-based) del rango. */
  firstColumn?: number;
  locator: Locator;
}

export interface Finding {
  code: string;
  severity: 'INFO' | 'WARNING' | 'BLOCKER';
  detail?: string;
  locator?: Locator;
}

/** Unidad del original (página, hoja, diapositiva o sección) para la vista «original vs Markdown». */
export interface SourceUnit {
  kind: 'page' | 'sheet' | 'slide' | 'section';
  id: string;
  label: string;
  charCount: number;
  text: string;
}

export interface ExtractionResult {
  format: string;
  parser: string;
  parserVersion: string;
  mode: 'TEXT_EXTRACTION' | 'NOT_EXTRACTED';
  blocks: Block[];
  units: SourceUnit[];
  findings: Finding[];
  metadata: Record<string, unknown>;
}

export const INGESTION_VERSION = 'omnicontact-ingestion/1.0.0';

// ------------------------------------------------------------------ Markdown normalizado
function escapeCell(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

export function tableToMarkdown(header: string[], rows: string[][]): string {
  const width = Math.max(header.length, ...rows.map((r) => r.length), 1);
  const pad = (r: string[]) => Array.from({ length: width }, (_, i) => escapeCell(r[i] ?? ''));
  const head = pad(header.length ? header : Array.from({ length: width }, (_, i) => `Columna ${i + 1}`));
  return [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${pad(r).join(' | ')} |`)].join('\n');
}

export function blockToMarkdown(b: Block): string {
  switch (b.kind) {
    case 'heading':
      return `${'#'.repeat(Math.min(Math.max(b.level ?? 1, 1), 6))} ${b.text.trim()}`;
    case 'list':
      return b.text.split('\n').filter((l) => l.trim()).map((l) => `- ${l.trim()}`).join('\n');
    case 'table':
      return tableToMarkdown(b.header ?? [], b.rows ?? []);
    case 'notes':
      return b.text.split('\n').map((l) => `> ${l}`).join('\n');
    default:
      return b.text.trim();
  }
}

export function blocksToMarkdown(blocks: Block[]): string {
  return blocks.map(blockToMarkdown).filter((s) => s.length > 0).join('\n\n').trim() + '\n';
}

// ------------------------------------------------------------------ Fragmentación semántica
export interface ChunkDraft {
  index: number;
  sectionTitle: string;
  sectionPath: string[];
  content: string;
  tokenCount: number;
  pageNumber: number | null;
  sheetName: string | null;
  cellRange: string | null;
  slideNumber: number | null;
  tableIdentifier: string | null;
  locator: Record<string, unknown>;
}

export const DEFAULT_CHUNK_WORDS = 300;

function words(s: string): number {
  return s.split(/\s+/).filter(Boolean).length;
}

export function columnLetter(n: number): string {
  let s = '';
  let x = n;
  while (x > 0) {
    const m = (x - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    x = Math.floor((x - 1) / 26);
  }
  return s || 'A';
}

/**
 * Fragmentos por secciones (un título abre sección), sin mezclar secciones y sin cortar filas
 * de tabla: una tabla grande se divide por grupos de filas repitiendo el encabezado. Cada
 * fragmento lleva su localizador (página, hoja y rango, diapositiva, tabla).
 */
export function chunkBlocks(title: string, blocks: Block[], maxWords = DEFAULT_CHUNK_WORDS): ChunkDraft[] {
  const chunks: ChunkDraft[] = [];
  const path: string[] = [title];
  let section = title;
  let buffer: Block[] = [];

  const push = (content: string, bl: Block[], extra: Partial<ChunkDraft> = {}) => {
    const text = content.trim();
    if (!text) return;
    const pages = [...new Set(bl.flatMap((b) => b.locator.pages ?? (b.locator.page ? [b.locator.page] : [])))].sort((a, b) => a - b);
    const slides = [...new Set(bl.map((b) => b.locator.slide).filter((x): x is number => typeof x === 'number'))];
    const sheets = [...new Set(bl.map((b) => b.locator.sheet).filter((x): x is string => typeof x === 'string'))];
    const lines = bl.map((b) => b.locator.lines).filter((x): x is [number, number] => Array.isArray(x));
    const paragraphs = bl.map((b) => b.locator.paragraphs).filter((x): x is [number, number] => Array.isArray(x));
    chunks.push({
      index: chunks.length,
      sectionTitle: section,
      sectionPath: path.filter((s): s is string => typeof s === 'string' && s.length > 0),
      content: text,
      tokenCount: Math.max(1, Math.ceil(words(text) * 1.3)),
      pageNumber: pages[0] ?? null,
      sheetName: sheets[0] ?? null,
      cellRange: null,
      slideNumber: slides[0] ?? null,
      tableIdentifier: null,
      locator: {
        pages: pages.length ? pages : undefined,
        slides: slides.length ? slides : undefined,
        lines: lines.length ? [lines[0][0], lines[lines.length - 1][1]] : undefined,
        paragraphs: paragraphs.length ? [paragraphs[0][0], paragraphs[paragraphs.length - 1][1]] : undefined,
        blockKinds: [...new Set(bl.map((b) => b.kind))],
      },
      ...extra,
    });
  };
  const flush = () => {
    let acc: Block[] = [];
    let n = 0;
    for (const b of buffer) {
      const w = words(b.text);
      if (acc.length && n + w > maxWords) {
        push(acc.map(blockToMarkdown).join('\n\n'), acc);
        acc = [];
        n = 0;
      }
      acc.push(b);
      n += w;
    }
    if (acc.length) push(acc.map(blockToMarkdown).join('\n\n'), acc);
    buffer = [];
  };

  for (const b of blocks) {
    if (b.kind === 'heading') {
      flush();
      const level = Math.min(Math.max(b.level ?? 1, 1), 6);
      path.splice(level);
      path[level] = b.text.trim();
      section = b.text.trim();
      continue;
    }
    if (b.kind === 'table') {
      flush();
      const header = b.header ?? [];
      const rows = b.rows ?? [];
      const headerWords = words(header.join(' '));
      let start = 0;
      while (start < rows.length || (rows.length === 0 && start === 0)) {
        let end = start;
        let n = headerWords;
        do {
          n += words((rows[end] ?? []).join(' '));
          end += 1;
        } while (end < rows.length && n + words(rows[end].join(' ')) <= maxWords);
        const slice = rows.slice(start, end);
        let range: string | null = b.locator.range ?? null;
        if (b.rowNumbers && b.rowNumbers.length) {
          const first = b.firstColumn ?? 1;
          const width = Math.max(header.length, ...slice.map((r) => r.length), 1);
          const r0 = b.rowNumbers[start];
          const r1 = b.rowNumbers[Math.min(end, rows.length) - 1];
          range = `${columnLetter(first)}${r0}:${columnLetter(first + width - 1)}${r1}`;
        }
        push(`${section !== title ? `${section}\n\n` : ''}${tableToMarkdown(header, slice)}`, [b], {
          cellRange: range,
          tableIdentifier: b.locator.table ?? null,
          sheetName: b.locator.sheet ?? null,
          pageNumber: b.locator.page ?? null,
          slideNumber: b.locator.slide ?? null,
        });
        start = end;
        if (rows.length === 0) break;
      }
      continue;
    }
    buffer.push(b);
  }
  flush();
  return chunks;
}

// ------------------------------------------------------------------ Datos personales y calidad
export function detectPiiKinds(text: string): Record<string, number> {
  const count = (re: RegExp) => (text.match(re) ?? []).length;
  const out: Record<string, number> = {
    CORREO_ELECTRONICO: count(/[\w.+-]+@[\w-]+\.[\w.]+/g),
    TELEFONO_O_NUMERO_LARGO: count(/\+?\d[\d\s-]{8,}\d/g),
    POSIBLE_TARJETA: count(/\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g),
  };
  for (const k of Object.keys(out)) if (!out[k]) delete out[k];
  return out;
}

export interface QualityReport {
  status: 'PASSED' | 'WARNINGS' | 'BLOCKED';
  extractionMode: 'TEXT_EXTRACTION' | 'NOT_EXTRACTED' | 'MANUAL';
  findings: Finding[];
  stats: { blocks: number; tables: number; characters: number; units: number; emptyUnits: number; pii: Record<string, number> };
}

/**
 * Control de calidad (Blueprint §7.2 paso 9): páginas vacías, contenido no extraído (OCR
 * requerido), pérdida de tablas, extracción parcial o truncada, estructura corrupta y datos
 * personales. BLOCKED impide revisar y publicar; WARNINGS exige reconocimiento de quien aprueba.
 */
export function assessQuality(r: ExtractionResult, manual = false): QualityReport {
  const findings: Finding[] = [...r.findings];
  const text = r.blocks.map((b) => b.text).join('\n');
  const characters = text.replace(/\s+/g, '').length;
  const emptyUnits = r.units.filter((u) => u.charCount === 0).length;
  const pii = detectPiiKinds(text);
  if (r.mode === 'NOT_EXTRACTED' && !findings.some((f) => f.severity === 'BLOCKER')) {
    findings.push({ code: 'NOT_EXTRACTED', severity: 'BLOCKER', detail: 'No se obtuvo texto del original' });
  }
  if (r.mode === 'TEXT_EXTRACTION' && characters < 20) {
    findings.push({ code: 'EMPTY_DOCUMENT', severity: 'BLOCKER', detail: 'El documento no tiene contenido textual suficiente' });
  }
  if (Object.keys(pii).length) {
    findings.push({ code: 'PII_DETECTED', severity: 'WARNING',
      detail: `Posibles datos personales: ${Object.entries(pii).map(([k, v]) => `${k}=${v}`).join(', ')}` });
  }
  const blocked = findings.some((f) => f.severity === 'BLOCKER');
  const warned = findings.some((f) => f.severity === 'WARNING');
  return {
    status: blocked ? 'BLOCKED' : warned ? 'WARNINGS' : 'PASSED',
    extractionMode: manual ? 'MANUAL' : blocked && r.mode === 'NOT_EXTRACTED' ? 'NOT_EXTRACTED' : r.mode,
    findings,
    stats: { blocks: r.blocks.length, tables: r.blocks.filter((b) => b.kind === 'table').length, characters, units: r.units.length, emptyUnits, pii },
  };
}
