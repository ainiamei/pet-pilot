import { app, shell } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { gt, prerelease, valid } from 'semver';
import { UpdaterState } from '../../shared/types';
import { downloadFileResumable } from '../models/offlineModelDownloader';

export const DEFAULT_ECS_UPDATE_FEED_URL = 'http://106.14.137.99/downloads/petpilot/release.json';

export interface ParsedUpdateManifest {
  version: string;
  notes?: string;
  downloadUrl?: string;
  sha256?: string;
  format: 'json' | 'yaml';
}

function resolveFeedDownloadUrl(rawUrl: unknown, sourceUrl: string): string | undefined {
  if (typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim().replace(/^['"]|['"]$/g, '');
  if (!trimmed) return undefined;
  try {
    const resolved = new URL(trimmed, sourceUrl);
    if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
      return resolved.toString();
    }
  } catch {}
  return undefined;
}

/**
 * Parses both JSON (`release.json`, GitHub Releases API) and electron-updater YAML
 * (`latest-mac.yml`, `latest.yml`) update feeds, resolving relative artifact paths
 * against `sourceUrl`.
 */
export function parseUpdateManifestPayload(rawText: string, sourceUrl: string): ParsedUpdateManifest {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    throw new Error('更新清单内容为空。');
  }

  // Try JSON first when payload looks like a JSON object
  if (trimmed.startsWith('{')) {
    const data = JSON.parse(trimmed) as {
      version?: unknown;
      tag_name?: unknown;
      notes?: unknown;
      body?: unknown;
      downloadUrl?: unknown;
      html_url?: unknown;
      landingUrl?: unknown;
      sha256?: unknown;
      artifacts?: Array<{ kind?: string; filename?: string; url?: string; sha256?: string }>;
    };
    const remote = data?.version ?? data?.tag_name;
    const remoteVer = typeof remote === 'string' ? valid(remote.trim()) : null;
    if (!remoteVer) throw new Error('版本格式无效。');
    const downloadUrl =
      resolveFeedDownloadUrl(data.downloadUrl, sourceUrl) ||
      resolveFeedDownloadUrl(data.html_url, sourceUrl) ||
      resolveFeedDownloadUrl(data.landingUrl, sourceUrl);
    const notesRaw = data.notes ?? data.body;
    let sha256: string | undefined;
    if (typeof data.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(data.sha256.trim())) {
      sha256 = data.sha256.trim().toLowerCase();
    } else if (Array.isArray(data.artifacts)) {
      const matched =
        data.artifacts.find((a) => a?.url && downloadUrl && resolveFeedDownloadUrl(a.url, sourceUrl) === downloadUrl) ||
        data.artifacts.find((a) => a?.kind === 'lite') ||
        data.artifacts[0];
      if (typeof matched?.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(matched.sha256.trim())) {
        sha256 = matched.sha256.trim().toLowerCase();
      }
    }
    return {
      version: remoteVer,
      notes: typeof notesRaw === 'string' && notesRaw.trim() ? notesRaw.trim() : undefined,
      downloadUrl,
      sha256,
      format: 'json'
    };
  }

  // Fallback to electron-updater YAML (`latest-mac.yml` / `latest.yml`)
  const verMatch = trimmed.match(/^\s*version:\s*['"]?([^\s'"]+)['"]?/m);
  const remoteVer = verMatch?.[1] ? valid(verMatch[1].trim()) : null;
  if (!remoteVer) {
    throw new Error('版本格式无效。');
  }
  const pathMatch = trimmed.match(/^\s*path:\s*['"]?([^'"\r\n]+)['"]?/m);
  const urlMatch = trimmed.match(/^\s*-\s*url:\s*['"]?([^'"\r\n]+)['"]?/m);
  const dateMatch = trimmed.match(/^\s*releaseDate:\s*['"]?([^'"\r\n]+)['"]?/m);
  const notesMatch = trimmed.match(/^\s*releaseNotes:\s*['"]?([^'"\r\n]+)['"]?/m);
  const rawRel = pathMatch?.[1] || urlMatch?.[1];
  const downloadUrl = resolveFeedDownloadUrl(rawRel, sourceUrl);
  const notes = notesMatch?.[1]?.trim() || (dateMatch?.[1] ? `发布日期：${dateMatch[1].trim().slice(0, 10)}` : undefined);

  return {
    version: remoteVer,
    notes,
    downloadUrl,
    format: 'yaml'
  };
}

export class AppUpdaterManager {
  private state: UpdaterState;
  private feedUrl = '';
  private checkId = 0;
  private downloadAbort: AbortController | null = null;

  constructor(currentVersion = app.getVersion() || '1.0.0') {
    this.state = {
      currentVersion,
      platformArch: `${process.platform}-${process.arch}`,
      checking: false,
      updateAvailable: false,
      statusMessage: '可配置更新源以检查可用版本。'
    };
  }

  getState(): UpdaterState {
    return this.state;
  }

  getFeedUrl(): string {
    return this.feedUrl;
  }

  setFeedUrl(url: string): void {
    this.feedUrl = url.trim();
  }

  async checkForUpdates(customFeedUrl?: string): Promise<UpdaterState> {
    const customTrimmed = typeof customFeedUrl === 'string' ? customFeedUrl.trim() : '';
    const targetUrl = customTrimmed || this.feedUrl.trim();
    const checkId = ++this.checkId;
    this.state = {
      ...this.state,
      checking: Boolean(targetUrl),
      updateAvailable: false,
      latestVersion: undefined,
      releaseNotes: undefined,
      downloadUrl: undefined,
      downloadSha256: undefined,
      downloading: false,
      downloadPercent: undefined,
      downloadedFilePath: undefined,
      statusMessage: targetUrl ? '正在检查更新源…' : '尚未配置更新源。'
    };
    if (!targetUrl) return this.state;

    try {
      const source = new URL(targetUrl);
      if (!['http:', 'https:'].includes(source.protocol) || source.username || source.password) {
        throw new Error('更新源需要有效的 HTTP 或 HTTPS 地址。');
      }
      const resp = await fetch(source, { signal: AbortSignal.timeout(10000) });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const rawText = await resp.text();
      const parsed = parseUpdateManifestPayload(rawText, source.toString());
      const remoteVer = parsed.version;
      const currentVer = valid(this.state.currentVersion);
      if (!remoteVer || !currentVer) throw new Error('版本格式无效。');
      const prereleaseOnly = Boolean(prerelease(remoteVer) && !prerelease(currentVer));
      const hasNewer = !prereleaseOnly && gt(remoteVer, currentVer);
      if (checkId !== this.checkId) return this.state;
      this.state = {
        ...this.state,
        checking: false,
        updateAvailable: hasNewer,
        latestVersion: remoteVer,
        releaseNotes: hasNewer ? (parsed.notes || '') : undefined,
        downloadUrl: hasNewer ? parsed.downloadUrl : undefined,
        downloadSha256: hasNewer ? parsed.sha256 : undefined,
        statusMessage: prereleaseOnly ? `更新源返回预发行版本 v${remoteVer}，当前使用稳定版。`
          : hasNewer ? `发现新版本 v${remoteVer}。`
          : gt(currentVer, remoteVer) ? `已安装版本 v${currentVer} 高于更新源版本 v${remoteVer}。`
          : `当前版本与更新源一致（v${currentVer}）。`
      };
    } catch (err: any) {
      if (checkId !== this.checkId) return this.state;
      this.state = {
        ...this.state,
        checking: false,
        statusMessage: `检查更新失败：${err?.message || String(err)}`
      };
    }
    return this.state;
  }

  async downloadAvailableUpdate(opts?: {
    destDir?: string;
    onProgress?: (state: UpdaterState) => void;
  }): Promise<UpdaterState> {
    const downloadUrl = this.state.downloadUrl;
    if (!this.state.updateAvailable || !downloadUrl) {
      return {
        ...this.state,
        statusMessage: '当前没有可下载的新版本。'
      };
    }
    if (this.downloadAbort) {
      return this.state;
    }

    const urlObj = new URL(downloadUrl);
    const rawName = decodeURIComponent(path.basename(urlObj.pathname) || `Intovo-update-${this.state.latestVersion || 'latest'}.dmg`);
    const safeName = rawName.replace(/[^a-zA-Z0-9._-]/g, '_') || 'Intovo-update.dmg';
    const targetDir = opts?.destDir || path.join(app.getPath('downloads'), 'Intovo-Updates');
    const destPath = path.join(targetDir, safeName);

    const controller = new AbortController();
    this.downloadAbort = controller;
    this.state = {
      ...this.state,
      downloading: true,
      downloadPercent: 0,
      downloadedBytes: 0,
      downloadedFilePath: undefined,
      statusMessage: `正在应用内下载 ${safeName}…`
    };
    opts?.onProgress?.(this.state);

    try {
      const res = await downloadFileResumable({
        url: downloadUrl,
        destPath,
        expectedSha256: this.state.downloadSha256,
        signal: controller.signal,
        onProgress: (info) => {
          this.state = {
            ...this.state,
            downloading: info.status === 'downloading' || info.status === 'verifying',
            downloadPercent: info.percent,
            downloadedBytes: info.downloadedBytes,
            totalBytes: info.totalBytes,
            statusMessage:
              info.status === 'verifying'
                ? '正在校验安装包 SHA-256 完整性…'
                : `正在下载 ${safeName} (${info.percent}%)…`
          };
          opts?.onProgress?.(this.state);
        }
      });

      if (res.ok) {
        this.state = {
          ...this.state,
          downloading: false,
          downloadPercent: 100,
          downloadedBytes: res.bytesWritten,
          downloadedFilePath: res.destPath,
          statusMessage: this.state.downloadSha256
            ? `✅ 已下载并通过 SHA-256 校验：${safeName}，点击即可安装。`
            : `✅ 已下载安装包：${safeName}，点击即可安装。`
        };
      } else if (res.cancelled) {
        this.state = {
          ...this.state,
          downloading: false,
          statusMessage: '⏸ 更新下载已暂停（断点已保留，可随时继续续传）。'
        };
      } else {
        this.state = {
          ...this.state,
          downloading: false,
          statusMessage: `下载更新失败：${res.error || '未知错误'}`
        };
      }
      opts?.onProgress?.(this.state);
      return this.state;
    } finally {
      this.downloadAbort = null;
    }
  }

  cancelUpdateDownload(): boolean {
    if (!this.downloadAbort) return false;
    this.downloadAbort.abort();
    return true;
  }

  openDownloadedInstaller(): boolean {
    const file = this.state.downloadedFilePath;
    if (!file || !fs.existsSync(file)) return false;
    void shell.openPath(file);
    return true;
  }

  openDistFolder(): boolean {
    const distDir = path.join(app.getAppPath(), 'release');
    fs.mkdirSync(distDir, { recursive: true });
    shell.openPath(distDir);
    return true;
  }
}
