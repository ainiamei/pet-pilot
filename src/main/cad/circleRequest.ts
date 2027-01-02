import { point, scalar, type Point } from '../../shared/cad';

export interface SizeChange {
  kind: 'diameter' | 'horizontal' | 'vertical' | 'pitch';
  selector: string;
  value: number;
  previous?: number;
  direction?: 'grow' | 'shrink';
}

export type CircleChange =
  | SizeChange
  | { kind: 'offset'; selector: string; delta: Point }
  | { kind: 'center'; selector: string; destination: Point };

const number = String.raw`\d+(?:\.\d+)?`;
const verb =
  '(?:修改为|改成|改为|改到|调至|调整为|调为|变成|换成|改至|设置为|设为|(?:增大|扩大|缩小|改大|改小)(?:到|为|至))';
const measure = new RegExp(
  '^(.*?)(?:从(?:直径)?(' + number + '))?(' + verb + ')(直径|孔径)?(' + number + ')$',
  'u'
);
const pair = new RegExp(
  '^(?:四角|四个)?(?:安装孔|螺栓孔|孔)?(?:中心距|孔距|孔心距|中心间距|间距)(?:从(' +
    number +
    ')x(' +
    number +
    '))?(' +
    verb +
    ')(' +
    number +
    ')x(' +
    number +
    ')$',
  'u'
);
const move = new RegExp('^(.*?)(?:向|往)?([上下左右])(?:平移|移动|挪动|移|挪)(' + number + ')$', 'u');
const relocate = new RegExp(
  '^(.*?)(?:平移|移动|挪动|移|挪|调整|改)(?:至|到|为)(?:坐标)?\\((-?' + number + '),(-?' + number + ')\\)$',
  'u'
);

function dimension(raw: string) {
  return scalar(Number(raw), '尺寸', 0.001);
}

function size(
  kind: SizeChange['kind'],
  selector: string,
  from: string | undefined,
  op: string,
  to: string
): SizeChange {
  const direction = /扩大|增大|改大/u.test(op) ? 'grow' : /缩小|改小/u.test(op) ? 'shrink' : undefined;
  return { kind, selector, previous: from ? dimension(from) : undefined, value: dimension(to), direction };
}

function pitchKind(selector: string): SizeChange['kind'] | undefined {
  if (/^(?:分度圆|节圆|pcd)(?:直径|径)?$/iu.test(selector)) return 'pitch';
  const spacing =
    /^(?:四角|四个)?(?:安装孔|螺栓孔|孔)?(水平|横向|左右|竖向|纵向|垂直|上下|x|y)(?:安装孔|螺栓孔)?(?:孔中心距|孔心距|孔距|孔间距|中心距|间距)$/iu.exec(
      selector
    );
  if (!spacing) return;
  return /水平|横向|左右|x/iu.test(spacing[1]) ? 'horizontal' : 'vertical';
}

export class PitchChoiceRequired extends Error {}

/** Keep coordinate commas inside their pair. Every other clause must parse. */
export function circleChanges(input: string, axis?: 'horizontal' | 'vertical'): CircleChange[] {
  const clauses = input
    .replace(/(#[0-9a-f]+)[、,](?=(?:图元)?#)/giu, '$1和')
    .replace(
      /(?:并且|同时|以及|然后|并|再)(?=把|将|调整|修改|向|往|移动|横向|纵向|水平|垂直|孔径|直径)/gu,
      ','
    )
    .split(/(?:[,;、](?!-?\d+(?:\.\d+)?\)))+/u);
  if (clauses.length > 16) throw Error('一次最多可指定 16 项改动。');
  const changes: CircleChange[] = [];
  let keepCenter = false;
  let keepDiameter = false;
  let missingAxis = false;
  for (const clause of clauses) {
    const text = clause
      .replace(/^(?:再|并|同时|然后)?(?:把|将|修改|调整)?/u, '')
      .replace(
        /^(?:刚才|刚刚|上一张|这张|这份|附件|图纸|图中|图上|这个|该|零件|dwg|cad|安装板|法兰盘?|底板|的)+/iu,
        ''
      )
      .replace(/的|指定/gu, '');
    if (/^(?:保持)?(?:孔组中心|中心位置|中心|中心点|中心线)不变$/u.test(text)) {
      keepCenter = true;
      continue;
    }
    if (/^(?:保持)?(?:孔径|直径)不变$/u.test(text)) {
      keepDiameter = true;
      continue;
    }
    const previous = changes.at(-1);
    const relative = move.exec(text.replace(/(?:平移|移动|挪动)(?:向|往)([上下左右])/u, '向$1移'));
    const absolute = relocate.exec(text);
    if (relative || absolute) {
      const subject = (relative?.[1] ?? absolute?.[1] ?? '').replace(/(?:孔心|圆心|中心点|孔位|位置)$/u, '');
      const selector = subject || (previous?.kind === 'offset' ? previous.selector : '');
      if (!selector || /直径|孔径|孔距|内径|外径/u.test(selector)) throw Error('请明确指定要移动的圆或孔。');
      if (relative) {
        const distance = dimension(relative[3]);
        const delta: Point = ['左', '右'].includes(relative[2])
          ? [relative[2] === '右' ? distance : -distance, 0]
          : [0, relative[2] === '上' ? distance : -distance];
        changes.push({ kind: 'offset', selector, delta });
      } else if (absolute)
        changes.push({
          kind: 'center',
          selector,
          destination: point([Number(absolute[2]), Number(absolute[3])])
        });
      continue;
    }
    const both = pair.exec(text);
    if (both) {
      changes.push(
        size('horizontal', '', both[1], both[3], both[4]),
        size('vertical', '', both[2], both[3], both[5])
      );
      continue;
    }
    const match = measure.exec(text);
    if (!match)
      throw Error(
        '请明确指出目标和尺寸，例如「左下孔向右移 5 mm」「横向孔距改为 90 mm」或「四个安装孔直径改为 8 mm」。'
      );
    let selector = match[1].replace(/(?:全部|统一|一起|均|都)(?=直径$|孔径$|$)/gu, '');
    if (/^(?:直径|孔径)$/u.test(selector) && (previous?.kind === 'offset' || previous?.kind === 'center'))
      selector = previous.selector;
    if (
      /^(横向|纵向|竖向|水平|垂直)$/u.test(selector) &&
      (previous?.kind === 'horizontal' || previous?.kind === 'vertical')
    )
      selector += '孔距';
    let kind = pitchKind(selector);
    if (/^(?:孔距|孔心距|孔中心距)$/u.test(selector) && clauses.length === 1) {
      missingAxis = true;
      kind = axis ?? 'horizontal';
    }
    if (kind && kind !== 'pitch' && match[4]) throw Error('孔距和孔径含义不同，请分别指定。');
    if (!kind && /孔距|间距|中心距|孔心距/u.test(selector))
      throw Error('请说明水平或垂直孔距，也可同时给出两项，如「孔距改为 90×50」。');
    changes.push(size(kind ?? 'diameter', selector, match[2], match[3], match[5]));
  }
  if (
    !changes.length ||
    (keepCenter && changes.some((c) => c.kind === 'offset' || c.kind === 'center')) ||
    (keepDiameter && changes.some((c) => c.kind === 'diameter'))
  )
    throw Error('请核对要保留的尺寸和修改要求。');
  if (missingAxis && !axis)
    throw new PitchChoiceRequired('要改哪一项孔距？请回复「横向」或「纵向」。确认前不会写入图纸。');
  if (axis && !missingAxis) throw Error('需要重新确认孔距和原图。');
  return changes;
}
