import { createHash } from 'node:crypto';

import type {
  ChartNoteEdit,
  ChartSource,
  ChartTextEdit,
  SlideDeck,
  SlideSeries
} from '../../shared/presentation';
import { restoreChartNarration } from './chartNarration';
import { presentationLineCount } from '../export/presentationLines';
import { ChartCorrectionIssue } from './chartCorrections';
import type { chartOutline } from './presentationTables';
import { rewriteFacts } from './rewriteIntegrity';

export interface ChartTextRevision {
  sourceId: string;
  edits: ChartTextEdit[];
  notes: (deck: SlideDeck) => ChartNoteEdit[];
  dropNotes: boolean;
  pageOrder?: number[];
  load: () => Promise<SlideDeck>;
}

type ChartDraft = ReturnType<typeof chartOutline>;

// Keep dates, units and identifiers in the template. Only unambiguous values in
// generated sentences (e.g. "成本合计 288万元") are safe to refresh in place.
const amount = /(?<![\p{L}\p{N}.,+\-])[+-]?\d+(?:\.\d+)?%?(?![\d.,%年月日季度])/gu;

function hash(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

function values(text: string) {
  return Array.from(text.matchAll(amount), (match) => match[0]);
}

function fingerprints(text: string) {
  return {
    original: hash(text),
    template: hash(text.replace(amount, '\0')),
    numbers: hash(JSON.stringify(rewriteFacts(text).filter((fact) => /\d/u.test(fact))))
  };
}

/** Repeated edits retain the original generated baseline. Undo removes the binding. */
export function revisedChartSource(source: ChartSource, deck: SlideDeck, expected: string[][]): ChartSource {
  const edits = new Map((source.textEdits ?? []).map((edit) => [edit.slide + ':' + edit.paragraph, edit]));
  for (const [i, page] of deck.slides.entries()) {
    for (const [j, before] of page.paragraphs.entries()) {
      const after = expected[i][j];
      if (before === after) continue;
      const slide = i + 1;
      const paragraph = j + 1;
      const key = slide + ':' + paragraph;
      const base = edits.get(key) ?? { slide, paragraph, ...fingerprints(before) };
      const revised = hash(after);
      if (base.original === revised) edits.delete(key);
      else edits.set(key, { ...base, revised });
    }
  }
  return { ...source, textEdits: edits.size ? [...edits.values()] : undefined };
}

// Both outlines use creation order. A renamed chart still has its original
// metric in the embedded workbook. Summary and closing pages count from
// opposite ends. Numbers here include the unnumbered cover.
function groups(pages: readonly { chart?: { name: string } }[]) {
  const result = new Map<string, number[]>([['cover', [1]]]);
  const first = pages.findIndex((page) => page.chart);
  if (first < 0) throw Error('无法核对原稿的图表。');
  for (const [i, page] of pages.entries()) {
    const key = page.chart
      ? 'metric:' + page.chart.name
      : i < first
        ? 'summary:' + i
        : 'end:' + (pages.length - i);
    const group = result.get(key) ?? [];
    group.push(i + 2);
    result.set(key, group);
  }
  return result;
}

function revisionPlan(deck: SlideDeck, draft: ChartDraft, prior?: number[]) {
  const source = prior ?? deck.slides.map((_, i) => i + 1);
  if (
    !Array.isArray(source) ||
    source.length !== deck.slides.length ||
    new Set(source).size !== source.length ||
    source.some((n) => !Number.isInteger(n) || n < 1 || n > source.length)
  )
    throw Error('原稿的页序记录不完整，请重新选择原稿。');
  const old = source.map((_, i) => deck.slides[source.indexOf(i + 1)]);
  if (!old[0]?.editing?.cover || old.slice(1).some((page) => page.editing?.cover))
    throw Error('无法核对原稿的封面位置，请重新选择原稿。');
  const before = groups(old.slice(1));
  const next = groups(draft.slides);
  const positions = new Map<number, number>();
  const edits = new Map<number, number>();
  for (const [key, originals] of before) {
    const updated = next.get(key);
    if (!updated) continue;
    originals.forEach((n, i) => {
      if (updated[i]) positions.set(n, updated[i]);
      // A title on a split chart cannot safely be applied to a merged range.
      if (updated.length === originals.length) edits.set(n, updated[i]);
    });
  }
  const destination = (page: number) => edits.get(source[page - 1]);
  if (!prior) return { destination, order: undefined };

  // Keep all surviving pages in display order. Place additional chart parts
  // beside their metric, then use the nearest surviving body page as anchor.
  const order = source.flatMap((n) => positions.get(n) ?? []);
  const lastCover = source.at(-1) === 1;
  for (let n = 2; n <= draft.slides.length + 1; n++) {
    if (order.includes(n)) continue;
    const earlier = order.indexOf(n - 1);
    const later = order.filter((m) => m > n);
    const at =
      n > 2 && earlier >= 0
        ? earlier + 1
        : later.length
          ? order.indexOf(Math.min(...later))
          : lastCover
            ? 0
            : 1;
    order.splice(at, 0, n);
  }
  return { destination, order: order.every((n, i) => n === i + 1) ? undefined : order };
}

// The author may have replaced an auto-calculated headline with a section
// label. Only carry that label across a change to numbers in the same
// template, never a new metric, assertion, ranking or hand-edited amount.
function sectionLabel(text: string) {
  const label = text.normalize('NFKC').trim();
  return (
    /(?:概览|表现|明细|分布|趋势|对比|分析|复盘|结果|回顾|统计|情况|汇总|一览|概况|总览|详情|走势|\b(?:overview|breakdown|summary|results|review|performance|analysis))$/iu.test(
      label
    ) &&
    !rewriteFacts(label).length &&
    !/[\p{N}%<>≥≤一二两三四五六七八九十百千万亿]|[最第冠首末超赢输增减升降低涨跌亏盈领先]|落后|垫底|翻倍|突破|达标|\b(?:top|bottom|best|worst|up|down|highest|lowest|exceed\w*|leading|growth|loss|gain|record)\b/iu.test(
      label
    )
  );
}

function merge(edit: ChartTextEdit, revised: string, fresh: string) {
  if (hash(revised) !== edit.revised) return;
  if (revised === fresh) return revised;
  const next = fingerprints(fresh);
  // A hand-edited amount or currency could contradict a linked chart even
  // when this request only changes its type. Titles are user-defined labels.
  if (edit.original === next.original && edit.paragraph === 1) return revised;
  if (edit.paragraph === 1 && edit.template === next.template && sectionLabel(revised)) return revised;
  if (edit.numbers !== fingerprints(revised).numbers) return;
  if (edit.original === next.original) return revised;
  if (edit.template !== next.template) return;
  const numbers = values(fresh);
  const before = values(revised);
  if (!numbers.length || numbers.length !== before.length) return;
  // Reordered identical values cannot be mapped safely once they diverge.
  if (before.some((value, i) => numbers[before.indexOf(value)] !== numbers[i])) return;
  let index = 0;
  const result = revised.replace(amount, () => numbers[index++]);
  return fingerprints(result).numbers === next.numbers ? result : undefined;
}

// Compare by metric and category rather than slide position. A rolling window
// can drop old points at one end while adding new points at the other.
function chartChanges(deck: SlideDeck, draft: ChartDraft) {
  const points = (pages: readonly { chart?: SlideSeries }[]) => {
    const values = new Map<string, number>();
    for (const { chart } of pages) {
      if (!chart) continue;
      for (const [index, label] of chart.labels.entries()) {
        const key = JSON.stringify([chart.name, label]);
        if (values.has(key)) throw Error('图表中有重复的分类和指标，无法逐项核对更新。');
        values.set(key, chart.values[index]);
      }
    }
    return values;
  };
  const prior = points(deck.slides);
  let changed = 0;
  let added = 0;
  for (const [key, value] of points(draft.slides)) {
    if (!prior.has(key)) added++;
    else if (prior.get(key) !== value) changed++;
    prior.delete(key);
  }
  const parts = [];
  if (changed) parts.push('更新 ' + changed + ' 个数值');
  if (added) parts.push('新增 ' + added + ' 个数据点');
  if (prior.size) parts.push(prior.size + ' 个数据点移出展示范围');
  return parts.length ? '图表中' + parts.join('，') + '。' : '展示范围内的数值没有变化。';
}

/** Resolve custom text from the pinned copy, before any file is written. */
export async function restoreChartText(revision: ChartTextRevision, draft: ChartDraft, refresh = false) {
  const deck = await revision.load();
  const { destination, order } = revisionPlan(deck, draft, revision.pageOrder);
  const retained: ChartTextEdit[] = [];
  for (const edit of revision.edits) {
    const conflict = new ChartCorrectionIssue(
      revision.sourceId,
      '第 ' + edit.slide + ' 页的手动修改与新图表或数据冲突。',
      '如需放弃全部手改文字，请在原指令前加「恢复自动文案，」重试。'
    );
    const source = deck.slides[edit.slide - 1];
    const revised = source?.paragraphs[edit.paragraph - 1];
    if (!source?.editing?.native || !revised || source.editing.title !== 1) throw conflict;
    const slide = destination(edit.slide);
    if (!slide) throw conflict;
    const page = draft.slides[slide - 2];
    const heading = edit.paragraph === 1;
    const line = edit.paragraph - 2;
    // Never guess a bullet position across hard-wrapped paragraphs. Chart
    // annotations, footers and slide numbers are not editable fields.
    if (
      !heading &&
      (source.chart ||
        (slide === 1
          ? line !== 0
          : page.bullets.some((bullet) => presentationLineCount(bullet) !== 1) ||
            presentationLineCount(revised) !== 1))
    )
      throw conflict;
    const fresh =
      slide === 1 ? (heading ? draft.title : draft.subtitle) : heading ? page.title : page.bullets[line];
    if (!fresh) throw conflict;
    const text = merge(edit, revised, fresh);
    if (!text) throw conflict;
    if (text === fresh) continue;
    if (slide === 1) {
      if (heading) draft.title = text;
      else draft.subtitle = text;
    } else if (heading) page.title = text;
    else page.bullets[line] = text;
    retained.push({
      slide: order ? order.indexOf(slide) + 1 : slide,
      paragraph: edit.paragraph,
      ...fingerprints(fresh),
      revised: hash(text)
    });
  }
  const narration = restoreChartNarration(revision, deck, draft, destination, order);
  return {
    edits: retained.length ? retained : undefined,
    order,
    narration,
    changes: refresh ? chartChanges(deck, draft) : ''
  };
}
