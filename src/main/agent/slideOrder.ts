import type { ChartSource, SlideDeck } from '../../shared/presentation';
import type { SlideChoices } from './slideChoices';

type Address = number | 'cover' | 'last' | { title: string };
export type SlideOrderEdit =
  | { kind: 'order'; action: 'move' | 'swap'; from: Address; to: Address; relative?: 'before' | 'after' }
  | { kind: 'order'; action: 'list'; pages: number[] };

const page =
  '(最后一页|末页|尾页|封面|首页|第?(?:[0-9]{1,3}|[一二两三四五六七八九]|[一二三四五六七八九两]?十[一二三四五六七八九]?)页|(?:「[^「」\\r\\n]{1,65}」|“[^“”\\r\\n]{1,65}”|"[^"\\r\\n]{1,65}")(?:这|那)?页?)';
const move = new RegExp(
  '^(?:把|将)?' +
    page +
    '(?:挪|移|移动|调整|放|调|排|拖|提前|后移|前移)(?:到|至|在|回到?)' +
    page +
    '(之?前|之?后|前面|后面)?$',
  'u'
);
const swap = new RegExp(
  '^(?:(?:对调|交换|互换|调换)' +
    page +
    '(?:和|与|、|跟)' +
    page +
    '(?:的位置|的顺序)?|(?:把|将)?' +
    page +
    '(?:和|与|、|跟)' +
    page +
    '(?:对调|交换|互换|调换)(?:一下)?(?:位置|顺序)?)$',
  'u'
);

function address(text: string, count: (value: string) => number | undefined): Address {
  const title = /^[「“"](.+?)[」”"]/u.exec(text);
  if (title) return { title: title[1] };
  if (/^(?:最后一页|末页|尾页)$/u.test(text)) return 'last';
  if (text === '封面') return 'cover';
  if (text === '首页') return 1;
  const n = count(text);
  return n && n > 0 ? n : 0;
}

/** Only a complete standalone instruction may reorder a presentation. */
export function slideOrderEdit(
  text: string,
  count: (value: string) => number | undefined
): SlideOrderEdit | undefined {
  const english = text
    .trim()
    .replace(/[.!]$/u, '')
    .replace(/^please\s+/iu, '');
  const moved = /^move\s+slide\s+(\d{1,3})\s+(to|before|after)\s+(?:slide\s+|position\s+)?(\d{1,3})$/iu.exec(
    english
  );
  if (moved)
    return {
      kind: 'order',
      action: 'move',
      from: Number(moved[1]),
      to: Number(moved[3]),
      relative: /before/iu.test(moved[2]) ? 'before' : /after/iu.test(moved[2]) ? 'after' : undefined
    };
  const swapped = /^swap\s+slides?\s+(\d{1,3})\s+(?:and|with)\s+(?:slide\s+)?(\d{1,3})$/iu.exec(english);
  if (swapped) return { kind: 'order', action: 'swap', from: Number(swapped[1]), to: Number(swapped[2]) };
  const command = text
    .normalize('NFKC')
    .trim()
    .replace(/[ \t]/gu, '')
    .replace(/[。!]+$/u, '')
    .replace(/^(?:请你?|麻烦你?)?(?:帮我|给我)?/u, '')
    .replace(
      /^(把|将|交换|对调|调换|互换)?(?:这份|刚才的|刚生成的)?(?:pptx?|幻灯片|演示文稿)的?[,、]?/iu,
      '$1'
    )
    .replace(
      /(?:,?(?:(?:其他|其它|其余)(?:页面|页)?(?:的?顺序|内容)?(?:保持)?不变|保留原稿|原稿不变|保留原文件|另存副本|保存副本|不改内容|内容不变))+$/u,
      ''
    )
    .replace(/(?:最后|末尾|最末|最后面)$/u, '最后一页')
    .replace(/(?:最前|最前面|开头)$/u, '第一页');
  const shifted = move.exec(command);
  if (shifted)
    return {
      kind: 'order',
      action: 'move',
      from: address(shifted[1], count),
      to: address(shifted[2], count),
      relative: shifted[3] ? (shifted[3].includes('前') ? 'before' : 'after') : undefined
    };
  const exchanged = swap.exec(command);
  if (exchanged)
    return {
      kind: 'order',
      action: 'swap',
      from: address(exchanged[1] ?? exchanged[3], count),
      to: address(exchanged[2] ?? exchanged[4], count)
    };
  const list =
    /^(?:(?:把|将)?(?:页面|幻灯片|页码)?顺序(?:改成|改为|调整为|设为|为|:)|(?:按|按照))([0-9]{1,3}(?:[、,→][0-9]{1,3}){1,63})(?:的?顺序)?(?:重新)?(?:排列|排序|排|调整|重排)?$/u.exec(
      command
    );
  if (list && (!command.startsWith('按') || /排|调整/u.test(command)))
    return { kind: 'order', action: 'list', pages: list[1].split(/[、,→]/u).map(Number) };
}

