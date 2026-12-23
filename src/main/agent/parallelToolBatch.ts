import type { ReasoningEffort } from '../../shared/types';

const ALWAYS_PARALLEL_READONLY_TOOLS = new Set([
  'read_file',
  'find_files',
  'grep_search',
  'code_symbols',
  'code_diagnostics',
  'lsp_query',
  'load_skill',
  'knowledge_base_search',
  'web_search_and_read',
  'web_search',
  'fetch_url'
]);

const READONLY_GIT_ACTIONS = new Set([
  'status',
  'diff',
  'log',
  'blame',
  'branches',
  'checkpoint_list'
]);

const READONLY_CLIPBOARD_ACTIONS = new Set(['list', 'search']);

/**
 * Determines whether a tool call is strictly read-only and stateless enough
 * to execute concurrently alongside other read-only calls in the same turn.
 */
export function isSafeParallelReadOnlyTool(name: string, args: Record<string, unknown> = {}): boolean {
  if (ALWAYS_PARALLEL_READONLY_TOOLS.has(name)) return true;
  if (name === 'git_ops') {
    const action = String(args.action || 'status');
    return READONLY_GIT_ACTIONS.has(action);
  }
  if (name === 'clipboard_history') {
    const action = String(args.action || 'list');
    return READONLY_CLIPBOARD_ACTIONS.has(action);
  }
  if (name === 'verify_project' && String(args.action || '') === 'review_diff') {
    return true;
  }
  return false;
}

export interface ToolBatch<T> {
  parallel: boolean;
  items: T[];
}

/**
 * Partitions a list of tool calls into ordered execution batches:
 * consecutive read-only calls (length >= 2) run in parallel;
 * mutating/stateful calls form strict sequential barriers.
 */
export function partitionToolCallBatches<T>(
  calls: T[],
  isParallelFn: (item: T) => boolean
): ToolBatch<T>[] {
  const batches: ToolBatch<T>[] = [];
  let buffer: T[] = [];

  const flushBuffer = () => {
    if (buffer.length === 0) return;
    batches.push({ parallel: buffer.length >= 2, items: buffer });
    buffer = [];
  };

  for (const call of calls) {
    if (isParallelFn(call)) {
      buffer.push(call);
    } else {
      flushBuffer();
      batches.push({ parallel: false, items: [call] });
    }
  }
  flushBuffer();
  return batches;
}

/**
 * Executes partitioned tool batches with bounded concurrency while preserving exact original ordering.
 */
export async function runToolBatchesInOrder<T, R>(
  calls: T[],
  isParallelFn: (item: T) => boolean,
  executeOne: (item: T, index: number) => Promise<R>,
  maxConcurrency = 6
): Promise<R[]> {
  const results = new Array<R>(calls.length);
  const indexed = calls.map((item, index) => ({ item, index }));
  const batches = partitionToolCallBatches(indexed, (entry) => isParallelFn(entry.item));

  for (const batch of batches) {
    if (!batch.parallel) {
      for (const entry of batch.items) {
        results[entry.index] = await executeOne(entry.item, entry.index);
      }
      continue;
    }

    const limit = Math.max(1, maxConcurrency);
    for (let i = 0; i < batch.items.length; i += limit) {
      const slice = batch.items.slice(i, i + limit);
      const out = await Promise.all(slice.map((entry) => executeOne(entry.item, entry.index)));
      slice.forEach((entry, k) => {
        results[entry.index] = out[k];
      });
    }
  }

  return results;
}

/**
 * Extracts cached prompt token counts across OpenAI, DeepSeek, Anthropic/OpenRouter, and llama.cpp formats.
 */
export function extractCachedTokensFromUsage(usageObj: unknown): number {
  if (!usageObj || typeof usageObj !== 'object') return 0;
  const u = usageObj as Record<string, any>;
  const candidates = [
    u.prompt_tokens_details?.cached_tokens,
    u.prompt_cache_hit_tokens,
    u.cache_read_input_tokens,
    u.cached_tokens
  ];
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c) && c > 0) return Math.round(c);
  }
  return 0;
}

export interface ComputedReasoningParams {
  cloudReasoningEffort?: 'low' | 'medium' | 'high';
  cloudDisableThinking?: boolean;
  localEnableThinking?: boolean;
  localMaxTokens?: number;
}

export function computeReasoningParams(
  effort: ReasoningEffort | undefined,
  opts: {
    bundled: boolean;
    localFastMode?: boolean;
    hasTools: boolean;
    fastReply?: boolean;
    deliberate?: boolean;
  }
): ComputedReasoningParams {
  if (opts.bundled) {
    if (effort === 'low') {
      return { localEnableThinking: false, localMaxTokens: opts.fastReply ? 384 : 768 };
    }
    if (effort === 'high') {
      return { localEnableThinking: true, localMaxTokens: 3072 };
    }
    if (effort === 'medium') {
      return { localEnableThinking: !opts.fastReply, localMaxTokens: opts.deliberate ? 2048 : 1536 };
    }
    return {
      localEnableThinking: !opts.localFastMode && (opts.deliberate === true || (!opts.hasTools && opts.fastReply !== true)),
      localMaxTokens: opts.deliberate ? 2048 : opts.fastReply ? 384 : undefined
    };
  }

  if (opts.fastReply === true && opts.deliberate !== true && effort !== 'high') {
    return { cloudReasoningEffort: 'low', cloudDisableThinking: true };
  }
  if (effort === 'low' || effort === 'medium' || effort === 'high') {
    return { cloudReasoningEffort: effort };
  }
  return {};
}
