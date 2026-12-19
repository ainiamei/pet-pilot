import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import type { ImDispatchRecord, ImProof, ImRequirement, ImSendTarget } from '../../shared/imDispatch';
import type { ChatQuickAction, MemoryItem } from '../../shared/types';
import type { OSDriver } from '../drivers/osDriver';
import { VERIFIED_MESSAGING_SKILLS } from './appSkills';
import { buildContactDisambiguationActions, resolveContactAlias } from './contactAlias';
import { resolveDeicticFilePlaceholder } from './contextRelay';
import { forbidsImDispatch, matchesDelivery } from './imIntent';
import { executeAdaptiveMacImAction } from './nativeDesktopSkills';
import { executeSemanticIm } from './semanticIm';
import {
  openVerifiedWeChatConversation,
  readRecentWeChatMessagesMac,
  sendWeChatFileMac,
  sendWeChatMessage,
  type SendResult
} from './weChatMessage';

export interface ImMessengerArgs {
  action: 'send_text' | 'send_file' | 'read_recent' | 'open_chat';
  app: ImSendTarget['app'];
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
  fileVerified?: boolean;
  dispatchId?: string;
}

export interface ImJournal {
  direct: boolean;
  records: ImDispatchRecord[];
  deliveries?: ImRequirement[];
  save: (record: ImDispatchRecord) => void;
}

interface Dependencies {
  osDriver: OSDriver;
  workspaceDir: string;
  signal: AbortSignal;
  memories?: MemoryItem[];
  selectedFiles?: string[];
  downloadsDir?: string;
  userPromptHint?: string;
  approveSend?: (summary: string) => Promise<boolean>;
  journal?: ImJournal;
}

const blocked = (text: string): ImMessengerResult => ({ ok: false, text });

function fromWeChat(result: SendResult): ImMessengerResult {
  return {
    ok: result.status === 'sent',
    text: result.detail,
    candidates: result.candidates,
    fileVerified: result.fileVerified
  };
}

/** Reopen only the receipt reader for the original driver. Never re-resolve a contact or an attachment. */
export async function reviewImDispatch(
  record: ImDispatchRecord,
  osDriver: OSDriver,
  signal: AbortSignal
): Promise<ImMessengerResult> {
  const { target, proof } = record;
  const { app, recipient, action, filePath, text } = target;
  const refuseDispatch = () => {
    throw new Error('核对回执期间禁止再次发送。');
  };
  if (record.verified) return { ok: true, text: '已核实「' + recipient + '」的发送记录，无需再次发送。' };
  if (proof?.value && process.platform === 'darwin') {
    if (app === 'wechat' && action === 'send_text' && proof.driver === 'wechat-text') {
      return fromWeChat(
        await sendWeChatMessage({ recipient, text }, osDriver, signal, {
          prior: proof.value,
          beforeDispatch: refuseDispatch
        })
      );
    }
    if (app === 'wechat' && action === 'send_file' && filePath && proof.driver === 'wechat-file') {
      return fromWeChat(
        await sendWeChatFileMac(
          { recipient, filePath, caption: text },
          osDriver,
          signal,
          undefined,
          refuseDispatch,
          proof.value
        )
      );
    }
    if (app !== 'wechat' && proof.driver === 'mac') {
      return executeAdaptiveMacImAction(
        { ...target, app, prior: proof.value, beforeDispatch: refuseDispatch },
        osDriver,
        signal
      );
    }
  }
  if (proof?.driver === 'semantic' && proof.value && process.platform === 'win32') {
    return executeSemanticIm(target, {
      osDriver,
      signal,
      prior: proof.value,
      beforeDispatch: refuseDispatch
    });
  }
  return blocked('无法在当前设备核对原发送记录。请在原会话中查看，未再次发送。');
}

