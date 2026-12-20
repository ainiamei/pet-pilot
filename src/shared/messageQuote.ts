import { parseStreamingMarkdown } from './chatMarkdown';
import { visiblePrompt } from './conversationBranch';
import { isSessionId } from './sessionHistory';
import { MAX_QUOTE_CHARACTERS, type MessageQuote } from './sourceQuote';
import { validSourceReferences } from './sourceReference';
import type { AgentSession, ChatMessage } from './types';

export const changedMessage = '所选的对话原文已变化或无法核对，请移除后重新选择。';

type Conversation = Pick<AgentSession, 'id' | 'messages'>;
export function quoteOwner(session: Conversation | undefined, messageId: string, role: ChatMessage['role']) {
  if (!session || !isSessionId(messageId)) return;
  let owner: ChatMessage | undefined;
  for (const message of session.messages) {
    if (message.id !== messageId) continue;
    if (owner || message.inherited || message.role !== role) return;
    owner = message;
  }
  return owner;
}

/** No event source, hidden thoughts, tool arguments, terminal logs or attachment paths. */
export function messageExcerpt(
  session: Conversation | undefined,
  quote: Pick<MessageQuote, 'sessionId' | 'messageId' | 'role' | 'start' | 'end'>,
  textFromHtml: (html: string) => string
): string {
  const { sessionId, messageId, role, start, end } = quote;
  const message = quoteOwner(session, messageId, role);
  if (!message || session?.id !== sessionId) throw new Error(changedMessage);
  const source = role === 'user' ? visiblePrompt(message) : message.content;
  if (typeof source !== 'string' || source.length > 2 * 1024 * 1024)
    throw new Error('对话原文不可用或过长，请重新选择。');
  const text =
    role === 'user'
      ? source
      : textFromHtml(parseStreamingMarkdown(source, validSourceReferences(message.sourceReferences)).html);
  return excerptAt(text, start, end);
}

export function excerptAt(text: string, start: number, end: number): string {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= end ||
    end > text.length
  )
    throw new Error(changedMessage);
  if (end - start > MAX_QUOTE_CHARACTERS) throw new Error('引用内容超过 8,000 个字符，请缩小选区。');
  const result = text.slice(start, end);
  if (!result.trim()) throw new Error('请选择包含文字或代码的片段。');
  // Encoding a lone surrogate as UTF-8 would silently replace part of the selection.
  if (/[\uD800-\uDFFF]/u.test(result) || result.includes('\0')) throw new Error(changedMessage);
  return result;
}
