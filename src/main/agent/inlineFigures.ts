import type { ChartSource, SlideSeries } from '../../shared/presentation';
import { chartValue } from '../../shared/slideSeries';
import { metricAtEnd } from './presentationFacts';
import type { WorkbookSheet } from '../export/spreadsheetWorkbook';

interface FigureColumn {
  metric: string;
  unit?: string;
  entries: string[];
}

export type FigureBrief = (FigureColumn | { records: string[] }) & {
  title?: string;
  includeActions?: boolean;
};

export const unitName =
  /^(?:%|万|亿|[千百十万亿]?(?:元|美元|欧元|港元|日元|人民币|人|人次|件|项|台|个|份|单|笔|次|套|台次|户|家|箱|张|辆|册|吨|公斤|千克|克|米|公里|平方米|小时|分钟|秒|升|度|千瓦时)|kg|km|GB|MB|ms|USD|CNY)$/u;

const chartWord = /(?:柱状|柱形|折线|曲线|饼状|饼)图|图表/u;
const deckWord = /pptx?|演示文稿|幻灯片|powerpoint/iu;
const numericList =
  /^([\p{L}\p{N} ·_-]{1,28}?)(?:\s*\(([^()]{1,10})\))?\s*(?::|分别为|分别是)\s*([^。!?？|]{3,1300})$/u;

function splitBrief(text: string) {
  // Preserve sentence boundaries: a second instruction after the figures must stay visible.
  const sentences = text.split(/[。\n]/u);
  if (sentences.length === 2 && chartWord.test(sentences[1])) {
    const data = numericList.exec(sentences[0].trim());
    if (data) return { command: sentences[1].trim(), data };
  }
  for (const separator of text.matchAll(/[。;,\n]/gu)) {
    const command = text.slice(0, separator.index).trim();
    if (!chartWord.test(command)) continue;
    const data = numericList.exec(text.slice(separator.index + 1).trim());
    if (data) return { command, data };
  }
  return;
}

/** A short comparison whose entire data set is explicit can use the same
 * editable chart and workbook as a pasted table. Leave compound requests,
 * estimates and mixed measures or comparison periods to the writer. */
function comparisonBrief(prompt: string) {
  const text = prompt
    .normalize('NFKC')
    .trim()
    .replace(/(?<=\d),(?=\d{3}(?:\D|$))/gu, '');
  const head =
    /^((?:请|麻烦)?(?:帮我|给我)?(?:制作|做|写|准备|生成)(?:一份|一个|一套)?\s*([234二两三四])\s*页的?\s*(?:可编辑的?)?([\p{L}\p{N} ·_-]{2,28}?)\s*(?:PPTX?|幻灯片|演示文稿|PowerPoint)(?:,?\s*(?:附|带|包含)(?:上)?(?:演讲者?|讲者)?备注)?)\s*[。:,\n]\s*(.+)$/isu.exec(
      text
    );
  if (!head) return;
  const [, command, count, topic, raw] = head;
  const title = topic.trim();
  if (
    /计划|预计|目标|排名|成因|原因|如何|解释|调研|趋势|同比|环比|预测|最新|总结|培训|教程|方案|建议|另|只|不要|总计|合计|汇总|图表|占比|计算|对策|要求|包含|加入|举例|风险|封面|讲清|汇率|执行|跟踪/u.test(
      title
    )
  )
    return;

  const rows = raw.replace(/[。!]+$/u, '').split(/\s*(?:[,;、。]|\r?\n)\s*/u);
  if (rows.length < 2 || rows.length > 6) return;
  const owners = new Set<string>();
  const entries: string[] = [];
  let metric = '';
  let unit = '';
  for (const row of rows) {
    const value =
      /^([\p{L}\p{N} _-]{3,24}?)(?:为|是|:|=)?\s*([+-]?(?:0|[1-9]\d{0,8})(?:\.\d{1,3})?)\s*([%\p{L}]{1,6})$/u.exec(
        row
      );
    if (!value || !unitName.test(value[3]) || (unit && value[3] !== unit)) return;
    const rawName = value[1].trim();
    const change = /(同比|环比)(增长|上涨|上升|增加|下降|下滑|减少|降低)$/u.exec(rawName);
    if (change && (value[3] !== '%' || /^[+-]/u.test(value[2]) || Number(value[2]) === 0)) return;
    const name = change ? rawName.slice(0, change.index).trim() : rawName;
    const measure = name.match(metricAtEnd)?.[0];
    if (!measure || (!title.includes(measure) && !(change && /复盘|汇报|对比|报告/u.test(title)))) return;
    const key = measure + (change ? change[1] + '增速' : '');
    if (metric && metric !== key) return;
    const sign = change && /下降|下滑|减少|降低/u.test(change[2]) ? '-' : '';
    const owner = name.slice(0, -measure.length).trim().replace(/的$/u, '');
    if (
      !owner ||
      owner.length > 12 ||
      owners.has(owner) ||
      /按|合计|总计|总和|小计|全部|包括|分别|均为|预计|目标|计划|实际|预测|估算|已|尚|未|增|减|降|升|同比|环比|至少|限|约|超过|发给|删除|提交|发送|上传|打开|另存|忽略|打印|^[-\d]+$/u.test(
        owner
      )
    )
      return;
    owners.add(owner);
    metric = key;
    unit = value[3];
    entries.push(owner + ' ' + sign + value[2] + unit);
  }
  const figures: FigureBrief = { title, metric, unit, entries, includeActions: /4|四/u.test(count) };
  return { command, chat: prompt, figures };
}

