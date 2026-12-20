import { randomUUID } from 'node:crypto';
import type { ChatQuickAction, ExecutionMode } from '../../shared/types';
import type { LLMToolSpec } from './modelRouter';

export interface SteeringNote {
  id: string;
  text: string;
  createdAt: number;
  appliedAt?: number;
  control?: 'stop';
}

const PLAN_MODE_ALWAYS_ALLOWED_TOOLS = new Set([
  'read_file',
  'find_files',
  'grep_search',
  'code_symbols',
  'update_plan',
  'knowledge_base_search',
  'web_search_and_read',
  'clipboard_history',
  'git_ops',
  'verify_project',
  // Keep code_symbols for in-process analysis. Diagnostics and LSP may launch workspace tools.
  'load_skill'
]);

const PLAN_MODE_ALLOWED_GIT_ACTIONS = new Set([
  'status',
  'diff',
  'log',
  'blame',
  'branches',
  'checkpoint_list'
]);

const PLAN_MODE_ALLOWED_CLIPBOARD_ACTIONS = new Set(['list', 'search']);

export const PLAN_MODE_SYSTEM_INSTRUCTION = [
  '【🧭 只读规划模式（Plan Mode）已开启】',
  '你当前处于严格只读的架构规划阶段：',
  '1. 所有写文件、打补丁、执行终端命令、修改外部应用状态的变更工具均已被物理禁用，禁止声称已修改任何文件。',
  '2. 请优先使用 read_file / grep_search / code_symbols / git_ops(status/diff/log) 充分调研代码库与约束。',
  '3. 使用 update_plan 输出清晰的有序步骤，并在最终回复中给出：目标拆解、涉及的文件路径清单、关键边界风险与验证方案。',
  '4. 结束时提醒用户可点击「🚀 批准计划并执行」直接切换为可写模式落地实施。'
].join('\n');

export function isPlanModeRequest(prompt: string, mode?: ExecutionMode): { isPlan: boolean; cleanPrompt: string } {
  if (mode === 'plan') {
    return { isPlan: true, cleanPrompt: prompt.replace(/^\/plan\s+/i, '').trim() || prompt };
  }
  const trimmed = prompt.trim();
  if (/^\/plan(?:\s+|$)/i.test(trimmed)) {
    return { isPlan: true, cleanPrompt: trimmed.replace(/^\/plan\s*/i, '').trim() || trimmed };
  }
  return { isPlan: false, cleanPrompt: prompt };
}

export function isToolAllowedInPlanMode(
  toolName: string,
  args?: Record<string, unknown>
): { allowed: boolean; reason?: string } {
  if (!PLAN_MODE_ALWAYS_ALLOWED_TOOLS.has(toolName)) {
    return {
      allowed: false,
      reason: `只读规划模式（Plan Mode）禁止执行变更/外部交互工具 "${toolName}"。请先完成只读调研并输出实施计划，待用户批准后再执行修改。`
    };
  }
  if (toolName === 'git_ops') {
    const action = String(args?.action || 'status');
    if (!PLAN_MODE_ALLOWED_GIT_ACTIONS.has(action)) {
      return {
        allowed: false,
        reason: `只读规划模式（Plan Mode）仅允许 git_ops 只读操作（status/diff/log/blame/branches/checkpoint_list），已拦截 "${action}"。`
      };
    }
  }
  if (toolName === 'verify_project') {
    const action = String(args?.action || 'verify');
    if (action !== 'review_diff') {
      return {
        allowed: false,
        reason: `只读规划模式（Plan Mode）仅允许 verify_project(action="review_diff") 静态审查，已拦截执行构建/测试命令。`
      };
    }
  }
  if (toolName === 'clipboard_history') {
    const action = String(args?.action || 'list');
    if (!PLAN_MODE_ALLOWED_CLIPBOARD_ACTIONS.has(action)) {
      return {
        allowed: false,
        reason: `只读规划模式（Plan Mode）仅允许只读检索剪贴板历史，已拦截 "${action}"。`
      };
    }
  }
  return { allowed: true };
}

