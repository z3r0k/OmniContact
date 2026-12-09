/**
 * Fixtures SINTÉTICAS de la Fase 6, construidas en memoria durante la prueba (ningún documento real).
 * PDF escrito a mano (objetos + xref), OOXML con jszip y XLSX con exceljs.
 */
import JSZip from 'jszip';

// ------------------------------------------------------------------ PDF
type PdfPage = { kind: 'text'; lines: Array<{ text: string; size: number }> } | { kind: 'image' } | { kind: 'blank' };

/** PDF mínimo válido. `extra` agrega objetos/claves al catálogo (p. ej. JavaScript) para probar contenido activo. */
export function buildPdf(pages: PdfPage[], extra: { catalog?: string; objects?: string[] } = {}): Buffer {
  const objs: string[] = [];
  const add = (s: string) => {
    objs.push(s);
    return objs.length;
  };
  const catalogId = add('');
  const pagesId = add('');
  const fontId = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const imageId = add('<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 4 >>\nstream\n\x00\xff\xff\x00\nendstream');
  const kids: number[] = [];
  for (const p of pages) {
    let content = '';
    if (p.kind === 'text') {
      let y = 760;
      for (const l of p.lines) {
        const esc = l.text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
        content += `BT /F1 ${l.size} Tf 72 ${y} Td (${esc}) Tj ET\n`;
        y -= Math.round(l.size * 1.8);
      }
    } else if (p.kind === 'image') {
      content = 'q 400 0 0 500 100 150 cm /Im1 Do Q\n';
    }
    const contentId = add(`<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}endstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Contents ${contentId} 0 R ` +
      `/Resources << /Font << /F1 ${fontId} 0 R >> /XObject << /Im1 ${imageId} 0 R >> >> >>`));
  }
  const extraIds = (extra.objects ?? []).map((o) => add(o));
  objs[pagesId - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
  objs[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R ${(extra.catalog ?? '').replace(/\$(\d+)/g, (_, i) => `${extraIds[Number(i)]} 0 R`)} >>`;
  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

export const textPdf = () => buildPdf([
  { kind: 'text', lines: [{ text: 'Politica de reembolsos sintetica', size: 24 }, { text: 'Los reembolsos por cobro duplicado se procesan en cinco dias habiles.', size: 11 },
    { text: 'El asesor debe validar la identidad del titular antes de gestionar la devolucion.', size: 11 }] },
  { kind: 'text', lines: [{ text: 'Excepciones', size: 24 }, { text: 'Las compras con tarjeta prepago se reembolsan como saldo en la cuenta del cliente.', size: 11 }] },
]);
export const scannedPdf = () => buildPdf([{ kind: 'image' }, { kind: 'image' }]);
export const javascriptPdf = () => buildPdf([{ kind: 'text', lines: [{ text: 'Documento con accion de apertura sintetica', size: 12 }] }],
  { catalog: '/OpenAction $0', objects: ['<< /S /JavaScript /JS (app.alert\\(1\\)) >>'] });
export const corruptPdf = () => Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 9 0 R >>\nbasura sin xref ni paginas\n%%EOF\n', 'latin1');

// ------------------------------------------------------------------ OOXML
const CT_DEFAULTS = '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>';
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

const wp = (text: string, style?: string, list = false) =>
  `<w:p>${style || list ? `<w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ''}${list ? '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>' : ''}</w:pPr>` : ''}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
const wtbl = (rows: string[][]) =>
  `<w:tbl>${rows.map((r) => `<w:tr>${r.map((c) => `<w:tc><w:p><w:r><w:t>${c}</w:t></w:r></w:p></w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`;

// `marker`: término único por ejecución. La base de pruebas es persistente y acumula copias de este
// documento; con el marcador, la búsqueda de la ejecución actual no depende del top-N de copias viejas.
export async function buildDocx(opts: { macro?: boolean; bombBytes?: number; remoteTemplate?: boolean; marker?: string } = {}): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${CT_DEFAULTS}` +
    `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8"?><w:document ${W}><w:body>` +
    wp('Procedimiento de bloqueo de tarjeta', 'Heading1') +
    wp(`Este procedimiento sintético${opts.marker ? ` (referencia ${opts.marker})` : ''} describe cómo bloquear una tarjeta reportada como perdida.`) +
    wp('Pasos', 'Heading2') +
    wp('Verificar identidad del titular', undefined, true) + wp('Confirmar el número de la tarjeta', undefined, true) + wp('Registrar el bloqueo en el sistema', undefined, true) +
    wp('Tiempos de atención', 'Heading2') +
    wtbl([['Canal', 'Tiempo objetivo'], ['Teléfono', '5 minutos'], ['WhatsApp', '15 minutos'], ['Correo', '4 horas']]) +
    '</w:body></w:document>');
  if (opts.macro) zip.file('word/vbaProject.bin', Buffer.from('macro sintética inofensiva (nunca se ejecuta)'));
  if (opts.bombBytes) zip.file('word/media/relleno.bin', Buffer.alloc(opts.bombBytes, 0));
  if (opts.remoteTemplate) {
    zip.file('word/_rels/settings.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate" Target="https://ejemplo.invalid/t.dotm" TargetMode="External"/></Relationships>');
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

export async function buildPptx(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${CT_DEFAULTS}` +
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>');
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>');
  zip.file('ppt/presentation.xml', '<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst></p:presentation>');
  zip.file('ppt/_rels/presentation.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
    '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/></Relationships>');
  const sp = (type: string | null, lines: string[]) => `<p:sp>${type ? `<p:nvSpPr><p:nvPr><p:ph type="${type}"/></p:nvPr></p:nvSpPr>` : ''}<p:txBody>${lines.map((l) => `<a:p><a:r><a:t>${l}</a:t></a:r></a:p>`).join('')}</p:txBody></p:sp>`;
  const slide = (inner: string) => '<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
    `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>${inner}</p:spTree></p:cSld></p:sld>`;
  zip.file('ppt/slides/slide1.xml', slide(sp('title', ['Campaña sintética de portabilidad']) + sp('body', ['Ofrecer la portabilidad solo a clientes con más de seis meses', 'No prometer descuentos no aprobados'])));
  zip.file('ppt/slides/slide2.xml', slide(sp('title', ['Tarifas de referencia']) +
    '<p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Plan</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Precio</a:t></a:r></a:p></a:txBody></a:tc></a:tr>' +
    '<a:tr><a:tc><a:txBody><a:p><a:r><a:t>Básico</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>10 USD</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>'));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

export async function buildXlsx(): Promise<Buffer> {
  // exceljs (CommonJS) se carga con require, igual que en el extractor
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Tarifas');
  ws.addRow(['Plan', 'Cargo mensual', 'Impuesto', 'Total']);
  ws.addRow(['Básico', 10, 1.9, { formula: 'B2+C2', result: 11.9 }]);
  ws.addRow(['Plus', 20, 3.8, { formula: 'B3+C3', result: 23.8 }]);
  ws.addRow(['Premium', 35, 6.65, { formula: 'B4+C4', result: 41.65 }]);
  const hidden = wb.addWorksheet('Notas internas', { state: 'hidden' });
  hidden.addRow(['Tabla sintética de uso interno para pruebas']);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export const csvFile = () => Buffer.from('motivo;canal;sla_horas\nReembolso;WhatsApp;24\nFraude;Teléfono;2\nCambio de plan;Correo;48\n', 'utf8');
export const htmlWithScript = () => Buffer.from('<!DOCTYPE html><html><head><title>FAQ</title><script>alert(1)</script></head><body><h1>Preguntas frecuentes sintéticas</h1>' +
  '<p>El horario de atención telefónica es de lunes a sábado de 7 a 19 horas.</p><iframe src="https://ejemplo.invalid"></iframe><ul><li>WhatsApp 24/7</li><li>Correo en 4 horas</li></ul></body></html>', 'utf8');
export const markdownFile = () => Buffer.from('---\ntitulo: Guía sintética\n---\n# Guía de cancelación\n\nPara cancelar el servicio el cliente debe solicitarlo por un canal autenticado.\n\n## Requisitos\n\n- Identidad verificada\n- Sin saldo pendiente\n\n| Paso | Responsable |\n|---|---|\n| Validar | Asesor |\n| Aprobar | Supervisor |\n', 'utf8');
export const txtFile = () => Buffer.from('Instrucciones sintéticas de cierre de caso.\n\nEl asesor confirma la solución con el cliente y registra la tipificación final.\n', 'utf8');
export const exeAsPdf = () => Buffer.concat([Buffer.from('MZ\x90\x00\x03\x00\x00\x00', 'latin1'), Buffer.alloc(200, 0x41)]);
export const EICAR = () => Buffer.from('X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*', 'ascii');
