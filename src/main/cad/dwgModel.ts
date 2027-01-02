import {
  dimensionPoints,
  geometry,
  limits,
  point,
  polar,
  record,
  scalar,
  span,
  type Drawing,
  type Entity,
  type Geometry,
  type Point
} from '../../shared/cad';
import { checkClearance } from './clearance';

type Fields = Record<string, unknown>;
export interface Model {
  HEADER: Fields;
  OBJECTS: Fields[];
}
export function parseModel(value: unknown): Model {
  if (
    !record(value) ||
    !record(value.HEADER) ||
    !Array.isArray(value.OBJECTS) ||
    !value.OBJECTS.every(record)
  )
    throw Error('DWG 结构不完整。');
  if (value.OBJECTS.length > 80000) throw Error('这张图的对象过多，请先拆分图纸。');
  return Object.assign(value, { HEADER: value.HEADER, OBJECTS: value.OBJECTS });
}
function handle(value: unknown) {
  if (!Array.isArray(value) || !Number.isSafeInteger(value.at(-1))) throw Error('图元编号缺失。');
  return Number(value.at(-1)).toString(16).toUpperCase();
}
function xy(value: unknown): Point {
  if (!Array.isArray(value) || (value.length === 3 && value[2] !== 0)) throw Error('不支持非平面坐标。');
  return point(value.slice(0, 2));
}
function middle(a: Point, b: Point): Point {
  return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
}
const degrees = 180 / Math.PI;
function extract(e: Fields): Geometry {
  if (e.elevation || e.thickness || e.invisible || (e.extrusion && JSON.stringify(e.extrusion) !== '[0,0,1]'))
    throw Error('非标准二维图元。');
  switch (e.entity) {
    case 'LINE':
      return geometry({ kind: 'line', start: xy(e.start), end: xy(e.end) });
    case 'CIRCLE':
      return geometry({ kind: 'circle', center: xy(e.center), diameter: scalar(e.radius) * 2 });
    case 'ARC':
      return geometry({
        kind: 'arc',
        center: xy(e.center),
        radius: e.radius,
        startAngle: (scalar(e.start_angle) * degrees) % 360,
        endAngle: (scalar(e.end_angle) * degrees) % 360
      });
    case 'LWPOLYLINE':
      if (Array.isArray(e.bulges) && e.bulges.some((v) => v !== 0)) throw Error('含弧段的多段线。');
      return geometry({ kind: 'polyline', points: e.points, closed: Boolean(Number(e.flag) & 512) });
    case 'TEXT':
      if (typeof e.text_value !== 'string' || e.text_value.length > 800 || e.rotation)
        throw Error('不支持的文字。');
      return { kind: 'text', at: xy(e.ins_pt), value: e.text_value, height: scalar(e.height, '字高', 0) };
    case 'DIMENSION_ALIGNED': {
      const start = xy(e.xline1_pt),
        end = xy(e.xline2_pt),
        def = xy(e.def_pt);
      return geometry({
        kind: 'aligned',
        start,
        end,
        offset:
          ((end[0] - start[0]) * (def[1] - start[1]) - (end[1] - start[1]) * (def[0] - start[0])) /
          span(start, end)
      });
    }
    case 'DIMENSION_DIAMETER': {
      const a = xy(e.first_arc_pt),
        b = xy(e.def_pt);
      return geometry({
        kind: 'diameter',
        center: middle(a, b),
        diameter: span(a, b),
        leader: e.leader_len,
        angle: Math.atan2(b[1] - a[1], b[0] - a[0]) * degrees
      });
    }
    default:
      throw Error('不支持的图元。');
  }
}
export function summarize(model: Model, path: string, revision: string, version: string): Drawing {
  const layers = new Map<string, string>();
  for (const item of model.OBJECTS)
    if (item.object === 'LAYER' && typeof item.name === 'string') layers.set(handle(item.handle), item.name);
  const counts: Record<string, number> = {};
  const entities: Entity[] = [];
  const seen = new Set<string>();
  let reason = '';
  for (const item of model.OBJECTS) {
    if (typeof item.entity !== 'string' || item.entity === 'BLOCK' || item.entity === 'ENDBLK') continue;
    if (!/^[A-Z0-9_]+$/.test(item.entity)) throw Error('图元类型无效。');
    counts[item.entity] = (counts[item.entity] ?? 0) + 1;
    const id = handle(item.handle);
    if (seen.has(id)) throw Error('图元编号重复，无法确定目标。');
    seen.add(id);
    if (item.entmode !== 2) {
      reason = '图纸包含块或图纸空间对象，仅预览支持的模型空间图元。';
      continue;
    }
    try {
      const shape = extract(item);
      if (item.user_text || (Array.isArray(item.block) && item.block.at(-1)))
        reason = '图纸含自定义标注文字或尺寸块，仅提供几何预览。';
      const layer = layers.get(handle(item.layer));
      if (!layer) reason = '无法核对图层，仅预览。';
      entities.push({ ...shape, id, layer: layer ?? '?' });
    } catch {
      reason = '部分图元无法可靠转写，仅预览支持的二维图元。';
    }
  }
  if (seen.size > 5000) throw Error('图元过多，请先拆分为 5000 个图元以内的图纸。');
  const unit = model.HEADER.INSUNITS;
  const units = unit === 4 ? 'mm' : unit === 1 ? 'in' : unit === 5 ? 'cm' : unit === 6 ? 'm' : '图纸单位';
  if (unit !== 4) reason = '仅允许修改单位明确为毫米的图纸。';
  if (model.OBJECTS.some((item) => item.eed || item.has_ds_data || String(item.object).includes('PROXY')))
    reason = '图纸含扩展对象，仅提供几何预览。';
  return { path, revision, version, units, entities, counts, readOnlyReason: reason || undefined };
}
function numberText(value: number) {
  return Number(scalar(value).toFixed(8)).toString();
}
function xyz(p: Point) {
  return '(' + p.map(numberText).join(' ') + ' 0)';
}
// Only validated numbers enter dwgadd's command language.
export function commands(items: Geometry[]) {
  return (
    [
      'HEADER.INSUNITS = 4',
      ...items.map((e) => {
        switch (e.kind) {
          case 'line':
            return 'line ' + xyz(e.start) + ' ' + xyz(e.end);
          case 'circle':
            return 'circle ' + xyz(e.center) + ' ' + numberText(e.diameter / 2);
          case 'arc':
            return (
              'arc ' + xyz(e.center) + ' ' + [e.radius, e.startAngle, e.endAngle].map(numberText).join(' ')
            );
          case 'polyline':
            return (
              'lwpolyline ' +
              e.points.length +
              ' (' +
              e.points.map((p) => '(' + p.map(numberText).join(' ') + ')').join(' ') +
              ')'
            );
          case 'diameter':
            return (
              'dimension_diameter ' +
              xyz(polar(e.center, -e.diameter / 2, e.angle)) +
              ' ' +
              xyz(polar(e.center, e.diameter / 2, e.angle)) +
              ' ' +
              numberText(e.leader)
            );
          case 'aligned':
            return (
              'dimension_aligned ' +
              xyz(e.start) +
              ' ' +
              xyz(e.end) +
              ' ' +
              xyz(dimensionPoints(e.start, e.end, e.offset)[0])
            );
          default:
            throw Error('不支持此类图元。');
        }
      })
    ].join('\n') + '\n'
  );
}
function point3(p: Point) {
  return [...p, 0];
}
function setShape(item: Fields, e: Geometry) {
  switch (e.kind) {
    case 'circle':
      item.center = point3(e.center);
      item.radius = e.diameter / 2;
      break;
    case 'line':
      item.start = point3(e.start);
      item.end = point3(e.end);
      break;
    case 'arc':
      item.center = point3(e.center);
      item.radius = e.radius;
      item.start_angle = e.startAngle / degrees;
      item.end_angle = e.endAngle / degrees;
      break;
    case 'polyline':
      item.points = e.points;
      item.flag = (Number(item.flag) & ~512) | (e.closed ? 512 : 0);
      break;
    case 'aligned': {
      const [a, b] = dimensionPoints(e.start, e.end, e.offset);
      item.xline1_pt = point3(e.start);
      item.xline2_pt = point3(e.end);
      item.def_pt = point3(b);
      item.text_midpt = middle(a, b);
      item.act_measurement = span(e.start, e.end);
      break;
    }
    case 'diameter':
      item.first_arc_pt = point3(polar(e.center, -e.diameter / 2, e.angle));
      item.def_pt = point3(polar(e.center, e.diameter / 2, e.angle));
      item.text_midpt = polar(e.center, e.diameter / 2 + e.leader, e.angle);
      item.act_measurement = e.diameter;
      break;
    default:
      throw Error('不支持修改此图元。');
  }
}
function modelEntities(model: Model) {
  return model.OBJECTS.filter((o) => o.entity && o.entity !== 'BLOCK' && o.entity !== 'ENDBLK');
}
export function initialize(model: Model, shapes: Geometry[]) {
  const entries = modelEntities(model);
  const types = {
    line: 'LINE',
    circle: 'CIRCLE',
    arc: 'ARC',
    polyline: 'LWPOLYLINE',
    aligned: 'DIMENSION_ALIGNED',
    diameter: 'DIMENSION_DIAMETER',
    text: 'TEXT'
  };
  if (entries.length !== shapes.length || entries.some((e, i) => e.entity !== types[shapes[i].kind]))
    throw Error('生成的图元不完整，已停止交付。');
  entries.forEach((entry, i) => setShape(entry, shapes[i]));
  const { width, height } = limits(shapes);
  const size = Math.max(width, height) / 50;
  for (const item of [model.HEADER, ...model.OBJECTS.filter((o) => o.object === 'DIMSTYLE')]) {
    Object.assign(item, {
      DIMTXT: size,
      DIMASZ: size * 0.75,
      DIMDEC: 3,
      DIMEXO: size * 0.35,
      DIMEXE: size * 0.4,
      DIMGAP: size * 0.25,
      DIMZIN: 8
    });
  }
  frame(model, shapes);
}
function frame(model: Model, shapes: Geometry[]) {
  const { left, bottom, width, height } = limits(shapes);
  model.HEADER.EXTMIN = [left, bottom, 0];
  model.HEADER.EXTMAX = [left + width, bottom + height, 0];
  for (const v of model.OBJECTS)
    if (v.object === 'VPORT' && String(v.name).toLowerCase() === '*active') {
      const aspect = typeof v.aspect_ratio === 'number' && v.aspect_ratio > 0 ? v.aspect_ratio : 1.4;
      v.VIEWCTR = [left + width / 2, bottom + height / 2];
      v.VIEWSIZE = Math.max(height, width / aspect) * 1.4;
      v.view_width = Number(v.VIEWSIZE) * aspect;
    }
}

