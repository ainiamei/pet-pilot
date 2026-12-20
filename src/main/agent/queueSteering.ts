import { randomUUID } from 'node:crypto';
import { isSessionId } from '../../shared/sessionHistory';
import {
  isSteeringRequest,
  parseSteeringReceipt,
  type SteeringRequest,
  type SteeringResult
} from '../../shared/steeringReceipt';
import type { QueueChange } from '../../shared/turnQueue';
import type { AgentSession } from '../../shared/types';
import type { StoredTask } from './durableTasks';
import { canSteer, localTurn, versioned } from './queuedTurns';

export interface QueueSteering {
  steer?: (request: SteeringRequest) => SteeringResult;
  readSteering?: (request: SteeringRequest) => SteeringResult;
}

export interface SteeringTransfer {
  requestId: string;
  assistantMessageId: string;
  executionId: string;
}

export function validTransfer(job: Partial<StoredTask>): boolean {
  const transfer = job.steeringTransfer;
  if (transfer === undefined) return true;
  return Boolean(
    transfer &&
    typeof transfer === 'object' &&
    !Array.isArray(transfer) &&
    job.source === 'chat' &&
    !job.owner &&
    !job.sourceContext &&
    ((job.status === 'queued' && job.paused) || job.status === 'cancelled') &&
    isSessionId(transfer.executionId) &&
    transfer.executionId !== job.id &&
    isSteeringRequest({
      sessionId: job.sessionId,
      assistantMessageId: transfer.assistantMessageId,
      requestId: transfer.requestId,
      instruction: job.prompt
    })
  );
}

/** Share the availability rule between the menu and the final, live target check. */
export function compatibleTurn(job: StoredTask, session: AgentSession, active: StoredTask): boolean {
  const requested = job.requestedMode ?? job.mode;
  return (
    localTurn(active) &&
    (job.workspaceDir === undefined || job.workspaceDir === session.workspaceDir) &&
    (active.workspaceDir === undefined || active.workspaceDir === session.workspaceDir) &&
    (!job.browserProfile || job.browserProfile === active.browserProfile) &&
    (requested === 'auto' || requested === active.mode)
  );
}

function assertTarget(
  job: StoredTask,
  input: Extract<QueueChange, { action: 'steer' }>,
  session?: AgentSession,
  active?: StoredTask
) {
  if (!canSteer(job)) throw new Error('只能将普通文字消息补充给当前任务。');
  const reply = session?.messages.at(-1);
  if (
    !session ||
    session.id !== job.sessionId ||
    !active ||
    active.id !== input.executionId ||
    active.sessionId !== session.id ||
    active.status !== 'running' ||
    reply?.role !== 'assistant' ||
    reply.inherited ||
    reply.id !== input.assistantMessageId ||
    reply.executionId !== active.id ||
    reply.runStatus !== 'running' ||
    !reply.acceptsSteering
  )
    throw new Error('原任务已结束或当前无法补充，请核对最新队列。');
  if (!compatibleTurn(job, session, active))
    throw new Error('工作目录、浏览器身份或执行模式不一致，请保留为独立任务。');
}

const unresolved = '无法确认补充是否送达，已暂停这条排队消息。请点「核对送达」查看原任务。';

/** The queued job is the durable owner until we have the exact reply's receipt.
 * Never send from a recovery path, even if the application stopped between the two writes.
 */
export function transferQueuedTurn(
  job: StoredTask,
  input: Extract<QueueChange, { action: 'steer' | 'checkSteering' }>,
  session: AgentSession | undefined,
  active: StoredTask | undefined,
  deps: QueueSteering,
  save: (previous: StoredTask, next: StoredTask) => void
) {
  const checking = input.action === 'checkSteering';
  const invoke = checking ? deps.readSteering : deps.steer;
  if (!invoke) throw new Error('当前无法核对补充，请稍后重试。');
  let held = job;
  if (!checking) {
    assertTarget(job, input, session, active);
    const { assistantMessageId, executionId } = input;
    held = versioned(job, {
      paused: true,
      steeringTransfer: { requestId: randomUUID(), assistantMessageId, executionId }
    });
    if (!validTransfer(held)) throw new Error('补充目标或内容无效。');
    // Commit the hold *before* the worker can accept any text or withdraw an approval.
    try {
      save(job, held);
    } catch {
      throw new Error('无法保存队列，补充尚未发送。请核对原排队消息。');
    }
  }
  const transfer = held.steeringTransfer;
  if (!transfer) throw new Error('这条消息没有待核对的补充。');
  const request: SteeringRequest = {
    requestId: transfer.requestId,
    sessionId: job.sessionId,
    assistantMessageId: transfer.assistantMessageId,
    instruction: job.prompt
  };
  let result;
  try {
    result = parseSteeringReceipt(invoke({ ...request }), request, checking);
  } catch {
    throw new Error(unresolved);
  }
  if (!result) throw new Error(unresolved);
  const next = result.ok
    ? versioned(held, {
        status: 'cancelled',
        paused: undefined,
        blockedBy: undefined,
        detail: '已转为本轮补充，不再单独执行。'
      })
    : versioned(held, {
        steeringTransfer: undefined,
        paused: true,
        detail: checking ? '未查到补充记录，消息仍暂停。' : '补充未送达，消息已暂停。'
      });
  try {
    save(held, next);
  } catch {
    throw new Error(unresolved);
  }
  if (!result.ok && !checking) throw new Error(result.error + '这条排队消息已暂停。');
}
