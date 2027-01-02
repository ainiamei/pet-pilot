/** Model space uses drawing units, degrees counterclockwise and a Y-up axis. */
export type Point = [number, number];
export type Geometry =
  | { kind: 'line'; start: Point; end: Point }
  | { kind: 'circle'; center: Point; diameter: number }
  | { kind: 'arc'; center: Point; radius: number; startAngle: number; endAngle: number }
  | { kind: 'aligned'; start: Point; end: Point; offset: number }
  | { kind: 'diameter'; center: Point; diameter: number; angle: number; leader: number }
  | { kind: 'polyline'; points: Point[]; closed: boolean }
  | { kind: 'text'; at: Point; value: string; height: number };
export type Entity = Geometry & { id: string; layer: string };
export type Part =
  | {
      kind: 'plate';
      width: number;
      height: number;
      cornerRadius: number;
      edgeX: number;
      edgeY: number;
      holeDiameter: number;
      centerDiameter?: number;
    }
  | {
      kind: 'flange';
      outerDiameter: number;
      boreDiameter: number;
      pitchDiameter: number;
      holeDiameter: number;
      count: number;
      angle: number;
    }
  | { kind: 'sketch'; entities: Geometry[] };
export interface Drawing {
  path: string;
  revision: string;
  version: string;
  units: string;
  entities: Entity[];
  counts: Record<string, number>;
  readOnlyReason?: string;
}
/** A snapshot is for display only. Always re-read the pinned file before an edit. */
export interface CadSnapshot {
  path: string;
  revision: string;
  units: string;
  entities?: Entity[];
  changed?: string[];
  previousCircles?: Array<{ id: string; center: Point; diameter: number }>;
  pitchPrompt?: string;
  readOnly?: boolean;
}
export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
export function scalar(value: unknown, label = '尺寸', min = -1e6, max = 1e6): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)
    throw Error(label + '须在 ' + min + ' 到 ' + max + ' 之间。');
  return value;
}
export function point(value: unknown): Point {
  if (!Array.isArray(value) || value.length !== 2) throw Error('坐标需要 [x, y] 两个数值。');
  return [scalar(value[0], 'X 坐标'), scalar(value[1], 'Y 坐标')];
}
export function span(a: Point, b: Point) {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}
export function polar(center: Point, radius: number, degrees: number): Point {
  const angle = (degrees * Math.PI) / 180;
  return [center[0] + radius * Math.cos(angle), center[1] + radius * Math.sin(angle)];
}
export function dimensionPoints(start: Point, end: Point, offset: number): [Point, Point] {
  const factor = offset / span(start, end);
  const move = ([x, y]: Point): Point => [x + (start[1] - end[1]) * factor, y + (end[0] - start[0]) * factor];
  return [move(start), move(end)];
}
export function geometry(input: unknown): Geometry {
  if (!record(input)) throw Error('请提供图元类型和尺寸。');
  switch (input.kind) {
    case 'line':
    case 'aligned': {
      const start = point(input.start),
        end = point(input.end);
      if (span(start, end) < 0.0001) throw Error('起点与终点过近。');
      if (input.kind === 'line') return { kind: 'line', start, end };
      const offset = scalar(input.offset, '标注偏移');
      if (!offset) throw Error('标注偏移不能为 0。');
      return { kind: 'aligned', start, end, offset };
    }
    case 'polyline': {
      if (
        !Array.isArray(input.points) ||
        input.points.length < 2 ||
        input.points.length > 500 ||
        typeof input.closed !== 'boolean'
      )
        throw Error('多段线需要 2 到 500 个顶点和闭合标志。');
      const points = input.points.map(point);
      if (
        points.some((p, i) => i > 0 && span(p, points[i - 1]) < 0.0001) ||
        (input.closed && (points.length < 3 || span(points[0], points[points.length - 1]) < 0.0001))
      )
        throw Error('多段线不能有重复相邻点，请用闭合标志连接首尾。');
      return { kind: 'polyline', points, closed: input.closed };
    }
    case 'circle':
      return { kind: 'circle', center: point(input.center), diameter: scalar(input.diameter, '直径', 0.001) };
    case 'diameter':
      return {
        kind: 'diameter',
        center: point(input.center),
        diameter: scalar(input.diameter, '直径', 0.001),
        angle: scalar(input.angle, '标注角', -360, 360),
        leader: scalar(input.leader, '引线长度', 0)
      };
    case 'arc': {
      const startAngle = scalar(input.startAngle, '起始角', -360, 360),
        endAngle = scalar(input.endAngle, '终止角', -360, 360);
      if ((endAngle - startAngle) % 360 === 0) throw Error('圆弧需要不同的起始角和终止角。');
      return {
        kind: 'arc',
        center: point(input.center),
        radius: scalar(input.radius, '半径', 0.001),
        startAngle,
        endAngle
      };
    }
    default:
      throw Error('新图支持直线、圆、圆弧、对齐尺寸和直径标注。');
  }
}
export function partGeometry(spec: unknown): Geometry[] {
  if (!record(spec)) throw Error('缺少零件参数。');
  if (spec.kind === 'sketch') {
    if (!Array.isArray(spec.entities) || !spec.entities.length || spec.entities.length > 500)
      throw Error('请提供 1 到 500 个二维图元。');
    const items = spec.entities.map(geometry);
    for (const g of items)
      if (
        g.kind === 'diameter' &&
        !items.some(
          (s) =>
            s.kind === 'circle' && span(g.center, s.center) < 1e-6 && Math.abs(g.diameter - s.diameter) < 1e-6
        )
      )
        throw Error('直径标注必须匹配图中的圆。');
    return items;
  }
  const shapes: Geometry[] = [];
  const circle = (center: Point, diameter: number) => shapes.push({ kind: 'circle', center, diameter });
  const dimension = (center: Point, diameter: number, angle: number, leader: number) =>
    shapes.push({ kind: 'diameter', center, diameter, angle, leader });
  if (spec.kind === 'plate') {
    const hole = scalar(spec.holeDiameter, '孔径', 0);
    const centerHole = scalar(spec.centerDiameter ?? 0, '中心孔径', 0);
    const w = scalar(spec.width, '板宽', 0.1),
      h = scalar(spec.height, '板高', 0.1);
    const r = scalar(spec.cornerRadius, '圆角半径', 0);
    const x = scalar(spec.edgeX, '水平孔心边距', 0),
      y = scalar(spec.edgeY, '垂直孔心边距', 0);
    if (r * 2 >= Math.min(w, h)) throw Error('圆角半径须小于短边的一半。');
    if (
      centerHole &&
      (centerHole >= Math.min(w, h) || (hole && Math.hypot(w - 2 * x, h - 2 * y) <= centerHole + hole))
    )
      throw Error('中心孔与边界或其他孔相交，请调整孔径或边距。');
    if (
      hole &&
      (Math.min(x, y) <= hole / 2 ||
        Math.min(w - 2 * x, h - 2 * y) <= hole ||
        (x < r && y < r && Math.hypot(r - x, r - y) + hole / 2 >= r))
    )
      throw Error('安装孔与边界或其他孔相交，请调整孔径或边距。');
    const corners: Point[] = [
      [w - r, r],
      [w - r, h - r],
      [r, h - r],
      [r, r]
    ];
    corners.forEach((center, i) => {
      const begin = i * 90 - 90;
      shapes.push({
        kind: 'line',
        start: polar(corners[(i + 3) % 4], r, begin),
        end: polar(center, r, begin)
      });
      if (r) shapes.push({ kind: 'arc', center, radius: r, startAngle: begin, endAngle: begin + 90 });
    });
    if (hole) for (const px of [x, w - x]) for (const py of [y, h - y]) circle([px, py], hole);
    if (centerHole) circle([w / 2, h / 2], centerHole);
    const gap = Math.max(w, h) * 0.105;
    shapes.push(
      { kind: 'aligned', start: [0, 0], end: [w, 0], offset: -gap },
      { kind: 'aligned', start: [0, 0], end: [0, h], offset: gap }
    );
    if (hole) {
      shapes.push(
        { kind: 'aligned', start: [x, h - y], end: [w - x, h - y], offset: y + gap },
        { kind: 'aligned', start: [w - x, y], end: [w - x, h - y], offset: -x - gap }
      );
      dimension([x, y], hole, 35, gap * 1.4);
    }
    if (centerHole) dimension([w / 2, h / 2], centerHole, 30, gap);
  } else if (spec.kind === 'flange') {
    const hole = scalar(spec.holeDiameter, '孔径', 0.01);
    const outer = scalar(spec.outerDiameter, '外径', 0.1),
      bore = scalar(spec.boreDiameter, '中心孔径', 0.01);
    const pitch = scalar(spec.pitchDiameter, '分度圆直径', 0.01),
      count = scalar(spec.count, '孔数', 2, 120),
      angle = scalar(spec.angle, '起始角', -360, 360);
    if (
      !Number.isInteger(count) ||
      pitch + hole >= outer ||
      pitch - hole <= bore ||
      pitch * Math.sin(Math.PI / count) <= hole
    )
      throw Error('孔数须为整数，螺栓孔不能相交或超出法兰环。');
    const center: Point = [0, 0];
    circle(center, outer);
    circle(center, bore);
    for (let i = 0; i < count; i++) circle(polar(center, pitch / 2, angle + (360 * i) / count), hole);
    dimension(center, outer, (angle + 180 / count) % 360, outer * 0.08);
    dimension(center, bore, (angle + 90) % 360, outer * 0.08);
    dimension(polar(center, pitch / 2, angle), hole, angle, outer * 0.15);
  } else throw Error('请选择安装板、法兰或自定义图元。');
  return shapes.map(geometry);
}