export function editModel(model: Model, drawing: Drawing, edits: unknown) {
  if (drawing.readOnlyReason) throw Error(drawing.readOnlyReason);
  if (!Array.isArray(edits) || !edits.length || edits.length > 500)
    throw Error('请选择 1 到 500 个图元修改。');
  const byId = new Map(drawing.entities.map((e) => [e.id, e]));
  const changed = new Map<string, Geometry>();
  for (const edit of edits) {
    if (!record(edit) || typeof edit.id !== 'string' || changed.has(edit.id))
      throw Error('需要唯一的图元编号。');
    const old = byId.get(edit.id);
    if (!old || !['circle', 'line', 'arc', 'polyline'].includes(old.kind))
      throw Error('只能修改已有的圆、直线、弧或多段线。');
    const keys = Object.keys(edit).filter((k) => k !== 'id');
    if (!keys.length || keys.some((k) => k === 'kind' || k === 'layer' || !Object.hasOwn(old, k)))
      throw Error('修改字段与图元类型不符。');
    const shape = geometry({ ...old, ...edit });
    if (old.kind === 'polyline' && shape.kind === 'polyline' && shape.points.length !== old.points.length)
      throw Error('修改多段线时请保持顶点数不变。');
    changed.set(old.id, shape);
  }
  checkClearance(drawing.entities, changed);
  // Match dimensions against the immutable source, so a moved circle cannot
  // capture a second circle's dimension later in the same operation.
  const same = (a: Point, b: Point) => span(a, b) < 1e-6;
  for (const dim of drawing.entities) {
    if (dim.kind === 'diameter') {
      const circles = drawing.entities.filter(
        (e) => e.kind === 'circle' && same(dim.center, e.center) && Math.abs(dim.diameter - e.diameter) < 1e-6
      );
      if (!circles.some((c) => changed.has(c.id))) continue;
      if (circles.length !== 1) throw Error('重合圆的直径标注不明确，请先分离图元。');
      const next = changed.get(circles[0].id);
      if (next?.kind === 'circle')
        changed.set(dim.id, { ...dim, center: next.center, diameter: next.diameter });
    } else if (dim.kind === 'aligned') {
      const update = (p: Point) => {
        const moves: Point[] = [];
        for (const [id, next] of changed) {
          const old = byId.get(id);
          if (next.kind === 'circle' && old?.kind === 'circle' && same(old.center, p))
            moves.push(next.center);
          if (next.kind === 'line' && old?.kind === 'line') {
            if (same(old.start, p)) moves.push(next.start);
            if (same(old.end, p)) moves.push(next.end);
          }
        }
        const to = moves[0] ?? p;
        const stationaryAnchor = (e: Entity) => {
          if (changed.has(e.id)) return false;
          if (e.kind === 'circle') return same(e.center, p);
          if (e.kind === 'line') return same(e.start, p) || same(e.end, p);
          return e.kind === 'polyline' && e.points.some((vertex) => same(vertex, p));
        };
        if (!same(to, p) && drawing.entities.some(stationaryAnchor)) {
          throw Error('尺寸参照点同时属于未移动的图元，无法确认标注应跟随哪一处。');
        }
        if (moves.some((v) => !same(v, to))) throw Error('尺寸参照点的移动方向不一致。');
        return to;
      };
      const start = update(dim.start),
        end = update(dim.end);
      if (!same(start, dim.start) || !same(end, dim.end)) {
        // For parallel changes keep the dimension line on its original baseline.
        // With a rotated reference, retain the original perpendicular distance.
        const length = span(dim.start, dim.end);
        const dx = (dim.end[0] - dim.start[0]) / length,
          dy = (dim.end[1] - dim.start[1]) / length;
        const shift = (p: Point, q: Point) => dx * (q[1] - p[1]) - dy * (q[0] - p[0]);
        const perpendicular = shift(dim.start, start);
        const offset = dim.offset - perpendicular;
        const parallel = Math.abs(perpendicular - shift(dim.end, end)) < 1e-6;
        changed.set(
          dim.id,
          geometry({ ...dim, start, end, offset: parallel && offset * dim.offset > 0 ? offset : dim.offset })
        );
      }
    }
  }
  for (const item of modelEntities(model)) {
    const shape = changed.get(handle(item.handle));
    if (shape) setShape(item, shape);
  }
  frame(
    model,
    drawing.entities.map((e) => changed.get(e.id) ?? e)
  );
  return changed;
}

