import * as crypto from 'node:crypto';
import * as path from 'node:path';
import type { ReasoningEffort, SandboxMode } from '../../shared/types';
import { appendAuditEntry } from './auditTrailStore';
import { runHeadlessCodexAgent } from './headlessAgentEngine';
import { runLifecycleHooks } from './lifecycleHooks';
import { TurnSteeringQueue } from './planAndSteering';
import { createSessionWorktree } from './sessionWorktree';

export type BackgroundSubagentStatus = 'running' | 'completed' | 'failed' | 'stopped';

export interface BackgroundSubagentSpec {
  title: string;
  role: string;
  prompt: string;
  workspaceDir: string;
  worktreePath?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  sandboxMode?: SandboxMode;
  useWorktree?: boolean;
  maxRounds?: number;
}

export interface BackgroundSubagentRecord {
  taskId: string;
  title: string;
  role: string;
  prompt: string;
  workspaceDir: string;
  worktreePath?: string;
  worktreeBranch?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  sandboxMode?: SandboxMode;
  status: BackgroundSubagentStatus;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  outputLog: string[];
  pendingInput?: string[];
  finalResult?: string;
  error?: string;
  changedFiles?: string[];
  rounds?: number;
  toolCallsCount?: number;
}

export interface BackgroundSubagentRunnerContext {
  taskId: string;
  signal: AbortSignal;
  appendLog: (line: string) => void;
  setWorktreePath: (wtPath: string, branch?: string) => void;
  steeringQueue: TurnSteeringQueue;
  drainInput: () => string[];
}

export type BackgroundSubagentRunner = (
  ctx: BackgroundSubagentRunnerContext
) => Promise<{ result: string; changedFiles?: string[]; rounds?: number; toolCallsCount?: number }>;

interface InternalTaskEntry {
  record: BackgroundSubagentRecord;
  controller: AbortController;
  steeringQueue: TurnSteeringQueue;
  accepting: boolean;
  promise: Promise<BackgroundSubagentRecord>;
}

const READONLY_SUBAGENT_ROLES = new Set(['explorer', 'reviewer', 'researcher', 'auditor', 'planner']);

export function resolveSubagentSandboxForRole(role: string, explicit?: SandboxMode): SandboxMode {
  if (explicit) return explicit;
  return READONLY_SUBAGENT_ROLES.has(role.trim().toLowerCase()) ? 'read-only' : 'workspace-write';
}

/**
 * Claude Code `Agent(run_in_background: true)` & Codex Cloud-style async background
 * subagent orchestrator: spawns isolated background workers without blocking the
 * primary conversation turn, supports incremental output polling, completion callbacks,
 * and immediate AbortSignal termination.
 */
export class BackgroundSubagentManager {
  private tasks = new Map<string, InternalTaskEntry>();

