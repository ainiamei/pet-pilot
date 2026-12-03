import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { nativeImage, type NativeImage } from 'electron';
import type { AIModelConfig, CustomPetDraft, CustomPetProgress } from '../../shared/types';
import { generateLocalImage } from '../models/offlineModels';
import type { ModelRouter } from '../agent/modelRouter';
import { cutOutPet } from './petCutout';
import { segmentPet } from './petSegmentation';
import { detectPetMotion } from './petMotionDetection';
import { parsePetMotion } from '../../shared/petMotion';

export const PET_IMAGE_SCHEME = 'petpilot-pet';
const validId = /^ai_[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const spriteUrl = (asset: string) => `${PET_IMAGE_SCHEME}://sprite/${asset}.png`;
const dataUrl = (png: Buffer) => `data:image/png;base64,${png.toString('base64')}`;

function spriteAsset(url: unknown) {
  if (typeof url !== 'string') return;
  const asset = /^petpilot-pet:\/\/sprite\/([a-z0-9_-]+)\.png$/.exec(url)?.[1];
  if (asset && validId.test(asset.replace(/-cutout-[a-f0-9]{8}$/, ''))) return asset;
}

async function prepareSprite(source: NativeImage, signal?: AbortSignal): Promise<Buffer> {
  if (source.isEmpty()) throw new Error('没有生成可预览的宠物图片。');
  const { width, height } = source.getSize();
  let cutout = cutOutPet(source.toBitmap(), width, height);
  if (!cutout) {
    try {
      cutout = await segmentPet(source, signal);
    } catch {
      signal?.throwIfAborted();
      throw new Error('本地轮廓模型无法运行。请检查是否已安装完整离线版。');
    }
  }
  if (!cutout) throw new Error('未能分离角色轮廓。请让角色与背景颜色形成对比，并尝试重新生成。');
  return nativeImage.createFromBitmap(cutout.pixels, { width, height }).crop(cutout.crop).toPNG();
}

export class CustomPets {
  private active?: { requestId: string; controller: AbortController };
  private draft?: { id: string; png: Buffer };

  constructor(private readonly directory: string, private readonly router: ModelRouter) {}

  async generate(rawPrompt: unknown, config: AIModelConfig, requestId: string,
    emit: (event: CustomPetProgress) => void): Promise<CustomPetDraft> {
    const prompt = typeof rawPrompt === 'string' ? rawPrompt.trim() : '';
    if (!prompt || prompt.length > 600) throw new Error('请输入 1 至 600 字的宠物描述。');
    if (this.active) throw new Error('正在生成宠物，请等待或取消当前生成。');
    const controller = new AbortController();
    this.active = { requestId, controller };
    const { signal } = controller;
    const report = (stage: CustomPetProgress['stage'], sampling?: CustomPetProgress['sampling']) => {
      if (!signal.aborted) emit({ requestId, stage, sampling });
    };
    let directory: string | undefined;
    try {
      report('preparing');
      const visual = /[^\u0000-\u007f]/.test(prompt)
        ? (await this.router.streamChatWithTools({ ...config, modelMode: 'bundled' }, [
          { role: 'system', content: 'Translate the desktop character description into a concise English prompt. Keep the requested person, animal, cartoon character, plant or other subject, and preserve the requested pose, colors, clothing, accessories and art style. Do not describe a background. Output only the English description.' },
          { role: 'user', content: prompt }
        ], [], () => {}, signal, undefined, { fastReply: true })).content.trim().slice(0, 800)
        : prompt;
      if (!visual) throw new Error('本地模型没有生成绘图提示词，请调整描述后重试。');
      directory = await mkdtemp(path.join(tmpdir(), 'petpilot-custom-pet-'));
      const greenSubject = /\b(?:green|emerald|lime|olive|jade|plant|foliage|fern|cactus|leaves|leafy)\b|绿|植物|叶|仙人掌|盆栽/i
        .test(`${prompt} ${visual}`);
      const backdrop = greenSubject ? 'vivid magenta' : 'vivid green';
      const style = `isolated single complete subject, clean silhouette, entire subject in frame with clear margins, solid flat ${backdrop} background`;
      const negative = 'scenery, textured background, landscape, backdrop gradient, floor, ground shadow, frame, border, panel, text, cropped, close-up, extra subjects';
      report('drawing');
      const file = await generateLocalImage(`${style}, ${visual}`, directory, signal, config,
        { negativePrompt: negative, size: 384, steps: 14, onSampling: (sampling) => report('drawing', sampling) });
      report('cutout');
      const png = await prepareSprite(nativeImage.createFromPath(file), signal);
      signal.throwIfAborted();
      const id = `ai_${randomUUID()}`;
      report('motion');
      const motion = await detectPetMotion(png, signal);
      signal.throwIfAborted();
      this.draft = { id, png };
      return { id, previewUrl: dataUrl(png), motion };
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
      this.active = undefined;
    }
  }

  cancel(requestId?: string): void {
    if (this.active && (requestId === undefined || this.active.requestId === requestId)) {
      this.active.controller.abort(new Error('已取消生成。'));
    }
  }

  async save<T>(id: unknown, rawName: unknown, motion: unknown, update: (character: Record<string, unknown>) => T): Promise<T> {
    const draft = this.draft;
    if (!draft || draft.id !== id) throw new Error('预览已失效，请重新生成宠物。');
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    if (!name || name.length > 30) throw new Error('请输入 1 至 30 字的宠物名称。');
    const result = await this.saveAsset(draft.id, draft.png, () => update({
      id: draft.id, type: 'sprite', name, emoji: '🐾', subtitle: '离线 AI 生成',
      spriteUrl: spriteUrl(draft.id), rows: 1, cols: 1, cutout: true, motion: parsePetMotion(motion)
    }));
    if (this.draft === draft) this.draft = undefined;
    return result;
  }

  async loadMotionImage(character: Record<string, unknown>): Promise<string> {
    return dataUrl(await this.readCharacterImage(character));
  }

  async editMotion(character: Record<string, unknown>): Promise<CustomPetDraft> {
    if (typeof character.id !== 'string') throw new Error('没有找到可编辑的宠物。');
    const png = await this.readCharacterImage(character);
    const motion = Array.isArray(character.motion) ? parsePetMotion(character.motion) : await detectPetMotion(png);
    return { id: character.id, previewUrl: dataUrl(png), motion };
  }

  private async readCharacterImage(character: Record<string, unknown>) {
    const asset = spriteAsset(character.spriteUrl);
    if (!asset || character.cutout !== true || !asset.startsWith(String(character.id))) {
      throw new Error('请先为这个角色去除背景。');
    }
    return readFile(path.join(this.directory, `${asset}.png`));
  }

  async removeSavedBackground<T>(id: string, update: (url: string) => T): Promise<T> {
    if (!validId.test(id)) throw new Error('没有找到可去除背景的宠物。');
    const input = await readFile(path.join(this.directory, `${id}.png`));
    const cleaned = await prepareSprite(nativeImage.createFromBuffer(input));
    const asset = `${id}-cutout-${randomUUID().slice(0, 8)}`;
    return this.saveAsset(asset, cleaned, () => update(spriteUrl(asset)));
  }

  private async saveAsset<T>(asset: string, png: Buffer, update: () => T): Promise<T> {
    await mkdir(this.directory, { recursive: true });
    const file = path.join(this.directory, `${asset}.png`);
    await writeFile(file, png, { flag: 'wx', mode: 0o600 });
    try {
      return update();
    } catch (error) {
      await rm(file, { force: true }).catch(() => {});
      throw error;
    }
  }

  async image(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const asset = url.pathname.slice(1, -4);
    const id = asset.replace(/-cutout-[a-f0-9]{8}$/, '');
    if (request.method !== 'GET' || url.host !== 'sprite' || url.pathname !== `/${asset}.png` ||
        url.search || url.hash || !validId.test(id)) return new Response(null, { status: 404 });
    const png = await readFile(path.join(this.directory, `${asset}.png`)).catch(() => undefined);
    return png ? new Response(new Uint8Array(png), { headers: { 'Content-Type': 'image/png' } })
      : new Response(null, { status: 404 });
  }
}
