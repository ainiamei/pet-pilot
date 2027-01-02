import { limits, point, span, type Entity, type Drawing, type Point } from '../../shared/cad';
import type { CircleChange, SizeChange } from './circleRequest';

type Circle = Extract<Entity, { kind: 'circle' }>;
export interface CircleEdit {
  id: string;
  center?: Point;
  diameter?: number;
}

const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
const number = (n: number) => Number(n.toFixed(6));
const coordinates = (p: Point) => '(' + p.map(number).join(', ') + ')';
const pair = /\((-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\)/u;

function single(drawing: Drawing, circles: Circle[], input: string) {
  let text = input;
  const id = /^(?:图元|编号)?#([a-f0-9]+)(?:直径|孔径)?$/iu.exec(text);
  const at = pair.exec(text);
  let options = circles;
  if (id) options = circles.filter((e) => e.id === id[1].toUpperCase());
  else if (at) {
    if (
      !/^(?:圆心|孔心|中心|坐标)?(?:在|为)?@(?:处)?(?:圆|孔)?(?:直径|孔径)?$/u.test(text.replace(pair, '@'))
    )
      throw Error('请只指定一个孔心坐标。');
    options = circles.filter((e) => near(e.center[0], Number(at[1])) && near(e.center[1], Number(at[2])));
  } else {
    const direction = /^(左下|右下|右上|左上|最右|最左|最上|最下|右|左|上|下)(?:方|角|侧|边)?/u.exec(text);
    text = text.replace(direction?.[0] ?? '', '');
    if (
      !/^(?:中心孔|内孔|内径|外径|外圆|(?:安装|螺栓|通)?孔|圆)?(?:孔径|径|直径)?$/u.test(text) ||
      (!text && !direction)
    )
      throw Error('请通过图元编号、孔心坐标或明确的方位指定一个圆。');
    const bore = /中心孔|内孔|内径/u.test(text),
      outer = /外径|外圆/u.test(text);
    if ((bore || outer) && direction) throw Error('请只指定一个孔位或一个图元编号。');
    if (bore || outer) {
      // Use the common center for a hub and the outline bounds for a plate.
      options = circles.filter((e) =>
        circles.some(
          (other) =>
            near(e.center[0], other.center[0]) &&
            near(e.center[1], other.center[1]) &&
            (bore ? other.diameter > e.diameter : other.diameter < e.diameter)
        )
      );
      if (!options.length && bore && text.startsWith('中心孔')) {
        const outline = drawing.entities.filter(
          (e) => e.kind === 'line' || e.kind === 'arc' || e.kind === 'polyline'
        );
        if (outline.length) {
          const box = limits(outline);
          options = circles.filter(
            (e) =>
              near(e.center[0], box.left + box.width / 2) && near(e.center[1], box.bottom + box.height / 2)
          );
        }
      }
    } else if (direction) {
      const key = direction[1];
      const outline = drawing.entities.filter(
        (e) => e.kind === 'line' || e.kind === 'arc' || e.kind === 'polyline'
      );
      // An offset hole can stay in a corner while no longer being the most
      // extreme centre on either axis. Never break a tie by entity order.
      const useSides = /^[左右][上下]$/u.test(key) || (outline.length > 0 && !key.startsWith('最'));
      const bounds = limits(outline.length ? outline : circles);
      const middle = [bounds.left + bounds.width / 2, bounds.bottom + bounds.height / 2];
      for (const axis of [0, 1]) {
        const high = axis === 0 ? '右' : '上',
          low = axis === 0 ? '左' : '下';
        if (!key.includes(high) && !key.includes(low)) continue;
        if (useSides) {
          const sign = key.includes(high) ? 1 : -1;
          options = options.filter((e) => sign * (e.center[axis] - middle[axis]) > 1e-6);
          continue;
        }
        const extreme = (key.includes(high) ? Math.max : Math.min)(...circles.map((e) => e.center[axis]));
        options = options.filter((e) => near(e.center[axis], extreme));
      }
    }
  }
  if (options.length !== 1) throw Error('没有唯一匹配的圆。请在图纸预览中选择目标，或指定图元编号。');

  return options[0];
}

function oneLayer(holes: Circle[]) {
  if (holes.some((e) => e.layer !== holes[0].layer)) throw Error('目标跨越多个图层，请按图元编号分别指定。');
  return holes;
}

/** Resolve the pattern geometrically, without depending on a drawing's origin or entity order. */
function rectangle(circles: Circle[]) {
  const invalid = '未找到唯一的矩形四角孔组，请确认孔位或指定图元编号。';
  if (circles.length !== 4 && circles.length !== 5) throw Error(invalid);
  const xs = circles.map((c) => c.center[0]),
    ys = circles.map((c) => c.center[1]);
  const left = Math.min(...xs),
    right = Math.max(...xs),
    bottom = Math.min(...ys),
    top = Math.max(...ys);
  const center: Point = [(left + right) / 2, (top + bottom) / 2];
  const holes = circles.filter((c) => span(c.center, center) > 1e-6);
  if (holes.length !== 4 || near(left, right) || near(top, bottom)) throw Error(invalid);
  for (const x of [left, right])
    for (const y of [bottom, top]) {
      if (holes.filter((c) => near(c.center[0], x) && near(c.center[1], y)).length !== 1)
        throw Error(invalid);
    }
  return { center, holes: oneLayer(holes), width: right - left, height: top - bottom };
}

function boltCircle(circles: Circle[]) {
  const invalid = '无法唯一核对法兰内外圆和均布的螺栓孔，请检查圆心、分度圆和孔数。';
  if (circles.length < 4 || circles.length > 502) throw Error(invalid);
  const outer = circles.reduce((a, b) => (a.diameter > b.diameter ? a : b));
  const center = outer.center;
  const hubs = circles.filter((c) => span(c.center, center) < 1e-6);
  const holes = circles.filter((c) => !hubs.includes(c));
  if (hubs.length !== 2) throw Error(invalid);
  const inner = Math.min(...hubs.map((c) => c.diameter));
  const radius = span(holes[0].center, center);
  const angles = holes
    .map((c) => Math.atan2(c.center[1] - center[1], c.center[0] - center[0]))
    .sort((a, b) => a - b);
  const step = (2 * Math.PI) / holes.length;
  if (
    holes.some(
      (c) =>
        !near(span(c.center, center), radius) ||
        radius + c.diameter / 2 >= outer.diameter / 2 ||
        radius - c.diameter / 2 <= inner / 2
    ) ||
    angles.some((a, i) => Math.abs(a - angles[0] - i * step) * radius > 1e-5)
  )
    throw Error(invalid);
  return { center, holes: oneLayer(holes), radius };
}

function targets(drawing: Drawing, circles: Circle[], selector: string) {
  const explicit = selector.split(/和|与|及/u);
  if (explicit.length > 1) {
    if (explicit.length > 32) throw Error('一次最多逐个指定 32 个孔。');
    const selected = explicit.map((part) => single(drawing, circles, part));
    if (new Set(selected.map((c) => c.id)).size !== selected.length) throw Error('重复指定了同一个孔。');
    return selected;
  }
  const group =
    /^(?:(左|右|上|下)(?:侧|边|排)?|四角|四个角)?(?:所有|全部)?(\d+|[二两三四五六七八九十])?(?:个|处)?(安装|螺栓|通)?孔(?:径|孔径|直径)?$/u.exec(
      selector
    );
  if (!group || (!group[2] && !/所有|全部|四角|四个角/u.test(selector)))
    return [single(drawing, circles, selector)];
  const count = group[2]
    ? Number(group[2]) || '〇一二三四五六七八九十'.indexOf(group[2].replace('两', '二'))
    : undefined;
  const isHub =
    circles.length >= 4 &&
    circles.length <= 502 &&
    circles.some((a, i) => circles.slice(i + 1).some((b) => span(a.center, b.center) < 1e-6));
  if (isHub && /四角|四个角/u.test(selector)) throw Error('法兰上不能按矩形四角选孔。');
  const holes = isHub ? boltCircle(circles).holes : rectangle(circles).holes;
  if (!group[3] && !/四角|四个角/u.test(selector) && holes.length !== circles.length && !group[1] && !count)
    throw Error('图中还有中心圆，请明确修改安装孔、螺栓孔或中心孔。');
  const side = group[1];
  let selected = holes;
  if (side) {
    const axis = side === '左' || side === '右' ? 0 : 1;
    const extreme = (side === '左' || side === '下' ? Math.min : Math.max)(
      ...holes.map((c) => c.center[axis])
    );
    selected = holes.filter((c) => near(c.center[axis], extreme));
  }
  if (count !== undefined && selected.length !== count)
    throw Error('指定的孔数与核对到的 ' + selected.length + ' 个孔不一致。');
  return selected;
}

function validateSize(current: number, change: SizeChange) {
  if (
    (change.direction === 'grow' && current > change.value) ||
    (change.direction === 'shrink' && current < change.value)
  )
    throw Error('目标尺寸与要求的调整方向不符。');
  if (change.previous !== undefined && !near(change.previous, current))
    throw Error('当前尺寸 ' + number(current) + ' mm 与指定的原始尺寸不符，请重新核对图纸。');
}

interface ChangeSummary {
  label: string;
  detail: string;
}

export function planCircleChanges(drawing: Drawing, changes: CircleChange[]) {
  const circles = drawing.entities.filter((e) => e.kind === 'circle');
  const edits = new Map<string, CircleEdit>();
  const assigned = new Set<string>();
  const summaries: ChangeSummary[] = [];
  const checks: Array<(circles: Circle[]) => boolean> = [];
  function reserve(c: Circle, key: string) {
    const field = c.id + ':' + key;
    if (assigned.has(field)) throw Error('图元 #' + c.id + ' 的同一尺寸被指定多次，请合并要求。');
    assigned.add(field);
    const edit = edits.get(c.id) ?? { id: c.id };
    edits.set(c.id, edit);
    return edit;
  }
  function position(c: Circle, axis: 0 | 1, value: number) {
    const edit = reserve(c, String(axis));
    edit.center ??= point(c.center);
    edit.center[axis] = value;
    point(edit.center);
  }
  for (const change of changes) {
    if (change.kind === 'horizontal' || change.kind === 'vertical') {
      const pattern = rectangle(circles);
      const axis = change.kind === 'horizontal' ? 0 : 1;
      const previous = axis === 0 ? pattern.width : pattern.height;
      validateSize(previous, change);
      checks.push((saved) => {
        const measured = rectangle(saved);
        return (
          near(axis === 0 ? measured.width : measured.height, change.value) &&
          span(measured.center, pattern.center) < 1e-6
        );
      });
      const middle = pattern.center[axis];
      for (const c of pattern.holes)
        position(c, axis, middle + (Math.sign(c.center[axis] - middle) * change.value) / 2);
      summaries.push({
        label: axis === 0 ? '水平孔距' : '垂直孔距',
        detail:
          number(previous) + ' → ' + change.value + ' mm，保持孔组中心 ' + coordinates(pattern.center) + '。'
      });
    } else if (change.kind === 'pitch') {
      const { center, radius, holes } = boltCircle(circles);
      validateSize(2 * radius, change);
      checks.push((saved) => {
        const measured = boltCircle(saved);
        return near(measured.radius * 2, change.value) && span(measured.center, center) < 1e-6;
      });
      for (const c of holes) {
        for (const axis of [0, 1] as const)
          position(c, axis, center[axis] + ((c.center[axis] - center[axis]) * change.value) / (2 * radius));
      }
      summaries.push({
        label: '分度圆直径',
        detail: number(2 * radius) + ' → ' + change.value + ' mm，保留 ' + holes.length + ' 个螺栓孔的角度。'
      });
    } else {
      const chosen = targets(drawing, circles, change.selector);
      if (change.kind === 'diameter') {
        for (const c of chosen) {
          validateSize(c.diameter, change);
          reserve(c, 'diameter').diameter = change.value;
        }
        const values = [...new Set(chosen.map((c) => number(c.diameter)))];
        summaries.push(
          chosen.length === 1
            ? {
                label: '图元 #' + chosen[0].id,
                detail:
                  '圆心 ' +
                  coordinates(chosen[0].center) +
                  '，直径从 ' +
                  values[0] +
                  ' 改为 ' +
                  change.value +
                  ' mm。'
              }
            : {
                label: chosen.length + ' 个孔的直径',
                detail:
                  values.slice(0, 6).join('、') +
                  (values.length > 6 ? ' 等' : '') +
                  ' → ' +
                  change.value +
                  ' mm。'
              }
        );
      } else if (change.kind === 'center' || change.kind === 'offset') {
        if (change.kind === 'center' && chosen.length !== 1) throw Error('同一坐标只能指定一个孔。');
        for (const c of chosen) {
          for (const axis of [0, 1] as const) {
            if (change.kind === 'center') position(c, axis, change.destination[axis]);
            else if (change.delta[axis]) position(c, axis, c.center[axis] + change.delta[axis]);
          }
        }
        const first = chosen[0];
        const destination = edits.get(first.id)?.center;
        if (!destination) throw Error('未能确定目标坐标。');
        summaries.push(
          change.kind === 'offset'
            ? {
                label: chosen.length > 1 ? chosen.length + ' 个孔平移' : '图元 #' + first.id + ' 平移',
                detail: '偏移量 ' + coordinates(change.delta) + ' mm。'
              }
            : {
                label: '图元 #' + first.id + ' 圆心',
                detail: coordinates(first.center) + ' → ' + coordinates(destination) + ' mm。'
              }
        );
      }
    }
  }
  const byId = new Map(circles.map((c) => [c.id, c]));
  const changed = Array.from(edits.values()).filter((e) => {
    const c = byId.get(e.id);
    if (!c) throw Error('未找到原始图元。');
    return (
      (e.center && span(e.center, c.center) > 1e-6) ||
      (e.diameter !== undefined && !near(e.diameter, c.diameter))
    );
  });
  if (!changed.length) throw Error('原图已经满足指定的尺寸和位置，未重复生成副本。');
  const verify = (saved: Drawing) => {
    const actual = saved.entities.filter((e) => e.kind === 'circle');
    if (checks.some((check) => !check(actual))) throw Error('实际孔距或孔组中心与要求不一致，未保存文件。');
  };
  verify({ ...drawing, entities: circles.map((c) => ({ ...c, ...edits.get(c.id) })) });
  return {
    edits: changed,
    summaries,
    detail: summaries.map((s) => s.label + '，' + s.detail).join('\n'),
    verify
  };
}
