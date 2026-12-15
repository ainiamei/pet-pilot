import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ScheduledPatrolJob, ScheduledPatrolStore } from './scheduledPatrolEngine';
import { runPatrolJob } from './scheduledPatrolEngine';
import { createSessionWorktree, mergeSessionWorktreeToMain } from './sessionWorktree';

export type AutomationInboxStatus = 'unread' | 'merged' | 'archived' | 'dismissed';

export interface AutomationInboxItem {
  id: string;
  jobId: string;
  jobName: string;
  workspaceDir: string;
  createdAt: number;
  status: AutomationInboxStatus;
  outcome: 'ok' | 'error';
  summary: string;
  worktreeBranch?: string;
  worktreePath?: string;
  changedFiles?: string[];
  diffPreview?: string;
  durationMs: number;
}

export function getDefaultAutomationInboxPath(): string {
  return path.join(os.homedir(), '.petpilot', 'automation-inbox.json');
}

/**
 * Codex Automations-style Inbox Store: collects background patrol deliverables,
 * isolated worktree branches, diff previews, and supports 1-click merge/archive/dismiss.
 */
export class AutomationInboxStore {
  private readonly filePath: string;

  constructor(filePath?: string) {
    this.filePath = filePath || getDefaultAutomationInboxPath();
  }

  private readAll(): AutomationInboxItem[] {
    if (!fs.existsSync(this.filePath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf-8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private writeAll(items: AutomationInboxItem[]): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(items.slice(0, 200), null, 2), 'utf-8');
    fs.renameSync(tmp, this.filePath);
  }

  appendItem(
    input: Omit<AutomationInboxItem, 'id' | 'createdAt' | 'status'> & { status?: AutomationInboxStatus }
  ): AutomationInboxItem {
    const item: AutomationInboxItem = {
      ...input,
      id: `inbox_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      createdAt: Date.now(),
      status: input.status || 'unread'
    };
    const items = [item, ...this.readAll()];
    this.writeAll(items);
    return item;
  }

  listItems(filter?: { status?: AutomationInboxStatus; limit?: number }): AutomationInboxItem[] {
    let items = this.readAll();
    if (filter?.status) items = items.filter((i) => i.status === filter.status);
    if (filter?.limit && filter.limit > 0) items = items.slice(0, filter.limit);
    return items;
  }

  unreadCount(): number {
    return this.readAll().filter((i) => i.status === 'unread').length;
  }

  updateStatus(id: string, status: AutomationInboxStatus): AutomationInboxItem | null {
    const items = this.readAll();
    const target = items.find((i) => i.id === id);
    if (!target) return null;
    target.status = status;
    this.writeAll(items);
    return target;
  }

  async mergeItemWorktree(
    id: string
  ): Promise<{ ok: boolean; filesChanged: number; summary: string; item?: AutomationInboxItem }> {
    const items = this.readAll();
    const target = items.find((i) => i.id === id);
    if (!target) {
      return { ok: false, filesChanged: 0, summary: `未找到收件箱条目：${id}` };
    }
    if (!target.worktreePath || !target.worktreeBranch) {
      return { ok: false, filesChanged: 0, summary: '该巡检条目未关联可合并的独立 Git Worktree。' };
    }
    const merged = await mergeSessionWorktreeToMain(
      target.workspaceDir,
      target.worktreePath,
      target.worktreeBranch,
      { cleanupAfterMerge: true }
    );
    if (merged.ok) {
      target.status = 'merged';
      this.writeAll(items);
    }
    return {
      ok: merged.ok,
      filesChanged: merged.filesChanged ?? 0,
      summary: merged.summary,
      item: target
    };
  }
}

function captureWorktreeDiff(worktreePath: string): { changedFiles: string[]; diffPreview: string } {
  try {
    const statusOut = execFileSync('git', ['status', '--porcelain'], {
      cwd: worktreePath,
      encoding: 'utf-8',
      timeout: 5000
    }).trim();
    const changedFiles = statusOut
      .split(/\r?\n/)
      .map((l) => l.slice(3).trim())
      .filter(Boolean);
    const diffOut = execFileSync('git', ['diff', 'HEAD', '--unified=2'], {
      cwd: worktreePath,
      encoding: 'utf-8',
      timeout: 5000,
      maxBuffer: 1024 * 1024
    }).trim();
    return {
      changedFiles,
      diffPreview: diffOut.slice(0, 4000)
    };
  } catch {
    return { changedFiles: [], diffPreview: '' };
  }
}

/**
 * Executes a Scheduled Patrol Job in an isolated Git Worktree (when `useWorktree` is enabled)
 * and delivers the resulting summary + diff preview into `AutomationInboxStore` for triage.
 */
export async function runPatrolJobIntoInbox(
  job: ScheduledPatrolJob,
  patrolStore: ScheduledPatrolStore,
  inboxStore: AutomationInboxStore,
  executor: (job: ScheduledPatrolJob, execDir: string) => Promise<{ ok: boolean; output: string }>,
  opts?: { useWorktree?: boolean; worktreeRootDir?: string; auditFilePath?: string }
): Promise<{ item: AutomationInboxItem }> {
  const startedAt = Date.now();
  let execDir = job.workspaceDir;
  let wtPath: string | undefined;
  let wtBranch: string | undefined;

  if (opts?.useWorktree) {
    const wt = await createSessionWorktree(job.workspaceDir, {
      sessionId: `patrol_${job.id}`,
      branchSlug: `patrol-${job.name.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'job'}`,
      worktreeRootDir: opts.worktreeRootDir
    }).catch(() => ({ ok: false as const, worktreePath: undefined, branch: undefined }));
    if (wt.ok && wt.worktreePath && wt.branch) {
      execDir = wt.worktreePath;
      wtPath = wt.worktreePath;
      wtBranch = wt.branch;
    }
  }

  const runRes = await runPatrolJob(
    patrolStore,
    job,
    async (j) => {
      const r = await executor(j, execDir);
      return { ok: r.ok, summary: r.output };
    },
    { auditFilePath: opts?.auditFilePath }
  );

  const { changedFiles, diffPreview } = wtPath
    ? captureWorktreeDiff(wtPath)
    : { changedFiles: [], diffPreview: '' };

  const item = inboxStore.appendItem({
    jobId: job.id,
    jobName: job.name,
    workspaceDir: job.workspaceDir,
    outcome: runRes.ok ? 'ok' : 'error',
    summary: runRes.summary.slice(0, 1200),
    worktreePath: wtPath,
    worktreeBranch: wtBranch,
    changedFiles: changedFiles.length ? changedFiles : undefined,
    diffPreview: diffPreview || undefined,
    durationMs: Date.now() - startedAt
  });

  return { item };
}