function subjectTitle(command: string) {
  const topic =
    /(?:制作|做成?|生成|准备|创建|写)\s*(?:一[份个套])?\s*([\p{L}\p{N} ·_-]{1,48}?)\s*(?:PPTX?|演示文稿|幻灯片|PowerPoint)/iu.exec(
      command
    )?.[1];
  return (
    topic
      ?.trim()
      .replace(/^(?:[\d一二两三四五六七八九十]+\s*页)?\s*的?\s*(?:可编辑的?)?\s*/u, '')
      .trim() || undefined
  );
}

const otherRequest =
  /发送|发给|提交|再做|另存|导出|上传|打开|删除|生成|另附|不要|忽略|并且|然后|大纲|提纲|预测|排序|筛选|[\r\n]\s*\n/u;
const unsupportedRequest =
  /另存|另做|导出|保留|[?？]|翻译|同比|环比|平均|中位数|预测|增速|增长率|目标值|排序|排名|筛选|每页|第\s*[\d一二三四五六七八九十]+\s*页|另.*(?:文档|图|表)|PDF|Word|Excel/iu;

const periodStart =
  /^(?:\d{4}年)?(?:第?[一二三四五六七八九十\d]{1,4}(?:季度|月|日|周|年)|Q[1-4])(?=[:\s\p{L}])/iu;
const timeLabel = /^(?:\d{4}年)?(?:第?[一二三四五六七八九十\d]+(?:季度|年|月|日|周)|Q[1-4]|\d{4}年?)$/iu;
const missingValue =
  /待定|待补|待核|待确认|缺失|未知|暂无|未提供|不详|未统计|未填写|未填|未报|未出|\bN\/?A\b/iu;

function dataPart(part: string) {
  return (
    !deckWord.test(part) &&
    !chartWord.test(part) &&
    !/\d+\s*页/u.test(part) &&
    (/[\d:]/u.test(part) || missingValue.test(part))
  );
}

/** Keep a leading or trailing data row when a comma is the only boundary
 * between it and a chart instruction. Preserve thousands separators. */
function separateCommand(clause: string) {
  if (!deckWord.test(clause) && !chartWord.test(clause)) return [clause];
  const parts = clause.split(/,(?!\d{3}(?:\D|$))/u);
  const values = parts.flatMap((part, i) => (dataPart(part) ? [i] : []));
  if (!values.length) return [clause];
  const first = values[0];
  const end = values[values.length - 1] + 1;
  return [parts.slice(0, first).join(','), parts.slice(first, end).join(','), parts.slice(end).join(',')];
}

/** Separate the whole block before parsing any values. A missing field in
 * one row must not promote the remaining rows to a complete data set. */
