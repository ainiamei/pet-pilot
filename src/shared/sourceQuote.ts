import { isCommentPath, type FileReview, type FileReviewLine } from './fileReview';
import { MAX_DIAGNOSTIC_CHARS, MAX_TERMINAL_DETAIL } from './terminalDetail';
import { isSessionId } from './sessionHistory';
import { parseSourceLocation } from './sourceLocations';
import { MAX_SOURCE_LINES, MAX_SOURCE_LINE_LENGTH } from './sourceReference';
import type { ExecutionMode } from './types';

/** UTF-16 positions are one-based. endColumn is exclusive, like a DOM Range. */
export interface SourceQuote {
  id: string;
  sessionId: string;
  messageId: string;
  referenceId: string;
  path: string;
  line: number;
  endLine: number;
  startColumn: number;
  endColumn: number;
}

/** UTF-16 offsets into the rendered message. Durable records never carry a second copy of the text. */
export interface MessageQuote {
  kind: 'message';
  id: string;
  sessionId: string;
  messageId: string;
  role: 'user' | 'assistant';
  start: number;
  end: number;
  digest: string;
}

/** Select a bound command output. Drafts never store commands or output text. */
export interface TerminalQuote {
  kind: 'terminal';
  /** Attached by the composer for a direct follow-up. Re-resolve before dispatch. */
  followUp?: true;
  /** One failure in a read-only diagnostic request. Never an execution target. */
  diagnosis?: true;
  /** Offsets into the locally retained output, never the summary. */
  detail?: true;
  id: string;
  sessionId: string;
  messageId: string;
  logId: string;
  start: number;
  end: number;
  digest: string;
}

/** The reviewer supplies the comment. Resolve the code from the saved diff at send time. */
export interface ReviewQuote {
  kind: 'review';
  id: string;
  sessionId: string;
  messageId: string;
  diffId: string;
  revision: string;
  path: string;
  lineIndex: number;
  side: 'add' | 'remove';
  line: number;
  comment: string;
  /** User-authored complete replacement lines, without the final line terminator. */
  replacement?: string;
}

export const MAX_REVIEW_COMMENT = 1000;
export const MAX_REVIEW_REPLACEMENT = 4000;

export function reviewedLine(quote: ReviewQuote, review: FileReview): FileReviewLine | undefined {
  if (review.truncated || review.commentRevision !== quote.revision || review.commentPath !== quote.path)
    return;
  const line = review.lines[quote.lineIndex];
  if (line?.kind !== quote.side || (line.kind === 'add' ? line.newLine : line.oldLine) !== quote.line) return;
  return line;
}

// Existing file selections have no discriminator, including drafts from older releases.
export type TurnQuote = SourceQuote | MessageQuote | ReviewQuote | TerminalQuote;

export const MAX_SOURCE_QUOTES = 4;
export const MAX_QUOTE_CHARACTERS = 8000;
const fields = new Set([
  'id',
  'sessionId',
  'messageId',
  'referenceId',
  'path',
  'line',
  'endLine',
  'startColumn',
  'endColumn'
]);

function invalid(): never {
  throw new Error('引用已失效或不属于当前会话，请移除后重新选择。');
}

function positive(raw: unknown): raw is number {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0;
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return (
    !!raw &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    (Object.getPrototypeOf(raw) === Object.prototype || Object.getPrototypeOf(raw) === null)
  );
}

export function sameSourceRange(a: TurnQuote, b: TurnQuote) {
  if ('kind' in a || 'kind' in b) {
    if (!('kind' in a && 'kind' in b) || a.sessionId !== b.sessionId || a.messageId !== b.messageId)
      return false;
    if (a.kind === 'review')
      return b.kind === 'review' && a.diffId === b.diffId && a.lineIndex === b.lineIndex;
    if (a.kind === 'terminal')
      return (
        b.kind === 'terminal' &&
        a.logId === b.logId &&
        a.detail === b.detail &&
        a.start === b.start &&
        a.end === b.end
      );
    return b.kind === 'message' && a.role === b.role && a.start === b.start && a.end === b.end;
  }
  return (
    a.sessionId === b.sessionId &&
    a.path === b.path &&
    a.line === b.line &&
    a.endLine === b.endLine &&
    a.startColumn === b.startColumn &&
    a.endColumn === b.endColumn
  );
}

