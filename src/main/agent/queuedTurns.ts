import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mentionsIn } from '../../shared/contextMention';
import { isSessionId } from '../../shared/sessionHistory';
import type { QueueChange, QueuedTurn } from '../../shared/turnQueue';
import type { AgentSession } from '../../shared/types';
import type { StoredTask, TaskInput } from './durableTasks';
import { notesForTurn } from './presentationNotes';
import { namedSources } from './namedSources';
import { industryRequest } from '../manufacturing/intent';
import { cadRequest } from '../cad/cadIntent';
import { isWordRequest } from './wordRequest';
import { resolveMentionInput } from './contextMentions';
import {
  delimitedImageLookup,
  isLiteralQuestion,
  isMentionQuestion,
  isOrdinaryChat,
  terminalQuestion
} from './quickChat';
import { assertQuoteMode, sourceQuoteLabel } from '../../shared/sourceQuote';
import {
  directImageDescription,
  imagePreviewIntent,
  imageRevisionIntent,
  selectGeneratedImage
} from './imageRequests';

/** Reuse initial routing when a prompt changes, without moving the task to a different workspace. */
export function chatMode(input: Omit<TaskInput, 'sessionId'>, session?: AgentSession) {
  const mode = input.requestedMode ?? input.mode;
  if (input.source !== 'chat' || notesForTurn({ ...input, mode })) return mode;
  if (mode === 'plan' || /^\/plan(?:\s|$)/i.test(input.prompt.trim())) return 'plan';
  if (
    mode === 'auto' &&
    !input.skillId &&
    !input.sourceContext &&
    !input.sourceQuotes?.length &&
    !input.mentionPin &&
    (industryRequest(input.prompt, input.attachments) ||
      isWordRequest(input.prompt, input.attachments, session?.messages.at(-1)) ||
      cadRequest(input.prompt, input.attachments, session?.messages.at(-1)))
  )
    return mode;
  if (
    (mode === 'auto' ||
      ((mode === 'safe_code' || mode === 'computer_use') &&
        input.sourceQuotes?.some(
          (quote) => 'kind' in quote && quote.kind === 'terminal' && quote.followUp
        ))) &&
    !input.skillId &&
    !input.sourceContext &&
    !input.imChoice &&
    !input.sourcePlanId &&
    !input.research &&
    terminalQuestion(input)
  )
    return 'chat';
  if (mode === 'auto' && session?.tabHandoffOrigin) return 'computer_use';
  const request = { ...input, mode };
  const command =
    !input.mentionPin &&
    !input.sourceQuotes?.length &&
    (directImageDescription(request) !== undefined ||
      imagePreviewIntent(request) ||
      (session && imageRevisionIntent(request) && selectGeneratedImage(session.messages, { open: false })) ||
      /^\/search(?:\s|$)/i.test(input.prompt));
  if (mode === 'chat' && (command || input.skillId)) return 'auto';
  if (
    mode !== 'auto' ||
    command ||
    input.skillId ||
    input.sourceContext ||
    session?.goal ||
    session?.plan?.some((step) => step.status !== 'done')
  )
    return mode;
  const standalone = !input.imChoice && !input.sourcePlanId && !input.research;
  if (input.attachments?.length) {
    return standalone && !session?.checkpoint && delimitedImageLookup(input) ? 'chat' : mode;
  }
  if (
    standalone &&
    !session?.checkpoint &&
    !input.sourceQuotes?.length &&
    !input.mentionPin &&
    namedSources(input.prompt)
  ) {
    return mode;
  }
  if (
    (standalone && isLiteralQuestion(input)) ||
    isOrdinaryChat(input.prompt, Boolean(input.sourceQuotes?.length)) ||
    (input.mentionPin && isMentionQuestion(input.prompt))
  )
    return 'chat';
  return mode;
}

export function localTurn(job: StoredTask): boolean {
  return job.source === 'chat' && !job.owner && !job.sourceContext;
}

export function holdsCheckpoint(job: StoredTask): boolean {
  return (
    localTurn(job) &&
    !job.resume &&
    job.mode !== 'chat' &&
    (Boolean(job.mentionPin || job.sourceQuotes?.length) || !imagePreviewIntent(job))
  );
}

export function editable(job: StoredTask) {
  return (
    !job.steeringTransfer &&
    !job.resume &&
    !job.retries &&
    !job.retryAt &&
    !job.imChoice &&
    !job.sourcePlanId &&
    !job.key &&
    !job.research?.approvedQueries?.length
  );
}

