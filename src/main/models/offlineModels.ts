import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { availableParallelism, tmpdir, totalmem } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { app, nativeImage, net } from 'electron';
import type { AIModelConfig } from '../../shared/types';
import { ModelVersionStore, type ManagedModelKind } from './modelVersionStore';
import { trackDiffusionSampling, type DiffusionSampling } from './diffusionProgress';
import { BundledAdapter } from './industrialAdapter';
import { TextSlot, waitForTextServer, type LocalTextProgress } from './textSlot';
import {
  buildWindowsLlamaServerFlags,
  detectWindowsGpuInfo,
  resolveWindowsInferenceProfile,
  type LocalComputeBackend,
  type WindowsInferenceProfile
} from './winInferenceTuning';

const adapterStore = new BundledAdapter();
const run = promisify(execFile);
const textModel = 'Qwen3.5-4B';
const imageModel = 'Stable Diffusion 1.5';
const exe = process.platform === 'win32' ? '.exe' : '';
export const constrainedMac = process.platform === 'darwin' && totalmem() <= 8 * 2 ** 30;
export const bundledCpu = process.platform !== 'darwin' || constrainedMac;
export const bundledCpuThreads = String(Math.min(8, availableParallelism()));

type ModelPaths = Pick<
  AIModelConfig,
  'localTextModelPath' | 'localDraftModelPath' | 'enableSpeculativeDecoding' | 'localImageModelPath'
>;

let versionsRoot: string | undefined;
let versions: ModelVersionStore | undefined;

export function managedOfflineModels(): ModelVersionStore {
  const root = path.join(app.getPath('userData'), 'offline-models');
  if (!versions || versionsRoot !== root) {
    versionsRoot = root;
    versions = new ModelVersionStore(root, { probe: probeOfflineModel });
  }
  return versions;
}

export function resolveDiscoveredOfflineWeights(opts: {
  userModelsDir: string;
  bundledModelsDir: string;
  managedTextFile?: string;
  selectedTextFile?: string;
}): {
  text: string;
  textMmproj?: string;
  embedding: string;
  fromUserDownload: { text: boolean; mmproj: boolean; embedding: boolean };
} {
  const userText = path.join(opts.userModelsDir, 'text.gguf');
  const bundledText = path.join(opts.bundledModelsDir, 'text.gguf');
  const userTextExists = Boolean(fileInfo(userText));

  const userMmproj = path.join(opts.userModelsDir, 'text-mmproj.gguf');
  const bundledMmproj = path.join(opts.bundledModelsDir, 'text-mmproj.gguf');
  const userMmprojExists = Boolean(fileInfo(userMmproj));
  const textMmproj = userMmprojExists ? userMmproj : fileInfo(bundledMmproj) ? bundledMmproj : undefined;

  const userEmbedding = path.join(opts.userModelsDir, 'embedding.gguf');
  const bundledEmbedding = path.join(opts.bundledModelsDir, 'embedding.gguf');
  const userEmbeddingExists = Boolean(fileInfo(userEmbedding));
  const embedding = userEmbeddingExists ? userEmbedding : bundledEmbedding;

  const fallbackText = userTextExists ? userText : bundledText;
  const text = opts.managedTextFile ?? opts.selectedTextFile ?? fallbackText;
  return {
    text,
    textMmproj,
    embedding,
    fromUserDownload: {
      text: !opts.managedTextFile && !opts.selectedTextFile && userTextExists,
      mmproj: userMmprojExists,
      embedding: userEmbeddingExists
    }
  };
}

