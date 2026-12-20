import type { AgentSession, ChatMessage, ExecutionMode } from './types';
import { isHistorySession, isSessionId } from './sessionHistory';

export type BranchKind = 'edit' | 'reply';

export interface ForkRequest {
  sessionId: string;
  upToMessageId?: string;
  title?: string;
  saveGitCheckpoint?: boolean;
  kind?: BranchKind;
}

function isObject(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw && typeof raw === 'object' && !Array.isArray(raw));
}

export function parseForkRequest(raw: unknown): ForkRequest {
  if (!isObject(raw)) throw new Error('无法识别分支请求。');
  const { sessionId, upToMessageId, title, saveGitCheckpoint, kind } = raw;
  if (
    !isSessionId(sessionId) ||
    (kind !== undefined && kind !== 'edit' && kind !== 'reply') ||
    (upToMessageId !== undefined &&
      (typeof upToMessageId !== 'string' || !upToMessageId.trim() || upToMessageId.length > 256)) ||
    (kind !== undefined && !upToMessageId) ||
    (title !== undefined &&
      (typeof title !== 'string' || title.length > 80 || /[\u0000-\u001f\u007f]/.test(title))) ||
    (saveGitCheckpoint !== undefined && typeof saveGitCheckpoint !== 'boolean') ||
    (kind && saveGitCheckpoint)
  )
    throw new Error('分支位置或选项无效。');
  return { sessionId, upToMessageId, title, saveGitCheckpoint, kind };
}

export function visiblePrompt(message: ChatMessage): string {
  return message.originalPrompt ?? message.content;
}

export function editableMessage(message: ChatMessage) {
  if (
    message.role !== 'user' ||
    message.sourceContext ||
    message.sourceQuotes?.length ||
    message.inputContext?.generated
  )
    return false;
  const mode = message.inputContext?.mode ?? message.executionMode;
  // Isolated jobs need their own destination, and legacy expanded commands
  // don't reliably identify which parts were typed by the user.
  if (mode === 'deep_research' || mode === 'background') return false;
  return (
    message.originalPrompt !== undefined ||
    !/^(?:<referenced_context>|\[\/[^\]]+\]\s|继续原任务，先核对当前状态。$)/u.test(message.content)
  );
}

export function branchDraft(message: ChatMessage) {
  const mode: ExecutionMode = message.inputContext?.mode ?? message.executionMode ?? 'auto';
  return {
    prompt: visiblePrompt(message),
    mode,
    skillId: message.inputContext?.skillId,
    attachments: [...(message.attachments ?? [])],
    images: [],
    error: ''
  };
}

/** A late, stale or wrong-origin result must never replace the current draft. */
export function isBranchOf(value: unknown, request: ForkRequest): value is AgentSession {
  return (
    isHistorySession(value) &&
    value.id !== request.sessionId &&
    value.forkedFrom?.sessionId === request.sessionId &&
    (request.upToMessageId === undefined || value.forkedFrom.messageId === request.upToMessageId) &&
    (request.kind === undefined || value.forkedFrom.kind === request.kind)
  );
}
