import type { Document, Element } from '@xmldom/xmldom';
import { markdownTables } from '../export/markdownTables';

/** Offsets are into the unchanged list of source paragraphs/lines. */
export interface DocumentGrid {
  start: number;
  end: number;
  rows: string[][];
}

export interface GridRecord {
  headers: string[];
  cells: string[];
}

export function recordText({ headers, cells }: GridRecord) {
  return cells.map((value, i) => headers[i] + '：' + value).join('；');
}

function checkGrid(rows: string[][], label: string) {
  const header = rows[0];
  if (!header?.length || rows.length < 2 || rows.some((row) => row.length !== header.length))
    throw Error(label + '缺少表头或各行列数不一致，请核对。');
  if (header.some((cell) => !cell) || new Set(header).size !== header.length)
    throw Error(label + '的表头为空或重名，无法核对列与数据的对应关系。');
}

export function wordGrids(doc: Document, paragraphs: Element[], text: string[]): DocumentGrid[] {
  const ns = doc.documentElement?.namespaceURI;
  if (!ns) return [];
  const indices = new Map(paragraphs.map((p, i) => [p, i]));
  const children = (node: Element, tag: string) =>
    Array.from(node.childNodes).filter(
      (child): child is Element =>
        child.nodeType === 1 && child.namespaceURI === ns && (child as Element).localName === tag
    );
  return Array.from(doc.getElementsByTagNameNS(ns, 'tbl'), (table, index) => {
    const label = 'Word 第 ' + (index + 1) + ' 张表';
    const unsupported = () =>
      Error(label + '包含合并、嵌套或错位单元格，无法确认数据所属列，请先整理为普通表格。');
    if (
      ['tbl', 'vMerge', 'hMerge', 'gridBefore', 'gridAfter'].some(
        (tag) => table.getElementsByTagNameNS(ns, tag).length
      ) ||
      Array.from(table.getElementsByTagNameNS(ns, 'gridSpan')).some(
        (span) => span.getAttributeNS(ns, 'val') !== '1'
      )
    )
      throw unsupported();
    let start = -1,
      end = -1;
    const rows = children(table, 'tr').map((row) =>
      children(row, 'tc').map((cell) => {
        const parts = children(cell, 'p');
        if (!parts.length) throw unsupported();
        return parts
          .map((p) => {
            const i = indices.get(p);
            if (i === undefined || (start >= 0 && i !== end)) throw unsupported();
            if (start < 0) start = i;
            end = i + 1;
            return text[i];
          })
          .filter(Boolean)
          .join(' ');
      })
    );
    if (end - start !== table.getElementsByTagNameNS(ns, 'p').length) throw unsupported();
    checkGrid(rows, label);
    return { start, end, rows };
  });
}

/** Use the same GFM parser as spreadsheet export. Never convert a fenced
 * example or consume following prose as another data row. */
export function markdownGrids(lines: string[]): DocumentGrid[] {
  const grids: DocumentGrid[] = [];
  let fenced = false;
  for (let i = 0; i + 2 < lines.length; i++) {
    if (/^\s*(?:\x60{3}|~~~)/u.test(lines[i])) fenced = !fenced;
    if (
      fenced ||
      !lines[i].includes('|') ||
      !lines[i + 1].includes('|') ||
      !/^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/u.test(lines[i + 1])
    )
      continue;
    let end = i + 2;
    while (end < lines.length && lines[end].includes('|') && !/^\s*(?:#+\s|\x60{3}|~~~)/u.test(lines[end]))
      end++;
    const tables = markdownTables(lines.slice(i, end).join('\n'));
    if (tables.length !== 1 || tables[0].rows.length !== end - i - 1)
      throw Error('Markdown 第 ' + (i + 1) + ' 行的表格边界不明确，请核对。');
    const rows = tables[0].rows.map((row) => row.map((value) => String(value).trim()));
    checkGrid(rows, 'Markdown 第 ' + (i + 1) + ' 行的表格');
    grids.push({ start: i, end, rows });
    i = end - 1;
  }
  return grids;
}
