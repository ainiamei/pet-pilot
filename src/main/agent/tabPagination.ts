import type { RequirementResult } from '../../shared/types';
import type { PageTable } from '../drivers/tabHandoff';
import { parseRow, table, type reviewPage } from './tabLookupEvidence';
import { normalize } from './tabLookupIntent';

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

  append(index: number, source: PageTable, lines: string[], answer: ReturnType<typeof reviewPage>) {
    this.schema ??= source.headers;
    if (JSON.stringify(source.headers) !== JSON.stringify(this.schema)) return '翻页后表头或列顺序发生变化。';
    for (const line of lines.slice(source.start, source.start + source.count)) {
      const key = recordKey(source.headers, line);
      if (!key) return '无法读取完整的记录编号。';
      if (this.records.has(key)) return '发现重复编号或无法区分的记录。请检查分页和排序。';
      this.records.add(key);
    }
    this.scanned += source.count;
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
      ...answer.checks.map((check) => ({ ...check, label: '第 ' + index + ' 页 · ' + check.label }))
    );
  }

  result(total: number) {
    const summary = '已核对 ' + total + ' 页、' + this.scanned + ' 行';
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
