import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { clipboard } from 'electron';
import type { OSDriver } from '../drivers/osDriver';
import { fastReadWebUrl } from '../agent/tools/webSearchTool';
import { containsMemorySecret } from '../memory/memoryEngine';

const execFileAsync = promisify(execFile);

export interface ActiveBrowserTabInfo {
  browser: string;
  title: string;
  url: string;
  pageExcerpt?: string;
}

export interface RecentDownloadItem {
  filePath: string;
  fileName: string;
  ext: string;
  sizeBytes: number;
  modifiedAt: number;
}

export interface AmbientContextSnapshot {
  frontmostApp?: string;
  windowTitle?: string;
  selectedText?: string;
  selectedFiles: string[];
  recentDownloads: RecentDownloadItem[];
  clipboardText?: string;
  activeBrowser?: ActiveBrowserTabInfo;
}

export function listRecentDownloads(
  downloadsDir = path.join(os.homedir(), 'Downloads'),
  limit = 6,
  maxAgeMs = 7 * 24 * 3600 * 1000
): RecentDownloadItem[] {
  try {
    if (!fs.existsSync(downloadsDir)) return [];
    const now = Date.now();
    const entries = fs.readdirSync(downloadsDir, { withFileTypes: true });
    const items: RecentDownloadItem[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      if (/\.(?:crdownload|download|part|tmp)$/i.test(entry.name)) continue;
      const fullPath = path.join(downloadsDir, entry.name);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.size <= 0 || now - stat.mtimeMs > maxAgeMs) continue;
        items.push({
          filePath: fullPath,
          fileName: entry.name,
          ext: path.extname(entry.name).toLowerCase(),
          sizeBytes: stat.size,
          modifiedAt: stat.mtimeMs
        });
      } catch {}
    }
    return items.sort((a, b) => b.modifiedAt - a.modifiedAt).slice(0, limit);
  } catch {
    return [];
  }
}

const MAC_AMBIENT_JXA = `
ObjC.import('Foundation');
function safe(fn, fallback) { try { return fn(); } catch (_) { return fallback; } }
function run(argv) {
  const opts = JSON.parse(argv[0] || '{}');
  const se = Application('System Events');
  const frontProc = safe(() => se.applicationProcesses.whose({ frontmost: true })[0], null);
  const frontName = safe(() => frontProc.name(), '');
  const runningNames = safe(() => se.applicationProcesses.whose({ backgroundOnly: false }).name(), []);

  let selectedFiles = [];
  if (runningNames.indexOf('Finder') >= 0 && (frontName === 'Finder' || opts.alwaysCheckFinder)) {
    selectedFiles = safe(() => {
      const finder = Application('Finder');
      const sel = finder.selection();
      const out = [];
      for (let i = 0; i < Math.min(sel.length, 25); i++) {
        const u = sel[i].url();
        const nsUrl = $.NSURL.URLWithString(u);
        if (nsUrl && nsUrl.path) out.push(ObjC.unwrap(nsUrl.path));
      }
      return out;
    }, []);
  }

  const browsers = ['Safari', 'Google Chrome', 'Arc', 'Microsoft Edge', 'Brave Browser'];
  let targetBrowser = browsers.indexOf(frontName) >= 0 ? frontName : '';
  if (!targetBrowser && opts.anyRunningBrowser) {
    for (let i = 0; i < browsers.length; i++) {
      if (runningNames.indexOf(browsers[i]) >= 0) { targetBrowser = browsers[i]; break; }
    }
  }

  let activeBrowser = null;
  if (targetBrowser === 'Safari') {
    activeBrowser = safe(() => {
      const safari = Application('Safari');
      if (!safari.documents.length) return null;
      const doc = safari.documents[0];
      const url = String(doc.url() || '');
      const title = String(doc.name() || '');
      const pageExcerpt = opts.includePageText ? safe(() => String(doc.text() || '').slice(0, 8000), '') : '';
      return url ? { browser: 'Safari', title, url, pageExcerpt } : null;
    }, null);
  } else if (targetBrowser) {
    activeBrowser = safe(() => {
      const chr = Application(targetBrowser);
      if (!chr.windows.length) return null;
      const tab = chr.windows[0].activeTab();
      const url = String(tab.url() || '');
      const title = String(tab.title() || '');
      return url ? { browser: targetBrowser, title, url } : null;
    }, null);
  }

  return JSON.stringify({ frontmostApp: frontName, selectedFiles, activeBrowser });
}
`;

