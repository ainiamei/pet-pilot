import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import type { CanvasCard, CanvasCardColor, CanvasChange, CanvasState } from '../../../shared/types';
import './canvasStudio.css';

const labels = { note: '笔记', selection: '划词', answer: '会话回复', knowledge: '知识库', screen: '伴读截图', proposal: '方案' };
const colors: Record<CanvasCardColor, string> = { neutral: '默认', blue: '蓝色', green: '绿色', amber: '琥珀色' };
const initial: CanvasState = { cards: [], edges: [], viewport: { x: 64, y: 64, scale: 1 } };
type Gesture = { kind: 'pan' | 'select' | 'move' | 'resize'; startX: number; startY: number; card?: CanvasCard; moved?: boolean };

function edgePath(source: CanvasCard, target: CanvasCard) {
  const sx = source.x + source.width, sy = source.y + source.height / 2;
  const tx = target.x, ty = target.y + target.height / 2;
  const gap = Math.max(48, Math.abs(tx - sx) / 3);
  return `M${sx} ${sy} C${sx + gap} ${sy} ${tx - gap} ${ty} ${tx} ${ty}`;
}

function CardImage({ id }: { id: string }) {
  const [source, setSource] = useState('');
  useEffect(() => {
    let pending = true;
    void window.pilotAPI.canvasImage(id).then((image: string) => { if (pending) setSource(image); }).catch(() => {});
    return () => { pending = false; };
  }, [id]);
  return source ? <img className="canvas-card-image" loading="lazy" src={source} alt="资料截图" draggable={false} /> : null;
}

