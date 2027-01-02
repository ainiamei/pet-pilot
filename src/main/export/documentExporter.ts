import { BrowserWindow } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import { documentBody, verifyDraft, wordDocument } from './documentBody';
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
  return (
    '<h2>数据图表</h2>' +
    charts
      .map(({ title, unit, points }) => {
        const min = Math.min(0, ...points.map((point) => point.value));
        const max = Math.max(0, ...points.map((point) => point.value));
        const range = max - min || 1;
        const origin = (100 * -min) / range;
        const rows = points.map(({ label, value, source }) => {
          const left = (100 * (Math.min(0, value) - min)) / range;
          const length = (100 * Math.abs(value)) / range;
          return `<div class="chart-row"><span>${escapeXml(label)}</span><div class="chart-track"><i style="left:${origin}%"></i><b style="left:${left}%;width:${length}%"></b></div><span>${value} ${escapeXml(unit)} [${source}]</span></div>`;
        });
        return `<figure class="report-chart"><figcaption>${escapeXml(title)}</figcaption>${rows.join('')}</figure>`;
      })
      .join('')
  );
}

function buildStyledPrintHtml(bodyHtml: string, title: string, charts: ReportChart[] = []): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline'">
<title>${escapeXml(title)}</title>
<style>
  body {
    font-family: "Hiragino Sans GB", "Songti SC", "STHeiti", "Microsoft YaHei", sans-serif;
    color: #0f172a;
    line-height: 1.68;
    padding: 28px 32px; overflow-wrap: anywhere;
    font-size: 13.5px;
  }
  h1 { font-size: 22px; border-bottom: 2px solid #e2e8f0; padding-bottom: 8px; margin-top: 0; }
  h2 { font-size: 17px; margin-top: 20px; color: #1e3a8a; }
  h3 { font-size: 15px; margin-top: 14px; }
  table { width: 100%; border-collapse: collapse; margin: 14px 0; font-size: 12.5px; }
  th, td { border: 1px solid #cbd5e1; padding: 7px 10px; text-align: left; }
  th { background: #f1f5f9; font-weight: 700; }
  tr:nth-child(even) td { background: #f8fafc; }
  pre { background: #f1f5f9; border: 1px solid #e2e8f0; border-radius: 6px; padding: 10px 12px; white-space: pre-wrap; font-size: 12px; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  blockquote { border-left: 4px solid #38bdf8; margin: 10px 0; padding: 4px 12px; color: #475569; background: #f8fafc; }
  .report-chart { break-inside: avoid; margin: 14px 0; border: 1px solid #cbd5e1; padding: 12px; }
  .report-chart figcaption { font-weight: 700; margin-bottom: 8px; }
  .chart-row { display:grid; grid-template-columns: 1.3fr 2fr 1fr; gap: 8px; align-items: center; font-size: 11px; }
  .chart-track { height: 11px; background:#eef2f8; position: relative; }
  .chart-track b, .chart-track i { position: absolute; inset-block: 0; }
  .chart-track b { background:#2563a3; }
  .chart-track i { width: 1px; background: #64748b; }
</style>
</head>
<body>
  <h1>${escapeXml(title)}</h1>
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
    ? filePath + '.' + format
    : filePath;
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
}): Promise<{
  ok: boolean;
  filePath: string;
  error?: string;
  rowCount?: number;
  sheetCount?: number;
  slideCount?: number;
  proof?: { bytes: number; sha256: string };
}> {
  const outPath = resolveOfficeOutputPath(params.outputPath, params.format, process.cwd());
  try {
    if (
      ['.pdf', '.docx', '.xlsx', '.pptx'].includes(path.extname(outPath).toLowerCase()) &&
      !outPath.toLowerCase().endsWith('.' + params.format)
    )
      throw Error('文档格式与扩展名不一致。');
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

    const format = params.format;
    if (format !== 'docx' && format !== 'pdf') throw Error('不支持此文档格式。');
    if (!outPath.toLowerCase().endsWith('.' + format)) throw Error('请使用与所选格式一致的文件扩展名。');
    const title = params.title.trim() || 'Intovo';
    const source = params.markdown.trim();
    const first = /^#\s+([^\r\n]+)(?:\r?\n|$)/u.exec(source);
    const markdown = first?.[1].trim() === title ? source.slice(first[0].length).trim() : source;
    if (!markdown || markdown.length > 1000000)
      throw Error('请提供完整的文档正文，长度不能超过 100 万字符。');
    const rendered = printMarkdown.parse(markdown, { gfm: true, breaks: true, async: false });
    const { blocks, lines } = documentBody(rendered, title);
    const publish = async (bytes: Buffer) => {
      await verifyDraft(bytes, format, title, lines);
      params.signal?.throwIfAborted();
      params.verifySources?.();
      const tmp = path.join(path.dirname(outPath), '.intovo-' + randomUUID() + '.tmp');
      const descriptor = fs.openSync(tmp, 'wx', 0o600);
      try {
        try {
          fs.writeFileSync(descriptor, bytes);
        } finally {
          fs.closeSync(descriptor);
        }
        if (params.exclusive) fs.linkSync(tmp, outPath);
        else fs.renameSync(tmp, outPath);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
      const proof = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
      return { ok: true, filePath: outPath, proof };
    };
    if (format === 'docx') return await publish(await wordDocument(title, blocks));
    const html = buildStyledPrintHtml(rendered, title, params.charts);

    // PDF via hidden printToPDF BrowserWindow
    const pdfWin = new BrowserWindow({
      width: 860,
      height: 1100,
      show: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false }
    });
    try {
      await pdfWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      // Only installed fonts and inline CSS are used. Keep page scripting disabled.
      params.signal?.throwIfAborted();
      const pdfBuf = await pdfWin.webContents.printToPDF({
        pageSize: 'A4',
        printBackground: true
      });
      return await publish(pdfBuf);
    } finally {
      if (!pdfWin.isDestroyed()) pdfWin.destroy();
    }
  } catch (err) {
    return { ok: false, filePath: outPath, error: err instanceof Error ? err.message : String(err) };
  }
}
