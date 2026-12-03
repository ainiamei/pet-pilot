import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { nativeImage, type NativeImage } from 'electron';
import type { AIModelConfig, CustomPetDraft } from '../../shared/types';
import { generateLocalImage } from '../models/offlineModels';
import type { ModelRouter } from '../agent/modelRouter';

export const PET_IMAGE_SCHEME = 'petpilot-pet';
const validId = /^ai_[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function prepareSprite(source: NativeImage, magenta: boolean): Buffer {
  const { width, height } = source.getSize();
  if (!width || !height) throw new Error('没有生成可预览的宠物图片。');
  const pixels = source.toBitmap();
  const total = width * height;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  let end = 0;
  const visit = (pixel: number) => {
    if (visited[pixel]) return;
    visited[pixel] = 1;
    const offset = pixel * 4;
    const blue = pixels[offset], green = pixels[offset + 1], red = pixels[offset + 2];
    const matte = magenta ? Math.min(red, blue) > 90 && Math.min(red, blue) - green > 40
      : green > 90 && green - Math.max(red, blue) > 45;
    if (!pixels[offset + 3] || matte) queue[end++] = pixel;
  };

  for (let x = 0; x < width; x++) {
    visit(x);
    visit((height - 1) * width + x);
  }
  for (let y = 0; y < height; y++) {
    visit(y * width);
    visit(y * width + width - 1);
  }
  for (let i = 0; i < end; i++) {
    const pixel = queue[i];
    if (pixel % width > 0) visit(pixel - 1);
    if (pixel % width < width - 1) visit(pixel + 1);
    if (pixel >= width) visit(pixel - width);
    if (pixel < total - width) visit(pixel + width);
  }

  // A rounded portrait is still usable if the model ignores the solid background.
  if (end < total * 0.12 || end > total * 0.96) {
    const radius = Math.round(Math.min(width, height) * 0.22);
    for (let y = 0; y < height; y++) {
      const dy = Math.max(radius - y, y - (height - 1 - radius), 0);
      for (let x = 0; x < width; x++) {
        const dx = Math.max(radius - x, x - (width - 1 - radius), 0);
        if (dx * dx + dy * dy > radius * radius) pixels.fill(0, (y * width + x) * 4, (y * width + x + 1) * 4);
      }
    }
    return nativeImage.createFromBitmap(pixels, { width, height }).toPNG();
  }

  for (let i = 0; i < end; i++) pixels.fill(0, queue[i] * 4, queue[i] * 4 + 4);
  let left = width;
  let top = height;
  let right = 0;
  let bottom = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!pixels[(y * width + x) * 4 + 3]) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  return nativeImage.createFromBitmap(pixels, { width, height })
    .crop({ x: left, y: top, width: right - left + 1, height: bottom - top + 1 }).toPNG();
}

export class CustomPets {
  private controller?: AbortController;
  private draft?: { id: string; png: Buffer };

  constructor(private readonly directory: string, private readonly router: ModelRouter) {}

  async generate(rawPrompt: unknown, config: AIModelConfig): Promise<CustomPetDraft> {
    const prompt = typeof rawPrompt === 'string' ? rawPrompt.trim() : '';
    if (!prompt || prompt.length > 600) throw new Error('请输入 1 至 600 字的宠物描述。');
    if (this.controller) throw new Error('正在生成宠物，请等待或取消当前生成。');
    const controller = new AbortController();
    this.controller = controller;
    const { signal } = controller;
    let directory: string | undefined;
    try {
      const visual = /[^\u0000-\u007f]/.test(prompt)
        ? (await this.router.streamChatWithTools({ ...config, modelMode: 'bundled' }, [
          { role: 'system', content: 'Translate the pet description into a short English image prompt. Preserve species, pose, colors and accessories. Output one brief English phrase only, with no notes.' },
          { role: 'user', content: prompt }
        ], [], () => {}, signal, undefined, { fastReply: true })).content.trim().slice(0, 800)
        : prompt;
      if (!visual) throw new Error('本地模型没有生成绘图提示词，请调整描述后重试。');
      directory = await mkdtemp(path.join(tmpdir(), 'petpilot-custom-pet-'));
      const magenta = /\b(?:green|emerald|lime|olive|jade)\b|绿/.test(`${prompt} ${visual}`.toLowerCase());
      const backdrop = magenta ? 'magenta' : 'green';
      const style = `single cartoon desktop mascot, full body, centered, clear silhouette, blank solid chroma ${backdrop} background, no ground or text`;
      const file = await generateLocalImage(`${visual}, ${style}`, directory, signal, config);
      const png = prepareSprite(nativeImage.createFromPath(file), magenta);
      signal.throwIfAborted();
      const id = `ai_${randomUUID()}`;
      this.draft = { id, png };
      return { id, previewUrl: `data:image/png;base64,${png.toString('base64')}` };
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
      this.controller = undefined;
    }
  }

  cancel(): void {
    this.controller?.abort(new Error('已取消生成。'));
  }

  async save<T>(id: unknown, rawName: unknown, update: (character: Record<string, unknown>) => T): Promise<T> {
    const draft = this.draft;
    if (!draft || draft.id !== id) throw new Error('预览已失效，请重新生成宠物。');
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    if (!name || name.length > 30) throw new Error('请输入 1 至 30 字的宠物名称。');
    await mkdir(this.directory, { recursive: true });
    const file = path.join(this.directory, `${draft.id}.png`);
    await writeFile(file, draft.png, { flag: 'wx', mode: 0o600 });
    try {
      const result = update({
        id: draft.id, type: 'sprite', name, emoji: '🐾', subtitle: '离线 AI 生成',
        spriteUrl: `${PET_IMAGE_SCHEME}://sprite/${draft.id}.png`, cols: 1, rows: 1
      });
      if (this.draft === draft) this.draft = undefined;
      return result;
    } catch (error) {
      await rm(file, { force: true }).catch(() => {});
      throw error;
    }
  }

  async image(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const id = url.pathname.slice(1, -4);
    if (request.method !== 'GET' || url.host !== 'sprite' || url.pathname !== `/${id}.png` ||
        url.search || url.hash || !validId.test(id)) return new Response(null, { status: 404 });
    const png = await readFile(path.join(this.directory, `${id}.png`)).catch(() => undefined);
    return png ? new Response(new Uint8Array(png), { headers: { 'Content-Type': 'image/png' } })
      : new Response(null, { status: 404 });
  }
}