function files(config: ModelPaths = {}) {
  const wsRoot = process.env.PETPILOT_WORKSPACE_ROOT;
  const root = app.isPackaged && !wsRoot
    ? path.join(process.resourcesPath, 'offline')
    : path.join(wsRoot || app.getAppPath(), 'offline-assets', `${process.platform}-${process.arch}`);
  const registry = managedOfflineModels();
  const managedText = registry.selectedWeight('text');
  const managedImage = registry.selectedWeight('image');
  const selectedText = modelPath(config.localTextModelPath, '.gguf');
  const selectedImage = modelPath(config.localImageModelPath, '.safetensors');
  const bundledModelsDir = path.join(root, 'models');
  const userModelsDir = path.join(app.getPath('userData'), 'offline-models');
  const bundledText = path.join(bundledModelsDir, 'text.gguf');
  const discovered = resolveDiscoveredOfflineWeights({
    userModelsDir,
    bundledModelsDir,
    managedTextFile: managedText?.file,
    selectedTextFile: selectedText
  });
  const activeText = discovered.text;
  const textMmproj = discovered.textMmproj;
  const explicitDraft = modelPath(config.localDraftModelPath, '.gguf');
  const autoDraft =
    config.enableSpeculativeDecoding !== false &&
    !constrainedMac &&
    !bundledCpu &&
    fileInfo(bundledText) &&
    path.resolve(activeText) !== path.resolve(bundledText)
      ? bundledText
      : undefined;
  const candidateDraft = explicitDraft ?? autoDraft;
  const draftText =
    config.enableSpeculativeDecoding !== false &&
    candidateDraft &&
    path.resolve(candidateDraft) !== path.resolve(activeText)
      ? candidateDraft
      : undefined;
  return {
    server: path.join(root, 'llama', 'llama-server' + exe),
    embedding: discovered.embedding,
    diffusion: path.join(root, 'diffusion', 'sd-cli' + exe),
    text: activeText,
    bundledText,
    draftText,
    textMmproj,
    image: managedImage?.file ?? selectedImage ?? path.join(bundledModelsDir, 'image.safetensors'),
    textAlias: managedText ? 'PetPilot-Managed' : selectedText ? 'PetPilot-Local' : textModel,
    textName: managedText?.version ?? (selectedText ? path.basename(selectedText) : textModel),
    imageName: managedImage?.version ?? (selectedImage ? path.basename(selectedImage) : imageModel)
  };
}

export function resolveUnifiedTextVisionMmproj(): { textPath: string; mmprojPath: string; serverPath: string } | undefined {
  const f = files();
  if (fileInfo(f.server) && fileInfo(f.text) && f.textMmproj && fileInfo(f.textMmproj)) {
    return { textPath: f.text, mmprojPath: f.textMmproj, serverPath: f.server };
  }
  return undefined;
}

function fileInfo(file: string) {
  try {
    const stat = statSync(file, { throwIfNoEntry: false });
    return stat?.isFile() && stat.size > 0 ? stat : undefined;
  } catch {
    return undefined;
  }
}

function modelPath(file: unknown, extension: string): string | undefined {
  return typeof file === 'string' && path.isAbsolute(file) && path.extname(file).toLowerCase() === extension && fileInfo(file)
    ? file : undefined;
}

export async function checkOfflineModelFile(file: string, kind: 'text' | 'image') {
  const supported = modelPath(file, kind === 'text' ? '.gguf' : '.safetensors');
  if (!supported) throw new Error('请选择可读取的本机模型文件。');
  const handle = await open(supported, 'r');
  try {
    const header = Buffer.alloc(9);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    const size = (await handle.stat()).size;
    const valid = kind === 'text'
      ? size > 24 && header.toString('ascii', 0, 4) === 'GGUF'
      : header[8] === 0x7b && header.readBigUInt64LE() > 2n && header.readBigUInt64LE() <= BigInt(Math.max(0, size - 8));
    if (bytesRead !== header.length || !valid) throw new Error(kind === 'text' ? '文件不是有效的 GGUF 模型。' : '文件不是有效的 safetensors 模型。');
  } finally {
    await handle.close();
  }
}

export async function offlineAdapterVersion(config: ModelPaths = {}) {
  const { text, bundledText, draftText } = files(config);
  if (text !== bundledText || draftText) return;
  return (await adapterStore.resolve(bundledText))?.version;
}

export function offlineModelStatus(config: ModelPaths = {}) {
  const { server, text, diffusion, image, textName, imageName } = files(config);
  return {
    textReady: Boolean(fileInfo(server) && fileInfo(text)),
    imageReady: Boolean(fileInfo(diffusion) && fileInfo(image)),
    textModel: textName,
    imageModel: imageName
  };
}

export function useBundledText(config: AIModelConfig): boolean {
  if (config.modelMode === 'bundled') return true;
  return config.modelMode !== 'configured' && config.provider === 'openai' &&
    (!config.apiKey?.trim() || !net.isOnline()) && offlineModelStatus(config).textReady;
}

export function allowBundledFallback(config: AIModelConfig): boolean {
  return config.modelMode !== 'configured' &&
    (config.provider === 'openai' || config.provider === 'ollama') &&
    offlineModelStatus(config).textReady;
}

const nativeEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^LLAMA_|^GGML_/i.test(key)));

async function localPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close((error) => {
        if (error) reject(error);
        else if (address && typeof address !== 'string') resolve(address.port);
        else reject(new Error('无法分配本地模型服务端口。'));
      });
    });
  });
}

interface LocalServer {
  identity: string;
  users: number;
  child?: ChildProcess;
  ready?: Promise<{ baseUrl: string; apiKey: string; model: string }>;
}

interface TextServer extends LocalServer {
  slot: TextSlot;
  loaded: boolean;
}

let activeServer: TextServer | undefined;
let textIdle: ReturnType<typeof setTimeout> | undefined;
let probeServer: LocalServer | undefined;
let embeddingServer: LocalServer | undefined;
let embeddingIdle: ReturnType<typeof setTimeout> | undefined;
let visionProjectorActivated = false;
let quitting = false;

export const TEXT_IDLE_UNLOAD_MS = 12 * 60 * 1000;

/**
 * Pure policy for lazy multimodal projector (`--mmproj`) attachment:
 * Text-only startups skip loading the ~650 MB vision projector (and keep `--no-warmup`),
 * cutting cold-start latency by 3x-5x until an actual vision/screenshot request arrives.
 */
export function resolveEffectiveTextMmproj(opts: {
  textMmproj?: string;
  requireVision?: boolean;
  visionProjectorActivated?: boolean;
}): string | undefined {
  if (!opts.textMmproj) return undefined;
  return opts.requireVision || opts.visionProjectorActivated ? opts.textMmproj : undefined;
}

export function buildLocalTextServerArgs(opts: {
  text: string;
  model: string;
  port: number;
  embeddings?: boolean;
  mmproj?: string;
  draftModel?: string;
  platform?: NodeJS.Platform;
  isConstrainedMac?: boolean;
  isBundledCpu?: boolean;
  cpuThreads?: string;
  windowsProfile?: WindowsInferenceProfile;
}): string[] {
  const embeddings = Boolean(opts.embeddings);
  const platform = opts.platform ?? process.platform;
  const isConstrainedMac = opts.isConstrainedMac ?? constrainedMac;
  const winProf = platform === 'win32' ? opts.windowsProfile : undefined;
  const isBundledCpu = winProf ? !winProf.useGpu : (opts.isBundledCpu ?? bundledCpu);
  const cpuThreads = opts.cpuThreads ?? bundledCpuThreads;
  const contextSize = embeddings
    ? '512'
    : winProf
      ? String(winProf.ctxSize)
      : isConstrainedMac
        ? '8192'
        : '16384';

  const args = [
    '--model', opts.text,
    '--alias', opts.model,
    '--host', '127.0.0.1',
    '--port', String(opts.port),
    '--ctx-size', contextSize,
    '--parallel', '1',
    '--no-webui'
  ];

  if (embeddings) {
    args.push('--embedding', '--pooling', 'cls', '--n-gpu-layers', '0');
  } else {
    args.push('--jinja', '--cache-reuse', '256', '--slot-prompt-similarity', '0.4');
    if (opts.mmproj) {
      args.push('--mmproj', opts.mmproj, '--image-max-tokens', isBundledCpu ? '512' : '1024');
      if (isBundledCpu) args.push('--no-mmproj-offload');
    }
    if (
      opts.draftModel &&
      !isConstrainedMac &&
      !isBundledCpu &&
      path.resolve(opts.draftModel) !== path.resolve(opts.text)
    ) {
      args.push(
        '--spec-draft-model', opts.draftModel,
        '--spec-draft-ngl', '99',
        '--spec-draft-n-max', '6',
        '--spec-draft-n-min', '1'
      );
    }
    if (winProf) {
      args.push(...buildWindowsLlamaServerFlags(winProf, { hasMmproj: Boolean(opts.mmproj) }));
    } else {
      if (platform === 'darwin') {
        args.push('--n-gpu-layers', isConstrainedMac ? '0' : '99');
      }
      if (!isBundledCpu) {
        args.push('--flash-attn', 'on');
        if (platform === 'darwin' && opts.model === textModel && !opts.mmproj && !opts.draftModel) {
          args.push('--no-warmup');
        }
      } else {
        args.push('--threads', cpuThreads, '--batch-size', '256', '--ubatch-size', '128', '--no-warmup');
      }
    }
  }
  return args;
}