/** The permutation maps each new position to its original one-based page.
 * Relative destinations are resolved only after pulling out the moved page. */
export function resolveSlideOrder(edit: SlideOrderEdit, deck: SlideDeck, choices: SlideChoices) {
  const total = deck.slides.length;
  const resolve = (target: Address) => {
    if (typeof target === 'number') return target;
    if (target === 'last') return total;
    if (target === 'cover') {
      const covers = deck.slides.flatMap((slide, i) => (slide.editing?.cover ? [i + 1] : []));
      if (covers.length > 1) throw Error('多页都像是封面，请直接指定页码。');
      return covers[0] ?? 1;
    }
    const matches = deck.slides.flatMap((slide, i) => {
      const title = slide.paragraphs[(slide.editing?.title ?? 1) - 1]?.normalize('NFKC').replace(/\s/gu, '');
      if (!title) return [];
      const metric = slide.chart ? title.replace(/\([^()]{1,14}\)$/u, '') : title;
      return title === target.title || metric === target.title ? [i + 1] : [];
    });
    if (!matches.length) throw Error('找不到标题为「' + target.title + '」的页面，请指定页码。');
    if (matches.length === 1) return matches[0];
    const picked = choices.choose(
      '多页标题都与「' + target.title + '」匹配，请选择要移动的页码。',
      matches.map((page) => '第 ' + page + ' 页')
    );
    return matches[picked];
  };
  const order = Array.from({ length: total }, (_, i) => i + 1);
  let focus: number | undefined;
  if (edit.action === 'list') {
    if (
      edit.pages.length !== total ||
      new Set(edit.pages).size !== total ||
      edit.pages.some((n) => !order.includes(n))
    )
      throw Error('原稿共 ' + total + ' 页，请把每个页码都列出一次。未写入副本。');
    order.splice(0, total, ...edit.pages);
  } else {
    const from = resolve(edit.from);
    const to = resolve(edit.to);
    if (!order.includes(from) || !order.includes(to))
      throw Error('原稿共 ' + total + ' 页，请核对起始页和目标页。');
    if (from === to) throw Error('起始页和目标页相同，原稿未修改。');
    if (edit.action === 'swap') {
      order[from - 1] = to;
      order[to - 1] = from;
    } else {
      order.splice(from - 1, 1);
      const at = edit.relative ? order.indexOf(to) + (edit.relative === 'after' ? 1 : 0) : to - 1;
      order.splice(at, 0, from);
    }
    focus = order.indexOf(from) + 1;
  }
  const changed = order.flatMap((old, i) => (old === i + 1 ? [] : [i + 1]));
  if (!changed.length) throw Error('页序已经符合要求，未重复写入副本。');
  return { order, focus: focus ?? changed[0], changed };
}

/** Text edits follow their physical slides, while data regeneration needs
 * the cumulative order relative to the original chart outline. */
export function reorderedChartSource(source: ChartSource, order: number[]): ChartSource {
  const positions = order.map((old) => source.pageOrder?.[old - 1] ?? old);
  return {
    ...source,
    pageOrder: positions.every((page, i) => page === i + 1) ? undefined : positions,
    noteEdits: source.noteEdits?.map((edit) => ({ ...edit, slide: order.indexOf(edit.slide) + 1 })),
    textEdits: source.textEdits?.map((edit) => ({ ...edit, slide: order.indexOf(edit.slide) + 1 }))
  };
}