async function send(target: ImSendTarget, deps: Dependencies): Promise<ImMessengerResult> {
  const { osDriver, signal, journal, approveSend } = deps;
  const { app, action, recipient, text, filePath } = target;
  if (forbidsImDispatch(deps.userPromptHint ?? '')) return blocked('原指令要求暂不发送，未操作。');
  if (journal?.deliveries?.length && !journal.deliveries.some((item) => matchesDelivery(item, target))) {
    return blocked('发送应用、联系人、消息或附件与原指令不符，未发送。');
  }
  const existing = journal?.records.find(
    ({ target: prior }) =>
      prior.app === app &&
      prior.action === action &&
      prior.recipient === recipient &&
      (filePath ? prior.filePath === filePath : prior.text === text)
  );
  if (existing) {
    if (existing.target.text !== text) return blocked('该文件已尝试发送，附言有变化。请先核对原会话。');
    return { ...(await reviewImDispatch(existing, osDriver, signal)), dispatchId: existing.id };
  }
  if (journal?.records.some((record) => !record.verified))
    return blocked('上一条消息仍待确认，请先核对原会话。');
  let current: ImDispatchRecord | undefined;
  const remember = (proof: ImProof) => {
    signal.throwIfAborted();
    if (!journal) return;
    if (!current) {
      current = { id: randomUUID(), direct: journal.direct, target, proof, verified: false };
      journal.records.push(current);
    } else {
      // A verified attachment can have a second, separately witnessed caption.
      current.proof = proof;
      current.fileVerified = true;
    }
    journal.save(current);
  };

  let result: ImMessengerResult;
  if (process.platform === 'darwin' && app === 'wechat') {
    const summary = filePath
      ? '文件「' + filePath + '」' + (text ? '，附言「' + text + '」' : '')
      : '消息「' + text + '」';
    const approve = approveSend
      ? () => approveSend('通过微信向「' + recipient + '」发送' + summary)
      : undefined;
    result = fromWeChat(
      filePath
        ? await sendWeChatFileMac(
            { recipient, filePath, caption: text },
            osDriver,
            signal,
            approve,
            (value) => remember({ driver: 'wechat-file', value })
          )
        : await sendWeChatMessage({ recipient, text }, osDriver, signal, {
            approve,
            beforeDispatch: (value) => remember({ driver: 'wechat-text', value })
          })
    );
  } else if (process.platform === 'darwin' && app !== 'wechat') {
    result = await executeAdaptiveMacImAction(
      { ...target, app, approveSend, beforeDispatch: (value) => remember({ driver: 'mac', value }) },
      osDriver,
      signal
    );
  } else {
    result = await executeSemanticIm(target, {
      osDriver,
      signal,
      approveSend,
      beforeDispatch: (value) => remember({ driver: 'semantic', value })
    });
  }
  if (current) {
    current.verified = result.ok;
    current.fileVerified ||= result.fileVerified;
    journal?.save(current);
    result.dispatchId = current.id;
  } else if (journal && result.ok) {
    return blocked('缺少本次消息的发送记录，请先检查原会话。');
  }
  return result;
}

export async function executeImMessengerTool(
  args: ImMessengerArgs,
  deps: Dependencies
): Promise<ImMessengerResult> {
  const { app, action } = args;
  if (
    !Object.hasOwn(VERIFIED_MESSAGING_SKILLS, app) ||
    !['read_recent', 'open_chat', 'send_text', 'send_file'].includes(action)
  ) {
    return blocked('请指定有效的即时通讯应用和操作。');
  }
  const rawRecipient = args.recipient?.trim() ?? '';
  const { resolvedRecipient: recipient, matchedAlias } = resolveContactAlias(
    deps.memories,
    app,
    rawRecipient
  );
  if (!recipient && action !== 'read_recent') return blocked('请提供明确的收件人或群聊名称。');
  const text = args.text?.trim() ?? '';
  if (action === 'send_text' && !text) return blocked('请提供要发送的消息正文。');
  const filePath =
    action === 'send_file'
      ? resolveDeicticFilePlaceholder(args.filePath ?? '', deps.userPromptHint ?? '', deps)
      : undefined;
  if (action === 'send_file' && (!filePath || !statSync(filePath, { throwIfNoEntry: false })?.isFile())) {
    return blocked('无法确定唯一的指定文件，请核对路径、文件类型或选中项。未发送附件。');
  }
  let result: ImMessengerResult;
  if (action === 'send_text' || action === 'send_file') {
    result = await send({ app, action, recipient, text, filePath }, deps);
  } else if (process.platform === 'darwin' && app === 'wechat') {
    if (action === 'read_recent') {
      result = await readRecentWeChatMessagesMac(recipient || undefined, deps.osDriver, deps.signal);
    } else {
      const opened = await openVerifiedWeChatConversation(recipient, deps.osDriver, deps.signal);
      result = opened.ok
        ? { ok: true, text: '已在微信打开会话「' + recipient + '」。' }
        : { ok: false, text: opened.detail, candidates: opened.candidates };
    }
  } else if (process.platform === 'darwin' && app !== 'wechat') {
    result = await executeAdaptiveMacImAction({ app, action, recipient }, deps.osDriver, deps.signal);
  } else {
    result = await executeSemanticIm({ app, action, recipient }, deps);
  }
  if (!result.ok && !result.dispatchId && result.candidates?.length && rawRecipient) {
    result.quickActions = buildContactDisambiguationActions({
      app,
      alias: rawRecipient,
      candidates: result.candidates,
      pendingAction: action,
      text: text || undefined,
      filePath
    });
  }
  if (result.ok && matchedAlias && matchedAlias !== recipient) {
    result.text += '（已按联系人记忆将「' + matchedAlias + '」映射为「' + recipient + '」）';
  }
  return { ...result, resolvedRecipient: recipient, matchedAlias };
}
