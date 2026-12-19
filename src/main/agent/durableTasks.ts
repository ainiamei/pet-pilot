import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AgentSession, BackgroundTask, BrowserProfile, ChatQuickAction, ExecutionMode, RemoteProvider, ResearchOptions } from '../../shared/types';
import { imagePreviewIntent } from './imageRequests';

export interface RemoteTaskOwner { provider: RemoteProvider; recipient: string; operator: string; profile?: BrowserProfile; }
export interface TaskInput {
  imChoice?: NonNullable<ChatQuickAction['contactChoice']>;
  sessionId: string;
  workspaceDir?: string;
  label: string;
  source: BackgroundTask['source'];
  prompt: string;
  sourceContext?: string;
  mode: ExecutionMode;
  key?: string;
  attachments?: string[];
  browserProfile?: BrowserProfile;
  skillId?: string;
  research?: ResearchOptions;
  owner?: RemoteTaskOwner;
}
export type StoredTask = BackgroundTask & Omit<TaskInput, 'sessionId' | 'label' | 'source'> & { resume?: string; retries?: number; retryAt?: number };

const lanes = ['foreground', 'chat', 'background', 'research'] as const;
type TaskLane = typeof lanes[number];

export function taskLane(mode: ExecutionMode): TaskLane {
  if (mode === 'chat') return 'chat';
  if (mode === 'deep_research') return 'research';
  return mode === 'background' ? 'background' : 'foreground';
}

export function isolatedTask(mode: ExecutionMode) {
  return mode === 'background' || mode === 'deep_research';
}

export class DurableTasks {
  private jobs: StoredTask[];
  private timer?: ReturnType<typeof setInterval>;
  private wake?: ReturnType<typeof setImmediate>;
  private active = new Map<ReturnType<typeof taskLane>, StoredTask>();

  constructor(private file: string, private deps: {
    available: (job: StoredTask) => boolean;
    session: (id: string) => AgentSession | undefined;
    execute: (job: StoredTask) => Promise<AgentSession>;
    changed: (jobs: BackgroundTask[]) => void;
    stop: (job: StoredTask) => void;
  }) {
    this.jobs = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
    if (!Array.isArray(this.jobs)) throw new Error('任务队列文件格式无效。');
    for (const job of this.jobs) if (job.status === 'running') this.recover(job);
    this.save();
  }

  list(): BackgroundTask[] {
    return this.jobs.map(({ id, sessionId, label, source, status, createdAt, updatedAt, detail, mode }) =>
      ({ id, sessionId, label, source, status, createdAt, updatedAt, detail, lane: taskLane(mode) })).reverse();
  }

  enqueue(input: TaskInput): StoredTask {
    const prior = input.key && this.jobs.find((job) => job.key === input.key);
    if (prior) return prior;
    if (this.jobs.filter((job) => ['queued', 'running', 'waiting'].includes(job.status)).length >= 100) throw new Error('任务队列已满。');
    const at = Date.now();
    const job: StoredTask = { ...input, id: randomUUID(), status: 'queued', createdAt: at, updatedAt: at };
    this.jobs.push(job);
    this.save();
    this.requestDrain();
    return job;
  }

  start() {
    this.timer ??= setInterval(() => this.drain(), 750);
    this.requestDrain();
  }

  close() {
    clearInterval(this.timer);
    clearImmediate(this.wake);
    this.timer = undefined;
    this.wake = undefined;
  }

  private requestDrain() {
    if (!this.timer || this.wake) return;
    this.wake = setImmediate(() => {
      this.wake = undefined;
      if (this.timer) this.drain();
    });
  }
  ownsSession(id: string) { return this.jobs.some((job) => job.sessionId === id && ['queued', 'running', 'waiting'].includes(job.status)); }
  hasExternalOwner(id: string) {
    return this.jobs.some((job) => job.sessionId === id && job.source !== 'chat' && ['queued', 'running', 'waiting'].includes(job.status));
  }
  knows(key: string) { return this.jobs.some((job) => job.key === key); }
  forOwner(owner: RemoteTaskOwner) {
    return this.jobs.filter((job) => job.owner?.provider === owner.provider && job.owner.recipient === owner.recipient &&
      job.owner.operator === owner.operator && job.owner.profile === owner.profile).slice().reverse();
  }

  resume(sessionId: string, assistantId: string): boolean {
    const job = this.jobs.find((item) => item.sessionId === sessionId && item.status === 'waiting' && item.resume === assistantId);
    if (!job) return false;
    const session = this.deps.session(sessionId);
    if (session?.checkpoint?.assistantMessageId !== assistantId) throw new Error('任务检查点已变化。');
    this.change(job, 'queued');
    this.requestDrain();
    return true;
  }

  cancel(id: string) {
    const job = this.jobs.find((item) => item.id === id);
    if (!job) return;
    if (job === this.active.get(taskLane(job.mode))) this.deps.stop(job);
    else if (job.status === 'queued' || job.status === 'waiting') this.change(job, 'cancelled');
  }

