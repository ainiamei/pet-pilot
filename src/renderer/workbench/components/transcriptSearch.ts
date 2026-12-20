import type { AgentSession, ChatMessage } from '../../../shared/types';
import { visiblePrompt } from '../../../shared/conversationBranch';
import { parseStreamingMarkdown } from './chatMarkdown';
import { validSourceReferences } from '../../../shared/sourceReference';

/** Each part can be located without mounting a turn. A missing message ID denotes the summary. */
export interface FindTarget {
  messageId?: string;
  noteId?: string;
}
interface TranscriptPart extends FindTarget {
  label: '摘要' | '你' | '补充' | '助手';
  text: string;
}
export interface FindLocation extends FindTarget {
  offset: number;
}

export function sameTarget(a: FindTarget, b: FindTarget) {
  return a.messageId === b.messageId && a.noteId === b.noteId;
}

interface TextRun {
  node: Text;
  offset: number;
}

/** Use identical text offsets in inert Markdown and the live DOM, including split inline runs. */
function transcriptText(root: Node, runs?: TextRun[]): string {
  let text = '';
  function visit(node: Node) {
    if (node instanceof Text) {
      if (node.length) {
        runs?.push({ node, offset: text.length });
        text += node.data;
      }
    } else if (node instanceof HTMLBRElement) {
      text += '\n';
    } else if (!(node instanceof Element && node.matches('.md-code-top, .md-table-actions'))) {
      for (const child of node.childNodes) visit(child);
    }
  }
  visit(root);
  return text;
}

const searchableReplies = new WeakMap<ChatMessage, string>();

function replyText(message: ChatMessage) {
  const cached = searchableReplies.get(message);
  if (cached !== undefined) return cached;
  const body = message.content || '';
  // The template stays inert even for remote media. Never mount a preview to search it.
  const template = document.createElement('template');
  template.innerHTML = parseStreamingMarkdown(body, validSourceReferences(message.sourceReferences)).html;
  const text = transcriptText(template.content);
  searchableReplies.set(message, text);
  return text;
}

export function* transcriptParts(session: AgentSession): Generator<TranscriptPart> {
  if (session.rollingSummary) yield { label: '摘要', text: session.rollingSummary };
  for (const message of session.messages ?? []) {
    const messageId = message.id;
    if (message.role === 'user') {
      const text = visiblePrompt(message);
      if (text) yield { messageId, label: '你', text };
      continue;
    }
    for (const note of message.steeringNotes ?? []) {
      if (note.text) yield { messageId, noteId: note.id, label: '补充', text: note.text };
    }
    if (message.content) yield { messageId, label: '助手', text: replyText(message) };
  }
}

/** Case-insensitive, literal offsets into the original string, including Unicode. */
export function literalPattern(query: string) {
  const literal = query.trim().replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
  return literal ? new RegExp(literal, 'giu') : undefined;
}

export interface FindResults {
  count: number;
  index: number;
  active?: FindLocation;
  at(index: number): FindLocation | undefined;
}

/** Hold only numeric offsets for repeated hits; streamed changes don't displace a chosen result. */
export function findInTranscript(
  session: AgentSession,
  query: string,
  preferred?: FindTarget & { offset?: number }
): FindResults {
  const pattern = literalPattern(query);
  const groups: Array<{ target: FindTarget; start: number; offsets: number[] }> = [];
  let count = 0;
  let index = 0;
  if (pattern) {
    for (const { messageId, noteId, text } of transcriptParts(session)) {
      const offsets = Array.from(text.matchAll(pattern), (match) => match.index);
      if (!offsets.length) continue;
      const target = { messageId, noteId };
      if (preferred && sameTarget(target, preferred)) {
        index = count + (preferred.offset === undefined ? 0 : Math.max(0, offsets.indexOf(preferred.offset)));
      }
      groups.push({ target, start: count, offsets });
      count += offsets.length;
    }
  }
  const at = (which: number): FindLocation | undefined => {
    if (!count) return;
    const position = (which + count) % count;
    const group = groups.find((entry) => position < entry.start + entry.offsets.length);
    if (group) return { ...group.target, offset: group.offsets[position - group.start] };
  };
  return { count, index, active: at(index), at };
}

/** CSS highlights leave Markdown, user selection and the clipboard untouched. */
export function locateMatch(root: HTMLElement, offset: number, query: string) {
  const runs: TextRun[] = [];
  const text = transcriptText(root, runs);
  const pattern = literalPattern(query);
  if (!pattern) return;
  pattern.lastIndex = offset;
  const match = pattern.exec(text);
  if (!match || match.index !== offset) return;
  const end = offset + match[0].length;
  const startRun = runs.find((run) => run.offset <= offset && run.offset + run.node.length > offset);
  const endRun = runs.find((run) => run.offset < end && run.offset + run.node.length >= end);
  if (!startRun || !endRun) return;
  const range = new Range();
  range.setStart(startRun.node, offset - startRun.offset);
  range.setEnd(endRun.node, end - endRun.offset);
  return range;
}
