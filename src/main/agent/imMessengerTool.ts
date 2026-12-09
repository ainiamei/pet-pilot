import * as fs from 'node:fs';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ChatQuickAction, MemoryItem } from '../../shared/types';
import type { OSDriver } from '../drivers/osDriver';
import { VERIFIED_MESSAGING_SKILLS, type VerifiedMessagingSkill } from './appSkills';
import {
  buildContactDisambiguationActions,
  resolveContactAlias,
  type SupportedImApp
} from './contactAlias';
import { resolveDeicticFilePlaceholder } from './contextRelay';
import { executeAdaptiveMacImAction } from './nativeDesktopSkills';
import { runVerifiedMessagingSkill } from './verifiedMessagingSkill';
import {
  openVerifiedWeChatConversation,
  readRecentWeChatMessagesMac,
  sendWeChatFileMac,
  sendWeChatMessage
} from './weChatMessage';

export interface ImMessengerArgs {
  action: 'send_text' | 'send_file' | 'read_recent' | 'open_chat';
  app: 'wechat' | 'wecom' | 'lark' | 'dingtalk';
  recipient?: string;
  text?: string;
  filePath?: string;
}

export interface ImMessengerResult {
  ok: boolean;
  text: string;
  candidates?: string[];
  quickActions?: ChatQuickAction[];
  resolvedRecipient?: string;
  matchedAlias?: string;
}

