import type { ChartEvidence, SlideTableMatch } from '../../shared/presentation';
import { parseTablePart, slideCellAddress, slideCellText } from '../../shared/slideTables';
import { chartField, chartHint } from './chartCorrections';
import { CalculationIssue, checkAdditiveMetric, unitName } from './inlineFigures';
import type { Grid } from './slideTableQuestion';

export const clean = (text: string) => text.normalize('NFKC').replace(/[\s「」“”"]/gu, '');
export const rowKey = (text: string) => chartHint('row:' + clean(text));
export const columnKey = (text: string) => chartHint('column:' + clean(text));
export const safe = (text: string) => text.replace(/[\\*_~\x60[\]<>|]/gu, '\\$&');

type Operation = 'sum' | 'mean' | 'max' | 'min' | 'difference' | 'filter';
export interface Analysis {
  op: Operation;
  subject: string;
  dimension?: string;
  metric?: string;
  rows?: string[];
  other?: string;
  threshold?: { comparison: string; value: string };
}

function operation(text: string): Analysis | undefined {
  const difference = /^(.+)比(.+?)(?:高|多|低|少|相差|差)$/u.exec(text);
  if (difference) return { op: 'difference', subject: difference[1], other: difference[2] };
  const filter =
    /^(.+?)(超过|大于|高于|小于|低于|不足|至少|不低于|不超过|至多|不高于|>=|<=|>|<|≥|≤)([¥$+-]?\d[\d,.]*[%\p{L}]{0,8})$/u.exec(
      text
    );
  if (filter)
    return { op: 'filter', subject: filter[1], threshold: { comparison: filter[2], value: filter[3] } };
  const rank =
    /^(.*?)(?:是|的)?(最高|最低|最多|最少|最大|最小)(?:(?:的)?(?:是)?(?:哪(?:一?个|一)?|谁)([\p{L}]{0,12}))?$/u.exec(
      text
    );
  if (rank) return { op: /高|多|大/u.test(rank[2]) ? 'max' : 'min', subject: rank[1], dimension: rank[3] };
  const aggregate =
    /^(.*?)(?:的)?(求和|合计|总计|总额|总和|一共|总共|加起来|平均值?|均值|差额|相差|差距|差)$/u.exec(text);
  if (aggregate) {
    const op = /均/u.test(aggregate[2]) ? 'mean' : /差/u.test(aggregate[2]) ? 'difference' : 'sum';
    return { op, subject: aggregate[1] };
  }
}

/** A read-only intent can route by a field hint. Resolve the exact heading,
 * row selection and units again against the current file before computing. */
export function parseAnalysis(question: string, hints?: string[], focus?: ChartEvidence) {
  if (/[,;。?!:]/u.test(question.replace(/(?<=\d),(?=\d{3})/gu, ''))) return;
  const text = question
    .replace(/^(?:请|帮我)?(?:算一下|算一算|算算|计算一下|计算|统计一下|统计)/u, '')
    .replace(/(?:是|为|有)?(?:多少|几|呢)$/u, '');
  const query = operation(text);
  if (!query) return;
  if (!query.subject) {
    if (!focus?.table?.matches.length || !focus.metric) return;
    query.metric = focus.metric;
  } else if (hints) {
    const keys = new Set(hints);
    for (let i = 0; i < query.subject.length; i++) {
      if (keys.has(columnKey(query.subject.slice(i)))) return query;
    }
    return;
  }
  return query;
}

interface Source {
  grid: Grid;
  column: number;
  prefix: string;
}

function sources(grids: Grid[], q: Analysis) {
  return grids.flatMap((grid) => {
    const found: Source[] = [];
    for (const [column, labels] of grid.columns.entries()) {
      if (!column || !labels.length) continue;
      const label = labels.at(-1);
      if (!label) continue;
      const { full, base } = chartField(label.text);
      const field = [full, base].find((s) => s && q.subject.endsWith(s));
      if (!field && (!q.metric || !label.keys.includes(q.metric))) continue;
      const prefix = field ? q.subject.slice(0, -field.length).replace(/的$/u, '') : '';
      found.push({ grid, column, prefix });
    }
    // Prefer a complete field name over a shorter suffix, e.g. 预算上限 over 上限.
    const shortest = Math.min(...found.map((s) => s.prefix.length));
    return found.filter((s) => s.prefix.length === shortest);
  });
}

function selection(source: Source, q: Analysis) {
  const dimension = clean(source.grid.columns[0][0]?.text ?? '');
  const check = (name?: string) => {
    if (name && name !== '项' && name !== '行' && !dimension.endsWith(name))
      throw new CalculationIssue('所问分类与表格首列不符，请指定首列中的名称。');
  };
  check(q.dimension);
  const { prefix } = source;
  if (q.other) return [prefix, q.other];
  if (!prefix) return [];
  const all = /^(?:所有|全部|各个?|哪(?:一?个|几个|些|一)?)([\p{L}]{0,18})$/u.exec(prefix);
  if (all) {
    check(all[1]);
    return [];
  }
  const names = prefix.split(/、|和|与|以及|及/u);
  if (names.length < 2 || names.length > 8 || names.some((s) => !s))
    throw new CalculationIssue('请写明需要比较的各行名称，或直接询问整列。');
  return names;
}

function sameTable(parts: Source[], scoped: boolean) {
  const first = parts[0];
  const header = (s: Source) => JSON.stringify(s.grid.columns.map((labels) => labels[0]?.text));
  const tags = parts.map((s) => parseTablePart(s.grid.slide.tablePart));
  const tag = tags[0];
  if (parts.length > 1 && (!tag || tags.some((t) => t?.id !== tag.id))) return false;
  if (
    tag &&
    !scoped &&
    (tag.count !== parts.length ||
      new Set(tags.map((t) => t?.index)).size !== tag.count ||
      tags.some((t) => t?.count !== tag.count) ||
      parts.some((s) => s.column !== first.column || header(s) !== header(first)))
  )
    throw new CalculationIssue('分页表格不完整、页序重复或表头不一致，请核对原文，或明确指定某一页。');
  return true;
}

function amount(value: string, expected: string, place: string) {
  const text = value.normalize('NFKC').trim();
  const match =
    /^([¥$]?)([+-]?)(0|[1-9]\d{0,27}|[1-9]\d{0,2}(?:,\d{3}){1,8})(?:\.(\d{1,12}))?\s*([%\p{L}]{0,10})$/u.exec(
      text
    );
  if (!match) throw new CalculationIssue(place + '为空白或不是可核对的十进制数，无法计算。');
  const [, currency, sign, integer, fraction = '', suffix] = match;
  const unit = suffix || currency || expected;
  if (
    (currency && suffix) ||
    (expected && unit !== expected) ||
    (unit && !unitName.test(unit) && !/^[¥$]$/u.test(unit))
  )
    throw new CalculationIssue(place + '的单位不明确或与表头不一致，请统一单位后再计算。');
  return { digits: BigInt(sign + integer.replaceAll(',', '') + fraction), scale: fraction.length, unit };
}

type Amount = ReturnType<typeof amount>;
interface Entry extends Amount {
  at: SlideTableMatch;
  name: string;
}

function entries({ grid, column }: Source, unit: string): Entry[] {
  const { slide, table, page, number } = grid;
  if (table.rows[0].some((c) => c.merge || !c.editable))
    throw new CalculationIssue('请先确认合并表头或动态字段的统计范围。');
  return table.rows.slice(1).map((row, i) => {
    const at = { page, table: number, range: slideCellAddress(i + 2, column + 1) };
    const place = '第 ' + page + ' 页第 ' + number + ' 张表 ' + at.range;
    const key = row[0];
    const value = row[column];
    if (!key?.editable || !value?.editable || key.merge || value.merge)
      throw new CalculationIssue(place + '涉及合并、链接或动态内容，请查看原表。');
    const name = slideCellText(key, slide.paragraphs).trim();
    if (!name || name.length > 96) throw new CalculationIssue(place + '缺少明确的行名，请检查首列。');
    return { name, at, ...amount(slideCellText(value, slide.paragraphs), unit, place) };
  });
}

// Use the displayed decimal precision throughout, including comparisons.
// Round a non-terminating mean once, with an explicit approximation marker.
function decimal(value: bigint, scale: number, count = 1) {
  const divisor = BigInt(count);
  const places = count > 1 ? Math.max(2, scale) : scale;
  const absolute = (value < 0n ? -value : value) * 10n ** BigInt(places - scale);
  const rounded = (absolute + divisor / 2n) / divisor;
  const digits = String(rounded).padStart(places + 1, '0');
  const fraction = places ? digits.slice(-places).replace(/0+$/u, '') : '';
  const whole = places ? digits.slice(0, -places) : digits;
  return (
    (absolute % divisor ? '约 ' : '') +
    (value < 0n && rounded ? '-' : '') +
    whole +
    (fraction ? '.' + fraction : '')
  );
}

function compare(op: string, a: bigint, b: bigint) {
  if (['高于', '大于', '超过', '>'].includes(op)) return a > b;
  if (['不足', '低于', '小于', '<'].includes(op)) return a < b;
  if (['至少', '不低于', '>=', '≥'].includes(op)) return a >= b;
  return a <= b;
}

function calculate(parts: Source[], q: Analysis) {
  const first = parts[0];
  const heading = first.grid.columns[first.column][0];
  const { base, unit: expected } = chartField(heading.text);
  if (/编号|编码|序号|日期|电话|账号|身份证|邮编|代码|年份|月份|^id$/iu.test(base))
    throw new CalculationIssue('标识符和日期不能当作数量计算，请选择数值列。');
  const names = selection(first, q).map(clean);
  const rows = parts.flatMap((part) => entries(part, expected));
  if (!rows.length || rows.length > 500) throw new CalculationIssue('请指定有明细数据的单页表格。');
  const unit = rows[0].unit;
  if (rows.some((r) => r.unit !== unit)) throw new CalculationIssue('同一列的单位不一致，请核对各行单位。');
  const limit = q.threshold && amount(q.threshold.value, unit, '筛选值');
  if (limit && limit.unit !== unit) throw new CalculationIssue('筛选值与表格的单位不一致，请核对原表。');
  const scale = Math.max(limit?.scale ?? 0, ...rows.map((r) => r.scale));
  const fixed = (v: Amount) => v.digits * 10n ** BigInt(scale - v.scale);
  const details = new Map<string, Entry>();
  let total: Entry | undefined;
  for (const row of rows) {
    const key = clean(row.name);
    if (/^(?:总计|合计|汇总|总和|grandtotal|total)$/iu.test(key) && !total) {
      total = row;
      continue;
    }
    if (/总计|合计|小计|汇总|总和|平均|均值|全部|总额|总数|总量|total|^all$/iu.test(key))
      throw new CalculationIssue('表格含有分组或重复汇总项，请指定明细范围。');
    if (details.has(key)) throw new CalculationIssue('表格有重复行名，请指定页码或核对首列。');
    details.set(key, row);
  }
  const all = [...details.values()];
  if (!all.length) throw new CalculationIssue('当前表格缺少可复算的明细。');
  const sum = (items: Entry[]) => items.reduce((s, r) => s + fixed(r), 0n);
  if (total) {
    checkAdditiveMetric(base, unit);
    if (fixed(total) !== sum(all)) throw new CalculationIssue('表格合计与明细之和不一致，请核对原表。');
  }
  if (q.rows) {
    for (const key of q.rows) {
      const found = all.filter((r) => rowKey(r.name) === key);
      if (found.length !== 1) throw new CalculationIssue('无法核对之前选中的行，请重新指定行名。');
      names.push(clean(found[0].name));
    }
  }
  if (new Set(names).size !== names.length || (!q.other && names.length > 1 && details.has(first.prefix)))
    throw new CalculationIssue('要比较的行名重复或有歧义，请核对首列。');
  const selected = names.length
    ? names.map((name) => {
        const row = details.get(name);
        if (!row) throw new CalculationIssue('未找到指定的所有行，请核对首列名称。');
        return row;
      })
    : all;
  const metric = safe(base);
  const show = (n: bigint, count = 1) => {
    const text = decimal(n, scale, count);
    return unit === '$' || unit === '¥' ? text.replace(/^(约 )?/u, (prefix) => prefix + unit) : text + unit;
  };
  const display = (row: Entry) => safe(row.name) + ' ' + show(fixed(row));
  const list = (items: Entry[]) =>
    items.slice(0, 8).map(display).join('、') + (items.length > 8 ? '等 ' + items.length + ' 项' : '');
  let body: string;
  let category: string | undefined;
  if (q.op === 'difference') {
    if (selected.length !== 2) throw new CalculationIssue('请写明要比较的两行。');
    const [a, b] = selected;
    const delta = fixed(a) - fixed(b);
    const abs = delta < 0n ? -delta : delta;
    const by = unit === '%' ? decimal(abs, scale) + ' 个百分点' : show(abs);
    body =
      safe(a.name) +
      '的' +
      metric +
      (delta === 0n
        ? '与' + safe(b.name) + '相同'
        : '比' + safe(b.name) + (delta > 0n ? '高' : '低') + ' **' + by + '**') +
      '（' +
      list(selected) +
      '）。';
  } else if (q.op === 'sum' || q.op === 'mean') {
    const mean = q.op === 'mean';
    if (!mean) checkAdditiveMetric(base, unit);
    if (mean && (unit === '%' || /率|占比|比例|均价|平均|均值/u.test(base)))
      throw new CalculationIssue('计算整体比率或加权平均需要原始分子、分母或权重。');
    const scope = names.length ? selected.map((r) => safe(r.name)).join('、') + '的' : '';
    body =
      scope +
      metric +
      (mean ? '平均值为' : '合计为') +
      ' **' +
      show(sum(selected), mean ? selected.length : 1) +
      '**，共 ' +
      selected.length +
      ' 项。';
    if (selected.length <= 6) body += '\n\n' + list(selected) + '。';
    if (total) body += '已与原表合计核对。';
  } else {
    let matches: Entry[];
    let condition: string;
    if (limit && q.threshold) {
      const { comparison } = q.threshold;
      matches = selected.filter((row) => compare(comparison, fixed(row), fixed(limit)));
      condition = safe(comparison) + ' ' + show(fixed(limit));
    } else {
      const high = q.op === 'max';
      const best = selected.reduce((a, b) => ((high ? fixed(a) > fixed(b) : fixed(a) < fixed(b)) ? a : b));
      matches = selected.filter((row) => fixed(row) === fixed(best));
      condition = high ? '最高' : '最低';
    }
    if (matches.length === 1) category = rowKey(matches[0].name);
    if (!matches.length) body = '没有' + metric + condition + '的项目。';
    else if (matches.length === 1) body = metric + condition + '的是 **' + display(matches[0]) + '**。';
    else
      body =
        metric +
        (limit ? '' : '并列') +
        condition +
        '的有 ' +
        matches.length +
        ' 项，**' +
        list(matches) +
        '**。';
  }
  const matches = (total ? rows : selected).map((r) => r.at);
  return {
    body,
    matches,
    metric: heading.keys[0],
    category,
    rows: names.length ? names.map(rowKey) : undefined
  };
}

export function analyzeTable(grids: Grid[], q: Analysis, scoped: boolean) {
  const parts = sources(grids, q);
  if (!parts.length) return;
  const candidates = parts.map(({ grid }) => ({ page: grid.page, table: grid.number }));
  if (new Set(parts.map((s) => s.grid)).size !== parts.length || !sameTable(parts, scoped))
    return { candidates };
  return { result: calculate(parts, q) };
}
