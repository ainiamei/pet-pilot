import { useId, useState } from 'react';
import {
  dimensionPoints,
  limits,
  polar,
  span,
  type CadSnapshot,
  type Entity,
  type Point
} from '../../../shared/cad';
import './cadPreview.css';

const number = (value: number) => String(Number(value.toFixed(6)));
const coordinates = (p: Point) => p.map(number).join(', ');
const line = (a: Point, b: Point) => <line x1={a[0]} y1={-a[1]} x2={b[0]} y2={-b[1]} />;

function shape(entity: Entity, size: number) {
  const e = entity;
  switch (e.kind) {
    case 'circle':
      return <circle cx={e.center[0]} cy={-e.center[1]} r={e.diameter / 2} />;
    case 'line':
      return line(e.start, e.end);
    case 'polyline': {
      const points = e.points.map(([x, y]) => x + ',' + -y).join(' ');
      return e.closed ? <polygon points={points} /> : <polyline points={points} />;
    }
    case 'arc': {
      const a = polar(e.center, e.radius, e.startAngle);
      const b = polar(e.center, e.radius, e.endAngle);
      const large = (e.endAngle - e.startAngle + 720) % 360 > 180 ? 1 : 0;
      return <path d={['M', a[0], -a[1], 'A', e.radius, e.radius, 0, large, 0, b[0], -b[1]].join(' ')} />;
    }
    case 'text':
      return (
        <text x={e.at[0]} y={-e.at[1]} fontSize={e.height}>
          {e.value}
        </text>
      );
    case 'aligned': {
      const [a, b] = dimensionPoints(e.start, e.end, e.offset);
      const angle = (Math.atan2(a[1] - b[1], b[0] - a[0]) * 180) / Math.PI;
      return (
        <g className="cad-dimension">
          {line(e.start, a)}
          {line(e.end, b)}
          {line(a, b)}
          <text
            textAnchor="middle"
            fontSize={size}
            transform={
              'translate(' + (a[0] + b[0]) / 2 + ' ' + -(a[1] + b[1]) / 2 + ') rotate(' + angle + ')'
            }
            y={-size * 0.25}
          >
            {number(span(a, b))}
          </text>
        </g>
      );
    }
    case 'diameter': {
      const end = polar(e.center, e.diameter / 2 + e.leader, e.angle);
      return (
        <g className="cad-dimension">
          {line(polar(e.center, -e.diameter / 2, e.angle), end)}
          <text x={end[0]} y={-end[1] - size * 0.22} fontSize={size} textAnchor="middle">
            Ø{number(e.diameter)}
          </text>
        </g>
      );
    }
  }
}

interface Props {
  snapshot: CadSnapshot;
  onPick?: (instruction: string) => void;
}
export function CadPreview({ snapshot, onPick }: Props) {
  const label = useId();
  const [picked, setPicked] = useState('');
  const [compare, setCompare] = useState(false);
  const { entities, changed, units, previousCircles } = snapshot;
  if (!entities?.length)
    return <p className="cad-note">当前图纸超出内嵌预览范围，或没有可显示的二维图元。</p>;
  const circles = entities.filter((e) => e.kind === 'circle');
  const active = circles.find((e) => e.id === picked);
  const { left, bottom, width, height } = limits([
    ...entities,
    ...(previousCircles ?? []).map((e) => ({ ...e, kind: 'circle' as const }))
  ]);
  const extent = Math.max(width, height, 0.001);
  const size = extent / 33;
  const pad = size * 3;
  const viewBox = [left - pad, -bottom - height - pad, width + 2 * pad, height + 2 * pad].join(' ');
  const selectable = Boolean(onPick && !snapshot.readOnly && circles.length);
  const highlighted = new Set(active ? [active.id] : changed);
  const describe = (e: (typeof circles)[number]) =>
    '#' + e.id + ' · (' + coordinates(e.center) + ') · Ø' + number(e.diameter);
  return (
    <figure className="cad-preview">
      <figcaption id={label}>
        <span>{snapshot.path.split(/[\\/]/u).pop()}</span>
        <span>二维预览 · {units}</span>
      </figcaption>
      <svg viewBox={viewBox} role="img" aria-labelledby={label} preserveAspectRatio="xMidYMid meet">
        {entities.map((e) => (
          <g
            key={e.id}
            data-entity={e.id}
            className={highlighted.has(e.id) ? 'cad-active' : undefined}
            onClick={selectable && e.kind === 'circle' ? () => setPicked(e.id) : undefined}
          >
            <title>{e.kind === 'circle' ? describe(e) : '#' + e.id + ' · ' + e.layer}</title>
            {shape(e, size)}
          </g>
        ))}
        {compare && (
          <g className="cad-original" aria-hidden="true">
            {previousCircles?.map((e) => (
              <circle key={e.id} cx={e.center[0]} cy={-e.center[1]} r={e.diameter / 2} />
            ))}
          </g>
        )}
      </svg>
      {changed?.length ? (
        <div className="cad-changes">
          <span>
            已修改 {changed.length} 处 ·{' '}
            {changed
              .slice(0, 6)
              .map((id) => '#' + id)
              .join('、')}
            {changed.length > 6 ? ' 等' : ''}
          </span>
          {previousCircles?.length ? (
            <label>
              <input
                type="checkbox"
                checked={compare}
                onChange={(event) => setCompare(event.target.checked)}
              />
              虚线显示原轮廓
            </label>
          ) : null}
        </div>
      ) : null}
      {selectable && snapshot.pitchPrompt && (
        <div className="cad-controls">
          <span>选择要修改的孔距</span>
          <button type="button" className="btn btn-ghost" onClick={() => onPick?.('横向孔距')}>
            横向孔距
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => onPick?.('纵向孔距')}>
            纵向孔距
          </button>
        </div>
      )}
      {selectable && !snapshot.pitchPrompt && (
        <div className="cad-controls">
          <select
            value={picked}
            aria-label="按图元编号、圆心和直径选择圆"
            onChange={(event) => setPicked(event.target.value)}
          >
            <option value="">选择圆 · 编号 / 圆心 / 直径</option>
            {circles.map((e) => (
              <option key={e.id} value={e.id}>
                {describe(e)}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={!active}
            onClick={() => {
              if (active)
                onPick?.('把图元 #' + active.id + ' 的直径从 ' + number(active.diameter) + ' mm 改为 ');
            }}
          >
            填入修改指令
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={!active}
            onClick={() => {
              if (active) onPick?.('把图元 #' + active.id + ' 的圆心移到 ');
            }}
          >
            移动圆心
          </button>
        </div>
      )}
    </figure>
  );
}
