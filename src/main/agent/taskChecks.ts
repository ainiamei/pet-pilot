import { open, stat } from 'node:fs/promises';
import { constants, type BigIntStats } from 'node:fs';
import * as path from 'node:path';
import type { SemanticBrowserEngine } from '../drivers/browserEngine';
import { inspectOfficeFile, officeFormat, validateOfficeFile } from '../office/officeFile';
import type { OSDriver } from '../drivers/osDriver';

import type { BrowserCheck, BrowserProfile, DesktopCheck, TaskCheck } from '../../shared/types';

function fileVersion(info: BigIntStats): string | null {
  return info.isFile() ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/') : null;
}

export async function configureTaskChecks(raw: unknown, cwd: string): Promise<TaskCheck[]> {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 8) throw new Error('请提供 1 至 8 个任务验收条件。');
  const checks: TaskCheck[] = [];
  for (const check of raw) {
    if (!check || typeof check !== 'object') throw new Error('验收条件格式无效。');
    if (check.type === 'browser_download' && typeof check.downloadId === 'string' &&
      /^[0-9a-f-]{36}$/i.test(check.downloadId)) {
      checks.push({ type: 'browser_download', downloadId: check.downloadId });
    } else if (check.type === 'office_content' && typeof check.path === 'string' && check.path.trim()) {
      const file = path.resolve(cwd, check.path);
      const format = officeFormat(file);
      if (format === 'xlsx' && typeof check.sheet === 'string' && typeof check.cell === 'string' &&
        (typeof check.formula === 'string' || Object.hasOwn(check, 'expected'))) {
        if (check.expected !== undefined && check.expected !== null &&
          !['string', 'boolean', 'number'].includes(typeof check.expected)) throw new Error('单元格预期值类型无效。');
        checks.push({ type: 'office_content', path: file, sheet: check.sheet, cell: check.cell.toUpperCase(),
          ...(Object.hasOwn(check, 'expected') ? { expected: check.expected } : {}),
          formula: typeof check.formula === 'string' ? check.formula.replace(/^=/, '') : undefined });
      } else if ((format === 'pptx' || format === 'docx') && Number.isInteger(check.paragraph) &&
        check.paragraph > 0 && typeof check.expected === 'string' &&
        (format !== 'pptx' || (Number.isInteger(check.slide) && check.slide > 0))) {
        checks.push({ type: 'office_content', path: file, slide: check.slide, paragraph: check.paragraph, expected: check.expected });
      } else throw new Error('Office 内容验收需要指定工作表和单元格，或页码和段落。');
    } else if (check.type === 'file_output' && typeof check.path === 'string' && check.path.trim()) {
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
  const normalize = (text?: string) => (text || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
  const needle = normalize(check.expected);
  if (!needle) return false;
  const ctx = await osDriver.observeDesktopContext();
  const app = normalize(ctx.appName);
  const target = normalize(check.app);
  if (!ctx.trusted || ctx.isSelf || !app || (target && target !== 'auto' && target !== app)) return false;
  if (check.type === 'window_title') return normalize(ctx.windowTitle).includes(needle);
  const tree = await osDriver.inspectAppSemanticTree(ctx.appName);
  return tree.trusted && tree.elements.some((el) => normalize(el.app) === app && (
    normalize(el.label).includes(needle) || normalize(el.value).includes(needle)
  ));
}

async function verifyOfficeContent(check: Extract<TaskCheck, { type: 'office_content' }>): Promise<boolean> {
  const data = await inspectOfficeFile(check.path, {
    sheet: check.sheet, range: check.cell, slide: check.slide, start: check.paragraph, limit: 1
  });
  if ('cells' in data) {
    const cell = data.cells?.find((item) => item.cell === check.cell);
    return (check.formula === undefined || cell?.formula === check.formula) &&
      (!Object.hasOwn(check, 'expected') || (!cell?.requiresRecalculation && (cell?.value ?? null) === check.expected));
  }
  return 'paragraphs' in data && data.paragraphs?.[0]?.text === check.expected;
}

export async function verifyTaskChecks(
  checks: TaskCheck[],
  browser: SemanticBrowserEngine,
  osDriver?: OSDriver,
  expectedBrowserProfile?: BrowserProfile
): Promise<boolean[]> {
  return Promise.all(
    checks.map(async (check) => {
      if (check.type === 'office_content') return verifyOfficeContent(check).catch(() => false);
      if ((check.type === 'browser_download' || check.type === 'page_text' || check.type === 'input_value') &&
          expectedBrowserProfile && expectedBrowserProfile !== browser.getState().profile) return false;
      if (check.type === 'browser_download') {
        const item = browser.getCompletedDownload(check.downloadId);
        if (!item?.filePath) return false;
        if (!officeFormat(item.filePath)) return true;
        return validateOfficeFile(item.filePath).then(() => true).catch(() => false);
      }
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
        if (officeFormat(check.path)) {
          await validateOfficeFile(check.path);
          return true;
        }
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