function repeatedRows(text: string) {
  const clauses = text
    .replace(/(?:^|[。;,\n])\s*数据(?:如下|为)?\s*:\s*/gu, '。')
    .replace(/(?<=PPT|图|演示文稿|幻灯片)\s*:\s*/giu, '。')
    .replace(/[,、]\s*(?=(?:\d{4}年)?(?:\d{1,2}月|Q[1-4])\s*\p{L})/giu, '。')
    .split(/[。;\n]+/u)
    .flatMap(separateCommand)
    .map((part) => part.trim())
    .filter(Boolean);
  if (clauses.length < 3) return;
  const rowIndices = clauses.flatMap((part, index) => (dataPart(part) ? [index] : []));
  if (rowIndices.length < 2) return;
  const start = rowIndices[0];
  const end = rowIndices[rowIndices.length - 1] + 1;
  const records = clauses.slice(start, end);
  const command = [...clauses.slice(0, start), ...clauses.slice(end)].join('。');
  if (
    !deckWord.test(command) ||
    /原因|讲清|举例|风险|调研|教程|培训|翻译|大纲|提纲|散点图|双轴/u.test(command) ||
    unsupportedRequest.test(command) ||
    records.some((row) => otherRequest.test(row) || deckWord.test(row) || chartWord.test(row)) ||
    !records.some((row) => /\d.*[,、].*\d/u.test(row) && labeledFields(row))
  )
    return;
  if (!chartWord.test(command) && !records.every((row) => labeledFields(row) || missingValue.test(row)))
    return;
  return { command, figures: { title: subjectTitle(command), records } };
}

/** Accept a complete label/value list in either order with respect to the chart request. */
export function inlineFigures(prompt: string) {
  if (prompt.length > 1800 || !deckWord.test(prompt)) return;
  const text = prompt
    .normalize('NFKC')
    .trim()
    .replace(/[。!]+$/u, '');
  const rows = repeatedRows(text);
  if (rows) return { ...rows, chat: prompt };
  if (!chartWord.test(prompt)) return comparisonBrief(prompt);
  const match = splitBrief(text);
  if (!match) return;
  const { command, data } = match;
  if (!/[0-9]/u.test(data[3]) || unsupportedRequest.test(command) || otherRequest.test(data[0])) return;
  const entries = data[3].replace(/(?<=\d),(?=\d{3}(?!\d))/gu, '').split(/\s*(?:[,;、]|\r?\n)\s*/u);
  if (entries.length < 2 || entries.length > 60) return;
  const metric = data[1]
    .trim()
    .replace(/^(?:各(?:区域|地区|区|渠道|产品|部门|门店|月)|每月|月度|季度|年度)(?:的)?(?=.{2})/u, '');
  const title = subjectTitle(command);
  const figures: FigureBrief = { title, metric, entries, unit: data[2]?.trim() };
  return { command, chat: prompt, figures };
}

export function chartReview(command: string, figures?: FigureBrief): ChartSource['review'] {
  const total =
    /合计|汇总值|求和|总计|总额|总量|总数|总人数|总金额|总收入|总销售额|总成本|总营收/u.test(command) ||
    Boolean(figures && 'metric' in figures && command.includes('总' + figures.metric));
  const requested = /总(人数|金额|收入|销售额|成本|营收)/u.exec(command)?.[1];
  const actions =
    figures?.includeActions === true ||
    /(?:行动|改进|优化|后续|下一步|提供|给出|附上|给)建议|行动计划|下一步行动|建议[。!\s]*$/u.test(command);
  return figures || total || actions ? { total, actions, requested } : undefined;
}

function figurePair(entry: string) {
  // Isolate the entire number before checking precision. A bad value must not shift digits into the label.
  const suffix = /([+-]?\d+(?:\.\d+)?)\s*([%\p{L}]{0,8})$/u.exec(entry);
  if (suffix) {
    const prefix = entry.slice(0, suffix.index);
    const label = prefix.replace(/(?:\s*[:=]|\s+为)?\s*$/u, '');
    if (
      /^[\p{L}\p{N} ·_-]{1,20}$/u.test(label) &&
      !/^[\d ]+$/u.test(entry) &&
      !/\d[eE]$/u.test(prefix) &&
      !/[+\-.]$/u.test(prefix) &&
      /^[+-]?(?:0|[1-9]\d{0,12})(?:\.\d{1,6})?$/u.test(suffix[1])
    ) {
      return { label, number: suffix[1].replace(/^\+/u, ''), unit: suffix[2] };
    }
  }
  throw Error('请为每一项提供明确的名称和数值，例如“甲组 12 件”。');
}
/** Use an explicit category delimiter, an unambiguous period or a known
 * trailing metric. Do not guess the split between two arbitrary nouns. */
