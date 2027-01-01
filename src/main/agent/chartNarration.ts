import { createHash } from 'node:crypto';
import type { AgentSession } from '../../shared/types';
import type { ChartNoteEdit, PresentationFile, SlideDeck, SlideSeries } from '../../shared/presentation';
import { ChartCorrectionIssue } from './chartCorrections';
import type { ChartTextRevision } from './chartText';
import type { chartOutline } from './presentationTables';
import { narrationCopy, narrationEdit, reportSpeech } from './slideNarration';

type Draft = ReturnType<typeof chartOutline>;
type Page = { title: string; bullets: string[]; chart?: SlideSeries };

export function noteBinding(slide: number, text: string, kind: ChartNoteEdit['kind']): ChartNoteEdit {
  return { slide, kind, digest: createHash('sha256').update(kind).update('\0').update(text).digest('hex') };
}

/** For pre-binding conversations follow only successful local patches to the
 * delivered file. Never open a path from history or infer instructions from
 * speaker text. A reorder maps the older operation into current display order. */
function legacyBindings(session: AgentSession, file: string, deck: SlideDeck) {
  const result: ChartNoteEdit[] = [];
  const notes = deck.slides.map((slide) => slide.notes.split('\n'));
  let positions = deck.slides.map((_, i) => i + 1);
  for (let i = session.messages.length - 1; i >= 1; i--) {
    const reply = session.messages[i];
    if (
      reply.role !== 'assistant' ||
      reply.inherited ||
      reply.runStatus !== 'completed' ||
      reply.artifacts?.length !== 1 ||
      reply.artifacts[0] !== file
    )
      continue;
    const patch = reply.toolCalls?.find(
      (c) =>
        c.name === 'office_file' &&
        c.status === 'done' &&
        c.args.action === 'patch' &&
        c.args.outputPath === file
    );
    if (!patch || typeof patch.args.path !== 'string' || !Array.isArray(patch.args.edits)) break;
    file = patch.args.path;
    const edit: unknown = patch.args.edits[0];
    if (!edit || typeof edit !== 'object') continue;
    if ('pageOrder' in edit && Array.isArray(edit.pageOrder)) {
      const order: unknown[] = edit.pageOrder;
      if (order.length !== positions.length || positions.some((_, i) => !order.includes(i + 1)))
        throw Error('无法核对旧版讲稿对应的页序。');
      positions = positions.map((_, j) => positions[order.indexOf(j + 1)]);
    }
    if (!('addNotes' in edit) || !Array.isArray(edit.addNotes)) continue;
    const request = session.messages[i - 1];
    const parsed = request.role === 'user' && !request.inherited ? narrationEdit(request.content) : undefined;
    const numbers: unknown[] = edit.addNotes;
    for (const n of numbers) {
      if (typeof n !== 'number' || !Number.isInteger(n)) throw Error('旧版备注页码无效。');
      const slide = positions[n - 1];
      const text = notes[slide - 1]?.shift();
      if (!text || (parsed?.literal && parsed.literal !== text))
        throw Error('无法核对旧版讲稿记录，请重新选择原稿。');
      result.push(noteBinding(slide, text, parsed && !parsed.literal ? 'script' : 'literal'));
    }
  }
  return result;
}

export function chartNoteHistory(session: AgentSession, input: PresentationFile, deck: SlideDeck) {
  const refs = input.chartSource?.noteEdits ?? legacyBindings(session, input.file, deck);
  const lines = deck.slides.map((s) => s.notes.split('\n'));
  if (!Array.isArray(refs)) throw Error('演示文稿备注记录损坏。');
  for (const ref of refs) {
    const line = lines[ref?.slide - 1]?.shift();
    if (
      !line ||
      !Number.isInteger(ref.slide) ||
      !['literal', 'script'].includes(ref.kind) ||
      noteBinding(ref.slide, line, ref.kind).digest !== ref.digest
    )
      throw Error('原稿的讲稿或手写备注与记录不符，未导出。');
  }
  return refs;
}

function samePage(previous: Page, next: Page) {
  const facts = (page: Page) => {
    const c = page.chart;
    return c ? [page.title, c.name, c.format, c.labels, c.values] : [page.title, ...page.bullets];
  };
  return JSON.stringify(facts(previous)) === JSON.stringify(facts(next));
}

/** Recompose changed scripts from the rechecked draft only. This path cannot
 * use the model or send any of the user's earlier notes to it. */
function refresh(page: Page, opening: boolean) {
  const counts = opening && /^(\d+) 张图表\s*\/\s*(\d+) 个数据点$/u.exec(page.bullets[0]);
  if (counts)
    return (
      '大家好，今天我们一起看' +
      page.title +
      '。我们会用 ' +
      counts[1] +
      ' 张图表比较 ' +
      counts[2] +
      ' 个数据点，先核对统计口径，再看具体差异。'
    );
  const specific = reportSpeech(page, opening, page.chart ? [page.chart] : []);
  if (specific) return specific;
  if (page.chart || !page.bullets.length) return;
  const lines = page.bullets.map((b) => b.replace(/[，；。]+$/u, '') + '。');
  if (/行动建议|下一步/u.test(page.title)) {
    return '接下来我们可以先' + lines[0].replace(/^先/u, '') + lines.slice(1).join('');
  }
  const intro = opening ? '大家好，今天我们一起看' : '接下来请大家关注';
  return intro + page.title + '。' + lines.join('');
}

