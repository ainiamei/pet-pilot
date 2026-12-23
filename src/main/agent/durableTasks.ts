import fs from 'node:fs';
import { writeJsonAtomicSync } from '../store/atomicPersistence';
import { randomUUID } from 'node:crypto';
import {
  FOREGROUND_APPROVAL_MESSAGE,
  type AgentSession,
  type BackgroundTask,
  type BrowserProfile,
  type ChatMessage,
  type ChatQuickAction,
  type ExecutionMode,
  type RemoteProvider,
  type ResearchOptions
} from '../../shared/types';
import type { TerminalDetailReader } from '../store/terminalDetails';
import { checkRequestProblem } from './checkFollowUpGuard';
import { checkpointTarget } from '../../shared/checkpointTarget';
import type { QueueResult } from '../../shared/turnQueue';
import { parseSourceQuotes, assertQuoteMode, type TurnQuote } from '../../shared/sourceQuote';
import { validMentionPin, type MentionPin } from '../../shared/contextMention';
import {
  compatibleTurn,
  transferQueuedTurn,
  validTransfer,
  type QueueSteering,
  type SteeringTransfer
} from './queueSteering';
import { validPromptIdentity, type PromptIdentity } from './promptReceipt';
import {
  holdsCheckpoint,
  localTurn,
  pendingTurns,
  queuedTurn,
  queueHold,
  settleFollowers,
  updateQueuedTurn,
  validQueueChange,
  versioned
} from './queuedTurns';

export interface RemoteTaskOwner {
  provider: RemoteProvider;
  recipient: string;
  operator: string;
  profile?: BrowserProfile;
}
export interface TaskInput {
  imChoice?: NonNullable<ChatQuickAction['contactChoice']>;
  sessionId: string;
  workspaceDir?: string;
  label: string;
  source: BackgroundTask['source'];
  prompt: string;
  sourceContext?: string;
  sourceQuotes?: TurnQuote[];
  sourcePlanId?: string;
  mentionPin?: MentionPin;
  mentionCwd?: string;
  mode: ExecutionMode;
  requestedMode?: ExecutionMode;
  key?: string;
  // Separate from external-channel keys so an ordinary queued turn stays editable.
  promptIdentity?: PromptIdentity;
  attachments?: string[];
  browserProfile?: BrowserProfile;
  skillId?: string;
  research?: ResearchOptions;
  owner?: RemoteTaskOwner;
}
export type StoredTask = BackgroundTask &
  Omit<TaskInput, 'sessionId' | 'label' | 'source'> & {
    resume?: string;
    retries?: number;
    retryAt?: number;
    paused?: boolean;
    blockedBy?: { id: string; checkpoint?: string };
    confirmedCheckpoint?: string;
    steeringTransfer?: SteeringTransfer;
  };

const lanes = ['foreground', 'chat', 'background', 'research'] as const;
type TaskLane = (typeof lanes)[number];

export function taskLane(mode: ExecutionMode): TaskLane {
  if (mode === 'chat') return 'chat';
  if (mode === 'deep_research') return 'research';
  return mode === 'background' ? 'background' : 'foreground';
}

export function isolatedTask(mode: ExecutionMode) {
  return mode === 'background' || mode === 'deep_research';
}

function validPromptOwner(input: Partial<TaskInput>) {
  if (
    input.mentionPin !== undefined &&
    (!validMentionPin(input.mentionPin) ||
      input.source !== 'chat' ||
      input.owner ||
      input.sourceContext ||
      input.imChoice)
  )
    return false;
  if (input.sourceQuotes !== undefined) {
    if (!input.promptIdentity || !input.mode || !input.prompt?.trim()) return false;
    try {
      if (!parseSourceQuotes(input.sourceQuotes, input.sessionId)) return false;
      assertQuoteMode(input.mode, input.prompt);
    } catch {
      return false;
    }
  }
  return (
    input.promptIdentity === undefined ||
    (validPromptIdentity(input.promptIdentity) &&
      input.source === 'chat' &&
      !input.key &&
      !input.owner &&
      !input.sourceContext &&
      !input.imChoice)
  );
}