export default function CanvasStudioTab() {
  const [canvas, setCanvas] = useState<CanvasState>(initial);
  const [selected, setSelected] = useState<string[]>([]);
  const [editing, setEditing] = useState<CanvasCard>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const plane = useRef<HTMLDivElement>(null);
  const rectangle = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | undefined>(undefined);
  const camera = useRef(initial.viewport);
  const frame = useRef(0);
  const saveWheel = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [zoom, setZoom] = useState(1);

  async function change(input: CanvasChange) {
    try { const value: CanvasState = await window.pilotAPI.changeCanvas(input); setCanvas(value); return value; }
    catch (error) { setNotice((error as Error).message); return; }
  }

  function paint(view = camera.current) {
    if (plane.current) plane.current.style.transform = `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})`;
    if (grid.current) grid.current.style.transform = `translate3d(${view.x % 20}px, ${view.y % 20}px, 0)`;
  }

  useEffect(() => {
    let alive = true;
    const update = (value: CanvasState) => { if (alive) { setCanvas(value); setLoaded(true); } };
    const dispose = window.pilotAPI.onCanvasUpdate(update);
    void window.pilotAPI.getCanvas().then(update).catch((error: Error) => { if (alive) setNotice(error.message); });
    return () => { alive = false; dispose?.(); cancelAnimationFrame(frame.current); clearTimeout(saveWheel.current); };
  }, []);

  useLayoutEffect(() => {
    if (!gesture.current && !saveWheel.current) {
      camera.current = canvas.viewport;
      setZoom(canvas.viewport.scale);
      paint();
    }
  }, [canvas.viewport]);

  function updateZoom(factor: number, x = (stage.current?.clientWidth ?? 0) / 2, y = (stage.current?.clientHeight ?? 0) / 2) {
    const before = camera.current;
    const scale = Math.min(2, Math.max(0.3, before.scale * factor));
    const ratio = scale / before.scale;
    camera.current = { x: x - (x - before.x) * ratio, y: y - (y - before.y) * ratio, scale };
    paint();
    setZoom(scale);
    clearTimeout(saveWheel.current);
    saveWheel.current = setTimeout(() => {
      saveWheel.current = undefined;
      void change({ type: 'viewport', viewport: camera.current });
    }, 240);
  }

  useEffect(() => {
    const element = stage.current;
    const wheel = (event: WheelEvent) => {
      if (event.target instanceof HTMLElement && event.target.closest('.canvas-card-body') && !event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const bounds = element!.getBoundingClientRect();
      updateZoom(Math.exp(-event.deltaY * 0.0015), event.clientX - bounds.left, event.clientY - bounds.top);
    };
    element?.addEventListener('wheel', wheel, { passive: false });
    return () => element?.removeEventListener('wheel', wheel);
  }, []);

  function pointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 && event.button !== 1) return;
    if (!(event.target instanceof Element) || event.target.closest('input,textarea,select,button')) return;
    const node = event.target.closest<HTMLElement>('[data-card]');
    const card = canvas.cards.find((item) => item.id === node?.dataset.card);
    if (card && !event.shiftKey && !event.target.closest('[data-move],[data-resize]')) return;
    if (card && event.shiftKey) { setSelected((items) => items.includes(card.id) ? items.filter((id) => id !== card.id) : [...items, card.id]); return; }
    gesture.current = { kind: card ? (event.target.closest('[data-resize]') ? 'resize' : 'move') : event.shiftKey ? 'select' : 'pan',
      startX: event.clientX, startY: event.clientY, card };
    if (card) setSelected([card.id]);
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function pointerMove(event: PointerEvent<HTMLDivElement>) {
    const active = gesture.current;
    if (!active) return;
    const dx = event.clientX - active.startX, dy = event.clientY - active.startY;
    if (!active.moved && Math.hypot(dx, dy) < 3) return;
    active.moved = true;
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      if (active.kind === 'pan') paint({ ...camera.current, x: camera.current.x + dx, y: camera.current.y + dy });
      if (active.kind === 'select' && rectangle.current) {
        const box = stage.current!.getBoundingClientRect();
        Object.assign(rectangle.current.style, { display: 'block', left: `${Math.min(active.startX, active.startX + dx) - box.left}px`,
          top: `${Math.min(active.startY, active.startY + dy) - box.top}px`, width: `${Math.abs(dx)}px`, height: `${Math.abs(dy)}px` });
      }
      if (active.card && plane.current) {
        const card = active.card;
        const visual = plane.current.querySelector<HTMLElement>(`[data-card="${card.id}"]`);
        const patch = cardPatch(active, dx, dy);
        if (visual) {
          Object.assign(visual.style, Object.fromEntries(Object.entries(patch).map(([key, value]) =>
            [key === 'x' ? 'left' : key === 'y' ? 'top' : key, `${value}px`])));
          const moved = { ...card, ...patch };
          for (const edge of canvas.edges.filter(({ source, target }) => source === card.id || target === card.id)) {
            const lookup = (id: string) => id === card.id ? moved : canvas.cards.find((item) => item.id === id);
            const source = lookup(edge.source), target = lookup(edge.target);
            if (source && target) plane.current.querySelector(`[data-edge="${edge.source}-${edge.target}"]`)?.setAttribute('d', edgePath(source, target));
          }
        }
      }
    });
  }

  function cardPatch(active: Gesture, dx: number, dy: number) {
    const card = active.card!;
    const scale = camera.current.scale;
    return active.kind === 'resize' ? { width: Math.max(190, Math.min(900, card.width + dx / scale)),
      height: Math.max(130, Math.min(900, card.height + dy / scale)) } : { x: card.x + dx / scale, y: card.y + dy / scale };
  }

  function pointerEnd(event: PointerEvent<HTMLDivElement>) {
    cancelAnimationFrame(frame.current);
    const active = gesture.current;
    gesture.current = undefined;
    if (rectangle.current) rectangle.current.style.display = 'none';
    if (!active || event.type === 'pointercancel') { paint(); return; }
    const dx = event.clientX - active.startX, dy = event.clientY - active.startY;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (!active.moved) { if (!active.card) setSelected([]); return; }
    if (active.card) { void change({ type: 'edit', id: active.card.id, patch: cardPatch(active, dx, dy) }); return; }
    if (active.kind === 'pan') {
      camera.current = { ...camera.current, x: camera.current.x + dx, y: camera.current.y + dy };
      paint();
      void change({ type: 'viewport', viewport: camera.current });
    } else {
      const stageBox = stage.current!.getBoundingClientRect();
      const viewport = camera.current;
      const left = (Math.min(active.startX, event.clientX) - stageBox.left - viewport.x) / viewport.scale;
      const top = (Math.min(active.startY, event.clientY) - stageBox.top - viewport.y) / viewport.scale;
      const right = left + Math.abs(dx) / viewport.scale, bottom = top + Math.abs(dy) / viewport.scale;
      setSelected(canvas.cards.filter((card) => card.x < right && card.x + card.width > left && card.y < bottom && card.y + card.height > top).map(({ id }) => id));
    }
  }

  async function run(action: 'synthesize' | 'parallel') {
    setBusy(true);
    setNotice(action === 'synthesize' ? '正在整合所选资料…' : '正在创建并行任务…');
    try {
      const result = await window.pilotAPI.canvasSelection(action, selected);
      if (!result.ok) throw new Error(result.error);
      if (result.state) setCanvas(result.state);
      setNotice(action === 'synthesize' ? '已生成带来源连线的方案。' : '已派发到并行看板。');
    } catch (error) { setNotice((error as Error).message); }
    finally { setBusy(false); }
  }

  const byId = new Map(canvas.cards.map((card) => [card.id, card]));
  return <section className="canvas-studio" aria-label="灵感画布">
    <div className="canvas-tools">
      <button type="button" className="btn btn-primary" disabled={!loaded} onClick={async () => {
        const next = await change({ type: 'pin', card: { kind: 'note', title: '新笔记', text: '' } });
        const card = next?.cards.at(-1);
        if (card) { setSelected([card.id]); setEditing(card); }
      }}>新建笔记</button>
      <button type="button" className="btn btn-ghost" disabled={selected.length !== 2}
        onClick={() => void change({ type: 'connect', source: selected[0], target: selected[1] })}>连接所选</button>
      <button type="button" className="btn btn-ghost" disabled={selected.length < 2 || selected.length > 12 || busy} onClick={() => void run('synthesize')}>融合成方案</button>
      <button type="button" className="btn btn-ghost" disabled={selected.length < 2 || selected.length > 12 || busy} onClick={() => void run('parallel')}>转为并行任务</button>
      <div className="canvas-zoom" aria-label="画布缩放">
        <button type="button" className="btn btn-ghost" aria-label="缩小" onClick={() => updateZoom(0.8)}>−</button>
        <span>{Math.round(zoom * 100)}%</span>
        <button type="button" className="btn btn-ghost" aria-label="放大" onClick={() => updateZoom(1.25)}>+</button>
        <button type="button" className="btn btn-ghost" onClick={() => void change({ type: 'viewport', viewport: initial.viewport })}>重置</button>
      </div>
    </div>
    <div ref={stage} className="canvas-stage" onPointerDown={pointerDown} onPointerMove={pointerMove}
      onPointerUp={pointerEnd} onPointerCancel={pointerEnd}>
      <div className="canvas-grid" ref={grid} aria-hidden="true" />
      <div ref={plane} className="canvas-plane">
        <svg className="canvas-edges" aria-hidden="true"><defs><marker id="canvas-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto">
          <path d="M0 0 L10 5 L0 10 z" /></marker></defs>
          {canvas.edges.map(({ source, target }) => byId.has(source) && byId.has(target) && <path key={`${source}-${target}`} data-edge={`${source}-${target}`}
            d={edgePath(byId.get(source)!, byId.get(target)!)} markerEnd="url(#canvas-arrow)" />)}
        </svg>
        {canvas.cards.map((card) => <article key={card.id} data-card={card.id} data-color={card.color} className="canvas-card"
          data-selected={selected.includes(card.id)} style={{ left: card.x, top: card.y, width: card.width, height: card.height } as CSSProperties}>
          <header data-move><strong>{card.title}</strong><button type="button" className="link-btn" onClick={() => setEditing(card)} aria-label={`编辑 ${card.title}`}>编辑</button></header>
          <div className="canvas-card-body">{card.imageId && <CardImage id={card.imageId} />}{card.text && <p>{card.text}</p>}</div>
          <footer><span>{labels[card.kind]}{card.source ? ` · ${card.source}` : ''}</span>
            <button type="button" className="link-btn" aria-pressed={selected.includes(card.id)}
              onClick={() => setSelected((current) => current.includes(card.id) ? current.filter((id) => id !== card.id) : [...current, card.id])}>选中</button></footer>
          <div className="canvas-resize" data-resize />
        </article>)}
      </div>
      <div className="canvas-selection-rect" ref={rectangle} />
      {loaded && !canvas.cards.length && <div className="canvas-empty"><h2>从一张资料卡开始</h2>
        <p>新建笔记，或把划词、知识库片段、截图和对话回复钉到这里。</p></div>}
    </div>
    {editing && <form className="canvas-editor" onSubmit={async (event) => {
      event.preventDefault();
      const { id, title, text, color } = editing;
      if (await change({ type: 'edit', id, patch: { title, text, color } })) setEditing(undefined);
    }}>
      <label className="form-field">标题<input required maxLength={140} value={editing.title} onChange={(event) => setEditing({ ...editing, title: event.target.value })} /></label>
      <label className="form-field">正文<textarea rows={6} maxLength={16000} value={editing.text} onChange={(event) => setEditing({ ...editing, text: event.target.value })} /></label>
      <label className="form-field">颜色<select value={editing.color} onChange={(event) => setEditing({ ...editing, color: event.target.value as CanvasCardColor })}>
        {Object.entries(colors).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
      <button type="button" className="btn btn-ghost" onClick={() => setEditing(undefined)}>取消</button>
      <button type="button" className="btn btn-ghost" onClick={async () => {
        if (await change({ type: 'remove', ids: [editing.id] })) { setSelected((current) => current.filter((id) => id !== editing.id)); setEditing(undefined); }
      }}>删除</button>
      <button type="submit" className="btn btn-primary">保存</button>
    </form>}
    <div className="canvas-status" role="status">{notice || (selected.length ? `已选 ${selected.length} 张卡片` : '拖动空白处平移，滚轮缩放，按住 Shift 框选。')}</div>
  </section>;
}
