import type { AIModelConfig } from '../../shared/types';
import { runLifecycleHooks } from './lifecycleHooks';
import { compactOpenAIResponsesChain } from './openaiResponsesAdapter';

export interface CompactionOptions {
  focus?: string;
  keepRecentCount?: number;
  planSteps?: Array<{ title: string; status: string }>;
  extraNotes?: string[];
}

export interface CompactionResult {
  compacted: boolean;
  mode: 'none' | 'local' | 'server';
  messages: any[];
  nextResponseId?: string;
  beforeTokens: number;
  afterTokens: number;
  savedTokens: number;
  droppedMessages: number;
  summary: string;
}

function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
    else other++;
  }
  return Math.ceil(cjk * 1.4 + other / 3.8);
}

export function estimateMessageListTokens(messages: any[]): number {
  let total = 0;
  for (const m of messages || []) {
    if (!m) continue;
    total += 6;
    if (typeof m.content === 'string') {
      total += estimateTextTokens(m.content);
    } else if (m.content != null) {
      total += estimateTextTokens(JSON.stringify(m.content));
    }
    if (Array.isArray(m.tool_calls)) {
      total += estimateTextTokens(JSON.stringify(m.tool_calls));
    }
  }
  return total;
}

export function shouldAutoCompact(
  messages: any[],
  opts?: { maxContextTokens?: number; triggerRatio?: number; minNonSystemMessages?: number }
): { trigger: boolean; estimatedTokens: number; thresholdTokens: number } {
  const maxCtx = Math.max(500, opts?.maxContextTokens ?? 96_000);
  const ratio = opts?.triggerRatio ?? 0.78;
  const thresholdTokens = Math.floor(maxCtx * ratio);
  const minNonSys = opts?.minNonSystemMessages ?? 8;
  const nonSysCount = (messages || []).filter((m) => m && m.role !== 'system').length;
  const estimatedTokens = estimateMessageListTokens(messages);
  return {
    trigger: nonSysCount >= minNonSys && estimatedTokens >= thresholdTokens,
    estimatedTokens,
    thresholdTokens
  };
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p: any) => (typeof p?.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join(' ');
  }
  return '';
}

/**
 * Structurally compacts older conversation turns while preserving:
 * - Explicit user `/compact <focus>` retention directives
 * - Original user goals & constraints
 * - Files touched / patched / read across tool calls
 * - Observed errors/blockers (to prevent repeating dead ends)
 * - Clean tool_call / tool_result boundary alignment on the kept recent tail
 */
