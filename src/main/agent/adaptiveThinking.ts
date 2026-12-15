export interface ThinkingBlock {
  type: 'thinking' | 'redacted_thinking';
  thinking?: string;
  signature?: string;
  data?: string;
  provider?: 'anthropic' | 'openai' | 'gemini';
}

export interface AdaptiveThinkingDecision {
  effort: 'low' | 'medium' | 'high';
  budgetTokens: number;
  triggerKeyword?: string;
  upgraded: boolean;
}

const HIGH_THINK_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\bultrathink\b/i, label: 'ultrathink' },
  { re: /\bmegathink\b/i, label: 'megathink' },
  { re: /\bthink\s+hard(?:er)?\b/i, label: 'think harder' },
  { re: /深度思考|彻底分析|架构重构|根因排查|并发死锁|安全审计/u, label: '深度推理触发词' }
];

const MEDIUM_THINK_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\b(?:think|debug|refactor|architect)\b/i, label: 'think/debug' },
  { re: /仔细分析|对比方案|排查|重构|设计方案/u, label: '分析/排错触发词' }
];

const EFFORT_RANK: Record<'low' | 'medium' | 'high', number> = {
  low: 1,
  medium: 2,
  high: 3
};

/**
 * Claude Code-style Adaptive Thinking effort resolver:
 * Upgrades reasoning effort when prompt contains explicit deep-thinking triggers
 * (e.g. `ultrathink`, `深度思考`, `架构重构`) while respecting user floor settings.
 */
export function detectAdaptiveThinkingEffort(
  prompt: string,
  baseEffort?: 'low' | 'medium' | 'high'
): AdaptiveThinkingDecision {
  const text = String(prompt || '').trim();
  const base: 'low' | 'medium' | 'high' = baseEffort || 'low';

  for (const p of HIGH_THINK_PATTERNS) {
    if (p.re.test(text)) {
      return {
        effort: 'high',
        budgetTokens: 8192,
        triggerKeyword: p.label,
        upgraded: EFFORT_RANK.high > EFFORT_RANK[base]
      };
    }
  }

  for (const p of MEDIUM_THINK_PATTERNS) {
    if (p.re.test(text)) {
      const target: 'low' | 'medium' | 'high' = EFFORT_RANK[base] >= EFFORT_RANK.medium ? base : 'medium';
      return {
        effort: target,
        budgetTokens: target === 'high' ? 8192 : 3072,
        triggerKeyword: p.label,
        upgraded: EFFORT_RANK[target] > EFFORT_RANK[base]
      };
    }
  }

  return {
    effort: base,
    budgetTokens: base === 'high' ? 6144 : base === 'medium' ? 2048 : 0,
    upgraded: false
  };
}

/**
 * Normalizes thinking/reasoning blocks from Anthropic `/v1/messages`,
 * OpenAI `/v1/responses`, and Google Gemini payloads into a unified ThinkingBlock[].
 */
export function extractThinkingBlocksFromPayload(
  provider: 'anthropic' | 'openai' | 'gemini',
  payload: any
): ThinkingBlock[] {
  const out: ThinkingBlock[] = [];
  if (!payload || typeof payload !== 'object') return out;

  if (provider === 'anthropic') {
    const blocks = Array.isArray(payload.content) ? payload.content : [];
    for (const b of blocks) {
      if (b?.type === 'thinking' && typeof b.thinking === 'string') {
        out.push({
          type: 'thinking',
          thinking: b.thinking,
          signature: typeof b.signature === 'string' ? b.signature : undefined,
          provider: 'anthropic'
        });
      } else if (b?.type === 'redacted_thinking' && typeof b.data === 'string') {
        out.push({
          type: 'redacted_thinking',
          data: b.data,
          provider: 'anthropic'
        });
      }
    }
    return out;
  }

  if (provider === 'openai') {
    const items = Array.isArray(payload.output) ? payload.output : [];
    for (const item of items) {
      if (item?.type !== 'reasoning') continue;
      const summaryParts = Array.isArray(item.summary)
        ? item.summary.map((s: any) => (typeof s?.text === 'string' ? s.text : '')).filter(Boolean)
        : [];
      const text = summaryParts.join('\n').trim();
      if (text || item.encrypted_content) {
        out.push({
          type: 'thinking',
          thinking: text,
          signature: typeof item.encrypted_content === 'string' ? item.encrypted_content : undefined,
          provider: 'openai'
        });
      }
    }
    return out;
  }

  if (provider === 'gemini') {
    const parts = Array.isArray(payload?.candidates?.[0]?.content?.parts)
      ? payload.candidates[0].content.parts
      : [];
    for (const p of parts) {
      if (p?.thought === true && typeof p.text === 'string' && p.text.trim()) {
        out.push({
          type: 'thinking',
          thinking: p.text,
          signature: typeof p.thoughtSignature === 'string' ? p.thoughtSignature : undefined,
          provider: 'gemini'
        });
      }
    }
  }

  return out;
}