export function filterToolsForPlanMode(tools: LLMToolSpec[]): LLMToolSpec[] {
  return tools.filter((t) => PLAN_MODE_ALWAYS_ALLOWED_TOOLS.has(t.function.name));
}

export function buildPlanApprovalAction(originalPrompt: string, planSummary: string): ChatQuickAction {
  // The final clause may contain the most recent correction. Keep the full user request.
  const goal = originalPrompt.replace(/^\/plan\s*/i, '').trim();
  const clippedPlan = planSummary.trim().slice(0, 1200).replace(/(^|[\s(（\[【,，。:：;；!?！？、\p{Script=Han}])@/gu, '$1\\@');
  const execPrompt = [
    `已批准刚才制定的实施方案，请现在切换为可写模式严格按计划落地实施并完成验证：`,
    `原始需求：${goal}`,
    clippedPlan ? `\n已批准计划要点：\n${clippedPlan}` : ''
  ].filter(Boolean).join('\n');

  return {
    id: `approve_plan_${Date.now()}`,
    label: '🚀 批准计划并执行',
    kind: 'approve_plan',
    prompt: execPrompt,
    targetMode: 'safe_code'
  };
}

export function createSteeringNote(text: string): SteeringNote {
  return { id: 'steer_' + randomUUID(), text, createdAt: Date.now() };
}

/**
 * Per-session Mid-Turn Steering Queue: allows users to inject real-time course-correction
 * instructions while an agent run is actively looping, without cancelling in-flight progress.
 */
export class TurnSteeringQueue {
  private queues = new Map<string, SteeringNote[]>();
  private readonly listeners = new Map<string, Set<() => void>>();

  /** Observe only new instructions. Call the returned function when the request ends. */
  onEnqueue(sessionId: string, listener: () => void): () => void {
    const listeners = this.listeners.get(sessionId) ?? new Set<() => void>();
    listeners.add(listener);
    this.listeners.set(sessionId, listeners);
    return () => {
      if (listeners.delete(listener) && !listeners.size) this.listeners.delete(sessionId);
    };
  }

  enqueue(sessionId: string, instruction: string): SteeringNote | null {
    if (!sessionId || typeof instruction !== 'string' || instruction.length > 4000) return null;
    const text = instruction.trim();
    if (!text) return null;
    const list = this.queues.get(sessionId) || [];
    const last = list.at(-1);
    if (last?.text === text) return last;
    if (list.length >= 8) return null;
    const note = createSteeringNote(text);
    list.push(note);
    this.queues.set(sessionId, list);
    for (const notify of this.listeners.get(sessionId) ?? []) notify();
    return note;
  }

  drain(sessionId: string): SteeringNote[] {
    const list = this.queues.get(sessionId);
    if (!list || list.length === 0) return [];
    this.queues.delete(sessionId);
    const now = Date.now();
    return list.map((item) => ({ ...item, appliedAt: now }));
  }

  peek(sessionId: string): readonly SteeringNote[] {
    return this.queues.get(sessionId) ?? [];
  }

  peekCount(sessionId: string): number {
    return this.queues.get(sessionId)?.length || 0;
  }

  clear(sessionId?: string): void {
    if (sessionId) this.queues.delete(sessionId);
    else this.queues.clear();
  }
}

export function formatSteeringInjection(notes: SteeringNote[]): string {
  const lines = notes.map((n, idx) => `${idx + 1}. ${n.text}`);
  return [
    '【🎯 用户实时纠偏指令（Mid-Turn Steering）】',
    '用户在当前任务执行过程中发来了即时补充/方向调整，请立即吸收并在接下来的步骤中优先遵循（无需重头推翻已完成且仍有效的步骤）：',
    ...lines
  ].join('\n');
}
