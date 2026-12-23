import type { WeChatTarget } from '../../shared/imDispatch';
import type { AgentSession, MemoryItem, TaskCheckpoint } from '../../shared/types';
import { resolveContactAlias } from './contactAlias';
import type { WeChatMessage } from './weChatMessage';

export function priorWeChatCall(session: AgentSession, checkpoint: TaskCheckpoint) {
  const reply = session.messages.find((message) => message.id === checkpoint.assistantMessageId);
  if (
    !reply ||
    reply.inherited ||
    reply.role !== 'assistant' ||
    reply.toolCalls?.length !== 1 ||
    (reply.taskOriginId && reply.taskOriginId !== checkpoint.userMessageId)
  )
    return;
  const call = reply.toolCalls[0];
  if (call.name === 'wechat_send' && call.status === 'error') return call;
}

/** Older releases saved the resolved contact on the failed tool call only.
 * Recover those arguments before considering the current address book. */
export function previousWeChatTarget(
  session: AgentSession,
  checkpoint: TaskCheckpoint,
  original: WeChatMessage | undefined
): WeChatTarget | undefined {
  if (checkpoint.weChatTarget) return checkpoint.weChatTarget;
  if (
    !original ||
    checkpoint.actionAttempted ||
    checkpoint.weChatDraft ||
    checkpoint.weChatDispatch ||
    checkpoint.imDispatches?.length ||
    checkpoint.desktopPermission
  )
    return;
  const args = priorWeChatCall(session, checkpoint)?.args;
  if (
    typeof args?.recipient !== 'string' ||
    !args.recipient.trim() ||
    typeof args.text !== 'string' ||
    !args.text.trim()
  )
    return;
  return { alias: original.recipient, recipient: args.recipient, text: args.text };
}

export function matchesWeChatTarget(
  target: WeChatTarget | undefined,
  parsed: WeChatMessage | undefined,
  memories: MemoryItem[] | undefined
) {
  return Boolean(
    target &&
    parsed &&
    parsed.recipient === target.alias &&
    parsed.text === target.text &&
    resolveContactAlias(memories, 'wechat', parsed.recipient).resolvedRecipient === target.recipient
  );
}