function safeAutomaticRetry(job: StoredTask, checkpoint: AgentSession['checkpoint']) {
  // A new process cannot inherit the original browser grant or a pending approval.
  if (
    checkpoint?.pageExport ||
    checkpoint?.weChatTarget ||
    checkpoint?.weChatDraft ||
    checkpoint?.weChatDispatch ||
    checkpoint?.desktopPermission
  )
    return false;
  if (!job.promptIdentity || !checkpoint) return !checkpoint?.actionAttempted;
  // An external action may already have its own journal entry when the
  // generic attempt flag has not yet been updated. Require a read-only state.
  return (
    checkpoint.actionAttempted === false &&
    !checkpoint.project?.receipts.some((row) => row.status !== 'missing') &&
    !checkpoint.workflow &&
    !checkpoint.handedOffAction &&
    !checkpoint.handedOffFields &&
    !checkpoint.weChatDispatch &&
    !checkpoint.imDispatches?.length &&
    !checkpoint.browserEffects?.length &&
    !checkpoint.browserEffectsNeedReview &&
    !checkpoint.fileOutputs?.length &&
    !checkpoint.removedFiles?.length &&
    !checkpoint.recentActions?.length &&
    !checkpoint.olderUnverifiedActions &&
    !checkpoint.operationIds?.length
  );
}

function replacesCheck(job: StoredTask) {
  return (
    job.confirmedCheckpoint && job.sourceQuotes?.some((quote) => 'kind' in quote && quote.kind === 'terminal')
  );
}

function retireWaiting(job: StoredTask) {
  return versioned(job, { status: 'cancelled', detail: '用户确认改做新任务，保留原有执行记录。' });
}

function validJob(item: unknown): item is StoredTask {
  if (!item || typeof item !== 'object') return false;
  const job = item as Partial<StoredTask>;
  return (
    typeof job.id === 'string' &&
    !!job.id &&
    typeof job.sessionId === 'string' &&
    !!job.sessionId &&
    typeof job.label === 'string' &&
    typeof job.prompt === 'string' &&
    validPromptOwner(job) &&
    validTransfer(job) &&
    typeof job.createdAt === 'number' &&
    typeof job.updatedAt === 'number' &&
    ['chat', 'schedule', 'event', 'remote'].includes(job.source ?? '') &&
    ['queued', 'running', 'waiting', 'completed', 'cancelled', 'failed'].includes(job.status ?? '') &&
    ['auto', 'chat', 'safe_code', 'plan', 'computer_use', 'deep_research', 'background'].includes(
      job.mode ?? ''
    ) &&
    (job.attachments === undefined ||
      (Array.isArray(job.attachments) && job.attachments.every((value) => typeof value === 'string'))) &&
    (job.paused === undefined || typeof job.paused === 'boolean') &&
    (job.resume === undefined || (typeof job.resume === 'string' && !!job.resume)) &&
    (job.queueVersion === undefined || typeof job.queueVersion === 'string') &&
    (job.blockedBy === undefined || typeof job.blockedBy?.id === 'string')
  );
}

function hasResult(job: BackgroundTask) {
  return job.status === 'completed' || job.status === 'failed';
}

/** A missing or damaged read receipt must not prevent loading the execution queue. */
function savedOutcome(job: StoredTask): BackgroundTask['outcome'] {
  const value = job.outcome;
  if (
    !hasResult(job) ||
    !value ||
    typeof value.id !== 'string' ||
    !value.id ||
    typeof value.unread !== 'boolean'
  )
    return;
  return {
    id: value.id,
    unread: value.unread,
    ...(typeof value.messageId === 'string' && value.messageId ? { messageId: value.messageId } : {})
  };
}

function newOutcome(job: StoredTask, reply?: ChatMessage): BackgroundTask['outcome'] {
  if (!hasResult(job)) return;
  // A failure before a reply (e.g. a missing workspace) still has an outcome,
  // but must not point to a different attempt or an unrelated conversation turn.
  const link =
    reply &&
    !reply.inherited &&
    reply.role === 'assistant' &&
    reply.executionId === job.id &&
    typeof reply.id === 'string' &&
    reply.id &&
    reply.id !== job.resume &&
    (job.status === 'completed'
      ? reply.runStatus === 'completed' || reply.runStatus === 'answered'
      : reply.requiresForegroundApproval ||
        reply.runStatus === 'failed' ||
        reply.runStatus === 'needs_verification' ||
        reply.runStatus === 'partially_completed');
  return { id: randomUUID(), unread: true, ...(link ? { messageId: reply.id } : {}) };
}

