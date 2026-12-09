import * as fs from 'node:fs';
import * as path from 'node:path';
import type { OSDriver } from '../drivers/osDriver';
import {
  captureAmbientContext,
  listRecentDownloads,
  type AmbientContextSnapshot,
  type RecentDownloadItem
} from '../connectors/ambientContext';

const FILE_TYPE_EXTS: Array<{ pattern: RegExp; exts: string[] }> = [
  { pattern: /\bpdf\b/i, exts: ['.pdf'] },
  { pattern: /\b(?:word|docx?|文档)\b/i, exts: ['.docx', '.doc', '.md', '.txt'] },
  { pattern: /\b(?:excel|xlsx?|csv|表格)\b/i, exts: ['.xlsx', '.xls', '.csv', '.tsv'] },
  { pattern: /\b(?:ppt|pptx|幻灯片|演示文稿)\b/i, exts: ['.pptx', '.ppt'] },
  { pattern: /(?:图片|截图|照片|\b(?:png|jpe?g|webp|gif)\b)/i, exts: ['.png', '.jpg', '.jpeg', '.webp', '.gif'] },
  { pattern: /(?:压缩包|\b(?:zip|rar|7z|tar|gz)\b)/i, exts: ['.zip', '.rar', '.7z', '.tar', '.gz', '.tgz'] }
];

const DEICTIC_FILE_RE =
  /刚才下载|最近下载|刚下(?:载)?的|新下载|下载目录(?:里|中)?最新|当前选中|访达(?:里)?选中|Finder\s*选中|选中的(?:那个|这份|这些|那张)?(?:文件|文档|表格|PDF|图片|截图|压缩包)?|(?:这个|刚才那个|那份|这张)(?:PDF|Word|Excel|PPT|表格|文档|图片|截图|压缩包|文件)/iu;

const DEICTIC_WEB_RE =
  /(?:我)?(?:当前|正在|刚才)(?:看的|打开的|浏览的|阅读的)(?:这篇|这个|该)?(?:网页|页面|文章|链接|帖子|新闻)|把(?:当前|这个)(?:网页|页面|链接)(?:发|转|分享|总结)/iu;

const DEICTIC_CLIPBOARD_RE = /(?:剪贴板|刚才复制)(?:里|中)?的(?:内容|链接|文字|那段话)/iu;

const DEICTIC_SCREEN_RE =
  /看(?:一下|下|看)(?:我)?(?:当前)?(?:屏幕|窗口|画面|界面)|(?:当前|现在)?(?:屏幕|窗口|画面|界面)(?:上|里|中)?(?:的|这个|那)|读屏|截屏看看|屏幕上(?:报错|错误|表格|内容|数字)|what'?s\s+on\s+(?:my\s+)?screen|look\s+at\s+(?:my\s+)?screen/iu;

export function hasCrossAppRelayIntent(prompt: string): {
  needsRelay: boolean;
  wantsFile: boolean;
  wantsWeb: boolean;
  wantsClipboard: boolean;
  wantsScreen: boolean;
} {
  const text = prompt.trim();
  const wantsFile = DEICTIC_FILE_RE.test(text);
  const wantsWeb = DEICTIC_WEB_RE.test(text);
  const wantsClipboard = DEICTIC_CLIPBOARD_RE.test(text);
  const wantsScreen = DEICTIC_SCREEN_RE.test(text);
  return {
    needsRelay: wantsFile || wantsWeb || wantsClipboard || wantsScreen,
    wantsFile,
    wantsWeb,
    wantsClipboard,
    wantsScreen
  };
}

export function pickMatchingFileFromContext(
  hintText: string,
  selectedFiles: string[],
  recentDownloads: RecentDownloadItem[]
): string | undefined {
  const wantedExts = FILE_TYPE_EXTS.filter((item) => item.pattern.test(hintText)).flatMap((item) => item.exts);
  const explicitSelected = /当前选中|访达.*选中|Finder.*选中|选中的/i.test(hintText);
  const explicitDownload = /刚才下载|最近下载|刚下(?:载)?|新下载|下载目录/i.test(hintText);

  const matchExt = (filePath: string) =>
    wantedExts.length === 0 || wantedExts.includes(path.extname(filePath).toLowerCase());

  if (explicitSelected && selectedFiles.length > 0) {
    return selectedFiles.find((f) => fs.existsSync(f) && matchExt(f)) || selectedFiles.find((f) => fs.existsSync(f));
  }

  if (explicitDownload && recentDownloads.length > 0) {
    const hit = recentDownloads.find((item) => matchExt(item.filePath)) || recentDownloads[0];
    return hit?.filePath;
  }

  // Default priority: Finder currently selected file matching requested extension -> latest download matching extension
  const fromSelected = selectedFiles.find((f) => fs.existsSync(f) && matchExt(f));
  if (fromSelected) return fromSelected;

  const fromDownloads = recentDownloads.find((item) => matchExt(item.filePath));
  if (fromDownloads) return fromDownloads.filePath;

  return selectedFiles.find((f) => fs.existsSync(f)) || recentDownloads[0]?.filePath;
}

