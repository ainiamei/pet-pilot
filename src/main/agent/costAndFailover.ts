import type { AIModelConfig, ModelProfile, SessionTokenStats, TokenUsage } from '../../shared/types';
import { clearProviderFailure, markProviderUnavailable, providerUnavailable } from './modelAvailability';

export interface ModelPricingSpec {
  /** USD per 1M uncached input tokens */
  inputPer1M: number;
  /** USD per 1M output tokens */
  outputPer1M: number;
  /** USD per 1M cached-read input tokens (typically 10%~50% of inputPer1M) */
  cacheReadPer1M: number;
}

export interface FailoverCandidate {
  label: string;
  profileId?: string;
  config: AIModelConfig;
}

export interface SessionBudgetEvaluation {
  exceeded: boolean;
  warning: boolean;
  usedUsd: number;
  budgetUsd: number;
  ratio: number;
  summary: string;
}

const PRICING_TABLE: Array<{ match: RegExp; pricing: ModelPricingSpec }> = [
  // Anthropic Claude family
  { match: /claude-opus-4|claude-3-opus/i, pricing: { inputPer1M: 15.0, outputPer1M: 75.0, cacheReadPer1M: 1.5 } },
  { match: /claude-sonnet-4|claude-3[.-]7-sonnet|claude-3[.-]5-sonnet/i, pricing: { inputPer1M: 3.0, outputPer1M: 15.0, cacheReadPer1M: 0.3 } },
  { match: /claude-3[.-]5-haiku|claude-haiku/i, pricing: { inputPer1M: 0.8, outputPer1M: 4.0, cacheReadPer1M: 0.08 } },
  // OpenAI family
  { match: /\bgpt-5\b|gpt-5-codex|gpt-5-pro/i, pricing: { inputPer1M: 2.5, outputPer1M: 10.0, cacheReadPer1M: 0.25 } },
  { match: /gpt-5-mini|o4-mini|o3-mini/i, pricing: { inputPer1M: 0.5, outputPer1M: 2.0, cacheReadPer1M: 0.125 } },
  { match: /\bo3\b/i, pricing: { inputPer1M: 10.0, outputPer1M: 40.0, cacheReadPer1M: 2.5 } },
  { match: /gpt-4\.1-mini|gpt-4o-mini/i, pricing: { inputPer1M: 0.15, outputPer1M: 0.6, cacheReadPer1M: 0.075 } },
  { match: /gpt-4\.1|gpt-4o/i, pricing: { inputPer1M: 2.0, outputPer1M: 8.0, cacheReadPer1M: 0.5 } },
  // Google Gemini family
  { match: /gemini-2\.5-pro|gemini-3.*pro/i, pricing: { inputPer1M: 1.25, outputPer1M: 10.0, cacheReadPer1M: 0.3125 } },
  { match: /gemini-2\.5-flash-lite|gemini-2\.0-flash-lite/i, pricing: { inputPer1M: 0.075, outputPer1M: 0.3, cacheReadPer1M: 0.018 } },
  { match: /gemini-2\.5-flash|gemini-2\.0-flash|gemini-3.*flash/i, pricing: { inputPer1M: 0.3, outputPer1M: 2.5, cacheReadPer1M: 0.075 } },
  // DeepSeek / Qwen / Moonshot / Zhipu
  { match: /deepseek-reasoner|deepseek-r1/i, pricing: { inputPer1M: 0.55, outputPer1M: 2.19, cacheReadPer1M: 0.14 } },
  { match: /deepseek-chat|deepseek-v3/i, pricing: { inputPer1M: 0.27, outputPer1M: 1.1, cacheReadPer1M: 0.07 } },
  { match: /qwen.*max/i, pricing: { inputPer1M: 1.6, outputPer1M: 6.4, cacheReadPer1M: 0.4 } },
  { match: /qwen.*plus|qwen.*coder/i, pricing: { inputPer1M: 0.4, outputPer1M: 1.2, cacheReadPer1M: 0.1 } },
  { match: /qwen.*turbo|qwen.*flash/i, pricing: { inputPer1M: 0.05, outputPer1M: 0.2, cacheReadPer1M: 0.01 } }
];

const ZERO_PRICING: ModelPricingSpec = { inputPer1M: 0, outputPer1M: 0, cacheReadPer1M: 0 };
const DEFAULT_CLOUD_PRICING: ModelPricingSpec = { inputPer1M: 1.0, outputPer1M: 4.0, cacheReadPer1M: 0.25 };