function labeledFields(record: string) {
  const named = /^([\p{L}\p{N} ·_-]{1,20}?)\s*:\s*(.+)$/u.exec(record);
  if (named) return { label: named[1].trim(), body: named[2] };
  const period = periodStart.exec(record);
  if (period) return { label: period[0], body: record.slice(period[0].length).trim() };
  const spaced = /^([\p{L}\p{N}·_-]{1,20})\s+(?=\p{L})/u.exec(record);
  if (spaced) return { label: spaced[1], body: record.slice(spaced[0].length) };
  const head = /^[\p{L}·_]+/u.exec(record.split(missingValue)[0])?.[0]?.replace(/[为是]$/u, '');
  const metric = head?.match(metricAtEnd);
  if (head && metric?.index) return { label: head.slice(0, metric.index), body: record.slice(metric.index) };
}

function recordSheet(records: string[]): WorkbookSheet {
  if (records.length > 60) throw Error('请将数据限制在 60 组以内。');
  const columns = new Map<string, Map<string, string>>();
  const labels = new Set<string>();
  const headings = new Set<string>();
  let periodsAcross: boolean | undefined;
  for (const [index, record] of records.entries()) {
    const row = labeledFields(record);
    if (!row) throw Error('请在第 ' + (index + 1) + ' 组数据的名称后加冒号，再逐项列出指标和数值。');
    if (headings.has(row.label)) throw Error('「' + row.label + '」重复，请先区分这两组数据。');
    headings.add(row.label);
    for (const part of row.body.split(/、|,(?!\d{3}(?:\D|$))/u)) {
      const match =
        /^((?:\d{4}年)?\d{1,4}(?:季度|月|日|周|年)|Q[1-4](?=[:\s])|[\p{L}_][\p{L}_ ]{0,19}?)(?:\s*[:=为是])?\s*([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*([%\p{L}]{0,8})$/iu.exec(
          part.trim()
        );
      if (!match || /约|预计|至少|超过|不足|最多|同比|环比|增长|下降|大于|小于/u.test(match[1]))
        throw Error('请为「' + row.label + '」的每个指标提供一个明确数值和单位。');
      // A month can label a row or an individual value. Always align
      // by (metric, category), never by the order of the second row.
      const field = match[1].trim();
      periodsAcross ??= timeLabel.test(field);
      if (periodsAcross !== timeLabel.test(field) || (periodsAcross && timeLabel.test(row.label))) {
        throw Error('请勿混用按时间和按指标两种排列方式。');
      }
      const [metric, label] = periodsAcross ? [row.label, field] : [field, row.label];
      const column = columns.get(metric) ?? new Map<string, string>();
      if (column.has(label)) throw Error('「' + label + '」的「' + metric + '」重复，请只保留一个数值。');
      labels.add(label);
      column.set(label, match[2].replaceAll(',', '') + match[3]);
      columns.set(metric, column);
    }
  }
  const sheets = Array.from(columns, ([metric, column]) => {
    const entries = Array.from(labels, (label) => {
      const value = column.get(label);
      if (value === undefined) throw Error('「' + label + '」缺少「' + metric + '」，请补齐数据。');
      return label + ' ' + value;
    });
    return columnSheet({ metric, entries });
  });
  const [first, ...others] = sheets;
  return {
    name: '',
    rows: first.rows.map((row, index) => [...row, ...others.map((sheet) => sheet.rows[index][1])])
  };
}

/** Materialize a typed sheet without turning the user's text into Markdown or a formula. */
export function figureSheet(brief: FigureBrief): WorkbookSheet {
  return 'records' in brief ? recordSheet(brief.records) : columnSheet(brief);
}

function columnSheet(brief: FigureColumn): WorkbookSheet {
  const units = new Set<string>();
  const rows = brief.entries.map((entry) => {
    const { label, number, unit: explicit } = figurePair(entry);
    if (/^(?:总计|合计|总数|总额|总量|小计|总和|汇总|全部|总共|total|subtotal)$/iu.test(label))
      throw Error('请移除汇总项，只列出各分类，避免重复计入。');
    const unit = explicit || brief.unit || '';
    if ((unit && !unitName.test(unit)) || (brief.unit && brief.unit !== unit))
      throw Error('数值单位不明确或与标题不一致，请使用统一单位。');
    units.add(unit);
    return [label, number + (unit === '%' ? '%' : '')];
  });
  if (units.size !== 1) throw Error('数值单位不一致，请给每项标明同一单位，或统一写在指标名称后。');
  const [unit] = units;
  const time = rows.every(([label]) => timeLabel.test(label));
  const name = brief.metric + (unit && unit !== '%' ? '（' + unit + '）' : '');
  return { name: '', rows: [[time ? '时间' : '分类', name], ...rows] };
}

export class CalculationIssue extends Error {}

export function checkAdditiveMetric(metric: string, unit: string) {
  if (
    unit === '%' ||
    /率|占比|比例|均值|平均|中位|库存|余额|单价|净值|累计|指数|温度|得分|评分|时长|耗时/u.test(metric)
  )
    throw new CalculationIssue('百分比或非加总指标不能直接相加，请先核对单位与统计口径。');
}

/** Keep arithmetic in decimal units, rejecting hidden source precision before aggregating. */
export function figureAmounts(series: SlideSeries, add: boolean) {
  const { values, format } = series;
  const percent = format.endsWith('%');
  const unit = series.name.match(/[（(]([^（）()]+)[)）]$/u)?.[1] ?? '';
  const metric = series.name.replace(/[（(][^（）()]+[)）]$/u, '').trim();
  if (add) checkAdditiveMetric(metric, percent ? '%' : unit);

  const cells = values.map((v) => chartValue(v, format));
  const places = cells[0].split('.')[1]?.replace('%', '').length ?? 0;
  const fixed = cells.map((text) => BigInt(text.replace(/[.%¥￥$]/gu, '')));
  if (
    add &&
    fixed.some((amount, i) => {
      const value = Number(amount) / 10 ** places;
      return (
        Math.abs(value - values[i]) > Number.EPSILON * Math.max(Math.abs(value), Math.abs(values[i])) * 4
      );
    })
  )
    throw Error('原表数值与图表显示精度不一致，请先明确合计的小数位。');
  const quantity = (n: bigint) => {
    const digits = String(n < 0n ? -n : n).padStart(places + 1, '0');
    const decimal = places ? digits.slice(0, -places) + '.' + digits.slice(-places) : digits;
    return (n < 0n ? '-' : '') + decimal;
  };
  const currency = /[¥￥$]/u.exec(format)?.[0] ?? '';
  const sum = fixed.reduce((a, b) => a + b, 0n);
  return { metric, unit, percent, fixed, cells, quantity, currency, sum, places };
}

interface ReportPage {
  title: string;
  bullets: string[];
  notes: string;
  source: string;
}

/** Use the verified series at its displayed decimal precision. Never total rounded shares. */
export function figureReport(
  review: NonNullable<ChartSource['review']>,
  series: SlideSeries,
  chartPages: number,
  origin: string,
  count?: number
) {
  const { labels, values } = series;
  const { metric, unit, percent, fixed, cells, quantity, currency, sum } = figureAmounts(
    series,
    review.total
  );
  if (review.requested && !metric.includes(review.requested))
    throw Error('要求汇总的“' + review.requested + '”与数据中的“' + metric + '”不一致，请核对指标。');
  const high = values.indexOf(Math.max(...values));
  const low = values.indexOf(Math.min(...values));
  const tied = values[high] === values[low];
  const point = (i: number) => labels[i] + ' ' + cells[i] + unit;
  const total = review.total ? metric + '合计 ' + currency + quantity(sum) + unit : '';
  const share =
    review.total && sum > 0n && !fixed.some((n) => n < 0n)
      ? Number((fixed[high] * 1000n + sum / 2n) / sum) / 10
      : undefined;
  const contribution =
    share !== undefined && !tied
      ? labels[high] + '占合计的' + ((fixed[high] * 1000n) % sum ? '约 ' : ' ') + share + '%'
      : '';
  const spread = currency + quantity(fixed[high] - fixed[low]) + (percent ? ' 个百分点' : unit);
  const source = '来源：' + origin.slice(0, 40) + ' · ' + labels.length + ' 项' + metric + '数据';
  const comparison = tied
    ? '各项' + metric + '相同，均为 ' + cells[0] + unit
    : '最高值与最低值相差 ' + spread;
  const notes = [source, labels.map((_, i) => point(i)).join('、'), total, comparison, contribution]
    .filter(Boolean)
    .join('\n');
  const growth = percent && /(?:同比|环比)增速$/u.test(metric);
  const describe = (index: number) =>
    labels[index] +
    metric.slice(0, -2) +
    (values[index] < 0 ? '下降 ' : values[index] > 0 ? '增长 ' : '持平 ') +
    cells[index].replace(/^-/u, '');
  const before: ReportPage[] = [];
  const after: ReportPage[] = [];
  const extra =
    count === undefined
      ? Number(review.actions) + Number(review.total || review.actions)
      : count - 1 - chartPages;
  if (extra < Number(review.actions))
    throw Error(
      '封面、可编辑图表和所需内容至少需要 ' + (1 + chartPages + Number(review.actions)) + ' 页，请调整页数。'
    );
  const overview = extra > Number(review.actions);
  if (overview) {
    const bullets =
      growth && labels.length <= 4
        ? [...labels.map((_, index) => describe(index)), comparison]
        : tied
          ? [comparison, '共比较 ' + labels.length + ' 项，最高与最低值相同。']
          : [
              '最高为' + point(high),
              '最低为' + point(low),
              comparison,
              ...(contribution ? [contribution] : [])
            ];
    const opening = tied
      ? comparison + '。'
      : labels[high] + '的' + metric + '比' + labels[low] + '高 ' + spread + '。';
    before.push({ title: total || metric + '对比', bullets, notes: opening + '\n' + notes, source });
  }
  if (review.actions) {
    const highest = labels[high],
      lowest = labels[low];
    const sales = /销售额|营收|收入|成交额|回款/u.test(metric);
    const reference = metric.endsWith('同比增速') ? '去年同期' : '上一期';
    const bullets = growth
      ? [
          '补齐各项本期和' + reference + '的' + metric.slice(0, -4) + '，核对统计范围。',
          '用两期差额除以' + reference + '数值，复核增速。基数为零时单独说明。',
          '先比较基数和绝对变化量，再查明差异来自哪些细项。'
        ]
      : /预算/u.test(metric)
        ? [
            '先核对各项预算覆盖的期间和费用范围。',
            '按费用类别列出预算、已用金额和待支付金额。',
            '确认未结合同的付款安排后，再评估是否需要调配资金。'
          ]
        : tied
          ? [
              '核对各项统计范围与时间区间是否一致。',
              '按相同口径补充上一期数据，比较变化。',
              '先核对样本量，再决定是否调整投入。'
            ]
          : sales
            ? [
                '对照' + highest + '与' + lowest + '的订单明细，核对退单和跨期入账。',
                '拆分订单量与平均订单金额，判断哪项对差额影响更大。',
                '若差距集中在订单量，先比较有效线索和成交转化。'
              ]
            : percent
              ? [
                  '为' + highest + '和' + lowest + '补齐分子、分母和样本量。',
                  '按相同样本范围复算，检查差距是否仍为 ' + spread + '。',
                  '确认差异后，再按来源分组定位影响最大的环节。'
                ]
              : [
                  '核对' + highest + '和' + lowest + '的统计范围，排查漏记或重复。',
                  '按相同口径补充上期数据，判断差距是否持续。',
                  '优先检查变化最大的明细，再决定是否调整。'
                ];
    after.push({
      title: '下一步行动建议',
      bullets,
      notes:
        (!growth && /预算/u.test(metric)
          ? '请各负责人说明哪些款项已经承诺但还未支付。仅凭预算额度无法判断是否超支。'
          : '请大家确认还需要哪些记录才能解释数据。') +
        '\n' +
        notes,
      source
    });
  }
  const takeaway = tied ? comparison : labels[high] + '与' + labels[low] + '相差 ' + spread;
  const subtitle = !overview && total ? total : takeaway.length <= 36 ? takeaway : undefined;
  return { before, after, subtitle, total };
}
