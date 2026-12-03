import { app, shell } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { gt, prerelease, valid } from 'semver';
import { UpdaterState } from '../../shared/types';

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

  setFeedUrl(url: string): void {
    this.feedUrl = url.trim();
  }

  async checkForUpdates(customFeedUrl?: string): Promise<UpdaterState> {
    const targetUrl = (customFeedUrl ?? this.feedUrl).trim();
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
      const data = (await resp.json()) as { version?: unknown; tag_name?: unknown; notes?: unknown; body?: unknown; downloadUrl?: unknown; html_url?: unknown };
      const remote = data?.version ?? data?.tag_name;
      const remoteVer = typeof remote === 'string' ? valid(remote.trim()) : null;
      const currentVer = valid(this.state.currentVersion);
      if (!remoteVer || !currentVer) throw new Error('版本格式无效。');
      const prereleaseOnly = Boolean(prerelease(remoteVer) && !prerelease(currentVer));
      const hasNewer = !prereleaseOnly && gt(remoteVer, currentVer);
      const download = data.downloadUrl ?? data.html_url;
      if (checkId !== this.checkId) return this.state;
      this.state = {
        ...this.state,
        checking: false,
        updateAvailable: hasNewer,
        latestVersion: remoteVer,
        releaseNotes: hasNewer ? String(data.notes ?? data.body ?? '') : undefined,
        downloadUrl: hasNewer && typeof download === 'string' && /^https?:\/\//i.test(download) ? download : undefined,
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