export function limits(entities: Geometry[]) {
  let left = Infinity,
    bottom = Infinity,
    right = -Infinity,
    top = -Infinity;
  const add = ([x, y]: Point, r = 0) => {
    left = Math.min(left, x - r);
    bottom = Math.min(bottom, y - r);
    right = Math.max(right, x + r);
    top = Math.max(top, y + r);
  };
  for (const e of entities) {
    if (e.kind === 'line' || e.kind === 'aligned') {
      add(e.start);
      add(e.end);
      if (e.kind === 'aligned') for (const p of dimensionPoints(e.start, e.end, e.offset)) add(p);
    } else if (e.kind === 'polyline') e.points.forEach((p) => add(p));
    else if (e.kind === 'text') add(e.at, e.height);
    else if (e.kind === 'arc') {
      const sweep = (e.endAngle - e.startAngle + 720) % 360;
      for (const a of [e.startAngle, e.endAngle, 0, 90, 180, 270]) {
        if (a === e.endAngle || (a - e.startAngle + 720) % 360 <= sweep) add(polar(e.center, e.radius, a));
      }
    } else {
      add(e.center, e.diameter / 2);
      if (e.kind === 'diameter') add(polar(e.center, e.diameter / 2 + e.leader, e.angle));
    }
  }
  if (!Number.isFinite(left)) return { left: 0, bottom: 0, width: 100, height: 100 };
  return { left, bottom, width: right - left, height: top - bottom };
}
