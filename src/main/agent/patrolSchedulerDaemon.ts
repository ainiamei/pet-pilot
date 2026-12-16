import { AutomationInboxStore, runPatrolJobIntoInbox, type AutomationInboxItem } from './automationInboxStore';
import { ScheduledPatrolStore, type ScheduledPatrolJob } from './scheduledPatrolEngine';

export type PatrolDaemonExecutor = (
  job: ScheduledPatrolJob,
  execDir: string
) => Promise<{ ok: boolean; output: string }>;

export interface PatrolSchedulerDaemonOptions {
  patrolStore: ScheduledPatrolStore;
  inboxStore: AutomationInboxStore;
  executor: PatrolDaemonExecutor;
  useWorktree?: boolean;
  worktreeRootDir?: string;
  auditFilePath?: string;
  onDelivered?: (item: AutomationInboxItem) => void;
}

export interface PatrolDaemonStatus {
  running: boolean;
  inFlightIds: string[];
  lastTickAt?: number;
  totalRuns: number;
}

/**
 * Live background Cron Scheduler Daemon for PetPilot Scheduled Patrols.
 * Polls `ScheduledPatrolStore.findDueJobs()`, prevents concurrent duplicate execution
 * via an in-flight lock, executes patrols (optionally inside isolated Git Worktrees),
 * and delivers results straight to `AutomationInboxStore` + desktop notifications.
 */
export class PatrolSchedulerDaemon {
  private timer: NodeJS.Timeout | null = null;
  private inFlight = new Set<string>();
  private lastDispatchedMinute = new Map<string, string>();
  private lastTickAt?: number;
  private totalRuns = 0;

  constructor(private readonly opts: PatrolSchedulerDaemonOptions) {}

  start(intervalMs = 30_000): void {
    if (this.timer) return;
    const safeMs = Math.max(1000, intervalMs);
    this.timer = setInterval(() => {
      void this.tick().catch(() => {});
    }, safeMs);
    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getStatus(): PatrolDaemonStatus {
    return {
      running: Boolean(this.timer),
      inFlightIds: [...this.inFlight],
      lastTickAt: this.lastTickAt,
      totalRuns: this.totalRuns
    };
  }

  toggleJob(jobId: string, enabled: boolean): ScheduledPatrolJob | null {
    const existing = this.opts.patrolStore.listJobs().find((j) => j.id === jobId);
    if (!existing) return null;
    return this.opts.patrolStore.upsertJob({
      id: existing.id,
      name: existing.name,
      schedule: existing.scheduleInput,
      prompt: existing.prompt,
      workspaceDir: existing.workspaceDir,
      enabled,
      notifyChannel: existing.notifyChannel
    });
  }

  async runJobNow(
    jobId: string,
    override?: { useWorktree?: boolean }
  ): Promise<{ ok: boolean; item?: AutomationInboxItem; error?: string }> {
    const job = this.opts.patrolStore.listJobs().find((j) => j.id === jobId);
    if (!job) return { ok: false, error: `未找到巡检任务：${jobId}` };
    if (this.inFlight.has(job.id)) {
      return { ok: false, error: `巡检任务「${job.name}」正在运行中，请稍候。` };
    }
    this.inFlight.add(job.id);
    try {
      const { item } = await runPatrolJobIntoInbox(
        job,
        this.opts.patrolStore,
        this.opts.inboxStore,
        this.opts.executor,
        {
          useWorktree: override?.useWorktree ?? this.opts.useWorktree ?? false,
          worktreeRootDir: this.opts.worktreeRootDir,
          auditFilePath: this.opts.auditFilePath
        }
      );
      this.totalRuns += 1;
      this.opts.onDelivered?.(item);
      return { ok: item.outcome === 'ok', item };
    } catch (err: any) {
      return { ok: false, error: err?.message || String(err) };
    } finally {
      this.inFlight.delete(job.id);
    }
  }

  async tick(now = new Date()): Promise<AutomationInboxItem[]> {
    this.lastTickAt = now.getTime();
    const minuteKey = now.toISOString().slice(0, 16);
    const dueJobs = this.opts.patrolStore.findDueJobs(now);
    const delivered: AutomationInboxItem[] = [];
    for (const job of dueJobs) {
      if (this.inFlight.has(job.id)) continue;
      if (this.lastDispatchedMinute.get(job.id) === minuteKey) continue;
      this.lastDispatchedMinute.set(job.id, minuteKey);
      const res = await this.runJobNow(job.id);
      if (res.item) delivered.push(res.item);
    }
    return delivered;
  }
}
