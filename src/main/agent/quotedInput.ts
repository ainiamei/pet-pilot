import type { ChatMessage } from '../../shared/types';

/** Limit old context for a quoted turn without permanently advancing the summary boundary. */
export function quoteHistory(
  messages: ChatMessage[],
  omit: ReadonlySet<string>,
  required: readonly ChatMessage[]
): ChatMessage[] {
  if (!omit.size) return messages;
  const recent: ChatMessage[] = [];
  let budget = 14_000;
  let remaining = 12;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (omit.has(message.id)) continue;
    if (!required.includes(message)) {
      if (!remaining || !budget || message.failed) continue;
      const size =
        message.content.length +
        (message.attachmentDescription?.length ?? 0) +
        (message.attachments?.join('\n').length ?? 0) +
        (message.steeringNotes?.reduce((total, note) => total + note.text.length, 0) ?? 0);
      if (size > budget) {
        budget = 0;
        continue;
      }
      budget -= size;
      remaining--;
    }
    recent.push(message);
  }
  return recent.reverse();
}

/** Check only the outgoing user input, after image conversion and context trimming. */
export function requireCompleteExcerpt(
  messages: readonly { role?: unknown; content?: unknown }[],
  required?: string
) {
  if (!required) return;
  const contains = (value: unknown) => typeof value === 'string' && value.includes(required);
  for (const { role, content } of messages) {
    if (role !== 'user') continue;
    if (contains(content)) return;
    if (
      Array.isArray(content) &&
      content.some(
        (part: unknown) =>
          part &&
          typeof part === 'object' &&
          'type' in part &&
          part.type === 'text' &&
          'text' in part &&
          contains(part.text)
      )
    )
      return;
  }
  throw new Error(
    '当前模型的上下文无法容纳完整代码引用、对话片段或文件资料，请减少引用、缩短选区或先压缩对话。'
  );
}
