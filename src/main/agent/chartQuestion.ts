import path from 'node:path';

import type { ChartEvidence, ChartSource, SlideDeck, SlideSeries } from '../../shared/presentation';
import type { AgentSession } from '../../shared/types';
import { readPresentation } from '../office/officeFile';
import { presentationSnapshot } from '../office/presentationFiles';
import { chartField, chartHint } from './chartCorrections';
import { chartDelivery } from './chartFollowUp';
import { figureAmounts } from './inlineFigures';
import { calculateSeries, formulaText } from './metricReview';

interface Question {
  target: string;
  kind: 'value' | 'overall' | 'sum' | 'high' | 'low' | 'difference';
  other?: string;
  focus?: ChartEvidence;
  explain: boolean;
}

const clean = (s: string) => s.normalize('NFKC').replace(/[\s「」“”"]/gu, '');
const direct =
  /^(?:这份|这个|刚才的|刚生成的|上面这份)?(?:PPTX?|演示文稿|图表|幻灯片)(?:中|里|上)?的?[,、]?/iu;

// Require an entire read-only question and a field of this specific delivery.
// Hints route the request. Only verified chart cells supply the answer.
function parseQuestion(prompt: string, hints: string[], focus?: ChartEvidence): Question | undefined {
  if (
    !prompt ||
    prompt.length > 180 ||
    /[\r\n/\\]|如果|假如|假设|修改|改成|改为|发给|发送|提交|导出|查找|预测|新建|上传|删除|另存/u.test(prompt)
  )
    return;
  const text = clean(prompt).replace(/^(?:请问|请告诉我|告诉我|帮我看看|帮我算一下)[,]?/u, '');
  const explicit = direct.test(text);
  const question = text
    .replace(direct, '')
    .replace(/^那(?:么)?/u, '')
    .replace(/[?。!]+$/u, '');
  const explain = /(?:怎么|如何)(?:算|计算|得出)/u.test(question);
  const body = question
    .replace(/[,?]?(?:是)?(?:怎么|如何)(?:算|计算|得出)(?:出来|出|来)?的?$/u, '')
    .replace(/(?:是多少|有多少|为多少|多少|呢)$/u, '');
  if (
    !body ||
    /[,;。?！!]/u.test(body) ||
    (body === question && !text.endsWith('?') && !/哪(?:个|条|一)/u.test(body))
  )
    return;
  const known = new Set(hints);
  const has = (value: string) => known.has(chartHint(value));
  let target = body;
  let kind: Question['kind'] = 'value';
  let other: string | undefined;
  const ranking =
    /^(?:(?:哪(?:个|一)?(?:月|季度|年|项|天|个类别))的?)?(.+?)(?:是|的)?(最高|最低|最大|最小)(?:的是|是|的)?(?:哪(?:个|一)?(?:月|季度|年|项|天|个类别))?$/u.exec(
      body
    );
  const difference = /^(.+?)比(.+?)(?:高|低|多|少|相差)$/u.exec(body);
  if (ranking) {
    target = ranking[1];
    kind = /高|大/u.test(ranking[2]) ? 'high' : 'low';
  } else if (difference) {
    [, target, other] = difference;
    kind = 'difference';
  } else if (!has(body)) {
    if (/^(?:整体|总体)/u.test(body)) {
      kind = 'overall';
      target = body.slice(2);
    } else if (/合计$|总计$|总和$|^(?:合计|总计|总)/u.test(body)) {
      kind = 'sum';
      target = body.replace(/合计$|总计$|总和$|^(?:合计|总计|总)/u, '');
    }
  }
  if (
    focus?.metric &&
    ((!target && kind === 'overall') || (kind === 'value' && has(target) && /呢[?。!]*$/u.test(text)))
  )
    return { kind, target, focus, explain };
  if (!target || (other && !has(other))) return;
  for (let i = 1; i <= target.length; i++) {
    if (!has(target.slice(-i))) continue;
    const label = target.slice(0, -i).replace(/的$/u, '');
    if (!label || has(label) || explicit || /^\d{1,4}(?:年|月|季度|日)$/u.test(label))
      return { kind, target, explain, other };
  }
}

interface Metric {
  series: SlideSeries;
  pages: number[];
}

// A native chart can span multiple physical slides. Reconstruct in presentation
// order and retain the exact page for every row.
function chartMetrics(deck: SlideDeck) {
  const metrics = new Map<string, Metric>();
  for (const [i, { chart }] of deck.slides.entries()) {
    if (!chart) continue;
    const { kind, name, format, labels, values } = chart;
    const metric = metrics.get(name) ?? { series: { kind, name, format, labels: [], values: [] }, pages: [] };
    if (metric.series.format !== format || metric.series.kind !== kind || labels.length !== values.length)
      throw Error('图表单位或分类不一致，无法核对。');
    metric.series.labels.push(...labels);
    metric.series.values.push(...values);
    metric.pages.push(...labels.map(() => i + 1));
    metrics.set(name, metric);
  }
  if (!metrics.size) throw Error('未找到可核对的原生图表。');
  return [...metrics.values()];
}

function selectMetric(metrics: Metric[], q: Question) {
  if (q.focus) {
    const matches = metrics.flatMap((metric) => {
      const { full, base } = chartField(metric.series.name);
      const candidates: { metric: Metric; label: string }[] = [];
      if (
        q.focus?.metric === chartHint(full) &&
        (!q.target || metric.series.labels.some((v) => clean(v) === q.target))
      )
        candidates.push({ metric, label: q.target });
      if (q.target === full || q.target === base) {
        const labels = metric.series.labels.filter((s) => chartHint(clean(s)) === q.focus?.category);
        if (labels.length === 1) candidates.push({ metric, label: clean(labels[0]) });
      }
      return candidates;
    });
    if (matches.length !== 1) throw Error('请写明要查看的分类和指标，避免混淆。');
    return matches[0];
  }
  const candidates = metrics.flatMap((metric) => {
    const { full, base } = chartField(metric.series.name);
    const name = [full, base].find((key) => q.target.endsWith(key));
    if (!name) return [];
    const label = q.target.slice(0, -name.length).replace(/的$/u, '');
    return [{ metric, label }];
  });
  const exact = candidates.filter(
    ({ metric, label }) => !label || metric.series.labels.some((item) => clean(item) === label)
  );
  const valid = exact.length ? exact : candidates;
  if (valid.length !== 1) throw Error('当前图表没有唯一匹配的指标，请写明分类和完整指标名。');
  return valid[0];
}

function row(metric: Metric, label: string) {
  const rows = metric.series.labels.flatMap((value, i) => (clean(value) === label ? [i] : []));
  if (rows.length !== 1) throw Error('当前图表范围内没有唯一匹配的「' + label + '」，请核对分类和时间范围。');
  return rows[0];
}

function display(metric: Metric, index: number) {
  const { cells, unit, percent } = figureAmounts(metric.series, false);
  return cells[index] + (percent && unit === '%' ? '' : unit);
}

function total(metric: Metric) {
  const { currency, sum, quantity, unit } = figureAmounts(metric.series, true);
  return currency + quantity(sum) + unit;
}

// Replay just the formula chain behind the requested value. The saved formula
// must reproduce the actual series before it can be cited as an explanation.
function explainValue(
  metrics: Metric[],
  source: ChartSource,
  metric: Metric,
  index: number | undefined,
  pages: Set<number>
) {
  const steps: string[] = [];
  const stack = new Set<Metric>();
  const memo = new Map<Metric, string>();
  const evaluate = (item: Metric): string => {
    const prior = memo.get(item);
    if (prior) return prior;
    if (stack.has(item)) throw Error('指标公式存在循环引用。');
    stack.add(item);
    if (index === undefined) for (const page of item.pages) pages.add(page);
    else pages.add(item.pages[index]);
    const { metric: name } = figureAmounts(item.series, false);
    const rule = source.review?.calculations?.find((r) => clean(r.name) === clean(name));
    let result: string;
    if (rule) {
      const find = (key: string) => {
        const found = metrics.filter((m) => chartField(m.series.name).base === clean(key));
        if (found.length !== 1) throw Error('无法唯一核对公式中的「' + key + '」。');
        return found[0];
      };
      const a = find(rule.left),
        b = find(rule.right);
      const { series, overall } = calculateSeries(rule, a.series, b.series);
      if (
        series.format !== item.series.format ||
        series.name !== item.series.name ||
        series.labels.length !== item.series.labels.length ||
        series.labels.some(
          (label, i) => label !== item.series.labels[i] || series.values[i] !== item.series.values[i]
        )
      )
        throw Error('公式重算结果与图表不符，请重新核对数据。');
      const left = evaluate(a),
        right = evaluate(b);
      result = index === undefined ? (overall ?? total(item)) : display(item, index);
      steps.push(
        formulaText(rule) + ' = ' + left + ' ' + rule.operator + ' ' + right + ' = ' + result + '。'
      );
    } else result = index === undefined ? total(item) : display(item, index);
    stack.delete(item);
    memo.set(item, result);
    return result;
  };
  const result = evaluate(metric);
  return { result, steps };
}

function resolveQuestion(metrics: Metric[], source: ChartSource, q: Question, evidence: ChartEvidence) {
  const { metric, label } = selectMetric(metrics, q);
  const { series, pages } = metric;
  const { metric: name, percent, unit, quantity, currency, fixed } = figureAmounts(series, false);
  evidence.metric = chartHint(chartField(series.name).full);
  const refs = new Set<number>();
  if (q.kind === 'high' || q.kind === 'low') {
    if (label) throw Error('请指定一个完整的指标来比较各项数据。');
    const extreme = q.kind === 'high' ? Math.max(...series.values) : Math.min(...series.values);
    const winners = series.labels.filter((_, i) => series.values[i] === extreme);
    evidence.pages = [...new Set(pages)];
    return (
      winners.join('、') +
      '的' +
      name +
      (q.kind === 'high' ? '最高' : '最低') +
      '，为 ' +
      display(metric, series.values.indexOf(extreme)) +
      '。'
    );
  }
  if (q.kind === 'difference' && q.other) {
    const i = row(metric, label),
      j = row(metric, q.other);
    const delta = fixed[i] - fixed[j];
    evidence.pages = [...new Set([pages[i], pages[j]])];
    const distance =
      currency + quantity(delta < 0n ? -delta : delta) + (percent || unit === '%' ? ' 个百分点' : unit);
    const comparison = delta === 0n ? '相同' : (delta > 0n ? '高 ' : '低 ') + distance;
    return (
      series.labels[i] +
      '的' +
      name +
      '是 ' +
      display(metric, i) +
      '，比' +
      series.labels[j] +
      '（' +
      display(metric, j) +
      '）' +
      comparison +
      '。'
    );
  }
  if (label && q.kind !== 'value') throw Error('请指定要汇总的完整指标名。');
  if (!label && q.kind === 'value' && series.values.length > 1) {
    evidence.pages = [...new Set(pages)];
    if (series.values.length > 12) throw Error('当前图表包含多项数据，请指定分类或询问合计。');
    return name + '分别为' + series.labels.map((s, i) => s + ' ' + display(metric, i)).join('、') + '。';
  }
  if (q.kind === 'sum') total(metric);
  const index = q.kind === 'value' ? (label ? row(metric, label) : 0) : undefined;
  const { result, steps } = explainValue(metrics, source, metric, index, refs);
  evidence.pages = [...refs];
  if (index !== undefined) evidence.category = chartHint(clean(series.labels[index]));
  const field =
    index === undefined ? (percent ? '整体' + name : name + '合计') : series.labels[index] + '的' + name;
  const lines = [field + '是 **' + result + '**。'];
  if (steps.length) {
    if (index === undefined && percent) lines.push('按当前范围内的分子合计和分母合计计算。');
    lines.push(...steps);
  } else if (q.explain)
    lines.push(
      index === undefined ? '按当前图表中所有分类的数值相加。' : '该数值取自原图表，未记录可核对的计算公式。'
    );
  return lines.join('\n\n');
}

/** Read a fixed snapshot only. No model call, export, or new artifact. */
export function chartQuestion(session: AgentSession, prompt: string) {
  const delivery = chartDelivery(session);
  if (!delivery) return;
  const { last, deck, prior, focus } = delivery;
  const digest = deck.version.digest;
  if (!digest || !prior.fieldHints) return;
  const question = parseQuestion(prompt, prior.fieldHints, focus);
  if (!question) return;
  return async () => {
    const copy = await readPresentation(deck.file, presentationSnapshot(session, deck));
    const metrics = chartMetrics(copy);
    const evidence: ChartEvidence = { messageId: last.id, digest, pages: [] };
    let content: string;
    try {
      content = resolveQuestion(metrics, prior, question, evidence);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      content = error.message;
    }
    if (evidence.pages.length)
      content += '\n\n依据《' + path.basename(deck.file) + '》第 ' + evidence.pages.join('、') + ' 页。';
    return { content, evidence };
  };
}
