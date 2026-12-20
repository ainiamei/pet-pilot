import { checkpointTarget } from '../../shared/checkpointTarget';
import type { AgentSession, BackgroundTask, ChatMessage, PetPresenceState } from '../../shared/types';

export const taskLabels = {
  approval: '待审批',
  takeover: '需要接管',
  resume: '待继续',
  foreground: '转到前台',
  review: '核对记录',
  held: '已暂停',
  running: '执行中',
  queued: '排队中',
  completed: '已完成',
  answered: '已回复',
  failed: '未完成',
  unverified: '待核实'
};

export type TaskKind = keyof typeof taskLabels;

export interface InboxTask {
  id: string;
  sessionId: string;
  title: string;
  kind: TaskKind;
  info: string;
  updatedAt: number;
  version?: string;
  messageId?: string;
  approvalId?: string;
  outcomeId?: string;
  unread?: boolean;
  queue?: { id: string; version: string };
}

const priorities: Record<TaskKind, number> = {
  approval: 0,
  takeover: 1,
  resume: 2,
  foreground: 3,
  review: 4,
  held: 5,
  running: 6,
  queued: 7,
  completed: 8,
  answered: 8,
  failed: 8,
  unverified: 8
};
const lanes = { foreground: '前台', background: '后台文件', research: '深度研究', chat: '对话' };
const sources = { chat: '', schedule: '定时', event: '事件', remote: '远程' };

export function needsAttention(task: InboxTask) {
  return !task.outcomeId && task.kind !== 'running' && task.kind !== 'queued';
}

/** Session IDs alone cannot distinguish two queued turns, two launches, or consecutive approvals. */
export function taskKey(task: InboxTask) {
  return JSON.stringify([
    task.sessionId,
    task.id,
    task.version,
    task.kind,
    task.messageId,
    task.approvalId,
    task.outcomeId
  ]);
}

function lastResult(session: AgentSession, id: string) {
  for (let i = session.messages.length - 1; i >= 0; --i) {
    const message = session.messages[i];
    if (message.role === 'assistant' && !message.inherited && message.executionId === id) return message;
  }
}

/** Only the current checkpoint can be resumed. A later short answer does not own it. */
export function resumeMessage(session: AgentSession | undefined | null, tasks: readonly BackgroundTask[]) {
  if (!session) return;
  const target = checkpointTarget(session);
  if (!target) return;
  if (target.executionId === undefined) {
    const owned = tasks.some(
      (task) =>
        task.sessionId === session.id &&
        (task.status === 'waiting' || task.status === 'queued' || task.status === 'running')
    );
    return !owned && target.runStatus !== 'running' ? target : undefined;
  }
  const owner = tasks.find((task) => task.id === target.executionId && task.sessionId === session.id);
  if (!owner || lastResult(session, owner.id) !== target) return;
  if (
    (owner.status === 'waiting' && owner.checkpointMessageId === target.id) ||
    (owner.status === 'cancelled' &&
      owner.source === 'chat' &&
      target.runStatus === 'stopped' &&
      !target.interruptedOnShutdown)
  )
    return target;
}

export function liveApproval(presence: PetPresenceState, tasks: readonly BackgroundTask[]) {
  const request = presence.pendingApproval;
  if (
    presence.phase !== 'approval_needed' ||
    !request?.id ||
    !request.sessionId ||
    request.sessionId !== presence.sessionId
  )
    return;
  if (
    request.executionId &&
    !tasks.some(
      (task) =>
        task.sessionId === request.sessionId && task.id === request.executionId && task.status === 'running'
    )
  )
    return;
  return request;
}

export function taskInfo(task: BackgroundTask, message?: ChatMessage, position?: number) {
  const parts = [sources[task.source], task.lane && lanes[task.lane]];
  if (position) parts.push('队列第 ' + position + ' 条');
  const calls = message?.toolCalls;
  if (task.status === 'running' && calls?.length) {
    const done = calls.filter((call) => call.status === 'done').length;
    parts.push('操作 ' + done + '/' + calls.length);
  }
  return parts.filter(Boolean).join(' · ');
}

/** Work only from published metadata. Do not read queue contents or echo tool inputs into other tabs. */
export function collectInbox(
  sessions: readonly AgentSession[],
  tasks: readonly BackgroundTask[],
  presence: PetPresenceState
): InboxTask[] {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const items: InboxTask[] = [];
  const positions = new Map<string, number>();
  const approval = liveApproval(presence, tasks);
  let matchedApproval = false;
  // The durable queue publishes newest first, including any manual reordering.
  for (let i = tasks.length - 1; i >= 0; --i) {
    const task = tasks[i];
    const session = byId.get(task.sessionId);
    if (!session || task.status === 'completed' || task.status === 'cancelled') continue;
    const { id, sessionId, updatedAt } = task;
    const title = session.title || '未命名会话';
    const base = { id, sessionId, title, updatedAt, version: task.queueVersion };
    if (task.status === 'queued') {
      const local = task.source === 'chat' && !!task.queueVersion;
      const position = local ? (positions.get(sessionId) ?? 0) + 1 : undefined;
      if (position) positions.set(sessionId, position);
      items.push({
        ...base,
        kind: task.queueHeld ? 'held' : 'queued',
        info: taskInfo(task, undefined, position),
        queue: local && task.queueVersion ? { id, version: task.queueVersion } : undefined
      });
      continue;
    }
    if (task.status === 'failed') {
      // Only the latest isolated refusal has a transfer action. Ordinary failures are history.
      const last = session.messages.at(-1);
      if (
        last?.role === 'assistant' &&
        !last.inherited &&
        last.executionId === id &&
        last.requiresForegroundApproval &&
        session.messages.at(-2)?.role === 'user'
      ) {
        items.push({ ...base, kind: 'foreground', messageId: last.id, info: taskInfo(task) });
      }
      continue;
    }
    const result = lastResult(session, id);
    const info = taskInfo(task, result);
    if (task.status === 'running') {
      const reviewing =
        !matchedApproval &&
        approval?.sessionId === sessionId &&
        (approval.executionId ? approval.executionId === id : !task.lane || task.lane === 'foreground');
      if (reviewing) matchedApproval = true;
      items.push({
        ...base,
        info,
        kind: reviewing ? 'approval' : 'running',
        approvalId: reviewing ? approval?.id : undefined,
        messageId: result?.runStatus === 'running' ? result.id : undefined
      });
    } else if (task.status === 'waiting') {
      const checkpoint = resumeMessage(session, [task]);
      const kind = !checkpoint ? 'review' : checkpoint.runStatus === 'awaiting_user' ? 'takeover' : 'resume';
      items.push({ ...base, info, kind, messageId: result?.id });
    }
  }
  // Older direct desktop operations can have an approval but no durable task.
  if (approval && !matchedApproval && !approval.executionId) {
    const session = byId.get(approval.sessionId);
    if (session)
      items.push({
        id: approval.id,
        sessionId: session.id,
        title: session.title || '未命名会话',
        kind: 'approval',
        info: '前台',
        approvalId: approval.id,
        updatedAt: approval.createdAt
      });
  }
  return items.sort(
    (a, b) =>
      priorities[a.kind] - priorities[b.kind] ||
      (a.kind === 'queued' || a.kind === 'held' ? 0 : b.updatedAt - a.updatedAt)
  );
}
