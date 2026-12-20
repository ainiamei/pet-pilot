import { diffLines } from 'diff';
import type { FileReview, FileReviewLine } from '../../shared/fileReview';

const context = 3;
const maxRows = 900;
const maxBytes = 2 * 1024 * 1024;

/** Private data kept in the sealed preview. Retain exact bytes including line endings. */
export interface CapturedEdit {
  start: number;
  end: number;
  offset: number;
  removed: number;
  insert: string;
}

export function unavailableReview(reason: string): FileReview {
  return { lines: [], additions: 0, deletions: 0, truncated: true, notice: reason, canRevert: false };
}

// Bound the comparison independently of how much text ends up in the UI.
// Large replacements should never block the event loop for seconds.
export function reviewLines(before: Buffer, after: Buffer, edits?: CapturedEdit[]): FileReview {
  if (before.length > maxBytes || after.length > maxBytes) {
    return unavailableReview('文件超过 2 MB，未生成行级预览。');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let source: string;
  let destination: string;
  try {
    source = decoder.decode(before);
    destination = decoder.decode(after);
  } catch {
    return unavailableReview('文件不是 UTF-8 文本，无法按行预览。');
  }
  if (source.includes('\0') || destination.includes('\0'))
    return unavailableReview('二进制文件无法按行预览。');
  if (source === destination)
    return { lines: [], additions: 0, deletions: 0, truncated: false, canRevert: false };
  const lineBreaks = (source.match(/\n/g)?.length ?? 0) + (destination.match(/\n/g)?.length ?? 0);
  if (lineBreaks > 120_000) {
    return unavailableReview('文件行数过多，未生成行级预览。');
  }
  // A suspended process can spend the wall-clock limit without doing any
  // work. For tiny inputs the line and byte caps already bound the worst case.
  const small = lineBreaks + 2 <= 128 && before.length + after.length <= 8192;
  const chunks = diffLines(
    source,
    destination,
    small ? { maxEditLength: 128 } : { timeout: 50, maxEditLength: 4000 }
  );
  if (!chunks) return unavailableReview('改动范围过大，未生成行级预览。');
  let oldLine = 1;
  let newLine = 1;
  const lines: FileReviewLine[] = [];
  let remaining = 180_000;
  let truncated = false;
  let additions = 0;
  let deletions = 0;
  function show(line: FileReviewLine) {
    if (lines.length >= maxRows || remaining <= 0) {
      truncated = true;
      return;
    }
    const limit = Math.min(remaining, 4096);
    if (line.text.length > limit) {
      line.text = line.text.slice(0, limit) + '…';
      truncated = true;
    }
    remaining -= line.text.length;
    lines.push(line);
  }
  let edit: CapturedEdit | undefined;
  for (const [index, chunk] of chunks.entries()) {
    const { added, removed, count, value } = chunk;
    if (added) additions += count;
    if (removed) deletions += count;
    const parts = value.split('\n');
    const unchanged = !added && !removed;
    if (unchanged) edit = undefined;
    else if (edits) {
      if (!edit) {
        edit = { start: lines.length, end: lines.length, offset: oldLine - 1, removed: 0, insert: '' };
        edits.push(edit);
      }
      if (removed) edit.removed += count;
      if (added) edit.insert += value;
    }
    const start = index === 0 ? 0 : context;
    const end = count - (index === chunks.length - 1 ? 0 : context);
    for (let i = 0; i < count; i++) {
      if (unchanged && i === start && end > start) {
        const skip = end - start;
        show({ kind: 'gap', text: '省略 ' + skip + ' 行未改动内容' });
        oldLine += skip;
        newLine += skip;
        i = end - 1;
        continue;
      }
      show({
        kind: added ? 'add' : removed ? 'remove' : 'context',
        text: parts[i].replace(/\r$/, ''),
        oldLine: added ? undefined : oldLine++,
        newLine: removed ? undefined : newLine++
      });
      if (!unchanged && i === count - 1 && !value.endsWith('\n')) {
        show({ kind: 'gap', text: '文件末尾无换行符' });
      }
    }
    if (edit) edit.end = lines.length;
  }
  if (truncated && edits) edits.length = 0;
  return {
    lines,
    additions,
    deletions,
    truncated,
    canRevert: false,
    notice: truncated ? '仅展示部分差异，增删行数按完整内容统计。' : undefined
  };
}
