import { app, shell } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { gt, prerelease, valid } from 'semver';
import { UpdaterState } from '../../shared/types';

export const DEFAULT_ECS_UPDATE_FEED_URL = 'http://106.14.137.99/downloads/petpilot/release.json';

export interface ParsedUpdateManifest {
  version: string;
  notes?: string;
  downloadUrl?: string;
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
    };
    const remote = data?.version ?? data?.tag_name;
    const remoteVer = typeof remote === 'string' ? valid(remote.trim()) : null;
    if (!remoteVer) throw new Error('版本格式无效。');
    const downloadUrl =
      resolveFeedDownloadUrl(data.downloadUrl, sourceUrl) ||
      resolveFeedDownloadUrl(data.html_url, sourceUrl) ||
      resolveFeedDownloadUrl(data.landingUrl, sourceUrl);
    const notesRaw = data.notes ?? data.body;
    return {
      version: remoteVer,
      notes: typeof notesRaw === 'string' && notesRaw.trim() ? notesRaw.trim() : undefined,
      downloadUrl,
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

  openDistFolder(): boolean {
    const distDir = path.join(app.getAppPath(), 'release');
    fs.mkdirSync(distDir, { recursive: true });
    shell.openPath(distDir);
    return true;
  }
}
