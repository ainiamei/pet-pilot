import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import { nativeImage } from 'electron';
import type { CanvasCard, CanvasCardColor, CanvasChange, CanvasState } from '../../shared/types';

const kinds = new Set(['note', 'selection', 'answer', 'knowledge', 'screen', 'proposal']);
const colors = new Set<CanvasCardColor>(['neutral', 'blue', 'green', 'amber']);
const string = (value: unknown, limit: number) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const number = (value: unknown, min: number, max: number, fallback: number) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

export class CanvasStore {
  private readonly file: string;
  private readonly assets: string;
  private state: CanvasState = { cards: [], edges: [], viewport: { x: 64, y: 64, scale: 1 } };

  constructor(private directory: string) {
    this.file = path.join(directory, 'canvases.json');
    this.assets = path.join(directory, 'canvas-assets');
    try {
      const value = JSON.parse(fs.readFileSync(this.file, 'utf8')) as CanvasState;
      if (Array.isArray(value.cards) && Array.isArray(value.edges) && value.viewport) this.state = value;
    } catch {}
  }

  get(): CanvasState { return this.state; }

  apply(change: CanvasChange): CanvasState {
    const prior = this.state;
    let next = prior;
    switch (change.type) {
      case 'pin': {
        const item = this.createCard(change);
        next = { ...prior, cards: [...prior.cards, item] };
        break;
      }
      case 'edit': {
        const patch = change.patch;
        next = { ...prior, cards: prior.cards.map((item) => item.id !== change.id ? item : ({ ...item,
          title: patch.title === undefined ? item.title : string(patch.title, 140) || '未命名卡片',
          text: patch.text === undefined ? item.text : string(patch.text, 16_000),
          color: patch.color && colors.has(patch.color) ? patch.color : item.color,
          x: number(patch.x, -100_000, 100_000, item.x), y: number(patch.y, -100_000, 100_000, item.y),
          width: number(patch.width, 190, 900, item.width), height: number(patch.height, 130, 900, item.height)
        })) };
        break;
      }
      case 'remove': {
        const ids = new Set(change.ids);
        next = { ...prior, cards: prior.cards.filter((item) => !ids.has(item.id)),
          edges: prior.edges.filter((edge) => !ids.has(edge.source) && !ids.has(edge.target)) };
        break;
      }
      case 'connect': {
        if (change.source === change.target || prior.edges.length >= 1600 ||
            ![change.source, change.target].every((id) => prior.cards.some((item) => item.id === id)) ||
            prior.edges.some((edge) => edge.source === change.source && edge.target === change.target)) return prior;
        next = { ...prior, edges: [...prior.edges, { source: change.source, target: change.target }] };
        break;
      }
      case 'viewport': {
        const { x, y, scale } = change.viewport;
        next = { ...prior, viewport: { x: number(x, -500_000, 500_000, prior.viewport.x),
          y: number(y, -500_000, 500_000, prior.viewport.y), scale: number(scale, 0.3, 2, prior.viewport.scale) } };
        break;
      }
    }
    this.save(next);
    if (change.type === 'remove') {
      for (const item of prior.cards) {
        if (item.imageId && !next.cards.some((card) => card.imageId === item.imageId)) {
          try { fs.rmSync(path.join(this.assets, `${item.imageId}.jpg`), { force: true }); } catch {}
        }
      }
    }
    return next;
  }

  addProposal(title: string, text: string, inputs: string[]): CanvasState {
    const state = this.state;
    const known = state.cards.filter(({ id }) => inputs.includes(id));
    if (state.edges.length + known.length > 1600) throw new Error('画布连线已达到容量上限。');
    const item = this.createCard({ type: 'pin', card: { kind: 'proposal', title, text } });
    if (known.length) {
      item.x = Math.max(...known.map(({ x, width }) => x + width)) + 76;
      item.y = Math.min(...known.map(({ y }) => y));
    }
    const edges = known.map(({ id }) => ({ source: id, target: item.id }));
    this.save({ ...state, cards: [...state.cards, item], edges: [...state.edges, ...edges] });
    return this.state;
  }

  private createCard(change: Extract<CanvasChange, { type: 'pin' }>): CanvasCard {
    const { card } = change;
    if (!kinds.has(card.kind) || this.state.cards.length >= 300) throw new Error('画布卡片类型无效或已达到容量上限。');
    const imageId = change.image ? this.saveImage(change.image) : undefined;
    const height = imageId ? 265 : 210;
    const viewport = this.state.viewport;
    const startX = Math.round((60 - viewport.x) / viewport.scale), startY = Math.round((55 - viewport.y) / viewport.scale);
    let slot = 0;
    let x = startX, y = startY;
    while (this.state.cards.some((other) => x < other.x + other.width + 12 && x + 352 > other.x &&
      y < other.y + other.height + 12 && y + height + 12 > other.y)) {
      slot++;
      x = startX + (slot % 3) * 375;
      y = startY + Math.floor(slot / 3) * 290;
    }
    return { id: randomUUID(), kind: card.kind, title: string(card.title, 140) || '未命名卡片', text: string(card.text, 16_000),
      source: string(card.source, 160), ...(imageId ? { imageId } : {}),
      color: card.kind === 'proposal' ? 'green' : card.kind === 'knowledge' ? 'amber' : card.kind === 'screen' ? 'blue' : 'neutral',
      x, y, width: 340, height };
  }

  image(id: unknown): string | undefined {
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id) || !this.state.cards.some((item) => item.imageId === id)) return;
    try { return `data:image/jpeg;base64,${fs.readFileSync(path.join(this.assets, `${id}.jpg`)).toString('base64')}`; }
    catch { return; }
  }

  private saveImage(data: string) {
    if (typeof data !== 'string' || data.length > 6_000_000 || !/^data:image\/(png|jpeg|webp);base64,[a-z0-9+/=]+$/i.test(data)) {
      throw new Error('截图无法钉入画布。');
    }
    const image = nativeImage.createFromDataURL(data);
    const dimensions = image.getSize();
    if (image.isEmpty() || dimensions.width * dimensions.height > 16_000_000) throw new Error('截图尺寸超出画布限制。');
    const id = randomUUID();
    const scale = Math.min(1, 1350 / Math.max(dimensions.width, dimensions.height));
    const jpeg = image.resize({ width: Math.max(1, Math.round(dimensions.width * scale)) }).toJPEG(82);
    fs.mkdirSync(this.assets, { recursive: true });
    fs.writeFileSync(path.join(this.assets, `${id}.jpg`), jpeg, { flag: 'wx', mode: 0o600 });
    return id;
  }

  private save(state: CanvasState) {
    fs.mkdirSync(this.directory, { recursive: true });
    const temporary = `${this.file}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(temporary, this.file);
    this.state = state;
  }
}
