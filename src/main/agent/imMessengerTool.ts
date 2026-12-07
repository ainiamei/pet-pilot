import * as fs from 'node:fs';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { OSDriver } from '../drivers/osDriver';
import { VERIFIED_MESSAGING_SKILLS, type VerifiedMessagingSkill } from './appSkills';
import { runVerifiedMessagingSkill } from './verifiedMessagingSkill';
import {
  readRecentWeChatMessagesMac,
  sendWeChatFileMac,
  sendWeChatMessage
} from './weChatMessage';

export interface ImMessengerArgs {
  action: 'send_text' | 'send_file' | 'read_recent';
  app: 'wechat' | 'lark' | 'dingtalk';
  recipient?: string;
  text?: string;
  filePath?: string;
}

export async function executeImMessengerTool(
  args: ImMessengerArgs,
  deps: {
    osDriver: OSDriver;
    workspaceDir: string;
    signal: AbortSignal;
    approveSend?: (summary: string) => Promise<boolean>;
  }
): Promise<{ ok: boolean; text: string }> {
  const appKey = (args.app || 'wechat') as VerifiedMessagingSkill;
  const spec = VERIFIED_MESSAGING_SKILLS[appKey];
  if (!spec) {
    return { ok: false, text: `不支持的即时通讯应用: ${String(args.app)}（支持 wechat / lark / dingtalk）` };
  }

  const recipient = String(args.recipient || '').trim();
  const messageBody = String(args.text || '').trim();
  const rawFile = String(args.filePath || '').trim();
  const resolvedFile = rawFile
    ? path.isAbsolute(rawFile)
      ? rawFile
      : path.resolve(deps.workspaceDir, rawFile)
    : '';

  // 1. macOS Native Verified WeChat Fast-Path (Supports WeChat 3.8 & WeChat 4.0 + Buttonless Enter + File Paste!)
  if (process.platform === 'darwin' && appKey === 'wechat') {
    if (args.action === 'read_recent') {
      return readRecentWeChatMessagesMac(recipient || undefined, deps.osDriver, deps.signal);
    }
    if (!recipient) {
      return { ok: false, text: '请提供明确的微信收件人或群聊名称（recipient）。' };
    }
    if (args.action === 'send_file') {
      if (!resolvedFile || !fs.existsSync(resolvedFile)) {
        return { ok: false, text: `找不到要发送的本地文件：${resolvedFile || rawFile}` };
      }
      const res = await sendWeChatFileMac(
        { recipient, filePath: resolvedFile, caption: messageBody || undefined },
        deps.osDriver,
        deps.signal,
        deps.approveSend
          ? () => deps.approveSend!(`通过微信向「${recipient}」发送文件「${path.basename(resolvedFile)}」`)
          : undefined
      );
      return { ok: res.status === 'sent', text: res.detail };
    }

    if (!messageBody) {
      return { ok: false, text: '请提供要发送的消息内容（text）。' };
    }
    const res = await sendWeChatMessage(
      { recipient, text: messageBody },
      deps.osDriver,
      deps.signal,
      {
        approve: deps.approveSend
          ? () => deps.approveSend!(`通过微信向「${recipient}」发送消息：「${messageBody.slice(0, 80)}」`)
          : undefined,
        beforeDispatch: () => {}
      }
    );
    return { ok: res.status === 'sent', text: res.detail };
  }

  // 2. Cross-Platform (macOS Lark/DingTalk + Windows WeChat/Lark/DingTalk) Hybrid Semantic + OCR Messenger!
  if (args.action === 'read_recent') {
    if (recipient) {
      await runVerifiedMessagingSkill(appKey, recipient, deps.osDriver, deps.signal).catch(() => {});
    } else {
      const running = await deps.osDriver.listRunningApps();
      const matchedApp = running.find((r) =>
        spec.aliases.some((a) => a.toLowerCase() === r.toLowerCase())
      );
      if (matchedApp) await deps.osDriver.focusApp(matchedApp).catch(() => {});
    }
    const shot = await deps.osDriver.captureScreenClean([], false, 0, true);
    const lines = (shot.ocrBlocks || [])
      .filter((b) => b.confidence >= 0.55 && b.text.trim())
      .sort((a, b) => (Math.abs(a.y - b.y) > 14 ? a.y - b.y : a.x - b.x))
      .slice(0, 65)
      .map((b) => b.text.trim());
    return {
      ok: true,
      text:
        lines.length > 0
          ? `${spec.label}${recipient ? `「${recipient}」` : ''}当前屏幕识别消息：\n${lines.join('\n')}`
          : `已激活${spec.label}，当前画面未提取到可读文本。`
    };
  }

  if (!recipient) {
    return { ok: false, text: `请指定${spec.label}的收件人或群聊名称。` };
  }

  // Open target conversation via verified AX skill, falling back to shortcut + Enter jump for self-drawn UIs (e.g. Windows WeChat)
  const opened = await runVerifiedMessagingSkill(appKey, recipient, deps.osDriver, deps.signal);
  if (!opened.ok) {
    // Fallback for Windows WeChat / custom-drawn apps where AX tree doesn't expose search list items:
    const running = await deps.osDriver.listRunningApps();
    const matchedApp = running.find((r) =>
      spec.aliases.some((a) => a.toLowerCase() === r.toLowerCase())
    );
    if (!matchedApp) {
      return { ok: false, text: `未检测到正在运行的${spec.label}桌面客户端，请先打开并登录。` };
    }
    await deps.osDriver.focusApp(matchedApp);
    const mod = process.platform === 'darwin' ? 'cmd' : 'ctrl';
    await deps.osDriver.pressKey(`${mod}+${spec.shortcut}`);
    await delay(260, undefined, { signal: deps.signal });
    await deps.osDriver.pressKey(`${mod}+a`);
    await deps.osDriver.pasteTextNonDestructive(recipient, deps.signal);
    await delay(550, undefined, { signal: deps.signal });
    await deps.osDriver.pressKey('enter');
    await delay(350, undefined, { signal: deps.signal });
  }

  if (args.action === 'send_file') {
    if (!resolvedFile || !fs.existsSync(resolvedFile)) {
      return { ok: false, text: `找不到要发送的本地文件：${resolvedFile || rawFile}` };
    }
    await deps.osDriver.pasteFilesNonDestructive([resolvedFile], deps.signal);
    if (deps.approveSend) {
      const ok = await deps.approveSend(
        `在${spec.label}向「${recipient}」发送文件「${path.basename(resolvedFile)}」`
      );
      if (!ok) {
        return {
          ok: false,
          text: `文件已粘贴至${spec.label}输入框，已按你的选择暂停发送。`
        };
      }
    }
    await deps.osDriver.pressKey('enter');
    return {
      ok: true,
      text: `已在${spec.label}向「${recipient}」发送文件「${path.basename(resolvedFile)}」。`
    };
  }

  if (!messageBody) {
    return { ok: false, text: '请提供要发送的消息文本（text）。' };
  }
  await deps.osDriver.pasteTextNonDestructive(messageBody, deps.signal);
  if (deps.approveSend) {
    const ok = await deps.approveSend(
      `在${spec.label}向「${recipient}」发送消息：「${messageBody.slice(0, 80)}」`
    );
    if (!ok) {
      return {
        ok: false,
        text: `消息已填入${spec.label}输入框，等待你确认发送。`
      };
    }
  }
  await deps.osDriver.pressKey('enter');
  return {
    ok: true,
    text: `已在${spec.label}向「${recipient}」发送消息：「${messageBody}」。`
  };
}
