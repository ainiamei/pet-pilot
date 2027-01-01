import type { ChartReview, MetricCalculation, SlideSeries } from '../../shared/presentation';
import { chartValue } from '../../shared/slideSeries';
import { chartReview, figureAmounts, type FigureBrief } from './inlineFigures';

const expression =
  /^(?:其中|公式[: ]|计算|按下式计算)?\s*([\p{L}_][\p{L}\p{N}_]{0,19})\s*(?:=|等于)\s*([\p{L}_][\p{L}\p{N}_]{0,39}?)\s*([-−+÷/]|加上|减去|除以)\s*([\p{L}_][\p{L}\p{N}_]{0,39})$/u;
const list = /^(?:分别|逐项|各自)?(?:汇总|合计|计算合计)\s*([\p{L}\p{N}_、]{1,128})$/u;
const control =
  /不[要能]|只要|需要|否则|如果|禁止|忽略|上传|提交|发给|发送|删除|保留|打开|写入|生成|另存|导出|联网|排序|筛选|预测|执行|[?？]/u;

/** Only complete, separate clauses in the request can declare arithmetic. Never parse table cells as code. */
export function reviewIntent(
  input: string,
  figures?: FigureBrief
): { command: string; review?: ChartReview } {
  const calculations: MetricCalculation[] = [];
  const totals: string[] = [];
  const overall: string[] = [];
  let invalidCalculation = false;
  let all = false;
  const command = input
    .split(/([,;。\n])/u)
    .map((part) => {
      const term = part.trim();
      if (control.test(term)) return part;
      // Normalize spoken forms only within a whole arithmetic clause.
      const clause = term.replace(
        /^用(.{1,40}?)(加上|减去|除以)(.{1,40}?)(?:得到|算出|计算)(.{1,20})$/u,
        '$4=$1$2$3'
      );
      const match = expression.exec(clause);
      if (match) {
        const [, name, left, symbol, right] = match;
        const operator =
          symbol === '+' || symbol === '加上' ? '+' : ['-', '−', '减去'].includes(symbol) ? '-' : '÷';
        calculations.push({ name, left, right, operator });
        return ' ';
      }
      if (/=|等于|除以|减去|加上/u.test(term)) invalidCalculation = true;
      const sum = list.exec(term);
      if (sum && !/PPT|演示文稿|幻灯片|图表|图$|页|建议|报告|资料|附件/iu.test(sum[1])) {
        if (/^(?:各项|各|每项|全部|所有)?(?:指标|数据|数值列)$/u.test(sum[1])) all = true;
        else totals.push(...sum[1].split(/、|以及|和|及|与/u));
        return ' ';
      }
      const ratio = /^(?:计算|列出|展示|给出|分析)?整体([\p{L}\p{N}_]{1,20}(?:率|占比|比例))$/u.exec(term);
      if (ratio) {
        overall.push(ratio[1]);
        return ' ';
      }
      return part;
    })
    .join('');
  const basic = chartReview(command, figures);
  if (!calculations.length && !totals.length && !overall.length && !invalidCalculation && !all)
    return { command, review: basic };
  return {
    command,
    review: {
      ...basic,
      actions: basic?.actions ?? false,
      total: Boolean(basic?.total || totals.length || all),
      calculations: calculations.length ? calculations : undefined,
      totals: totals.length ? totals : undefined,
      overall: overall.length ? overall : undefined,
      invalidCalculation
    }
  };
}

interface Derivation {
  formula: MetricCalculation;
  columns: string[];
  overall?: string;
}

export interface ChartMetric {
  source: string;
  column: string;
  category: string;
  firstRow: number;
  series: SlideSeries;
  time: boolean;
  recalculated: boolean[];
  derived?: Derivation;
}

function nameOf(metric: ChartMetric) {
  return metric.series.name
    .replace(/[（(][^（）()]+[)）]$/u, '')
    .trim()
    .normalize('NFKC');
}

export function formulaText(formula: MetricCalculation) {
  return formula.name + ' = ' + formula.left + ' ' + formula.operator + ' ' + formula.right;
}

function columns(metric: ChartMetric) {
  return metric.derived?.columns ?? [metric.column];
}

function named(metrics: ChartMetric[], name: string) {
  const matches = metrics.filter((m) => nameOf(m) === name);
  if (matches.length !== 1) throw Error('指标「' + name + '」没有唯一匹配的列，请核对表头和引用。');
  return matches[0];
}

