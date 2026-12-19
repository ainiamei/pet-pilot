import { BROWSER_EFFECT_LABEL as EFFECT_LABEL } from './browserEffects';
import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import type { BrowserActionBinding, SemanticBrowserEngine } from '../drivers/browserEngine';
import { desktopControlRef, type OSDriver } from '../drivers/osDriver';
import { containsSensitiveUiKeyword } from './safetyGuard';

export interface ActionPreview {
  title: string;
  detail: string;
  fingerprint: string;
  batchSubjects?: ReadonlyMap<string, string>;
  binding?: BrowserActionBinding;
  bindOnly?: boolean;
}

const sensitiveField = (label: string) => Boolean(containsSensitiveUiKeyword(label)) ||
  /密码|验证码|身份证|银行卡|信用卡|社保号|口令|一次性代码|\b(?:password|passcode|one[- ]time code|card number|security code|cvv|ssn)\b/i.test(label);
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
  const explicitContext = Boolean(args.accountRef || args.recipientRef);
  const labels = action === 'fill_fields' && Array.isArray(args.fields)
    ? args.fields.flatMap((field) => typeof field?.label === 'string' ? [field.label.trim()] : []) : [];
  const observed = name === 'browser_control' && ['fill_fields', 'click_ref', 'fill_ref', 'select_ref', 'press_key', 'upload_files'].includes(action)
    ? browser.observedContextRefs(String(args.ref ?? ''), labels) : undefined;
  const account = typeof args.accountRef === 'string' ? args.accountRef : observed?.account;
  const recipient = typeof args.recipientRef === 'string' ? args.recipientRef : observed?.recipient;
  if (name === 'personal_mail' && action === 'create_draft') {
    const subject = String(args.subject ?? '').trim().slice(0, 250);
    const recipient = String(args.to ?? '').trim() || '未填写';
    return { title: '确认保存未发送邮件草稿', detail: `邮箱 ${String(args.mailAccount ?? '')}\n收件人 ${recipient}\n主题 ${subject}`, fingerprint: hash(args) };
  }
  if (name === 'browser_control' && action === 'fill_fields' && Array.isArray(args.fields)) {
    const sensitive = labels.some(sensitiveField) || args.fields.some((field) =>
      typeof field?.value === 'string' && containsSensitiveUiKeyword(field.value));
    const url = typeof args.url === 'string' ? args.url : '';
    const context = account || recipient ? await browser.describeActionTarget('', account, recipient) : undefined;
    const bound = labels.length === args.fields.length && labels.length >= 2 && labels.length <= 12
      ? await browser.bindBatchFields(url, labels) : undefined;
    if (!bound || account && !context?.account || recipient && !context?.recipient) {
      throw new Error('批量填写前需要核对同一账号、标签页及全部目标控件。');
    }
    return { title: '确认批量修改敏感字段', detail: [displayUrl(url), '浏览器身份  ' + bound.profile,
      context?.account && '账号  ' + context.account, context?.recipient && '接收对象  ' + context.recipient, ...labels].filter(Boolean).join('\n'),
      batchSubjects: bound.fields, binding: context?.binding, bindOnly: !sensitive && !bound.sensitive && !explicitContext,
      fingerprint: hash([bound.document, bound.tab, bound.profile, url, [...bound.fields], context?.accountIdentity, context?.recipientIdentity, args.fields]) };
  }
  if (name === 'browser_control' && ['click_ref', 'fill_ref', 'select_ref', 'press_key', 'upload_files'].includes(action)) {
    const key = action === 'press_key';
    const edit = action === 'fill_ref' || action === 'select_ref';
    const ref = String(args.ref ?? '');
    const documentId = await browser.readActionDocumentId();
    const profile = browser.getState().profile;
    const probe = await browser.describeActionTarget(ref, account, recipient, key);
    const explicit = ['submit', 'send', 'upload'].includes(String(args.intent));
    const outbound = explicit || action === 'upload_files' || (action === 'fill_ref' && args.pressEnter === true) ||
      (key && ENTER.test(String(args.key || args.text || '').trim())) ||
      (action === 'click_ref' && (probe?.submit || EFFECT_LABEL.test(probe?.label || '')));
    const sensitive = edit && (probe?.sensitive || sensitiveField(probe?.label || '') ||
      containsSensitiveUiKeyword(String(args.option || args.text || '')));
    if (!outbound && !sensitive && !account && !recipient && !(key && ref)) return;
    if (!documentId || documentId !== await browser.readActionDocumentId() || !probe || (account && !probe.account) || (recipient && !probe.recipient) ||
      (action === 'upload_files' && !ref)) throw new Error('目标、账号或附件控件未能在当前页面重新核对。');
    const files = action === 'upload_files' && Array.isArray(args.files)
      ? await Promise.all(args.files.map(async (file) => {
        const resolved = await realpath(path.resolve(cwd, String(file)));
        const metadata = await stat(resolved, { bigint: true });
        if (!metadata.isFile()) throw new Error('附件目标不是文件。');
        return { path: resolved, bytes: String(metadata.size), modified: new Date(Number(metadata.mtimeMs)).toISOString(),
          version: [metadata.dev, metadata.ino, metadata.size, metadata.mtimeNs, metadata.ctimeNs].join('/') };
      })) : [];
    const header = action === 'upload_files' ? '确认上传附件' : outbound ? '确认网页提交' :
      edit ? '确认填写网页字段' : '确认网页操作对象';
    return {
      title: header,
      binding: probe.binding, bindOnly: !outbound && !sensitive && !explicitContext,
      detail: [
        '页面  ' + displayUrl(probe.url),
        probe.title && '标题  ' + probe.title.slice(0, 130),
        probe.label && '目标控件  ' + probe.label,
        probe.destination && '表单去向  ' + displayUrl(probe.destination),
        '浏览器身份  ' + profile,
        '账号  ' + (probe.account || '请在当前页面核对'),
        probe.recipient && '接收对象  ' + probe.recipient,
        ...files.map((file) => `附件  ${file.path}，${file.bytes} 字节，更新于 ${file.modified}`)
      ].filter(Boolean).join('\n'),
      fingerprint: hash([documentId, profile, probe, files, action, args.text, args.option, args.key, args.pressEnter, args.intent])
    };
  }

  if (name === 'desktop_app_control' && action === 'press_element') {
    const front = await driver.observeDesktopContext();
    if (!front.trusted || front.isSelf || !front.appName) return;
    const selector = String(args.selector ?? '').trim();
    if (!selector) return;
    const ref = desktopControlRef(selector);
    const tree = await driver.inspectAppSemanticTree(front.appName);
    const hits = tree.elements.filter((el) => el.app.toLowerCase() === front.appName?.toLowerCase() &&
      (el.ref.toLowerCase() === ref || el.label === selector));
    if (!hits.some((hit) => EFFECT_LABEL.test(hit.label)) && !EFFECT_LABEL.test(selector)) return;
    if (!tree.trusted || hits.length !== 1) throw new Error('桌面提交按钮尚无可核实的唯一目标。');
    const hit = hits[0];
    return {
      title: '确认桌面提交',
      detail: [`应用  ${front.appName}`, `窗口  ${front.windowTitle || '请在应用中核对'}`, `目标控件  ${hit.label}`].join('\n'),
      fingerprint: hash([front.appName, front.windowId, front.windowTitle, hit.app, hit.label, hit.role, hit.ref])
    };
  }
  if (name === 'visual_screen_fallback' && ['click_xy', 'double_click_xy', 'triple_click_xy', 'drag_path'].includes(action) &&
      args.coordSpace !== 'normalized_1000' && typeof args.x === 'number' && typeof args.y === 'number') {
    const resolved = await driver.inspectElementAtPoint(args.x, args.y);
    if (!resolved.ok || resolved.isSelf || !EFFECT_LABEL.test(resolved.label || '')) return;
    const front = await driver.observeDesktopContext();
    if (!front.trusted || !front.appName || resolved.app?.toLowerCase() !== front.appName.toLowerCase()) {
      throw new Error('提交前需要核对当前窗口和控件。');
    }
    return {
      title: action === 'drag_path' ? '确认拖拽涉及的敏感控件' : '确认屏幕上的提交操作',
      detail: [`应用  ${front.appName}`, `窗口  ${front.windowTitle || '请在应用中核对'}`, `目标控件  ${resolved.label}`].join('\n'),
      fingerprint: hash([front.appName, front.windowId, front.windowTitle, resolved.label, resolved.role, resolved.x, resolved.y])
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
      fingerprint: hash([front.appName, front.windowId, front.windowTitle, front.focusedId, front.focusedRole, front.focusedLabel])
    };
  }
}