function scheduleTextIdleUnload(instance: TextServer): void {
  if (activeServer !== instance || instance.users !== 0 || textIdle) return;
  textIdle = setTimeout(() => {
    if (activeServer === instance) releaseIdleBundledText();
  }, TEXT_IDLE_UNLOAD_MS);
  textIdle.unref();
}

function cancelIdleUnload(): void {
  clearTimeout(textIdle);
  textIdle = undefined;
}

async function startServer(
  instance: LocalServer,
  server: string,
  text: string,
  model: string,
  signal?: AbortSignal,
  embeddings = false,
  mmproj?: string,
  draftModel?: string,
  adapter?: string,
  windowsProfile?: WindowsInferenceProfile
) {
  const isCurrent = () => !quitting && !signal?.aborted && (activeServer === instance || probeServer === instance || embeddingServer === instance);
  const port = await localPort();
  signal?.throwIfAborted();
  if (!isCurrent()) throw new Error('本地模型服务已停止。');
  const baseUrl = `http://127.0.0.1:${port}`;
  const apiKey = randomBytes(24).toString('hex');
  const validMmproj = !embeddings && mmproj && fileInfo(mmproj) ? mmproj : undefined;
  const validDraft = !embeddings && draftModel && fileInfo(draftModel) ? draftModel : undefined;
  const args = buildLocalTextServerArgs({
    text,
    model,
    port,
    embeddings,
    mmproj: validMmproj,
    draftModel: validDraft,
    windowsProfile
  });
  if (adapter && !embeddings && !validMmproj && !validDraft) args.push('--lora', adapter);
  const child = spawn(server, args, { cwd: path.dirname(server), windowsHide: true,
    env: { ...nativeEnv(), LLAMA_API_KEY: apiKey }, stdio: ['ignore', 'ignore', 'pipe'] });
  instance.child = child;

  let failure: Error | undefined;
  let diagnostics = '';
  child.stderr?.on('data', (data: Buffer) => { diagnostics = (diagnostics + data.toString()).slice(-1200); });
  child.once('error', (error) => { failure = error; });
  child.once('exit', (code) => {
    failure ??= new Error(`退出状态 ${code}`);
    if (instance.child !== child || (adapter && activeServer === instance && !activeServer.loaded)) return;
    if (activeServer === instance) {
      activeServer = undefined;
      cancelIdleUnload();
    }
    if (embeddingServer === instance) embeddingServer = undefined;
  });

  try {
    // A freshly copied arm64 app can spend over 90 seconds validating and loading
    // its first model on a low-memory Mac. Keep the small embedding server bounded.
    const startupMs = constrainedMac && !embeddings ? 180_000 : 90_000;
    const started = Date.now();
    const deadline = started + startupMs;
    while (!failure && isCurrent() && Date.now() < deadline) {
      const timeout = AbortSignal.timeout(1000);
      // Node fetch talks directly to loopback regardless of the Electron/system proxy.
      const probe = await fetch(baseUrl + '/v1/models', {
        headers: { Authorization: 'Bearer ' + apiKey },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error'
      }).catch(() => undefined);
      if (probe?.ok) {
        const body = await probe.json() as { data?: { id?: string }[] };
        if (isCurrent() && !failure && body.data?.some((entry) => entry.id === model)) return { baseUrl: baseUrl + '/v1', apiKey, model };
      } else {
        await probe?.body?.cancel().catch(() => {});
      }
      await delay(!embeddings && Date.now() - started < 2000 ? 100 : 250, undefined, { signal });
    }
    signal?.throwIfAborted();
    throw new Error(`内置推理服务启动失败（${failure?.message || '加载超时'}）。${diagnostics.trim().split('\n').slice(-2).join(' ')}`);
  } catch (error) {
    child.kill();
    throw error;
  }
}

