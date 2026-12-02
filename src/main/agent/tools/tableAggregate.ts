import { constants, openSync, fstatSync, readSync, closeSync } from 'node:fs';
import * as path from 'node:path';

export const TABLE_AGGREGATIONS = ['sum', 'min', 'max', 'count'] as const;
type Aggregation = typeof TABLE_AGGREGATIONS[number];
const MAX_TABLE_BYTES = 8 * 1024 * 1024;

function* delimitedRows(text: string, separator: string): Generator<string[]> {
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let closed = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char !== '"') {
        field += char;
      } else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (char === separator || char === '\n' || char === '\r') {
      row.push(field);
      field = '';
      closed = false;
      if (char !== separator) {
        yield row;
        row = [];
        if (char === '\r' && text[i + 1] === '\n') i++;
      }
    } else if (!closed && char === '"' && !field) quoted = true;
    else if (closed || char === '"') throw new Error('表格包含无效的引号。');
    else field += char;
  }
  if (quoted) throw new Error('表格包含未闭合的引号。');
  if (row.length || field || closed) yield [...row, field];
}

function readTable(filePath: string): string {
  const fd = openSync(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_TABLE_BYTES) throw new Error('请选择不超过 8 MB 的本地表格文件。');
    const buffer = Buffer.alloc(info.size + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const count = readSync(fd, buffer, bytes, buffer.length - bytes, bytes);
      if (!count) break;
      bytes += count;
    }
    if (bytes !== info.size || fstatSync(fd).mtimeMs !== info.mtimeMs) throw new Error('读取时表格已变化，请重试。');
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytes));
  } finally { closeSync(fd); }
}

function decimal(input: string, row: number) {
  const parts = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:e([+-]?\d+))?$/i.exec(input);
  if (!parts || input.length > 100 || Math.abs(Number(parts[5] || 0)) > 100) {
    throw new Error(`表格第 ${row} 行的目标列含无法聚合的数值。`);
  }
  const fraction = parts[3] ?? parts[4] ?? '';
  const scale = fraction.length - Number(parts[5] || 0);
  const digits = BigInt(parts[1] + (parts[2] || '0') + fraction);
  return { digits: scale < 0 ? digits * 10n ** BigInt(-scale) : digits, scale: Math.max(0, scale) };
}

export function aggregateTable(filePath: string, column: string, operation: Aggregation) {
  const extension = path.extname(filePath).toLowerCase();
  if (extension !== '.csv' && extension !== '.tsv') throw new Error('表格聚合支持 UTF-8 CSV 和 TSV。');
  const entries = delimitedRows(readTable(filePath), extension === '.tsv' ? '\t' : ',');
  const headers = entries.next().value;
  if (!headers || !column.trim()) throw new Error('需要带表头的表格和完整列名。');
  const matches = headers.flatMap((title: string, index: number) => title.trim() === column.trim() ? [index] : []);
  if (matches.length !== 1) throw new Error('目标列不存在或列名重复，请核对表头。');
  const index = matches[0];
  let row = 1;
  let count = 0;
  let total = 0n;
  let scale = 0;
  for (const entriesRow of entries) {
    row++;
    if (entriesRow.length === 1 && !entriesRow[0].trim()) continue;
    if (entriesRow.length !== headers.length) throw new Error(`表格第 ${row} 行的列数与表头不匹配。`);
    const value = entriesRow[index].trim();
    if (!value) continue;
    count++;
    if (operation === 'count') continue;
    const number = decimal(value, row);
    const nextScale = Math.max(scale, number.scale);
    const previous = total * 10n ** BigInt(nextScale - scale);
    const next = number.digits * 10n ** BigInt(nextScale - number.scale);
    if (operation === 'sum') {
      total = previous + next;
    } else if (count === 1 || (operation === 'min' && next < previous) || (operation === 'max' && next > previous)) {
      total = next;
    } else {
      total = previous;
    }
    scale = nextScale;
  }
  if (operation === 'count') return { value: String(count), count };
  if (operation !== 'sum' && count === 0) throw new Error('目标列没有可聚合的数值。');
  const absolute = (total < 0n ? -total : total).toString().padStart(scale + 1, '0');
  const integer = absolute.slice(0, absolute.length - scale);
  const fraction = absolute.slice(absolute.length - scale).replace(/0+$/, '');
  return { value: (total < 0n ? '-' : '') + integer + (fraction ? '.' + fraction : ''), count };
}
