import type { TokenUsage } from '../../shared/types';
import { applyMicroCompactionToMessages } from './editDiagnosticsAndCompaction';

export const DEFAULT_MAX_RETAINED_SCREENSHOTS = 2;

/**
 * Accumulates prompt/completion/cached token counters, USD cost, cache savings,
 * and failover metadata across rounds within a turn or session.
 */
export function accumulateTokenUsage<T extends TokenUsage>(
  previous: T | undefined,
  next: TokenUsage
): T {
  const cachedTokens = (previous?.cachedTokens ?? 0) + (next.cachedTokens ?? 0);
  const costUsd = Math.round(((previous?.costUsd ?? 0) + (next.costUsd ?? 0)) * 1_000_000) / 1_000_000;
  const cacheSavedUsd =
    Math.round(((previous?.cacheSavedUsd ?? 0) + (next.cacheSavedUsd ?? 0)) * 1_000_000) / 1_000_000;
  return {
    ...previous,
    promptTokens: (previous?.promptTokens ?? 0) + next.promptTokens,
    completionTokens: (previous?.completionTokens ?? 0) + next.completionTokens,
    totalTokens: (previous?.totalTokens ?? 0) + next.totalTokens,
    ...(cachedTokens > 0 ? { cachedTokens } : {}),
    ...(costUsd > 0 ? { costUsd } : {}),
    ...(cacheSavedUsd > 0 ? { cacheSavedUsd } : {}),
    ...(next.modelUsed ? { modelUsed: next.modelUsed } : {}),
    ...(next.failoverFrom ? { failoverFrom: next.failoverFrom } : {}),
    estimated: Boolean(previous?.estimated || next.estimated)
  } as T;
}

/**
 * Conservative token estimator for mixed CJK + English + JSON chat messages.
 * CJK characters typically map ~1–1.5 tokens/char; using chars / 1.8 avoids underestimating
 * Chinese contexts sent to fixed-window local llama-server (8K / 16K).
 */
export function estimateMessageTokens(msg: Record<string, any>): number {
  let chars = 12;
  if (typeof msg?.content === 'string') {
    chars += msg.content.length;
  } else if (Array.isArray(msg?.content)) {
    for (const part of msg.content) {
      if (part?.type === 'text' && typeof part.text === 'string') chars += part.text.length;
      else if (part?.type === 'image_url') chars += 1800; // ~1000 tokens per image
    }
  }
  if (Array.isArray(msg?.tool_calls)) {
    for (const tc of msg.tool_calls) {
      chars += String(tc?.function?.name || '').length + String(tc?.function?.arguments || '').length + 24;
    }
  }
  return Math.ceil(chars / 1.8);
}

export function estimateConversationTokens(messages: Record<string, any>[]): number {
  let total = 0;
  for (const m of messages) total += estimateMessageTokens(m);
  return total;
}

/**
 * Trims a chat message array so its estimated token count stays strictly within `maxTokenBudget`,
 * preserving system prompt + newest user turn & valid assistant(tool_calls)/tool pairs.
 */
