import * as crypto from 'node:crypto';
import * as path from 'node:path';
import { appendAuditEntry } from './auditTrailStore';
import { runLifecycleHooks } from './lifecycleHooks';

export type BackgroundSubagentStatus = 'running' | 'completed' | 'failed' | 'stopped';

export interface BackgroundSubagentSpec {
  title: string;
  role: string;
  prompt: string;
  workspaceDir: string;
  worktreePath?: string;
}

export interface BackgroundSubagentRecord {
  taskId: string;
  title: string;
  role: string;
  prompt: string;
  workspaceDir: string;
  worktreePath?: string;
  status: BackgroundSubagentStatus;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  outputLog: string[];
  finalResult?: string;
  error?: string;
  changedFiles?: string[];
}

export interface BackgroundSubagentRunnerContext {
  taskId: string;
  signal: AbortSignal;
  appendLog: (line: string) => void;
  setWorktreePath: (wtPath: string) => void;
}

export type BackgroundSubagentRunner = (
  ctx: BackgroundSubagentRunnerContext
) => Promise<{ result: string; changedFiles?: string[] }>;

interface InternalTaskEntry {
  record: BackgroundSubagentRecord;
  controller: AbortController;
  promise: Promise<BackgroundSubagentRecord>;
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
    const record: BackgroundSubagentRecord = {
      taskId,
      title: spec.title.trim() || '后台子代理任务',
      role: spec.role.trim() || 'specialist',
      prompt: spec.prompt,
      workspaceDir: path.resolve(spec.workspaceDir || process.cwd()),
      worktreePath: spec.worktreePath,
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

    const setWorktreePath = (wtPath: string) => {
      record.worktreePath = wtPath;
      opts?.onUpdate?.(this.cloneRecord(record));
    };

    const promise = (async (): Promise<BackgroundSubagentRecord> => {
      try {
        const out = await runner({
          taskId,
          signal: controller.signal,
          appendLog,
          setWorktreePath
        });
        if (controller.signal.aborted) {
          record.status = 'stopped';
          record.error = record.error || '任务已被用户手动终止';
        } else {
          record.status = 'completed';
          record.finalResult = out.result;
          record.changedFiles = out.changedFiles;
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
    })();

    this.tasks.set(taskId, { record, controller, promise });
    return { taskId, status: 'running' };
  }

  private cloneRecord(rec: BackgroundSubagentRecord): BackgroundSubagentRecord {
    return {
      ...rec,
      outputLog: [...rec.outputLog],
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
      error: entry.record.error
    };
  }

  stop(taskId: string): boolean {
    const entry = this.tasks.get(taskId);
    if (!entry || entry.record.status !== 'running') return false;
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
