import { setTimeout as delay } from 'node:timers/promises';
import type { OcrTextBlock, OSDriver, WindowText } from '../drivers/osDriver';

const bundle = 'com.tencent.xinWeChat';
const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
const messageText = (value: string) => normalize(value).replace(/\s+/g, '');

export interface WeChatMessage {
  recipient: string;
  text: string;
}

export interface WeChatDispatch extends WeChatMessage {
  windowId: number;
  previousCount: number;
}

// This path requires a direct instruction from the local user with one named recipient.
export function parseWeChatMessage(prompt: string): WeChatMessage | undefined {
  const request = prompt.trim();
  const match = /^(?:请|麻烦)?\s*(?:你)?\s*(?:帮我)?\s*(?:在|用|通过)?微信(?:中|里|上)?\s*[,，]?\s*(?:帮我)?\s*(?:给|向)\s*([\p{L}\p{N}_.· -]{1,32}?)\s*(?:发送|发)\s*(?:一条(?:微信|消息)?|一句(?:话)?|消息|微信)?\s*(.*)$/u.exec(request) ??
    /^(?:请|麻烦)?\s*(?:你)?\s*(?:帮我)?\s*给\s*([\p{L}\p{N}_.· -]{1,32}?)\s*(?:发送|发)(?:一条)?微信\s*(.*)$/u.exec(request);
  if (!match) return;
  const recipient = match[1].trim();
  if (!recipient || /、|群发|所有人/.test(recipient)) return;
  const rest = match[2].trim();
  const quoted = /^(?:[,，:：]\s*)?(?:“([^”]+)”|「([^」]+)」|"([^"]+)")[。.!！]?$/.exec(rest);
  const question = /^(?:[,，:：]\s*)?问(?:问)?(?:她|他|对方)(?:一下)?\s*([^，,；;。！!\r\n]+?)[？?。.]?$/.exec(rest);
  const literal = /^[:：]\s*([^；;\r\n]+)$/.exec(rest);
  const body = question ? `你${question[1].replace(/^你/, '')}？` : quoted?.slice(1).find(Boolean) ?? literal?.[1];
  if (!body?.trim() || [...body].length > 64 || /[\r\n\u0000-\u001f]/.test(body)) return;
  if (question && !/几点|什么时候|何时|哪里|哪儿|多少|是否|能不能|可不可以|有没有|是不是|怎么样|吗|多久/.test(question[1])) return;
  return { recipient, text: body.trim() };
}

function atText(block: OcrTextBlock, text: string): boolean {
  return block.confidence >= 0.86 && normalize(block.text) === normalize(text);
}

const otherSearchSections = new Set(['聊天记录', '聊天消息', '消息', '小程序', '公众号', '视频号', '文章', '网页',
  '功能', '搜索网络结果', '搜一搜', '网络搜索', '搜索结果']);
const contactSearchSections = new Set(['联系人', '通讯录', '好友', '群聊', '最匹配', '最佳匹配', '最近使用', '最近聊天']);

function findRecipientRows(popup: WindowText, recipient: string) {
  const headings = popup.blocks.filter((block) => block.confidence >= 0.86 &&
    (otherSearchSections.has(normalize(block.text)) || contactSearchSections.has(normalize(block.text))));
  const systemChat = normalize(recipient) === '文件传输助手';
  return popup.blocks.filter((block) => {
    if (!atText(block, recipient)) return false;
    const previousHeading = headings.filter((heading) => heading.y + 3 < block.y).sort((a, b) => b.y - a.y)[0];
    const section = normalize(previousHeading?.text ?? '');
    return systemChat ? section === '功能' : !otherSearchSections.has(section);
  });
}