export function trimMessagesToTokenBudget(
  messages: Record<string, any>[],
  maxTokenBudget: number
): Record<string, any>[] {
  const budget = Math.max(1200, Math.floor(maxTokenBudget));
  if (estimateConversationTokens(messages) <= budget) return messages;

  const hasLeadingSystem = messages[0]?.role === 'system';
  const systemMsg = hasLeadingSystem ? messages[0] : null;
  let body = (hasLeadingSystem ? messages.slice(1) : [...messages]).map((m) => ({ ...m }));

  // Pass 1: Compact older tool results aggressively (keep the last 2 tool messages fuller)
  const toolIndices: number[] = [];
  body.forEach((m, idx) => {
    if (m.role === 'tool') toolIndices.push(idx);
  });
  const keepFullToolSet = new Set(toolIndices.slice(-2));
  for (const idx of toolIndices) {
    if (keepFullToolSet.has(idx)) continue;
    const txt = typeof body[idx].content === 'string' ? body[idx].content : '';
    if (txt.length > 260) {
      body[idx] = {
        ...body[idx],
        content: `${txt.slice(0, 220)}\n... [历史工具输出已按上下文预算压缩，原长 ${txt.length} 字符]`
      };
    }
  }

  const measureAll = () =>
    (systemMsg ? estimateMessageTokens(systemMsg) : 0) + estimateConversationTokens(body);

  // Pass 2: Drop oldest completed turns (grouped so assistant tool_calls + tool responses stay paired)
  let dropped = 0;
  while (measureAll() > budget && body.length > 2) {
    // Find the start of the second user turn if available, or drop one valid atomic unit from index 0
    let dropCount = 1;
    if (body[0]?.role === 'user') {
      // Drop user + any following assistant/tool turns before the next user message (if another user exists)
      const nextUserIdx = body.findIndex((m, idx) => idx > 0 && m.role === 'user');
      if (nextUserIdx > 0 && body.length - nextUserIdx >= 1) {
        dropCount = nextUserIdx;
      }
    } else if (body[0]?.role === 'assistant' && Array.isArray(body[0].tool_calls) && body[0].tool_calls.length > 0) {
      while (dropCount < body.length && body[dropCount]?.role === 'tool') {
        dropCount++;
      }
    }
    if (dropCount >= body.length) break;
    body = body.slice(dropCount);
    dropped += dropCount;
  }

  // Ensure we don't start body with an orphaned 'tool' message
  while (body.length > 1 && body[0]?.role === 'tool') {
    body = body.slice(1);
    dropped++;
  }

  // Pass 3: If STILL over budget (e.g. a single huge web page or tool output in the current turn),
  // cap oversized non-system message bodies proportionally so llama-server NEVER throws HTTP 400!
  if (measureAll() > budget) {
    const sysTok = systemMsg ? estimateMessageTokens(systemMsg) : 0;
    const availChars = Math.max(1200, Math.floor((budget - sysTok) * 1.6));
    const perMsgCap = Math.max(400, Math.floor(availChars / Math.max(1, body.length)));
    body = body.map((m) => {
      if (typeof m.content === 'string' && m.content.length > perMsgCap) {
        const head = Math.floor(perMsgCap * 0.7);
        const tail = Math.max(80, perMsgCap - head - 40);
        return {
          ...m,
          content: `${m.content.slice(0, head)}\n...[已按窗口上限截断 ${m.content.length - head - tail} 字]...\n${m.content.slice(-tail)}`
        };
      }
      return m;
    });
  }

  const out: Record<string, any>[] = [];
  if (systemMsg) out.push(systemMsg);
  if (dropped > 0) {
    out.push({
      role: 'user',
      content: `[提示：更早的 ${dropped} 条历史消息已按模型上下文窗口自动折叠，请基于当前最新请求与最近工具结果作答。]`
    });
  }
  out.push(...body);
  return out;
}

/**
 * Applies sliding visual screenshot retention + time-decayed tool output micro-compaction
 * + optional hard token budget guard before sending messages to the model provider.
 */
export function buildWindowedMessages(
  rawMessages: Record<string, any>[],
  opts: {
    includeVisual: boolean;
    maxRetainedScreenshots?: number;
    adaptiveToolWindow?: boolean;
    maxTokenBudget?: number;
  }
): Record<string, any>[] {
  const maxFrames = opts.maxRetainedScreenshots ?? DEFAULT_MAX_RETAINED_SCREENSHOTS;
  let seenVisualFrames = 0;
  const visualWindowed = new Array(rawMessages.length);

  for (let i = rawMessages.length - 1; i >= 0; i--) {
    const msg = rawMessages[i];
    if (msg._isVisualObservation) {
      seenVisualFrames += 1;
      if (opts.includeVisual && seenVisualFrames <= maxFrames) {
        const { _isVisualObservation, _stepRound, ...cleanMsg } = msg;
        visualWindowed[i] = cleanMsg;
      } else {
        visualWindowed[i] = {
          role: 'user',
          content: `[第 ${msg._stepRound || '?'} 步历史截图已按滑动窗口自动折叠]`
        };
      }
    } else {
      visualWindowed[i] = msg;
    }
  }

  const compacted =
    opts.adaptiveToolWindow === false
      ? visualWindowed
      : applyMicroCompactionToMessages(visualWindowed, {
          keepRecentToolCount: 4,
          minCompactChars: 1400,
          keepHeadChars: 340,
          keepTailChars: 300
        }).messages;

  if (typeof opts.maxTokenBudget === 'number' && opts.maxTokenBudget > 0) {
    return trimMessagesToTokenBudget(compacted, opts.maxTokenBudget);
  }
  return compacted;
}
