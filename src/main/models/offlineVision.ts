import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { createWriteStream, statSync } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { totalmem } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { app, nativeImage } from 'electron';
import {
  bundledCpu,
  bundledCpuThreads,
  releaseIdleBundledText,
  resolveUnifiedTextVisionMmproj,
  withBundledText
} from './offlineModels';

export const OFFLINE_VISION_MODEL = 'Qwen3-VL-2B-Instruct';
export const UNIFIED_QWEN35_VISION_LABEL = 'Qwen3.5-4B (原生多模态共享引擎)';
const idleMs = bundledCpu || totalmem() <= 12 * 2 ** 30 ? 8000 : 45000;

export const QWEN35_MMPROJ_MIRRORS = [
  'https://hf-mirror.com/unsloth/Qwen3.5-4B-GGUF/resolve/main/mmproj-F16.gguf',
  'https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/main/mmproj-F16.gguf',
  'https://huggingface.co/ggml-org/Qwen3.5-4B-GGUF/resolve/main/mmproj-Qwen3.5-4B-F16.gguf'
] as const;

function visionFiles() {
  const wsRoot = process.env.PETPILOT_WORKSPACE_ROOT;
  const root = app.isPackaged && !wsRoot
    ? path.join(process.resourcesPath, 'offline')
    : path.join(wsRoot || app.getAppPath(), 'offline-assets', `${process.platform}-${process.arch}`);
  return {
    engine: path.join(root, 'llama', process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'),
    model: path.join(root, 'models', 'vision.gguf'),
    projector: path.join(root, 'models', 'vision-projector.gguf')
  };
}

function hasDedicatedVision(): boolean {
  return Object.values(visionFiles()).every((file) => {
    try {
      const info = statSync(file, { throwIfNoEntry: false });
      return Boolean(info?.isFile() && info.size > 0);
    } catch {
      return false;
    }
  });
}

export function offlineVisionMode(): 'dedicated_vl' | 'unified_qwen35' | 'missing' {
  if (hasDedicatedVision()) return 'dedicated_vl';
  if (resolveUnifiedTextVisionMmproj()) return 'unified_qwen35';
  return 'missing';
}

export function offlineVisionModelName(): string {
  const mode = offlineVisionMode();
  if (mode === 'unified_qwen35') return UNIFIED_QWEN35_VISION_LABEL;
  return OFFLINE_VISION_MODEL;
}

export function offlineVisionReady(): boolean {
  return offlineVisionMode() !== 'missing';
}

export interface VisionDownloadProgress {
  percent: number;
  receivedMb: number;
  totalMb: number;
  status: string;
}

export async function installQwen35VisionProjector(
  onProgress?: (progress: VisionDownloadProgress) => void,
  signal?: AbortSignal
): Promise<{ ok: boolean; filePath?: string; sizeBytes?: number; error?: string }> {
  const wsRoot = process.env.PETPILOT_WORKSPACE_ROOT;
  const targetDir = !app.isPackaged || wsRoot
    ? path.join(wsRoot || app.getAppPath(), 'offline-assets', `${process.platform}-${process.arch}`, 'models')
    : path.join(app.getPath('userData'), 'offline-models');
  await mkdir(targetDir, { recursive: true });
  const targetFile = path.join(targetDir, 'text-mmproj.gguf');
  const tmpFile = `${targetFile}.downloading-${process.pid}`;

  let lastError = '无法连接视觉模型镜像源';
  for (const url of QWEN35_MMPROJ_MIRRORS) {
    signal?.throwIfAborted();
    try {
      onProgress?.({ percent: 0, receivedMb: 0, totalMb: 0, status: `正在连接 ${new URL(url).hostname}…` });
      const res = await fetch(url, { redirect: 'follow', signal });
      if (!res.ok || !res.body) {
        lastError = `HTTP ${res.status} (${url})`;
        continue;
      }
      const totalBytes = Number(res.headers.get('content-length') || 0);
      const writer = createWriteStream(tmpFile);
      const reader = res.body.getReader();
      let received = 0;
      let lastReport = 0;
      try {
        while (true) {
          signal?.throwIfAborted();
          const { done, value } = await reader.read();
          if (done) break;
          received += value.byteLength;
          writer.write(Buffer.from(value));
          const now = Date.now();
          if (now - lastReport > 220) {
            lastReport = now;
            onProgress?.({
              percent: totalBytes > 0 ? Math.min(99, Math.round((received / totalBytes) * 100)) : 0,
              receivedMb: Number((received / 1048576).toFixed(1)),
              totalMb: Number((totalBytes / 1048576).toFixed(1)),
              status: '正在下载 Qwen3.5-4B 视觉投影权重 (mmproj)…'
            });
          }
        }
        await new Promise<void>((resolve, reject) => {
          writer.once('error', reject);
          writer.end(() => resolve());
        });
      } catch (err) {
        writer.destroy();
        await rm(tmpFile, { force: true }).catch(() => {});
        throw err;
      }

      // Validate GGUF magic header ("GGUF")
      const fh = await open(tmpFile, 'r');
      const magic = Buffer.alloc(4);
      try {
        await fh.read(magic, 0, 4, 0);
      } finally {
        await fh.close();
      }
      if (magic.toString('ascii') !== 'GGUF' || received < 10_000_000) {
        await rm(tmpFile, { force: true }).catch(() => {});
        lastError = '下载的文件不是有效的 GGUF 视觉投影权重';
        continue;
      }

      await rename(tmpFile, targetFile);
      releaseIdleBundledText();
      onProgress?.({
        percent: 100,
        receivedMb: Number((received / 1048576).toFixed(1)),
        totalMb: Number((received / 1048576).toFixed(1)),
        status: 'Qwen3.5-4B 原生多模态视觉权重已就绪！'
      });
      return { ok: true, filePath: targetFile, sizeBytes: received };
    } catch (err: any) {
      if (signal?.aborted) return { ok: false, error: '已取消下载。' };
      lastError = err?.message || String(err);
    }
  }
  return { ok: false, error: `下载 Qwen3.5-4B 视觉投影权重失败：${lastError}` };
}

interface Connection {
  baseUrl: string;
  apiKey: string;
}

interface VisionServer {
  child?: ChildProcess;
  ready?: Promise<Connection>;
  users: number;
  idle?: ReturnType<typeof setTimeout>;
}

let server: VisionServer | undefined;
let quitHookInstalled = false;
let isQuitting = false;

export function stopBundledVision() {
  const active = server;
  server = undefined;
  clearTimeout(active?.idle);
  active?.child?.kill();
}

export function releaseIdleBundledVision(): void {
  if (server?.users === 0) stopBundledVision();
}

function loopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = createServer();
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', () => {
      const address = socket.address();
      socket.close((error) => {
        if (error || !address || typeof address === 'string') reject(error ?? new Error('无法为本地视觉服务分配端口。'));
        else resolve(address.port);
      });
    });
  });
}

