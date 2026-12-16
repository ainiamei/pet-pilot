import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface DownloadProgressInfo {
  id?: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  resumedFromBytes: number;
  speedBytesPerSec: number;
  status: 'idle' | 'downloading' | 'verifying' | 'completed' | 'cancelled' | 'error';
  error?: string;
  destPath?: string;
}

export interface ResumableDownloadOptions {
  url: string;
  destPath: string;
  expectedSha256?: string;
  signal?: AbortSignal;
  onProgress?: (info: DownloadProgressInfo) => void;
  headers?: Record<string, string>;
}

export interface ResumableDownloadResult {
  ok: boolean;
  destPath: string;
  bytesWritten: number;
  resumedFromBytes: number;
  sha256?: string;
  cancelled?: boolean;
  error?: string;
}

export interface OfflineModelCatalogItem {
  id: string;
  name: string;
  filename: string;
  role: 'text' | 'vision_mmproj' | 'embedding';
  approxSizeLabel: string;
  defaultUrl: string;
  expectedSha256?: string;
  description: string;
  installed?: boolean;
  installedPath?: string;
  installedBytes?: number;
  partialBytes?: number;
}

export const BUILTIN_OFFLINE_MODEL_CATALOG: OfflineModelCatalogItem[] = [
  {
    id: 'qwen3.5-4b-text',
    name: 'Qwen3.5-4B 主文本模型 (Q4_K_M)',
    filename: 'text.gguf',
    role: 'text',
    approxSizeLabel: '~2.7 GB',
    defaultUrl:
      process.env.PETPILOT_MODEL_TEXT_URL ||
      'https://hf-mirror.com/Qwen/Qwen3-4B-GGUF/resolve/main/Qwen3-4B-Q4_K_M.gguf',
    description: '本地完全离线主对话与工具调用大脑，精简版按需下载后即可零联网运行。'
  },
  {
    id: 'qwen3.5-4b-mmproj',
    name: 'Qwen3.5-4B 视觉投影 (mmproj)',
    filename: 'text-mmproj.gguf',
    role: 'vision_mmproj',
    approxSizeLabel: '~650 MB',
    defaultUrl:
      process.env.PETPILOT_MODEL_MMPROJ_URL ||
      'https://hf-mirror.com/Qwen/Qwen2.5-VL-3B-Instruct-GGUF/resolve/main/mmproj-Qwen2.5-VL-3B-Instruct-f16.gguf',
    description: '本地离线看图、截屏理解与屏幕视觉操作定位所需的视觉编码器。'
  },
  {
    id: 'bge-small-embedding',
    name: '本地知识库向量模型 (Embedding)',
    filename: 'embedding.gguf',
    role: 'embedding',
    approxSizeLabel: '~330 MB',
    defaultUrl:
      process.env.PETPILOT_MODEL_EMBED_URL ||
      'https://hf-mirror.com/CompendiumLabs/bge-small-zh-v1.5-gguf/resolve/main/bge-small-zh-v1.5-q8_0.gguf',
    description: '加速本地文档 RAG 语义检索与个人知识库离线索引。'
  }
];