function conversation(frame: WindowText, recipient: string) {
  if (frame.searchFocused) return;
  const headers = frame.blocks.filter((block) => atText(block, recipient) &&
    block.x > frame.x + frame.width * 0.27 && block.x < frame.x + frame.width * 0.79 &&
    block.y > frame.y + 10 && block.y < frame.y + 72);
  const buttons = frame.blocks.filter((block) => (atText(block, '发送') || atText(block, 'send')) &&
    block.x > frame.x + frame.width * 0.76 && block.x < frame.x + frame.width - 10 &&
    block.y > frame.y + frame.height - 72 && block.y < frame.y + frame.height - 8);
  if (headers.length !== 1 || buttons.length !== 1) return;
  const heading = headers[0];
  const send = buttons[0];
  const left = heading.x - heading.w / 2;
  if (send.x - left < 130) return;
  const editorTop = send.y - 95;
  const drafts = frame.blocks.filter((block) => block.x >= left - 4 && block.x < frame.x + frame.width - 18 &&
    block.y >= editorTop && block.y < send.y - 14 && block.confidence >= 0.50);
  return { heading, send, drafts, editor: { x: Math.round(left + 20), y: send.y - 60 }, editorTop };
}

function outgoingCount(frame: WindowText, view: NonNullable<ReturnType<typeof conversation>>, text: string) {
  return frame.blocks.filter((block) => block.confidence >= 0.86 && messageText(block.text) === messageText(text) &&
    block.x + block.w / 2 > frame.x + frame.width * 0.78 && block.y < view.editorTop && block.y > frame.y + 76).length;
}

type Driver = Pick<OSDriver, 'focusMacBundle' | 'readWindowText' | 'keyInWindow' | 'clickWindowText' | 'clickVerifiedWindowText' | 'pasteTextNonDestructive'>;
type SendResult = { status: 'sent' | 'blocked' | 'uncertain'; detail: string };