function textServer(config: AIModelConfig, requireVision = false) {
  if (quitting) throw new Error('应用正在退出。');
  if (requireVision) visionProjectorActivated = true;
  const { server, text, bundledText, textAlias, textMmproj, draftText } = files(config);
  const effectiveMmproj = resolveEffectiveTextMmproj({
    textMmproj,
    requireVision,
    visionProjectorActivated
  });
  const fingerprints = [server, text, effectiveMmproj, draftText].map((file) => {
    if (!file) return null;
    const info = fileInfo(file);
    if (!info) throw new Error('没有找到内置推理引擎或模型，请安装包含模型的离线版。');
    return [file, info.ino, info.mtimeMs, info.size];
  });
  const useAdapter = config.enableIndustrialAdapter !== false && text === bundledText &&
    !effectiveMmproj && !draftText && Boolean(fileInfo(path.resolve(text, '../../industrial/manifest.json')));
  const preferredWinBackend: LocalComputeBackend = config.localComputeBackend || 'auto';
  const identity = JSON.stringify([textAlias, fingerprints, useAdapter, process.platform === 'win32' ? preferredWinBackend : 'default']);
  if (activeServer && activeServer.identity !== identity) {
    if (activeServer.users) throw new Error('正在使用原模型。请在推理结束后切换模型。');
    releaseIdleBundledText(false);
  }
  const instance: TextServer = activeServer ??= { identity, users: 0, slot: new TextSlot(), loaded: false };
  async function startWithWinFallback(mm?: string, draft?: string, adapterFile?: string) {
    if (process.platform !== 'win32') {
      return startServer(instance, server, text, textAlias, undefined, false, mm, draft, adapterFile);
    }
    const gpu = detectWindowsGpuInfo();
    const primaryProfile = resolveWindowsInferenceProfile({ preferredBackend: preferredWinBackend, gpu });
    try {
      return await startServer(instance, server, text, textAlias, undefined, false, mm, draft, adapterFile, primaryProfile);
    } catch (err) {
      if (!primaryProfile.useGpu || activeServer !== instance || quitting) throw err;
      const cpuFallback = resolveWindowsInferenceProfile({ preferredBackend: 'cpu', gpu, forceCpuFallback: true });
      console.warn(`[offlineModels] Windows ${primaryProfile.backend} startup failed, falling back to CPU:`, err);
      return startServer(instance, server, text, textAlias, undefined, false, mm, draft, adapterFile, cpuFallback);
    }
  }
  async function loadText() {
    const adapter = useAdapter ? await adapterStore.resolve(text) : undefined;
    if (adapter) {
      try {
        return await startWithWinFallback(undefined, undefined, adapter.file);
      } catch (error) {
        if (activeServer !== instance || quitting) throw error;
        adapterStore.disable(adapter);
        console.warn('工业适配器启动失败，本次运行已恢复原模型。');
      }
    }
    return startWithWinFallback(effectiveMmproj, draftText);
  }
  const startup = instance.ready ??= loadText()
    .then((connection) => {
      if (quitting || activeServer !== instance) throw new Error('本地模型服务已停止。');
      instance.loaded = true;
      return connection;
    })
    .catch((error) => {
      if (activeServer === instance) {
        activeServer = undefined;
        cancelIdleUnload();
      }
      throw error;
    });
  return { instance, startup };
}

export async function withBundledText<T>(
  config: AIModelConfig,
  signal: AbortSignal | undefined,
  runInference: (resolved: AIModelConfig) => Promise<T>,
  progress?: LocalTextProgress,
  opts?: { requireVision?: boolean }
): Promise<T> {
  signal?.throwIfAborted();
  const { instance, startup } = textServer(config, Boolean(opts?.requireVision));
  cancelIdleUnload();
  instance.users++;
  try {
    const ready = waitForTextServer(startup, signal);
    if (!instance.loaded) progress?.('loading');
    const { model, ...connection } = await ready;
    return await instance.slot.run(async () => {
      if (quitting || activeServer !== instance) throw new Error('本地模型服务已停止。');
      return runInference({ ...config, ...connection, modelMode: 'bundled', provider: 'openai', workspaceId: undefined,
        mainModel: model, coderModel: model, visionModel: '', grounderModel: '' });
    }, signal, progress);
  } finally {
    instance.users--;
    scheduleTextIdleUnload(instance);
    progress?.(undefined);
  }
}

export function getBundledTextRuntimeState() {
  return {
    warm: Boolean(activeServer?.loaded),
    warming: Boolean(activeServer && !activeServer.loaded),
    idleUnloadMinutes: Math.round(TEXT_IDLE_UNLOAD_MS / 60000)
  };
}

/** Join demand loading without reserving an inference slot or extending an existing idle timer. */
export async function prewarmBundledText(config: AIModelConfig): Promise<boolean> {
  if (quitting || imageJob || totalmem() <= 8 * 2 ** 30 || !useBundledText(config)) return false;
  try {
    const { instance, startup } = textServer(config);
    await startup;
    scheduleTextIdleUnload(instance);
    return activeServer === instance;
  } catch {
    // Demand loading retries and reports diagnostics to the requesting turn.
    return false;
  }
}

