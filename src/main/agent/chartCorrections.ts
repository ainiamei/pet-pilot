import { createHash } from 'node:crypto';
import type { ChartCorrectionRef, ChartReview, ChartWindow, SlideSeries } from '../../shared/presentation';
import { classifyWorkbookCell } from '../export/spreadsheetWorkbook';
import { columnName } from '../office/chartSelection';
import { rowBounds } from './chartWindow';
import type { ChartSheet } from './presentationTables';

interface Change {
  target: string;
  expected?: string;
  replacement: string;
}
interface Correction {
  changes: Change[];
  recalculate: string[];
}
export interface CorrectionPlan {
  sourceId: string;
  history: { ref: ChartCorrectionRef; edit: Correction }[];
  current?: Correction;
}

/** A conflict is answerable in the same chat. No file may have been written. */
export class ChartCorrectionIssue extends Error {
  constructor(
    readonly sourceId: string,
    message: string,
    guidance = '请重新说明要更正的分类、指标和数值。'
  ) {
    super(message + ' 未生成新稿。' + guidance);
  }
}

const normalize = (text: string) => text.normalize('NFKC').replace(/[\s「」“”"]/gu, '');
// A routing hint, never proof of a match. The actual source must still have one exact intersection.
export function chartHint(field: string) {
  return createHash('sha256').update(field).digest('base64url').slice(0, 16);
}

export function chartFields(series: (SlideSeries | undefined)[]) {
  const fields = new Set<string>();
  for (const chart of series)
    if (chart) {
      for (const label of chart.labels) fields.add(normalize(label));
      const { full, base } = chartField(chart.name);
      fields.add(full);
      fields.add(base);
    }
  return Array.from(fields, chartHint);
}

export function refersToChart(edit: Correction, hints: readonly string[]) {
  const known = new Set(hints);
  return edit.changes.some(({ target }) => {
    for (let i = 1; i <= target.length; i++) {
      if (known.has(chartHint(target.slice(0, i))) || known.has(chartHint(target.slice(-i)))) return true;
    }
    return false;
  });
}

const format = /^([¥$]?)([+-]?(?:0|[1-9]\d{0,12})(?:\.\d{1,6})?)(%|[\p{L}]{1,8})?$/u;
const prohibited =
  /请勿|不要|不能|禁止|如何|怎么|是否|可以吗|假如|如果|发送|发给|上传|提交|另存|覆盖|导出|排序|删除|添加|筛选|预测|分享|转发|打开|下载|原文件|原表|工作簿|源文件|附件|[?？/\\]|Excel|xlsx|csv/iu;

/** Parse whole substitution clauses only. Row and column boundaries are resolved against the real table. */
export function chartCorrection(prompt: string): Correction | undefined {
  if (!prompt || prompt.length > 480 || /\d[ \t]+\d/u.test(prompt)) return;
  const clean = prompt
    .trim()
    .replace(
      /[,，;；]\s*(?:保留原稿|原稿不变|原文件不变|不要修改原表|不改原表|其他不变|其余不变)[。！!]*$/u,
      ''
    );
  if (prohibited.test(clean)) return;
  const text = normalize(clean)
    .replace(/(?<=\d)(?:并|再)(?=重算|重新计算)/gu, ',')
    .replace(/[。!]+$/u, '')
    .replace(/^(?:请你?|麻烦你?)?(?:帮我|给我)?/u, '');
  const clauses = text.split(/[,;。]/u);
  const recalculate: string[] = [];
  const tail = /^(?:并|再|然后)?(?:重算|重新计算|重新核算|同步更新)([\p{L}\p{N}_、]{0,80})$/u.exec(
    clauses.at(-1) ?? ''
  );
  if (tail) {
    if (tail[1] && !/^(?:全部|相关|所有)?(?:数据|指标|图表|页面|合计|汇总)$/u.test(tail[1]))
      recalculate.push(...tail[1].split(/、|以及|和|与|及/u));
    clauses.pop();
  }
  if (!clauses.length || clauses.length > 12) return;
  const changes: Change[] = [];
  for (const part of clauses) {
    const term = part.replace(
      /^(?:再|并)?(?:把|将)?(?:(?:这份|刚才的)?(?:PPTX?|演示文稿)(?:中|里)?的?)?(?:图表(?:数据)?(?:中|里)?的?)?/iu,
      ''
    );
    const match =
      /^(.{1,86}?)(?:改成|改为|设为|改到|更正为|调整为|修改为|应该是|应为|应改为)(.{1,26})$/u.exec(term);
    if (!match || !format.test(match[2])) return;
    const before = /^(.+?)(?:从|由)([¥$+-]?\d.+|[+-]?\d)$/u.exec(match[1]);
    const target = before?.[1] ?? match[1];
    if (
      !/^[\p{L}\p{N}()_%·-]{1,72}$/u.test(target) ||
      /第.+页|标题|改成|更正为|改为|并且|然后|只改|同时/u.test(target)
    )
      return;
    if (before && !format.test(before[2])) return;
    changes.push({ target, expected: before?.[2], replacement: match[2] });
  }
  return { changes, recalculate };
}

export function chartField(name: string) {
  const full = normalize(name);
  const unit = /\(([^()]+)\)$/u.exec(full);
  return { full, base: unit ? full.slice(0, unit.index) : full, unit: unit?.[1] ?? '' };
}

function parseValue(text: string, unit: string, marker: string) {
  const match = format.exec(text);
  if (!match) throw Error('数值格式不明确。');
  const [, currency, number, suffix = ''] = match;
  const percent = marker === '%';
  if (
    (suffix === '%') !== percent ||
    (currency && currency !== marker.normalize('NFKC')) ||
    (suffix && suffix !== '%' && suffix !== unit)
  )
    throw Error('单位与原表不符，请按原单位填写，百分比需带 %。');
  const digits = number.replace(/^\+/u, '');
  const value = percent ? digits + '%' : marker + digits;
  const next = classifyWorkbookCell(value);
  if (next.type !== 'number' || Math.abs(next.value) > 1e12) throw Error('更正的数值超出可核验范围。');
  return { text: value, value: next.value };
}

function findTarget(table: ChartSheet, target: string, window?: ChartWindow) {
  const [header, ...rows] = table.rows;
  const { start, end } = rowBounds(rows, window);
  const matches = [];
  for (let i = start; i < end; i++) {
    const label = normalize(rows[i][0]);
    for (let column = 1; column < header.length; column++) {
      const { full, base, unit } = chartField(header[column]);
      const nameMatches = [full, base].some(
        (name) => target === label + '的' + name || target === label + name || target === name + '的' + label
      );
      if (!nameMatches && !(header.length === 2 && target === label)) continue;
      const letter = columnName(table.location?.columns[column] ?? column + 1);
      const address = letter + ((table.location?.headerRow ?? 1) + 1 + i);
      matches.push({ row: i + 1, column, address, unit, base });
    }
  }
  if (matches.length !== 1) throw Error('「' + target + '」在当前图表范围内没有唯一匹配。');
  return matches[0];
}

/** Work on a private projection. Only corrected addresses may be carried to the next turn. */
export function correctChart(
  table: ChartSheet,
  plan: CorrectionPlan,
  review?: ChartReview,
  window?: ChartWindow
) {
  const rows = table.rows.map((r) => [...r]);
  const names = rows[0].slice(1).map((header) => chartField(header).base);
  const formulas = review?.calculations?.map((rule) => rule.name) ?? [];
  const values = new Map<string, number>();
  const receipts: string[] = [];
  const addresses: string[] = [];
  const apply = (edit: Correction, ref?: ChartCorrectionRef) => {
    const touched = new Set<string>();
    for (const [i, { target, expected, replacement }] of edit.changes.entries()) {
      if (formulas.some((name) => target.endsWith(name)) && !names.some((name) => target.endsWith(name)))
        throw Error('「' + target + '」是计算指标，请更正公式引用的原始数据。');
      const { row, column, address, unit, base } = findTarget(table, target, ref ? undefined : window);
      if (ref && ref.addresses[i] !== address) throw Error('先前更正的单元格位置已发生变化。');
      if (touched.has(address)) throw Error('重复指定了单元格 ' + address + '。');
      if (table.calculated?.has(address)) throw Error('「' + target + '」是公式单元格，请更正原始数据。');
      const raw = rows[row][column];
      const current = classifyWorkbookCell(raw, rows[0][column]);
      if (current.type !== 'number') throw Error('「' + target + '」不是可核对的数值单元格。');
      const marker = current.format.match(/[¥￥$%]/u)?.[0] ?? '';
      const parse = (text: string) => parseValue(text, unit, marker);
      if (expected !== undefined && parse(expected).value !== current.value)
        throw Error('「' + target + '」原值与当前 ' + raw + unit + ' 不符。');
      const next = parse(replacement);
      if (next.value === current.value) throw Error('「' + target + '」与当前值相同。');
      values.set(address, next.value);
      touched.add(address);
      rows[row][column] = next.text;
      if (!ref) {
        addresses.push(address);
        receipts.push(
          address + ' ' + rows[row][0] + ' ' + base + ' ' + raw + unit + ' → ' + next.text + unit
        );
      }
    }
  };
  for (const { edit, ref } of plan.history) apply(edit, ref);
  if (plan.current) {
    for (const name of plan.current.recalculate)
      if (!names.includes(name) && !formulas.includes(name))
        throw Error('找不到需要重算的「' + name + '」。');
    apply(plan.current);
  }
  const calculated = table.recalculate?.(values) ?? table.calculated;
  return {
    table: { ...table, rows, calculated, corrected: new Set(values.keys()) },
    addresses,
    summary: receipts.length ? '本次更正 ' + receipts.join('，') + '。' : ''
  };
}