export function lookupModelPricing(
  model: string | undefined,
  provider: string | undefined,
  isBundled = false
): ModelPricingSpec {
  if (isBundled || provider === 'ollama') return ZERO_PRICING;
  const m = (model || '').trim();
  if (!m) return DEFAULT_CLOUD_PRICING;
  if (/qwen3\.5-4b|llama-local|local-4b/i.test(m)) return ZERO_PRICING;
  for (const row of PRICING_TABLE) {
    if (row.match.test(m)) return row.pricing;
  }
  return DEFAULT_CLOUD_PRICING;
}

function roundUsd(val: number): number {
  return Math.round(Math.max(0, val) * 1_000_000) / 1_000_000;
}

export function estimateUsageCost(
  usage: Pick<TokenUsage, 'promptTokens' | 'completionTokens' | 'cachedTokens'>,
  model: string | undefined,
  provider: string | undefined,
  isBundled = false
): { costUsd: number; cacheSavedUsd: number } {
  const pricing = lookupModelPricing(model, provider, isBundled);
  if (pricing.inputPer1M === 0 && pricing.outputPer1M === 0) {
    return { costUsd: 0, cacheSavedUsd: 0 };
  }
  const prompt = Math.max(0, Number(usage.promptTokens) || 0);
  const completion = Math.max(0, Number(usage.completionTokens) || 0);
  const cached = Math.min(prompt, Math.max(0, Number(usage.cachedTokens) || 0));
  const uncachedPrompt = Math.max(0, prompt - cached);

  const costUsd =
    (uncachedPrompt * pricing.inputPer1M +
      cached * pricing.cacheReadPer1M +
      completion * pricing.outputPer1M) /
    1_000_000;

  const cacheSavedUsd =
    cached > 0
      ? (cached * Math.max(0, pricing.inputPer1M - pricing.cacheReadPer1M)) / 1_000_000
      : 0;

  return {
    costUsd: roundUsd(costUsd),
    cacheSavedUsd: roundUsd(cacheSavedUsd)
  };
}

export function enrichUsageWithCost(
  usage: TokenUsage,
  model: string | undefined,
  provider: string | undefined,
  isBundled = false,
  failoverFrom?: string
): TokenUsage {
  const { costUsd, cacheSavedUsd } = estimateUsageCost(usage, model, provider, isBundled);
  return {
    ...usage,
    ...(costUsd > 0 ? { costUsd } : {}),
    ...(cacheSavedUsd > 0 ? { cacheSavedUsd } : {}),
    ...(model ? { modelUsed: model } : {}),
    ...(failoverFrom ? { failoverFrom } : {})
  };
}

export function evaluateSessionBudget(
  stats: SessionTokenStats | TokenUsage | undefined,
  budgetUsd: number | undefined
): SessionBudgetEvaluation {
  const limit = Number(budgetUsd);
  const used = roundUsd(Number(stats?.costUsd) || 0);
  if (!Number.isFinite(limit) || limit <= 0) {
    return {
      exceeded: false,
      warning: false,
      usedUsd: used,
      budgetUsd: 0,
      ratio: 0,
      summary: used > 0 ? `已消耗 $${used.toFixed(4)}（未设上限）` : ''
    };
  }
  const ratio = used / limit;
  const exceeded = used >= limit;
  const warning = !exceeded && ratio >= 0.8;
  const summary = exceeded
    ? `⛔ 当前会话费用已达 $${used.toFixed(4)}，超出预算上限 $${limit.toFixed(2)}（${Math.round(ratio * 100)}%），已自动暂停模型调用。`
    : warning
      ? `⚠️ 当前会话费用已消耗 $${used.toFixed(4)} / $${limit.toFixed(2)}（${Math.round(ratio * 100)}%）。`
      : `💰 当前会话费用 $${used.toFixed(4)} / $${limit.toFixed(2)}（${Math.round(ratio * 100)}%）。`;
  return { exceeded, warning, usedUsd: used, budgetUsd: limit, ratio, summary };
}

export function isFailoverWorthyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as {
    name?: string;
    message?: string;
    status?: number;
    transportFailure?: boolean;
    quotaExhausted?: boolean;
    streamInterrupted?: boolean;
  };
  if (err.name === 'AbortError') return false;
  const status = Number(err.status || 0);
  if ([429, 500, 502, 503, 504, 529].includes(status)) return true;
  if (err.quotaExhausted || err.transportFailure || err.streamInterrupted) return true;
  const msg = String(err.message || '');
  if (/(HTTP\s*(429|500|502|503|504|529)|rate.?limit|overloaded|temporarily unavailable|ECONNRESET|ETIMEDOUT|fetch failed)/i.test(msg)) {
    return true;
  }
  return false;
}