export async function sendWeChatMessage(message: WeChatMessage, driver: Driver, signal: AbortSignal, options: {
  prior?: WeChatDispatch;
  approve?: () => Promise<boolean>;
  markRead?: () => void;
  beforeDispatch: (dispatch: WeChatDispatch) => void;
}): Promise<SendResult> {
  const blocked = (detail: string): SendResult => ({ status: 'blocked', detail });
  const uncertain = { status: 'uncertain', detail: '微信发送结果尚未核实。请先核对原会话里的新消息，再决定下一步。' } as const;
  const sent = { status: 'sent', detail: `已在微信向「${message.recipient}」发送「${message.text}」，并核对了新消息。` } as const;
  const poll = async <T>(check: (frame: WindowText) => T | undefined | Promise<T | undefined>, timeoutMs = 3900): Promise<T | undefined> => {
    const deadline = Date.now() + timeoutMs;
    do {
      signal.throwIfAborted();
      const frame = await driver.readWindowText(bundle);
      signal.throwIfAborted();
      if (frame) {
        options.markRead?.();
        const value = await check(frame);
        if (value !== undefined) return value;
      }
      await delay(125, undefined, { signal });
    } while (Date.now() < deadline);
  };
  const findReceipt = (dispatch: WeChatDispatch) => poll((frame) => {
    if (frame.windowId !== dispatch.windowId) return;
    const view = conversation(frame, message.recipient);
    if (view && !view.drafts.length && outgoingCount(frame, view, message.text) > dispatch.previousCount) return true;
  });
  let dispatched = Boolean(options.prior);
  try {
    signal.throwIfAborted();
    try { await driver.focusMacBundle(bundle); }
    catch { return dispatched ? uncertain : blocked('未能打开微信，请确认已安装并登录桌面版。'); }
    if (options.prior) return await findReceipt(options.prior) ? sent : uncertain;

    const first = await poll((frame) => frame);
    if (!first) return blocked('无法读取微信窗口。请确认已登录，并在 macOS 设置中允许 PetPilot 使用辅助功能和屏幕录制。');
    const key = (value: 'cmd+f' | 'cmd+a' | 'cmd+v') => driver.keyInWindow(bundle, first.windowId, value);
    const click = (point: { x: number; y: number }) => driver.clickWindowText(bundle, first.windowId, point.x, point.y);
    const paste = async (text: string) => driver.pasteTextNonDestructive(text, signal, undefined, async () => {
      if (!await key('cmd+v')) throw new Error('微信的目标窗口已经改变。');
    });
    const searchFocus = (frame: WindowText) => frame.windowId === first.windowId && frame.searchFocused ? true : undefined;
    let focused = first.searchFocused || (await key('cmd+f') && await poll(searchFocus, 950));
    if (!focused && first.width >= 520 && first.height >= 360) {
      // Fall back to the leading search field in the Mac WeChat title bar.
      const frame = await driver.readWindowText(bundle);
      if (frame?.windowId === first.windowId && await click({ x: frame.x + 120, y: frame.y + 32 })) {
        focused = await poll(searchFocus, 1400);
      }
    }
    if (!focused) {
      return blocked('未能核实微信搜索框已获得焦点。');
    }
    if (!await key('cmd+a')) return blocked('微信搜索框焦点已改变。');
    await paste(message.recipient);

    let previousHit: { windowId: number; hit: OcrTextBlock } | undefined;
    const match = await poll(async (frame) => {
      if (frame.windowId !== first.windowId) return { error: '微信窗口已改变。' };
      if (normalize(frame.searchValue ?? '') !== normalize(message.recipient)) return;
      const popup = await driver.readWindowText(bundle, true);
      if (!popup || popup.primaryWindowId !== first.windowId || popup.windowId === first.windowId) return;
      const hits = findRecipientRows(popup, message.recipient);
      if (hits.length > 1) return { error: '微信里有多个同名搜索结果，请先确认收件人。' };
      const hit = hits[0];
      const stable = hit && previousHit?.windowId === popup.windowId &&
        Math.abs(hit.x - previousHit.hit.x) <= 3 && Math.abs(hit.y - previousHit.hit.y) <= 3;
      previousHit = hit ? { windowId: popup.windowId, hit } : undefined;
      return stable ? previousHit : undefined;
    });
    if (!match) return blocked('未能在微信搜索结果里核实唯一的同名收件人。');
    if ('error' in match) return blocked(match.error);
    signal.throwIfAborted();
    if (!await driver.clickWindowText(bundle, match.windowId, match.hit.x, match.hit.y)) return blocked('打开会话前，目标窗口被遮挡或切换。');
    const current = await poll((frame) => {
      const view = frame.windowId === first.windowId ? conversation(frame, message.recipient) : undefined;
      return view ? { frame, view } : undefined;
    });
    if (!current) return blocked('没有读到微信会话抬头和发送按钮，未填写消息。');
    if (current.view.drafts.length) return blocked('会话输入框里已有草稿。请处理现有草稿后再试。');
    if (!await click(current.view.editor)) return blocked('未能聚焦微信消息输入框。');
    await paste(message.text);

    const checkDraft = (frame: WindowText) => {
      const view = frame.windowId === first.windowId ? conversation(frame, message.recipient) : undefined;
      return view?.drafts.length === 1 && view.drafts[0].confidence >= 0.86 &&
        messageText(view.drafts[0].text) === messageText(message.text) ? { frame, view } : undefined;
    };
    let draft = await poll(checkDraft);
    if (!draft) return blocked('已尝试填写，未能核实输入框中的完整消息。');
    if (options.approve) {
      if (!await options.approve()) return blocked('消息停在微信输入框，等待你决定是否发送。');
      signal.throwIfAborted();
      await driver.focusMacBundle(bundle);
      draft = await poll(checkDraft);
      if (!draft) return blocked('确认期间微信收件人、窗口或草稿已变化。');
    }
    signal.throwIfAborted();
    const dispatch = { ...message, windowId: first.windowId, previousCount: outgoingCount(draft.frame, draft.view, message.text) };
    options.beforeDispatch(dispatch);
    dispatched = true;
    if (!await driver.clickVerifiedWindowText(bundle, first.windowId, [draft.view.heading, draft.view.drafts[0], draft.view.send])) return uncertain;
    return await findReceipt(dispatch) ? sent : uncertain;
  } catch {
    if (dispatched) return uncertain;
    signal.throwIfAborted();
    return blocked('连接微信窗口时中断。请确认窗口可见，再继续。');
  }
}
