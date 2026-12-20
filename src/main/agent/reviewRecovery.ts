import { createHash } from 'node:crypto';
import type { FileReview, ReviewProgress } from '../../shared/fileReview';
import { MAX_SOURCE_QUOTES, parseSourceQuotes, type ReviewQuote } from '../../shared/sourceQuote';
import type { AgentSession, ChatMessage, TaskCheckpoint } from '../../shared/types';
import { reviewLines, type CapturedEdit } from '../store/reviewLines';

/** Bind recovery to the actual user turn, including edits to a comment at the same coordinates. */
export function reviewProgress(
  session: AgentSession,
  original: ChatMessage,
  checkpoint?: TaskCheckpoint
): ReviewProgress | undefined {
  const saved = checkpoint?.reviewProgress;
  const selections = parseSourceQuotes(original.sourceQuotes, session.id);
  const comments = selections?.filter(
    (quote): quote is ReviewQuote => 'kind' in quote && quote.kind === 'review'
  );
  if (!comments?.length) {
    if (saved !== undefined) throw new Error('原始批注已丢失，请重新审阅。');
    return;
  }
  const binding = createHash('sha256')
    .update(
      JSON.stringify([
        session.id,
        session.workspaceDir,
        session.currentCwd || session.workspaceDir,
        original.id,
        original.content,
        original.executionMode,
        original.attachments,
        selections
      ])
    )
    .digest('hex');
  if (saved === undefined) return { binding, files: [], verified: [] };
  if (
    !saved ||
    checkpoint?.userMessageId !== original.id ||
    saved.binding !== binding ||
    !Array.isArray(saved.files) ||
    saved.files.length > MAX_SOURCE_QUOTES ||
    !saved.files.every(
      (file) =>
        file && comments.some((quote) => quote.diffId === file.diffId && quote.revision === file.revision)
    ) ||
    new Set(saved.files.map((file) => file.diffId)).size !== saved.files.length
  ) {
    throw new Error('检查点与原始批注不一致，请重新审阅。');
  }
  // Do not use the previous UI counts as evidence. Recompute them from the
  // sealed first backup and live file, even after a clean restart.
  return { binding, files: structuredClone(saved.files), verified: [] };
}

interface Range {
  start: number;
  end: number;
}

// Map a deletion to its replacement range, or to the insertion point if the
// old block vanished entirely. The diff's line numbers are one-based.
export function reviewRange(quote: ReviewQuote, review: FileReview): Range {
  let start = quote.line - 1;
  let length = 1;
  if (quote.side === 'remove') {
    for (const row of review.lines.slice(0, quote.lineIndex)) {
      if (row.kind === 'add') start++;
      if (row.kind === 'remove') start--;
    }
    length = 0;
    for (const row of review.lines.slice(quote.lineIndex)) {
      if (row.kind === 'context' || row.kind === 'gap') break;
      if (row.kind === 'add') length++;
    }
  }
  return { start, end: start + length };
}

export function changes(before: Buffer, after: Buffer): CapturedEdit[] | undefined {
  const edits: CapturedEdit[] = [];
  return reviewLines(before, after, edits).truncated ? undefined : edits;
}

export function touches({ offset, removed }: CapturedEdit, { start, end }: Range) {
  return removed ? end > start && offset < end && offset + removed > start : offset >= start && offset <= end;
}

function inserted(edit: CapturedEdit) {
  return (edit.insert.match(/\n/g)?.length ?? 0) + (edit.insert && !edit.insert.endsWith('\n') ? 1 : 0);
}

/** Where to start reading a still-pending comment after earlier lines moved. */
export function currentLine(range: Range, edits: readonly CapturedEdit[]) {
  let line = range.start + 1;
  for (const edit of edits) {
    if (edit.offset >= range.start) break;
    line += inserted(edit) - edit.removed;
  }
  return Math.max(1, line);
}

/** Keep the prior accepted hunks intact while allowing a separate comment in
 * the same file. Recompute the overlap against the proposed final bytes too. */
export function protectReviewedEdits(
  original: Buffer,
  current: Buffer,
  proposed: Buffer,
  restored: readonly CapturedEdit[],
  covered: readonly Range[]
) {
  const next = changes(current, proposed);
  const cumulative = changes(original, proposed);
  const blocked = '本次修改会覆盖已核验的批注位置。请只修改尚未处理的部分。';
  if (!next || !cumulative || covered.some((range) => !cumulative.some((edit) => touches(edit, range)))) {
    throw new Error(blocked);
  }
  let shift = 0;
  for (const edit of restored) {
    const start = edit.offset + shift;
    const end = start + inserted(edit);
    shift += end - start - edit.removed;
    if (!covered.some((range) => touches(edit, range))) continue;
    // A removal leaves an empty boundary. Reinserting there can undo it;
    // an insertion immediately outside a non-empty hunk need not touch it.
    for (const change of next) {
      const from = change.offset;
      const to = from + change.removed;
      if (start === end ? from <= start && to >= end : from < end && to > start) throw new Error(blocked);
    }
  }
}
