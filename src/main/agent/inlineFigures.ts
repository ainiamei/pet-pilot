import type { ChartSource, SlideSeries } from '../../shared/presentation';
import { chartValue } from '../../shared/slideSeries';
import type { WorkbookSheet } from '../export/spreadsheetWorkbook';

export interface FigureBrief {
  title?: string;
  metric: string;
  unit?: string;
  entries: string[];
}

const unitName =
  /^(?:%|万|亿|[千百十万亿]?(?:元|美元|欧元|港元|日元|人民币|人|人次|件|台|个|份|单|笔|次|套|台次|户|家|箱|张|辆|册|吨|公斤|千克|克|米|公里|平方米|小时|分钟|秒|升|度|千瓦时)|kg|km|GB|MB|ms|USD|CNY)$/u;

const chartWord = /(?:柱状|柱形|折线|曲线|饼状|饼)图|图表/u;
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

/** Accept a complete label/value list in either order with respect to the chart request. */
export function inlineFigures(prompt: string) {
  if (
    prompt.length > 1800 ||
    !/(?:pptx?|演示文稿|幻灯片|powerpoint)/iu.test(prompt) ||
    !chartWord.test(prompt)
  )
    return;
  const text = prompt
    .normalize('NFKC')
    .trim()
    .replace(/[。!]+$/u, '');
  const match = splitBrief(text);
  if (!match) return;
  const { command, data } = match;
  if (
    !/[0-9]/u.test(data[3]) ||
    /另存|另做|导出|保留|[?？]|翻译|同比|环比|平均|中位数|预测|增速|增长率|目标值|排序|排名|筛选|每页|第\s*[\d一二三四五六七八九十]+\s*页|另.*(?:文档|图|表)|PDF|Word|Excel/iu.test(
      command
    ) ||
    /(?:发送|发给|提交|再做|另存|导出|上传|打开|删除|生成|另附|不要|忽略|并且|然后|[\r\n]\s*\n)/u.test(
      data[0]
    )
  )
    return;
  const entries = data[3].replace(/(?<=\d),(?=\d{3}(?!\d))/gu, '').split(/\s*(?:[,;、]|\r?\n)\s*/u);
  if (entries.length < 2 || entries.length > 60) return;
  const metric = data[1]
    .trim()
    .replace(/^(?:各(?:区域|地区|区|渠道|产品|部门|门店|月)|每月|月度|季度|年度)(?:的)?(?=.{2})/u, '');
  const topic =
    /(?:制作|做成?|生成|准备|创建|写)\s*(?:一[份个套])?\s*([\p{L}\p{N} ·_-]{1,48}?)\s*(?:PPTX?|演示文稿|幻灯片|PowerPoint)/iu.exec(
      command
    )?.[1];
  const title =
    topic
      ?.trim()
      .replace(/^(?:[\d一二两三四五六七八九十]+\s*页)?\s*的?\s*(?:可编辑的?)?\s*/u, '')
      .trim() || undefined;
  const figures: FigureBrief = { title, metric, entries, unit: data[2]?.trim() };
  return { command, chat: prompt, figures };
}

export function chartReview(command: string, figures?: FigureBrief): ChartSource['review'] {
  const total =
    /合计|汇总值|求和|总计|总额|总量|总数|总人数|总金额|总收入|总销售额|总成本|总营收/u.test(command) ||
    Boolean(figures && command.includes('总' + figures.metric));
  const requested = /总(人数|金额|收入|销售额|成本|营收)/u.exec(command)?.[1];
  const actions =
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
/** Materialize a typed two-column sheet without turning the user's text into Markdown or a formula. */
export function figureSheet(brief: FigureBrief): WorkbookSheet {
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
  const time = rows.every(([label]) =>
    /^(?:\d{4}年)?(?:第?[一二三四五六七八九十\d]+(?:季度|年|月|日|周)|Q[1-4]|\d{4}年?)$/iu.test(label)
  );
  const name = brief.metric + (unit && unit !== '%' ? '（' + unit + '）' : '');
  return { name: '', rows: [[time ? '时间' : '分类', name], ...rows] };
}

/** Keep arithmetic in decimal units, rejecting hidden source precision before aggregating. */
export function figureAmounts(series: SlideSeries, add: boolean) {
  const { values, format } = series;
  const percent = format.endsWith('%');
  const unit = series.name.match(/[（(]([^（）()]+)[)）]$/u)?.[1] ?? '';
  const metric = series.name.replace(/[（(][^（）()]+[)）]$/u, '').trim();
  if (
    add &&
    (percent ||
      unit === '%' ||
      /率|占比|比例|均值|平均|中位|库存|余额|单价|净值|累计|指数|温度|得分|评分|时长|耗时/u.test(metric))
  )
    throw Error('百分比或非加总指标不能直接相加，请先核对单位与统计口径。');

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
    const bullets = tied
      ? [comparison, '共比较 ' + labels.length + ' 项，最高与最低值相同。']
      : ['最高为' + point(high), '最低为' + point(low), comparison, ...(contribution ? [contribution] : [])];
    before.push({ title: total || metric + '对比', bullets, notes, source });
  }
  if (review.actions) {
    const highest = labels[high],
      lowest = labels[low];
    const sales = /销售额|营收|收入|成交额|回款/u.test(metric);
    const bullets = tied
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
      notes: notes + '\n这些是待验证的建议，现有数据不能证明差异原因。',
      source
    });
  }
  const takeaway = tied ? comparison : labels[high] + '与' + labels[low] + '相差 ' + spread;
  const subtitle = !overview && total ? total : takeaway.length <= 36 ? takeaway : undefined;
  return { before, after, subtitle, total };
}
