import type { ChatMessage } from '../../shared/types';
import type { SteeringNote } from './planAndSteering';

function uniqueNotes(notes: SteeringNote[]): SteeringNote[] {
  return [...new Map(notes.map((note) => [note.id, note])).values()];
}

/** Only the original job's failed replies can supply steering for its automatic retry. */
export function retrySteeringNotes(messages: readonly ChatMessage[], executionId?: string): SteeringNote[] {
  if (!executionId) return [];
  return uniqueNotes(
    messages.flatMap((entry) =>
      entry.role === 'assistant' && !entry.inherited && entry.executionId === executionId && entry.failed
        ? (entry.steeringNotes ?? [])
        : []
    )
  );
}

/**
 * Present one logical chat turn in later context and summaries. Keep the actual
 * reply objects (and receipt IDs) untouched in the transcript. A still-running
 * retry already receives its instructions through LiveSteering.
 */
export function chatAttemptHistory(messages: ChatMessage[]): ChatMessage[] {
  const retries = new Set<string>();
  const omit = new Set<ChatMessage>();
  const notes = new Map<string, SteeringNote[]>();
  for (let index = messages.length - 1; index >= 0; index--) {
    const user = messages[index];
    const id = user.executionId;
    if (user.role !== 'user' || user.inherited || user.executionMode !== 'chat' || !id) continue;
    const answer = messages[index + 1];
    if (
      retries.has(id) &&
      answer?.role === 'assistant' &&
      answer.failed &&
      !answer.inherited &&
      answer.executionId === id
    ) {
      omit.add(user);
      omit.add(answer);
      const prior = answer.steeringNotes ?? [];
      if (prior.length) notes.set(id, [...prior, ...(notes.get(id) ?? [])]);
    }
    retries.add(id);
  }
  if (!omit.size) return messages;
  return messages
    .filter((entry) => !omit.has(entry))
    .map((entry) => {
      if (
        entry.role !== 'assistant' ||
        entry.inherited ||
        entry.runStatus === 'running' ||
        !entry.executionId
      )
        return entry;
      const prior = notes.get(entry.executionId);
      return prior
        ? { ...entry, steeringNotes: uniqueNotes([...prior, ...(entry.steeringNotes ?? [])]) }
        : entry;
    });
}
