import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgentSession } from '../../shared/types';
import { compactConversationHistory } from './autoCompactionEngine';
import { renderInteractiveHtmlReplay } from './htmlSessionReplay';

export interface ExportSessionHtmlResult {
  ok: boolean;
  filePath?: string;
  sizeBytes?: number;
  error?: string;
}

export interface FocusedCompactResult {
  ok: boolean;
  compacted: boolean;
  summary: string;
  savedTokens: number;
  droppedMessages: number;
  focus?: string;
  error?: string;
}

/**
 * Exports a desktop AgentSession to a standalone, zero-dependency interactive HTML replay file.
 */
export function exportSessionToInteractiveHtml(
  session: AgentSession,
  opts?: { outputDir?: string; fileName?: string }
): ExportSessionHtmlResult {
  if (!session) {
    return { ok: false, error: '未找到可导出的会话。' };
  }
  const replayMessages = (session.messages || []).map((m) => ({
    role: m.role,
    content: m.content,
    thinkingBlocks: m.thinkingBlocks,
    tool_calls: Array.isArray(m.toolCalls)
      ? m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.args ?? {}, null, 2)
          }
        }))
      : undefined
  }));

  const html = renderInteractiveHtmlReplay({
    id: session.id,
    title: session.title || 'Intovo Session Replay',
    cwd: session.currentCwd || session.workspaceDir,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messages: replayMessages,
    usage: session.tokenStats
  });

  const targetDir = opts?.outputDir || session.currentCwd || session.workspaceDir || os.tmpdir();
  fs.mkdirSync(targetDir, { recursive: true });
  const safeId = String(session.id || 'session').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'session';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const fileName = opts?.fileName || `petpilot-replay-${safeId}-${stamp}.html`;
  const filePath = path.join(targetDir, fileName);
  fs.writeFileSync(filePath, html, 'utf-8');
  return {
    ok: true,
    filePath,
    sizeBytes: Buffer.byteLength(html, 'utf-8')
  };
}

/**
 * Performs deterministic, instant focused compaction (`/compact <focus>`) on a desktop
 * AgentSession without erasing visible chat history, updating `rollingSummary` and
 * `compactedThroughMessageId` so subsequent LLM turns receive the focused digest.
 */
export function compactDesktopSessionWithFocus(
  session: AgentSession,
  focus?: string,
  keepRecentCount = 4
): FocusedCompactResult {
  if (!session) {
    return { ok: false, compacted: false, summary: '', savedTokens: 0, droppedMessages: 0, error: '未找到会话。' };
  }
  const allMsgs = Array.isArray(session.messages) ? session.messages : [];
  if (allMsgs.length <= keepRecentCount) {
    return {
      ok: true,
      compacted: false,
      summary: '当前历史消息较少，无需压缩。',
      savedTokens: 0,
      droppedMessages: 0,
      focus: focus?.trim() || undefined
    };
  }

  const boundaryIdx = session.compactedThroughMessageId
    ? allMsgs.findIndex((m) => m.id === session.compactedThroughMessageId)
    : -1;
  const activeMsgs = (boundaryIdx >= 0 ? allMsgs.slice(boundaryIdx + 1) : allMsgs).filter(m => !m.localOnly);
  if (activeMsgs.length <= keepRecentCount) {
    // Still allow updating focus directive into existing rollingSummary if focus was explicitly given
    const cleanFocus = focus?.trim();
    if (cleanFocus) {
      const prefix = `🎯 用户定向保留重点：${cleanFocus}`;
      session.rollingSummary = session.rollingSummary
        ? `${prefix}\n\n${session.rollingSummary}`
        : prefix;
      session.updatedAt = Date.now();
      return {
        ok: true,
        compacted: true,
        summary: session.rollingSummary,
        savedTokens: 0,
        droppedMessages: 0,
        focus: cleanFocus
      };
    }
    return {
      ok: true,
      compacted: false,
      summary: '当前活跃上下文已足够精简，无需再次压缩。',
      savedTokens: 0,
      droppedMessages: 0
    };
  }

  const apiLikeMessages = activeMsgs.map((m) => ({
    role: m.role,
    content: m.content
  }));
  const cleanFocus = focus?.trim() || undefined;
  const res = compactConversationHistory(apiLikeMessages, {
    focus: cleanFocus,
    keepRecentCount,
    extraNotes: session.rollingSummary ? [`既有摘要：${session.rollingSummary.slice(0, 600)}`] : undefined
  });

  if (!res.compacted) {
    return {
      ok: true,
      compacted: false,
      summary: res.summary,
      savedTokens: 0,
      droppedMessages: 0,
      focus: cleanFocus
    };
  }

  const compactedCount = Math.max(1, res.droppedMessages);
  const boundaryMsg = activeMsgs[Math.min(compactedCount - 1, activeMsgs.length - 1)];
  if (boundaryMsg) {
    session.compactedThroughMessageId = boundaryMsg.id;
  }
  const digestMsg = res.messages.find((m) => m && m.role !== 'system' && typeof m.content === 'string');
  session.rollingSummary = digestMsg?.content || res.summary;
  session.tokenStats = {
    promptTokens: session.tokenStats?.promptTokens ?? 0,
    completionTokens: session.tokenStats?.completionTokens ?? 0,
    totalTokens: session.tokenStats?.totalTokens ?? 0,
    ...session.tokenStats,
    compactedCount: (session.tokenStats?.compactedCount ?? 0) + 1
  };
  session.updatedAt = Date.now();

  return {
    ok: true,
    compacted: true,
    summary: res.summary,
    savedTokens: res.savedTokens,
    droppedMessages: res.droppedMessages,
    focus: cleanFocus
  };
}
