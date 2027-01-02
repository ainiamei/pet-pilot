import { readMaterialSheets, verifyTableWorkbook } from '../office/officeFile';
import { buildWorkbook, classifyWorkbookCell, type WorkbookSheet } from '../export/spreadsheetWorkbook';

export interface Attachment {
  name: string;
  bytes: Buffer;
}
export interface Sheet {
  name: string;
  rows: { line: number; values: string[] }[];
}
export type ReportSheet = WorkbookSheet & { numericColumns: readonly number[] };
export async function report(sheets: ReportSheet[], summary: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const bytes = await buildWorkbook(sheets);
  const expected = sheets.map(({ name, rows, numericColumns }) => ({
    name,
    rows: rows.map((row, i) =>
      row.map((v, j) => (i && numericColumns.includes(j) ? classifyWorkbookCell(v, rows[0][j]).value : v))
    )
  }));
  await verifyTableWorkbook('report.xlsx', expected, signal, bytes);
  return { bytes, summary, check: '已回读核对 ' + sheets.length + ' 张工作表的表名、行列和每个单元格。' };
}

export function decodeText(bytes: Buffer) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('gb18030', { fatal: true }).decode(bytes);
  }
}

function delimited(bytes: Buffer, delimiter: string) {
  const text = decodeText(bytes).replace(/\r\n?/g, '\n');
  const rows: Sheet['rows'] = [];
  let line = 1,
    start = 1,
    field = '',
    values: string[] = [],
    quoted = false,
    closed = false,
    cells = 0;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i] ?? '\n';
    if (field.length > 32767) throw Error('单元格过长，请检查文件编码或引号。');
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += c;
          i++;
        } else {
          quoted = false;
          closed = true;
        }
      } else {
        field += c;
        if (c === '\n') line++;
      }
    } else if (c === delimiter || c === '\n') {
      if (++cells > 100000 || values.length >= 128)
        throw Error('请拆分表格，每份最多 128 列、10 万个单元格。');
      values.push(field.trim());
      field = '';
      closed = false;
      if (c === '\n') {
        if (values.some(Boolean)) rows.push({ line: start, values });
        values = [];
        start = ++line;
      }
    } else if (!closed && c === '"' && !field) quoted = true;
    else if (closed || c === '"') throw Error('第 ' + line + ' 行引号位置不正确。');
    else field += c;
  }
  if (quoted) throw Error('第 ' + start + ' 行引号未闭合。');
  return rows;
}

export async function tables({ name, bytes }: Attachment): Promise<Sheet[]> {
  if (/\.(csv|tsv)$/i.test(name))
    return [{ name, rows: delimited(bytes, /\.tsv$/i.test(name) ? '\t' : ',') }];
  if (!/\.xlsx$/i.test(name)) throw Error('请附上 XLSX、CSV 或 TSV 表格。');
  return (await readMaterialSheets(bytes)).map((s) => ({ ...s, name: name + ' / ' + s.name }));
}

const columns = {
  code: '物料编码|物料编号|物料号|物料代码|产品编码|子项编码|子件编码|零件号|零件编码|料号|编码|图号|sku|partnumber|partno|itemcode|materialcode|pn',
  quantity: '用量|需求量|需求数量|订单数量|用量分子数量|单台用量|单位用量|单件用量|数量|qty|quantity|demand',
  stock: '库存|库存量|库存数量|可用量|可用库存|可用数量|现存量|结存数量|available|stock',
  name: '名称|零件名称|物料名称|物料描述|品名|产品名称|name|description',
  parent: '父项|父项编码|父项料号|父件编码|父件号|母件编码|母件料号|上级编码|parent|parentcode',
  position: '位号|位置号|装配位号|元件位号|参考位号|refdes|designator',
  revision: '版本|图纸版本|版次|版本号|修订版|revision|rev',
  spec: '规格|规格型号|型号规格|型号|规格描述|spec|specification',
  unit: '单位|计量单位|基本单位|用量单位|unit|uom',
  supplier: '供应商|供应商名称|厂家|厂商|vendor|supplier',
  price: '报价|单价|报价单价|含税单价|未税单价|不含税单价|price|unitprice',
  tax: '税率|含税率|增值税率|tax',
  lead: '交货周期|交付周期|交期|交货期|交货日期|leadtime',
  currency: '币种|货币|currency'
};
type Key = keyof typeof columns;
export function tableRecords(sheet: Sheet, quote = false) {
  const keys = Object.keys(columns) as Key[];
  for (const [index, row] of sheet.rows.entries()) {
    const map = new Map<Key, number>();
    const duplicates = new Set<Key>();
    row.values.forEach((field, i) => {
      const label = field
        .normalize('NFKC')
        .replace(/[\s._-]/g, '')
        .toLowerCase();
      const key = keys.find((k) => columns[k].split('|').includes(label));
      if (!key) return;
      if (map.has(key)) duplicates.add(key);
      map.set(key, i);
    });
    if (
      !(quote
        ? map.has('price') && (map.has('name') || map.has('code'))
        : map.has('code') && (map.has('quantity') || map.has('stock')))
    )
      continue;
    if (duplicates.size || (!quote && map.has('quantity') && map.has('stock')))
      throw Error(sheet.name + ' 有多列可作同一字段，请只保留一列编码、一列用量或库存及唯一的属性列。');
    const get = (values: string[], k: Key) => values[map.get(k) ?? -1] ?? '';
    if (sheet.rows.slice(0, index).some((r) => r.values.filter(Boolean).length > 1))
      throw Error(sheet.name + ' 表头之前有多列数据，请确认表头位置后再试。');
    const records = sheet.rows.slice(index + 1).map(({ line, values }) => {
      const ref = sheet.name + ' · ' + line + ' 行';
      const read = (key: Key) => get(values, key);
      if (![...map.keys()].some((k) => read(k))) throw Error(ref + ' 无对应数据，请去掉备注行。');
      return { ref, read };
    });
    if (!records.length) throw Error(sheet.name + ' 缺少数据行。');
    return { records, stock: map.has('stock'), priceTitle: get(row.values, 'price') };
  }
  throw Error(
    sheet.name +
      (quote ? ' 需要物料编码或名称，以及单价列。' : ' 需要物料编码（料号）和用量（数量）或可用库存列。')
  );
}