export function resolveDeicticFilePlaceholder(
  rawFilePath: string,
  hintText: string,
  opts?: { selectedFiles?: string[]; downloadsDir?: string; workspaceDir?: string }
): string {
  const trimmed = rawFilePath.trim();
  if (
    trimmed &&
    !/^(?:@selected|@latest_download|latest_download|selected_file|刚才下载|当前选中)$/i.test(trimmed)
  ) {
    const resolved = path.isAbsolute(trimmed)
      ? trimmed
      : opts?.workspaceDir
        ? path.resolve(opts.workspaceDir, trimmed)
        : path.resolve(trimmed);
    if (fs.existsSync(resolved)) return resolved;
  }

  const downloads = listRecentDownloads(opts?.downloadsDir);
  const picked = pickMatchingFileFromContext(
    `${trimmed} ${hintText}`,
    opts?.selectedFiles || [],
    downloads
  );
  return picked || trimmed;
}

export interface RelayEnrichment {
  snapshot: AmbientContextSnapshot;
  resolvedFilePath?: string;
  promptInjection: string;
}

export async function captureCrossAppRelayContext(
  prompt: string,
  osDriver: OSDriver,
  opts?: { downloadsDir?: string; controlledBrowserTab?: { title: string; url: string } }
): Promise<RelayEnrichment | undefined> {
  const flags = hasCrossAppRelayIntent(prompt);
  if (!flags.needsRelay) return undefined;

  const snapshot = await captureAmbientContext(osDriver, {
    alwaysCheckFinder: flags.wantsFile,
    anyRunningBrowser: flags.wantsWeb,
    includePageText: flags.wantsWeb && /总结|概括|提炼|摘要|讲了什么|内容/u.test(prompt),
    includeRecentDownloads: flags.wantsFile,
    includeClipboard: flags.wantsClipboard,
    downloadsDir: opts?.downloadsDir,
    timeoutMs: 2800
  });

  if (!snapshot.activeBrowser && opts?.controlledBrowserTab?.url) {
    snapshot.activeBrowser = {
      browser: 'PetPilot 受控浏览器',
      title: opts.controlledBrowserTab.title || opts.controlledBrowserTab.url,
      url: opts.controlledBrowserTab.url
    };
  }

  const resolvedFilePath = flags.wantsFile
    ? pickMatchingFileFromContext(prompt, snapshot.selectedFiles, snapshot.recentDownloads)
    : undefined;

  const lines: string[] = ['【🔗 跨应用上下文接力（已自动为你感知本机当前活动上下文，可直接引用无需询问用户路径/链接）】：'];
  if (resolvedFilePath) {
    lines.push(`- 自动匹配的目标文件绝对路径: \`${resolvedFilePath}\``);
  }
  if (snapshot.selectedFiles.length > 0) {
    lines.push(`- 访达 (Finder) 当前选中文件: ${snapshot.selectedFiles.map((f) => `\`${f}\``).join(', ')}`);
  }
  if (snapshot.recentDownloads.length > 0) {
    lines.push(
      `- ~/Downloads 最近下载文件: ${snapshot.recentDownloads
        .slice(0, 4)
        .map((d) => `\`${d.filePath}\` (${Math.max(1, Math.round(d.sizeBytes / 1024))}KB)`)
        .join(', ')}`
    );
  }
  if (snapshot.activeBrowser?.url) {
    lines.push(
      `- 当前激活网页 (${snapshot.activeBrowser.browser}): 《${snapshot.activeBrowser.title}》 ${snapshot.activeBrowser.url}`
    );
    if (snapshot.activeBrowser.pageExcerpt) {
      lines.push(`- 当前网页正文摘要:\n${snapshot.activeBrowser.pageExcerpt.slice(0, 2400)}`);
    }
  }
  if (flags.wantsClipboard && snapshot.clipboardText) {
    lines.push(`- 当前剪贴板文本: ${snapshot.clipboardText.slice(0, 1000)}`);
  }
  if (flags.wantsScreen && osDriver) {
    try {
      const desktop = await osDriver.observeDesktopContext?.();
      const shot = await osDriver.captureScreenClean?.([], false, 0, true);
      if (desktop?.appName || desktop?.windowTitle) {
        lines.push(`- 当前前台应用与窗口: ${desktop.appName || '未知应用'} · 「${desktop.windowTitle || '无标题'}」`);
      }
      const ocrText = (shot?.ocrBlocks || [])
        .map((b) => String(b?.text || '').trim())
        .filter(Boolean)
        .join('\n')
        .slice(0, 2800);
      if (ocrText) {
        lines.push(`- 当前屏幕实时 OCR 识别内容（直接作为证据回答，无需让用户手动截图或复制）:\n${ocrText}`);
      }
    } catch {}
  }

  return {
    snapshot,
    resolvedFilePath,
    promptInjection: lines.length > 1 ? lines.join('\n') : ''
  };
}
