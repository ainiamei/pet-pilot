import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { MAX_PET_PARTS, PET_PART_KINDS, parsePetMotion, type PetMotionPart, type PetPartBox, type PetPartKind } from '../../../shared/petMotion';
import { actionFrame, PET_ACTIONS, type PetActionId } from '../../../shared/petActions';
import { PetMotionPlayer } from '../../shared/petMotionPlayer';

const partNames: Record<PetPartKind, string> = {
  eye: '眼睛', arm: '手臂或前爪', leg: '腿或后爪', tail: '尾巴', leaf: '叶片或枝条', ear: '耳朵', wing: '翅膀'
};
type Point = [number, number];
const previewModes = [['idle', '待机'], ['walk', '行走'], ['happy', '互动']] as const;
type PreviewMode = typeof previewModes[number][0];

export default function PetMotionEditor({ src, parts, actions, onChange }: {
  src: string;
  parts: PetMotionPart[];
  actions?: PetActionId[];
  onChange: (parts: PetMotionPart[]) => void;
}) {
  const image = useRef<HTMLImageElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const start = useRef<Point | undefined>(undefined);
  const [size, setSize] = useState<[number, number]>();
  const [mode, setMode] = useState<PreviewMode>('idle');
  const [action, setAction] = useState<PetActionId>();
  const [playback, setPlayback] = useState(0);
  const [editing, setEditing] = useState(false);
  const [kind, setKind] = useState<PetPartKind>('eye');
  const [cursor, setCursor] = useState<Point>();
  const [selection, setSelection] = useState<PetPartBox>();
  const [error, setError] = useState('');

  useEffect(() => {
    const picture = image.current;
    const output = canvas.current;
    if (!picture || !output || !size || editing || !parts.length) return;
    const context = output.getContext('2d');
    if (!context) return;
    const motion = new PetMotionPlayer(picture, parts);
    output.width = motion.canvas.width;
    output.height = motion.canvas.height;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
    let raf = 0;
    let began = 0;
    const animate = (now: number) => {
      began ||= now;
      const time = (now - began) / 1000;
      const elapsedBlink = (time + 2.3) % 3.8;
      const sequence = action && !reduce.matches ? actionFrame(action, time) : undefined;
      const frame = sequence && time < sequence.duration ? sequence : undefined;
      const posed = motion.render({
        time, motion: mode === 'walk' ? 'walk' : 'idle', happyTimer: mode === 'happy' ? 1 : 0,
        blinkDuration: frame?.blink || Math.max(0, 0.14 - elapsedBlink), partPose: frame?.parts, reducedMotion: reduce.matches
      });
      context.clearRect(0, 0, output.width, output.height);
      context.save();
      if (frame) {
        context.translate(output.width / 2, output.height / 2 - frame.lift * output.height / 170);
        context.rotate(frame.angle);
        context.scale(0.83, 0.83 * frame.scaleY);
        if (frame.glow > 0) {
          context.strokeStyle = `rgba(145, 92, 212, ${frame.glow})`;
          context.lineWidth = 2;
          context.beginPath();
          context.ellipse(0, 0, output.width * 0.5, output.height * 0.49, 0, -Math.PI, 1.8 * frame.glow);
          context.stroke();
        }
        context.translate(-output.width / 2, -output.height / 2);
      }
      context.drawImage(posed, 0, 0);
      context.restore();
      output.dataset.ready = 'true';
      if (!reduce.matches) raf = requestAnimationFrame(animate);
    };
    const observer = new IntersectionObserver(([entry]) => {
      cancelAnimationFrame(raf);
      if (entry.isIntersecting) raf = requestAnimationFrame(animate);
    });
    observer.observe(output);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [action, editing, mode, parts, playback, size, src]);

  const boxBetween = (a: Point, b: Point): PetPartBox =>
    [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
  const pointer = (event: PointerEvent<HTMLDivElement>): Point => {
    const rect = event.currentTarget.getBoundingClientRect();
    const scale = (coordinate: number, offset: number, span: number) =>
      Math.max(0, Math.min(1000, Math.round((coordinate - offset) * 1000 / span)));
    return [scale(event.clientX, rect.left, rect.width), scale(event.clientY, rect.top, rect.height)];
  };
  const finish = (end: Point) => {
    if (!start.current) return;
    const next = parsePetMotion([...parts, { kind, box: boxBetween(start.current, end) }]);
    if (next.length > parts.length) onChange(next);
    setError(next.length > parts.length ? '' : '请沿部位边缘框选，避开重复区域。');
    start.current = undefined;
    setSelection(undefined);
  };
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!editing) return;
    const point: Point = cursor ?? [500, 500];
    if (event.key === 'Enter') {
      event.preventDefault();
      if (start.current) finish(point);
      else start.current = point;
      setCursor(point);
    } else if (event.key.startsWith('Arrow')) {
      event.preventDefault();
      const step = event.shiftKey ? 45 : 12;
      const x = point[0] + (event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0);
      const y = point[1] + (event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0);
      const next: Point = [Math.max(0, Math.min(1000, x)), Math.max(0, Math.min(1000, y))];
      setCursor(next);
      if (start.current) setSelection(boxBetween(start.current, next));
    }
  };
  const markStyle = ([left, top, right, bottom]: PetPartBox) => ({
    left: left / 10 + '%', top: top / 10 + '%', width: (right - left) / 10 + '%', height: (bottom - top) / 10 + '%'
  });
  return (
    <>
      <div className="pet-preview-matte">
        <div className={editing ? 'pet-motion-image is-editing' : 'pet-motion-image'}
          style={size ? { width: Math.min(260, 168 * size[0] / size[1]), aspectRatio: size[0] / size[1] } : undefined}
          tabIndex={editing ? 0 : undefined} role={editing ? 'group' : undefined}
          aria-label={editing ? '动画部位选区。可拖动框选，或用方向键移动、回车确定两个角。' : undefined}
          onKeyDown={key}
          onPointerDown={(event) => {
            if (!editing || event.button !== 0 || parts.length >= MAX_PET_PARTS) return;
            event.preventDefault();
            event.currentTarget.focus();
            event.currentTarget.setPointerCapture(event.pointerId);
            setCursor(undefined);
            start.current = pointer(event);
          }}
          onPointerMove={(event) => start.current && setSelection(boxBetween(start.current, pointer(event)))}
          onPointerUp={(event) => editing && finish(pointer(event))}
          onPointerCancel={() => { start.current = undefined; setSelection(undefined); }}>
          <img ref={image} src={src} alt="透明背景角色"
            onLoad={(event) => setSize([event.currentTarget.naturalWidth, event.currentTarget.naturalHeight])} draggable={false} />
          {!editing && parts.length > 0 && <canvas ref={canvas} aria-label="角色动作预览" />}
          {editing && parts.map(({ kind, box }, index) =>
            <span className="pet-motion-mark" key={index} style={markStyle(box)} title={partNames[kind]} />)}
          {editing && selection && <span className="pet-motion-mark is-selection" style={markStyle(selection)} />}
          {editing && cursor && <span className="pet-motion-cursor" style={markStyle([...cursor, ...cursor])} />}
        </div>
      </div>
      <div className="pet-creator-actions pet-motion-controls">
        {!editing && parts.length > 0 && previewModes.map(([value, label]) =>
          <button type="button" className="btn" key={value} aria-pressed={!action && mode === value}
            onClick={() => { setAction(undefined); setMode(value); }}>{label}</button>)}
        <button type="button" className="btn" aria-pressed={editing} onClick={() => {
          start.current = undefined;
          setCursor(undefined);
          setSelection(undefined);
          setError('');
          setEditing(!editing);
        }}>{editing ? '预览动作' : '校准部位'}</button>
      </div>
      {!editing && parts.length > 0 && actions && actions.length > 0 && <div className="pet-creator-actions pet-motion-controls" aria-label="标志动作预览">
        {actions.map((value) => <button type="button" className="btn" key={value} aria-pressed={action === value}
          onClick={() => { setAction(value); setPlayback(playback + 1); }}>{PET_ACTIONS[value]}</button>)}
      </div>}
      {!parts.length && !editing && <p className="pet-creator-hint">未识别到可动部位，可手动标记。</p>}
      {editing && <>
        <label className="pet-motion-kind">新增部位
          <select value={kind} onChange={(event) => setKind(event.target.value as PetPartKind)}
            disabled={parts.length >= MAX_PET_PARTS}>
            {PET_PART_KINDS.map((value) => <option value={value} key={value}>{partNames[value]}</option>)}
          </select>
        </label>
        <p className="pet-creator-hint">{parts.length >= MAX_PET_PARTS ? '已标记 12 个部位。' : '在图中沿选定部位拖出方框。'}</p>
        {error && <p className="pet-creator-error" role="alert">{error}</p>}
        <ul className="pet-motion-parts">
          {parts.map((part, index) => <li key={index}>
            <button type="button" className="btn" aria-label={`移除第 ${index + 1} 个部位，${partNames[part.kind]}`}
              onClick={() => onChange(parts.filter((_, item) => item !== index))}>{partNames[part.kind]} ×</button>
          </li>)}
        </ul>
      </>}
    </>
  );
}