export async function executeImMessengerTool(
  args: ImMessengerArgs,
  deps: {
    osDriver: OSDriver;
    workspaceDir: string;
    signal: AbortSignal;
    memories?: MemoryItem[];
    selectedFiles?: string[];
    downloadsDir?: string;
    userPromptHint?: string;
    approveSend?: (summary: string) => Promise<boolean>;
  }
): Promise<ImMessengerResult> {
  const appKey = (args.app || 'wechat') as VerifiedMessagingSkill & SupportedImApp;
  const spec = VERIFIED_MESSAGING_SKILLS[appKey];
  if (!spec) {
    return {
      ok: false,
      text: `不支持的即时通讯应用: ${String(args.app)}（支持 wechat / wecom / lark / dingtalk）`
    };
  }

  const rawRecipient = String(args.recipient || (args as any).target || '').trim();
  const aliasResolution = rawRecipient
    ? resolveContactAlias(deps.memories, appKey, rawRecipient)
    : { resolvedRecipient: '' };
  const recipient = aliasResolution.resolvedRecipient;
  const aliasNote =
    aliasResolution.matchedAlias && aliasResolution.matchedAlias !== recipient
      ? `（已按联系人记忆将「${aliasResolution.matchedAlias}」映射为「${recipient}」）`
      : '';

  const messageBody = String(args.text || '').trim();
  const rawFile = String(args.filePath || '').trim();
  const resolvedFile =
    args.action === 'send_file'
      ? resolveDeicticFilePlaceholder(rawFile, deps.userPromptHint || rawFile, {
          selectedFiles: deps.selectedFiles,
          downloadsDir: deps.downloadsDir,
          workspaceDir: deps.workspaceDir
        })
      : rawFile
        ? path.isAbsolute(rawFile)
          ? rawFile
          : path.resolve(deps.workspaceDir, rawFile)
        : '';

  const attachDisambiguation = (candidates?: string[]): ChatQuickAction[] | undefined => {
    if (!candidates?.length || !rawRecipient) return undefined;
    return buildContactDisambiguationActions({
      app: appKey,
      alias: rawRecipient,
      candidates,
      pendingAction: args.action,
      text: messageBody || undefined,
      filePath: resolvedFile || undefined
    });
  };

  // 1. macOS Native Verified WeChat Fast-Path (Supports WeChat 3.8 & WeChat 4.2.1 + Buttonless Return + File Paste!)
  if (process.platform === 'darwin' && appKey === 'wechat') {
    if (args.action === 'read_recent') {
      const readOut = await readRecentWeChatMessagesMac(recipient || undefined, deps.osDriver, deps.signal);
      return { ...readOut, resolvedRecipient: recipient, matchedAlias: aliasResolution.matchedAlias };
    }
    if (!recipient) {
      return { ok: false, text: '请提供明确的微信收件人或群聊名称（recipient）。' };
    }
    if (args.action === 'open_chat') {
      const opened = await openVerifiedWeChatConversation(recipient, deps.osDriver, deps.signal);
      return {
        ok: opened.ok,
        text: opened.ok ? `已在微信打开会话「${recipient}」${aliasNote}。` : opened.detail,
        candidates: !opened.ok ? opened.candidates : undefined,
        quickActions: !opened.ok ? attachDisambiguation(opened.candidates) : undefined,
        resolvedRecipient: recipient,
        matchedAlias: aliasResolution.matchedAlias
      };
    }
    if (args.action === 'send_file') {
      if (!resolvedFile || !fs.existsSync(resolvedFile)) {
        return { ok: false, text: `找不到要发送的本地文件：${resolvedFile || rawFile || '（未指定或未找到最近下载/选中文件）'}` };
      }
      const res = await sendWeChatFileMac(
        { recipient, filePath: resolvedFile, caption: messageBody || undefined },
        deps.osDriver,
        deps.signal,
        deps.approveSend
          ? () => deps.approveSend!(`通过微信向「${recipient}」发送文件「${path.basename(resolvedFile)}」`)
          : undefined
      );
      return {
        ok: res.status === 'sent',
        text: `${res.detail}${res.status === 'sent' ? aliasNote : ''}`,
        candidates: res.candidates,
        quickActions: attachDisambiguation(res.candidates),
        resolvedRecipient: recipient,
        matchedAlias: aliasResolution.matchedAlias
      };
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
    return {
      ok: res.status === 'sent',
      text: `${res.detail}${res.status === 'sent' ? aliasNote : ''}`,
      candidates: res.candidates,
      quickActions: attachDisambiguation(res.candidates),
      resolvedRecipient: recipient,
      matchedAlias: aliasResolution.matchedAlias
    };
  }

  // 2. macOS Adaptive Vision-OCR + Shortcut SOP for WeCom (企业微信), Feishu (飞书), DingTalk (钉钉)
  if (
    process.platform === 'darwin' &&
    (appKey === 'wecom' || appKey === 'lark' || appKey === 'dingtalk') &&
    typeof (deps.osDriver as Partial<OSDriver>).readWindowText === 'function'
  ) {
    const adaptive = await executeAdaptiveMacImAction(
      {
        app: appKey,
        action: args.action,
        recipient: recipient || undefined,
        text: messageBody || undefined,
        filePath: resolvedFile || undefined,
        approveSend: deps.approveSend
      },
      deps.osDriver,
      deps.signal
    );
    return {
      ok: adaptive.ok,
      text: `${adaptive.text}${adaptive.ok ? aliasNote : ''}`,
      candidates: adaptive.candidates,
      quickActions: attachDisambiguation(adaptive.candidates),
      resolvedRecipient: recipient,
      matchedAlias: aliasResolution.matchedAlias
    };
  }

  // 3. Cross-Platform (Windows / fallback) Hybrid Semantic + OCR Messenger!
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

  const opened = await runVerifiedMessagingSkill(appKey, recipient, deps.osDriver, deps.signal);
  if (!opened.ok) {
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

  if (args.action === 'open_chat') {
    return { ok: true, text: `已在${spec.label}打开会话「${recipient}」${aliasNote}。` };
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
      text: `已在${spec.label}向「${recipient}」发送文件「${path.basename(resolvedFile)}」${aliasNote}。`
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
    text: `已在${spec.label}向「${recipient}」发送消息：「${messageBody}」${aliasNote}。`
  };
}