export function sourceQuoteLabel(quote: TurnQuote): string {
  if ('kind' in quote && quote.kind === 'review')
    return quote.path + (quote.side === 'add' ? ':+' : ':-') + quote.line;
  if ('kind' in quote && quote.kind === 'terminal')
    return (
      (quote.followUp ? '关联检查 · ' : quote.detail ? '详细输出 · ' : '终端输出 · ') +
      (quote.end - quote.start) +
      ' 字符'
    );
  if ('kind' in quote)
    return (quote.role === 'user' ? '提问' : '回复') + ' · ' + (quote.end - quote.start) + ' 字符';
  return quote.path + ':' + quote.line + (quote.line === quote.endLine ? '' : '-' + quote.endLine);
}

function validPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    parseSourceLocation(path)?.path === path &&
    !/[:\\]/.test(path) &&
    !path.split('/').some((part) => !part || part.startsWith('.'))
  );
}

function parseReviewQuote(entry: Record<string, unknown>, sessionId: string): ReviewQuote {
  const { id, messageId, diffId, revision, path, lineIndex, side, line, comment, replacement } = entry;
  if (
    Object.keys(entry).length !== (replacement === undefined ? 11 : 12) ||
    (replacement !== undefined &&
      (side !== 'add' ||
        typeof replacement !== 'string' ||
        !replacement.trim() ||
        replacement.length > MAX_REVIEW_REPLACEMENT ||
        /[\r\0]|\n$/.test(replacement) ||
        /[\uD800-\uDFFF]/u.test(replacement))) ||
    !isSessionId(id) ||
    entry.sessionId !== sessionId ||
    !isSessionId(messageId) ||
    !isSessionId(diffId) ||
    typeof revision !== 'string' ||
    !/^[a-f0-9]{64}$/.test(revision) ||
    !isCommentPath(path) ||
    (lineIndex !== 0 && !positive(lineIndex)) ||
    lineIndex >= 1000 ||
    (side !== 'add' && side !== 'remove') ||
    !positive(line) ||
    typeof comment !== 'string' ||
    !comment.trim() ||
    comment.length > MAX_REVIEW_COMMENT ||
    comment.includes('\0')
  )
    return invalid();
  return {
    kind: 'review',
    id,
    sessionId,
    messageId,
    diffId,
    revision,
    path,
    lineIndex,
    side,
    line,
    comment,
    ...(replacement !== undefined && { replacement })
  };
}

function parseTextQuote(entry: Record<string, unknown>, sessionId: string): MessageQuote | TerminalQuote {
  const { id, messageId, role, logId, start, end, digest } = entry;
  const linked = entry.kind === 'terminal' && entry.followUp === true;
  const detail = entry.kind === 'terminal' && entry.detail === true;
  const diagnosis = linked && entry.diagnosis === true;
  if (
    Object.keys(entry).length !== 8 + Number(linked) + Number(detail) + Number(diagnosis) ||
    (detail && (!positive(end) || end > MAX_TERMINAL_DETAIL)) ||
    !isSessionId(id) ||
    entry.sessionId !== sessionId ||
    !isSessionId(messageId) ||
    (start !== 0 && !positive(start)) ||
    (!(linked && start === 0 && end === 0) && (!positive(end) || end <= start)) ||
    end - start > (linked ? MAX_DIAGNOSTIC_CHARS : MAX_QUOTE_CHARACTERS) ||
    typeof digest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(digest)
  )
    return invalid();
  if (entry.kind === 'terminal' && isSessionId(logId))
    return {
      kind: 'terminal',
      id,
      sessionId,
      messageId,
      logId,
      start,
      end,
      digest,
      ...(linked && { followUp: true }),
      ...(diagnosis && { diagnosis: true }),
      ...(detail && { detail: true })
    };
  if (entry.kind !== 'message' || (role !== 'user' && role !== 'assistant')) return invalid();
  return { kind: 'message', id, sessionId, messageId, role, start, end, digest };
}