function isReadTarget(target: unknown): target is { id: string; sessionId: string; outcomeId: string } {
  return (
    !!target &&
    typeof target === 'object' &&
    'id' in target &&
    typeof target.id === 'string' &&
    !!target.id &&
    'sessionId' in target &&
    typeof target.sessionId === 'string' &&
    !!target.sessionId &&
    'outcomeId' in target &&
    typeof target.outcomeId === 'string' &&
    !!target.outcomeId
  );
}

export class DurableTasks {
  private jobs: StoredTask[];
  private timer?: ReturnType<typeof setInterval>;
  private wake?: ReturnType<typeof setImmediate>;
  private readonly starting = new Set<string>();
  private readonly transferring = new Set<string>();
  // Only retry the disk commit of a finished worker. The worker itself may have
  // already written a file or submitted a form.
  private readonly pendingResults = new Map<string, () => void>();
  private writeFailed = false;
  private active = new Map<ReturnType<typeof taskLane>, StoredTask>();

  constructor(
    private file: string,
    private deps: QueueSteering & {
      available: (job: StoredTask) => boolean;
      session: (id: string) => AgentSession | undefined;
      terminalDetails?: TerminalDetailReader;
      execute: (job: StoredTask) => Promise<AgentSession>;
      changed: (jobs: BackgroundTask[]) => void;
      stop: (job: StoredTask) => boolean | void;
      retireTakeover?: (sessionId: string, assistantId: string) => void;
    }
  ) {
    const stored: unknown = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
    if (!Array.isArray(stored) || !stored.every(validJob)) throw new Error('任务队列文件格式无效。');
    this.jobs = stored;
    const requestIds = new Set<string>();
    for (const job of this.jobs) {
      const requestId = job.promptIdentity?.requestId;
      if (requestId) {
        if (requestIds.has(requestId)) throw new Error('任务队列中存在重复的消息请求标识，已停止加载。');
        requestIds.add(requestId);
      }
      if (job.status !== 'running') continue;
      const reply = this.recover(job);
      this.jobs = this.finishCheckReplacement(job, this.jobs);
      job.outcome = newOutcome(job, reply);
      job.queueVersion = randomUUID();
      if (this.settled(job)) this.jobs = settleFollowers(this.jobs, job, this.checkpoint(job));
    }
    for (const job of this.jobs) {
      if (job.outcome !== undefined) job.outcome = savedOutcome(job);
      if ((job.status === 'queued' || job.status === 'waiting') && !job.queueVersion) {
        job.queueVersion = randomUUID();
      }
    }
    this.save(this.jobs);
  }

  list(): BackgroundTask[] {
    return this.jobs
      .map((job) => {
        const { id, sessionId, label, source, status, createdAt, updatedAt, detail, mode } = job;
        const queued = status === 'queued' && localTurn(job);
        return {
          id,
          sessionId,
          label,
          source,
          status,
          createdAt,
          updatedAt,
          detail: this.pendingResults.has(id) ? '执行已结束，正在重试保存结果。' : detail,
          lane: taskLane(mode),
          ...(job.outcome ? { outcome: { ...job.outcome } } : {}),
          ...(status === 'waiting' && job.resume ? { checkpointMessageId: job.resume } : {}),
          ...(status === 'queued' || status === 'running' || status === 'waiting'
            ? { queueVersion: job.queueVersion }
            : {}),
          ...(queued ? { queueHeld: Boolean(queueHold(job)) } : {})
        };
      })
      .reverse();
  }

  markTaskResultsRead(targets: unknown): boolean {
    if (!Array.isArray(targets) || !targets.length) return false;
    const byId = new Map(this.jobs.map((job) => [job.id, job]));
    const unread = new Set<StoredTask>();
    let matched = true;
    for (const target of targets) {
      if (!isReadTarget(target)) return false;
      const job = byId.get(target.id);
      if (
        !job ||
        !hasResult(job) ||
        job.sessionId !== target.sessionId ||
        job.outcome?.id !== target.outcomeId
      ) {
        matched = false;
      } else if (job.outcome.unread) {
        unread.add(job);
      }
    }
    if (!unread.size) return matched;
    try {
      // Do not version or re-order jobs for an acknowledgement. Publish only
      // after the same durable write as the rest of the queue has succeeded.
      this.save(
        this.jobs.map((job) =>
          unread.has(job) && job.outcome ? { ...job, outcome: { ...job.outcome, unread: false } } : job
        )
      );
      return matched;
    } catch {
      return false;
    }
  }