/** Only convert a plain message. References and execution options must never be silently discarded. */
export function canSteer(job: StoredTask): boolean {
  return (
    localTurn(job) &&
    editable(job) &&
    !job.blockedBy &&
    !job.confirmedCheckpoint &&
    !job.skillId &&
    !job.attachments?.length &&
    !job.sourceQuotes?.length &&
    !job.mentionPin &&
    !job.mentionCwd &&
    !job.research &&
    job.mode !== 'background' &&
    job.mode !== 'deep_research' &&
    job.prompt.length > 0 &&
    job.prompt.length <= 4000 &&
    job.prompt.trim() === job.prompt &&
    !job.prompt.includes('\0') &&
    !job.prompt.startsWith('/') &&
    !mentionsIn(job.prompt)
  );
}

export function versioned(job: StoredTask, patch: Partial<StoredTask>): StoredTask {
  return { ...job, ...patch, updatedAt: Date.now(), queueVersion: randomUUID() };
}

export function pendingTurns(jobs: readonly StoredTask[], sessionId: string) {
  return jobs.filter((job) => job.sessionId === sessionId && localTurn(job) && job.status === 'queued');
}

export function queueHold(job: StoredTask): QueuedTurn['hold'] {
  return job.paused || job.steeringTransfer ? 'manual' : job.blockedBy ? 'predecessor' : undefined;
}

export function queuedTurn(job: StoredTask): QueuedTurn {
  return {
    id: job.id,
    sessionId: job.sessionId,
    version: job.queueVersion ?? job.id,
    mode: job.mode,
    prompt: job.prompt,
    editable: editable(job),
    ...(canSteer(job) && { canSteer: true }),
    ...(job.steeringTransfer && { steeringPending: true }),
    attachmentNames: [
      ...(job.attachments ?? []).map((file) => path.win32.basename(file)),
      ...(job.sourceQuotes ?? []).map(sourceQuoteLabel)
    ],
    hold: queueHold(job),
    replacesCheckpoint: Boolean(job.blockedBy?.checkpoint),
    predecessorFailed: Boolean(job.blockedBy),
    detail: job.steeringTransfer
      ? '补充送达情况待核对，已暂停单独执行。'
      : job.blockedBy?.checkpoint
        ? '上一项任务仍有检查点。'
        : job.blockedBy
          ? '上一项任务未完成。'
          : job.detail
  };
}

export function validQueueChange(data: unknown): data is QueueChange {
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    (Object.getPrototypeOf(data) !== null && Object.getPrototypeOf(data) !== Object.prototype) ||
    !('sessionId' in data) ||
    typeof data.sessionId !== 'string' ||
    !data.sessionId ||
    !('id' in data) ||
    typeof data.id !== 'string' ||
    !data.id ||
    !('version' in data) ||
    typeof data.version !== 'string' ||
    !data.version ||
    !('action' in data)
  )
    return false;

  switch (data.action) {
    case 'steer':
      return (
        Object.keys(data).length === 6 &&
        isSessionId(data.sessionId) &&
        'assistantMessageId' in data &&
        isSessionId(data.assistantMessageId) &&
        'executionId' in data &&
        isSessionId(data.executionId)
      );
    case 'checkSteering':
      return Object.keys(data).length === 4 && isSessionId(data.sessionId);
    case 'pause':
    case 'release':
    case 'cancel':
      return true;
    case 'move':
      return 'otherId' in data && typeof data.otherId === 'string' && Boolean(data.otherId);
    case 'edit':
      return (
        'prompt' in data &&
        typeof data.prompt === 'string' &&
        Boolean(data.prompt.trim()) &&
        'release' in data &&
        typeof data.release === 'boolean'
      );
    default:
      return false;
  }
}

/** Update dependent rows in the same disk write as the result. Never resume a user pause. */
export function settleFollowers(jobs: StoredTask[], parent: StoredTask, checkpoint?: string): StoredTask[] {
  if (!localTurn(parent)) return jobs;
  const index = jobs.indexOf(parent);
  return jobs.map((job, i) => {
    if (i <= index || job.sessionId !== parent.sessionId || job.status !== 'queued' || !localTurn(job))
      return job;
    if (parent.status === 'completed') {
      return job.blockedBy?.id === parent.id ? versioned(job, { blockedBy: undefined }) : job;
    }
    if (!holdsCheckpoint(job) || (job.blockedBy && job.blockedBy.id !== parent.id)) return job;
    return versioned(job, { blockedBy: { id: parent.id, checkpoint }, confirmedCheckpoint: undefined });
  });
}

