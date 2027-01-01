import type { SlideDeck, SlideSeries } from '../../shared/presentation';
import { chartValue } from '../../shared/slideSeries';
import type { Slide } from './presentationDraft';
import { pageCount } from './presentationTurn';
import { containsMemorySecret } from '../memory/memoryEngine';
import { figureAmounts } from './inlineFigures';

export interface NarrationEdit {
  kind: 'narration';
  target: 'all' | 'cover' | number;
  literal?: string;
}

/** Bind only a complete instruction to add presenter notes. Never turn an
 * explanation, a replacement, a separate document or a send into this edit. */
export function narrationEdit(input: string): NarrationEdit | undefined {
  if (!/讲稿|口播稿|逐字稿|开场白|备注|讲解词/u.test(input)) return;
  const quoted = /[「“"]([^」”"\r\n]{1,600})[」”"]\s*[。！!]?\s*$/u.exec(input);
  const raw = quoted ? input.slice(0, quoted.index) : input;
  const command = raw
    .normalize('NFKC')
    .replace(/\s/gu, '')
    .replace(/[。!,:]+$/u, '')
    .replace(/^(?:请你?|麻烦你?)?(?:帮我|给我)?(?:再)?/u, '')
    .replace(/^修改(?=PPT|第)/iu, '')
    .replace(/附件(?:里|中)?的?(?=PPT|幻灯片|演示文稿)/iu, '')
    .replace(/(第[一二两三四五六七八九十\d]{1,3}页),/u, '$1')
    .replace(/(加上|写|加|添加|补上|配上)逐页(?=讲稿|演讲稿)/u, '逐页$1');
  const parts = command.split(/[,;。]/u);
  const main = parts.shift();
  if (
    !main ||
    parts.some(
      (p) =>
        !/^(?:封面(?:也)?(?:需要|要|附|写|加)(?:有|上|一段)?开场白|(?:放|写|加)(?:到|进|在)(?:演讲者?|讲者)?备注(?:里|区|中)?|(?:请)?(?:保留|不改动?|不要改动?|别改动?)?(?:原有的?|已有的?|原来的?)?(?:备注|正文|版式|原稿|内容|图表|其他页)(?:[和、及与](?:备注|正文|版式|内容|图表))?(?:保持不变|不变|不动)?|另存(?:为)?(?:一份)?副本)$/u.test(
          p
        )
    )
  )
    return;
  const match =
    /^(?:只)?(?:给|为|在|把|向)?(?:(?:刚才的|刚刚的|上一个|上一份|刚生成的|这份|这个|该|原来的|上面的)?(?:PPTX?|幻灯片|演示文稿|演示稿|附件)(?:里|中)?的?)?(每一?页|各页|所有页|逐页|全篇|整份|封面|第[一二两三四五六七八九十\d]{1,3}页)?的?(?:演讲者?备注|备注)?(?:里|中)?都?再?(?:补充|补写|补上|补|加上|添加|增加|追加|加|配上|配|撰写|写上|写|生成|需要|附上|附)(?:一段|一份|一句)?(?:上台)?(?:能|可以)?(?:直接|照着)?(?:读|念|讲)?(?:出来)?的?(演讲稿|讲稿|口播稿|逐字稿|讲解词|演讲者?备注|讲者备注|备注|开场白)?$/iu.exec(
      main
    );
  if (!match || (!match[2] && !(quoted && main.includes('备注')))) return;
  if (!match[1] && !/PPTX?|幻灯片|演示文稿|演示稿|附件|补|加|附上|配上/iu.test(main)) return;
  const target = match[1]?.startsWith('第')
    ? pageCount(match[1])
    : match[1] === '封面' || match[2] === '开场白'
      ? 'cover'
      : 'all';
  if (!target || (typeof target === 'number' && parts.some((p) => p.startsWith('封面')))) return;
  if (quoted && ((target === 'all' && !match[1]) || !quoted[1].trim() || containsMemorySecret(quoted[1])))
    return;
  return { kind: 'narration', target, literal: quoted?.[1].trim() };
}

/** A native report's chart cache has been checked against the embedded workbook.
 * Speak the displayed values in their original units, keeping labels attached.
 * Never infer a cause, a total or a difference from rounded points. */
