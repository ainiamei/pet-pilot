import type { RequirementResult } from '../../shared/types';
import type { PageTable, RowRange } from '../drivers/tabHandoff';
import { parseRow, table, reviewPage } from './tabLookupEvidence';
import { normalize, type PageLookup } from './tabLookupIntent';

// Compare source records before projecting columns or filtering. Two orders
// with different numbers can legitimately have the same exported amount.
function recordKey(headers: string[], line: string) {
  const identifiers = headers.filter(
    (name) =>
      /(?:编号|序列号|单号|记录号|项目号|设备号|物料号|(?:^|[ _-])(?:id|sku))$/i.test(name) ||
      /[a-z]I[dD]$/.test(name)
  );
  if (!identifiers.length) return line;
  const cells = parseRow(line);
  const keys = identifiers.map((name) => cells.find((cell) => cell.name === normalize(name))?.value);
  if (keys.every(Boolean)) return JSON.stringify(keys);
}

/** Lives for a single export. Neither unused columns nor browser handles go into the session. */
export class TablePages {
  readonly checks: RequirementResult[] = [];
  private readonly records = new Set<string>();
  private readonly rows: string[][] = [];
  private schema?: string[];
  private columns?: string[];
  private scanned = 0;
  private lastRows: string[] = [];

  constructor(
    private readonly lookup: PageLookup,
    private readonly origin: string
  ) {}

  append(index: number, source: PageTable, lines: string[], range?: RowRange) {
    this.schema ??= source.headers;
    if (JSON.stringify(source.headers) !== JSON.stringify(this.schema))
      return '读取期间表头或列顺序发生变化。';
    const rowsInView = lines.slice(source.start, source.start + source.count);
    const overlap = range ? this.scanned + 1 - range.start : 0;
    if (
      range &&
      ((this.scanned ? overlap < 1 : overlap !== 0) ||
        overlap > this.lastRows.length ||
        range.end <= this.scanned ||
        (overlap && this.lastRows.slice(-overlap).some((row, i) => row !== rowsInView[i])))
    )
      return '滚动后出现跳行、内容变化或没有新行。请回到列表开头重试。';
    // Reconcile the raw overlap before filtering. The overlap must never
    // count as a second copy of a match, even when the record IDs are omitted.
    const fresh = rowsInView.slice(overlap);
    for (const line of fresh) {
      const key = recordKey(source.headers, line);
      if (!key) return '无法读取完整的记录编号。';
      if (this.records.has(key)) return '发现重复编号或无法区分的记录。请检查数据和排序。';
      this.records.add(key);
    }
    const answer = reviewPage(
      this.lookup,
      fresh,
      [{ ...source, start: 0, count: fresh.length }],
      this.origin,
      true,
      range ? this.scanned : 0
    );
    if (answer.reason) return answer.reason;
    this.scanned += fresh.length;
    this.lastRows = rowsInView;
    // An exact filter can match nothing on a fully checked intermediate page.
    if (!answer.matrix) return;
    const [headers, ...rows] = answer.matrix;
    if (
      answer.checks.length !== rows.length ||
      answer.checks.some((item) => !item.passed || !item.pageSource)
    )
      return '无法逐行核对筛选结果。';
    this.columns ??= headers;
    this.rows.push(...rows);
    this.checks.push(
      ...answer.checks.map((check) =>
        range ? check : { ...check, label: '第 ' + index + ' 页 · ' + check.label }
      )
    );
  }

  result(pageCount?: number) {
    const summary = '已核对 ' + (pageCount ? pageCount + ' 页、' : '') + this.scanned + ' 行';
    const reason = this.columns ? '' : summary + '，没有精确匹配筛选条件的记录。';
    return {
      reason,
      content: this.columns
        ? summary + '，符合条件的记录共 ' + this.rows.length + ' 条。\n\n' + table(this.columns, this.rows)
        : reason,
      checks: this.checks,
      matrix: this.columns ? [this.columns, ...this.rows] : undefined,
      login: false
    };
  }
}