function configFingerprint(cfg: AIModelConfig): string {
  return `${cfg.provider}|${(cfg.baseUrl || '').trim().replace(/\/+$/, '')}|${(cfg.mainModel || '').trim()}`;
}

export function profileToModelConfig(baseCfg: AIModelConfig, profile: ModelProfile): AIModelConfig {
  return {
    ...baseCfg,
    modelMode: 'configured',
    provider: profile.provider,
    baseUrl: profile.baseUrl,
    apiKey: profile.apiKey,
    mainModel: profile.mainModel,
    coderModel: profile.coderModel || profile.mainModel,
    visionModel: profile.visionModel || baseCfg.visionModel,
    reasoningEffort: profile.reasoningEffort || baseCfg.reasoningEffort
  };
}

/**
 * Builds an ordered failover candidate chain:
 * 1. The active primary config
 * 2. Explicitly listed `failoverProfileIds` in order
 * 3. Any remaining profiles that declare `failoverPriority` (ascending)
 */
export function buildFailoverCandidates(
  primaryCfg: AIModelConfig,
  profiles: ModelProfile[] = [],
  explicitFailoverIds?: string[]
): FailoverCandidate[] {
  const seen = new Set<string>();
  const out: FailoverCandidate[] = [];

  const pushCandidate = (label: string, config: AIModelConfig, profileId?: string) => {
    const fp = configFingerprint(config);
    if (seen.has(fp)) return;
    // Skip cloud profiles with missing API key unless Ollama/local
    if (config.provider !== 'ollama' && !config.apiKey?.trim()) return;
    seen.add(fp);
    out.push({ label, profileId, config });
  };

  // Always include primary even if apiKey empty (caller handles bundled fallback)
  seen.add(configFingerprint(primaryCfg));
  out.push({
    label: primaryCfg.mainModel || primaryCfg.provider,
    config: primaryCfg
  });

  const byId = new Map(profiles.map((p) => [p.id, p]));
  const ids = explicitFailoverIds ?? primaryCfg.failoverProfileIds ?? [];
  for (const id of ids) {
    const p = byId.get(id);
    if (p) pushCandidate(p.name || p.mainModel, profileToModelConfig(primaryCfg, p), p.id);
  }

  const prioritized = profiles
    .filter((p) => typeof p.failoverPriority === 'number' && Number.isFinite(p.failoverPriority))
    .sort((a, b) => (a.failoverPriority ?? 999) - (b.failoverPriority ?? 999));
  for (const p of prioritized) {
    pushCandidate(p.name || p.mainModel, profileToModelConfig(primaryCfg, p), p.id);
  }

  return out;
}

export async function executeWithProfileFailover<T>(
  candidates: FailoverCandidate[],
  attempt: (candidate: FailoverCandidate, index: number) => Promise<T>,
  opts?: {
    signal?: AbortSignal;
    hasAcceptedOutput?: () => boolean;
    onFailover?: (from: FailoverCandidate, to: FailoverCandidate, error: unknown) => void;
    checkCircuitBreaker?: boolean;
  }
): Promise<{ result: T; candidate: FailoverCandidate; failoverFrom?: string }> {
  const useBreaker = opts?.checkCircuitBreaker !== false;
  let lastError: unknown;
  let failedPrimaryLabel: string | undefined;

  // If all candidates are currently tripped in circuit breaker, still try the first one.
  const activeCandidates = useBreaker
    ? candidates.filter((c, idx) => idx === 0 || !providerUnavailable(c.config))
    : candidates;
  const runnable = activeCandidates.length > 0 ? activeCandidates : candidates.slice(0, 1);

  for (let i = 0; i < runnable.length; i++) {
    const cand = runnable[i];
    if (useBreaker && i === 0 && runnable.length > 1 && providerUnavailable(cand.config)) {
      failedPrimaryLabel = cand.label;
      continue;
    }
    try {
      const result = await attempt(cand, i);
      clearProviderFailure(cand.config);
      return {
        result,
        candidate: cand,
        failoverFrom: failedPrimaryLabel && failedPrimaryLabel !== cand.label ? failedPrimaryLabel : undefined
      };
    } catch (error) {
      lastError = error;
      if (opts?.signal?.aborted || opts?.hasAcceptedOutput?.()) {
        throw error;
      }
      if (!isFailoverWorthyError(error)) {
        throw error;
      }
      markProviderUnavailable(cand.config, error);
      if (!failedPrimaryLabel) failedPrimaryLabel = cand.label;
      const next = runnable[i + 1];
      if (next) {
        opts?.onFailover?.(cand, next, error);
        continue;
      }
      throw error;
    }
  }

  throw lastError ?? new Error('No available model failover candidate');
}
