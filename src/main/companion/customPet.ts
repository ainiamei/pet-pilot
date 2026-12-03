import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { nativeImage, type NativeImage } from 'electron';
import type { AIModelConfig, CustomPetDraft, CustomPetProgress, PetQualityIssue } from '../../shared/types';
import { bundledCpu, generateLocalImage } from '../models/offlineModels';
import type { ModelRouter } from '../agent/modelRouter';
import { cropPetAlpha, cutOutPet } from './petCutout';
import { segmentPet } from './petSegmentation';
import { detectPetMotion } from './petMotionDetection';
import { parsePetMotion, type PetMotionPart } from '../../shared/petMotion';
import { choosePetActions } from '../../shared/petActions';
import { releaseIdleBundledVision } from '../models/offlineVision';
import { petIssueText, readMaskEvidence, reviewPetCandidate, selectPetRevision, type CandidateReview, type PetRevision } from './petQuality';
import { PetQualityMemory, type PetMaskMethod, type PetMotionStrength } from './petQualityMemory';

export const PET_IMAGE_SCHEME = 'petpilot-pet';
const validId = /^ai_[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const spriteUrl = (asset: string) => `${PET_IMAGE_SCHEME}://sprite/${asset}.png`;
const dataUrl = (png: Buffer) => `data:image/png;base64,${png.toString('base64')}`;

function spriteAsset(url: unknown) {
  if (typeof url !== 'string') return;
  const asset = /^petpilot-pet:\/\/sprite\/([a-z0-9_-]+)\.png$/.exec(url)?.[1];
  if (asset && validId.test(asset.replace(/-cutout-[a-f0-9]{8}$/, ''))) return asset;
}

const maxImageBytes = 8 * 1024 * 1024;
const pngSignature = '89504e470d0a1a0a';
const repairText: Record<PetRevision, string> = {
  redraw: '按原始要求修正构图、颜色和角色结构',
  mask: '更换抠图方法，复核边缘与透明区域',
  rig: '重新定位可动部位并约束变形'
};
const artCorrections: Partial<Record<PetQualityIssue, string>> = {
  subject: 'preserve the requested subject, garments, colors and accessories exactly',
  anatomy: 'natural coherent anatomy, correct limb count, separate legs and arms, clean face and eyes',
  framing: 'single whole subject, show every visible body part, clear space around all edges',
  fragmented: 'one clearly connected subject without floating fragments',
  motion: 'distinct foreground facial features, clear visible joints and limbs separated from the torso',
  deformation: 'stable readable silhouette with separate movable body parts and normal proportions',
  background: 'plain neutral backdrop, no scenery or props', halo: 'natural subject colors, no colored reflections'
};
type ReportProgress = (stage: CustomPetProgress['stage'], details?: Omit<CustomPetProgress, 'requestId' | 'stage'>) => void;
interface MaskedImage { png: Buffer; method?: PetMaskMethod; score: number; coverage: number }
interface Candidate {
  mask: MaskedImage;
  strength: PetMotionStrength;
  motion: PetMotionPart[];
  review: CandidateReview;
}

function normalizeSource(source: NativeImage) {
  if (source.isEmpty()) throw new Error('无法打开这张图片，请选择可读取的 PNG、JPG 或 WebP。');
  return source;
}

function pngCutout(source: NativeImage, cutout: NonNullable<ReturnType<typeof cropPetAlpha>>, method?: PetMaskMethod): MaskedImage {
  const { width, height } = source.getSize();
  const cropped = nativeImage.createFromBitmap(cutout.pixels, { width, height }).crop(cutout.crop);
  const metrics = readMaskEvidence(cropped);
  const { width: contentWidth, height: contentHeight } = cropped.getSize();
  const gap = Math.max(2, Math.round(Math.max(contentWidth, contentHeight) * 0.035));
  const padded = Buffer.alloc((contentWidth + gap * 2) * (contentHeight + gap * 2) * 4);
  const bitmap = cropped.toBitmap();
  for (let y = 0; y < contentHeight; y++) {
    bitmap.copy(padded, ((y + gap) * (contentWidth + gap * 2) + gap) * 4, y * contentWidth * 4, (y + 1) * contentWidth * 4);
  }
  const png = nativeImage.createFromBitmap(padded, { width: contentWidth + gap * 2, height: contentHeight + gap * 2 }).toPNG();
  return { png, method, score: metrics.score,
    coverage: cutout.crop.width * cutout.crop.height / Math.max(1, width * height) };
}

function readReference(value: unknown) {
  if (!(value instanceof Uint8Array) || value.byteLength > maxImageBytes || value.byteLength < 33) {
    throw new Error('图片过大或无法读取，请选择 PNG、JPG 或 WebP。');
  }
  const bytes = Buffer.from(value);
  if (bytes.subarray(0, 8).toString('hex') !== pngSignature) throw new Error('无法读取图片，请重新选择。');
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (Math.min(width, height) < 32 || Math.max(width, height) > 1024) throw new Error('请选择长宽均不少于 32 像素的图片。');
  return normalizeSource(nativeImage.createFromBuffer(bytes));
}

export class CustomPets {
  private active?: { requestId: string; controller: AbortController };
  private draft?: CustomPetDraft & { png: Buffer; description: string };
  private readonly qualityMemory: PetQualityMemory;

  constructor(private readonly directory: string, private readonly router: ModelRouter) {
    this.qualityMemory = new PetQualityMemory(path.join(directory, 'quality-experience.json'));
  }

  async generate(rawPrompt: unknown, config: AIModelConfig, requestId: string, emit: (event: CustomPetProgress) => void) {
    const prompt = typeof rawPrompt === 'string' ? rawPrompt.trim() : '';
    if (!prompt || prompt.length > 600) throw new Error('请输入 1 至 600 字的宠物描述。');
    return this.run(requestId, emit, async (signal, report) => {
      const visual = /[^\u0000-\u007f]/.test(prompt)
        ? (await this.router.streamChatWithTools({ ...config, modelMode: 'bundled' }, [
          { role: 'system', content: 'Translate the desktop character description to concise English. Preserve the requested person, animal, plant, pose, art style, colors and clothing. Use clear visual nouns and single full-body framing. Output only the description.' },
          { role: 'user', content: prompt }
        ], [], () => {}, signal, undefined, { fastReply: true })).content.trim().slice(0, 800)
        : prompt;
      if (!visual) throw new Error('本地模型没有生成绘图提示词，请调整描述后重试。');
      const directory = await mkdtemp(path.join(tmpdir(), 'petpilot-custom-pet-'));
      try {
        const subjectIsLight = /white|ivory|pale|cream|白|浅色|奶油/i.test(visual + prompt);
        return await this.improve(prompt, signal, report, undefined, async (round, issues) => {
          releaseIdleBundledVision();
          report('drawing');
          const backdrop = (subjectIsLight !== (round % 2 === 1)) ? 'matte charcoal gray' : 'matte light gray';
          const instruction = [visual, 'one isolated full body character, centered, clear margins around all edges',
            'clean organic silhouette, coherent anatomy, no cast shadow, flat diffuse lighting, solid ' + backdrop + ' background',
            ...issues.flatMap((issue) => artCorrections[issue] ? [artCorrections[issue]] : [])].join(', ');
          const negative = 'extra limbs, missing limbs, fused limbs, deformed face, multiple subjects, frame, crop, floor, ground plane, cast shadow, contact shadow, background objects, colored rim light, text';
          const file = await generateLocalImage(instruction, directory, signal, config, {
            negativePrompt: negative, size: bundledCpu ? 384 : 448, steps: bundledCpu ? 14 : 20,
            onSampling: (sampling) => report('drawing', { sampling })
          });
          return normalizeSource(nativeImage.createFromPath(file));
        });
      } finally {
        await rm(directory, { recursive: true, force: true }).catch(() => {});
      }
    });
  }

  async importImage(bytes: unknown, description: unknown, requestId: string, emit: (event: CustomPetProgress) => void) {
    const source = readReference(bytes);
    const prompt = typeof description === 'string' ? description.trim().slice(0, 600) : '';
    return this.run(requestId, emit, (signal, report) => this.improve(prompt, signal, report, source));
  }

  private async run(requestId: string, emit: (event: CustomPetProgress) => void,
    job: (signal: AbortSignal, report: ReportProgress) => Promise<CustomPetDraft & { png: Buffer; description: string }>) {
    if (this.active) throw new Error('正在制作宠物，请等待或取消当前任务。');
    const controller = new AbortController();
    this.active = { requestId, controller };
    const { signal } = controller;
    const report: ReportProgress = (stage, details) => {
      if (!signal.aborted) emit({ requestId, stage, ...details });
    };
    try {
      report('preparing');
      const result = await job(signal, report);
      signal.throwIfAborted();
      this.draft = result;
      const { png: _png, description: _description, ...draft } = result;
      return draft;
    } finally {
      this.active = undefined;
    }
  }

  private async improve(description: string, signal: AbortSignal, report: ReportProgress, uploaded?: NativeImage,
    draw?: (round: number, issues: PetQualityIssue[]) => Promise<NativeImage>) {
    const source: NonNullable<CustomPetDraft['source']> = uploaded ? 'imported' : 'generated';
    let graphic = uploaded ?? await draw!(0, []);
    let rounds = uploaded ? 0 : 1;
    let attempts = 0;
    let previous: Candidate | undefined;
    let best: Candidate | undefined;
    let next: PetRevision | undefined;
    let used = new Set<PetRevision>();
    const revisions: string[] = [];
    const cpuDeadline = Date.now() + (bundledCpu ? 320000 : 160000);

    for (let pass = 0; pass < 4; pass++) {
      signal.throwIfAborted();
      if (next) {
        const blockers = previous?.review.issues.filter((issue) => issue !== 'review_unavailable') ??
          ['framing' as const, 'background' as const];
        const revision = `${repairText[next]}（${blockers.map((issue) => petIssueText[issue]).join('、')}）`;
        revisions.push(revision);
        report('repair', { revision });
      }
      if (next === 'redraw') {
        graphic = await draw!(rounds++, previous?.review.issues ?? ['framing', 'background']);
        previous = undefined;
        used = new Set();
      }
      if (next) used.add(next);
      report('cutout');
      let mask: MaskedImage;
      try {
        mask = next === 'rig' && previous ? previous.mask :
          await this.makeMask(graphic, source, signal, next === 'mask' ? previous?.mask.method : undefined);
      } catch (failure) {
        if (signal.aborted || !draw || rounds >= 3 || pass === 3 || Date.now() >= cpuDeadline) {
          if (signal.aborted || !best) throw failure;
          break;
        }
        next = 'redraw';
        continue;
      }

      report('motion');
      const focus = next === 'rig' ? previous?.review.missing : undefined;
      let motion = await detectPetMotion(mask.png, signal, focus);
      if (next === 'rig' && previous && focus?.length) {
        const redetected = new Set(motion.map((part) => part.kind));
        motion = parsePetMotion([...previous.motion.filter((part) => !redetected.has(part.kind)), ...motion]);
      } else if (next === 'rig' && !motion.length && previous?.motion.length) {
        motion = previous.motion;
      }
      const motionScope = source + ':' + [...new Set(motion.map((part) => part.kind))].sort().join('-');
      const reduceDistortion = next === 'rig' && previous?.review.issues.includes('deformation');
      const preferredStrength = await this.qualityMemory.preferredMotion(motionScope);
      const strength = reduceDistortion ? 'gentle' : preferredStrength;
      if (strength === 'gentle') {
        motion = motion.map((part) => part.kind === 'eye' ? part : { ...part, strength: 0.55 });
      }
      report('review');
      const review = await reviewPetCandidate(mask.png, motion, description, uploaded, signal);
      const candidate = { mask, motion, review, strength };
      attempts++;
      if (!best || !review.issues.length || review.score > best.review.score) best = candidate;

      if (previous && next === 'mask' && previous.mask.method && mask.method && previous.mask.method !== mask.method &&
          previous.review.verified && review.verified) {
        const objectiveGain = mask.score > previous.mask.score + 0.02 &&
          mask.coverage >= previous.mask.coverage * 0.7 && mask.coverage <= previous.mask.coverage * 1.25;
        const safeImprovement = objectiveGain && !review.issues.length &&
          previous.review.issues.some((issue) => ['background', 'halo', 'fragmented'].includes(issue));
        await this.qualityMemory.observe(source, previous.mask.method, mask.method, graphic.toPNG(), safeImprovement);
        if (previous.review.score < review.score && review.issues.length < previous.review.issues.length) {
          await this.qualityMemory.observe(source, mask.method, previous.mask.method, graphic.toPNG(), false);
        }
      }

      if (next === 'rig' && previous?.strength === 'standard' && strength === 'gentle' &&
          previous.review.verified && review.verified && previous.mask === mask) {
        const improved = previous.review.issues.includes('deformation') && !review.issues.length &&
          review.blinkSafe && previous.review.silhouetteDrift - review.silhouetteDrift >= 0.025;
        await this.qualityMemory.observe(motionScope, 'standard', 'gentle', graphic.toPNG(), improved);
      } else if (strength === 'gentle' && review.verified && review.issues.includes('deformation')) {
        await this.qualityMemory.observe(motionScope, 'standard', 'gentle', graphic.toPNG(), false);
      }

      if (!review.issues.length) break;
      previous = candidate;
      next = selectPetRevision(review.issues, Boolean(draw && rounds < 3 && Date.now() < cpuDeadline), used);
      if (!next) break;
    }

    if (!best) throw new Error('未能获得可预览的角色轮廓，请试用主体清楚、背景简单的图片或修改描述。');
    const { issues, advice, actions } = best.review;
    const id = `ai_${randomUUID()}`;
    return { id, source, png: best.mask.png, description, previewUrl: dataUrl(best.mask.png),
      motion: best.motion, actions,
      quality: { status: issues.length ? 'needs_review' as const : 'passed' as const,
        attempts, issues, advice: issues.length ? advice || issues.map((issue) => petIssueText[issue]).join('。') : '', revisions } };
  }

  private async makeMask(graphic: NativeImage, scope: string, signal?: AbortSignal, replace?: PetMaskMethod): Promise<MaskedImage> {
    const { width, height } = graphic.getSize();
    const bitmap = graphic.toBitmap();
    let transparent = 0;
    for (let i = 3; i < bitmap.length; i += 4) if (bitmap[i] <= 8) transparent++;
    if (transparent >= width * height * 0.045) {
      const original = cropPetAlpha(bitmap, width, height);
      if (original && !replace) return pngCutout(graphic, original);
    }
    const matte = cutOutPet(bitmap, width, height);
    const baseline = matte ? 'matte' : 'segment';
    const preferred = await this.qualityMemory.preferred(scope, baseline);
    const methods: PetMaskMethod[] = [preferred, baseline, 'segment', 'tight', 'matte'];
    let segmentationFailed = false;
    for (const method of new Set(methods)) {
      signal?.throwIfAborted();
      if (method === replace) continue;
      let result;
      try {
        result = method === 'matte' ? matte : await segmentPet(graphic, signal, method);
      } catch {
        signal?.throwIfAborted();
        segmentationFailed = true;
      }
      if (result) return pngCutout(graphic, result, method);
    }
    if (segmentationFailed) throw new Error('本地抠图模型未能完成处理，请检查是否安装了完整离线版。');
    throw new Error('未能分离主体，请换一张主体清晰、完整的图片或调整描述。');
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
      id: draft.id, type: 'sprite', name, emoji: '🐾', subtitle: draft.source === 'imported' ? '图片制作' : '离线 AI 生成',
      spriteUrl: spriteUrl(draft.id), rows: 1, cols: 1, cutout: true, motion: parsePetMotion(motion),
      actions: choosePetActions(draft.actions, draft.description, parsePetMotion(motion))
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
    return { id: character.id, previewUrl: dataUrl(png), motion, actions: choosePetActions(character.actions, '', motion) };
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
    const { png: cleaned } = await this.makeMask(normalizeSource(nativeImage.createFromBuffer(input)), 'imported');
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