  revokeRule(ruleId: string) {
    for (const job of this.jobs.filter((entry) => entry.source === 'event' && entry.key?.startsWith(`event:${ruleId}:`))) this.cancel(job.id);
  }

  private change(job: StoredTask, status: StoredTask['status'], detail?: string) {
    Object.assign(job, { status, detail, updatedAt: Date.now() });
    this.save();
  }

  private save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = this.file + '.tmp';
    const descriptor = fs.openSync(temporary, 'w', 0o600);
    try { fs.writeFileSync(descriptor, JSON.stringify(this.jobs)); fs.fsyncSync(descriptor); }
    finally { fs.closeSync(descriptor); }
    fs.renameSync(temporary, this.file);
    this.deps.changed(this.list());
  }

  private recover(job: StoredTask) {
    const session = this.deps.session(job.sessionId);
    const problem = this.sessionProblem(job, session);
    if (problem) {
      Object.assign(job, { status: 'failed', detail: problem, updatedAt: Date.now() });
      return;
    }
    const result = this.result(session, job);
    if (result?.runStatus === 'completed' || result?.runStatus === 'answered') {
      job.status = 'completed';
      return;
    }
    const checkpoint = session?.checkpoint;
    if (result && checkpoint?.assistantMessageId === result.id) {
      job.resume = result.id;
      job.status = checkpoint.actionAttempted || result.runStatus === 'awaiting_user' ? 'waiting' : 'queued';
      job.detail = job.status === 'waiting' ? '应用中断。继续前会重新核对已发出的操作。' : '应用中断，待恢复。';
    } else if (!result || result.runStatus === 'running') {
      job.status = 'queued';
    } else {
      job.status = 'failed';
    }
  }

  private result(session: AgentSession | undefined, job: StoredTask) {
    return session?.messages.slice().reverse().find((entry) => entry.role === 'assistant' && entry.executionId === job.id);
  }

  private sessionProblem(job: StoredTask, session: AgentSession | undefined): string | undefined {
    if (!session) return '任务的原会话已丢失。请从原始输入重新派单。';
    if (job.workspaceDir !== undefined && job.workspaceDir !== session.workspaceDir) return '任务目录已变更。请核对目录后重新派单。';
  }

  private drain() {
    for (const lane of lanes) {
      if (this.active.has(lane)) continue;
      const job = this.jobs.find((entry, index) => entry.status === 'queued' && taskLane(entry.mode) === lane &&
        (entry.retryAt ?? 0) <= Date.now() && ![...this.active.values()].some((active) => active.sessionId === entry.sessionId) &&
        !this.jobs.slice(0, index).some((older) => older.sessionId === entry.sessionId && older.status === 'queued') &&
        this.deps.available(entry));
      if (job) this.launch(job, lane);
    }
  }

  private launch(job: StoredTask, lane: ReturnType<typeof taskLane>) {
    const problem = this.sessionProblem(job, this.deps.session(job.sessionId));
    if (problem) {
      this.change(job, 'failed', problem);
      return;
    }
    if (job.source === 'chat' && job.mode !== 'chat' && !job.resume && !imagePreviewIntent(job)) {
      for (const older of this.jobs) {
        if (older.sessionId !== job.sessionId || older.source !== 'chat' || older.status !== 'waiting') continue;
        older.status = 'cancelled';
        older.updatedAt = Date.now();
        older.detail = '用户在同会话中发起了新任务，保留原有执行记录。';
      }
    }
    this.active.set(lane, job);
    this.change(job, 'running');
    void Promise.resolve().then(() => this.deps.execute(job)).then((session) => {
      const reply = this.result(session, job);
      if (reply?.runStatus === 'completed' || reply?.runStatus === 'answered') this.change(job, 'completed');
      else if (reply?.runStatus === 'stopped') this.change(job, 'cancelled');
      else if (reply?.runStatus === 'failed' && reply.retryable && !session.checkpoint?.actionAttempted && (job.retries ?? 0) < 2) {
        job.retries = (job.retries ?? 0) + 1;
        job.retryAt = Date.now() + 8000 * job.retries;
        job.resume = session.checkpoint?.assistantMessageId;
        this.change(job, 'queued', '连接中断。只读任务将自动重试。');
      }
      else if (reply && session.checkpoint?.assistantMessageId === reply.id) {
        job.resume = reply.id;
        this.change(job, 'waiting', session.checkpoint.reason);
      } else if (reply?.runStatus === 'needs_verification') {
        this.change(job, 'failed', '交付已保留，有待确认项。');
      } else this.change(job, 'failed', '没有可继续的检查点。');
    }).catch(() => {
      const session = this.deps.session(job.sessionId);
      const reply = this.result(session, job);
      if (reply && session?.checkpoint?.assistantMessageId === reply.id) {
        job.resume = reply.id;
        this.change(job, 'waiting', '运行中断，请核对检查点。');
      } else this.change(job, 'failed', '任务执行中断。');
    }).finally(() => {
      this.active.delete(lane);
      this.requestDrain();
    });
  }
}