export async function computeFileSha256(filePath: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function parseContentRangeTotal(headerValue: string | null): number {
  if (!headerValue) return 0;
  const match = headerValue.match(/\/(\d+)\s*$/);
  return match ? Number(match[1]) : 0;
}

/**
 * Resumable HTTP downloader with Range resume (206 Partial Content), atomic `.part` -> final rename,
 * AbortSignal cancellation (retaining `.part` for later resume), and optional SHA-256 verification.
 */
export async function downloadFileResumable(opts: ResumableDownloadOptions): Promise<ResumableDownloadResult> {
  const { url, destPath, expectedSha256, signal, onProgress } = opts;
  const parsedUrl = new URL(url);
  if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    return { ok: false, destPath, bytesWritten: 0, resumedFromBytes: 0, error: '仅支持 HTTP/HTTPS 下载地址。' };
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const partPath = `${destPath}.part`;
  let existingBytes = 0;
  if (fs.existsSync(partPath)) {
    try {
      existingBytes = fs.statSync(partPath).size;
    } catch {
      existingBytes = 0;
    }
  }

  const headers: Record<string, string> = { ...(opts.headers || {}) };
  if (existingBytes > 0) {
    headers['Range'] = `bytes=${existingBytes}-`;
  }

  let resumedFromBytes = 0;
  let totalBytes = 0;
  let downloadedBytes = 0;
  const startedAt = Date.now();

  try {
    const resp = await fetch(parsedUrl.toString(), { headers, signal });
    if (resp.status === 416 && existingBytes > 0) {
      // Existing .part may already be complete; verify or fail cleanly
      downloadedBytes = existingBytes;
      totalBytes = existingBytes;
      resumedFromBytes = existingBytes;
    } else if (resp.status === 206) {
      resumedFromBytes = existingBytes;
      downloadedBytes = existingBytes;
      const contentLength = Number(resp.headers.get('content-length') || 0);
      totalBytes = parseContentRangeTotal(resp.headers.get('content-range')) || existingBytes + contentLength;
      if (!resp.body) throw new Error('响应流为空。');
      const ws = fs.createWriteStream(partPath, { flags: 'a' });
      const reader = resp.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (signal?.aborted) throw new Error('ABORTED');
          const buf = Buffer.from(value);
          if (!ws.write(buf)) {
            await new Promise<void>((r) => ws.once('drain', r));
          }
          downloadedBytes += buf.length;
          const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
          onProgress?.({
            downloadedBytes,
            totalBytes,
            percent: totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 0,
            resumedFromBytes,
            speedBytesPerSec: Math.round((downloadedBytes - resumedFromBytes) / elapsedSec),
            status: 'downloading',
            destPath
          });
        }
      } finally {
        reader.releaseLock();
        await new Promise<void>((r) => ws.end(r));
      }
    } else if (resp.status === 200) {
      // Server ignored Range or starting fresh: overwrite .part from byte 0
      resumedFromBytes = 0;
      downloadedBytes = 0;
      totalBytes = Number(resp.headers.get('content-length') || 0);
      if (!resp.body) throw new Error('响应流为空。');
      const ws = fs.createWriteStream(partPath, { flags: 'w' });
      const reader = resp.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (signal?.aborted) throw new Error('ABORTED');
          const buf = Buffer.from(value);
          if (!ws.write(buf)) {
            await new Promise<void>((r) => ws.once('drain', r));
          }
          downloadedBytes += buf.length;
          const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
          onProgress?.({
            downloadedBytes,
            totalBytes,
            percent: totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 0,
            resumedFromBytes: 0,
            speedBytesPerSec: Math.round(downloadedBytes / elapsedSec),
            status: 'downloading',
            destPath
          });
        }
      } finally {
        reader.releaseLock();
        await new Promise<void>((r) => ws.end(r));
      }
    } else {
      throw new Error(`HTTP ${resp.status}`);
    }

    onProgress?.({
      downloadedBytes,
      totalBytes: totalBytes || downloadedBytes,
      percent: 99,
      resumedFromBytes,
      speedBytesPerSec: 0,
      status: 'verifying',
      destPath
    });

    const actualSha = await computeFileSha256(partPath);
    if (expectedSha256 && actualSha.toLowerCase() !== expectedSha256.trim().toLowerCase()) {
      try {
        fs.rmSync(partPath, { force: true });
      } catch {}
      const errMsg = `SHA-256 校验失败（期望 ${expectedSha256.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…）`;
      onProgress?.({
        downloadedBytes,
        totalBytes,
        percent: 0,
        resumedFromBytes,
        speedBytesPerSec: 0,
        status: 'error',
        error: errMsg,
        destPath
      });
      return {
        ok: false,
        destPath,
        bytesWritten: downloadedBytes,
        resumedFromBytes,
        sha256: actualSha,
        error: errMsg
      };
    }

    fs.renameSync(partPath, destPath);
    onProgress?.({
      downloadedBytes,
      totalBytes: totalBytes || downloadedBytes,
      percent: 100,
      resumedFromBytes,
      speedBytesPerSec: 0,
      status: 'completed',
      destPath
    });
    return {
      ok: true,
      destPath,
      bytesWritten: downloadedBytes,
      resumedFromBytes,
      sha256: actualSha
    };
  } catch (err: any) {
    const isAbort = Boolean(signal?.aborted || err?.name === 'AbortError' || err?.message === 'ABORTED');
    if (isAbort) {
      onProgress?.({
        downloadedBytes,
        totalBytes,
        percent: totalBytes > 0 ? Math.round((downloadedBytes / totalBytes) * 100) : 0,
        resumedFromBytes,
        speedBytesPerSec: 0,
        status: 'cancelled',
        destPath
      });
      return {
        ok: false,
        destPath,
        bytesWritten: downloadedBytes,
        resumedFromBytes,
        cancelled: true,
        error: '下载已暂停（已保留断点分片，下次可继续续传）'
      };
    }
    const errMsg = err?.message || String(err);
    onProgress?.({
      downloadedBytes,
      totalBytes,
      percent: 0,
      resumedFromBytes,
      speedBytesPerSec: 0,
      status: 'error',
      error: errMsg,
      destPath
    });
    return {
      ok: false,
      destPath,
      bytesWritten: downloadedBytes,
      resumedFromBytes,
      error: errMsg
    };
  }
}

