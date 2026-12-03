import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, lstatSync, readFileSync } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, statfs } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export type ManagedModelKind = 'text' | 'image';
export interface ManagedModelRevision {
  version: string;
  bytes: number;
  sha256: string;
}

interface ModelManifest extends ManagedModelRevision {
  kind: ManagedModelKind;
  source: { file: string } | { url: string };
}

interface ModelTrack {
  active: ManagedModelRevision | null;
  previous?: ManagedModelRevision | null;
}

interface TransferProgress {
  kind: ManagedModelKind;
  version: string;
  stage: 'transfer' | 'verify' | 'probe';
  bytes: number;
  total: number;
}

export interface ManagedModelStatus {
  text: ModelTrack;
  image: ModelTrack;
  progress?: TransferProgress;
}

const kinds = ['text', 'image'] as const;
const extensions = { text: '.gguf', image: '.safetensors' };
const shaPattern = /^[a-f0-9]{64}$/;
const versionPattern = /^[\p{L}\p{N}][\p{L}\p{N} ._+-]{0,79}$/u;
const maxManifestBytes = 16 * 1024;
const idleTimeoutMs = 45000;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readRevision(value: unknown): ManagedModelRevision | undefined {
  if (!isObject(value) || typeof value.version !== 'string' || !versionPattern.test(value.version) ||
      typeof value.sha256 !== 'string' || !shaPattern.test(value.sha256) ||
      typeof value.bytes !== 'number' || !Number.isSafeInteger(value.bytes) || value.bytes < 24) return;
  return { version: value.version, bytes: value.bytes, sha256: value.sha256 };
}

function safeModelUrl(input: string): URL {
  const url = new URL(input);
  const host = url.hostname;
  const modelHost = host === 'huggingface.co' || host === 'hf.co' || host === 'cdn-lfs.huggingface.co' ||
    /^cdn-lfs(?:-[a-z0-9]+)*\.hf\.co$/.test(host) || host === 'cas-bridge.xethub.hf.co' ||
    host === 'github.com' || host === 'release-assets.githubusercontent.com' || host === 'objects.githubusercontent.com';
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !modelHost) {
    throw new Error('下载地址须为 Hugging Face 或 GitHub 模型发行页的 HTTPS 链接。也可以导入本地模型文件。');
  }
  return url;
}

async function readManifest(file: string): Promise<ModelManifest> {
  const handle = await open(file, 'r');
  let manifest: unknown;
  try {
    const buffer = Buffer.alloc(maxManifestBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > maxManifestBytes) throw new Error('模型版本清单超过 16 KB。');
    try {
      manifest = JSON.parse(buffer.toString('utf-8', 0, bytesRead).replace(/^\uFEFF/, ''));
    } catch {
      throw new Error('模型版本清单须为有效的 JSON。');
    }
  } finally {
    await handle.close();
  }

  const revision = readRevision(manifest);
  if (!isObject(manifest) || manifest.schemaVersion !== 1 || !revision ||
      (manifest.kind !== 'text' && manifest.kind !== 'image') || !isObject(manifest.source)) {
    throw new Error('模型版本清单需要 schemaVersion、kind、version、bytes、sha256 和 source。');
  }
  const { kind, source } = manifest;
  if (typeof source.file === 'string' && source.url === undefined &&
      !/[\\/:\u0000-\u001f]/.test(source.file) && path.basename(source.file) === source.file &&
      path.extname(source.file).toLowerCase() === extensions[kind]) {
    return { ...revision, kind, source: { file: path.resolve(path.dirname(file), source.file) } };
  }
  if (typeof source.url === 'string' && source.file === undefined) {
    return { ...revision, kind, source: { url: safeModelUrl(source.url).href } };
  }
  throw new Error('清单的 source 应指定同目录下的模型文件名，或一个 HTTPS 下载地址。');
}

async function regularFileSize(file: string): Promise<number | undefined> {
  const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return;
    throw error;
  });
  if (stat && !stat.isFile()) throw new Error('模型路径不是普通文件。');
  return stat?.size;
}

async function matchesRevision(file: string, revision: ManagedModelRevision, signal: AbortSignal): Promise<boolean> {
  if (await regularFileSize(file) !== revision.bytes) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
  return hash.digest('hex') === revision.sha256;
}

interface VersionStoreDependencies {
  probe: (kind: ManagedModelKind, candidate: string, signal: AbortSignal) => Promise<void>;
  fetch?: typeof fetch;
  freeBytes?: (directory: string) => Promise<bigint>;
}

export class ModelVersionStore {
  private readonly revisionsDir: string;
  private readonly stateFile: string;
  private state: Record<ManagedModelKind, ModelTrack> = { text: { active: null }, image: { active: null } };
  private operation?: AbortController;
  private progress?: TransferProgress;