async function start(active: VisionServer): Promise<Connection> {
  const { engine, model, projector } = visionFiles();
  const port = await loopbackPort();
  if (server !== active) throw new Error('本地视觉服务已停止。');
  const baseUrl = `http://127.0.0.1:${port}`;
  const apiKey = randomBytes(24).toString('hex');
  const args = ['--model', model, '--mmproj', projector, '--alias', OFFLINE_VISION_MODEL,
    '--host', '127.0.0.1', '--port', String(port), '--ctx-size', bundledCpu ? '4096' : '8192', '--parallel', '1',
    '--batch-size', '256', '--ubatch-size', '128', '--image-max-tokens', bundledCpu ? '512' : '1024', '--jinja', '--no-webui'];
  if (process.platform === 'darwin') args.push('--n-gpu-layers', bundledCpu ? '0' : '99');
  if (bundledCpu) args.push('--threads', bundledCpuThreads, '--image-min-tokens', '64', '--no-mmproj-offload', '--no-warmup');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(LLAMA|GGML)_/i.test(key)));
  const child = spawn(engine, args, {
    cwd: path.dirname(engine), windowsHide: true, env: { ...env, LLAMA_API_KEY: apiKey }, stdio: 'ignore'
  });
  active.child = child;
  let failure: Error | undefined;
  child.on('error', (error) => { failure = error; });
  child.once('exit', (code) => {
    failure ??= new Error(`退出状态 ${code}`);
    if (server === active) stopBundledVision();
  });

  const deadline = Date.now() + (bundledCpu ? 95000 : 75000);
  while (!failure && server === active && Date.now() < deadline) {
    const probe = await fetch(baseUrl + '/health', {
      headers: { Authorization: 'Bearer ' + apiKey }, signal: AbortSignal.timeout(1200), redirect: 'error'
    }).catch(() => undefined);
    await probe?.body?.cancel().catch(() => {});
    if (probe?.ok && server === active) return { baseUrl, apiKey };
    await delay(200);
  }
  throw new Error(`本地视觉服务启动失败（${failure?.message || '加载超时或服务已停止'}）。`);
}

function prepareImage(data: string): string {
  if (data.length > 19_000_000 || !/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,/i.test(data)) {
    throw new Error('本地视觉服务只接受大小受限的内嵌图片。');
  }
  const image = nativeImage.createFromDataURL(data);
  const size = image.getSize();
  if (image.isEmpty() || !size.width || !size.height) throw new Error('无法读取本地图片。');
  const limit = 1536;
  const resized = Math.max(size.width, size.height) > limit
    ? image.resize(size.width >= size.height ? { width: limit } : { height: limit }) : image;
  return 'data:image/jpeg;base64,' + resized.toJPEG(86).toString('base64');
}

