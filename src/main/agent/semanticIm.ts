import { statSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { SemanticImDispatch } from '../../shared/imDispatch';
import type { ImWindowBinding, OSDriver, UIElementNode } from '../drivers/osDriver';
import { VERIFIED_MESSAGING_SKILLS } from './appSkills';
import type { ImMessengerArgs, ImMessengerResult } from './imMessengerTool';
import { runVerifiedMessagingSkill } from './verifiedMessagingSkill';

interface Dependencies {
  osDriver: OSDriver;
  signal: AbortSignal;
  approveSend?: (summary: string) => Promise<boolean>;
  beforeDispatch?: (proof: SemanticImDispatch) => void;
  prior?: SemanticImDispatch;
}

interface MessageList {
  recipient: string;
  messages: UIElementNode[];
}

interface Conversation extends MessageList {
  target: ImWindowBinding;
  failed: UIElementNode[];
  attachments: UIElementNode[];
  history: UIElementNode;
  focused: boolean;
}

const blocked = (text: string): ImMessengerResult => ({ ok: false, text });
const normalize = (s: string) => s.normalize('NFC').trim();
const body = (s: string) => s.replace(/\r\n/g, '\n');
const inside = (node: UIElementNode, area: UIElementNode) =>
  Math.abs(node.x - area.x) <= area.w / 2 && Math.abs(node.y - area.y) <= area.h / 2;

function isLiveNode(node: UIElementNode) {
  return (
    node.source !== 'ocr' &&
    typeof node.runtimeId === 'string' &&
    node.runtimeId.length > 0 &&
    /^u\d+$/i.test(node.ref) &&
    typeof node.label === 'string' &&
    typeof node.value === 'string' &&
    [node.x, node.y, node.w, node.h].every(Number.isFinite) &&
    node.w > 0 &&
    node.h > 0
  );
}

// Read only the message list belonging to the active conversation. A screenshot
// or an app-wide search hit can also include sidebar previews from other chats.
async function observe(
  args: ImMessengerArgs,
  deps: Dependencies
): Promise<Conversation | MessageList | undefined> {
  const { osDriver, signal } = deps;
  signal.throwIfAborted();
  const before = await osDriver.observeDesktopContext();
  const { appName, windowId, windowTitle = '' } = before;
  if (
    !appName ||
    !windowId ||
    !before.trusted ||
    before.isSelf ||
    before.modalRole ||
    before.focusedSensitive ||
    !VERIFIED_MESSAGING_SKILLS[args.app].aliases.some(
      (alias) => alias.toLowerCase() === appName.toLowerCase()
    )
  )
    return;
  const tree = await osDriver.inspectAppSemanticTree(appName, true);
  const after = await osDriver.observeDesktopContext();
  signal.throwIfAborted();
  if (
    !tree.trusted ||
    !after.trusted ||
    after.isSelf ||
    after.modalRole ||
    after.focusedSensitive ||
    after.appName !== appName ||
    after.windowId !== windowId ||
    (after.windowTitle ?? '') !== windowTitle
  )
    return;
  const nodes = tree.elements.filter((n) => n.app === appName && isLiveNode(n));
  const editors = nodes.filter(
    (n) =>
      /^(Edit|Document)$/i.test(n.role) &&
      n.valueReadable === true &&
      /^(消息输入框|聊天输入框|输入消息|消息|键入消息|输入框|message|message input|type a message|compose message)$/i.test(
        n.label.trim()
      )
  );
  const histories = nodes.filter(
    (n) =>
      /^(List|Pane|Document|Group|Tree)$/i.test(n.role) &&
      /^(消息列表|聊天记录|聊天内容|消息记录|消息历史|聊天消息|会话记录|messages|chat history|message list|chat messages)$/i.test(
        n.label.trim()
      )
  );
  if (histories.length !== 1) return;
  const [history] = histories;
  const headings = nodes.filter(
    (n) =>
      /^(Heading|Header|HeaderItem)$/i.test(n.role) &&
      n.y <= history.y - history.h / 2 &&
      Math.abs(n.x - history.x) <= history.w / 2
  );
  const [heading] = headings;
  const recipient = normalize(args.recipient || heading?.label || '');
  if (!recipient || headings.length > 1 || normalize(heading?.label ?? windowTitle) !== recipient) return;
  const messages = nodes
    .filter((n) => /^(ListItem|DataItem|Text|Hyperlink)$/i.test(n.role) && inside(n, history))
    .sort((a, b) => a.y - b.y || a.x - b.x);
  const [editor] = editors;
  if (editors.length !== 1 || history.y >= editor.y || Math.abs(editor.x - history.x) > history.w / 2) {
    return { recipient, messages };
  }
  const buttons = nodes.filter(
    (n) =>
      /^Button$/i.test(n.role) &&
      /^(发送|Send)(\s*\(&?S\))?$/i.test(n.label.trim()) &&
      n.y >= editor.y - editor.h / 2 &&
      Math.abs(n.x - history.x) <= history.w / 2
  );
  const failed = nodes.filter(
    (n) =>
      inside(n, history) &&
      /^(?:[!！]|发送失败|发送中[.…。]*|未发送|重新发送|重发|上传失败|上传中[.…。]*|failed to send|not sent|sending[. …]*|retry)$/iu.test(
        (n.label || n.value).trim()
      )
  );
  const attachments = nodes.filter(
    (n) =>
      /^(ListItem|DataItem|Text|Hyperlink|Image)$/i.test(n.role) &&
      inside(n, editor) &&
      (!/^Text$/i.test(n.role) || (n.label !== editor.value && n.label !== editor.label))
  );
  return {
    recipient,
    messages,
    failed,
    history,
    attachments,
    focused: after.focusedId === editor.runtimeId,
    target: {
      appName,
      windowId,
      windowTitle,
      heading,
      editor,
      button: buttons.length === 1 ? buttons[0] : undefined
    }
  };
}

function sameConversation(view: Conversation, saved: SemanticImDispatch): boolean {
  const { target } = view;
  return (
    target.appName === saved.appName &&
    target.windowId === saved.windowId &&
    target.windowTitle === saved.windowTitle &&
    target.heading?.runtimeId === saved.headingId &&
    target.editor.runtimeId === saved.editorId &&
    view.recipient === saved.recipient
  );
}

function evidence(
  view: Conversation,
  expected: string,
  kind: 'file' | 'text',
  includePending = false
): string[] {
  return view.messages
    .filter((n) => {
      if (!includePending && view.failed.some((status) => Math.abs(status.y - n.y) < 28)) return false;
      const value = body(n.label || n.value);
      const sender = /^(?:\[我\]|(?:我|Me|You)[:：])\s*/i.exec(value);
      // In an unlabelled conversation only a right-aligned bubble is eligible.
      if (n.x < view.history.x || (!sender && n.x - n.w / 2 <= view.history.x)) return false;
      return value.slice(sender?.[0].length ?? 0) === body(expected);
    })
    .map((n) => kind + ':' + n.runtimeId);
}

function hasNewReceipt(
  view: Conversation,
  saved: SemanticImDispatch,
  kind: 'file' | 'text',
  includePending = false
) {
  const file = saved.filePath && basename(saved.filePath);
  const value = kind === 'file' ? file : saved.text;
  if (!value) return false;
  const ids = evidence(view, value, kind, includePending);
  const previous = saved.priorIds.filter((id) => id.startsWith(kind + ':'));
  const required = kind === 'text' && saved.text === file ? 2 : 1;
  return (
    ids.length - previous.length >= required &&
    new Set(ids.filter((id) => !previous.includes(id))).size >= required
  );
}

async function verifyReceipt(
  saved: SemanticImDispatch,
  args: ImMessengerArgs,
  deps: Dependencies
): Promise<ImMessengerResult> {
  const until = Date.now() + 2600;
  const file = saved.filePath ? basename(saved.filePath) : '';
  let fileVerified = false;
  let matched = false;
  do {
    const view = await observe(args, deps);
    if (!view || !('target' in view) || !sameConversation(view, saved)) break;
    const cleared = !view.target.editor.value && !view.attachments.length;
    fileVerified = cleared && hasNewReceipt(view, saved, 'file');
    const current = cleared && (!file || fileVerified) && (!saved.text || hasNewReceipt(view, saved, 'text'));
    // Some clients draw a local bubble before rendering a failure indicator.
    if (current && matched) {
      return {
        ok: true,
        text:
          '已向「' +
          saved.recipient +
          '」发送并核对了新' +
          (file ? '文件' + (saved.text ? '和附言' : '') : '消息') +
          '。'
      };
    }
    matched = current;
    await delay(125, undefined, { signal: deps.signal });
  } while (Date.now() < until);
  return {
    ok: false,
    fileVerified: fileVerified && Boolean(saved.text),
    text:
      fileVerified && saved.text
        ? '已核对文件，附言尚未核实，请检查原会话。'
        : '未能在原会话核实新增消息，请核对回执，避免重复发送。'
  };
}

function fileVersion(path: string) {
  const info = statSync(path, { bigint: true });
  if (!isAbsolute(path) || !info.isFile()) throw new Error('需要有效的本地文件。');
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/');
}

/** Fail closed on unsupported controls. Recovery can only observe the original chat. */
export async function executeSemanticIm(
  args: ImMessengerArgs,
  deps: Dependencies
): Promise<ImMessengerResult> {
  const { osDriver, signal, prior, approveSend, beforeDispatch } = deps;
  const text = args.text ?? '';
  const filePath = args.action === 'send_file' ? args.filePath : undefined;
  const recipient = normalize(args.recipient ?? '');
  if (
    !Object.hasOwn(VERIFIED_MESSAGING_SKILLS, args.app) ||
    !['send_text', 'send_file', 'open_chat', 'read_recent'].includes(args.action) ||
    (!recipient && args.action !== 'read_recent') ||
    (args.action === 'send_text' && !text.trim()) ||
    (args.action === 'send_file' && !filePath) ||
    text.length > 1990
  )
    return blocked('请核对应用、收件人和发送内容。');
  try {
    if (prior) {
      if (
        prior.recipient !== recipient ||
        prior.text !== text ||
        prior.filePath !== filePath ||
        args.action !== (prior.filePath ? 'send_file' : 'send_text')
      )
        return blocked('原发送目标或内容已变化，请核对原会话。');
      return await verifyReceipt(prior, args, deps);
    }
    let initial = await observe(args, deps);
    if (!initial && recipient) {
      const opened = await runVerifiedMessagingSkill(args.app, recipient, osDriver, signal);
      if (!opened.ok) return opened;
      initial = await observe(args, deps);
    }
    if (!initial) return blocked('未能在前台核实唯一的目标会话和消息区，请打开目标会话后再试。');
    if (args.action === 'open_chat') return { ok: true, text: '已核实并打开「' + recipient + '」。' };
    if (args.action === 'read_recent') {
      const lines = initial.messages
        .map((n) => n.label || n.value)
        .filter(Boolean)
        .slice(-60);
      return lines.length
        ? { ok: true, text: '「' + initial.recipient + '」可见消息\n' + lines.join('\n').slice(-12000) }
        : blocked('目标会话没有可读的消息。');
    }
    if (!('target' in initial)) return blocked('未找到能核验内容的唯一聊天输入框，未发送。');
    let view: Conversation = initial;
    const { editor, button, heading, appName, windowId, windowTitle } = view.target;
    if (!button?.runtimeId || !editor.runtimeId || editor.value || view.attachments.length)
      return blocked('未找到唯一发送按钮或输入框已有草稿，未填写或发送。');
    const proof: SemanticImDispatch = {
      appName,
      windowId,
      windowTitle,
      headingId: heading?.runtimeId,
      editorId: editor.runtimeId,
      recipient,
      text,
      filePath,
      priorIds: []
    };
    const version = filePath && fileVersion(filePath);
    const checkDraft = async (draft: string, allowCleared = false) => {
      const latest = await observe(args, deps);
      if (
        !latest ||
        !('target' in latest) ||
        !sameConversation(latest, proof) ||
        latest.target.button?.runtimeId !== button.runtimeId ||
        (body(latest.target.editor.value) !== body(draft) &&
          !(allowCleared && !latest.target.editor.value && !latest.attachments.length)) ||
        (filePath && version !== fileVersion(filePath))
      ) {
        throw new Error('目标或草稿变化。');
      }
      return latest;
    };
    if (approveSend) {
      const summary = [
        '通过' + VERIFIED_MESSAGING_SKILLS[args.app].label + '向「' + recipient + '」发送',
        filePath,
        text
      ]
        .filter(Boolean)
        .join('\n');
      if (!(await approveSend(summary))) return blocked('已取消发送。');
      signal.throwIfAborted();
      if ((await osDriver.observeDesktopContext()).isSelf) await osDriver.focusApp(appName);
      view = await checkDraft('');
      if (view.attachments.length) return blocked('审批期间出现附件草稿，未发送。');
    }
    signal.throwIfAborted();
    if (text) {
      if (!(await osDriver.performVerifiedImAction(view.target, 'fill', text)))
        return blocked('未能安全填写消息。');
      view = await checkDraft(text);
      if (view.attachments.length) return blocked('发现其他附件草稿，未发送。');
    }
    const remember = (current: Conversation) => {
      signal.throwIfAborted();
      proof.priorIds = [
        ...(text ? evidence(current, text, 'text', true) : []),
        ...(filePath ? evidence(current, basename(filePath), 'file', true) : [])
      ];
      beforeDispatch?.(proof);
      signal.throwIfAborted();
    };
    if (filePath) {
      if (!(await osDriver.performVerifiedImAction(view.target, 'focus')))
        return blocked('未能定位附件输入框。');
      await osDriver.pasteFilesNonDestructive([filePath], signal, async () => {
        const current = await checkDraft(text);
        if (!current.focused || current.attachments.length) throw new Error('粘贴目标已变化。');
        // Some applications dispatch on paste. Journal before the first possible side effect.
        remember(current);
        if (!(await osDriver.performVerifiedImAction(current.target, 'paste_file', filePath)))
          throw new Error('附件粘贴未确认。');
      });
      view = await checkDraft(text, true);
      if (!view.attachments.length || hasNewReceipt(view, proof, 'file', true))
        return await verifyReceipt(proof, args, deps);
      if (view.attachments.length !== 1 || view.attachments[0].label !== basename(filePath))
        return blocked('附件草稿与指定文件不符，已暂停。');
      view.target.attachment = view.attachments[0];
    } else {
      remember(view);
    }
    signal.throwIfAborted();
    if (!(await osDriver.performVerifiedImAction(view.target, 'send')))
      return blocked('发送结果未确认，请检查原会话。');
    return await verifyReceipt(proof, args, deps);
  } catch {
    signal.throwIfAborted();
    return blocked('无法核实原窗口、收件人、输入内容或发送结果，请核对原会话。');
  }
}