function draftPages(draft: Draft): Page[] {
  return [{ title: draft.title, bullets: [draft.subtitle ?? ''] }, ...draft.slides];
}

function validScript(script: string | undefined): script is string {
  return Boolean(script && script.length >= 28 && script.length <= 240 && !/\p{Cc}/u.test(script));
}

export function newChartNarration(draft: Draft) {
  const edits: ChartNoteEdit[] = [];
  const prefixes = new Map<number, string>();
  const seen = new Set<string>();
  for (const [index, page] of draftPages(draft).entries()) {
    const script = refresh(page, index === 0);
    if (!validScript(script) || seen.has(script))
      throw Error('无法为第 ' + (index + 1) + ' 页核对独立讲稿，未导出。');
    seen.add(script);
    prefixes.set(index + 1, script);
    edits.push(noteBinding(index + 1, script, 'script'));
  }
  return { edits, prefixes };
}

function mentionsKind(text: string) {
  return /柱状图|条形图|饼图|圆饼|折线图|曲线图|柱形图|扇区|扇形图|柱子/u.test(text);
}

// Human notes can quote totals on the cover or discuss another slide.
// Compare the whole set of points, independent of page order or chart type.
function measurements(pages: Page[]) {
  return JSON.stringify(
    pages
      .flatMap(({ chart }) =>
        chart
          ? chart.labels.map((label, i) => JSON.stringify([chart.name, chart.format, label, chart.values[i]]))
          : []
      )
      .sort()
  );
}

function dependsOnFacts(text: string, removed: string[]) {
  const spoken = text.normalize('NFKC').replace(/\d+\s*(?:分钟|秒钟?|小时)/gu, '');
  if (
    /[\d%％￥¥$]|[零〇一二两三四五六七八九十百千]+(?:万|亿|元|件|个点|成|倍)|百分之|最高|最低|合计|总额|占比|第一|末位|领先|落后|增长|下降|持平|相差|超过|不及|翻番/u.test(
      spoken
    )
  )
    return true;
  return removed.some((key) => spoken.includes(key));
}

export function restoreChartNarration(
  revision: ChartTextRevision,
  deck: SlideDeck,
  draft: Draft,
  destination: (oldSlide: number) => number | undefined,
  order?: number[]
) {
  const bindings = revision.notes(deck);
  const edits: ChartNoteEdit[] = [];
  const prefixes = new Map<number, string>();
  if (!bindings.length) return { edits, prefixes, summary: '' };
  const previous = narrationCopy(deck).map((page, i) => ({ ...page, chart: deck.slides[i].chart }));
  const pages = draftPages(draft);
  const changedData = measurements(previous) !== measurements(pages);
  const labels = (pages: Page[]) => new Set(pages.flatMap((p) => p.chart?.labels ?? []));
  const nextLabels = labels(pages);
  const removed = [...labels(previous)].filter((label) => !nextLabels.has(label));
  const changedType = previous.some((p, i) => {
    const n = destination(i + 1);
    return p.chart && n && p.chart.kind !== pages[n - 1].chart?.kind;
  });
  const all =
    new Set(bindings.filter((ref) => ref.kind === 'script').map((ref) => ref.slide)).size ===
    deck.slides.length;
  const spoken = new Set<number>();
  const lines = deck.slides.map((s) => s.notes.split('\n'));
  let updated = 0;
  let omitted = 0;
  const append = (n: number, text: string, kind: ChartNoteEdit['kind']) => {
    prefixes.set(n, [prefixes.get(n), text].filter(Boolean).join('\n'));
    edits.push(noteBinding(order ? order.indexOf(n) + 1 : n, text, kind));
    if (kind === 'script') spoken.add(n);
  };
  const rewrite = (n: number) => {
    if (spoken.has(n)) return;
    const script = refresh(pages[n - 1], n === 1);
    if (!validScript(script))
      throw new ChartCorrectionIssue(
        revision.sourceId,
        '无法为调整后的页面核对讲稿。',
        '请缩小改动范围后重试。'
      );
    append(n, script, 'script');
    updated++;
  };
  for (const { slide, kind } of bindings) {
    const n = destination(slide);
    const old = previous[slide - 1];
    const text = lines[slide - 1].shift()!;
    if (!n && all && kind === 'script') continue;
    const fresh = n && pages[n - 1];
    const changed = fresh && !samePage(old, fresh);
    const kindChanged = changedType && mentionsKind(text);
    if (
      !n ||
      !fresh ||
      (kind === 'literal' && (kindChanged || (changedData && dependsOnFacts(text, removed))))
    ) {
      if (revision.dropNotes) {
        omitted++;
        continue;
      }
      throw new ChartCorrectionIssue(
        revision.sourceId,
        '第 ' + slide + ' 页的备注与新数据或页面范围冲突。',
        '如需仅移除冲突的备注，请在原指令前加「移除冲突备注，」重试。'
      );
    }
    if (kind === 'script' && (changed || kindChanged)) rewrite(n);
    else append(n, text, kind);
  }
  if (all) for (let n = 1; n <= pages.length; n++) rewrite(n);
  const summary =
    (prefixes.size ? '已核对 ' + prefixes.size + ' 页讲稿或手写备注。' : '') +
    (updated ? '同步更新 ' + updated + ' 页讲稿。' : '') +
    (omitted ? '按要求移除 ' + omitted + ' 条冲突备注。' : '');
  return { edits, prefixes, summary };
}
