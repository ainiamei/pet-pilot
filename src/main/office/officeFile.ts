import { DOMParser, XMLSerializer, type Document, type Element, type Node as XmlNode } from '@xmldom/xmldom';
import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import JSZip from 'jszip';
import { addSlideNotes } from './slideNotes';
import { wordGrids } from './documentGrids';
import { applyWordEdits, locateWordEdits } from './wordEdits';
import type { WordChange } from '../../shared/wordRevision';
import { slideLayout } from './slideLayout';
import { slideGrid } from './slideGrid';
import type { SlideDeck, SlideSeries } from '../../shared/presentation';
import type { planRestyle } from '../export/presentationRestyle';
import { labelBelow } from '../../shared/slideSeries';
import { calculatedCell, chartRecalculation, numericReader, SharedFormulas, type CalculatedCell, type NumericInput, type NumericSheets } from './numericFormula';
import { selectChartCells, type ChartSelection } from './chartSelection';
import { slideTextSize } from '../export/presentationLines';
import { verifiedChart } from './attachedCharts';
import { slideChart, slideContent } from './slideContent';
import { layoutSequence, reorderSlides, slideNumberText } from './slideSequence';
import { slideEditing, slideCellTargets, type SlideCellTarget } from './slideEditing';

type Format = 'xlsx' | 'docx' | 'pptx';
type CellValue = string | number | boolean | null;
type CellEdit = { sheet: string; cell: string; value: CellValue; expected?: CellValue };
type TextEdit = { paragraph: number; slide?: number; from: string; to: string; table?: number; range?: string };
type OfficeEdit = CellEdit | TextEdit;

const MAX_PACKAGE = 80 * 1024 * 1024;
const MAX_XML = 16 * 1024 * 1024;
const MAIN_PARTS: Record<Format, [string, string]> = {
  xlsx: ['xl/workbook.xml', 'workbook'],
  docx: ['word/document.xml', 'document'],
  pptx: ['ppt/presentation.xml', 'presentation']
};
const XML_SPACE = 'http://www.w3.org/XML/1998/namespace';
const serialize = new XMLSerializer();
const parser = new DOMParser({ onError: (level, message) => {
  if (level !== 'warning') throw new Error(message);
} });

export function officeFormat(file: string): Format | undefined {
  const ext = path.extname(file).slice(1).toLowerCase();
  if (ext === 'xlsx' || ext === 'docx' || ext === 'pptx') return ext;
}

function nodes(parent: Document | Element, local: string): Element[] {
  return Array.from(parent.getElementsByTagNameNS('*', local));
}

function child(parent: Element, local: string): Element | undefined {
  return Array.from(parent.childNodes).find((node): node is Element =>
    node.nodeType === 1 && (node as Element).localName === local);
}

function make(parent: Element, local: string): Element {
  return parent.ownerDocument!.createElementNS(parent.namespaceURI,
    parent.prefix ? parent.prefix + ':' + local : local);
}

// Nested workbooks share the parent presentation's decompression limit.
interface PreviewBudget { remaining: number }
const previewBudgets = new WeakMap<JSZip, PreviewBudget>();

async function readPart(zip: JSZip, entry: string): Promise<Buffer> {
  const file = zip.file(entry);
  if (!file) throw new Error(`文件缺少 ${entry}。`);
  return new Promise<Buffer>((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    const source = file.nodeStream('nodebuffer');
    source.on('data', (part: Buffer) => {
      size += part.length;
      const budget = previewBudgets.get(zip);
      if (budget) budget.remaining -= part.length;
      if (size > MAX_XML || (budget && budget.remaining < 0)) {
        source.pause();
        reject(new Error('Office 文件的内部 XML 超过处理上限。'));
        return;
      }
      chunks.push(part);
    });
    source.on('error', reject);
    source.on('end', () => resolve(Buffer.concat(chunks)));
    source.resume();
  });
}

async function readXml(zip: JSZip, entry: string, root?: string): Promise<Document> {
  const text = (await readPart(zip, entry)).toString('utf8');
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error('Office 文件包含不支持的 XML 声明。');
  const document = parser.parseFromString(text, 'application/xml');
  if (!document.documentElement || (root && document.documentElement.localName !== root)) {
    throw new Error(`无效的 Office 文件部件 ${entry}。`);
  }
  return document;
}

function relId(node: Element): string | undefined {
  return Array.from(node.attributes).find((a) => a.localName === 'id' && !!a.namespaceURI)?.value;
}

async function parts(zip: JSZip, main: string, doc: Document, tag: string, type: string) {
  const relPath = path.posix.join(path.posix.dirname(main), '_rels', path.posix.basename(main) + '.rels');
  const refs = nodes(doc, tag);
  if (!refs.length) return [];
  const relationships = nodes(await readXml(zip, relPath, 'Relationships'), 'Relationship');
  return refs.map((node) => {
    const id = relId(node);
    const target = relationships.find((rel) => rel.getAttribute('Id') === id &&
      rel.getAttribute('Type')?.endsWith('/' + type));
    const raw = target?.getAttribute('Target');
    if (!raw || target?.getAttribute('TargetMode') === 'External') throw new Error('Office 部件引用缺失或位于包外。');
    const file = path.posix.normalize(raw.startsWith('/') ? raw.slice(1) : path.posix.join(path.posix.dirname(main), raw));
    if (file.startsWith('../') || file.includes('\\') || !zip.file(file)) throw new Error('Office 部件路径无效。');
    return { file, name: node.getAttribute('name') || '' };
  });
}

async function openPackage(file: string, snapshot?: Buffer, budget?: PreviewBudget) {
  const format = officeFormat(file);
  if (!format) throw new Error('支持标准 .xlsx、.docx 和 .pptx 文件。');
  const info = snapshot ? undefined : await stat(file);
  if ((info && !info.isFile()) || (info?.size ?? snapshot?.length ?? 0) > MAX_PACKAGE) throw new Error('Office 文件不可用或超过 80 MB。');
  const zip = await JSZip.loadAsync(snapshot ?? await readFile(file));
  if (snapshot) previewBudgets.set(zip, budget ?? { remaining: MAX_XML });
  if (Object.keys(zip.files).length > 6000) throw new Error('Office 文件部件过多。');
  const [main, root] = MAIN_PARTS[format];
  const types = await readXml(zip, '[Content_Types].xml', 'Types');
  if (!nodes(types, 'Override').some((node) => node.getAttribute('PartName') === '/' + main &&
    node.getAttribute('ContentType')?.endsWith('.main+xml'))) throw new Error('Office 主文档没有有效的类型声明。');
  const doc = await readXml(zip, main, root);
  const members = format === 'xlsx' ? await parts(zip, main, doc, 'sheet', 'worksheet') :
    format === 'pptx' ? await parts(zip, main, doc, 'sldId', 'slide') : [];
  return { format, zip, main, doc, members };
}

export async function validateOfficeFile(file: string): Promise<void> {
  const { format, zip, doc, members } = await openPackage(file);
  if (format === 'docx') {
    const body = child(doc.documentElement!, 'body');
    if (!body) throw new Error('Word 文档缺少正文。');
    const lines = paragraphs(doc, format).map(paragraph => ({
      text: paragraphText(paragraph).map(node => node.textContent ?? '').join('').trim(),
      heading: nodes(paragraph, 'outlineLvl').length > 0 || nodes(paragraph, 'pStyle').some(style =>
        /^(?:Title|Heading\d*)$/iu.test(style.getAttribute('w:val') ?? ''))
    })).filter(line => line.text);
    const hasMedia = nodes(body, 'drawing').length || nodes(body, 'pict').length;
    const oldHeader = lines.length === 2 && /^由\s*(?:Intovo|PetPilot)\s*生成\s*·/iu.test(lines[1].text);
    if (!hasMedia && (oldHeader || !lines.some(line => !line.heading))) {
      throw new Error('Word 文档没有可核实的正文。');
    }
    return;
  }
  if (!members.length) throw new Error('Office 文件没有可读取的工作表或幻灯片。');
  for (const member of members) await readXml(zip, member.file, format === 'xlsx' ? 'worksheet' : 'sld');
}

