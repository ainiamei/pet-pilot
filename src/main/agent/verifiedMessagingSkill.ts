import { setTimeout as delay } from 'node:timers/promises';
import type { OSDriver, ObservedDesktopContext, UIElementNode } from '../drivers/osDriver';
import { VERIFIED_MESSAGING_SKILLS, type VerifiedMessagingSkill } from './appSkills';
import { openVerifiedWeChatConversation } from './weChatMessage';

const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

const actionableRoles = new Set(['button', 'link', 'row', 'cell', 'listitem', 'dataitem', 'menuitem', 'treeitem', 'tabitem']);
const headingRoles = new Set(['heading', 'header', 'headeritem', 'window']);

export async function runVerifiedMessagingSkill(
  skill: unknown,
  target: unknown,
  driver: OSDriver,
  signal: AbortSignal,
  platform: NodeJS.Platform = process.platform
): Promise<{ ok: boolean; text: string }> {
  const blocked = (text: string) => ({ ok: false, text: text + ' 请交给用户确认后再继续。' });
  if ((platform !== 'darwin' && platform !== 'win32') || typeof skill !== 'string' ||
    !Object.hasOwn(VERIFIED_MESSAGING_SKILLS, skill) || typeof target !== 'string' || !target.trim() || target.length > 80) {
    return blocked('需要受支持的应用和完整目标名称。');
  }

  // On macOS WeChat 3.8 / 4.x (self-drawn UI where AX tree lacks search rows), use Vision-OCR verified conversation opener if supported by driver!
  if (platform === 'darwin' && skill === 'wechat' && typeof (driver as Partial<OSDriver>).readWindowText === 'function') {
    const opened = await openVerifiedWeChatConversation(target.trim(), driver, signal);
    return opened.ok ? { ok: true, text: `已核对并打开微信会话「${target.trim()}」（如需发送消息请继续调用 im_messenger）。` } : { ok: false, text: opened.detail };
  }

  const spec = VERIFIED_MESSAGING_SKILLS[skill as VerifiedMessagingSkill];
  const wanted = normalize(target);
  const isApp = (name?: string) => spec.aliases.some((alias) => normalize(alias) === normalize(name ?? ''));
  const isActive = (state: ObservedDesktopContext) => state.trusted && !state.isSelf && isApp(state.appName);
  const searchFocused = (state: ObservedDesktopContext) =>
    isActive(state) && (/search/i.test(state.focusedRole ?? '') ||
      (/text|edit|combo/i.test(state.focusedRole ?? '') && /search|搜索|搜尋|查找|搜一搜/i.test(state.focusedLabel ?? '')));
  const label = (node: UIElementNode) => node.label || node.value;
  const identity = (node: UIElementNode) => JSON.stringify([node.role, label(node), node.x, node.y]);
  const matches = (node: UIElementNode) => isApp(node.app) && normalize(label(node)) === wanted;
  const read = async (app: string) => {
    signal.throwIfAborted();
    return driver.inspectAppSemanticTree(app);
  };
  const poll = async <T>(readState: () => Promise<T | undefined>, timeout = 2400): Promise<T | undefined> => {
    const until = Date.now() + timeout;
    do {
      signal.throwIfAborted();
      const result = await readState();
      if (result !== undefined) return result;
      await delay(100, undefined, { signal });
    } while (Date.now() < until);
  };

  signal.throwIfAborted();
  const running = await driver.listRunningApps();
  const context = await driver.observeDesktopContext();
  const app = isApp(context.appName) ? context.appName! : running.find(isApp);
  if (!app) return blocked(`未找到已启动的${spec.label}。`);
  // Use a known application name when opening the existing app.
  const name = spec.aliases.find((alias) => normalize(alias) === normalize(app))!;
  if (!isActive(context)) await driver.focusApp(name);
  const front = await poll(async () => {
    const state = await driver.observeDesktopContext();
    return isActive(state) ? state : undefined;
  });
  if (!front) return blocked(`无法确认${spec.label}窗口在前台。`);
  if (normalize(front.windowTitle ?? '') === wanted) return { ok: true, text: `已确认当前窗口「${target}」。` };

  const before = await read(name);
  if (!before.trusted) return blocked('无法读取应用的无障碍控件。');
  const previous = new Set(before.elements.filter(matches).map(identity));
  signal.throwIfAborted();
  await driver.pressKey(`${platform === 'darwin' ? 'cmd' : 'ctrl'}+${spec.shortcut}`);
  if (!(await poll(async () => searchFocused(await driver.observeDesktopContext()) || undefined))) {
    return blocked('应用没有出现可识别的搜索框。');
  }
  await driver.pasteTextNonDestructive(target, signal, async () => searchFocused(await driver.observeDesktopContext()));

  let lastMatch = '';
  const candidate = await poll(async () => {
    if (!isActive(await driver.observeDesktopContext())) return 'focus-lost' as const;
    const tree = await read(name);
    if (!tree.trusted) return 'focus-lost' as const;
    const hits = tree.elements.filter((node) => matches(node) &&
      actionableRoles.has(node.role.toLowerCase()) && !previous.has(identity(node)));
    if (hits.length > 1) return 'ambiguous' as const;
    const current = hits[0] ? identity(hits[0]) : '';
    const stable = current && current === lastMatch;
    lastMatch = current;
    return stable ? hits[0] : undefined;
  });
  if (!candidate) return blocked('没有等到唯一的可操作精确结果。');
  if (candidate === 'ambiguous') return blocked('搜索到了多个同名结果。');
  if (candidate === 'focus-lost' || !isActive(await driver.observeDesktopContext())) return blocked('应用焦点已经改变。');
  signal.throwIfAborted();
  if (!await driver.pressVerifiedElement(name, candidate.ref, label(candidate))) return blocked('搜索结果在打开前发生变化或不支持语义操作。');

  const confirmed = await poll(async () => {
    const state = await driver.observeDesktopContext();
    if (!isActive(state)) return;
    if (normalize(state.windowTitle ?? '') === wanted) return true;
    const tree = await read(name);
    const headings = tree.elements.filter((node) => matches(node) && headingRoles.has(node.role.toLowerCase()) &&
      !previous.has(identity(node)));
    if (tree.trusted && headings.length === 1) return true;
  });
  return confirmed ? { ok: true, text: `已核对并打开「${target}」。` } : blocked('已尝试打开结果，界面尚未显示可确认的目标抬头。');
}
