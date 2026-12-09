import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface InstalledChromiumBrowser {
  id: 'chrome' | 'edge' | 'arc' | 'brave' | 'chromium';
  name: string;
  executablePath: string;
}

export function detectInstalledChromiumBrowsers(platform = process.platform): InstalledChromiumBrowser[] {
  const candidates: Array<InstalledChromiumBrowser & { macPaths?: string[]; winPaths?: string[] }> = [
    {
      id: 'chrome',
      name: 'Google Chrome',
      executablePath: '',
      macPaths: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
      winPaths: [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
      ]
    },
    {
      id: 'edge',
      name: 'Microsoft Edge',
      executablePath: '',
      macPaths: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
      winPaths: [
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
      ]
    },
    {
      id: 'arc',
      name: 'Arc Browser',
      executablePath: '',
      macPaths: ['/Applications/Arc.app/Contents/MacOS/Arc']
    },
    {
      id: 'brave',
      name: 'Brave Browser',
      executablePath: '',
      macPaths: ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'],
      winPaths: ['C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe']
    }
  ];

  const found: InstalledChromiumBrowser[] = [];
  for (const item of candidates) {
    const paths = platform === 'darwin' ? item.macPaths || [] : platform === 'win32' ? item.winPaths || [] : [];
    const hit = paths.find((p) => fs.existsSync(p));
    if (hit) {
      found.push({ id: item.id, name: item.name, executablePath: hit });
    }
  }
  return found;
}

export function getPersistentWorkBrowserProfileDir(baseDir?: string): string {
  const root =
    baseDir ||
    (process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support', 'PetPilot')
      : path.join(os.homedir(), '.petpilot'));
  return path.join(root, 'WorkBrowserProfile');
}

export function buildPersistentBrowserLaunchArgs(opts?: {
  port?: number;
  profileDir?: string;
  startUrl?: string;
}): string[] {
  const port = Math.max(1024, Math.min(65535, Number(opts?.port) || 9222));
  const profileDir = getPersistentWorkBrowserProfileDir(opts?.profileDir);
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check'
  ];
  if (opts?.startUrl && /^https?:\/\//i.test(opts.startUrl)) {
    args.push(opts.startUrl);
  }
  return args;
}

export async function launchPersistentWorkBrowser(opts?: {
  browserId?: InstalledChromiumBrowser['id'];
  port?: number;
  startUrl?: string;
}): Promise<{ ok: boolean; browserName?: string; port: number; profileDir: string; message: string }> {
  const port = Math.max(1024, Math.min(65535, Number(opts?.port) || 9222));
  const profileDir = getPersistentWorkBrowserProfileDir();
  const browsers = detectInstalledChromiumBrowsers();
  const target = (opts?.browserId && browsers.find((b) => b.id === opts.browserId)) || browsers[0];
  if (!target) {
    return {
      ok: false,
      port,
      profileDir,
      message: '未检测到 Google Chrome / Edge / Arc 浏览器，请先安装其中任意一款或继续使用内置受控浏览器。'
    };
  }

  fs.mkdirSync(profileDir, { recursive: true });
  const args = buildPersistentBrowserLaunchArgs({ port, startUrl: opts?.startUrl });
  const child = spawn(target.executablePath, args, {
    detached: true,
    stdio: 'ignore'
  });
  child.unref();

  // Wait up to 4.5s for CDP port to become reachable
  const deadline = Date.now() + 4500;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (resp.ok) {
        return {
          ok: true,
          browserName: target.name,
          port,
          profileDir,
          message: `✅ 已启动持久化工作浏览器（${target.name}，调试端口 ${port}）。在其中登录一次 OA/飞书/后台后，下次自动保持登录态，无需重复扫码！`
        };
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 350));
  }

  return {
    ok: true,
    browserName: target.name,
    port,
    profileDir,
    message: `已唤起 ${target.name}（工作档案目录：${profileDir}）。待窗口完全打开后点击「刷新外部标签」即可一键接管。`
  };
}