export const localEmbeddingVersion = 'bge-small-zh-v1.5-q8:5a88d266';
const embeddingAlias = 'PetPilot-BGE';

export function bundledEmbeddingReady(): boolean {
  const { server, embedding } = files();
  return Boolean(fileInfo(server) && fileInfo(embedding));
}

export async function embedLocally(texts: string[], query = false): Promise<number[][] | null> {
  if (!texts.length || !bundledEmbeddingReady() || quitting) return null;
  clearTimeout(embeddingIdle);
  const { server, embedding } = files();
  const instance = embeddingServer ??= { identity: embedding, users: 0 };
  instance.users++;
  try {
    const connection = await (instance.ready ??= startServer(instance, server, embedding, embeddingAlias, undefined, true).catch((error) => {
      if (embeddingServer === instance) embeddingServer = undefined;
      throw error;
    }));
    const prefix = query ? '为这个句子生成表示以用于检索相关文章：' : '';
    const input = texts.map((text) => prefix + [...text].slice(0, 390).join(''));
    const response = await fetch(connection.baseUrl + '/embeddings', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + connection.apiKey },
      body: JSON.stringify({ model: embeddingAlias, input, encoding_format: 'float' })
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const body = await response.json() as { data?: Array<{ index: number; embedding: number[] }> };
    const rows = body.data?.sort((left, right) => left.index - right.index);
    if (!rows || rows.length !== texts.length || !rows.every(({ index, embedding }, i) =>
        index === i && Array.isArray(embedding) && embedding.length === 512 && embedding.every(Number.isFinite))) return null;
    return rows.map(({ embedding }) => embedding.map((value) => Number(value.toFixed(5))));
  } catch {
    return null;
  } finally {
    if (--instance.users === 0 && embeddingServer === instance) {
      embeddingIdle = setTimeout(() => {
        if (embeddingServer !== instance || instance.users !== 0) return;
        embeddingServer = undefined;
        instance.child?.kill();
      }, 45_000);
      embeddingIdle.unref();
    }
  }
}

export function stopOfflineModels() {
  quitting = true;
  visionProjectorActivated = false;
  versions?.cancel();
  cancelIdleUnload();
  activeServer?.child?.kill();
  activeServer = undefined;
  probeServer?.child?.kill();
  clearTimeout(embeddingIdle);
  embeddingServer?.child?.kill();
  imageJob?.abort();
}

let imageJob: AbortController | undefined;

export function releaseIdleBundledText(resetVision = true): void {
  if (activeServer?.users !== 0) return;
  cancelIdleUnload();
  if (resetVision) visionProjectorActivated = false;
  const idle = activeServer;
  activeServer = undefined;
  idle.child?.kill();
}

async function withImageJob<T>(signal: AbortSignal, render: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (quitting || imageJob) throw new Error('本地绘图引擎正忙。');
  signal.throwIfAborted();
  const controller = new AbortController();
  imageJob = controller;
  if (bundledCpu) releaseIdleBundledText();
  try {
    return await render(AbortSignal.any([signal, controller.signal]));
  } finally {
    if (imageJob === controller) imageJob = undefined;
  }
}

async function renderImage(
  executable: string, weight: string, prompt: string, output: string,
  options: { size: number; steps: number; timeout: number; signal: AbortSignal; negativePrompt?: string; randomSeed?: boolean; onSampling?: (sampling: DiffusionSampling) => void }
) {
  const { size, steps, timeout, signal } = options;
  const args = ['-m', weight, '-p', prompt, '-W', String(size), '-H', String(size),
    '--steps', String(steps), '-o', output];
  if (options.negativePrompt) args.push('-n', options.negativePrompt);
  if (options.randomSeed) args.push('--seed', '-1');
  if (bundledCpu) args.push('--backend', 'cpu', '--threads', bundledCpuThreads, '--mmap');
  if (constrainedMac) args.push('--type', 'f16');
  const drawing = run(executable, args, {
    cwd: path.dirname(executable), windowsHide: true, timeout, signal,
    env: nativeEnv(), maxBuffer: 4 * 1024 * 1024
  });
  if (options.onSampling) {
    const reader = trackDiffusionSampling(steps, options.onSampling);
    for (const stream of [drawing.child.stdout, drawing.child.stderr]) {
      const read = reader();
      stream?.on('data', (chunk) => read(chunk.toString()));
      stream?.once('end', () => read('\n'));
    }
  }
  await drawing.catch((error) => {
    signal.throwIfAborted();
    throw new Error(error.killed ? '本地绘图引擎超过等待时限。' :
      `本地绘图引擎运行失败（${error.code || '未知错误'}）。请检查可用内存和离线模型文件。`);
  });
  signal.throwIfAborted();
  const data = await readFile(output);
  const actualSize = nativeImage.createFromBuffer(data).getSize();
  if (data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || actualSize.width !== size || actualSize.height !== size) {
    throw new Error(`绘图引擎没有输出可读取的 ${size} × ${size} PNG。`);
  }
}