  getQueuedTurns(sessionId: unknown): QueueResult {
    if (typeof sessionId !== 'string' || !sessionId) return { ok: false, error: '请选择会话。' };
    const active = [...this.active.values()].find((job) => job.sessionId === sessionId);
    const session = active && this.deps.session(sessionId);
    const turns = pendingTurns(this.jobs, sessionId).map((job) => {
      const row = queuedTurn(job);
      if (row.canSteer && active && (!session || !compatibleTurn(job, session, active))) delete row.canSteer;
      return row;
    });
    return { ok: true, turns };
  }

  changeQueuedTurn(input: unknown): QueueResult {
    if (!validQueueChange(input)) return { ok: false, error: '排队消息或操作无效。' };
    if (this.transferring.has(input.id)) return { ok: false, error: '正在核对这条补充。' };
    if (input.action === 'steer' || input.action === 'checkSteering') {
      const job = pendingTurns(this.jobs, input.sessionId).find((row) => row.id === input.id);
      if (!job || job.queueVersion !== input.version)
        return { ok: false, error: '排队消息已变化，请核对最新队列。' };
      const active = [...this.active.values()].find(
        (row) =>
          row.sessionId === input.sessionId &&
          !this.starting.has(row.id) &&
          !this.pendingResults.has(row.id) &&
          this.jobs.includes(row)
      );
      this.transferring.add(job.id);
      try {
        transferQueuedTurn(
          job,
          input,
          this.deps.session(input.sessionId),
          active,
          this.deps,
          (previous, next) => {
            if (!this.jobs.includes(previous)) throw new Error('这条排队消息已变化。');
            this.save(this.jobs.map((row) => (row === previous ? next : row)));
          }
        );
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : '无法保存排队消息，请核对最新队列。'
        };
      } finally {
        this.transferring.delete(job.id);
      }
      this.requestDrain();
      return this.getQueuedTurns(input.sessionId);
    }
    let next: ReturnType<typeof updateQueuedTurn>;
    try {
      const session = this.deps.session(input.sessionId);
      next = updateQueuedTurn(this.jobs, input, session);
      if ((input.action === 'edit' || input.action === 'release') && !('refreshed' in next)) {
        const candidate = next.find((job) => job.id === input.id);
        if (candidate && !candidate.resume) {
          const issue = checkRequestProblem(session, candidate, this.deps.terminalDetails);
          if (issue) return { ok: false, error: issue };
        }
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : '队列已变化，请重新核对。' };
    }
    try {
      if ('refreshed' in next) {
        this.save(next.refreshed);
        return { ok: false, error: '检查点已变化，已刷新队列。请核对最新任务后再确认。' };
      }
      this.save(next);
    } catch {
      return { ok: false, error: '无法保存队列，本次操作未生效。请检查磁盘空间后重试。' };
    }
    this.requestDrain();
    return this.getQueuedTurns(input.sessionId);
  }

  private matchPrompt(identity: PromptIdentity) {
    if (!validPromptIdentity(identity)) throw new Error('消息请求标识无效。');
    const job = this.jobs.find((item) => item.promptIdentity?.requestId === identity.requestId);
    if (job && job.promptIdentity?.digest !== identity.digest)
      throw new Error('该请求标识已用于不同的消息或目标。请核对原请求，避免重复执行。');
    return job;
  }

  promptReceipt(identity: PromptIdentity) {
    const job = this.matchPrompt(identity);
    if (!job) return;
    const session = this.deps.session(job.sessionId);
    return {
      ok: true,
      recovered: true,
      requestId: identity.requestId,
      sessionId: job.sessionId,
      executionId: job.id,
      status: job.status,
      ...(job.status === 'queued' && { queueHeld: Boolean(queueHold(job)) }),
      ...(job.status === 'cancelled' &&
        job.steeringTransfer && { steeredTo: job.steeringTransfer.assistantMessageId }),
      ...(job.detail && { detail: job.detail }),
      ...(session?.id === job.sessionId ? { session: structuredClone(session) } : { sessionMissing: true })
    };
  }

  assertCapacity() {
    if (this.jobs.filter((job) => ['queued', 'running', 'waiting'].includes(job.status)).length >= 100)
      throw new Error('任务队列已满。');
  }

  enqueue(input: TaskInput): StoredTask {
    if (!validPromptOwner(input)) throw new Error('无效的本地消息请求。');
    if (input.promptIdentity) {
      const existing = this.matchPrompt(input.promptIdentity);
      if (existing) return existing;
      if (input.sourceQuotes?.length) {
        const issue = checkRequestProblem(
          this.deps.session(input.sessionId),
          input,
          this.deps.terminalDetails
        );
        if (issue) throw new Error(issue);
      }
      input = {
        ...input,
        promptIdentity: { ...input.promptIdentity },
        ...(input.sourceQuotes && { sourceQuotes: structuredClone(input.sourceQuotes) })
      };
    }
    const prior = input.key && this.jobs.find((job) => job.key === input.key);
    if (prior) return prior;
    this.assertCapacity();
    const at = Date.now();
    const job: StoredTask = {
      ...input,
      id: randomUUID(),
      status: 'queued',
      createdAt: at,
      updatedAt: at,
      queueVersion: randomUUID()
    };
    delete job.outcome;
    this.save([...this.jobs, job]);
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
  ownsSession(id: string) {
    return this.jobs.some(
      (job) => job.sessionId === id && ['queued', 'running', 'waiting'].includes(job.status)
    );
  }
  hasExternalOwner(id: string) {
    return this.jobs.some(
      (job) =>
        job.sessionId === id && job.source !== 'chat' && ['queued', 'running', 'waiting'].includes(job.status)
    );
  }
  knows(key: string) {
    return this.jobs.some((job) => job.key === key);
  }
  forOwner(owner: RemoteTaskOwner) {
    return this.jobs
      .filter(
        (job) =>
          job.owner?.provider === owner.provider &&
          job.owner.recipient === owner.recipient &&
          job.owner.operator === owner.operator &&
          job.owner.profile === owner.profile
      )
      .slice()
      .reverse();
  }

  /** A later chat reply in this conversation does not own an older checkpoint. */
  private checkpointOwner(sessionId: string, assistantId: string, automatic: boolean) {
    if (typeof sessionId !== 'string' || !sessionId || typeof assistantId !== 'string' || !assistantId)
      return;
    const session = this.deps.session(sessionId);
    const checkpoint = session?.checkpoint;
    if (session?.id !== sessionId || checkpoint?.assistantMessageId !== assistantId) return;
    const reply = checkpointTarget(session);
    if (!reply) return;
    if (automatic && (reply.runStatus !== 'awaiting_user' || checkpoint.takeoverGate?.surface !== 'browser'))
      return;
    if (reply.executionId === undefined) {
      // A cancelled job is still an owner even when its lane has become idle.
      if (
        this.ownsSession(sessionId) ||
        this.jobs.some((item) => item.sessionId === sessionId && item.resume === assistantId)
      )
        return;
      return 'legacy' as const;
    }
    const job = this.jobs.find((item) => item.id === reply.executionId && item.sessionId === sessionId);
    if (!job || this.sessionProblem(job, session) || this.result(session, job)?.id !== assistantId) return;
    if (job.status === 'waiting' && job.resume === assistantId) return job;
    if (
      !automatic &&
      job.status === 'cancelled' &&
      localTurn(job) &&
      reply.runStatus === 'stopped' &&
      !reply.interruptedOnShutdown
    )
      return job;
  }

  canReopenCheckpoint(sessionId: string, assistantId: string) {
    return Boolean(this.checkpointOwner(sessionId, assistantId, false));
  }

  resume(
    sessionId: string,
    assistantId: string,
    options: { automatic?: boolean; legacy?: () => boolean } = {}
  ): boolean {
    const job = this.checkpointOwner(sessionId, assistantId, options.automatic === true);
    if (!job) return false;
    if (job === 'legacy') return options.legacy?.() ?? false;
    if (this.jobs.some((item) => item.sessionId === sessionId && item.status === 'running'))
      throw new Error('请等待当前任务结束。');
    this.change(job, 'queued', undefined, {
      resume: assistantId,
      retryAt: undefined,
      paused: undefined,
      blockedBy: undefined
    });
    this.requestDrain();
    return true;
  }

  private matchesStop(job: StoredTask, target: unknown): boolean {
    if (
      !target ||
      typeof target !== 'object' ||
      !('sessionId' in target) ||
      target.sessionId !== job.sessionId
    )
      return false;
    if ('queueVersion' in target) {
      return (
        !('assistantMessageId' in target) && !!job.queueVersion && target.queueVersion === job.queueVersion
      );
    }
    // The running message can arrive before the first task list during startup.
    if (job.status !== 'running' || !('assistantMessageId' in target)) return false;
    const reply = this.result(this.deps.session(job.sessionId), job);
    return reply?.runStatus === 'running' && !!reply.id && reply.id === target.assistantMessageId;
  }

  cancel(id: string, target?: unknown): boolean {
    const job = this.jobs.find((item) => item.id === id);
    if (
      !job ||
      this.transferring.has(id) ||
      this.pendingResults.has(id) ||
      (target !== undefined && !this.matchesStop(job, target))
    )
      return false;
    if (job.status === 'running' && job.id === this.active.get(taskLane(job.mode))?.id) {
      if (this.starting.delete(id)) this.change(job, 'cancelled');
      else if (this.deps.stop(job) === false) return false;
      return true;
    } else if (job.status === 'queued' || job.status === 'waiting') {
      this.change(job, 'cancelled', undefined, { steeringTransfer: undefined });
      this.requestDrain();
      return true;
    }
    return false;
  }

  revokeRule(ruleId: string) {
    for (const job of this.jobs.filter(
      (entry) => entry.source === 'event' && entry.key?.startsWith(`event:${ruleId}:`)
    ))
      this.cancel(job.id);
  }

  private checkpoint(job: StoredTask) {
    const session = this.deps.session(job.sessionId);
    if (session?.id !== job.sessionId) return;
    const target = session?.checkpoint?.assistantMessageId;
    return target && target === this.result(session, job)?.id ? target : undefined;
  }

  // Validation can still fail after the queue commit, before the worker replaces
  // the old checkpoint. Keep the old owner resumable until the session confirms
  // the switch. Apply the same decision on restart after a lost result.
  private finishCheckReplacement(job: StoredTask, jobs: StoredTask[]) {
    if (!replacesCheck(job)) return jobs;
    const session = this.deps.session(job.sessionId);
    if (!session || session.checkpoint?.assistantMessageId === job.confirmedCheckpoint) return jobs;
    return jobs.map((older) =>
      older.sessionId === job.sessionId &&
      older.status === 'waiting' &&
      older.resume === job.confirmedCheckpoint
        ? retireWaiting(older)
        : older
    );
  }

  private change(
    job: StoredTask,
    status: StoredTask['status'],
    detail?: string,
    patch: Partial<StoredTask> = {},
    reply?: ChatMessage
  ) {
    const next = versioned(job, { ...patch, status, detail });
    next.outcome = newOutcome(next, reply);
    const settles =
      status === 'failed' || (status !== 'queued' && (job.status === 'running' || job.resume || job.retries));
    const checkpoint = settles ? this.checkpoint(job) : undefined;
    const commit = () => {
      // Rebuild from current rows on every attempt to preserve concurrent edits.
      const jobs = this.jobs.map((entry) => (entry.id === job.id ? next : entry));
      const updated = job.status === 'running' ? this.finishCheckReplacement(job, jobs) : jobs;
      this.save(settles ? settleFollowers(updated, next, checkpoint) : updated);
    };
    if (job.status !== 'running') return commit();
    this.pendingResults.set(job.id, commit);
    this.flushResults();
  }

  private flushResults(): boolean {
    for (const [id, commit] of this.pendingResults) {
      this.pendingResults.delete(id);
      try {
        commit();
      } catch (error) {
        this.pendingResults.set(id, commit);
        this.reportWriteFailure(error);
        return false;
      }
    }
    return true;
  }

  private reportWriteFailure(error: unknown) {
    if (this.writeFailed) return;
    this.writeFailed = true;
    console.error('Task queue write failed, will retry before dispatch', error);
    this.publish();
  }

  private save(jobs: StoredTask[]) {
    // Side effects can only start after the new queue is on disk. A failed
    // write leaves both the pending rows and every previously issued version intact.
    writeJsonAtomicSync(this.file, jobs, { durable: true, backup: false, pretty: false });
    const previous = this.jobs;
    this.jobs = jobs;
    this.writeFailed = false;
    // Disarm after the queue commit, including when another task replaces
    // the waiting one. A failed write must leave the original wait intact.
    if (this.deps.retireTakeover) {
      const waiting = new Map(
        jobs.filter((job) => job.status === 'waiting').map((job) => [job.id, job.resume])
      );
      for (const job of previous) {
        if (job.status !== 'waiting' || !job.resume || waiting.get(job.id) === job.resume) continue;
        try {
          this.deps.retireTakeover(job.sessionId, job.resume);
        } catch (error) {
          console.error('Could not dismiss the old takeover request', error);
        }
      }
    }
    this.publish();
  }

  private publish() {
    try {
      this.deps.changed(this.list());
    } catch (error) {
      console.error('Could not publish task queue update', error);
    }
  }

  private settled(job: StoredTask) {
    return job.status !== 'queued' && job.status !== 'running';
  }

  private recover(job: StoredTask) {
    const session = this.deps.session(job.sessionId);
    const problem = this.sessionProblem(job, session);
    if (problem) {
      Object.assign(job, { status: 'failed', detail: problem, updatedAt: Date.now() });
      return;
    }
    const result = this.result(session, job);
    if (result?.requiresForegroundApproval === true) {
      // The session can reach disk before the final queue update. Keep its
      // checkpoint as evidence, without offering another isolated execution.
      job.status = 'failed';
      job.detail = FOREGROUND_APPROVAL_MESSAGE;
      delete job.resume;
      return result;
    }
    if (result?.runStatus === 'completed' || result?.runStatus === 'answered') {
      job.status = 'completed';
      return result;
    }
    if (result?.runStatus === 'stopped' && !result.interruptedOnShutdown) {
      job.status = 'cancelled';
      return;
    }
    const checkpoint = session?.checkpoint;
    if (result && checkpoint?.assistantMessageId === result.id) {
      job.resume = result.id;
      const interrupted = result.runStatus === 'running' || result.interruptedOnShutdown;
      job.status = interrupted && safeAutomaticRetry(job, checkpoint) ? 'queued' : 'waiting';
      job.detail =
        job.status === 'waiting' ? '应用中断。继续前会重新核对已发出的操作。' : '应用中断，待恢复。';
    } else if (job.promptIdentity) {
      // A persisted running row alone cannot prove that a submit or command
      // never reached its destination. Do not replay after an ambiguous crash.
      job.status = 'failed';
      job.detail = '上次任务中断，无法确认执行结果。为避免重复执行，已停止自动重试，请核对原会话记录。';
    } else if (!result || result.runStatus === 'running') {
      job.status = 'queued';
    } else {
      job.status = 'failed';
    }
    return result;
  }

  private result(session: AgentSession | undefined, job: StoredTask) {
    if (session?.id !== job.sessionId) return;
    return session.messages
      .slice()
      .reverse()
      .find((entry) => entry.role === 'assistant' && entry.executionId === job.id);
  }

  private sessionProblem(job: StoredTask, session: AgentSession | undefined): string | undefined {
    if (!session) return '任务的原会话已丢失。请从原始输入重新派单。';
    if (job.workspaceDir !== undefined && job.workspaceDir !== session.workspaceDir)
      return '任务目录已变更。请核对目录后重新派单。';
  }

  private drain() {
    if (!this.flushResults()) return;
    for (const lane of lanes) {
      if (this.active.has(lane)) continue;
      const job = this.jobs.find(
        (entry, index) =>
          entry.status === 'queued' &&
          !queueHold(entry) &&
          taskLane(entry.mode) === lane &&
          (entry.retryAt ?? 0) <= Date.now() &&
          ![...this.active.values()].some((active) => active.sessionId === entry.sessionId) &&
          !this.jobs
            .slice(0, index)
            .some(
              (older) =>
                older.sessionId === entry.sessionId &&
                older.status === 'queued' &&
                !(
                  queueHold(older) === 'predecessor' &&
                  localTurn(entry) &&
                  !entry.resume &&
                  !holdsCheckpoint(entry)
                )
            ) &&
          this.deps.available(entry)
      );
      if (!job) continue;
      try {
        this.launch(job, lane);
      } catch (error) {
        // The regular scheduler tick will retry. No side effect has started.
        this.reportWriteFailure(error);
        return;
      }
    }
  }

  private launch(job: StoredTask, lane: TaskLane) {
    const session = this.deps.session(job.sessionId);
    const problem =
      this.sessionProblem(job, session) ??
      (job.resume ? undefined : checkRequestProblem(session, job, this.deps.terminalDetails));
    if (problem) {
      this.change(job, 'failed', problem);
      return;
    }
    const checkpoint = session?.checkpoint?.assistantMessageId;
    if (job.resume && job.resume !== this.checkpoint(job)) {
      this.change(job, 'failed', '原检查点已失效，已停止恢复。');
      return;
    }
    if (job.imChoice && !job.resume) {
      const latest = session?.messages.at(-1);
      if (
        !latest ||
        latest.role !== 'assistant' ||
        latest.runStatus === 'running' ||
        job.key !== 'contact-choice:' + job.sessionId + ':' + latest.id ||
        (checkpoint && checkpoint !== latest.id) ||
        session?.tabHandoffOrigin ||
        session?.checkpoint?.restricted ||
        session?.checkpoint?.imDispatches?.some((entry) => !entry.verified) ||
        session?.checkpoint?.weChatDispatch
      ) {
        this.change(job, 'failed', '原联系人选择已过期，请核对最新会话。');
        return;
      }
    }
    const replacing = holdsCheckpoint(job) && checkpoint;
    const prior =
      replacing &&
      this.jobs.find(
        (older) =>
          older.sessionId === job.sessionId &&
          older.id !== job.id &&
          localTurn(older) &&
          (older.resume === checkpoint || this.result(session, older)?.id === checkpoint)
      );
    if (replacing && !job.imChoice && checkpoint !== job.confirmedCheckpoint) {
      this.change(job, 'queued', undefined, { blockedBy: { id: prior ? prior.id : checkpoint, checkpoint } });
      return;
    }

    const active = versioned(job, { status: 'running', detail: undefined });
    const jobs = this.jobs.map((older) => {
      if (older.id === job.id) return active;
      if (!replacing || older.sessionId !== job.sessionId) return older;
      if (older === prior && older.status === 'waiting') {
        return replacesCheck(job) ? older : retireWaiting(older);
      }
      if (older.status === 'queued' && older.blockedBy?.checkpoint === checkpoint) {
        return versioned(older, { blockedBy: { id: older.blockedBy.id } });
      }
      return older;
    });
    this.active.set(lane, active);
    this.starting.add(active.id);
    try {
      this.save(jobs);
    } catch (error) {
      this.active.delete(lane);
      this.starting.delete(active.id);
      throw error;
    }
    void this.execute(active)
      .catch((error) => {
        console.error('Unexpected error processing task result', error);
        this.change(active, 'failed', '任务结果异常，请核对执行记录。');
      })
      .finally(() => {
        this.active.delete(lane);
        this.requestDrain();
      });
  }

  private async execute(job: StoredTask) {
    await Promise.resolve();
    if (!this.starting.delete(job.id)) return;
    if (job.resume && job.resume !== this.checkpoint(job)) {
      this.change(job, 'failed', '原检查点已失效，已停止恢复。');
      return;
    }
    const previous = job.retries ? this.result(this.deps.session(job.sessionId), job)?.id : job.resume;
    const finish = (status: 'completed' | 'failed', reply?: ChatMessage, detail?: string) => {
      const patch = reply?.requiresForegroundApproval ? { resume: undefined } : {};
      this.change(job, status, detail, patch, reply?.id === previous ? undefined : reply);
    };
    let session: AgentSession;
    try {
      session = await this.deps.execute(job);
    } catch {
      const reply = this.result(this.deps.session(job.sessionId), job);
      if (reply?.requiresForegroundApproval === true) {
        finish('failed', reply, FOREGROUND_APPROVAL_MESSAGE);
        return;
      }
      const resume = this.checkpoint(job);
      if (resume) this.change(job, 'waiting', '运行中断，请核对检查点。', { resume });
      else finish('failed', reply, '任务执行中断。');
      return;
    }
    const reply = this.result(session, job);
    const ownCheckpoint =
      reply && session.checkpoint?.assistantMessageId === reply.id ? session.checkpoint : undefined;
    if (reply?.requiresForegroundApproval === true) {
      finish('failed', reply, FOREGROUND_APPROVAL_MESSAGE);
    } else if (reply?.runStatus === 'completed' || reply?.runStatus === 'answered')
      finish('completed', reply);
    else if (reply?.runStatus === 'stopped') this.change(job, 'cancelled');
    else if (
      reply?.runStatus === 'failed' &&
      reply.retryable &&
      safeAutomaticRetry(job, ownCheckpoint) &&
      (job.retries ?? 0) < 2
    ) {
      const retries = (job.retries ?? 0) + 1;
      this.change(job, 'queued', '连接中断。只读任务将自动重试。', {
        retries,
        retryAt: Date.now() + 8000 * retries,
        resume: ownCheckpoint?.assistantMessageId
      });
    } else if (ownCheckpoint) {
      this.change(job, 'waiting', ownCheckpoint.reason, { resume: ownCheckpoint.assistantMessageId });
    } else if (reply?.runStatus === 'needs_verification') {
      finish('failed', reply, '交付已保留，有待确认项。');
    } else finish('failed', reply, '没有可继续的检查点。');
  }
}
