import { changedMessage, excerptAt, messageExcerpt, quoteOwner } from '../../../shared/messageQuote';
import type { MessageQuote } from '../../../shared/sourceQuote';
import { transcriptText } from '../../../shared/transcriptText';
import type { AgentSession } from '../../../shared/types';

type Conversation = Pick<AgentSession, 'id' | 'messages'>;

function body(node: Node) {
  const element = node instanceof Element ? node : node.parentElement;
  if (element?.closest('.md-code-top, .md-table-actions')) return;
  return element?.closest<HTMLElement>('.msg-user > div:first-child, .msg-assistant .md-content');
}

/** Only one visible question or answer may own a selection. Other selections remain copyable. */
function selectedBody(selection: Selection, session: Conversation) {
  if (selection.isCollapsed || selection.rangeCount !== 1) return;
  const range = selection.getRangeAt(0);
  const root = body(range.startContainer);
  if (!root || root !== body(range.endContainer)) return;
  const messageId = root.closest<HTMLElement>('[data-message-id]')?.dataset.messageId;
  const role = root.classList.contains('md-content') ? 'assistant' : 'user';
  if (!messageId || !quoteOwner(session, messageId, role)) return;
  return { root, range, messageId, role } as const;
}

export function canQuoteMessage(selection: Selection, session: Conversation) {
  return Boolean(selectedBody(selection, session));
}

function inertText(html: string) {
  const template = document.createElement('template');
  template.innerHTML = html;
  return transcriptText(template.content);
}

export async function digest(text: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function previewMessageQuote(quote: MessageQuote, session: Conversation): Promise<string> {
  const text = messageExcerpt(session, quote, inertText);
  if ((await digest(text)) !== quote.digest) throw new Error(changedMessage);
  return text;
}

export async function captureMessageQuote(
  selection: Selection,
  session: Conversation,
  latest?: () => Conversation | undefined
): Promise<MessageQuote> {
  const selected = selectedBody(selection, session);
  if (!selected) throw new Error('请在同一条提问或回复的正文中选择文字。');
  const { root, range, messageId, role } = selected;
  let start: number | undefined;
  let end: number | undefined;
  // Use intersecting text runs rather than searching by value. This also handles
  // reversed drags, element endpoints and identical words in different paragraphs.
  const visible = transcriptText(root, (node, offset) => {
    if (!(node instanceof Text) || !range.intersectsNode(node)) return;
    const from = node === range.startContainer ? range.startOffset : 0;
    const to = node === range.endContainer ? range.endOffset : node.length;
    if (from === to) return;
    start ??= offset + from;
    end = offset + to;
  });
  if (start === undefined || end === undefined) throw new Error('请选择包含文字或代码的片段。');
  const text = excerptAt(visible, start, end);
  const position = { sessionId: session.id, messageId, role, start, end };
  // A selection can freeze an older streaming DOM. Never silently substitute
  // newer characters, even if the same range is still valid.
  const fingerprint = await digest(text);
  if (text !== messageExcerpt(latest ? latest() : session, position, inertText))
    throw new Error(changedMessage);
  return { kind: 'message', id: crypto.randomUUID(), ...position, digest: fingerprint };
}
