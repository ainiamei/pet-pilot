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
  throw new Error('代码引用已失效或不属于当前会话，请移除后重新选择。');
}

function positive(raw: unknown): raw is number {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0;
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return !!raw && typeof raw === 'object' && !Array.isArray(raw);
}

export function sameSourceRange(a: SourceQuote, b: SourceQuote) {
  return (
    a.sessionId === b.sessionId &&
    a.path === b.path &&
    a.line === b.line &&
    a.endLine === b.endLine &&
    a.startColumn === b.startColumn &&
    a.endColumn === b.endColumn
  );
}

export function sourceQuoteLabel(quote: SourceQuote): string {
  return quote.path + ':' + quote.line + (quote.line === quote.endLine ? '' : '-' + quote.endLine);
}

/** The path is a display label. The main process looks up the original turn by ID. */
export function parseSourceQuotes(raw: unknown, sessionId: string | undefined): SourceQuote[] | undefined {
  if (raw === undefined) return;
  if (!Array.isArray(raw) || raw.length > MAX_SOURCE_QUOTES) return invalid();
  if (!raw.length) return;
  if (!isSessionId(sessionId)) return invalid();
  const result: SourceQuote[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || Object.keys(entry).some((key) => !fields.has(key))) return invalid();
    const { id, messageId, referenceId, path, line, endLine, startColumn, endColumn } = entry;
    if (
      !isSessionId(id) ||
      entry.sessionId !== sessionId ||
      !isSessionId(messageId) ||
      !isSessionId(referenceId) ||
      typeof path !== 'string' ||
      !path ||
      parseSourceLocation(path)?.path !== path ||
      path.startsWith('/') ||
      /[:\\]/.test(path) ||
      path.split('/').some((part) => !part || part.startsWith('.')) ||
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
    const quote = { id, sessionId, messageId, referenceId, path, line, endLine, startColumn, endColumn };
    if (result.some((item) => item.id === id || sameSourceRange(item, quote))) return invalid();
    result.push(quote);
  }
  return result;
}

export function assertQuoteMode(mode: ExecutionMode, prompt: string) {
  if (
    mode === 'background' ||
    mode === 'deep_research' ||
    /^\/(?!plan(?:\s|$))[^\s/]+(?:\s|$)/i.test(prompt.trim())
  ) {
    throw new Error('引用代码仅用于当前会话。请切换到问答或编程模式，或移除引用。');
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
