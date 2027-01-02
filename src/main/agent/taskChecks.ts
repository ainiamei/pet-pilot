import { lstat, open, stat } from 'node:fs/promises';
import { constants, lstatSync, type BigIntStats } from 'node:fs';
import { coarseFileDigest } from '../store/fileVersionGuard';
import { readPdfBody } from '../office/pdfDelivery';
import { cadDrawing } from '../cad/dwg';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import type { SemanticBrowserEngine } from '../drivers/browserEngine';
import { inspectOfficeDelivery, inspectOfficeFile, officeFormat, validateOfficeFile } from '../office/officeFile';
import type { OSDriver } from '../drivers/osDriver';

import type { BrowserCheck, BrowserProfile, DesktopCheck, FileOutputCheck, TaskCheck } from '../../shared/types';

export function fileVersion(info: BigIntStats): string | null {
  return info.isFile() ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/') : null;
}

/** Only take a content baseline for an actual write. A model-supplied
 * verification rule alone cannot request that an existing file be read. */
export function prepareTextWrite(filePath: string, expected: string): FileOutputCheck {
  const info = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  const baseline = info ? fileVersion(info) : null;
  const content = fileOutputContent(expected);
  const check: FileOutputCheck = { type: 'file_output', path: filePath, baseline, content };
  // A different size already proves a change. Avoid scanning a large unrelated
  // input when the proposed replacement is small.
  if (baseline && info && (info.size === BigInt(content.bytes) || info.size <= 2n * 1024n * 1024n)) {
    const sha256 = coarseFileDigest(filePath, info);
    if (sha256) check.baselineContent = { version: baseline, sha256 };
  }
  return check;
}

export function guardedTextVersion(filePath: string, info: BigIntStats) {
  const version = fileVersion(info);
  const digest = coarseFileDigest(filePath, info);
  return digest && version ? version + '/' + digest : version;
}

export async function prepareFileOutput(filePath: string, expected?: string): Promise<FileOutputCheck> {
  const baseline = await stat(filePath, { bigint: true }).then(fileVersion).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  const content = expected === undefined ? undefined : fileOutputContent(expected);
  return { type: 'file_output', path: filePath, baseline, content };
}

export function fileOutputContent(expected: string): NonNullable<FileOutputCheck['content']> {
  return { bytes: Buffer.byteLength(expected, 'utf8'), sha256: createHash('sha256').update(expected).digest('hex') };
}