/** The main process looks up the original turn, never a renderer-supplied excerpt. */
export function parseSourceQuotes(raw: unknown, sessionId: string | undefined): TurnQuote[] | undefined {
  if (raw === undefined) return;
  if (!Array.isArray(raw)) return invalid();
  if (raw.length > MAX_SOURCE_QUOTES) throw new Error('每条消息最多引用 4 个片段。');
  if (!raw.length) return;
  if (!isSessionId(sessionId)) return invalid();
  if (raw.length > 1 && raw.some((item) => isRecord(item) && item.followUp !== undefined)) {
    const ids = new Set<string>();
    const first: unknown = raw[0];
    for (const item of raw) {
      if (
        !isRecord(first) ||
        !isRecord(item) ||
        item.kind !== 'terminal' ||
        item.followUp !== true ||
        item.diagnosis !== first.diagnosis ||
        (item.detail !== undefined && item.diagnosis !== true) ||
        item.messageId !== first.messageId ||
        typeof item.logId !== 'string' ||
        ids.has(item.logId)
      )
        throw new Error('请先移除自动关联的检查，再添加其他引用。');
      ids.add(item.logId);
    }
  }
  const result: TurnQuote[] = [];
  let length = 0;
  function add(quote: TurnQuote) {
    if (result.some((item) => item.id === quote.id || sameSourceRange(item, quote))) return invalid();
    if ('kind' in quote)
      length +=
        quote.kind === 'review'
          ? quote.comment.length + (quote.replacement?.length ?? 0)
          : quote.end - quote.start;
    if (length > MAX_QUOTE_CHARACTERS) throw new Error('引用总长度超过 8,000 个字符，请缩小选区。');
    result.push(quote);
  }
  for (const entry of raw) {
    if (isRecord(entry) && 'kind' in entry) {
      add(entry.kind === 'review' ? parseReviewQuote(entry, sessionId) : parseTextQuote(entry, sessionId));
      continue;
    }
    if (!isRecord(entry) || Object.keys(entry).some((key) => !fields.has(key))) return invalid();
    const { id, messageId, referenceId, path, line, endLine, startColumn, endColumn } = entry;
    if (
      !isSessionId(id) ||
      entry.sessionId !== sessionId ||
      !isSessionId(messageId) ||
      !isSessionId(referenceId) ||
      !validPath(path) ||
      !positive(line) ||
      !positive(endLine) ||
      endLine < line ||
      endLine - line >= MAX_SOURCE_LINES ||
      !positive(startColumn) ||
      !positive(endColumn) ||
      startColumn > MAX_SOURCE_LINE_LENGTH + 1 ||
      endColumn > MAX_SOURCE_LINE_LENGTH + 1 ||
      (line === endLine && startColumn >= endColumn)
    )
      return invalid();
    add({ id, sessionId, messageId, referenceId, path, line, endLine, startColumn, endColumn });
  }
  return result;
}

export function assertQuoteMode(mode: ExecutionMode, prompt: string) {
  if (
    mode === 'background' ||
    mode === 'deep_research' ||
    /^\/(?!plan(?:\s|$))[^\s/]+(?:\s|$)/i.test(prompt.trim())
  ) {
    throw new Error('引用片段仅用于当前会话。请切换到问答或编程模式，或移除引用。');
  }
}

/** Resolve exactly the selected UTF-16 offsets. Never clamp an invalid range to a wider selection. */
export function extractQuoteText(
  lines: readonly string[],
  firstLine: number,
  range: Pick<SourceQuote, 'line' | 'endLine' | 'startColumn' | 'endColumn'>,
  mode: 'quote' | 'copy' = 'quote'
): string {
  const { line, endLine, startColumn, endColumn } = range;
  const start = line - firstLine;
  const last = endLine - firstLine;
  if (
    !positive(firstLine) ||
    !positive(line) ||
    !positive(endLine) ||
    !positive(startColumn) ||
    !positive(endColumn) ||
    start < 0 ||
    last < start ||
    last >= lines.length ||
    last - start >= MAX_SOURCE_LINES ||
    (line === endLine && startColumn > endColumn)
  )
    return invalid();
  const offset = (text: string, column: number) => {
    const index = column - 1;
    if (
      index > text.length ||
      (index > 0 &&
        /[\uD800-\uDBFF]/.test(text.charAt(index - 1)) &&
        /[\uDC00-\uDFFF]/.test(text.charAt(index)))
    )
      return invalid();
    return index;
  };
  const from = offset(lines[start], startColumn);
  const to = offset(lines[last], endColumn);
  const text =
    start === last
      ? lines[start].slice(from, to)
      : [lines[start].slice(from), ...lines.slice(start + 1, last), lines[last].slice(0, to)].join('\n');
  if (mode === 'quote') {
    if (!text.trim()) throw new Error('请选择包含代码或文字的片段。');
    if (text.length > MAX_QUOTE_CHARACTERS) throw new Error('引用内容超过 8,000 个字符，请缩小选区。');
  }
  return text;
}