interface VisionOptions {
  signal?: AbortSignal;
  maxTokens: number;
  schema?: Record<string, unknown>;
}

export interface OfflineVisionReply {
  content: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

export async function askBundledVision(images: string[], prompt: string, options: VisionOptions): Promise<OfflineVisionReply> {
  options.signal?.throwIfAborted();
  const mode = offlineVisionMode();
  if (isQuitting || mode === 'missing') throw new Error('内置视觉引擎或权重不可用，请在「设置 → 模型服务」一键补齐 Qwen3.5-4B 视觉权重。');
  if (!images.length || images.length > 4) throw new Error('每次可识读 1 至 4 张图片。');
  const imageParts = images.map((image) => ({ type: 'image_url', image_url: { url: prepareImage(image) } }));

  // Unified Single-Engine Mode: reuse the running Qwen3.5-4B llama-server with --mmproj (0 extra RAM!)
  if (mode === 'unified_qwen35') {
    return withBundledText(
      { provider: 'openai', baseUrl: '', apiKey: '', mainModel: '', coderModel: '', visionModel: '', systemPrompt: '', requireApprovalForSensitive: true, shakeToTakeover: true, enableOsSandbox: false, modelMode: 'bundled' },
      options.signal,
      async (resolved) => {
        const timeout = AbortSignal.timeout(bundledCpu ? 120000 : 75000);
        const response = await fetch(resolved.baseUrl + '/chat/completions', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + resolved.apiKey, 'Content-Type': 'application/json' },
          signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
          redirect: 'error',
          body: JSON.stringify({
            model: resolved.mainModel,
            temperature: 0,
            max_tokens: options.maxTokens,
            chat_template_kwargs: { enable_thinking: false },
            messages: [{ role: 'user', content: [...imageParts, { type: 'text', text: prompt }] }],
            response_format: options.schema && {
              type: 'json_schema', json_schema: { name: 'visible_matches', strict: true, schema: options.schema }
            }
          })
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          throw new Error(`本地多模态视觉请求失败（HTTP ${response.status}）。`);
        }
        const data = await response.json() as { choices?: { message?: { content?: string } }[]; usage?: OfflineVisionReply['usage'] };
        const content = data.choices?.[0]?.message?.content?.trim();
        if (!content) throw new Error('本地多模态视觉模型没有返回可用结果。');
        return { content, usage: data.usage };
      },
      undefined,
      { requireVision: true }
    );
  }

  if (!quitHookInstalled) {
    app.once('before-quit', () => {
      isQuitting = true;
      stopBundledVision();
    });
    quitHookInstalled = true;
  }

  const active = server ??= { users: 0 };
  if (active.users >= 2) throw new Error('本地视觉服务正忙，请稍后再试。');
  clearTimeout(active.idle);
  active.users++;
  if (bundledCpu) releaseIdleBundledText();
  const startup = active.ready ??= start(active).catch((error) => {
    if (server === active) stopBundledVision();
    throw error;
  });
  let abort: ReturnType<typeof addAbortListener> | undefined;
  try {
    const signal = options.signal;
    const { baseUrl, apiKey } = await (signal ? Promise.race([
      startup, new Promise<never>((_, reject) => { abort = addAbortListener(signal, () => reject(signal.reason)); })
    ]) : startup);
    abort?.[Symbol.dispose]();
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(bundledCpu ? 120000 : 75000);
    const response = await fetch(baseUrl + '/v1/chat/completions', {
      method: 'POST', headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout, redirect: 'error',
      body: JSON.stringify({
        model: OFFLINE_VISION_MODEL, temperature: 0, max_tokens: options.maxTokens,
        messages: [{ role: 'user', content: [...imageParts, { type: 'text', text: prompt }] }],
        response_format: options.schema && {
          type: 'json_schema', json_schema: { name: 'visible_matches', strict: true, schema: options.schema }
        }
      })
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`本地视觉请求失败（HTTP ${response.status}）。`);
    }
    const data = await response.json() as { choices?: { message?: { content?: string } }[]; usage?: OfflineVisionReply['usage'] };
    const content = data.choices?.[0]?.message?.content?.trim();
    if (!content) throw new Error('本地视觉模型没有返回可用结果。');
    return { content, usage: data.usage };
  } finally {
    abort?.[Symbol.dispose]();
    active.users--;
    if (!active.users && server === active) {
      active.idle = setTimeout(() => { if (server === active && !active.users) stopBundledVision(); }, idleMs);
      active.idle.unref();
    }
  }
}
