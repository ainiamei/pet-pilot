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
  throw new Error('当前模型的上下文无法容纳完整代码引用或文件资料，请减少引用、缩短选区或先压缩对话。');
}
