import { open, stat } from 'node:fs/promises';
import { constants, type BigIntStats } from 'node:fs';
import * as path from 'node:path';
import type { SemanticBrowserEngine } from '../drivers/browserEngine';
import type { OSDriver } from '../drivers/osDriver';

export type BrowserCheck =
  | { type: 'page_text'; url: string; expected: string; label?: string }
  | { type: 'input_value'; url: string; expected: string; label?: string };
export type DesktopCheck =
  | { type: 'desktop_text'; app?: string; expected: string }
  | { type: 'window_title'; app?: string; expected: string };
export type TaskCheck =
  | BrowserCheck
  | DesktopCheck
  | { type: 'file_output'; path: string; baseline: string | null };

function fileVersion(info: BigIntStats): string | null {
  return info.isFile() ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/') : null;
}

export async function configureTaskChecks(raw: unknown, cwd: string): Promise<TaskCheck[]> {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 8) throw new Error('请提供 1 至 8 个任务验收条件。');
  const checks: TaskCheck[] = [];
  for (const check of raw) {
    if (!check || typeof check !== 'object') throw new Error('验收条件格式无效。');
    if (check.type === 'file_output' && typeof check.path === 'string' && check.path.trim()) {
      const filePath = path.resolve(cwd, check.path.trim());
      const baseline = await stat(filePath, { bigint: true }).then(fileVersion).catch((error) => {
        if (error?.code === 'ENOENT') return null;
        throw error;
      });
      checks.push({ type: 'file_output', path: filePath, baseline });
    } else if (
      (check.type === 'page_text' || check.type === 'input_value') &&
      typeof check.url === 'string' &&
      typeof check.expected === 'string' &&
      check.expected.length <= 2000 &&
      (check.type === 'page_text'
        ? Boolean(check.expected.trim())
        : typeof check.label === 'string' && Boolean(check.label.trim()))
    ) {
      const url = new URL(check.url);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('只能验收受控浏览器中的 HTTP(S) 页面。');
      }
      checks.push({
        type: check.type,
        url: url.href,
        expected: check.expected,
        label: check.type === 'input_value' ? check.label.trim() : undefined
      });
    } else if (
      (check.type === 'desktop_text' || check.type === 'window_title') &&
      typeof check.expected === 'string' &&
      Boolean(check.expected.trim()) &&
      check.expected.length <= 1000
    ) {
      checks.push({
        type: check.type,
        app: typeof check.app === 'string' && check.app.trim() ? check.app.trim() : 'auto',
        expected: check.expected.trim()
      });
    } else {
      throw new Error('验收条件需要输出文件路径、网页文字/字段值，或桌面应用窗口标题/界面文字 (desktop_text / window_title)。');
    }
  }
  return checks;
}

async function verifyDesktopCheck(check: DesktopCheck, osDriver?: OSDriver): Promise<boolean> {
  if (!osDriver) return false;
  const needle = check.expected.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!needle) return false;

  if (check.type === 'window_title') {
    const ctx = await osDriver.observeDesktopContext();
    const title = (ctx.windowTitle || '').toLowerCase();
    const app = (ctx.appName || '').toLowerCase();
    if (title.includes(needle) || app.includes(needle)) return true;
    const running = await osDriver.listRunningApps();
    return running.some((r) => r.toLowerCase().includes(needle));
  }

  // 1. Check semantic AX / UIA tree first
  const tree = await osDriver.inspectAppSemanticTree(check.app || 'auto');
  const inAx = tree.elements.some(
    (el) =>
      el.label.toLowerCase().includes(needle) ||
      el.value.toLowerCase().includes(needle) ||
      el.app.toLowerCase().includes(needle)
  );
  if (inAx) return true;

  // 2. Fallback to zero-flicker on-device Vision OCR (covers WeChat / Feishu / WPS / Canvas custom UIs)
  try {
    const shot = await osDriver.captureScreenClean([], false, 0, true);
    if (shot.ocrBlocks?.length) {
      const joined = shot.ocrBlocks.map((b) => b.text.toLowerCase()).join(' ');
      if (joined.includes(needle)) return true;
    }
  } catch {}

  return false;
}

export async function verifyTaskChecks(
  checks: TaskCheck[],
  browser: SemanticBrowserEngine,
  osDriver?: OSDriver
): Promise<boolean[]> {
  return Promise.all(
    checks.map(async (check) => {
      if (check.type !== 'file_output') {
        if (check.type === 'desktop_text' || check.type === 'window_title') {
          return verifyDesktopCheck(check, osDriver).catch(() => false);
        }
        return browser.verifyCheck(check).catch(() => false);
      }
      let handle: Awaited<ReturnType<typeof open>> | undefined;
      try {
        handle = await open(check.path, constants.O_RDONLY | constants.O_NONBLOCK);
        const version = fileVersion(await handle.stat({ bigint: true }));
        if (!version || version === check.baseline) return false;
        const buffer = Buffer.alloc(1);
        return (await handle.read(buffer, 0, 1, 0)).bytesRead === 1;
      } catch {
        return false;
      } finally {
        await handle?.close().catch(() => {});
      }
    })
  );
}
