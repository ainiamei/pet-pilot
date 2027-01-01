import { BrowserWindow } from 'electron';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { Marked, Renderer } from 'marked';
import { homedir } from 'node:os';
import { writeSpreadsheet } from './spreadsheetExport';
import { writePresentation } from './presentationExporter';

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// CRC32 table for pure-Node OpenXML (.docx) ZIP archive generation on Windows/Linux
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZipStoreArchive(files: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf-8');
    const crc = crc32(file.data);
    const size = file.data.length;

    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8); // Store (uncompressed)
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(size, 18);
    localHeader.writeUInt32LE(size, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBuf.copy(localHeader, 30);

    localParts.push(localHeader, file.data);

    const centralHeader = Buffer.alloc(46 + nameBuf.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(size, 20);
    centralHeader.writeUInt32LE(size, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    nameBuf.copy(centralHeader, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + size;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function buildPureOpenXmlDocx(markdown: string, title: string): Buffer {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const bodyNodes: string[] = [];

  bodyNodes.push(
    `<w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="36"/></w:rPr><w:t>${escapeXml(title)}</w:t></w:r></w:p>`
  );

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) {
      bodyNodes.push('<w:p/>');
      continue;
    }
    const hMatch = line.match(/^(#{1,3})\s+(.+)/);
    if (hMatch) {
      const sz = hMatch[1].length === 1 ? '32' : hMatch[1].length === 2 ? '28' : '24';
      bodyNodes.push(
        `<w:p><w:r><w:rPr><w:b/><w:sz w:val="${sz}"/></w:rPr><w:t>${escapeXml(hMatch[2])}</w:t></w:r></w:p>`
      );
      continue;
    }
    const cleanText = line.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1');
    bodyNodes.push(
      `<w:p><w:r><w:rPr><w:sz w:val="22"/></w:rPr><w:t xml:space="preserve">${escapeXml(cleanText)}</w:t></w:r></w:p>`
    );
  }

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${bodyNodes.join('\n    ')}
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
  </w:body>
</w:document>`;

  return buildZipStoreArchive([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf-8') },
    { name: '_rels/.rels', data: Buffer.from(rootRels, 'utf-8') },
    { name: 'word/document.xml', data: Buffer.from(docXml, 'utf-8') }
  ]);
}

const printRenderer = new Renderer();
printRenderer.html = ({ text }) => escapeXml(text);
printRenderer.image = ({ text }) => escapeXml(text);
const printMarkdown = new Marked({ renderer: printRenderer });

export interface ReportChart {
  title: string;
  unit: string;
  points: Array<{ label: string; value: number; source: number }>;
}

function renderReportCharts(charts: ReportChart[]): string {
  if (!charts.length) return '';
  return '<h2>数据图表</h2>' + charts.map(({ title, unit, points }) => {
    const min = Math.min(0, ...points.map((point) => point.value));
    const max = Math.max(0, ...points.map((point) => point.value));
    const range = max - min || 1;
    const origin = 100 * -min / range;
    const rows = points.map(({ label, value, source }) => {
      const left = 100 * (Math.min(0, value) - min) / range;
      const length = 100 * Math.abs(value) / range;
      return `<div class="chart-row"><span>${escapeXml(label)}</span><div class="chart-track"><i style="left:${origin}%"></i><b style="left:${left}%;width:${length}%"></b></div><span>${value} ${escapeXml(unit)} [${source}]</span></div>`;
    });
    return `<figure class="report-chart"><figcaption>${escapeXml(title)}</figcaption>${rows.join('')}</figure>`;
  }).join('');
}

function buildStyledPrintHtml(markdown: string, title: string, charts: ReportChart[] = []): string {
  const bodyHtml = printMarkdown.parse(markdown, { gfm: true, breaks: true, async: false }) as string;
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<title>${escapeXml(title)}</title>
<style>
  body {
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
    color: #0f172a;
    line-height: 1.68;
    padding: 36px 44px;
    font-size: 13.5px;
  }
  h1 { font-size: 22px; border-bottom: 2px solid #e2e8f0; padding-bottom: 8px; margin-top: 0; }
  h2 { font-size: 17px; margin-top: 20px; color: #1e3a8a; }
  h3 { font-size: 15px; margin-top: 14px; }
  table { width: 100%; border-collapse: collapse; margin: 14px 0; font-size: 12.5px; }
  th, td { border: 1px solid #cbd5e1; padding: 7px 10px; text-align: left; }
  th { background: #f1f5f9; font-weight: 700; }
  tr:nth-child(even) td { background: #f8fafc; }
  pre { background: #f1f5f9; border: 1px solid #e2e8f0; border-radius: 6px; padding: 10px 12px; overflow-x: auto; font-size: 12px; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  blockquote { border-left: 4px solid #38bdf8; margin: 10px 0; padding: 4px 12px; color: #475569; background: #f8fafc; }
  .report-chart { break-inside: avoid; margin: 14px 0; border: 1px solid #cbd5e1; padding: 12px; }
  .report-chart figcaption { font-weight: 700; margin-bottom: 8px; }
  .chart-row { display:grid; grid-template-columns: 1.3fr 2fr 1fr; gap: 8px; align-items: center; font-size: 11px; }
  .chart-track { height: 11px; background:#eef2f8; position: relative; }
  .chart-track b, .chart-track i { position: absolute; inset-block: 0; }
  .chart-track b { background:#2563a3; }
  .chart-track i { width: 1px; background: #64748b; }
  .doc-meta { font-size: 11px; color: #64748b; margin-bottom: 18px; }
</style>
</head>
<body>
  <h1>${escapeXml(title)}</h1>
  <div class="doc-meta">由 Intovo 生成 · ${new Date().toLocaleString()}</div>
  ${bodyHtml}
  ${renderReportCharts(charts)}
</body>
</html>`;
}

function extractCsvFromMarkdown(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const rows: string[][] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      // Skip GFM separator row like | :--- | :--- |
      if (/^\|[\s:-]+\|/.test(trimmed) && !/[a-zA-Z0-9\u4e00-\u9fff]/.test(trimmed)) {
        continue;
      }
      const cells = trimmed
        .slice(1, -1)
        .split('|')
        .map((c) => c.trim().replace(/\*\*([^*]+)\*\*/g, '$1'));
      rows.push(cells);
    }
  }

  if (rows.length === 0) {
    // Fallback: export non-empty lines as single-column rows
    for (const line of lines) {
      const t = line.trim();
      if (t) rows.push([t]);
    }
  }

  const csvBody = rows
    .map((r) =>
      r
        .map((cell) => {
          const escaped = cell.replace(/"/g, '""');
          return /[",\n]/.test(escaped) ? `"${escaped}"` : escaped;
        })
        .join(',')
    )
    .join('\r\n');

  // Prepend UTF-8 BOM so Microsoft Excel opens Chinese cleanly!
  return `\uFEFF${csvBody}`;
}

export type OfficeDocumentFormat = 'docx' | 'pdf' | 'csv' | 'pptx' | 'xlsx';

export function resolveOfficeOutputPath(input: unknown, format: OfficeDocumentFormat, cwd: string): string {
  const raw = String(input || `report.${format}`).replace(/^~(?=$|[\\/])/, homedir());
  const filePath = path.resolve(cwd, raw);
  return (format === 'pptx' || format === 'xlsx') && !filePath.toLowerCase().endsWith('.' + format)
    ? filePath + '.' + format : filePath;
}

export function isDocumentFormat(value: unknown): value is OfficeDocumentFormat {
  return value === 'docx' || value === 'pdf' || value === 'csv' || value === 'pptx' || value === 'xlsx';
}

export async function exportMarkdownDocument(params: {
  markdown: string;
  title: string;
  format: OfficeDocumentFormat;
  subtitle?: string;
  coverNotes?: string;
  slides?: unknown;
  exclusive?: boolean;
  verifySources?: () => void;
  expectedSlideCount?: number;
  presentationDesign?: import('../../shared/presentation').PresentationDesign;
  series?: Array<import('../../shared/presentation').SlideSeries | undefined>;
  pageOrder?: readonly number[];
  chartNotes?: ReadonlyMap<number, string>;
  charts?: ReportChart[];
  outputPath: string;
  signal?: AbortSignal;
  tableIndex?: number;
}): Promise<{ ok: boolean; filePath: string; error?: string; rowCount?: number; sheetCount?: number; slideCount?: number }> {
  const outPath = resolveOfficeOutputPath(params.outputPath, params.format, process.cwd());
  try {
    if (params.format === 'xlsx') {
      const summary = await writeSpreadsheet({ ...params, outputPath: outPath });
      return { ok: true, filePath: outPath, ...summary };
    }
    if (outPath.toLowerCase().endsWith('.xlsx')) throw new Error('请用 xlsx 格式导出 Excel 工作簿。');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    if (params.format === 'pptx') {
      const slideCount = await writePresentation({ ...params, outputPath: outPath });
      return { ok: true, filePath: outPath, slideCount };
    }
    if (params.format === 'csv') {
      const csv = extractCsvFromMarkdown(params.markdown);
      fs.writeFileSync(outPath, csv, 'utf-8');
      return { ok: true, filePath: outPath };
    }

    const html = buildStyledPrintHtml(params.markdown, params.title, params.charts);

    if (params.format === 'docx') {
      if (process.platform === 'darwin') {
        const ok = await new Promise<boolean>((resolve) => {
          const proc = spawn('/usr/bin/textutil', [
            '-convert',
            'docx',
            '-format',
            'html',
            '-stdin',
            '-output',
            outPath
          ]);
          proc.on('close', (code) => resolve(code === 0 && fs.existsSync(outPath)));
          proc.on('error', () => resolve(false));
          proc.stdin.on('error', () => resolve(false));
          proc.stdin.write(html);
          proc.stdin.end();
        });
        if (ok) return { ok: true, filePath: outPath };
      }

      const docxBuf = buildPureOpenXmlDocx(params.markdown, params.title);
      fs.writeFileSync(outPath, docxBuf);
      return { ok: true, filePath: outPath };
    }

    // PDF via hidden printToPDF BrowserWindow
    const pdfWin = new BrowserWindow({
      width: 860,
      height: 1100,
      show: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false }
    });
    try {
      await pdfWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      await new Promise((r) => setTimeout(r, 180));
      const pdfBuf = await pdfWin.webContents.printToPDF({
        pageSize: 'A4',
        printBackground: true
      });
      fs.writeFileSync(outPath, pdfBuf);
      return { ok: true, filePath: outPath };
    } finally {
      if (!pdfWin.isDestroyed()) pdfWin.destroy();
    }
  } catch (err: any) {
    return { ok: false, filePath: outPath, error: err?.message || String(err) };
  }
}