  spawn(
    spec: BackgroundSubagentSpec,
    runner: BackgroundSubagentRunner,
    opts?: {
      onUpdate?: (record: BackgroundSubagentRecord) => void;
      onComplete?: (record: BackgroundSubagentRecord) => void;
      auditFilePath?: string;
      skipHooks?: boolean;
    }
  ): { taskId: string; status: 'running' } {
    const taskId = `bg_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const controller = new AbortController();
    const steeringQueue = new TurnSteeringQueue();
    const record: BackgroundSubagentRecord = {
      taskId,
      title: spec.title.trim() || '后台子代理任务',
      role: spec.role.trim() || 'specialist',
      prompt: spec.prompt,
      workspaceDir: path.resolve(spec.workspaceDir || process.cwd()),
      worktreePath: spec.worktreePath,
      model: spec.model,
      reasoningEffort: spec.reasoningEffort,
      sandboxMode: resolveSubagentSandboxForRole(spec.role, spec.sandboxMode),
      status: 'running',
      startedAt: Date.now(),
      outputLog: []
    };

    const appendLog = (line: string) => {
      const cleaned = String(line ?? '').trimEnd();
      if (!cleaned) return;
      if (record.outputLog.length < 500) {
        record.outputLog.push(cleaned);
      }
      opts?.onUpdate?.(this.cloneRecord(record));
    };

    const setWorktreePath = (wtPath: string, branch?: string) => {
      record.worktreePath = wtPath;
      if (branch) record.worktreeBranch = branch;
      opts?.onUpdate?.(this.cloneRecord(record));
    };

    const run = async (): Promise<BackgroundSubagentRecord> => {
      try {
        const out = await runner({
          taskId,
          signal: controller.signal,
          appendLog,
          setWorktreePath,
          steeringQueue,
          drainInput: () => steeringQueue.drain(taskId).map((n) => n.text)
        });
        if (controller.signal.aborted) {
          record.status = 'stopped';
          record.error = record.error || '任务已被用户手动终止';
        } else if (steeringQueue.peekCount(taskId)) {
          record.status = 'failed';
          record.error = '任务结束时仍有补充要求未执行，请核对后继续。';
        } else {
          record.status = 'completed';
          record.finalResult = out.result;
          record.changedFiles = out.changedFiles;
          record.rounds = out.rounds;
          record.toolCallsCount = out.toolCallsCount;
        }
      } catch (err: any) {
        if (controller.signal.aborted) {
          record.status = 'stopped';
          record.error = '任务已被中断';
        } else {
          record.status = 'failed';
          record.error = err?.message || String(err);
        }
      } finally {
        const pending = steeringQueue.peek(taskId);
        if (pending.length) {
          record.pendingInput = pending.map((note) => note.text);
          steeringQueue.clear(taskId);
        }
        record.finishedAt = Date.now();
        record.durationMs = record.finishedAt - record.startedAt;

        if (!opts?.skipHooks) {
          await runLifecycleHooks({
            event: 'SubagentStop',
            workspaceDir: record.workspaceDir,
            cwd: record.worktreePath || record.workspaceDir,
            subagentId: record.taskId,
            subagentRole: record.role,
            subagentOutput: (record.finalResult || record.error || '').slice(0, 1000)
          }).catch(() => {});
        }

        if (opts?.auditFilePath) {
          appendAuditEntry(
            {
              category: 'agent',
              toolName: 'background_subagent',
              workspaceDir: record.workspaceDir,
              summary: `[${record.role}] ${record.title}: ${(record.finalResult || record.error || record.status).slice(0, 200)}`,
              status: record.status === 'completed' ? 'ok' : record.status === 'stopped' ? 'blocked' : 'error',
              durationMs: record.durationMs
            },
            { filePath: opts.auditFilePath }
          );
        }

        const snap = this.cloneRecord(record);
        opts?.onUpdate?.(snap);
        opts?.onComplete?.(snap);
      }
      return this.cloneRecord(record);
    };

    // Register before the first progress callback. Start in the same call so
    // the runner can subscribe to an immediate stop before spawn returns.
    let start!: () => void;
    const promise = new Promise<BackgroundSubagentRecord>((resolve) => {
      start = () => resolve(run());
    });
    this.tasks.set(taskId, { record, controller, steeringQueue, accepting: true, promise });
    start();
    return { taskId, status: 'running' };
  }

  /**
   * Codex-style multi-turn autonomous subagent spawner: runs a full independent
   * tool-calling agent loop (read/grep/patch/verify), optional isolated git worktree,
   * role-scoped sandbox/model/reasoning overrides, and mid-turn `sendInput()` steering.
   */
  spawnAutonomousAgent(
    spec: BackgroundSubagentSpec,
    llmOpts: {
      baseUrl: string;
      apiKey: string;
      provider?: 'openai' | 'openai_responses' | 'anthropic' | 'gemini';
      defaultModel: string;
      fetchImpl?: typeof fetch;
      worktreeRootDir?: string;
      auditFilePath?: string;
      skipHooks?: boolean;
      onUpdate?: (record: BackgroundSubagentRecord) => void;
      onComplete?: (record: BackgroundSubagentRecord) => void;
    }
  ): { taskId: string; status: 'running' } {
    const effectiveSandbox = resolveSubagentSandboxForRole(spec.role, spec.sandboxMode);
    const effectiveModel = spec.model || llmOpts.defaultModel;

    return this.spawn(
      { ...spec, model: effectiveModel, sandboxMode: effectiveSandbox },
      async ({ taskId, signal, appendLog, setWorktreePath, steeringQueue }) => {
        let execCwd = path.resolve(spec.workspaceDir || process.cwd());
        if (spec.useWorktree && effectiveSandbox !== 'read-only') {
          const wt = await createSessionWorktree(execCwd, {
            sessionId: taskId,
            branchSlug: spec.role.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 18) || 'worker',
            worktreeRootDir: llmOpts.worktreeRootDir
          }).catch(() => ({ ok: false as const, worktreePath: undefined, branch: undefined, error: 'git worktree unavailable' }));
          if (wt.ok && wt.worktreePath) {
            execCwd = wt.worktreePath;
            setWorktreePath(wt.worktreePath, wt.branch);
            appendLog(`🌿 已创建独立 Git Worktree: ${wt.branch} (${wt.worktreePath})`);
          }
        }

        appendLog(`🤖 启动多轮自主子代理 [${spec.role}] model=${effectiveModel} sandbox=${effectiveSandbox}`);
        const res = await runHeadlessCodexAgent({
          prompt: `【子代理角色：${spec.role}｜任务：${spec.title}】\n${spec.prompt}`,
          cwd: execCwd,
          baseUrl: llmOpts.baseUrl,
          apiKey: llmOpts.apiKey,
          provider: llmOpts.provider,
          model: effectiveModel,
          reasoningEffort: spec.reasoningEffort,
          sandboxMode: effectiveSandbox,
          maxRounds: Math.min(20, Math.max(1, spec.maxRounds ?? 8)),
          threadId: taskId,
          steeringQueue,
          signal,
          fetchImpl: llmOpts.fetchImpl,
          onEvent: (ev) => {
            if (ev.type === 'turn.completed' || ev.type === 'turn.error') {
              const entry = this.tasks.get(taskId);
              if (entry) entry.accepting = false;
            }
            if (ev.type === 'tool.call') {
              appendLog(`🔧 [${String(ev.payload.name || '')}] ${JSON.stringify(ev.payload.args || {}).slice(0, 120)}`);
            } else if (ev.type === 'tool.result') {
              appendLog(`↳ [${String(ev.payload.name || '')}] ${ev.payload.ok === false ? '⚠️' : '✅'} (${Number(ev.payload.durationMs || 0)}ms)`);
            } else if (ev.type === 'turn.round') {
              appendLog(`🔄 第 ${Number(ev.payload.round || 1)} 轮推理…`);
            }
          }
        });

        if (!res.ok) {
          throw new Error(res.error || '子代理执行失败');
        }
        appendLog(`✅ 子代理完成：${res.rounds} 轮 · ${res.toolCallsCount} 次工具调用`);
        return {
          result: res.finalOutput,
          rounds: res.rounds,
          toolCallsCount: res.toolCallsCount
        };
      },
      {
        auditFilePath: llmOpts.auditFilePath,
        skipHooks: llmOpts.skipHooks,
        onUpdate: llmOpts.onUpdate,
        onComplete: llmOpts.onComplete
      }
    );
  }

  /**
   * Sends a mid-turn follow-up directive to a running background subagent (Codex `send_input`).
   */
  sendInput(taskId: string, message: string): { ok: boolean; queued: number; error?: string } {
    const entry = this.tasks.get(taskId);
    if (!entry) return { ok: false, queued: 0, error: `未找到后台子代理：${taskId}` };
    if (entry.record.status !== 'running') {
      return { ok: false, queued: 0, error: `子代理 [${taskId}] 已处于 ${entry.record.status} 状态，无法注入新指令` };
    }
    const before = entry.steeringQueue.peekCount(taskId);
    if (!entry.accepting || entry.controller.signal.aborted) {
      return { ok: false, queued: before, error: '子代理正在结束，无法接收补充要求。' };
    }
    if (typeof message !== 'string' || !message.trim()) {
      return { ok: false, queued: before, error: '指令内容不能为空' };
    }
    const accepted = entry.steeringQueue.enqueue(taskId, message);
    if (!accepted) return { ok: false, queued: before, error: '补充要求过长或待处理队列已满。' };
    const queued = entry.steeringQueue.peekCount(taskId);
    if (queued > before && entry.record.outputLog.length < 500) {
      entry.record.outputLog.push(`📨 [主代理注入指令] ${accepted.text.slice(0, 180)}`);
    }
    return { ok: true, queued };
  }

  /**
   * Waits until ANY of the specified subagents completes (or timeout expires), matching Codex `wait_agent`.
   */
  async waitForAny(
    taskIds: string[],
    timeoutMs = 15_000
  ): Promise<{ timedOut: boolean; completed: BackgroundSubagentRecord[]; pending: string[] }> {
    const validIds = taskIds.filter((id) => this.tasks.has(id));
    if (validIds.length === 0) return { timedOut: false, completed: [], pending: [] };

    const alreadyDone = validIds
      .map((id) => this.tasks.get(id)!)
      .filter((e) => e.record.status !== 'running')
      .map((e) => this.cloneRecord(e.record));
    if (alreadyDone.length > 0) {
      return {
        timedOut: false,
        completed: alreadyDone,
        pending: validIds.filter((id) => this.tasks.get(id)!.record.status === 'running')
      };
    }

    const cappedMs = Math.min(60_000, Math.max(50, timeoutMs));
    let timedOut = false;
    await Promise.race([
      Promise.any(validIds.map((id) => this.tasks.get(id)!.promise)).catch(() => {}),
      new Promise<void>((resolve) =>
        setTimeout(() => {
          timedOut = true;
          resolve();
        }, cappedMs)
      )
    ]);

    const completed = validIds
      .map((id) => this.tasks.get(id)!)
      .filter((e) => e.record.status !== 'running')
      .map((e) => this.cloneRecord(e.record));
    const pending = validIds.filter((id) => this.tasks.get(id)!.record.status === 'running');
    return { timedOut: timedOut && completed.length === 0, completed, pending };
  }

  private cloneRecord(rec: BackgroundSubagentRecord): BackgroundSubagentRecord {
    return {
      ...rec,
      outputLog: [...rec.outputLog],
      ...(rec.pendingInput ? { pendingInput: [...rec.pendingInput] } : {}),
      changedFiles: rec.changedFiles ? [...rec.changedFiles] : undefined
    };
  }

  getStatus(taskId: string): BackgroundSubagentRecord | null {
    const entry = this.tasks.get(taskId);
    return entry ? this.cloneRecord(entry.record) : null;
  }

  async getOutput(
    taskId: string,
    opts?: { offset?: number; waitMs?: number }
  ): Promise<{
    found: boolean;
    status?: BackgroundSubagentStatus;
    lines: string[];
    nextOffset: number;
    finalResult?: string;
    pendingInput?: string[];
    error?: string;
  }> {
    const entry = this.tasks.get(taskId);
    if (!entry) return { found: false, lines: [], nextOffset: 0 };

    if (opts?.waitMs && opts.waitMs > 0 && entry.record.status === 'running') {
      await Promise.race([
        entry.promise,
        new Promise((r) => setTimeout(r, Math.min(opts.waitMs!, 30_000)))
      ]);
    }

    const offset = Math.max(0, opts?.offset ?? 0);
    const lines = entry.record.outputLog.slice(offset);
    return {
      found: true,
      status: entry.record.status,
      lines,
      nextOffset: entry.record.outputLog.length,
      finalResult: entry.record.finalResult,
      ...(entry.record.pendingInput ? { pendingInput: [...entry.record.pendingInput] } : {}),
      error: entry.record.error
    };
  }

  stop(taskId: string): boolean {
    const entry = this.tasks.get(taskId);
    if (!entry || !entry.accepting || entry.record.status !== 'running') return false;
    entry.accepting = false;
    entry.controller.abort();
    entry.record.status = 'stopped';
    entry.record.finishedAt = Date.now();
    entry.record.durationMs = entry.record.finishedAt - entry.record.startedAt;
    entry.record.error = '任务已被用户手动终止';
    return true;
  }

  awaitTask(taskId: string): Promise<BackgroundSubagentRecord | null> {
    const entry = this.tasks.get(taskId);
    return entry ? entry.promise : Promise.resolve(null);
  }

  listTasks(): BackgroundSubagentRecord[] {
    return [...this.tasks.values()]
      .map((e) => this.cloneRecord(e.record))
      .sort((a, b) => b.startedAt - a.startedAt);
  }
}

export const sharedBackgroundSubagentManager = new BackgroundSubagentManager();