export function compactConversationHistory(
  messages: any[],
  opts: CompactionOptions = {}
): CompactionResult {
  const beforeTokens = estimateMessageListTokens(messages);
  const systemMsgs = (messages || []).filter((m) => m?.role === 'system');
  const body = (messages || []).filter((m) => m && m.role !== 'system');
  const keepRecent = Math.max(2, opts.keepRecentCount ?? 6);

  if (body.length <= keepRecent) {
    return {
      compacted: false,
      mode: 'none',
      messages,
      beforeTokens,
      afterTokens: beforeTokens,
      savedTokens: 0,
      droppedMessages: 0,
      summary: '当前历史消息较少，无需压缩。'
    };
  }

  // Ensure we don't orphan a trailing `tool` response from its preceding assistant `tool_calls`
  let splitIdx = body.length - keepRecent;
  while (splitIdx > 0 && body[splitIdx]?.role === 'tool') {
    splitIdx -= 1;
  }
  if (splitIdx <= 0) {
    return {
      compacted: false,
      mode: 'none',
      messages,
      beforeTokens,
      afterTokens: beforeTokens,
      savedTokens: 0,
      droppedMessages: 0,
      summary: '最近活跃工具链不可拆分，暂不压缩。'
    };
  }

  const older = body.slice(0, splitIdx);
  const recent = body.slice(splitIdx);

  const userGoals: string[] = [];
  const touchedFiles = new Set<string>();
  const toolCounts = new Map<string, number>();
  const observedErrors: string[] = [];

  for (const m of older) {
    const txt = extractText(m.content).trim();
    if (m.role === 'user' && txt && !/^\[(?:Intovo|PetPilot) 上下文压缩摘要/.test(txt)) {
      userGoals.push(txt.replace(/\s+/g, ' ').slice(0, 140));
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        const fn = String(tc?.function?.name || '');
        if (!fn) continue;
        toolCounts.set(fn, (toolCounts.get(fn) || 0) + 1);
        const argStr = String(tc?.function?.arguments || '');
        const fileMatches = argStr.matchAll(/"(?:path|file|filePath)"\s*:\s*"([^"]+)"/g);
        for (const fm of fileMatches) {
          if (fm[1]) touchedFiles.add(fm[1]);
        }
        const patchFiles = argStr.matchAll(/\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+([^\s\\"]+)/g);
        for (const pf of patchFiles) {
          if (pf[1]) touchedFiles.add(pf[1]);
        }
      }
    }
    if (m.role === 'tool' && /(?:error|failed|exception|拦截|失败|exit:\s*[1-9])/i.test(txt)) {
      observedErrors.push(txt.replace(/\s+/g, ' ').slice(0, 140));
    }
  }

  const digestLines: string[] = [
    `[Intovo 上下文压缩摘要｜已折叠较早 ${older.length} 条消息]`
  ];
  if (opts.focus?.trim()) {
    digestLines.push(`🎯 用户指定重点保留：${opts.focus.trim()}`);
  }
  if (userGoals.length > 0) {
    digestLines.push(`📌 历史用户诉求：\n${userGoals.slice(-5).map((g) => `  - ${g}`).join('\n')}`);
  }
  if (touchedFiles.size > 0) {
    digestLines.push(`📂 涉及文件（${touchedFiles.size}）：${[...touchedFiles].slice(0, 20).join(', ')}`);
  }
  if (toolCounts.size > 0) {
    const toolSummary = [...toolCounts.entries()].map(([k, v]) => `${k}×${v}`).join(', ');
    digestLines.push(`🔧 已执行工具统计：${toolSummary}`);
  }
  if (observedErrors.length > 0) {
    digestLines.push(`⚠️ 曾遇到的错误/阻碍：\n${observedErrors.slice(-4).map((e) => `  - ${e}`).join('\n')}`);
  }
  if (opts.planSteps?.length) {
    digestLines.push(
      `🧭 当前计划进度：\n${opts.planSteps.map((s) => `  - [${s.status}] ${s.title}`).join('\n')}`
    );
  }
  if (opts.extraNotes?.length) {
    digestLines.push(`🪝 Hook 附加保留上下文：\n${opts.extraNotes.join('\n')}`);
  }

  const digestMsg = { role: 'user', content: digestLines.join('\n') };
  const nextMessages = [...systemMsgs, digestMsg, ...recent];
  const afterTokens = estimateMessageListTokens(nextMessages);
  const savedTokens = Math.max(0, beforeTokens - afterTokens);

  return {
    compacted: true,
    mode: 'local',
    messages: nextMessages,
    beforeTokens,
    afterTokens,
    savedTokens,
    droppedMessages: older.length,
    summary: `🗜️ 已压缩 ${older.length} 条历史消息（~${beforeTokens.toLocaleString()} → ${afterTokens.toLocaleString()} tok，节省 ${savedTokens.toLocaleString()} tok）`
  };
}

/**
 * Mid-loop automatic compaction engine:
 * 1. Checks token threshold (`shouldAutoCompact`)
 * 2. Invokes `PreCompact` lifecycle hooks
 * 3. Tries OpenAI `/v1/responses/compact` when using stateful Responses API
 * 4. Falls back cleanly to structured local compaction preserving goals, files, errors & focus
 */
export async function autoCompactIfNeeded(opts: {
  messages: any[];
  workspaceDir: string;
  sessionId?: string;
  provider?: string;
  previousResponseId?: string;
  responsesCfg?: Pick<AIModelConfig, 'baseUrl' | 'apiKey' | 'mainModel' | 'workspaceId'>;
  maxContextTokens?: number;
  triggerRatio?: number;
  keepRecentCount?: number;
  focus?: string;
  force?: boolean;
  planSteps?: Array<{ title: string; status: string }>;
  readOnly?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<CompactionResult> {
  const check = shouldAutoCompact(opts.messages, {
    maxContextTokens: opts.maxContextTokens,
    triggerRatio: opts.triggerRatio
  });
  if (!opts.force && !check.trigger) {
    return {
      compacted: false,
      mode: 'none',
      messages: opts.messages,
      beforeTokens: check.estimatedTokens,
      afterTokens: check.estimatedTokens,
      savedTokens: 0,
      droppedMessages: 0,
      summary: '未达到自动压缩阈值。'
    };
  }

  const hookRes = opts.readOnly ? undefined : await runLifecycleHooks({
    event: 'PreCompact',
    sessionId: opts.sessionId,
    workspaceDir: opts.workspaceDir,
    cwd: opts.workspaceDir,
    prompt: opts.focus || 'auto-compaction'
  }).catch(() => undefined);

  if (hookRes?.blocked) {
    return {
      compacted: false,
      mode: 'none',
      messages: opts.messages,
      beforeTokens: check.estimatedTokens,
      afterTokens: check.estimatedTokens,
      savedTokens: 0,
      droppedMessages: 0,
      summary: `PreCompact Hook 阻止了压缩：${hookRes.blockReason || 'custom policy'}`
    };
  }

  if (
    opts.provider === 'openai_responses' &&
    opts.previousResponseId &&
    opts.responsesCfg &&
    !opts.focus
  ) {
    const serverRes = await compactOpenAIResponsesChain(
      opts.responsesCfg,
      opts.previousResponseId,
      opts.fetchImpl
    );
    if (serverRes.ok && serverRes.responseId) {
      return {
        compacted: true,
        mode: 'server',
        messages: opts.messages,
        nextResponseId: serverRes.responseId,
        beforeTokens: check.estimatedTokens,
        afterTokens: Math.floor(check.estimatedTokens * 0.35),
        savedTokens: Math.floor(check.estimatedTokens * 0.65),
        droppedMessages: 0,
        summary: `🗜️ 已通过 OpenAI /v1/responses/compact 完成服务端状态压缩 (${serverRes.responseId})`
      };
    }
  }

  return compactConversationHistory(opts.messages, {
    focus: opts.focus,
    keepRecentCount: opts.keepRecentCount,
    planSteps: opts.planSteps,
    extraNotes: hookRes?.additionalContext
  });
}
