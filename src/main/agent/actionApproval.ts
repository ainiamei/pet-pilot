import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import type { SemanticBrowserEngine } from '../drivers/browserEngine';
import type { OSDriver } from '../drivers/osDriver';

export interface ActionPreview {
  title: string;
  detail: string;
  fingerprint: string;
}

const EFFECT_LABEL = /提交|确认发送|发送|发布|立即支付|上传|删除|转账|确认订单|儲存|上傳|發送|\b(send|submit|publish|upload|pay|delete|place order)\b/i;
const ENTER = /(?:^|\+)(enter|return)$/i;
const displayUrl = (value?: string) => {
  try {
    const url = new URL(value ?? '');
    return url.origin === 'null' ? url.protocol : url.origin + url.pathname;
  } catch { return ''; }
};
const hash = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');

export async function actionPreview(name: string, args: Record<string, unknown>, cwd: string,
  browser: SemanticBrowserEngine, driver: OSDriver): Promise<ActionPreview | undefined> {
  const action = String(args.action ?? '');
  if (name === 'browser_control' && ['click_ref', 'fill_ref', 'press_key', 'upload_files'].includes(action)) {
    if (action === 'fill_ref' && args.pressEnter !== true) return;
    if (action === 'press_key' && !ENTER.test(String(args.key ?? args.text ?? 'Enter'))) return;
    const ref = String(args.ref ?? '');
    const account = typeof args.accountRef === 'string' ? args.accountRef : undefined;
    const recipient = typeof args.recipientRef === 'string' ? args.recipientRef : undefined;
    const probe = await browser.describeActionTarget?.(ref, account, recipient);
    const explicit = ['submit', 'send', 'upload'].includes(String(args.intent));
    const outbound = explicit || action !== 'click_ref' || probe?.submit || EFFECT_LABEL.test(probe?.label || '');
    if (!outbound) return;
    if (!probe || (account && !probe.account) || (recipient && !probe.recipient) ||
      (action === 'upload_files' && !ref)) throw new Error('目标、账号或附件控件未能在当前页面重新核对。');
    const files = action === 'upload_files' && Array.isArray(args.files)
      ? await Promise.all(args.files.map(async (file) => {
        const resolved = await realpath(path.resolve(cwd, String(file)));
        const metadata = await stat(resolved, { bigint: true });
        if (!metadata.isFile()) throw new Error('附件目标不是文件。');
        return { path: resolved, bytes: String(metadata.size), modified: new Date(Number(metadata.mtimeMs)).toISOString(),
          version: [metadata.dev, metadata.ino, metadata.size, metadata.mtimeNs].join('/') };
      })) : [];
    const header = action === 'upload_files' ? '确认上传附件' : '确认网页提交';
    return {
      title: header,
      detail: [
        '页面  ' + displayUrl(probe.url),
        probe.title && '标题  ' + probe.title.slice(0, 130),
        probe.label && '目标控件  ' + probe.label,
        probe.destination && '表单去向  ' + displayUrl(probe.destination),
        '账号  ' + (probe.account || '请在当前页面核对'),
        probe.recipient && '接收对象  ' + probe.recipient,
        ...files.map((file) => `附件  ${file.path}，${file.bytes} 字节，更新于 ${file.modified}`)
      ].filter(Boolean).join('\n'),
      fingerprint: hash([probe, files])
    };
  }

  if (name === 'desktop_app_control' && action === 'press_element') {
    const front = await driver.observeDesktopContext();
    if (!front.trusted || front.isSelf || !front.appName) return;
    const selector = String(args.selector ?? '').trim();
    if (!selector) return;
    const tree = await driver.inspectAppSemanticTree(front.appName);
    const hits = tree.elements.filter((el) => el.app.toLowerCase() === front.appName?.toLowerCase() &&
      (el.ref.toLowerCase() === selector.replace(/^@/, '').toLowerCase() || el.label === selector));
    if (!hits.some((hit) => EFFECT_LABEL.test(hit.label)) && !EFFECT_LABEL.test(selector)) return;
    if (!tree.trusted || hits.length !== 1) throw new Error('桌面提交按钮尚无可核实的唯一目标。');
    const hit = hits[0];
    return {
      title: '确认桌面提交',
      detail: [`应用  ${front.appName}`, `窗口  ${front.windowTitle || '请在应用中核对'}`, `目标控件  ${hit.label}`].join('\n'),
      fingerprint: hash([front.appName, front.windowTitle, hit.app, hit.label, hit.role, hit.ref])
    };
  }
  if (name === 'visual_screen_fallback' && ['click_xy', 'double_click_xy', 'triple_click_xy'].includes(action) &&
      args.coordSpace !== 'normalized_1000' && typeof args.x === 'number' && typeof args.y === 'number') {
    const resolved = await driver.inspectElementAtPoint(args.x, args.y);
    if (!resolved.ok || resolved.isSelf || !EFFECT_LABEL.test(resolved.label || '')) return;
    const front = await driver.observeDesktopContext();
    if (!front.trusted || !front.appName || resolved.app?.toLowerCase() !== front.appName.toLowerCase()) {
      throw new Error('提交前需要核对当前窗口和控件。');
    }
    return {
      title: '确认屏幕上的提交操作',
      detail: [`应用  ${front.appName}`, `窗口  ${front.windowTitle || '请在应用中核对'}`, `目标控件  ${resolved.label}`].join('\n'),
      fingerprint: hash([front.appName, front.windowTitle, resolved.label, resolved.role, resolved.x, resolved.y])
    };
  }
  if (name === 'visual_screen_fallback' && action === 'press_hotkey' &&
    ENTER.test(String(args.hotkey ?? args.key ?? ''))) {
    const front = await driver.observeDesktopContext();
    if (!front.trusted || front.isSelf || !front.appName) throw new Error('快捷键发送前需要可核实的前台窗口。');
    return {
      title: '确认窗口中的回车操作',
      detail: [`应用  ${front.appName}`, `窗口  ${front.windowTitle || '请在应用中核对'}`,
        front.focusedLabel && '焦点  ' + front.focusedLabel].filter(Boolean).join('\n'),
      fingerprint: hash([front.appName, front.windowTitle, front.focusedRole, front.focusedLabel])
    };
  }
}