export async function captureAmbientContext(
  osDriver: OSDriver,
  opts?: {
    alwaysCheckFinder?: boolean;
    anyRunningBrowser?: boolean;
    includePageText?: boolean;
    includeRecentDownloads?: boolean;
    includeClipboard?: boolean;
    downloadsDir?: string;
    timeoutMs?: number;
  }
): Promise<AmbientContextSnapshot> {
  const timeoutMs = opts?.timeoutMs ?? 2500;
  const obs = await osDriver.observeDesktopContext().catch(() => ({
    trusted: false,
    isSelf: true
  } as any));

  let clipText: string | undefined;
  if (opts?.includeClipboard !== false) {
    try {
      const rawClip = clipboard.readText().trim();
      if (rawClip && rawClip.length <= 2400 && !containsMemorySecret(rawClip)) {
        clipText = rawClip;
      }
    } catch {}
  }

  const snapshot: AmbientContextSnapshot = {
    frontmostApp: !obs.isSelf ? obs.appName : undefined,
    windowTitle: !obs.isSelf ? obs.windowTitle : undefined,
    selectedText: obs.selectedText ? String(obs.selectedText).slice(0, 2000) : undefined,
    selectedFiles: [],
    recentDownloads:
      opts?.includeRecentDownloads !== false ? listRecentDownloads(opts?.downloadsDir) : [],
    clipboardText: clipText
  };

  if (process.platform === 'darwin') {
    try {
      const jxaArgs = JSON.stringify({
        alwaysCheckFinder: opts?.alwaysCheckFinder !== false,
        anyRunningBrowser: Boolean(opts?.anyRunningBrowser),
        includePageText: Boolean(opts?.includePageText)
      });
      const { stdout } = await execFileAsync(
        '/usr/bin/osascript',
        ['-l', 'JavaScript', '-e', MAC_AMBIENT_JXA, jxaArgs],
        { timeout: timeoutMs, maxBuffer: 1024 * 1024 }
      );
      const parsed = JSON.parse(stdout.trim());
      if (parsed.frontmostApp && !/Intovo|PetPilot/i.test(String(parsed.frontmostApp))) {
        snapshot.frontmostApp = parsed.frontmostApp;
      }
      if (Array.isArray(parsed.selectedFiles)) {
        snapshot.selectedFiles = parsed.selectedFiles.filter((p: unknown): p is string => typeof p === 'string' && p.length > 0);
      }
      if (parsed.activeBrowser?.url) {
        snapshot.activeBrowser = parsed.activeBrowser;
      }
    } catch {}
  } else if (process.platform === 'win32') {
    try {
      const psScript = `
        $out = @()
        try {
          $shell = New-Object -ComObject Shell.Application
          foreach ($w in $shell.Windows()) {
            foreach ($item in $w.Document.SelectedItems()) {
              if ($item.Path) { $out += $item.Path }
            }
          }
        } catch {}
        $out | Select-Object -First 25 | ConvertTo-Json -Compress
      `;
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-Command', psScript],
        { timeout: timeoutMs, windowsHide: true }
      );
      const trimmed = stdout.trim();
      if (trimmed) {
        const parsed = JSON.parse(trimmed);
        snapshot.selectedFiles = Array.isArray(parsed)
          ? parsed.map(String)
          : typeof parsed === 'string'
            ? [parsed]
            : [];
      }
    } catch {}
  }

  // Enrich active browser page excerpt when requested and not yet populated (e.g. Chrome/Arc/Edge)
  if (
    opts?.includePageText &&
    snapshot.activeBrowser?.url &&
    !snapshot.activeBrowser.pageExcerpt &&
    /^https?:\/\//i.test(snapshot.activeBrowser.url)
  ) {
    try {
      const fetched = await fastReadWebUrl(snapshot.activeBrowser.url);
      if (fetched && !fetched.startsWith('网页读取失败')) {
        snapshot.activeBrowser.pageExcerpt = fetched.slice(0, 8000);
      }
    } catch {}
  }

  // Final fallback for authenticated intranet tabs: use fast on-device OCR of current screen!
  if (opts?.includePageText && snapshot.activeBrowser && !snapshot.activeBrowser.pageExcerpt) {
    try {
      const shot = await osDriver.captureScreenClean([], false, 0, true);
      const ocrText = (shot.ocrBlocks || [])
        .filter((b) => b.confidence >= 0.55)
        .sort((a, b) => (Math.abs(a.y - b.y) > 14 ? a.y - b.y : a.x - b.x))
        .map((b) => b.text.trim())
        .join('\n')
        .slice(0, 6000);
      if (ocrText) snapshot.activeBrowser.pageExcerpt = ocrText;
    } catch {}
  }

  return snapshot;
}
