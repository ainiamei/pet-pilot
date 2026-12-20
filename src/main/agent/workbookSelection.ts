import type { RequirementResult } from '../../shared/types';
import { markdownTables } from '../export/markdownTables';
import { parseRow, table } from './tabLookupEvidence';
import { normalize } from './tabLookupIntent';
import type { TableRevision } from './tableRevision';

export interface WorkbookSelection {
  filename?: string;
  columns?: string[];
  preview?: boolean;
}

export function reviseSelection(
  selection: WorkbookSelection,
  edit: Exclude<TableRevision, { kind: 'stop' }>,
  headers?: string[]
): WorkbookSelection {
  if (edit.kind === 'preview') return { ...selection, preview: true };
  if (edit.kind === 'rename') {
    if (selection.preview) throw new Error('已改为只预览。如需另存，请重新发起导出。');
    return { ...selection, filename: edit.filename };
  }
  const allowed = selection.columns ?? headers;
  if (!allowed) throw new Error('只有列名明确的单张表格支持中途调整列。');
  const columns = edit.labels.map((label) => {
    const matches = allowed.filter((name) => normalize(name) === normalize(label));
    if (matches.length !== 1) throw new Error('请只保留已选范围内能唯一匹配的列。');
    return matches[0];
  });
  return { ...selection, columns };
}

export interface WorkbookContent {
  markdown: string;
  expectedRows?: string[][];
  checks?: RequirementResult[];
  tableIndex?: number;
}

// Unlike web observations, a previously rendered chat can contain escaped
// Markdown and literal HTML. Rebuild only the selected table's visible text.
function chatTable(rows: string[][]) {
  const markdown = table(rows[0], rows.slice(1));
  const sheets = markdownTables(markdown);
  if (sheets.length !== 1 || JSON.stringify(sheets[0].rows) !== JSON.stringify(rows))
    throw new Error('无法原样展示表格，请在原回复中核对单元格。');
  return markdown;
}

export function previewText(content: WorkbookContent) {
  const markdown = content.expectedRows
    ? content.markdown
    : markdownTables(content.markdown, content.tableIndex)
        .map(({ rows }) => chatTable(rows))
        .join('\n\n');
  return markdown + '\n\n仅预览，未保存文件。';
}

/** Project the verified rows and their evidence together. Never re-read the page or re-run a filter. */
export function selectColumns(content: WorkbookContent, columns: string[], filter?: string): WorkbookContent {
  if (!content.expectedRows?.length) throw new Error('无法核实要保留的列。');
  const [headers, ...rows] = content.expectedRows;
  const indices = columns.map((name) => headers.indexOf(name));
  if (indices.some((index) => index < 0)) throw new Error('核对时表头发生变化，已停止导出。');
  const projected = rows.map((row) => indices.map((index) => row[index]));
  const keep = new Set(columns.map(normalize));
  if (filter) keep.add(normalize(filter));
  const checks = content.checks?.map((check) => {
    if (!check.pageSource) throw new Error('没有可核实的网页来源。');
    const cells = parseRow(check.pageSource.text).filter((cell) => keep.has(cell.name));
    if (cells.length !== keep.size) throw new Error('无法核实所选列的网页原文。');
    const text = cells.map((cell) => cell.segment).join(' | ');
    return { ...check, pageSource: { ...check.pageSource, text } };
  });
  const summary = checks ? content.markdown.split('\n\n', 1)[0] + '\n\n' : '';
  const expectedRows = [columns, ...projected];
  const markdown = checks ? summary + table(columns, projected) : chatTable(expectedRows);
  return { markdown, expectedRows, checks };
}
