import { app, shell } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { UpdaterState } from '../../shared/types';

export class AppUpdaterManager {
  private state: UpdaterState;
  private feedUrl = '';

  constructor() {
    this.state = {
      currentVersion: app.getVersion() || '1.0.0',
      platformArch: `${process.platform}-${process.arch}`,
      checking: false,
      updateAvailable: false,
      statusMessage: app.isPackaged
        ? '已签名正式版通道就绪'
        : '开发构建环境就绪（支持一键构建 macOS arm64 DMG / Windows NSIS 安装包）'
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
    this.state = {
      ...this.state,
      checking: true,
      statusMessage: '正在检查远程版本更新清单…'
    };

    if (!targetUrl) {
      this.state = {
        ...this.state,
        checking: false,
        updateAvailable: false,
        latestVersion: this.state.currentVersion,
        statusMessage: `当前已是最新版本 v${this.state.currentVersion} (${this.state.platformArch})`
      };
      return this.state;
    }

    try {
      const resp = await fetch(targetUrl);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = (await resp.json()) as any;
      const remoteVer = String(data.version || data.tag_name || '').replace(/^v/i, '');
      const hasNewer = Boolean(remoteVer && remoteVer !== this.state.currentVersion);
      this.state = {
        ...this.state,
        checking: false,
        updateAvailable: hasNewer,
        latestVersion: remoteVer || this.state.currentVersion,
        releaseNotes: String(data.notes || data.body || ''),
        downloadUrl: String(data.downloadUrl || data.html_url || ''),
        statusMessage: hasNewer
          ? `🎉 发现新版本 v${remoteVer}，支持下载增量更新包`
          : `✅ 当前 v${this.state.currentVersion} 已是最新版本`
      };
    } catch (err: any) {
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