  constructor(private readonly directory: string, private readonly dependencies: VersionStoreDependencies) {
    this.revisionsDir = path.join(directory, 'revisions');
    this.stateFile = path.join(directory, 'versions.json');
    try {
      const state: unknown = JSON.parse(readFileSync(this.stateFile, 'utf8'));
      if (!isObject(state) || state.schemaVersion !== 1) return;
      for (const kind of kinds) {
        const track = state[kind];
        if (!isObject(track)) continue;
        this.state[kind] = {
          active: readRevision(track.active) ?? null,
          previous: track.previous === null ? null : readRevision(track.previous)
        };
      }
    } catch {}
  }

  status(): ManagedModelStatus {
    return { ...this.state, progress: this.progress ? { ...this.progress } : undefined };
  }

  selectedWeight(kind: ManagedModelKind): { file: string; version: string } | undefined {
    const { active, previous } = this.state[kind];
    // An explicitly restored bundled version remains selected even if a managed previous version exists.
    if (!active) return;
    for (const revision of [active, previous]) {
      if (!revision) continue;
      const file = this.weight(kind, revision);
      try {
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (stat?.isFile() && stat.size === revision.bytes) return { file, version: revision.version };
      } catch {}
    }
  }

  cancel(): boolean {
    if (!this.operation || this.operation.signal.aborted || !this.progress) return false;
    this.operation.abort(new Error('模型更新已取消。再次选择相同清单可续传。'));
    return true;
  }

  async install(manifestPath: string): Promise<void> {
    await this.exclusive(async (signal) => {
      const manifest = await readManifest(manifestPath);
      const { kind, version, bytes, sha256 } = manifest;
      const revision = { version, bytes, sha256 };
      const track = this.state[kind];
      const published = this.weight(kind, revision);
      const partial = path.join(this.revisionsDir, '.staging-' + path.basename(published));
      await mkdir(this.revisionsDir, { recursive: true, mode: 0o700 });
      // Keep one resumable transfer per model kind. Installed and previous revisions use separate names.
      const stagedPattern = new RegExp(`^\\.staging-${kind}-[a-f0-9]{64}\\${extensions[kind]}$`);
      for (const file of await readdir(this.revisionsDir)) {
        if (file !== path.basename(partial) && stagedPattern.test(file)) {
          await rm(path.join(this.revisionsDir, file), { force: true });
        }
      }
      this.progress = { kind, version, stage: 'verify', bytes: 0, total: bytes };
      const reusable = await matchesRevision(published, revision, signal);
      if (!reusable) {
        let written = await regularFileSize(partial) ?? 0;
        if (written > bytes) {
          await rm(partial, { force: true });
          written = 0;
        }
        if (written < bytes) {
          this.progress.stage = 'transfer';
          this.progress.bytes = written;
          await this.checkSpace(bytes - written);
          await this.transfer(manifest, partial, written, signal);
        }
      }
      signal.throwIfAborted();
      this.progress = { ...this.progress, stage: 'verify', bytes };
      const candidate = reusable ? published : partial;
      if (!reusable && !await matchesRevision(candidate, revision, signal)) {
        await rm(partial, { force: true });
        throw new Error('模型文件 SHA-256 校验失败。当前版本仍可使用。');
      }
      if (track.active?.sha256 === sha256 && track.active?.version === version && reusable) return;
      this.progress = { ...this.progress, stage: 'probe' };
      await this.dependencies.probe(kind, candidate, signal);
      signal.throwIfAborted();

      if (!reusable) {
        const file = await open(candidate, 'r+');
        try {
          await file.sync();
        } finally {
          await file.close();
        }
        signal.throwIfAborted();
        await rename(candidate, published);
      }
      signal.throwIfAborted();
      await this.activate(kind, { active: revision, previous: track.active });
    });
  }

  async rollback(kind: ManagedModelKind): Promise<void> {
    await this.exclusive(async (signal) => {
      const { active, previous } = this.state[kind];
      if (previous === undefined) throw new Error('没有可恢复的上一版模型。');
      if (previous && !await matchesRevision(this.weight(kind, previous), previous, signal)) {
        throw new Error('上一版模型文件缺失或损坏，可停用当前更新版本。');
      }
      await this.activate(kind, { active: previous, previous: active });
    });
  }

  async useBundled(kind: ManagedModelKind): Promise<void> {
    await this.exclusive(async () => {
      const { active } = this.state[kind];
      if (active) await this.activate(kind, { active: null, previous: active });
    });
  }

  private async exclusive(run: (signal: AbortSignal) => Promise<void>) {
    if (this.operation) throw new Error('另一个模型版本操作正在进行。');
    const controller = new AbortController();
    this.operation = controller;
    try {
      await run(controller.signal);
    } catch (error) {
      controller.signal.throwIfAborted();
      if ((error as NodeJS.ErrnoException)?.code === 'ENOSPC') {
        throw new Error('磁盘空间不足，当前模型版本仍可使用。');
      }
      throw error;
    } finally {
      this.operation = undefined;
      this.progress = undefined;
    }
  }

