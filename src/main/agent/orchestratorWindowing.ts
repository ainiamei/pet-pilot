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
 * Applies sliding visual screenshot retention + time-decayed tool output micro-compaction
 * before sending the message list to the model provider.
 */
export function buildWindowedMessages(
  rawMessages: Record<string, any>[],
  opts: {
    includeVisual: boolean;
    maxRetainedScreenshots?: number;
    adaptiveToolWindow?: boolean;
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

  if (opts.adaptiveToolWindow === false) return visualWindowed;
  return applyMicroCompactionToMessages(visualWindowed, {
    keepRecentToolCount: 4,
    minCompactChars: 1400,
    keepHeadChars: 340,
    keepTailChars: 300
  }).messages;
}