function aggregatePercent(n: bigint, d: bigint, denominator: string) {
  if (!d) throw Error('「合计」的' + denominator + '为零，无法计算整体比率。');
  const absolute = (v: bigint) => (v < 0n ? -v : v);
  const hundredths = (absolute(n) * 10000n + absolute(d) / 2n) / absolute(d);
  const sign = hundredths !== 0n && n < 0n !== d < 0n ? '-' : '';
  return sign + String(hundredths / 100n) + '.' + String(hundredths % 100n).padStart(2, '0') + '%';
}

export function calculateSeries(formula: MetricCalculation, left: SlideSeries, right: SlideSeries) {
  const { name, operator } = formula;
  if (left === right) throw Error('「' + name + '」的两个引用相同，请核对公式。');
  if (left.labels.length !== right.labels.length || left.labels.some((label, i) => label !== right.labels[i]))
    throw Error('公式两侧的分类不一致。');
  const a = figureAmounts(left, true);
  const b = figureAmounts(right, true);
  if (a.unit !== b.unit || a.currency !== b.currency || a.percent || b.percent || a.unit === '%')
    throw Error('「' + name + '」的单位不一致或包含百分比，请核实计算口径。');

  const ratio = operator === '÷';
  if (ratio !== /(?:率|占比|比例)$/u.test(name))
    throw Error('请用同单位列相除计算比率，用加减计算数量或金额。');
  const places = Math.max(a.places, b.places);
  const scaled = (values: typeof a) => values.fixed.map((v) => v * 10n ** BigInt(places - values.places));
  const x = scaled(a),
    y = scaled(b);
  const { labels, kind } = left;
  const format = ratio ? '0.00%' : (a.places >= b.places ? left : right).format;
  const divide = (n: bigint, d: bigint, label: string) => {
    if (!d) throw Error('「' + label + '」的' + formula.right + '为零，无法计算' + name + '。');
    return Number(n) / Number(d);
  };
  const values = x.map((value, i) => {
    if (ratio) return divide(value, y[i], labels[i]);
    const result = operator === '+' ? value + y[i] : value - y[i];
    if (!Number.isSafeInteger(Number(result))) throw Error('计算结果超出可靠精度，请调整计量单位。');
    return Number(result) / 10 ** places;
  });
  if (values.some((v) => !Number.isFinite(v) || Math.abs(v) > 1e12 || chartValue(v, format).length > 15))
    throw Error('计算结果超出图表精度，请调整单位。');
  if (kind === 'pie' && (ratio || values.some((v) => v < 0) || !values.some((v) => v > 0)))
    throw Error('比率、负数或全零数据不适合绘制饼图，请用柱状图。');
  const sum = (values: bigint[]) => values.reduce((a, b) => a + b, 0n);
  // Round the final fraction once, including exact half-centesimal percentage ties.
  const overall = ratio ? aggregatePercent(sum(x), sum(y), formula.right) : undefined;
  const series: SlideSeries = {
    kind,
    name: name + (!ratio && a.unit ? '（' + a.unit + '）' : ''),
    format,
    labels,
    values
  };
  return { series, overall };
}

function calculate(formula: MetricCalculation, left: ChartMetric, right: ChartMetric): ChartMetric {
  const { series, overall } = calculateSeries(formula, left.series, right.series);
  return {
    source: left.source,
    firstRow: left.firstRow,
    category: left.category,
    column: '',
    time: left.time,
    series,
    recalculated: series.labels.map(() => false),
    derived: { formula, columns: [...new Set([...columns(left), ...columns(right)])], overall }
  };
}

/** Resolve dependencies against one selected table, after applying the row window. */
export function calculatedMetrics(input: ChartMetric[], review: ChartReview): ChartMetric[] {
  if (review.invalidCalculation) throw Error('请将每个公式单独列出，每次使用两列做加、减或比率运算。');
  const definitions = review.calculations ?? [];
  const metrics = [...input];
  if (definitions.length > 12) throw Error('请将单次新增的计算指标控制在 12 个以内。');
  const pending = new Map<string, MetricCalculation>();
  for (const calculation of definitions) {
    if (pending.has(calculation.name) || metrics.some((m) => nameOf(m) === calculation.name))
      throw Error('指标「' + calculation.name + '」与已有列或公式重复，请区分名称。');
    pending.set(calculation.name, calculation);
  }
  const resolving = new Set<string>();
  const resolve = (name: string): ChartMetric => {
    if (resolving.has(name)) throw Error('「' + name + '」存在循环引用，请检查公式。');
    const formula = pending.get(name);
    if (!formula) return named(metrics, name);
    pending.delete(name);
    resolving.add(name);
    const result = calculate(formula, resolve(formula.left), resolve(formula.right));
    resolving.delete(name);
    metrics.push(result);
    return result;
  };
  const computed = definitions.map(({ name }) => resolve(name));
  for (const name of review.totals ?? []) named(metrics, name);
  for (const name of review.overall ?? [])
    if (!named(metrics, name).derived?.overall)
      throw Error('请提供「' + name + '」的分子和分母公式，避免对各行比率直接取平均。');
  return [...input, ...computed];
}

