import { polar, span, type Entity, type Geometry, type Point } from '../../shared/cad';

type Circle = Extract<Geometry, { kind: 'circle' }>;
type Arc = Extract<Geometry, { kind: 'arc' }>;
interface Motion {
  start: Point;
  end: Point;
  r0: number;
  r1: number;
}
const tolerance = 1e-6;
const subtract = (a: Point, b: Point): Point => [a[0] - b[0], a[1] - b[1]];
const cross = (a: Point, b: Point) => a[0] * b[1] - a[1] * b[0];
const dot = (a: Point, b: Point) => a[0] * b[0] + a[1] * b[1];
const norm = (v: Point) => Math.hypot(v[0], v[1]);
const interpolate = (a: number, b: number, t: number) => a + (b - a) * t;
const at = (m: Motion, t: number): Point => [
  interpolate(m.start[0], m.end[0], t),
  interpolate(m.start[1], m.end[1], t)
];

function conflict(): never {
  throw Error('移动或调整直径会碰到或越过其他轮廓，请检查孔距和边距。');
}

// In relative coordinates the squared separation minus the squared sum of
// radii is quadratic. Its endpoints and its interior minimum cover the sweep.
function disjoint(m: Motion) {
  const r0 = m.r0 + tolerance,
    r1 = m.r1 + tolerance;
  if (norm(m.start) <= r0 || norm(m.end) <= r1) conflict();
  const velocity = subtract(m.end, m.start);
  const dr = r1 - r0;
  const a = dot(velocity, velocity) - dr * dr;
  if (a <= 0) return;
  const t = (r0 * dr - dot(m.start, velocity)) / a;
  if (t > 0 && t < 1 && norm(at(m, t)) <= interpolate(r0, r1, t)) conflict();
}

function circles(a: Motion, b: Motion) {
  const start = subtract(a.start, b.start);
  const end = subtract(a.end, b.end);
  // Containment must be preserved. The norm of linear motion is convex,
  // so the two endpoint bounds imply the same bound throughout the move.
  if (norm(start) + tolerance < Math.abs(a.r0 - b.r0)) {
    if (norm(end) + tolerance >= Math.sign(a.r0 - b.r0) * (a.r1 - b.r1)) conflict();
  } else disjoint({ start, end, r0: a.r0 + b.r0, r1: a.r1 + b.r1 });
}

function relative(m: Motion, point: Point): Motion {
  return { ...m, start: subtract(m.start, point), end: subtract(m.end, point) };
}

function endpoint(m: Motion, p: Point) {
  const allowed = span(m.start, p) < m.r0 - tolerance;
  if (allowed) {
    if (span(m.end, p) >= m.r1 - tolerance) conflict();
  } else disjoint(relative(m, p));
  return allowed;
}

function segment(m: Motion, p: Point, q: Point) {
  const inside = endpoint(m, p);
  if (endpoint(m, q) !== inside) conflict();
  if (inside) return;
  const v = subtract(q, p);
  const length = norm(v);
  if (!length) return;
  const axis: Point = [v[0] / length, v[1] / length];
  const { start, end } = relative(m, p);
  const x = dot(axis, start),
    y = dot(axis, end);
  if (Math.min(x, y) > length || Math.max(x, y) < 0) return;
  // Clip to times where the perpendicular foot lies on the finite segment.
  const t0 = x === y ? 0 : Math.max(0, Math.min(-x / (y - x), (length - x) / (y - x)));
  const t1 = x === y ? 1 : Math.min(1, Math.max(-x / (y - x), (length - x) / (y - x)));
  const d0 = cross(axis, start),
    d1 = cross(axis, end);
  const side = Math.sign(interpolate(d0, d1, t0));
  for (const t of [t0, t1])
    if (side * interpolate(d0, d1, t) <= interpolate(m.r0, m.r1, t) + tolerance) conflict();
}

function arc(m: Motion, edge: Arc) {
  const first = polar([0, 0], 1, edge.startAngle),
    last = polar([0, 0], 1, edge.endAngle);
  const inside = endpoint(m, polar(edge.center, edge.radius, edge.startAngle));
  if (endpoint(m, polar(edge.center, edge.radius, edge.endAngle)) !== inside) conflict();
  const local = relative(m, edge.center);
  const sweep = (edge.endAngle - edge.startAngle + 720) % 360;
  const inSweep = (v: Point) =>
    ((Math.atan2(v[1], v[0]) * 180) / Math.PI - edge.startAngle + 720) % 360 <= sweep;
  if (inside) {
    // The farthest arc point can also lie opposite the centre direction.
    for (const [v, r] of [
      [local.start, m.r0],
      [local.end, m.r1]
    ] as const)
      if (inSweep([-v[0], -v[1]]) && norm(v) + edge.radius + tolerance >= r) conflict();
    return;
  }
  // Between successive crossings of the endpoint rays the closest point is
  // always either an endpoint (already checked) or a point on the full circle.
  const times = [0, 1];
  for (const axis of [first, last]) {
    const x = cross(axis, local.start),
      y = cross(axis, local.end);
    if (x * y < 0) times.push(x / (x - y));
  }
  times.sort((a, b) => a - b);
  for (let i = 1; i < times.length; i++) {
    const lo = times[i - 1],
      hi = times[i];
    if (hi === lo || !inSweep(at(local, (hi + lo) / 2))) continue;
    circles(
      {
        start: at(local, lo),
        end: at(local, hi),
        r0: interpolate(m.r0, m.r1, lo),
        r1: interpolate(m.r0, m.r1, hi)
      },
      { start: [0, 0], end: [0, 0], r0: edge.radius, r1: edge.radius }
    );
  }
}

/** Test actual simultaneous movement, including intervening geometry. */
export function checkClearance(entities: Entity[], changes: Map<string, Geometry>) {
  const motion = (c: Circle & { id: string }): Motion => {
    const next = changes.get(c.id) ?? c;
    if (next.kind !== 'circle') throw Error('圆的类型已变化。');
    return { start: c.center, end: next.center, r0: c.diameter / 2, r1: next.diameter / 2 };
  };
  for (const before of entities) {
    if (before.kind !== 'circle' || !changes.has(before.id)) continue;
    const m = motion(before);
    for (const e of entities) {
      if (e.id === before.id) continue;
      if (e.kind === 'circle') {
        if (!changes.has(e.id) || before.id < e.id) circles(m, motion(e));
      } else if (e.kind === 'line') segment(m, e.start, e.end);
      else if (e.kind === 'polyline') {
        for (let i = 1; i < e.points.length; i++) segment(m, e.points[i - 1], e.points[i]);
        if (e.closed) segment(m, e.points[e.points.length - 1], e.points[0]);
      } else if (e.kind === 'arc') arc(m, e);
    }
  }
}