/** Construct a new queue without exposing mutable jobs to IPC or touching an active worker. */
export function updateQueuedTurn(jobs: StoredTask[], input: QueueChange, session?: AgentSession) {
  const turns = pendingTurns(jobs, input.sessionId);
  const job = turns.find((item) => item.id === input.id);
  if (!job || job.queueVersion !== input.version)
    throw new Error('这条消息已变更或已开始执行，请核对最新队列。');
  const result = jobs.slice();
  const index = jobs.indexOf(job);
  const change = (patch: Partial<StoredTask>) => (result[index] = versioned(job, patch));

  if (input.action === 'cancel') {
    const keepCheckpoint = job.resume && session?.checkpoint?.assistantMessageId === job.resume;
    const cancelled = change({
      status: keepCheckpoint ? 'waiting' : 'cancelled',
      detail: keepCheckpoint ? '已撤回本次恢复，原检查点保留。' : '已从队列撤回。',
      paused: undefined,
      steeringTransfer: undefined,
      blockedBy: undefined
    });
    return job.resume || job.retries ? settleFollowers(result, cancelled, job.resume) : result;
  }
  if (job.steeringTransfer) throw new Error('请先核对这条补充的送达情况。');
  if (input.action === 'pause') {
    if (job.paused) throw new Error('这条消息已经暂停。');
    change({ paused: true });
    return result;
  }
  if (!session || (job.workspaceDir !== undefined && job.workspaceDir !== session.workspaceDir))
    throw new Error('会话或工作目录已变化，请撤回后重新发送。');
  if (input.action === 'release') {
    if (!queueHold(job)) throw new Error('这条消息已在排队。');
    const checkpoint = session.checkpoint?.assistantMessageId;
    if (job.blockedBy?.checkpoint && checkpoint !== job.blockedBy.checkpoint) {
      // Invalidate the stale confirmation but let the next review target the live checkpoint.
      const reply = session.messages.find(
        (message) => message.role === 'assistant' && message.id === checkpoint
      );
      change({
        blockedBy: { id: reply?.executionId ?? checkpoint ?? job.blockedBy.id, checkpoint },
        confirmedCheckpoint: undefined
      });
      return { refreshed: result };
    }
    change({
      paused: undefined,
      blockedBy: undefined,
      confirmedCheckpoint: job.blockedBy?.checkpoint ?? job.confirmedCheckpoint
    });
    return result;
  }
  if (!editable(job)) throw new Error('重试、恢复和已确认的任务不能改写或移动。');
  if (input.action === 'move') {
    const other = turns.find((item) => item.id === input.otherId);
    if (!other || !editable(other) || Math.abs(turns.indexOf(job) - turns.indexOf(other)) !== 1)
      throw new Error('只能与同一会话的相邻可编辑消息交换位置。');
    result[index] = versioned(other, {});
    result[jobs.indexOf(other)] = versioned(job, {});
    return result;
  }
  if (input.action !== 'edit' || !queueHold(job)) throw new Error('编辑前请先暂停消息。');
  const prompt = input.prompt.trim();
  if (/^\/(?:new|goal|skill|compact|research|brief)(?:\s|$)/i.test(prompt))
    throw new Error('请在聊天输入框中使用此命令。');
  if (job.blockedBy && input.release) throw new Error('上一项任务未完成，请先保存修改，再确认是否继续。');
  const mentionPin = notesForTurn({
    ...job,
    prompt,
    mode: job.requestedMode ?? job.mode,
    mentionPin: undefined
  })
    ? undefined
    : resolveMentionInput(prompt, session, session.workspaceDir)?.pin;
  if (mentionPin && /^\/(?:image|search)(?:\s|$)/i.test(prompt))
    throw new Error('这条命令不能使用文件引用。');
  if (
    job.mentionPin &&
    mentionPin &&
    JSON.stringify(job.mentionPin.tokens) === JSON.stringify(mentionPin.tokens) &&
    job.mentionPin.digest !== mentionPin.digest
  )
    throw new Error('引用的内容已变化，请回到输入框重新选择。');
  const mode = chatMode({ ...job, prompt, mentionPin }, session);
  if (job.sourceQuotes?.length) assertQuoteMode(mode, prompt);
  change({
    prompt,
    mentionPin,
    label: prompt.slice(0, 60),
    mode,
    paused: input.release ? undefined : job.paused,
    confirmedCheckpoint: undefined
  });
  return result;
}
