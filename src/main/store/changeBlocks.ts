import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { diffArrays } from 'diff';
import type { ChangeSelection, FileReviewBlock, FileVersionGuard } from '../../shared/fileReview';
import type { FileDiffRecord } from '../../shared/types';
import { captureFileVersion, matchesFileVersion, restoreExisting } from './fileVersionGuard';
import type { CapturedEdit } from './reviewLines';

const maxBytes = 2 * 1024 * 1024;

function lines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+/g) ?? [];
}

function digest(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

function naturalNumber(n: unknown) {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

export function isCapturedEdits(edits: unknown, rows: number): edits is CapturedEdit[] {
  if (!Array.isArray(edits) || !edits.length || edits.length > rows) return false;
  let previous = 0;
  for (const edit of edits) {
    if (
      !edit ||
      typeof edit !== 'object' ||
      !naturalNumber(edit.start) ||
      !naturalNumber(edit.end) ||
      edit.start < previous ||
      edit.end <= edit.start ||
      edit.end > rows ||
      !naturalNumber(edit.offset) ||
      !naturalNumber(edit.removed) ||
      typeof edit.insert !== 'string'
    )
      return false;
    previous = edit.end;
  }
  return true;
}

interface Replacement {
  at: number;
  count: number;
  insert: string;
}

// Reconstruct the immutable before/after pair and the version expected after any
// earlier selections. The renderer can only name blocks, never supply file text.
function reconstruct(original: string[], edits: CapturedEdit[], change: FileDiffRecord) {
  const ids = edits.map((_, i) => 'block-' + (i + 1));
  const reverted = new Set(change.revertedBlocks ?? (change.reverted ? ids : []));
  if (
    [...reverted].some((id) => !ids.includes(id)) ||
    Boolean(change.reverted) !== (reverted.size === ids.length)
  ) {
    throw new Error('撤销历史有误。');
  }
  const expected: string[] = [];
  const after: string[] = [];
  let cursor = 0;
  const replacements = edits.map(({ offset, removed, insert }, i) => {
    if (offset < cursor || offset + removed > original.length) throw new Error('差异范围已失效。');
    const unchanged = original.slice(cursor, offset);
    for (const line of unchanged) expected.push(line);
    after.push(unchanged.join(''), insert);
    const old = original.slice(offset, offset + removed);
    const undone = reverted.has(ids[i]);
    const current = undone ? old : lines(insert);
    const at = expected.length;
    for (const line of current) expected.push(line);
    cursor = offset + removed;
    return { at, count: current.length, insert: undone ? insert : old.join('') };
  });
  const tail = original.slice(cursor);
  for (const line of tail) expected.push(line);
  after.push(tail.join(''));
  if (digest(after.join('')) !== change.review?.result.digest) throw new Error('原始变更内容与快照不一致。');
  return { ids, reverted, expected, replacements };
}

/** Only captured content participates in the turn diff, never intervening user edits. */
export function selectedBytes(original: Buffer, edits: CapturedEdit[], change: FileDiffRecord) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(original);
  return Buffer.from(reconstruct(lines(text), edits, change).expected.join(''));
}

// Require a contiguous match at the same alignment in both directions. An
// insertion into a deleted range or a choice between duplicates is a conflict.
function alignment(source: string[], live: string[]) {
  const chunks = diffArrays(source, live, { timeout: 45, maxEditLength: 4000 });
  if (!chunks) return;
  const map = new Int32Array(source.length).fill(-1);
  let before = 0;
  let after = 0;
  for (const part of chunks) {
    if (part.added) after += part.count;
    else if (part.removed) before += part.count;
    else for (let i = 0; i < part.count; i++) map[before++] = after++;
  }
  return map;
}

function frequencies(rows: string[]) {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row, (counts.get(row) ?? 0) + 1);
  return counts;
}

function locate(expected: string[], live: string[]) {
  const forward = alignment(expected, live);
  const reverse = forward && alignment([...expected].reverse(), [...live].reverse());
  const originalCounts = frequencies(expected);
  const currentCounts = frequencies(live);
  function position(index: number) {
    if (!forward || !reverse || index < 0 || index >= expected.length) return -1;
    const row = forward[index];
    return row >= 0 && reverse[expected.length - 1 - index] === live.length - 1 - row ? row : -1;
  }
  // A duplicated paragraph can score better than the original after a user
  // rewrites it. Require a unique neighbour outside the edit, in the context
  // shown to the user, even if both alignments choose the very same copy.
  function anchored(before: number, after: number, step: 1 | -1) {
    for (let i = 0; i < 3; i++, before += step, after += step) {
      if (after < 0 || position(before) !== after) return false;
      const row = expected[before];
      if (row.trim() && originalCounts.get(row) === 1 && currentCounts.get(row) === 1) return true;
    }
    return false;
  }
  return ({ at, count, insert }: Replacement) => {
    // Empty ranges must still have their two original boundaries.
    if (!count) {
      const left = at === 0 ? 0 : position(at - 1) + 1;
      const right = at === expected.length ? live.length : position(at);
      if (left !== right || (at && !left)) return -1;
      return anchored(at - 1, left - 1, -1) || anchored(at, left, 1) ? left : -1;
    }
    const start = position(at);
    if (start < 0) return -1;
    for (let i = 1; i < count; i++) if (position(at + i) !== start + i) return -1;
    const end = start + count;
    // Keep a line without a trailing newline at EOF. Otherwise the edit
    // would concatenate the last line with a later addition by the user.
    if (end !== live.length && insert && !insert.endsWith('\n')) return -1;
    return anchored(at - 1, start - 1, -1) || anchored(at + count, end, 1) ? start : -1;
  };
}

