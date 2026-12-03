import fs from 'node:fs/promises';
import path from 'node:path';
import { nativeImage } from 'electron';
import type { AIModelConfig, TokenUsage } from '../../shared/types';
import { generateLocalImage, offlineModelStatus } from '../models/offlineModels';
import { askBundledVision, offlineVisionReady, releaseIdleBundledVision } from '../models/offlineVision';
import type { ModelRouter } from './modelRouter';
import { isGeneratedImageFile } from './imageRequests';

const pngSignature = '89504e470d0a1a0a';
const reviewSchema = {
  type: 'object', additionalProperties: false, required: ['verdict', 'observation', 'revisedPrompt'],
  properties: {
    verdict: { type: 'string', enum: ['match', 'mismatch', 'uncertain'] },
    observation: { type: 'string', maxLength: 120 },
    revisedPrompt: { type: 'string', maxLength: 390 }
  }
};

export async function readGeneratedImage(file: unknown): Promise<string | null> {
  if (!isGeneratedImageFile(file)) return null;
  const info = await fs.lstat(file).catch(() => undefined);
  if (!info?.isFile() || info.size < 24 || info.size > 2 * 1024 * 1024) return null;
  const bytes = await fs.readFile(file).catch(() => undefined);
  if (!bytes || bytes.length !== info.size || bytes.subarray(0, 8).toString('hex') !== pngSignature ||
      bytes.readUInt32BE(16) !== 512 || bytes.readUInt32BE(20) !== 512) return null;
  const image = nativeImage.createFromBuffer(bytes);
  return image.isEmpty() ? null : 'data:image/png;base64,' + bytes.toString('base64');
}

export async function prepareLocalImagePrompt(description: string, config: AIModelConfig, router: ModelRouter, signal: AbortSignal):
  Promise<{ prompt: string; usage?: TokenUsage }> {
  if ((!/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(description) && description.length <= 380) ||
      !offlineModelStatus(config).textReady) return { prompt: description };
  try {
    const reply = await router.streamChatWithTools({ ...config, modelMode: 'bundled' }, [
      { role: 'system', content: 'Convert the request to a concise English image prompt, under 65 words. Start with the primary visible subject and its count, then clothing or colors, pose, composition, setting and art style. Preserve requested details. Do not add text overlays, instructions, explanations or markdown. Return only one prompt.' },
      { role: 'user', content: description }
    ], [], () => {}, AbortSignal.any([signal, AbortSignal.timeout(45_000)]), undefined, { fastReply: true });
    const prompt = reply.content.trim().replace(/^```\w*\s*|\s*```$/g, '').trim().slice(0, 550);
    if (/\b[a-z]{2,}\b/i.test(prompt)) return { prompt, usage: reply.usage };
  } catch {
    signal.throwIfAborted();
  }
  return { prompt: description };
}

type ImageReview = { verdict: 'match' | 'mismatch' | 'uncertain'; observation?: string; revisedPrompt?: string };

async function reviewImage(file: string, request: string, prompt: string, signal: AbortSignal): Promise<ImageReview> {
  const data = await readGeneratedImage(file);
  if (!data || !offlineVisionReady()) return { verdict: 'uncertain' };
  try {
    const reply = await askBundledVision([data], [
      'Inspect the actual image against the original request. Evaluate the main visible subject first, then any clear required count, clothes or background.',
      'If the requested subject is absent or substituted, return mismatch. If the subject is visible and there is no clear major contradiction, return match. Use uncertain when the evidence is ambiguous. A saved, well-formed PNG does not establish semantic match.',
      'Explain any major discrepancy in one short Simplified Chinese sentence. For mismatch also provide a revised English diffusion prompt under 60 words, putting the missing main subject first. Return JSON only.',
      'Original request: ' + request,
      'Diffusion prompt: ' + prompt
    ].join('\n'), { signal, schema: reviewSchema, maxTokens: 245 });
    const result = JSON.parse(reply.content) as ImageReview;
    if (result.verdict === 'match' || result.verdict === 'mismatch' || result.verdict === 'uncertain') return result;
  } catch {
    signal.throwIfAborted();
  }
  return { verdict: 'uncertain' };
}

export async function runLocalImageTurn(description: string, workspace: string, config: AIModelConfig, router: ModelRouter,
  signal: AbortSignal, progress: (text: string) => void, revision?: { file: string; feedback: string }) {
  if (!description || description.length > 2000) throw new Error('请用 1 至 2000 字描述你想生成的画面。');
  if (!offlineModelStatus(config).imageReady) throw new Error('当前没有可用的本地绘图模型。请到「设置 → 模型服务」检查本地绘图状态。');
  progress('正在准备绘图描述…');
  const request = revision ? description.slice(0, 1750) + '\n本轮修正要求优先。' + revision.feedback.slice(0, 230) : description;
  const prepared = await prepareLocalImagePrompt(request, config, router, signal);
  let prompt = prepared.prompt;
  if (revision) {
    progress('正在对照上一张图和原始要求…');
    const prior = await reviewImage(revision.file, request, prompt, signal);
    if (prior.verdict === 'mismatch' && typeof prior.revisedPrompt === 'string' && /\b[a-z]{3,}\b/i.test(prior.revisedPrompt)) {
      prompt = prior.revisedPrompt.trim().slice(0, 400);
    }
  }
  const draw = async (prompt: string, retry = false) => {
    signal.throwIfAborted();
    releaseIdleBundledVision();
    const label = retry ? '正在修正画面' : '正在本机绘图';
    progress(label + '…');
    return generateLocalImage(prompt, workspace, signal, config, {
      randomSeed: retry || Boolean(revision),
      onSampling: ({ step, total }) => progress(`${label} · 第 ${step} / ${total} 步`)
    });
  };
  let file = await draw(prompt);
  progress('正在核对生成画面的主体…');
  let review = await reviewImage(file, request, prompt, signal);
  let redrawn = false;
  if (review.verdict === 'mismatch') {
    const prompt = typeof review.revisedPrompt === 'string' && /\b[a-z]{3,}\b/i.test(review.revisedPrompt)
      ? review.revisedPrompt.trim().slice(0, 400) : prepared.prompt;
    progress('主体与描述不符，正在重画…');
    try {
      const corrected = await draw(prompt, true);
      progress('正在复核重画结果…');
      const correctedReview = await reviewImage(corrected, request, prompt, signal);
      redrawn = true;
      if (correctedReview.verdict !== 'mismatch' || !review.observation) {
        file = corrected;
        review = correctedReview;
      }
    } catch {
      signal.throwIfAborted();
    }
  }
  const observation = typeof review.observation === 'string' && /\p{Script=Han}/u.test(review.observation)
    ? review.observation.slice(0, 140) : '';
  return { file: path.resolve(file), imagePrompt: request, verdict: review.verdict, observation, redrawn, usage: prepared.usage };
}
