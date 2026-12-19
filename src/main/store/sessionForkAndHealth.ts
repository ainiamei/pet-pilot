import { randomUUID } from 'node:crypto';
import { editableMessage, type BranchKind } from '../../shared/conversationBranch';
import type { AgentSession, ChatMessage } from '../../shared/types';
import { estimateTokens } from '../agent/contextBudget';

export interface SessionContextHealth {
  activeTokens: number;
  maxTokens: number;
  usagePercent: number;
  level: 'healthy' | 'warning' | 'critical';
  activeMessageCount: number;
  compactedMessageCount: number;
  shouldCompact: boolean;
}

// Whitelist prior conversation facts. Old approvals, task IDs, scripts, reviews
// and receipts stay in their original session and cannot become live controls.
function inheritMessage(message: ChatMessage): ChatMessage {
  return {
    id: randomUUID(),
    inherited: true,
    role: message.role,
    content: message.content,
    createdAt: message.createdAt,
    originalPrompt: message.originalPrompt,
    inputContext: message.sourceContext
      ? { mode: message.executionMode ?? 'auto', generated: true }
      : message.inputContext && { ...message.inputContext },
    executionMode: message.executionMode,
    attachments: message.attachments?.slice(),
    attachmentDescription: message.attachmentDescription,
    artifacts: message.artifacts?.slice(),
    imagePrompt: message.imagePrompt,
    steeringNotes: message.steeringNotes?.map((note) => ({ ...note, id: randomUUID() })),
    runStatus: message.runStatus === 'running' ? 'stopped' : message.runStatus,
    failed: message.runStatus === 'running' || message.failed
  };
}

export function forkAgentSession(
  source: AgentSession,
  opts?: {
    upToMessageId?: string;
    title?: string;
    checkpointId?: string;
    kind?: BranchKind;
  }
): AgentSession {
  const now = Date.now();
  const target = opts?.upToMessageId;
  const index =
    target === undefined
      ? source.messages.length - 1
      : source.messages.findIndex((item) => item.id === target);
  const anchor = source.messages[index];
  if (
    (opts?.kind && !target) ||
    (target !== undefined &&
      (!anchor || !target || source.messages.some((item, i) => i !== index && item.id === target)))
  ) {
    throw new Error('原消息已变更，请重新选择分支位置。');
  }
  if (opts?.kind === 'edit' && !editableMessage(anchor)) throw new Error('这条消息无法编辑。');
  if (opts?.kind === 'reply' && (anchor.role !== 'assistant' || anchor.runStatus === 'running')) {
    throw new Error('请选择一条已结束的回复。');
  }
  const end = opts?.kind === 'edit' ? index : index + 1;
  const slicedMessages = source.messages.slice(0, end).map(inheritMessage);
  const boundary = source.messages.findIndex((item) => item.id === source.compactedThroughMessageId);
  // A late summary can include a user's subsequent focus instructions even
  // when its boundary is early. Rebuild from the prefix on the next turn.
  const compacted = !opts?.kind && end === source.messages.length ? slicedMessages[boundary] : undefined;
  const prompt = source.messages
    .slice(0, index + 1)
    .reverse()
    .find((item) => item.role === 'user');
  const goal = prompt?.inputContext
    ? prompt.inputContext.goal
    : end === source.messages.length
      ? source.goal
      : undefined;
  const title = source.title
    .replace(/^🌿\s*/, '')
    .replace(/ · 分支 \d+$/, '')
    .slice(0, 42);
  const forkTitle =
    opts?.title?.trim() || (title || '新聊天') + ' · 分支 ' + Math.max(1, Math.ceil((index + 1) / 2));

  return {
    id: `sess_${now}_${randomUUID()}`,
    title: forkTitle,
    customTitle: true,
    workspaceDir: source.workspaceDir,
    currentCwd: source.workspaceDir,
    goal,
    rollingSummary: compacted ? source.rollingSummary : undefined,
    compactedThroughMessageId: compacted?.id,
    forkedFrom: {
      sessionId: source.id,
      title: source.title,
      messageId: anchor?.id,
      kind: opts?.kind,
      checkpointId: opts?.checkpointId,
      forkedAt: now
    },
    createdAt: now,
    updatedAt: now,
    messages: slicedMessages,
    screenActions: [],
    terminalLogs: [],
    fileDiffs: []
  };
}

export function computeSessionContextHealth(
  session: AgentSession,
  opts?: { isLocalModel?: boolean; maxContextTokens?: number }
): SessionContextHealth {
  const maxTokens = opts?.maxContextTokens ?? (opts?.isLocalModel ? 8192 : 64000);
  const boundary = session.compactedThroughMessageId
    ? session.messages.findIndex((m) => m.id === session.compactedThroughMessageId)
    : -1;

  const compactedMessageCount = boundary >= 0 ? boundary + 1 : 0;
  const activeMessages = boundary >= 0 ? session.messages.slice(boundary + 1) : session.messages;

  let activeTokens = session.rollingSummary ? estimateTokens(session.rollingSummary) : 0;
  for (const m of activeMessages) {
    activeTokens += estimateTokens(m.content || '');
    if (m.attachmentDescription) activeTokens += estimateTokens(m.attachmentDescription);
    if (Array.isArray(m.toolCalls)) {
      for (const tc of m.toolCalls) {
        if (tc.result) activeTokens += Math.min(2000, estimateTokens(tc.result));
      }
    }
  }

  const usagePercent = Math.min(100, Math.round((activeTokens / Math.max(1, maxTokens)) * 100));
  const level: SessionContextHealth['level'] =
    usagePercent >= 82 ? 'critical' : usagePercent >= 60 ? 'warning' : 'healthy';

  return {
    activeTokens,
    maxTokens,
    usagePercent,
    level,
    activeMessageCount: activeMessages.length,
    compactedMessageCount,
    shouldCompact: usagePercent >= 75 && activeMessages.length >= 4
  };
}