function actionsFor(metrics: ChartMetric[]) {
  const focus =
    metrics.find((m) => m.derived?.formula.operator === '-') ?? metrics.find((m) => m.derived) ?? metrics[0];
  const { labels, values } = focus.series;
  const { cells, unit, metric } = figureAmounts(focus.series, false);
  const low = values.indexOf(Math.min(...values));
  const high = values.indexOf(Math.max(...values));
  const point = (index: number) => labels[index] + '的' + metric + '为 ' + cells[index] + unit;
  const rule = focus.derived?.formula;
  const bullets = [point(low) + '，' + (low === high ? '各项数值相同。' : '在本次比较中最低。')];
  if (rule) {
    const detail = (name: string) => {
      const source = figureAmounts(named(metrics, name).series, false);
      return name + ' ' + source.cells[low] + source.unit;
    };
    bullets.push('核对' + labels[low] + '的' + detail(rule.left) + '和' + detail(rule.right) + '。');
  } else bullets.push('核对' + labels[low] + '各项数据的统计范围，排查漏记或重复。');
  bullets.push(
    low === high
      ? '按同一口径补充上期明细，再判断差异。'
      : '对照' + labels[high] + '与' + labels[low] + '的明细，逐项查找差异来源。'
  );
  return bullets;
}

export function multiReport(metrics: ChartMetric[], review: ChartReview, chartPages: number, count?: number) {
  if (review.requested && !metrics.some((m) => nameOf(m) === review.requested))
    throw Error('请核对要求汇总的指标「' + review.requested + '」。');
  const totals: string[] = [];
  const notes: string[] = [];
  const lines = metrics.map((m) => {
    const { series, derived } = m;
    const name = nameOf(m);
    const formula = derived?.formula;
    if (formula) notes.push(formulaText(formula));
    if (derived?.overall) {
      if (review.totals?.includes(name)) throw Error('比率不能直接相加，请使用整体' + name + '。');
      const line = '整体' + name + ' ' + derived.overall;
      notes.push(line + '（按分子合计除以分母合计）');
      totals.push(line);
      return line;
    }
    const sum =
      review.total &&
      ((!review.totals && !review.requested) ||
        review.totals?.includes(name) === true ||
        name === review.requested);
    const { unit, currency, cells, quantity, sum: amount } = figureAmounts(series, sum);
    if (sum) {
      const line = name + '合计 ' + currency + quantity(amount) + unit;
      totals.push(line);
      return line;
    }
    const high = series.values.indexOf(Math.max(...series.values));
    return name + '最高为 ' + series.labels[high] + ' ' + cells[high] + unit;
  });
  const source =
    '来源：' + metrics[0].source.slice(0, 38) + ' · ' + metrics[0].series.labels.length + ' 项数据';
  const subtotal = totals.join('，');
  const after = review.actions
    ? [
        {
          title: '下一步行动建议',
          bullets: actionsFor(metrics),
          notes: notes.concat('请根据原始明细核查原因。').join('\n'),
          source
        }
      ]
    : [];
  const overviewPages = Math.ceil(lines.length / 5);
  const available = count === undefined ? overviewPages : count - chartPages - after.length - 1;
  const overview = Boolean(review.total || review.overall?.length || available > 0);
  if (available < (overview ? overviewPages : 0))
    throw Error(
      '完整展示指标和分析至少需要 ' +
        (chartPages + after.length + 1 + (overview ? overviewPages : 0)) +
        ' 页，请调整页数。'
    );
  const before = [];
  if (overview)
    for (let i = 0; i < overviewPages; i++) {
      const slice = lines.slice(
        Math.floor((lines.length * i) / overviewPages),
        Math.floor((lines.length * (i + 1)) / overviewPages)
      );
      before.push({
        title: '指标概览' + (overviewPages > 1 ? '（' + (i + 1) + '/' + overviewPages + '）' : ''),
        bullets: slice,
        notes: [source, ...notes, ...slice].join('\n'),
        source
      });
    }
  return { before, after, total: subtotal, subtitle: totals.at(-1) };
}
