import type { AgentSession } from './types';

/** Match both ends of a checkpoint before exposing or scheduling a continuation. */
export function checkpointTarget(session: AgentSession) {
  const checkpoint = session.checkpoint;
  if (!checkpoint?.assistantMessageId || !checkpoint.userMessageId) return;
  const reply = session.messages.find(
    (message) => message.role === 'assistant' && message.id === checkpoint.assistantMessageId
  );
  if (
    !reply ||
    reply.inherited ||
    reply.requiresForegroundApproval ||
    reply.runStatus === 'completed' ||
    reply.runStatus === 'answered'
  )
    return;
  const original = session.messages.find(
    (message) => message.role === 'user' && message.id === checkpoint.userMessageId
  );
  if (!original || original.inherited) return;
  // An explicit retry can check a prior receipt under a new execution.
  if (reply.taskOriginId ? reply.taskOriginId !== original.id : original.executionId !== reply.executionId)
    return;
  if (reply.executionId === undefined && original.executionId !== undefined) return;
  return reply;
}