function matches(a: unknown, b: unknown, key = ''): boolean {
  if (typeof a === 'number' && typeof b === 'number') {
    const difference = Math.abs(a - b);
    return (
      difference < 1e-6 || ((key.endsWith('Angle') || key === 'angle') && Math.abs(difference - 360) < 1e-6)
    );
  }
  if (Array.isArray(a))
    return Array.isArray(b) && b.length === a.length && a.every((v, i) => matches(v, b[i]));
  if (record(a)) return record(b) && Object.keys(a).every((k) => matches(a[k], b[k], k));
  return a === b;
}
export function verifyDrawing(expected: Drawing, actual: Drawing) {
  const found = new Map(actual.entities.map((e) => [e.id, e]));
  if (
    actual.version !== 'AC1015' ||
    actual.units !== 'mm' ||
    actual.readOnlyReason ||
    expected.entities.length !== actual.entities.length ||
    !expected.entities.length ||
    expected.entities.some((e) => !matches(e, found.get(e.id)))
  )
    throw Error('回读时图元、尺寸、图层或单位不一致，未保存文件。');
}

/** Compare directly against the immutable edit plan, including linked dimensions. */
export function verifyEdits(changed: Map<string, Geometry>, actual: Drawing) {
  const saved = new Map(actual.entities.map((e) => [e.id, e]));
  for (const [id, geometry] of changed) {
    if (!matches(geometry, saved.get(id))) throw Error('图元 #' + id + ' 与修订要求不一致，未保存文件。');
  }
}

/** Geometric endpoints alone cannot prove that the displayed measurement was refreshed. */
export function verifyDimensions(expected: Model, saved: Model) {
  const actual = new Map(modelEntities(saved).map((e) => [handle(e.handle), e]));
  for (const e of modelEntities(expected)) {
    if (e.entity !== 'DIMENSION_DIAMETER' && e.entity !== 'DIMENSION_ALIGNED') continue;
    const found = actual.get(handle(e.handle));
    if (
      !found ||
      !matches(e.act_measurement, found.act_measurement) ||
      !matches(e.text_midpt, found.text_midpt)
    ) {
      throw Error('回读时尺寸数值或标注文字位置不符，未保存文件。');
    }
  }
}
