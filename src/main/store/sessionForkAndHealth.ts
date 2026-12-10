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

export function forkAgentSession(
  source: AgentSession,
  opts?: {
    upToMessageId?: string;
    title?: string;
    checkpointId?: string;
  }
): AgentSession {
  const now = Date.now();
  let cutIndex = source.messages.length - 1;
  if (opts?.upToMessageId) {
    const found = source.messages.findIndex((m) => m.id === opts.upToMessageId);
    if (found >= 0) cutIndex = found;
  }

  const slicedMessages: ChatMessage[] = source.messages
    .slice(0, Math.max(0, cutIndex + 1))
    .map((m) => {
      const cloned: ChatMessage = JSON.parse(JSON.stringify(m));
      if (cloned.runStatus === 'running') cloned.runStatus = 'stopped';
      return cloned;
    });

  // Preserve compaction boundary only if the compacted message still exists in the forked slice
  const keepCompacted = Boolean(
    source.compactedThroughMessageId &&
      slicedMessages.some((m) => m.id === source.compactedThroughMessageId)
  );

  const forkTitle =
    opts?.title?.trim() ||
    `🌿 ${source.title.replace(/^🌿\s*/, '').slice(0, 22)} (分叉)`;

  return {
    id: `sess_${now}_${Math.random().toString(36).slice(2, 6)}`,
    title: forkTitle,
    workspaceDir: source.workspaceDir,
    currentCwd: source.currentCwd || source.workspaceDir,
    goal: source.goal,
    plan: source.plan ? JSON.parse(JSON.stringify(source.plan)) : undefined,
    rollingSummary: keepCompacted ? source.rollingSummary : undefined,
    compactedThroughMessageId: keepCompacted ? source.compactedThroughMessageId : undefined,
    tokenStats: source.tokenStats ? { ...source.tokenStats } : undefined,
    forkedFrom: {
      sessionId: source.id,
      messageId: opts?.upToMessageId || slicedMessages.at(-1)?.id,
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