export class OfflineModelDownloadManager {
  private controllers = new Map<string, AbortController>();
  private states = new Map<string, DownloadProgressInfo>();

  listCatalog(modelsDir: string): Array<OfflineModelCatalogItem & { progress?: DownloadProgressInfo }> {
    return BUILTIN_OFFLINE_MODEL_CATALOG.map((item) => {
      const destPath = path.join(modelsDir, item.filename);
      const partPath = `${destPath}.part`;
      let installed = false;
      let installedBytes = 0;
      let partialBytes = 0;
      try {
        if (fs.existsSync(destPath)) {
          const st = fs.statSync(destPath);
          installed = st.isFile() && st.size > 0;
          installedBytes = st.size;
        }
        if (fs.existsSync(partPath)) {
          partialBytes = fs.statSync(partPath).size;
        }
      } catch {}
      return {
        ...item,
        installed,
        installedPath: installed ? destPath : undefined,
        installedBytes,
        partialBytes,
        progress: this.states.get(item.id)
      };
    });
  }

  async startDownload(params: {
    id: string;
    modelsDir: string;
    customUrl?: string;
    expectedSha256?: string;
    onProgress?: (info: DownloadProgressInfo) => void;
  }): Promise<ResumableDownloadResult> {
    const item = BUILTIN_OFFLINE_MODEL_CATALOG.find((c) => c.id === params.id);
    if (!item) {
      return { ok: false, destPath: '', bytesWritten: 0, resumedFromBytes: 0, error: `未知模型项：${params.id}` };
    }
    if (this.controllers.has(params.id)) {
      return { ok: false, destPath: path.join(params.modelsDir, item.filename), bytesWritten: 0, resumedFromBytes: 0, error: '该模型正在下载中。' };
    }
    const controller = new AbortController();
    this.controllers.set(params.id, controller);
    const destPath = path.join(params.modelsDir, item.filename);
    try {
      return await downloadFileResumable({
        url: (params.customUrl || '').trim() || item.defaultUrl,
        destPath,
        expectedSha256: params.expectedSha256 || item.expectedSha256,
        signal: controller.signal,
        onProgress: (info) => {
          const withId = { ...info, id: params.id };
          this.states.set(params.id, withId);
          params.onProgress?.(withId);
        }
      });
    } finally {
      this.controllers.delete(params.id);
    }
  }

  cancelDownload(id: string): boolean {
    const ctrl = this.controllers.get(id);
    if (!ctrl) return false;
    ctrl.abort();
    return true;
  }
}

export const sharedOfflineModelDownloadManager = new OfflineModelDownloadManager();