export async function inspectOfficeDelivery(file: string) {
  const { format, zip, doc, members } = await openPackage(file);
  if (format === 'docx' && !child(doc.documentElement!, 'body')) throw new Error('Word 文档缺少正文。');
  if (format !== 'docx' && !members.length) throw new Error('Office 文件没有可读取的工作表或幻灯片。');
  const pages: Array<{ page: number; textBlocks: number; outsideCanvas: number }> = [];
  let unresolvedFormulas = 0;
  let externalContent = Object.keys(zip.files).some((entry) => /externalLinks|vbaProject|connections\.xml/i.test(entry));
  const size = nodes(doc, 'sldSz')[0];
  const width = Number(size?.getAttribute('cx'));
  const height = Number(size?.getAttribute('cy'));
  for (const [index, member] of members.entries()) {
    const content = await readXml(zip, member.file, format === 'xlsx' ? 'worksheet' : 'sld');
    if (format === 'xlsx') {
      for (const cell of nodes(content, 'c')) {
        const formula = child(cell, 'f');
        if (!formula) continue;
        if (!child(cell, 'v')) unresolvedFormulas++;
        if (/\b(?:WEBSERVICE|RTD|DDE|CALL|REGISTER\.ID)\s*\(/i.test(formula.textContent || '')) externalContent = true;
      }
    } else if (format === 'pptx') {
      const shapes = nodes(content, 'sp').filter((shape) => nodes(shape, 't').some((node) => node.textContent?.trim()));
      const outsideCanvas = width > 0 && height > 0 ? shapes.filter((shape) => {
        if (shape.parentNode && (shape.parentNode as Element).localName !== 'spTree') return false;
        const transform = nodes(shape, 'xfrm')[0];
        const offset = transform && child(transform, 'off');
        const extent = transform && child(transform, 'ext');
        if (!offset || !extent || Number(transform.getAttribute('rot'))) return false;
        const x = Number(offset.getAttribute('x'));
        const y = Number(offset.getAttribute('y'));
        return x < -1000 || y < -1000 || x + Number(extent.getAttribute('cx')) > width + 1000 ||
          y + Number(extent.getAttribute('cy')) > height + 1000;
      }).length : 0;
      pages.push({ page: index + 1, textBlocks: shapes.length, outsideCanvas });
    }
  }
  if (!externalContent) {
    for (const entry of Object.keys(zip.files).filter((item) => item.endsWith('.rels'))) {
      const relationships = nodes(await readXml(zip, entry, 'Relationships'), 'Relationship');
      if (relationships.some((item) => item.getAttribute('TargetMode') === 'External' && !item.getAttribute('Type')?.endsWith('/hyperlink'))) {
        externalContent = true;
        break;
      }
    }
  }
  return { format, pages, unresolvedFormulas, externalContent };
}

function address(input: unknown): { key: string; col: number; row: number } {
  const value = String(input ?? '').toUpperCase();
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(value);
  if (!match) throw new Error('单元格需使用 A1 地址。');
  const col = [...match[1]].reduce((index, char) => index * 26 + char.charCodeAt(0) - 64, 0);
  const row = Number(match[2]);
  if (col > 16384 || row > 1048576) throw new Error('单元格超出 Excel 地址范围。');
  return { key: value, col, row };
}

function cellKey(col: number, row: number): string {
  let letters = '';
  for (let index = col; index > 0; index = Math.floor((index - 1) / 26)) {
    letters = String.fromCharCode(65 + (index - 1) % 26) + letters;
  }
  return letters + row;
}

async function readStrings(zip: JSZip): Promise<string[]> {
  if (!zip.file('xl/sharedStrings.xml')) return [];
  return nodes(await readXml(zip, 'xl/sharedStrings.xml', 'sst'), 'si')
    .map((entry) => nodes(entry, 't').filter((text) => text.parentNode?.nodeName?.split(':').at(-1) !== 'rPh')
      .map((node) => node.textContent ?? '').join(''));
}

function cellValue(node: Element, shared: string[]): CellValue {
  const value = child(node, 'v')?.textContent;
  const type = node.getAttribute('t');
  if (type === 'inlineStr') return nodes(child(node, 'is') ?? node, 't').map((item) => item.textContent || '').join('');
  if (value === null || value === undefined || value === '') return null;
  if (type === 's') return shared[Number(value)] ?? null;
  if (type === 'b') return value === '1';
  if (type === 'str' || type === 'd' || type === 'e') return value;
  return Number.isFinite(Number(value)) ? Number(value) : value;
}

async function chartGrid(snapshot: Buffer, selectedSheet?: string, budget?: PreviewBudget) {
  const { zip, doc, members } = await openPackage('source.xlsx', snapshot, budget);
  if (!members.length || members.length > 16) throw Error('请选择包含 1 到 16 张数据表的工作簿。');
  const strings = await readStrings(zip);
  const styles = zip.file('xl/styles.xml') ? await readXml(zip, 'xl/styles.xml', 'styleSheet') : undefined;
  const custom = new Map(styles && nodes(styles, 'numFmt').map(node =>
    [Number(node.getAttribute('numFmtId')), node.getAttribute('formatCode') || ''] as const));
  const xfs = styles && nodes(styles, 'cellXfs')[0];
  const formats = xfs ? nodes(xfs, 'xf').map(node => Number(node.getAttribute('numFmtId'))) : [0];
  const visible = nodes(doc, 'sheet');
  const dates1904 = /^(?:true|1)$/.test(nodes(doc,'workbookPr')[0]?.getAttribute('date1904') ?? '');
  const inputs: NumericSheets = new Map();
  const tabs = [];
  for (const [index, member] of members.entries()) {
    const { name } = member;
    const id = name.toUpperCase();
    if (!name || name.length > 31 || /[\p{Cc}[\]!]/u.test(name) || inputs.has(id))
      throw Error('工作表名称无效或重复，请先确认要制图的工作表。');
    const state = visible[index].getAttribute('state');
    if (state && state !== 'visible') throw Error('工作簿包含隐藏工作表，请另存需要制图的数据。');
    const sheet = await readXml(zip, member.file, 'worksheet');
    if (nodes(sheet,'mergeCell').length || nodes(sheet,'col').some(col => /^(?:1|true)$/.test(col.getAttribute('hidden') ?? '')))
      throw Error('请先展开隐藏列并取消合并单元格。');
    const numbers = new Map<string, NumericInput>();
    const shared = new SharedFormulas();
    inputs.set(id, numbers);
    const seen = new Set<string>();
    const data = [];
    const selected = !selectedSheet || name.normalize('NFKC') === selectedSheet;
    for (const row of nodes(sheet,'row')) {
      if (/^(?:1|true)$/.test(row.getAttribute('hidden') ?? '')) throw Error('表格包含隐藏行，请先确认制图范围。');
      const entries = [];
      for (const cell of nodes(row, 'c')) {
        const location = address(cell.getAttribute('r'));
        const { key } = location;
        if (seen.has(key)) throw Error('工作表含重复单元格 ' + key + '。');
        seen.add(key);
        const f = child(cell,'f');
        const type = cell.getAttribute('t');
        if (f) {
          const mode = f.getAttribute('t');
          // Never use <v> for a formula, including a cached Excel error.
          const formula = f.textContent || '';
          if (mode === 'shared') {
            try {
              numbers.set(key, shared.input(location, f.getAttribute('si') ?? '', formula, f.getAttribute('ref') ?? ''));
            } catch {
              throw Error('「' + name + '」' + key + ' 共享公式的引用范围无效。');
            }
          } else numbers.set(key, { formula: !mode || mode === 'normal' ? formula : '' });
        } else if (!type || type === 'n') {
          const raw = child(cell,'v')?.textContent?.trim();
          if (raw && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu.test(raw))
            numbers.set(key, { value: Number(raw) });
        }
        if (selected) entries.push({ location, cell, computed: Boolean(f) });
      }
      if (entries.length) data.push(entries);
    }
    if (selected) tabs.push({ name, data });
  }
  if (selectedSheet && tabs.length !== 1)
    throw Error('找不到唯一的工作表「' + selectedSheet + '」，请核对表名。');
  return { tabs, inputs, strings, formats, custom, dates1904 };
}

/** Preserve worksheet coordinates, literal identifiers and sparse rows for local reconciliation. */
export async function readMaterialSheets(snapshot: Buffer) {
  const { tabs, inputs, strings, formats, custom } = await chartGrid(snapshot);
  const calculate = numericReader(inputs);
  let count = 0;
  return tabs.map(({ name, data }) => {
    const rows = new Map<number, string[]>();
    for (const entries of data) {
      for (const { location: { row, col, key }, cell, computed } of entries) {
        const label = '「' + name + '」' + key;
        if (col > 128 || ++count > 100000) throw Error('请将输入拆成 128 列、10 万个单元格以内的工作簿。');
        const type = cell.getAttribute('t');
        if (!computed && (type === 'e' || type === 'b')) throw Error(label + ' 包含错误值或逻辑值。');
        let value: CellValue;
        try {
          value = computed ? calculate(name, key) : cellValue(cell, strings);
        } catch {
          throw Error(label + ' 无法重算，请核对公式并粘贴为值。');
        }
        if (type === 's' && value === null) throw Error(label + ' 引用的文本不存在。');
        if (value === null || value === '') continue;
        let text = String(value);
        if (typeof value === 'number') {
          const style = formats[Number(cell.getAttribute('s') ?? 0)];
          const code = custom.get(style);
          if (!Number.isFinite(value) || Number(value.toPrecision(15)) !== value ||
              Math.abs(value) >= 1e15 || /e/i.test(text)) throw Error(label + ' 精度不明确，请转为文本。');
          if (code && /^0{2,32}$/.test(code) && Number.isInteger(value) && value >= 0) {
            text = text.padStart(code.length, '0');
          } else if (style === 9 || style === 10 || (code && /^0(?:\.0+)?%$/.test(code))) {
            text = String(Number((value * 100).toPrecision(15))) + '%';
          } else if (![0, 1, 2, 3, 4, 49].includes(style) && !(code && /^(?:#,##)?0(?:\.[0#]+)?$/.test(code))) {
            throw Error(label + ' 的日期、单位或数字格式不明确，请先转成文本。');
          }
        }
        const values = rows.get(row) ?? [];
        values[col - 1] = text.trim();
        rows.set(row, values);
      }
    }
    return { name, rows: [...rows].sort(([a], [b]) => a - b).map(([line, values]) => ({ line, values })) };
  });
}

/** Read the requested chart ranges and evaluate numeric dependencies against the same snapshot. */
export async function readChartSheets(snapshot: Buffer, selectedSheet?: string, selection?: ChartSelection) {
  const { tabs, inputs, strings, formats, custom, dates1904 } = await chartGrid(snapshot,selectedSheet);
  const sheets = [];
  if (selection && tabs.length !== 1)
    throw Error('请指定唯一的工作表后再选择制图范围或字段。');
  const calculate = numericReader(inputs);
  for (const { name, data } of tabs) {
    const rows: string[][] = [];
    const calculated = new Map<string, CalculatedCell>();
    const formulaStyles = new Map<string, { style: number; code: string }>();
    // Keep the entire formula dependency graph. Only render cells in the requested projection.
    const projected = selection
      ? selectChartCells(
          selection,
          data.flat(),
          (entry) => entry.location,
          ({ cell, computed }) => (computed ? '=' : String(cellValue(cell, strings) ?? ''))
        )
      : undefined;
    const location = projected?.location;
    const category = location?.columns[0] ?? 1;
    for (const entries of projected?.rows ?? data) {
      const cells: string[] = [];
      for (const { location: { row: n, col, key }, cell, computed } of entries) {
        if (!computed && cell.getAttribute('t') === 'e')
          throw Error('「' + name + '」' + key + ' 含错误值，请核对原表。');
        let value: CellValue;
        if (computed) {
          if (col === category || n === (location?.headerRow ?? 1))
            throw Error('「' + name + '」' + key + ' 的表头和分类请用文本代替公式。');
          try {
            value = calculate(name, key);
          } catch (error) {
            throw Error('「' + name + '」' + key + ' ' + (error instanceof Error ? error.message : '公式重算失败。'));
          }
        } else value = cellValue(cell, strings);
        if (value === null || value === '') continue;
        if (!location && (n !== rows.length + 1 || col !== cells.length + 1 || col > 26 || n > 501))
          throw Error('请提供从 A1 起、无缺项的连续表格，每表最多 26 列、500 条数据。');
        let text = String(value).trim();
        if (typeof value === 'number') {
          const style = formats[Number(cell.getAttribute('s') ?? 0)];
          if (style === undefined) throw Error('单元格 ' + key + ' 的数字格式无法识别。');
          const code = custom.get(style) || '';
          if ((style >= 5 && style <= 8) || (style >= 27 && style <= 58 && style !== 49) ||
              (style >= 164 && !code) || /^0{2,}/u.test(code) || /,$/u.test(code)) {
            throw Error('请将 ' + key + ' 的特殊显示格式转换成文本或普通数值，以免丢失单位和前导零。');
          }
          if (style === 9 || style === 10 || /^(?:0|#|,|\.)+%$/u.test(code)) {
            text = String(Number((value * 100).toPrecision(15))) + '%';
            if (!computed && Number(text.slice(0, -1) + 'e-2') !== value)
              throw Error('请将 ' + key + ' 的百分比转换成可精确表示的数值。');
          } else if ((style >= 14 && style <= 22) || /[yd]/i.test(code)) {
            if (col !== category || !Number.isInteger(value) || value < (dates1904 ? 0 : 61) || value > 2957000)
              throw Error('请将日期和时刻列转成可见文本后制图。');
            text = new Date(Date.UTC(dates1904 ? 1904 : 1899, dates1904 ? 0 : 11, dates1904 ? 1 : 30)
              + value * 86400000).toISOString().slice(0,10);
          } else if (code && !/^(?:"[¥￥$]")?[#0,]+(?:\.[#0]+)?$/u.test(code)) {
            throw Error('无法安全还原 ' + key + ' 的自定义显示格式，请先转换为普通数值。');
          } else if (/^"[¥￥$]"/u.test(code)) text = code[1] + text;
          if (computed) {
            calculated.set(key, calculatedCell(value, style, code));
            formulaStyles.set(key, { style, code });
          }
        }
        cells.push(text);
      }
      if (cells.length) rows.push(cells);
    }
    sheets.push({ name, rows, calculated, location, recalculate: chartRecalculation(inputs, name, formulaStyles) });
  }
  return sheets;
}

/** Read every cell through the Office reader, including rows beyond the interactive preview limit. */
export async function verifyTableWorkbook(
  file: string,
  expected: ReadonlyArray<{ name: string; rows: Array<Array<string | number>> }>,
  signal?: AbortSignal,
  snapshot?: Buffer
): Promise<void> {
  const { format, zip, members } = await openPackage(file, snapshot);
  if (format !== 'xlsx' || !members.length || members.length !== expected.length) {
    throw new Error('工作簿的工作表数量与原表不符。');
  }
  const shared = await readStrings(zip);
  for (const [index, member] of members.entries()) {
    signal?.throwIfAborted();
    const { name, rows } = expected[index];
    const grid = await readXml(zip, member.file, 'worksheet');
    const records = nodes(grid, 'row');
    if (member.name !== name || records.length !== rows.length || nodes(grid, 'f').length) {
      throw new Error(`工作表「${name}」的名称、行数或公式核验失败。`);
    }
    for (const [i, record] of records.entries()) {
      const cells = nodes(record, 'c');
      if (record.getAttribute('r') !== String(i + 1) || cells.length !== rows[i].length) {
        throw new Error(`工作表「${name}」第 ${i + 1} 行的列数或顺序不符。`);
      }
      for (const [j, cell] of cells.entries()) {
        const key = cellKey(j + 1, i + 1);
        if (cell.getAttribute('r') !== key || cellValue(cell, shared) !== rows[i][j]) {
          throw new Error(`工作表「${name}」的 ${key} 与原表不符。`);
        }
      }
    }
  }
}

function paragraphs(doc: Document, format: Format) {
  return nodes(doc, 'p').filter((node) => format === 'docx' ? node.namespaceURI?.includes('wordprocessingml') :
    node.namespaceURI?.includes('drawingml'));
}

function paragraphText(node: Element) {
  return nodes(node, 't').filter((text) => text.namespaceURI === node.namespaceURI);
}

/** Follow the slide's package relationships instead of guessing which chart belongs to a page. */
async function linkedSeries(zip: JSZip, file: string, slide: Document, width: number, height: number) {
  const frames = nodes(slide, 'graphicFrame');
  if (frames.length !== 1 || nodes(frames[0], 'cNvPr')[0]?.getAttribute('name') !== 'Intovo Data') return;
  const charts = await parts(zip, file, slide, 'chart', 'chart');
  if (charts.length !== 1 || !/^ppt\/charts\/chart\d+\.xml$/.test(charts[0].file)) return;
  const doc = await readXml(zip, charts[0].file, 'chartSpace');
  const books = await parts(zip, charts[0].file, doc, 'externalData', 'package');
  if (books.length !== 1 || !/^ppt\/embeddings\/Microsoft_Excel_Worksheet\d+\.xlsx$/.test(books[0].file)) return;
  const chart = slideChart(frames[0], doc, width, height);
  if (chart) return { chart, book: books[0].file, xml: doc, file: charts[0].file };
}

/** Each new chart has its own linked workbook. Part IDs can span multiple exports. */
export async function prepareChartWorkbooks(zip: JSZip, pageOrder?: readonly number[]) {
  const file = 'ppt/presentation.xml';
  const doc = await readXml(zip, file, 'presentation');
  const size = nodes(doc, 'sldSz')[0];
  const sheets: string[] = [];
  const members = await parts(zip, file, doc, 'sldId', 'slide');
  for (const member of members) {
    const slide = await readXml(zip, member.file, 'sld');
    const link = await linkedSeries(zip, member.file, slide,
      Number(size?.getAttribute('cx')), Number(size?.getAttribute('cy')));
    if (!link) continue;
    sheets.push(link.book);
    if (link.chart.kind !== 'line') continue;
    const labels = nodes(nodes(link.xml, 'ser')[0], 'dLbls')[0];
    if (!labels) continue;
    const first = labels.firstChild;
    for (const [i] of link.chart.values.entries()) {
      if (!labelBelow(link.chart.values, i)) continue;
      const override = make(labels, 'dLbl');
      const idx = make(override, 'idx');
      idx.setAttribute('val', String(i));
      override.appendChild(idx);
      // Some readers do not inherit the series' label settings for a single point.
      for (const tag of ['numFmt', 'txPr', 'dLblPos', 'showLegendKey', 'showVal',
        'showCatName', 'showSerName', 'showPercent', 'showBubbleSize']) {
        const field = child(labels, tag)?.cloneNode(true);
        if (field) override.appendChild(field);
      }
      child(override, 'dLblPos')?.setAttribute('val', 'b');
      labels.insertBefore(override, first);
    }
    zip.file(link.file, serialize.serializeToString(link.xml));
  }
  // Link each workbook in creation order before changing presentation order.
  if (pageOrder) {
    const changed = new Map<string, Document>();
    await reorderSlides(zip, doc, members, pageOrder, readXml, changed);
    for (const [part, xml] of changed) zip.file(part, serialize.serializeToString(xml));
  }
  return sheets;
}

/** Read linked slide parts in presentation order. Never execute a document or fetch external resources. */
async function attachedWorkbook(bytes: Buffer, budget: PreviewBudget) {
  const { inputs, tabs, formats, custom, strings } = await chartGrid(bytes, undefined, budget);
  const calculate = numericReader(inputs);
  const standard = new Map([[0,'General'], [1,'0'], [2,'0.00'], [3,'#,##0'], [4,'#,##0.00'], [9,'0%'], [10,'0.00%']]);
  const sheets = new Map(tabs.map(({name, data}) => [name, new Map(
    data.flat().map(entry => [entry.location.key,entry] as const)
  )]));
  return (name: string, key: string) => {
    const entry = sheets.get(name)?.get(key);
    if (!entry) throw Error('图表引用的单元格不存在。');
    const { cell, computed } = entry;
    if (!computed && !['s', 'str', 'inlineStr', 'n', ''].includes(cell.getAttribute('t') ?? '')) {
      throw Error('图表含空白、错误或非数值单元格。');
    }
    const value = computed ? calculate(name,key) : cellValue(cell,strings);
    if (typeof value === 'string') return { value, format: '' };
    if (typeof value !== 'number') throw Error('图表数据为空。');
    const style = formats[Number(cell.getAttribute('s') ?? 0)];
    const format = custom.get(style) ?? standard.get(style);
    if (!format) throw Error('无法核对图表的数值格式。');
    return {value, format};
  };
}

async function attachedSlideCharts(zip: JSZip, file: string, slide: Document,
  previewSize?: { width: number; height: number }) {
  const refs = nodes(slide, 'chart');
  if (!refs.length || /^(?:false|0)$/u.test(slide.documentElement?.getAttribute('show') ?? '')) return [];
  const budget = previewBudgets.get(zip);
  if (!budget || refs.length > 12) throw Error('单页图表过多。');
  const charts = await parts(zip,file,slide,'chart','chart');
  const checked: SlideSeries[][] = [];
  for (const [i, item] of charts.entries()) {
    if (!/^ppt\/charts\/[^/]+\.xml$/iu.test(item.file)) throw Error('图表引用无效。');
    let frame: XmlNode | null = refs[i].parentNode;
    while (frame && (frame as Element).localName !== 'graphicFrame') frame = frame.parentNode;
    if (!frame || (frame.parentNode as Element)?.localName !== 'spTree') throw Error('无法确定可见图表。');
    if (/^(?:true|1)$/u.test(nodes(frame as Element, 'cNvPr')[0]?.getAttribute('hidden') ?? '')) continue;
    const doc = await readXml(zip,item.file,'chartSpace');
    const books = await parts(zip,item.file,doc,'externalData','package');
    if (books.length !== 1 || !/^ppt\/embeddings\/[^/]+\.xlsx$/iu.test(books[0].file)) {
      throw Error('图表没有可核对的内嵌工作簿。');
    }
    const read = await attachedWorkbook(await readPart(zip,books[0].file),budget);
    const series = verifiedChart(doc, read);
    if (previewSize && series.length === 1) {
      const style = slideChart(frame as Element, doc, previewSize.width, previewSize.height);
      if (style?.primary) series[0] = { ...series[0], primary: style.primary };
    }
    checked.push(series);
  }
  return checked;
}

function speakerNotes(part: Document): string {
  const body = nodes(part, 'sp').filter(shape => nodes(shape, 'ph')[0]?.getAttribute('type') === 'body');
  return body.flatMap(shape => nodes(shape, 't').map(n => n.textContent ?? '')).join('\n').trim();
}

/** Read only the requested slide and its own dependencies. Preview fidelity
 * must not change the stricter edit/export or chart-verification contracts. */
export async function readSlidePreview(file: string, snapshot: Buffer, index: number) {
  const { format, doc, members, zip } = await openPackage(file, snapshot);
  const member = members[index];
  if (format !== 'pptx' || !member) throw Error('页码超出范围。');
  const slide = await readXml(zip, member.file, 'sld');
  const rows = paragraphs(slide, 'pptx');
  const lines = rows.slice(0, 300).map(row => paragraphText(row)
    .map(node => node.textContent ?? '').join(''));
  const text = lines.join('\n\n').trim();
  const truncated = rows.length > 300 || text.length > 240000;
  const fallback = { pages: members.length, text: text.slice(0, 240000), truncated };
  const size = nodes(doc, 'sldSz')[0];
  const width = Number(size?.getAttribute('cx'));
  const height = Number(size?.getAttribute('cy'));
  const aspect = width / height;
  if (!(width > 0 && height > 0 && aspect >= 0.5 && aspect <= 4) ||
      truncated) return fallback;
  try {
    const view = await slideLayout(member.file, slide, width, height,
      (entry, root) => readXml(zip, entry, root), entry => readPart(zip, entry),
      () => attachedSlideCharts(zip, member.file, slide, { width, height }));
    if (view.layout.textOnly) return fallback;
    return { ...fallback, aspect, ...view };
  } catch {
    // Inaccessible or unsupported layout/media never invalidate legible text.
    return fallback;
  }
}

export async function readPresentation(file: string, snapshot: Buffer, inspectCharts = false): Promise<SlideDeck> {
  const { format, doc, members, zip } = await openPackage(file, snapshot);
  if (format !== 'pptx' || !members.length || members.length > 64) throw new Error('无法预览该演示文稿。');
  const size = nodes(doc, 'sldSz')[0];
  const width = Number(size?.getAttribute('cx'));
  const height = Number(size?.getAttribute('cy'));
  if (!(width > 0 && height > 0 && width / height >= 0.5 && width / height <= 4)) throw new Error('画布尺寸无效。');
  const slides: SlideDeck['slides'] = [];
  let remaining = 240_000;
  for (const member of members) {
    const slide = await readXml(zip, member.file, 'sld');
    const rows = paragraphs(slide, 'pptx');
    const text = rows.map(p => paragraphText(p).map(t => t.textContent ?? '').join(''));
    const relPath = path.posix.join(path.posix.dirname(member.file), '_rels', path.posix.basename(member.file) + '.rels');
    let notes = '';
    if (zip.file(relPath)) {
      const refs = nodes(await readXml(zip, relPath, 'Relationships'), 'Relationship');
      const link = refs.find(r => r.getAttribute('Type')?.endsWith('/notesSlide'));
      const target = link?.getAttribute('Target');
      if (target && !link?.getAttribute('TargetMode')) {
        const name = path.posix.normalize(target.startsWith('/') ? target.slice(1) : path.posix.join(path.posix.dirname(member.file), target));
        if (/^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(name) && zip.file(name)) {
          const part = await readXml(zip, name, 'notes');
          notes = speakerNotes(part);
        }
      }
    }
    remaining -= text.join('').length + notes.length;
    if (remaining < 0 || text.length > 300) throw new Error('幻灯片内容过多。');
    const linked = inspectCharts ? undefined : await linkedSeries(zip, member.file, slide, width, height);
    const content = slideContent(slide, text, notes, width, height, linked?.chart);
    const numbering = slideNumberText(rows, slides.length + 1);
    if (numbering.length) content.numbering = numbering;
    if (inspectCharts) {
      try {
        const data = await attachedSlideCharts(zip,member.file,slide);
        if (data.length) content.verifiedCharts = data;
      } catch {
        content.chartIssue = '第 ' + (slides.length + 1) + ' 页的图表无法与内嵌 Excel 核对，请检查链接、隐藏行列或数据是否一致。';
      }
    }
    content.editing = slideEditing(slide, rows, text);
    slides.push(content);
  }
  return { aspect: width / height, slides };
}

/** Check the exporter’s own numbered PPTX parts before publishing the file. */
export async function verifyPresentationPages(
  file: string, pages: { text: string[]; notes?: string; chart?: SlideSeries; table?: string[][]; tablePart?: string }[], pageOrder?: readonly number[]
) {
  const { format, zip, members, doc } = await openPackage(file);
  const size = nodes(doc, 'sldSz')[0];
  const linkedBooks = new Set<string>();
  if (format !== 'pptx' || members.length < pages.length) throw new Error('PowerPoint 页面缺失。');
  if (pageOrder && (members.length !== pageOrder.length || members.length !== pages.length ||
      new Set(pageOrder).size !== members.length ||
      members.some((member, i) => member.file !== 'ppt/slides/slide' + pageOrder[i] + '.xml')))
    throw Error('PowerPoint 页序与原始图表不一致。');
  const normalized = (text: string) => text.replace(/\s+/gu, '');
  const extract = (part: Document) => normalized(paragraphs(part, 'pptx')
    .flatMap(node => paragraphText(node).map(text => text.textContent ?? '')).join(''));
  for (const [index, page] of pages.entries()) {
    const slide = await readXml(zip, members[index].file, 'sld');
    if (page.chart) {
      const linked = await linkedSeries(zip, members[index].file, slide,
        Number(size?.getAttribute('cx')), Number(size?.getAttribute('cy')));
      const expected = page.chart;
      const actual = linked?.chart;
      if (!linked || !actual || linkedBooks.has(linked.book) ||
          actual.kind !== expected.kind || actual.name !== expected.name || actual.format !== expected.format ||
          JSON.stringify(actual.labels) !== JSON.stringify(expected.labels) ||
          JSON.stringify(actual.values) !== JSON.stringify(expected.values)) {
        throw Error('图表分类、数值、单位或关联数据不符。');
      }
      linkedBooks.add(linked.book);
      const bytes = await readPart(zip, linked.book);
      await verifyTableWorkbook('chart.xlsx', [{ name: 'Sheet1', rows: [
        ['分类', expected.name], ...expected.labels.map((label, i) => [label, expected.values[i]])
      ] }], undefined, bytes);
    }
    const shapes = nodes(slide, 'sp').filter((sp) => nodes(sp, 't').some((t) => t.textContent?.trim()));
    const expected = page.text.map(normalized).filter(Boolean);
    if (shapes.length !== expected.length || shapes.some((sp, i) =>
        normalized(nodes(sp, 't').map((t) => t.textContent ?? '').join('')) !== expected[i])) {
      throw new Error(`PowerPoint 第 ${index + 1} 页文字内容、顺序或数量不符。`);
    }
    // Only our own, unrotated text shapes are subject to this layout contract.
    const boxes = shapes.map((sp) => {
      const transform = nodes(sp, 'xfrm')[0];
      const offset = transform && child(transform, 'off');
      const extent = transform && child(transform, 'ext');
      const x = Number(offset?.getAttribute('x'));
      const y = Number(offset?.getAttribute('y'));
      const w = Number(extent?.getAttribute('cx'));
      const h = Number(extent?.getAttribute('cy'));
      if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0)
        throw new Error(`PowerPoint 第 ${index + 1} 页文本框位置无效。`);
      return { x, y, right: x + w, bottom: y + h };
    });
    if (page.table) {
      const table = slideGrid(slide, Number(size?.getAttribute('cx')), Number(size?.getAttribute('cy')));
      if (!table || table.part !== page.tablePart || JSON.stringify(table.values) !== JSON.stringify(page.table))
        throw Error('PowerPoint 第 ' + (index + 1) + ' 页的表头、列顺序或单元格与原文不符。');
      boxes.push(table.box);
    } else if (page.chart) {
      const frame = nodes(slide, 'graphicFrame')[0];
      const origin = nodes(frame, 'off')[0];
      const extent = nodes(frame, 'ext')[0];
      const x = Number(origin.getAttribute('x'));
      const y = Number(origin.getAttribute('y'));
      boxes.push({ x, y, right: x + Number(extent.getAttribute('cx')), bottom: y + Number(extent.getAttribute('cy')) });
    }
    if (boxes.some((a, i) => boxes.slice(i + 1).some((b) =>
        Math.min(a.right, b.right) - Math.max(a.x, b.x) > 1 &&
        Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y) > 1))) {
      throw new Error(`PowerPoint 第 ${index + 1} 页文本框重叠。`);
    }
    if (page.notes?.trim()) {
      const part = pageOrder?.[index] ?? index + 1;
      const noteFile = `ppt/notesSlides/notesSlide${part}.xml`;
      const refs = nodes(await readXml(zip, `ppt/slides/_rels/slide${part}.xml.rels`, 'Relationships'), 'Relationship')
        .filter((ref) => ref.getAttribute('Type')?.endsWith('/notesSlide'));
      const target = refs[0]?.getAttribute('Target');
      if (refs.length !== 1 || !target || refs[0].getAttribute('TargetMode') ||
          path.posix.resolve('/ppt/slides', target) !== '/' + noteFile)
        throw Error('PowerPoint 演讲备注与页面对应关系不符。');
      const notes = speakerNotes(await readXml(zip, noteFile, 'notes'));
      if (normalized(notes) !== normalized(page.notes)) throw new Error(`PowerPoint 第 ${index + 1} 页缺少演讲备注。`);
    }
  }
}

/** Preserve Word paragraph positions and explicit outline styles in the attachment snapshot. */
export async function readWordOutline(file: string, snapshot: Buffer, limit: number) {
  const { format, doc } = await openPackage(file, snapshot);
  if (format !== 'docx') throw new Error('需要 Word 文档。');
  let length = 0;
  const attr = (element?: Element) => element?.getAttributeNS(element.namespaceURI, 'val');
  const elements = paragraphs(doc, format);
  const plain: string[] = [];
  const body = elements.map((node) => {
    const text = paragraphText(node).map((part) => part.textContent ?? '').join('').replace(/[\r\n]+/g, ' ').trim();
    plain.push(text);
    length += text.length + 1;
    if (length > limit) throw new Error('Word 正文过长，请拆分后重试。');
    const props = child(node, 'pPr');
    const style = props && attr(child(props, 'pStyle'));
    const level = props && attr(child(props, 'outlineLvl'));
    const heading = /^(?:heading|标题)\s*[1-9]$/iu.test(style ?? '') || /^[0-8]$/.test(level ?? '');
    const prefix = /^(?:title|标题)$/iu.test(style ?? '') ? '# ' : heading ? '## ' : '';
    return text ? prefix + text : '';
  }).join('\n');
  return { body, grids: wordGrids(doc, elements, plain) };
}

/** Open the package once for a full, ordered template pass. Keep the same
 * one-based paragraph indices as patchOfficeFile, including skipped fields. */
export async function presentationParagraphs(file: string, signal: AbortSignal, snapshot?: Buffer) {
  const { format, zip, members } = await openPackage(file, snapshot);
  if (format !== 'pptx') throw Error('请选择 PPTX 模板。');
  const pages = [];
  for (const member of members) {
    signal.throwIfAborted();
    const doc = await readXml(zip, member.file, 'sld');
    const items = paragraphs(doc, format);
    const cells = slideCellTargets(doc, items);
    pages.push(items.map((node, index) => {
      const shape = node.parentNode?.parentNode;
      const placeholder = shape && 'localName' in shape && shape.localName === 'sp'
        ? nodes(shape as Element, 'ph')[0]?.getAttribute('type') : undefined;
      return {
        text: paragraphText(node).map(run => run.textContent ?? '').join(''),
        fixed: Boolean(nodes(node, 'fld').length || nodes(node, 'hlinkClick').length ||
          placeholder && ['dt', 'ftr', 'hdr', 'sldNum'].includes(placeholder)),
        cell: cells.get(index + 1)
      };
    }));
  }
  return pages;
}

/** Read body paragraphs or stored cell values without the preview's pagination limit. */
export async function readOfficeBody(file: string, limit: number, snapshot?: Buffer): Promise<string> {
  const { format, doc, zip, members } = await openPackage(file, snapshot);
  const lines: string[] = [];
  let length = 0;
  const append = (line: string) => {
    length += line.length + 1;
    if (length > limit) throw new Error('正文过长，无法完整核对。');
    lines.push(line);
  };
  const appendParagraphs = (part: Document) => {
    for (const paragraph of paragraphs(part, format)) {
      append(paragraphText(paragraph).map((node) => node.textContent ?? '').join(''));
    }
  };
  if (format === 'docx') appendParagraphs(doc);
  if (format === 'pptx') {
    for (const member of members) appendParagraphs(await readXml(zip, member.file, 'sld'));
  }
  if (format === 'xlsx') {
    const shared = await readStrings(zip);
    for (const member of members) {
      const sheet = await readXml(zip, member.file, 'worksheet');
      for (const cell of nodes(sheet, 'c')) {
        const value = cellValue(cell, shared);
        if (value !== null) append(String(value));
        else if (child(cell, 'f') || cell.getAttribute('t') === 's') {
          throw new Error('工作表包含未解析的单元格。');
        }
      }
    }
  }
  return lines.join('\n');
}

export async function inspectOfficeFile(file: string, query: { sheet?: string; range?: string; slide?: number; start?: number; limit?: number } = {}, snapshot?: Buffer) {
  const { format, zip, doc, members } = await openPackage(file, snapshot);
  const start = Math.max(1, Math.trunc(query.start || 1));
  const limit = Math.min(150, Math.max(1, Math.trunc(query.limit || 50)));
  if (format === 'xlsx') {
    if (!query.sheet && !query.range) return { format, sheets: members.map((item) => item.name) };
    const member = query.sheet ? members.find((item) => item.name === query.sheet) : members[0];
    if (!member) throw new Error('指定工作表不存在。');
    const grid = await readXml(zip, member.file, 'worksheet');
    const shared = await readStrings(zip);
    const [first, end, ...more] = (query.range || 'A1:XFD1048576').split(':');
    if (more.length) throw new Error('区域需使用 A1 或 A1:B5 格式。');
    const top = address(first);
    const bottom = address(end ?? first);
    if (top.row > bottom.row || top.col > bottom.col) throw new Error('单元格区域方向无效。');
    const items = nodes(grid, 'c').flatMap((node) => {
      const addr = address(node.getAttribute('r'));
      if (addr.row < top.row || addr.row > bottom.row || addr.col < top.col || addr.col > bottom.col) return [];
      const formula = child(node, 'f');
      return [{
        cell: addr.key, value: cellValue(node, shared),
        formula: formula ? formula.textContent || '' : undefined,
        requiresRecalculation: !!formula && child(node, 'v') == null
      }];
    });
    return { format, sheet: member.name, total: items.length, cells: items.slice(start - 1, start - 1 + limit) };
  }
  if (format === 'pptx' && query.slide === undefined) {
    return { format, slideCount: members.length };
  }
  const member = format === 'pptx' ? members[(query.slide ?? 0) - 1] : undefined;
  if (format === 'pptx' && !member) throw new Error('页码超出范围。');
  const view = member ? await readXml(zip, member.file, 'sld') : doc;
  const items = paragraphs(view, format);
  const cells = member ? slideCellTargets(view, items) : undefined;
  return { format, slide: query.slide, total: items.length, paragraphs: items.slice(start - 1, start - 1 + limit)
    .map((node, index) => ({ index: index + start, ...cells?.get(index + start), text: paragraphText(node).map((part) => part.textContent || '').join('').slice(0, 5000) })) };
}

function setCell(doc: Document, edit: CellEdit, shared: string[]) {
  const target = address(edit.cell);
  const grid = child(doc.documentElement!, 'sheetData');
  if (!grid) throw new Error('工作表没有可编辑数据。');
  const all = nodes(grid, 'row');
  let row = all.find((item) => Number(item.getAttribute('r')) === target.row);
  if (!row) {
    row = make(grid, 'row');
    row.setAttribute('r', String(target.row));
    grid.insertBefore(row, all.find((item) => Number(item.getAttribute('r')) > target.row) ?? null);
  }
  const rowCells = nodes(row, 'c');
  let cell = rowCells.find((item) => item.getAttribute('r') === target.key);
  if (cell && child(cell, 'f')) throw new Error(`${edit.sheet}!${edit.cell} 是公式单元格，不能用数值覆盖。`);
  if (Object.hasOwn(edit, 'expected') && (cell ? cellValue(cell, shared) : null) !== edit.expected) {
    throw new Error(`${edit.sheet}!${edit.cell} 已变化，需重新读取。`);
  }
  if (!cell) {
    const dimension = child(doc.documentElement!, 'dimension');
    const old = dimension?.getAttribute('ref');
    if (dimension && old) {
      const [start, end] = old.split(':');
      const top = address(start);
      const bottom = address(end ?? start);
      const first = cellKey(Math.min(top.col, target.col), Math.min(top.row, target.row));
      const last = cellKey(Math.max(bottom.col, target.col), Math.max(bottom.row, target.row));
      dimension.setAttribute('ref', first === last ? first : first + ':' + last);
    }
    cell = make(row, 'c');
    cell.setAttribute('r', target.key);
    row.insertBefore(cell, rowCells.find((item) => address(item.getAttribute('r')).col > target.col) ?? null);
  }
  for (const local of ['v', 'is']) {
    const previous = child(cell, local);
    if (previous) cell.removeChild(previous);
  }
  cell.removeAttribute('t');
  if (edit.value === null) return;
  if (typeof edit.value === 'string') {
    if (edit.value.length > 32767) throw new Error('Excel 单元格文本超过长度上限。');
    cell.setAttribute('t', 'inlineStr');
    const inline = make(cell, 'is');
    const value = make(inline, 't');
    inline.appendChild(value);
    cell.appendChild(inline);
    value.setAttributeNS(XML_SPACE, 'xml:space', 'preserve');
    value.textContent = edit.value;
  } else {
    if (typeof edit.value === 'boolean') cell.setAttribute('t', 'b');
    cell.appendChild(make(cell, 'v')).textContent = typeof edit.value === 'boolean' ? String(Number(edit.value)) : String(edit.value);
  }
}

function isXmlElement(node?: XmlNode | null): node is Element {
  return node?.nodeType === 1;
}

/** Reflow only Intovo's single-paragraph frames, leaving external authoring styles alone. */
function resizeSlideParagraph(node: Element) {
  const shape = node.parentNode?.parentNode;
  if (!isXmlElement(shape) || shape.localName !== 'sp') return;
  const marker = nodes(shape, 'cNvPr')[0]?.getAttribute('name') ?? '';
  const match = /^Intovo Text (\d{2})$/.exec(marker);
  if (!match || nodes(shape, 'p').length !== 1) return;
  const transform = nodes(shape, 'xfrm')[0];
  const extent = transform && child(transform, 'ext');
  if (!extent || !Number(match[1])) return;
  const width = Number(extent?.getAttribute('cx')) / 914400;
  const height = Number(extent?.getAttribute('cy')) / 914400;
  const text = paragraphText(node).map(t => t.textContent ?? '').join('');
  const size = slideTextSize(text, width, height, Number(match[1]));
  if (!size) throw Error('新文字超出该页可读范围，请缩短文字。原稿未改动。');
  // The end-of-paragraph size is used for the next character typed in
  // PowerPoint and is part of the original native layout signature.
  for (const run of [...nodes(node, 'rPr'), ...nodes(node, 'endParaRPr')])
    run.setAttribute('sz', String(size * 100));
}

function verifySlideCell(node: Element, edit: TextEdit, cell: SlideCellTarget | undefined) {
  if (!cell?.editable || !cell.range || cell.table !== edit.table || cell.range !== edit.range) {
    throw new Error('请用 inspect 核对可编辑单元格的段落编号、表序号及完整地址。');
  }
  const text = paragraphText(node).map((t) => t.textContent ?? '').join('');
  if (text !== edit.from) throw new Error('表格单元格原值不一致，未修改。');
  if (!edit.to.trim() || /[\r\n]/u.test(edit.to)) throw new Error('表格单元格需要单行非空内容。');
}

/** A blank PowerPoint cell may have only a paragraph terminator and no text run. */
function fillBlankSlideCell(node: Element, edit: TextEdit) {
  let target = paragraphText(node)[0];
  if (!target) {
    const run = make(node, 'r');
    const end = child(node, 'endParaRPr');
    // With no run, PowerPoint keeps the insertion formatting on the paragraph terminator.
    if (end) {
      const properties = make(run, 'rPr');
      for (const attr of Array.from(end.attributes)) {
        properties.setAttributeNS(attr.namespaceURI, attr.name, attr.value);
      }
      for (const item of Array.from(end.childNodes)) properties.appendChild(item.cloneNode(true));
      run.appendChild(properties);
    }
    target = make(run, 't');
    run.appendChild(target);
    node.insertBefore(run, end ?? null);
  }
  target.textContent = edit.to;
  target.setAttributeNS(XML_SPACE, 'xml:space', 'preserve');
}

function replaceParagraph(node: Element, edit: TextEdit) {
  const runs = paragraphText(node);
  const entire = runs.map((run) => run.textContent ?? '').join('');
  const start = entire.indexOf(edit.from);
  if (start < 0 || entire.indexOf(edit.from, start + 1) >= 0) throw new Error('指定段落没有唯一匹配文字。');
  const end = start + edit.from.length;
  let offset = 0;
  let inserted = false;
  for (const part of runs) {
    const text = part.textContent ?? '';
    const left = Math.max(0, start - offset);
    const right = Math.min(text.length, end - offset);
    if (right > left) {
      const replacement = inserted ? '' : edit.to;
      part.textContent = text.slice(0, left) + replacement + text.slice(right);
      part.setAttributeNS(XML_SPACE, 'xml:space', 'preserve');
      inserted = true;
    }
    offset += text.length;
  }
}

export async function locateWordChanges(input: string, source: Buffer, changes: WordChange[]) {
  const { format, doc } = await openPackage(input, source);
  if (format !== 'docx') throw Error('请添加一份 Word 文档。');
  return locateWordEdits(doc, changes);
}

async function checkWordPackage(zip: JSZip) {
  if (Object.keys(zip.files).some(name => /^(?:_xmlsignatures\/|word\/vbaProject\.)/iu.test(name)))
    throw Error('签名文档或含宏的文档请在 Word 中修改。');
  if (!zip.file('word/settings.xml')) return;
  const settings = await readXml(zip, 'word/settings.xml', 'settings');
  const active = (node: Element, name: string) => !/^(?:0|false|off)$/iu.test(node.getAttributeNS(node.namespaceURI, name) ?? '1');
  if (nodes(settings, 'documentProtection').some(node => active(node, 'enforcement')) ||
      nodes(settings, 'trackRevisions').some(node => active(node, 'val')) || nodes(settings, 'writeProtection').length)
    throw Error('原稿受保护或已启用修订，请在 Word 中处理。');
}

export interface OfficePatchGuard {
  source: Buffer;
  wordOffsets?: boolean;
  narration?: ReadonlyMap<number,string>;
  pageOrder?: readonly number[];
  restyle?: ReturnType<typeof planRestyle>;
  prepareSlide?(index: number, original: Document, layoutOrder?: number[]): Promise<Document>;
  check(input: string, output: string): void;
  verify(staged: string): Promise<void>;
}

export async function patchOfficeFile(input: string, output: string, rawEdits: unknown, signal?: AbortSignal, guard?: OfficePatchGuard) {
  if (officeFormat(input) !== officeFormat(output)) throw new Error('输出须与原文件格式一致。');
  if (!Array.isArray(rawEdits) || !rawEdits.length || rawEdits.length > 100) throw new Error('需要 1 至 100 个编辑操作。');
  guard?.check(input, output);
  const { format, zip, doc, main, members } = await openPackage(input, guard?.source);
  const changed = new Map<string, Document>();
  const load = async (part: string, root: string) => {
    let current = changed.get(part);
    if (!current) { current = await readXml(zip, part, root); changed.set(part, current); }
    return current;
  };
  if (guard?.narration) {
    const pages = [...guard.narration.keys()].sort((a,b)=>a-b);
    if (format !== 'pptx' || guard.restyle || guard.pageOrder || rawEdits.length !== 1 ||
        !rawEdits[0] || Object.keys(rawEdits[0]).length !== 1 ||
        JSON.stringify(rawEdits[0].addNotes) !== JSON.stringify(pages)) throw Error('备注页码发生变化，未写入副本。');
    await addSlideNotes(zip, doc, members, guard.narration, readXml, changed, signal);
  } else if (guard?.pageOrder) {
    const order = rawEdits[0]?.pageOrder;
    if (format !== 'pptx' || guard.restyle || rawEdits.length !== 1 || !Array.isArray(order) ||
        Object.keys(rawEdits[0]).length !== 1 || order.length !== guard.pageOrder.length ||
        guard.pageOrder.some((page, i) => page !== order[i])) throw Error('页序指令发生变化，未写入副本。');
    await reorderSlides(zip, doc, members, guard.pageOrder, readXml, changed, signal);
  } else if (guard?.restyle) {
    // Only a revision pinned to a verified delivery can supply this operation.
    const size = nodes(doc, 'sldSz')[0];
    const width = Number(size?.getAttribute('cx'));
    const height = Number(size?.getAttribute('cy'));
    if (format !== 'pptx' || rawEdits.length !== 1 || rawEdits[0]?.design !== guard.restyle.design ||
        Object.keys(rawEdits[0]).length !== 1 || width !== 12192000 || height !== 6858000 ||
        new Set(members.map((m) => m.file)).size !== members.length)
      throw Error('演示文稿或版式指令已变化，未写入。');
    const parts = [];
    for (const member of members) {
      signal?.throwIfAborted();
      const slide = await readXml(zip, member.file, 'sld');
      const link = await linkedSeries(zip, member.file, slide, width, height);
      if (link) changed.set(link.file, link.xml);
      parts.push({ slide, chart: link?.xml });
    }
    const rendered = await guard.restyle.apply(parts, signal, layoutSequence(members));
    for (const [i, member] of members.entries()) changed.set(member.file, rendered[i]);
  } else if (format === 'docx') {
    await checkWordPackage(zip);
    applyWordEdits(doc, rawEdits, guard?.wordOffsets);
    changed.set(main, doc);
  } else if (format === 'xlsx') {
    const shared = await readStrings(zip);
    for (const operation of rawEdits as OfficeEdit[]) {
      signal?.throwIfAborted();
      if (!operation || typeof operation !== 'object' || !('cell' in operation) || !['string', 'boolean', 'number'].includes(typeof operation.value) && operation.value !== null ||
        (typeof operation.value === 'number' && !Number.isFinite(operation.value))) throw new Error('工作表编辑需要指定工作表、单元格和值。');
      const part = members.find((member) => member.name === operation.sheet);
      if (!part) throw new Error('编辑所指定的工作表不存在。');
      setCell(await load(part.file, 'worksheet'), operation, shared);
    }
    const root = doc.documentElement!;
    let calc = child(root, 'calcPr');
    if (!calc) {
      const later = ['oleSize', 'customWorkbookViews', 'pivotCaches', 'smartTagPr', 'smartTagTypes',
        'webPublishing', 'fileRecoveryPr', 'webPublishObjects', 'extLst'];
      calc = make(root, 'calcPr');
      root.insertBefore(calc, Array.from(root.childNodes).find((node) =>
        node.nodeType === 1 && later.includes((node as Element).localName || '')) ?? null);
    }
    calc.setAttribute('calcMode', 'auto');
    calc.setAttribute('fullCalcOnLoad', '1');
    changed.set(main, doc);
    for (const member of members) {
      const current = changed.get(member.file) ?? await readXml(zip, member.file, 'worksheet');
      for (const cell of nodes(current, 'c')) {
        const cache = child(cell, 'v');
        if (child(cell, 'f') && cache) {
          cell.removeChild(cache);
          changed.set(member.file, current);
        }
      }
    }
  } else {
    const cellTargets = new Map<Document, Map<number, SlideCellTarget>>();
    const editedCells = new Set<Element>();
    for (const operation of rawEdits as OfficeEdit[]) {
      signal?.throwIfAborted();
      if (!operation || typeof operation !== 'object' || !('paragraph' in operation) || !Number.isInteger(operation.paragraph) ||
        typeof operation.from !== 'string' || (!operation.from && format !== 'pptx') ||
        typeof operation.to !== 'string') throw new Error('文档编辑需要指定段落、原文字和替换文字。');
      if (format === 'pptx' && !Number.isInteger(operation.slide)) throw new Error('编辑页码必须是整数。');
      const member = format === 'pptx' ? members[(operation.slide ?? 0) - 1] : undefined;
      if (format === 'pptx' && !member) throw new Error('编辑页码超出范围。');
      if (member && guard?.prepareSlide && !changed.has(member.file)) {
        const original = await readXml(zip, member.file, 'sld');
        changed.set(member.file, await guard.prepareSlide((operation.slide ?? 0) - 1, original, layoutSequence(members)));
      }
      const current = member ? await load(member.file, 'sld') : doc;
      const rows = paragraphs(current, format);
      const node = rows[operation.paragraph - 1];
      if (!node) throw new Error('段落编号超出范围。');
      if (member && !cellTargets.has(current)) cellTargets.set(current, slideCellTargets(current, rows));
      const cell = cellTargets.get(current)?.get(operation.paragraph);
      if (cell || operation.table !== undefined || operation.range !== undefined || operation.from === '') {
        verifySlideCell(node, operation, cell);
        if (editedCells.has(node)) throw new Error('同一单元格只能修改一次。');
        editedCells.add(node);
      }
      if (operation.from === '') fillBlankSlideCell(node, operation);
      else replaceParagraph(node, operation);
      if (member && guard) resizeSlideParagraph(node);
      if (!member) changed.set(main, doc);
    }
  }
  // Some Word producers omit explicit ZIP directory entries. Replacing the
  // body must not add them to the original archive.
  for (const [part, xml] of changed) zip.file(part, serialize.serializeToString(xml), { createFolders: format !== 'docx' });
  signal?.throwIfAborted();
  if (guard) guard.check(input, output);
  else await mkdir(path.dirname(output), { recursive: true });
  const staged = path.join(path.dirname(output), `.petpilot-${randomUUID()}${path.extname(output)}`);
  try {
    const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    guard?.check(input, output);
    await writeFile(staged, buffer, { flag: 'wx' });
    await validateOfficeFile(staged);
    if (format === 'docx') {
      const saved = await openPackage(staged);
      if (serialize.serializeToString(saved.doc) !== serialize.serializeToString(doc))
        throw Error('回读的正文、表格或格式与修订计划不符，未写入副本。');
    }
    if (guard?.pageOrder) {
      const saved = await openPackage(staged);
      if (saved.members.length !== members.length ||
          guard.pageOrder.some((page, i) => saved.members[i].file !== members[page - 1].file))
        throw Error('页序回读与请求不符，未写入副本。');
    }
    await guard?.verify(staged);
    signal?.throwIfAborted();
    guard?.check(input, output);
    await link(staged, output);
  } finally {
    await rm(staged, { force: true }).catch(() => {});
  }
  return { format, filePath: output, edits: rawEdits.length };
}