export async function configureTaskChecks(raw: unknown, cwd: string, browserUrl?: string): Promise<TaskCheck[]> {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 8) throw new Error('请提供 1 至 8 个任务验收条件。');
  const checks: TaskCheck[] = [];
  for (const check of raw) {
    if (!check || typeof check !== 'object') throw new Error('验收条件格式无效。');
    const checkUrl = check.url == null || check.url === '' ? browserUrl : check.url;
    if (check.type === 'browser_download' && typeof check.downloadId === 'string' &&
      /^[0-9a-f-]{36}$/i.test(check.downloadId)) {
      checks.push({ type: 'browser_download', downloadId: check.downloadId });
    } else if (check.type === 'browser_health' && typeof checkUrl === 'string' && URL.canParse(checkUrl)) {
      checks.push({ type: 'browser_health', url: new URL(checkUrl).href });
    } else if (check.type === 'office_content' && typeof check.path === 'string' && check.path.trim()) {
      const file = path.resolve(cwd, check.path.trim());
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
      if (officeFormat(filePath) && check.expected !== undefined) {
        throw new Error('Office 文件用 file_output 检查格式，用 office_content 指定段落或单元格来核验正文。');
      }
      if (check.expected !== undefined && (typeof check.expected !== 'string' || Buffer.byteLength(check.expected) > 65536)) {
        throw new Error('文件验收的预期正文需为不超过 64 KB 的文本。');
      }
      checks.push(await prepareFileOutput(filePath, check.expected));
    } else if (
      (check.type === 'page_text' || check.type === 'input_value') &&
      typeof checkUrl === 'string' && Boolean(checkUrl.trim()) &&
      typeof check.expected === 'string' &&
      check.expected.length <= 2000 &&
      (check.type === 'page_text'
        ? Boolean(check.expected.trim())
        : typeof check.label === 'string' && Boolean(check.label.trim()))
    ) {
      const url = new URL(checkUrl);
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

export function browserFieldChecks(checks: TaskCheck[], fields: BrowserCheck[]): TaskCheck[] {
  if (!fields.length) return checks;
  const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/g, ' ').trim();
  const normalized = checks.map((check) => {
    if (check.type !== 'page_text') return check;
    const expected = normalize(check.expected);
    const matches = fields.filter((field) => {
      if (field.type !== 'input_value' || field.url !== check.url || field.tabId !== check.tabId) return false;
      const label = normalize(field.label ?? '');
      return [field.expected, field.displayValue].some((value) => {
        if (value === undefined) return false;
        const normalizedValue = normalize(value);
        return expected === normalizedValue || Boolean(label && normalizedValue &&
          ['已更新为', '已填写为', '已设为', '设置为', ' set to '].some((separator) =>
            expected === label + separator + normalizedValue));
      });
    });
    if (matches.length === 1) return matches[0];
    const labelled = /^([^:：\n]+)\s*[:：]\s*([^\n]*)$/.exec(check.expected.trim());
    if (labelled && fields.some((field) => field.url === check.url && field.tabId === check.tabId)) {
      return { type: 'input_value' as const, url: check.url, tabId: check.tabId, label: labelled[1].trim(), expected: labelled[2] };
    }
    return check;
  });
  return [...normalized, ...fields.filter((field) => !normalized.some((check) => check === field ||
    (check.type === 'input_value' && check.url === field.url && check.tabId === field.tabId &&
      check.label === field.label && check.expected === field.expected)))];
}

export async function verifyDesktopCheck(check: DesktopCheck, osDriver?: OSDriver): Promise<boolean> {
  if (!osDriver) return false;
  const normalize = (text?: string) => (text || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
  const needle = normalize(check.expected);
  if (!needle && check.type !== 'desktop_value') return false;
  const containsText = (value?: string) => normalize(value).includes(needle);
  const target = normalize(check.app);
  if (check.type !== 'desktop_value' && check.backgroundWindowId && check.app && target !== 'auto') {
    const background = await osDriver.inspectBackgroundApp(check.app);
    if (background?.windowId !== check.backgroundWindowId) return false;
    return check.type === 'window_title' ? containsText(background.windowTitle)
      : background.elements.some((node) => normalize(node.app) === target && (containsText(node.label) || containsText(node.value)));
  }
  const ctx = await osDriver.observeDesktopContext();
  if (check.type !== 'desktop_value' && check.expectedWindowId && ctx.windowId !== check.expectedWindowId) return false;
  const app = normalize(ctx.appName);
  if (!ctx.trusted || ctx.isSelf || !app || (target && target !== 'auto' && target !== app)) return false;
  if (check.type === 'window_title') return containsText(ctx.windowTitle);
  const tree = await osDriver.inspectAppSemanticTree(ctx.appName);
  if (check.type === 'desktop_value') {
    if (!tree.trusted || ctx.windowId !== check.windowId) return false;
    const matches = tree.elements.filter((node) => normalize(node.app) === target && node.label === check.label && node.role === check.role);
    const live = await osDriver.observeDesktopContext();
    return Boolean(live.trusted && !live.isSelf && live.windowId === check.windowId && normalize(live.appName) === target &&
      matches.length === 1 && matches[0].value === check.expected);
  }
  return tree.trusted && tree.elements.some((el) => normalize(el.app) === app && (containsText(el.label) || containsText(el.value)));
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
      if ((check.type === 'browser_download' || check.type === 'browser_health' || check.type === 'page_text' || check.type === 'input_value') &&
          expectedBrowserProfile && expectedBrowserProfile !== browser.getState().profile) return false;
      if (check.type === 'browser_health') {
        const evidence = browser.readPageDiagnostics(check.url, check.tabId);
        return Boolean(evidence && evidence.status !== undefined && evidence.status >= 200 && evidence.status < 400 &&
          !evidence.loadError && evidence.errorCount === 0);
      }
      if (check.type === 'browser_download') {
        const item = browser.getCompletedDownload(check.downloadId);
        if (!item?.filePath) return false;
        if (/\.pdf$/iu.test(item.filePath)) return readPdfBody(item.filePath).then(() => true).catch(() => false);
        if (!officeFormat(item.filePath)) return true;
        return validateOfficeFile(item.filePath).then(() => true).catch(() => false);
      }
      if (check.type !== 'file_output') {
        if (check.type === 'desktop_text' || check.type === 'window_title' || check.type === 'desktop_value') {
          return verifyDesktopCheck(check, osDriver).catch(() => false);
        }
        return browser.verifyCheck(check).catch(() => false);
      }
      if (check.imageIssue) return false;
      let handle: Awaited<ReturnType<typeof open>> | undefined;
      try {
        handle = await open(check.path, constants.O_RDONLY | constants.O_NONBLOCK);
        const info = await handle.stat({ bigint: true });
        const version = fileVersion(info);
        if (!version) return false;
        if (version === check.baseline) {
          // Matching timestamps alone prove nothing on a coarse volume.
          // Require a different pre-write digest AND exact readback below.
          const before = check.baselineContent;
          if (
            !before ||
            before.version !== version ||
            !check.content ||
            !/^[a-f0-9]{64}$/.test(before.sha256) ||
            before.sha256 === check.content.sha256 ||
            info.nlink !== 1n
          )
            return false;
        }
        const format = officeFormat(check.path);
        if (/\.dwg$/iu.test(check.path)) {
          const drawing = await cadDrawing({ action: 'inspect', path: check.path }, path.dirname(check.path));
          if (!drawing.entities.length || drawing.readOnlyReason) return false;
        } else if (/\.pdf$/iu.test(check.path)) {
          await readPdfBody(check.path);
        } else if (format === 'pptx') {
          const layout = await inspectOfficeDelivery(check.path);
          if (layout.pages.some((page) => page.outsideCanvas !== 0)) return false;
        } else if (format) {
          await validateOfficeFile(check.path);
        }
        if (check.content) {
          if (info.size === 0n || info.size !== BigInt(check.content.bytes)) return false;
          const buffer = Buffer.alloc(check.content.bytes);
          if (
            (await handle.read(buffer, 0, buffer.length, 0)).bytesRead !== buffer.length ||
            createHash('sha256').update(buffer).digest('hex') !== check.content.sha256
          )
            return false;
          const latest =
            version === check.baseline
              ? await lstat(check.path, { bigint: true })
              : await stat(check.path, { bigint: true });
          return fileVersion(latest) === version;
        }
        if (format || /\.dwg$/iu.test(check.path)) return fileVersion(await stat(check.path, { bigint: true })) === version;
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
