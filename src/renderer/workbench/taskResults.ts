import type { AgentSession, BackgroundTask, ChatMessage } from '../../shared/types';
import { needsAttention, taskInfo, type InboxTask, type TaskKind } from './taskInbox';

export interface TaskResult extends InboxTask {
  outcomeId: string;
  unread: boolean;
}

export interface ReadTarget {
  id: string;
  sessionId: string;
  outcomeId: string;
}

// Expose a bounded explanation even when the worker could not create a reply.
const failureReasons = new Map([
  ['任务目录已变更。请核对目录后重新派单。', '工作目录已变更'],
  ['原检查点已失效，已停止恢复。', '检查点已失效'],
  ['原联系人选择已过期，请核对最新会话。', '联系人选择已过期'],
  ['任务执行中断。', '执行中断'],
  [
    '上次任务中断，无法确认执行结果。为避免重复执行，已停止自动重试，请核对原会话记录。',
    '上次中断，请先核对结果'
  ]
]);

function resultKind(job: BackgroundTask, message?: ChatMessage): TaskKind {
  if (job.status === 'failed') return message?.runStatus === 'needs_verification' ? 'unverified' : 'failed';
  if (!message || message.failed || message.wrongAction) return 'unverified';
  return message.runStatus === 'answered' ? 'answered' : 'completed';
}

/** Repeated session titles, inherited rows and newer turns cannot substitute for a receipt. */
function matches(job: BackgroundTask, message?: ChatMessage): message is ChatMessage {
  if (!message || message.role !== 'assistant' || message.inherited || message.executionId !== job.id)
    return false;
  return job.status === 'completed'
    ? message.runStatus === 'completed' || message.runStatus === 'answered'
    : message.runStatus === 'failed' ||
        message.runStatus === 'needs_verification' ||
        message.runStatus === 'partially_completed' ||
        (message.requiresForegroundApproval === true && message.runStatus !== 'running');
}

export function resultCandidates(tasks: readonly BackgroundTask[]) {
  return tasks
    .filter(
      (task) =>
        (task.status === 'completed' || task.status === 'failed') &&
        task.outcome?.id &&
        typeof task.outcome.unread === 'boolean'
    )
    .sort((left, right) => right.updatedAt - left.updatedAt);
}

/** Retain every unread item, with a bounded history for the open conversations. */
export function collectResults(sessions: readonly AgentSession[], candidates: readonly BackgroundTask[]) {
  if (!candidates.length) return [];
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const titleNumbers = new Map<string, number>();
  const ordinals = new Map<string, number>();
  for (const session of [...sessions].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))) {
    const title = session.title || '未命名会话';
    const ordinal = (titleNumbers.get(title) ?? 0) + 1;
    titleNumbers.set(title, ordinal);
    ordinals.set(session.id, ordinal);
  }
  const messages = new Map<string, Map<string, { reply: ChatMessage; turn: number } | undefined>>();
  const results: TaskResult[] = [];
  for (const job of candidates) {
    const { outcome, sessionId, id, updatedAt } = job;
    const session = byId.get(sessionId);
    if (!session || !outcome || (!outcome.unread && results.length >= 50)) continue;
    let index = messages.get(sessionId);
    if (!index) {
      index = new Map();
      let turn = 0;
      for (const message of session.messages) {
        if (message.role === 'user') turn++;
        index.set(message.id, index.has(message.id) ? undefined : { reply: message, turn });
      }
      messages.set(sessionId, index);
    }
    const target = outcome.messageId ? index.get(outcome.messageId) : undefined;
    const reply = matches(job, target?.reply) ? target.reply : undefined;
    const info = [taskInfo(job)];
    const title = session.title || '未命名会话';
    if (reply && target?.turn) info.push('第 ' + target.turn + ' 轮');
    if (!reply) {
      const reason = outcome.messageId
        ? '原回复不可用'
        : (failureReasons.get(job.detail ?? '') ?? '未生成回复');
      info.unshift(reason);
    } else if (reply.artifacts?.length) info.push(reply.artifacts.length + ' 个文件');
    results.push({
      id,
      sessionId,
      updatedAt,
      outcomeId: outcome.id,
      unread: outcome.unread,
      title: (titleNumbers.get(title) ?? 0) > 1 ? title + '  ·  ' + ordinals.get(sessionId) : title,
      kind: resultKind(job, reply),
      messageId: reply?.id,
      info: info.filter(Boolean).join(' · ')
    });
  }
  return results;
}

export function threadActivity(active: readonly InboxTask[], results: readonly TaskResult[]) {
  const primary = new Map<string, InboxTask>();
  const add = (task: InboxTask) => {
    if (!primary.has(task.sessionId)) primary.set(task.sessionId, task);
  };
  for (const task of active) if (needsAttention(task)) add(task);
  for (const result of results) if (result.unread) add(result);
  for (const task of active) add(task);
  return primary;
}

/** Send identifiers only. A late acknowledgement never applies to another attempt. */
export function readTargets(items: readonly TaskResult[]): ReadTarget[] {
  return items
    .filter((item) => item.unread)
    .map(({ id, sessionId, outcomeId }) => ({ id, sessionId, outcomeId }));
}
