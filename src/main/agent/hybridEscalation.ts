import type { AIModelConfig, ToolCallEntry } from '../../shared/types';

export type EscalationReason =
  | 'consecutive_errors'
  | 'stuck_loop'
  | 'long_context'
  | 'deep_multistep';

export interface HybridEscalationDecision {
  action: 'none' | 'escalate_cloud' | 'local_antistuck';
  reason?: EscalationReason;
  reasonLabel?: string;
  overrideConfig?: AIModelConfig;
  reflectionPrompt?: string;
}

const REASON_LABELS: Record<EscalationReason, string> = {
  consecutive_errors: '连续工具失败自愈',
  stuck_loop: '跳出重复循环',
  long_context: '长上下文升档',
  deep_multistep: '复杂多步编排'
};

/**
 * Returns true if the user's configuration allows seamless auto-escalation
 * from the bundled 4B local model to their configured cloud/external model.
 * Respects strict offline privacy mode (`modelMode === 'bundled'`).
 */
export function canEscalateToCloud(aiConfig: AIModelConfig): boolean {
  if (!aiConfig) return false;
  if (aiConfig.modelMode === 'bundled') return false;
  if (aiConfig.autoEscalateToCloud === false) return false;
  if (aiConfig.provider === 'ollama') {
    return Boolean(aiConfig.baseUrl?.trim() && aiConfig.mainModel?.trim());
  }
  return Boolean(aiConfig.apiKey?.trim() && aiConfig.baseUrl?.trim() && aiConfig.mainModel?.trim());
}

function summarizeCallKey(tc: Pick<ToolCallEntry, 'name' | 'args'>): string {
  const rawArgs = tc.args ? JSON.stringify(tc.args).slice(0, 140) : '';
  return `${tc.name}::${rawArgs}`;
}

export function evaluateHybridEscalation(params: {
  round: number;
  prompt: string;
  totalContextChars: number;
  toolCalls: Array<Pick<ToolCallEntry, 'name' | 'status' | 'args'>>;
  currentlyBundled: boolean;
  alreadyEscalated?: boolean;
  aiConfig: AIModelConfig;
}): HybridEscalationDecision {
  const { round, totalContextChars, toolCalls, currentlyBundled, alreadyEscalated, aiConfig } = params;
  if (!currentlyBundled || alreadyEscalated) {
    return { action: 'none' };
  }

  let reason: EscalationReason | undefined;

  // 1. Consecutive tool errors (last 2 calls failed)
  if (toolCalls.length >= 2) {
    const lastTwo = toolCalls.slice(-2);
    if (lastTwo.every((t) => t.status === 'error')) {
      reason = 'consecutive_errors';
    }
  }

  // 2. Stuck loop: identical (tool + args) repeated in the last 3 calls
  if (!reason && toolCalls.length >= 2) {
    const recent = toolCalls.slice(-3);
    const seen = new Set<string>();
    for (const tc of recent) {
      const key = summarizeCallKey(tc);
      if (seen.has(key)) {
        reason = 'stuck_loop';
        break;
      }
      seen.add(key);
    }
  }

  // 3. Long context pressure beyond compact 4B sweet spot
  if (!reason && totalContextChars >= 14000) {
    reason = 'long_context';
  }

  // 4. Deep multi-step orchestration (round >= 4 with >= 3 distinct tool calls)
  if (!reason && round >= 4) {
    const distinctTools = new Set(toolCalls.map((t) => t.name));
    if (distinctTools.size >= 3) {
      reason = 'deep_multistep';
    }
  }

  if (!reason) {
    return { action: 'none' };
  }

  const reasonLabel = REASON_LABELS[reason];
  if (canEscalateToCloud(aiConfig)) {
    return {
      action: 'escalate_cloud',
      reason,
      reasonLabel,
      overrideConfig: {
        ...aiConfig,
        modelMode: 'configured'
      }
    };
  }

  // Pure offline fallback: inject structured anti-stuck reflection for local 4B
  if (reason === 'consecutive_errors' || reason === 'stuck_loop') {
    const lastTool = toolCalls[toolCalls.length - 1]?.name || '上一个工具';
    return {
      action: 'local_antistuck',
      reason,
      reasonLabel,
      reflectionPrompt: [
        `【本地自愈护栏触发：${reasonLabel}】`,
        `检测到你刚刚在「${lastTool}」上出现连续失败或重复尝试。严禁使用相同参数再次重试！`,
        '请立即二选一：',
        '1) 换用完全不同的替代工具或路径推进（例如改用系统脚本/文件工具/click_text_anchor 文字锚点定位）；',
        '2) 若确实需要登录、验证码、权限或人工确认，立刻调用 request_user_takeover 说明具体卡点，等待用户协助后继续。'
      ].join('\n')
    };
  }

  return { action: 'none' };
}