function chartSpeech(series: SlideSeries) {
  const { labels } = series;
  if (labels.length < 2) return;
  const { fixed, cells, metric, unit, percent } = figureAmounts(series, false);
  const suffix = percent && unit === '%' ? '' : unit;
  const point = (i: number) => labels[i] + '为 ' + cells[i] + suffix;
  const high = fixed.reduce((a, b) => (a > b ? a : b));
  const low = fixed.reduce((a, b) => (a < b ? a : b));
  const peak = fixed.indexOf(high),
    trough = fixed.indexOf(low);
  const intro = '我们把' + metric + '放在一起看。';
  if (low === high) return intro + '这些项目显示的数值相同，都是 ' + cells[0] + suffix + '。';
  const details = labels.map((_, i) => point(i)).join('，');
  if (details.length > 128 || labels.length > 5)
    return intro + '先看两端，' + point(peak) + '，处在最高位。' + point(trough) + '，处在最低位。';
  if (series.kind === 'line') {
    const rising = fixed.every((n, i) => !i || n > fixed[i - 1]);
    const falling = fixed.every((n, i) => !i || n < fixed[i - 1]);
    if (rising || falling)
      return '按图中的顺序看，' + metric + (rising ? '逐步上升。' : '逐步下降。') + details + '。';
  }
  return intro + details + '。其中' + labels[peak] + '处在最高位，' + labels[trough] + '处在最低位。';
}

export function reportSpeech(page: Slide, opening: boolean, charts: SlideSeries[]) {
  const { title, bullets } = page;
  if (charts.length) return charts.length === 1 ? chartSpeech(charts[0]) : undefined;
  // Preserve the verified slide's own qualifiers, including "约", units and
  // percentage points. Exclude ordinary prose and action items from this path.
  if (!bullets.length || !bullets.every((b) => /\d/u.test(b))) return;
  const facts = bullets.map((b) => b.replace(/[。；，]+$/u, ''));
  if (opening) return '大家好，今天的主题是' + title + '。先请大家留意一个数字，' + facts.join('，') + '。';
  const intro = /合计|总计/u.test(title) ? '从整体来看，' + title : '先看' + title;
  return (
    intro +
    '。' +
    facts.slice(0, 2).join('，') +
    '。' +
    (facts.length > 2 ? facts.slice(2).join('，') + '。' : '')
  );
}

export function narrationCopy(deck: SlideDeck) {
  return deck.slides.map((s, i) => {
    const lines = s.paragraphs.map((s) => s.trim());
    const titleIndex = (s.editing?.title ?? 1) - 1;
    const title = lines[titleIndex] ?? '';
    const bullets = lines.filter(
      (value, j) =>
        j !== titleIndex &&
        value &&
        !(j === lines.length - 1 && value === String(i + 1).padStart(2, '0')) &&
        !/^来源[：:]|https?:\/\//iu.test(value)
    );
    return { title, bullets };
  });
}

/** Only visible copy and verified chart values may enter the writer. Old
 * notes (which can include private source references) stay in the document. */
export function narrationPages(deck: SlideDeck, edit: NarrationEdit, report: boolean) {
  const cover = deck.slides.findIndex((s) => s.editing?.cover);
  const opening = cover >= 0 ? cover : 0;
  const target = edit.target === 'cover' ? opening + 1 : edit.target;
  const pages = new Map<number, Slide & { opening?: boolean }>();
  const scripts = new Map<number, string>();
  const copy = narrationCopy(deck);
  for (const [i, s] of deck.slides.entries()) {
    if (target !== 'all' && target !== i + 1) continue;
    const { title, bullets } = copy[i];
    if (edit.literal) {
      scripts.set(i + 1, edit.literal);
      continue;
    }
    if (s.chartIssue) throw Error(s.chartIssue);
    const charts = s.verifiedCharts?.flat() ?? [];
    for (const series of charts) {
      bullets.push(
        series.name +
          '：' +
          series.labels
            .map((label, j) => label + ' ' + chartValue(series.values[j], series.format))
            .join('、')
      );
    }
    if (i === opening && !bullets.length)
      bullets.push(
        ...copy
          .filter((_, j) => j !== i)
          .map((p) => p.title)
          .filter(Boolean)
      );
    const text = [title, ...bullets].join('\n');
    if (!title || text.length > 3900 || text.trim().length < 4 || containsMemorySecret(text))
      throw Error('第 ' + (i + 1) + ' 页缺少可安全核对的简短文字，请指定要补充的备注原文。');
    if (report) {
      const script = reportSpeech({ title, bullets }, i === opening, charts);
      if (script && script.length >= 28 && script.length <= 240 && ![...scripts.values()].includes(script)) {
        scripts.set(i + 1, script);
        continue;
      }
    }
    pages.set(i + 1, { title, bullets, opening: i === opening });
  }
  if (!pages.size && !scripts.size) throw Error('没有找到指定的演示文稿页。');
  return { pages, scripts };
}
