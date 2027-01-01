import path from 'node:path';

import type { ChartEvidence, ChartSource, SlideDeck, SlideSeries } from '../../shared/presentation';
import type { AgentSession, ChatMessage } from '../../shared/types';
import { readPresentation } from '../office/officeFile';
import { attachedPresentation, presentationSnapshot } from '../office/presentationFiles';
import { chartField, chartHint, chartFields } from './chartCorrections';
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
function parseQuestion(
  prompt: string,
  hints: string[] | undefined,
  focus?: ChartEvidence
): Question | undefined {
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
  if (!hints && body === question && !/哪(?:个|条|一)/u.test(body)) return;
  const known = new Set(hints);
  const has = (value: string) => known.has(chartHint(value));
  let target = body;
  let kind: Question['kind'] = 'value';
  let other: string | undefined;
  const ranking =
    /^(?:(?:哪(?:个|一)?(?:月|季度|年|项|天|地区|区域|类别|部门|产品|渠道|城市))的?)?(.+?)(?:是|的)?(最高|最低|最大|最小)(?:的是|是|的)?(?:哪(?:个|一)?(?:月|季度|年|项|天|地区|区域|类别|部门|产品|渠道|城市))?$/u.exec(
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
  if (!target) return;
  if (!hints) return { kind, target, explain, other };
  if (other && !has(other)) return;
  for (let i = 1; i <= target.length; i++) {
    if (!has(target.slice(-i))) continue;
    const label = target.slice(0, -i).replace(/的$/u, '');
    if (!label || has(label) || explicit || /^\d{1,4}(?:年|月|季度|日)$/u.test(label))
      return { kind, target, explain, other };
  }
}

interface Metric {
  position?: { chart: number; series: number };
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
  if (valid.length > 1) {
    const pages = [...new Set(valid.flatMap(({ metric }) => metric.pages))];
    if (pages.length > 1) throw new PageChoice(pages);
  }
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
  source: Pick<ChartSource, 'review'>,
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

function resolveQuestion(
  metrics: Metric[],
  source: Pick<ChartSource, 'review'>,
  q: Question,
  evidence: ChartEvidence
) {
  const { metric, label } = selectMetric(metrics, q);
  const { series, pages } = metric;
  const { metric: name, percent, unit, quantity, currency, fixed } = figureAmounts(series, false);
  evidence.metric = chartHint(chartField(series.name).full);
  const mark = (rows: number[]) => {
    if (evidence.attachment && metric.position) evidence.attachment.match = { ...metric.position, rows };
  };
  const refs = new Set<number>();
  // Third-party charts often include a total bar alongside their detail rows.
  const aggregates = series.labels.flatMap((text, i) =>
    /^(?:合计|总计|小计|total|subtotal|grandtotal)$/iu.test(clean(text)) ? [i] : []
  );
  if (aggregates.length && !label && (q.kind === 'sum' || q.kind === 'overall')) {
    if (
      aggregates.length !== 1 ||
      series.values.length < 2 ||
      /小计|subtotal/iu.test(series.labels[aggregates[0]])
    )
      throw Error('图表含分组合计，请指定明细范围后再汇总。');
    const { sum } = figureAmounts(series, true);
    const index = aggregates[0];
    if (sum !== fixed[index] * 2n) throw Error('图表中的合计与明细之和不一致，请核对原表。');
    mark([index]);
    evidence.pages = [...new Set(pages)];
    return name + '合计是 **' + display(metric, index) + '**，已用明细复算。';
  }
  if (q.kind === 'high' || q.kind === 'low') {
    if (label) throw Error('请指定一个完整的指标来比较各项数据。');
    const details = series.values.flatMap((_, i) => (aggregates.includes(i) ? [] : [i]));
    if (!details.length) throw Error('未找到可以比较的分类明细。');
    const values = details.map((i) => series.values[i]);
    const extreme = q.kind === 'high' ? Math.max(...values) : Math.min(...values);
    const ranked = details.filter((i) => series.values[i] === extreme);
    mark(ranked);
    const winners = ranked.map((i) => series.labels[i]);
    evidence.pages = [...new Set(pages)];
    return (
      winners.join('、') +
      '的' +
      name +
      (q.kind === 'high' ? '最高' : '最低') +
      '，为 ' +
      display(metric, ranked[0]) +
      '。'
    );
  }
  if (q.kind === 'difference' && q.other) {
    const i = row(metric, label),
      j = row(metric, q.other);
    mark([i, j]);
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
  mark(index === undefined ? series.values.map((_, i) => i) : [index]);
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

class PageChoice extends Error {
  constructor(readonly pages: number[]) {
    super('第 ' + pages.join('、') + ' 页都有这个指标。请回复页码，避免混用不同图表。');
  }
}

function finishAnswer(
  file: string,
  metrics: Metric[],
  source: Pick<ChartSource, 'review'>,
  question: Question,
  evidence: ChartEvidence,
  requestId?: string
) {
  let content: string;
  try {
    content = resolveQuestion(metrics, source, question, evidence);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if (error instanceof PageChoice && evidence.attachment) {
      evidence.pages = error.pages;
      evidence.attachment.pending = requestId;
    }
    return { content: error.message, evidence };
  }
  if (evidence.pages.length)
    content += '\n\n依据《' + path.basename(file) + '》第 ' + evidence.pages.join('、') + ' 页。';
  return { content, evidence };
}

/** An imported chart grants read access to one user-selected attachment only.
 * Its evidence must never count as a generated deck or a chart write target. */
function previousAttachment(session: AgentSession) {
  const last = session.messages.at(-1);
  if (last?.role !== 'assistant' || last.inherited) return;
  const focus = last.chartEvidence;
  const preview = last.presentationFiles?.[0];
  if (!focus?.attachment) {
    if (
      last.runStatus === 'completed' &&
      preview?.attachmentId &&
      last.artifacts?.length === 1 &&
      last.artifacts[0] === preview.file
    )
      return { source: preview };
    return;
  }
  const i = session.messages.findIndex((item) => item.id === focus.messageId);
  const origin = session.messages[i];
  const source = origin?.presentationFiles?.[0];
  if (
    !source ||
    origin.role !== 'user' ||
    origin.inherited ||
    source.attachmentId !== origin.id ||
    source.version.digest !== focus.digest
  )
    return;
  for (const item of session.messages.slice(i + 1)) {
    if (item.inherited || item.attachments?.length || item.toolCalls?.length) return;
    if (item.role === 'user') continue;
    if (item.role !== 'assistant') return;
    if (
      item.runStatus === 'completed' &&
      item.presentationFiles?.[0]?.attachmentId === origin.id &&
      item.presentationFiles[0].version.digest === focus.digest
    )
      continue;
    if (
      item.runStatus !== 'answered' ||
      !item.chartEvidence?.attachment ||
      item.chartEvidence.messageId !== origin.id ||
      item.chartEvidence.digest !== focus.digest
    )
      return;
  }
  return { source, focus };
}

function pageQuestion(prompt: string) {
  const normalized = prompt
    .trim()
    .normalize('NFKC')
    .replace(/^(?:请问|请告诉我|告诉我|帮我看看|帮我算一下)[, ]*/u, '')
    .replace(/^(?:(?:这份|这个|上传的)?附件|上传的)(?:中|里)?的?[, ]*/u, '')
    .replace(direct, '');
  const page = /^第\s*(\d{1,2})\s*页(?:中|里)?的?[, ]*/u.exec(normalized);
  return {
    page: page ? Number(page[1]) : undefined,
    body: page ? normalized.slice(page[0].length) : normalized
  };
}

export function attachmentQuestion(session: AgentSession, prompt: string, files?: readonly string[]) {
  const input = files?.length === 1 && /\.pptx$/iu.test(files[0]) ? files[0] : undefined;
  if (files?.length && !input) return;
  const previous = input ? undefined : previousAttachment(session);
  if (!input && !previous) return;
  const focus = previous?.focus;
  const { page, body } = pageQuestion(prompt);
  const pending = session.messages.at(-2);
  const choosing =
    page !== undefined &&
    /^[。!]*$/u.test(body) &&
    focus?.attachment?.pending &&
    pending?.id === focus.attachment.pending &&
    pending.role === 'user';
  const request = choosing ? pageQuestion(pending.content).body : body;
  const hints = focus?.attachment?.fields;
  const query = parseQuestion(request, hints, focus);
  if (!query) return;
  return async (user: ChatMessage) => {
    const source = input ? attachedPresentation(input, user.id) : previous?.source;
    if (!source?.attachmentId || !source.version.digest) throw Error('无法核对原附件，请重新添加演示文稿。');
    if (input) user.presentationFiles = [source];
    const copy = await readPresentation(source.file, presentationSnapshot(session, source), true);
    const selected = page ?? (query.focus ? focus?.attachment?.page : undefined);
    if (
      selected !== undefined &&
      (!copy.slides[selected - 1] || (choosing && !focus?.pages.includes(selected)))
    )
      throw Error('页码不在待核对的图表范围内，请确认页码。');
    const metrics: Metric[] = [];
    const series: SlideSeries[] = [];
    for (const [index, slide] of copy.slides.entries()) {
      const active = selected === undefined || index + 1 === selected;
      if (active && slide.chartIssue) throw Error(slide.chartIssue);
      for (const [chart, data] of (slide.verifiedCharts ?? []).entries()) {
        for (const [position, item] of data.entries()) {
          series.push(item);
          if (active)
            metrics.push({
              series: item,
              pages: item.values.map(() => index + 1),
              position: { chart, series: position }
            });
        }
      }
    }
    if (!metrics.length) throw Error('当前范围没有可核对的内嵌数据图表。请指定含原生图表的页面或提供原表。');
    const fields = chartFields(series);
    const evidence: ChartEvidence = {
      messageId: source.attachmentId,
      digest: source.version.digest,
      pages: [],
      attachment: { fields, page: selected }
    };
    return finishAnswer(
      source.file,
      metrics,
      {},
      parseQuestion(request, fields, focus) ?? query,
      evidence,
      user.id
    );
  };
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
    return finishAnswer(deck.file, metrics, prior, question, evidence);
  };
}