  private weight(kind: ManagedModelKind, revision: ManagedModelRevision) {
    return path.join(this.revisionsDir, kind + '-' + revision.sha256 + extensions[kind]);
  }

  private async checkSpace(bytes: number) {
    const available = this.dependencies.freeBytes
      ? await this.dependencies.freeBytes(this.directory)
      : await statfs(this.directory, { bigint: true }).then((stat) => stat.bavail * stat.bsize);
    if (available < BigInt(bytes)) {
      throw new Error(`磁盘空间不足，下载还需要约 ${Math.ceil(bytes / 1024 / 1024)} MiB。当前模型版本仍可使用。`);
    }
  }

  private async transfer(manifest: ModelManifest, partial: string, offset: number, signal: AbortSignal) {
    let source: Readable;
    const timeout = new AbortController();
    const transferSignal = AbortSignal.any([signal, timeout.signal]);
    const onIdle = () => timeout.abort(new Error('下载等待超时。再次选择相同清单可续传。'));
    const idle = setTimeout(onIdle, idleTimeoutMs);
    idle.unref();
    try {
      if ('file' in manifest.source) {
        if (await regularFileSize(manifest.source.file) !== manifest.bytes) throw new Error('本地模型文件大小与清单不符。');
        source = createReadStream(manifest.source.file, { start: offset, signal: transferSignal });
      } else {
        const response = await this.openDownload(manifest.source.url, offset, transferSignal);
        if (offset && response.status === 200) {
          // Hosts without Range support can restart from zero. Discard only the incomplete candidate.
          offset = 0;
          await rm(partial, { force: true });
          try {
            await this.checkSpace(manifest.bytes);
          } catch (error) {
            await response.body?.cancel().catch(() => {});
            throw error;
          }
        }
        const expectedRange = `bytes ${offset}-${manifest.bytes - 1}/${manifest.bytes}`;
        if (!response.body || (offset ? response.status !== 206 || response.headers.get('content-range') !== expectedRange : response.status !== 200)) {
          await response.body?.cancel().catch(() => {});
          throw new Error('模型下载响应不完整，请稍后重试。');
        }
        source = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream);
      }
      const progress = this.progress!;
      progress.bytes = offset;
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          idle.refresh();
          if (progress.bytes + chunk.length > manifest.bytes) {
            callback(new Error('模型下载大小超出清单指定值。'));
          } else {
            progress.bytes += chunk.length;
            callback(null, chunk);
          }
        }
      });
      await pipeline(source, meter, createWriteStream(partial, { flags: offset ? 'a' : 'w', mode: 0o600 }), { signal: transferSignal });
      if (progress.bytes !== manifest.bytes) throw new Error('模型下载提前结束。再次选择相同清单可续传。');
    } catch (error) {
      transferSignal.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(idle);
    }
  }

  private async openDownload(url: string, offset: number, signal: AbortSignal): Promise<Response> {
    const request = this.dependencies.fetch ?? fetch;
    let address = safeModelUrl(url);
    const headers: Record<string, string> = { 'Accept-Encoding': 'identity' };
    if (offset) headers.Range = `bytes=${offset}-`;
    for (let redirects = 0; redirects < 6; redirects++) {
      const response = await request(address, { method: 'GET', headers, redirect: 'manual', credentials: 'omit', signal })
        .catch(() => {
          signal.throwIfAborted();
          throw new Error('无法连接模型下载服务。再次选择相同清单可续传。');
        });
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location) break;
      address = safeModelUrl(new URL(location, address).href);
    }
    throw new Error('模型下载服务重定向失败。');
  }

  private async activate(kind: ManagedModelKind, track: ModelTrack) {
    const next = { ...this.state, [kind]: track };
    const temporary = this.stateFile + '.' + randomUUID() + '.tmp';
    try {
      const output = await open(temporary, 'wx', 0o600);
      try {
        await output.writeFile(JSON.stringify({ schemaVersion: 1, ...next }) + '\n');
        await output.sync();
      } finally {
        await output.close();
      }
      await rename(temporary, this.stateFile);
      this.state = next;
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }

    const keep = new Set([track.active, track.previous].filter((item): item is ManagedModelRevision => !!item)
      .map((item) => path.basename(this.weight(kind, item))));
    const candidates = await readdir(this.revisionsDir).catch(() => []);
    const pattern = new RegExp(`^${kind}-[a-f0-9]{64}\\${extensions[kind]}$`);
    for (const file of candidates) {
      if (pattern.test(file) && !keep.has(file)) await rm(path.join(this.revisionsDir, file), { force: true }).catch(() => {});
    }
  }
}