function readText(file: string, version: FileVersionGuard) {
  if (!version.exists || version.size === undefined || version.size > maxBytes)
    throw new Error('无法预览此文件。');
  const bytes = fs.readFileSync(file);
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (text.includes('\0') || digest(text) !== version.digest) throw new Error('读取期间文件已变化。');
  return text;
}

export function planSelection(backup: string, change: FileDiffRecord, edits: CapturedEdit[]) {
  const proof = change.review;
  if (
    !proof?.backup?.exists ||
    !proof.result.exists ||
    !change.existedBefore ||
    (change.operation !== 'edit' && change.operation !== 'write') ||
    change.previousPath ||
    !matchesFileVersion(backup, proof.backup)
  )
    throw new Error('没有可用的原始编辑记录。');
  const current = captureFileVersion(change.filePath);
  if (
    !current.exists ||
    current.identity !== proof.result.identity ||
    current.realPath !== proof.result.realPath
  )
    throw new Error('文件已被替换，已保留现有版本。');
  const { ids, reverted, expected, replacements } = reconstruct(
    lines(readText(backup, proof.backup)),
    edits,
    change
  );
  const text = readText(change.filePath, current);
  const changed = text !== expected.join('');
  const live = changed ? lines(text) : expected;
  if (live.length > 120_000) throw new Error('文件行数过多。');
  const find = changed ? locate(expected, live) : (item: Replacement) => item.at;
  const blocks = edits.map(({ start, end }, i): FileReviewBlock => {
    const id = ids[i];
    const item = replacements[i];
    item.at = find(item);
    return { id, start, end, state: item.at < 0 ? 'conflict' : reverted.has(id) ? 'reverted' : 'active' };
  });
  const stat = fs.statSync(change.filePath, { bigint: true });
  const revision = digest(
    JSON.stringify([
      change.id,
      change.snapshotId,
      proof.preview.digest,
      current,
      String(stat.mtimeNs),
      String(stat.ctimeNs),
      change.selectionVersion ?? 0,
      [...reverted]
    ])
  );
  return { blocks, revision, changed, current, live, replacements, reverted };
}

type Plan = ReturnType<typeof planSelection>;

export function commitSelection(dir: string, change: FileDiffRecord, plan: Plan, selection: ChangeSelection) {
  const { blocks, revision, current, live, replacements, reverted } = plan;
  if (selection.revision !== revision) throw new Error('文件或选择已变化。请刷新后重新核对。');
  const undo = selection.direction === 'undo';
  const selected = new Set(selection.blockIds);
  const output: string[] = [];
  let cursor = 0;
  for (const [i, block] of blocks.entries()) {
    if (!selected.delete(block.id)) continue;
    const { at, count, insert } = replacements[i];
    if (at < cursor || block.state !== (undo ? 'active' : 'reverted')) {
      throw new Error('所选部分已有其他修改，未写入任何改动。');
    }
    output.push(live.slice(cursor, at).join(''), insert);
    cursor = at + count;
    if (undo) reverted.add(block.id);
    else reverted.delete(block.id);
  }
  if (selected.size) throw new Error('找不到所选改动。');
  output.push(live.slice(cursor).join(''));
  const text = output.join('');
  if (Buffer.byteLength(text) > maxBytes || digest(text) === current.digest) {
    throw new Error('修改范围过大或未产生可核对的差异。');
  }
  const staged = path.join(dir, '.selection-' + randomUUID());
  const fd = fs.openSync(staged, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, text);
    } finally {
      fs.closeSync(fd);
    }
    const source = captureFileVersion(staged);
    if (source.digest !== digest(text)) throw new Error('无法核对待写入的内容。');
    restoreExisting(staged, change.filePath, current, source);
    change.revertedBlocks = blocks.filter((block) => reverted.has(block.id)).map((block) => block.id);
    change.reverted = reverted.size === blocks.length;
    change.selectionVersion = (change.selectionVersion ?? 0) + 1;
    return { from: current, to: { ...current, size: source.size, digest: source.digest } };
  } finally {
    try {
      fs.unlinkSync(staged);
    } catch {
      /* A verified write must not be repeated on cleanup failure. */
    }
  }
}