export async function generateLocalImage(
  prompt: string, workspace: string, signal: AbortSignal, config: ModelPaths = {},
  options: { negativePrompt?: string; size?: number; steps?: number; randomSeed?: boolean; onSampling?: (sampling: DiffusionSampling) => void } = {}
): Promise<string> {
  if (!prompt.trim() || prompt.length > 2000) throw new Error('请输入 1 至 2000 字的画面描述。');
  const { diffusion, image } = files(config);
  if (!fileInfo(diffusion) || !fileInfo(image)) throw new Error('没有找到内置绘图模型，请安装包含模型的离线版。');
  return withImageJob(signal, async (activeSignal) => {
    const stage = await mkdtemp(path.join(workspace, '.petpilot-image-'));
    try {
      const output = path.join(stage, 'image.png');
      const size = options.size ?? 512;
      const inferenceSize = bundledCpu ? Math.min(384, size) : size;
      await renderImage(diffusion, image, prompt.trim(), output, {
        size: inferenceSize, steps: options.steps ?? (inferenceSize < size ? 12 : 20), timeout: 600000, signal: activeSignal,
        negativePrompt: options.negativePrompt, randomSeed: options.randomSeed, onSampling: options.onSampling
      });
      const destination = path.join(workspace, `Intovo-${randomUUID().slice(0, 12)}.png`);
      if (inferenceSize !== size) {
        const image = nativeImage.createFromPath(output).resize({ width: size, height: size, quality: 'best' });
        await writeFile(output, image.toPNG());
      }
      activeSignal.throwIfAborted();
      await rename(output, destination);
      return destination;
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  });
}

export async function probeOfflineModel(kind: ManagedModelKind, candidate: string, signal: AbortSignal): Promise<void> {
  await checkOfflineModelFile(candidate, kind);
  signal.throwIfAborted();
  const { server, diffusion } = files();
  if (kind === 'image') {
    if (!fileInfo(diffusion)) throw new Error('没有找到本地绘图引擎。');
    return withImageJob(signal, async (activeSignal) => {
      const stage = await mkdtemp(path.join(tmpdir(), 'petpilot-image-probe-'));
      try {
        await renderImage(diffusion, candidate, 'A red square', path.join(stage, 'probe.png'),
          { size: 128, steps: 1, timeout: 180000, signal: activeSignal });
      } finally {
        await rm(stage, { recursive: true, force: true });
      }
    });
  }
  if (!fileInfo(server) || quitting) throw new Error('没有找到本地推理引擎。');
  if (probeServer) throw new Error('已有模型正在试运行。');
  const instance: LocalServer = { identity: candidate, users: 0 };
  probeServer = instance;
  try {
    const endpoint = await startServer(instance, server, candidate, 'PetPilot-Upgrade-Probe', signal);
    const response = await fetch(endpoint.baseUrl + '/completions', {
      method: 'POST', redirect: 'error',
      headers: { Authorization: 'Bearer ' + endpoint.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: endpoint.model, prompt: 'Hello', max_tokens: 1, stream: false }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(60000)])
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error('新模型未完成试运行。');
    }
    const result = await response.json() as { choices?: Array<{ text?: string }>; usage?: { completion_tokens?: number } };
    if (typeof result.choices?.[0]?.text !== 'string' || (result.usage?.completion_tokens ?? 0) < 1) {
      throw new Error('新模型没有产生有效的试运行结果。');
    }
  } finally {
    probeServer = undefined;
    instance.child?.kill();
  }
}
