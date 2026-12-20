import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FileVersionGuard, ReviewStamp } from '../../shared/fileReview';
import { isSessionId } from '../../shared/sessionHistory';
import type { TurnReview, TurnReviewFile } from '../../shared/turnReview';
import type { AgentSession, FileDiffRecord } from '../../shared/types';
import { executable, previewBytes, reviewStamp, turnSnapshot } from './fileChanges';
import { matchesFileVersion, sourceFileName } from './fileVersionGuard';
import { reviewLines } from './reviewLines';
import { buildTurnPatch, type TurnPatchFile } from './turnPatch';

type History = Pick<AgentSession, 'id' | 'workspaceDir' | 'messages' | 'fileDiffs'>;
type Snapshot = ReturnType<typeof turnSnapshot>;
interface Delta {
  before?: Buffer;
  beforeMode?: boolean;
  original?: FileVersionGuard;
  result: FileVersionGuard;
  afterMode?: boolean;
}
interface Chain {
  path: string;
  changes: number;
  first?: Delta;
  last?: Delta;
  notice?: string;
}

const MAX_BYTES = 2 * 1024 * 1024;
const missing = '备份或差异记录不完整，请逐笔核对。';
const changed = '文件已被替换或另有修改，无法核实本轮结果。';
const unavailable = '部分文件无法完整核验，未生成整轮补丁。';
const empty = Buffer.alloc(0);

/** A selection on a previous edit can happen *after* later writes. Bind its
 * verified result to the last write at this path, keeping every backup intact.
 * Never adopt a user's interleaved edits as part of this reply. */
export function recordTurnAdjustment(
  session: History,
  change: FileDiffRecord,
  { from, to }: { from: FileVersionGuard; to: FileVersionGuard }
) {
  const row = session.fileDiffs.find(
    (item) =>
      item.messageId === change.messageId &&
      (item.review?.result?.realPath === from.realPath || item.review?.previous?.realPath === from.realPath)
  );
  const proof = row?.review;
  if (!proof || from.realPath !== to.realPath) return;
  const movedFrom = proof.previous?.realPath === from.realPath;
  const end = movedFrom ? (proof.adjustedPrevious ?? proof.previous) : (proof.adjusted ?? proof.result);
  if (
    !end ||
    end.exists !== from.exists ||
    end.identity !== from.identity ||
    end.size !== from.size ||
    end.digest !== from.digest
  )
    return;
  if (movedFrom) proof.adjustedPrevious = to;
  else proof.adjusted = to;
}

function history(session: History, messageId: string) {
  const messages = session.messages.filter((item) => item.id === messageId);
  const [owner] = messages;
  if (
    !isSessionId(session.id) ||
    !isSessionId(messageId) ||
    messages.length !== 1 ||
    owner.role !== 'assistant' ||
    owner.inherited
  )
    throw new Error('请选择本会话中的助手回复。');
  if (session.messages.some((item) => item.runStatus === 'running'))
    throw new Error('请在任务结束后查看最终差异。');
  const rows = session.fileDiffs.filter((item) => item.messageId === messageId).reverse();
  if (!rows.length) throw new Error('没有找到这轮的改动。');
  // Older installations evicted individual records at the 100-entry boundary.
  // A surviving suffix must never be labelled as a complete turn.
  if (
    owner.changeHistoryTruncated ||
    (session.fileDiffs.length >= 100 &&
      session.fileDiffs.at(-1)?.messageId === messageId &&
      session.fileDiffs[0].messageId !== messageId &&
      rows.some((row) => !row.review?.original))
  )
    throw new Error('部分改动记录已过期，请逐笔核对。');
  if (rows.length > 100) throw new Error('本轮操作超过 100 次，请分文件查看。');
  const ids = new Set(rows.map((row) => row.id));
  const snapshots = new Set(rows.map((row) => row.snapshotId).filter(Boolean));
  if (
    rows.some((row) => !isSessionId(row.id)) ||
    session.fileDiffs.filter((row) => ids.has(row.id)).length !== ids.size ||
    session.fileDiffs.filter((row) => snapshots.has(row.snapshotId)).length !== snapshots.size
  )
    throw new Error('无法确定本轮改动的归属。');
  return rows;
}

// Link successive writes using the previous result and the next *backup*.
// Comparing just the first and last versions would include edits made by the user.
function continuous(last: Delta, next: Delta) {
  const { result } = last;
  return (
    result.exists === Boolean(next.before) &&
    result.size === next.before?.length &&
    result.digest === next.original?.digest &&
    (last.afterMode === undefined || last.afterMode === next.beforeMode) &&
    (!next.original
      ? !next.before
      : result.realPath === next.original.realPath && result.identity === next.original.identity)
  );
}

function append(chain: Chain, step: Delta) {
  if (chain.last && !continuous(chain.last, step))
    chain.notice = '两次操作之间文件有变化，无法分离本轮改动。';
  chain.first ??= step;
  chain.last = step;
}

function collect(dir: string, root: string, workspace: string, records: FileDiffRecord[]) {
  const groups = new Map<string, Chain>();
  let budget = 32 * 1024 * 1024;
  const deadline = performance.now() + 400;
  function group(file: string) {
    const name = sourceFileName(workspace, file) ?? sourceFileName(root, file);
    if (!name || path.resolve(file) !== file) throw new Error('包含工作目录以外或受保护的路径，请逐笔核对。');
    const entry = groups.get(name) ?? { path: name, changes: 0 };
    entry.changes++;
    groups.set(name, entry);
    return entry;
  }
  for (const row of records) {
    const dest = group(row.filePath);
    const src = row.previousPath ? group(row.previousPath) : dest;
    const proof = row.review;
    if (
      !proof?.result ||
      !proof.preview ||
      path.resolve(root, dest.path) !== proof.result.realPath ||
      (row.previousPath && path.resolve(root, src.path) !== proof.previous?.realPath) ||
      (row.previousPath && src === dest)
    ) {
      dest.notice = src.notice = missing;
      continue;
    }
    if (row.reverted && (!row.selectionVersion || !proof.original) && !proof.adjusted) continue;
    const sizes = [proof.backup?.size ?? 0, proof.preview.size, proof.result.size ?? 0];
    if (
      sizes.some((size) => size === undefined || size > MAX_BYTES || size < 0 || !Number.isSafeInteger(size))
    ) {
      dest.notice = src.notice = '文件过大或快照大小不可用，请逐笔核对。';
      continue;
    }
    budget -= (proof.backup?.size ?? 0) + (proof.preview.size ?? 0) + (proof.result.size ?? 0);
    if (budget < 0 || performance.now() > deadline) throw new Error('本轮改动过大，请分文件查看。');
    let snapshot: Snapshot;
    try {
      snapshot = turnSnapshot(dir, row);
    } catch {
      dest.notice = src.notice = missing;
      continue;
    }
    const { before, result, wasExecutable, original } = snapshot;
    if (
      result.realPath !== proof.result.realPath ||
      (proof.adjustedPrevious && proof.adjustedPrevious.realPath !== proof.previous?.realPath)
    ) {
      dest.notice = src.notice = missing;
      continue;
    }
    const start = { before, beforeMode: wasExecutable, original };
    const afterMode = result.exists ? (proof.executableAfter ?? wasExecutable ?? false) : undefined;
    const end = { result, afterMode };
    // A move with simultaneous edits is a deletion and an addition. Further
    // changes at either path remain independent, including moves back.
    if (proof.previous) {
      append(src, {
        ...start,
        result: proof.adjustedPrevious ?? proof.previous,
        afterMode: proof.adjustedPrevious?.exists ? wasExecutable : undefined
      });
      append(dest, end);
    } else {
      append(dest, { ...start, ...end });
    }
  }
  return groups;
}

function mode(isExecutable: boolean | undefined) {
  return isExecutable === undefined ? undefined : isExecutable ? '100755' : '100644';
}

interface ObservedFile {
  name: string;
  stamp?: ReviewStamp;
}

function compare(
  root: string,
  chain: Chain,
  patches: TurnPatchFile[],
  stamps: ObservedFile[]
): TurnReviewFile {
  const { first, last, changes, path: name, notice } = chain;
  const item = { path: name, changes };
  if (notice) return { ...item, operation: 'unavailable', notice };
  if (!first || !last) return { ...item, operation: 'unchanged', notice: '本轮在此路径的操作已撤销。' };
  const file = path.resolve(root, name);
  const { result } = last;
  const before = first.before;
  let after: Buffer | undefined;
  let afterMode: boolean | undefined;
  try {
    if (result.exists) {
      const stamp = reviewStamp(file);
      after = previewBytes(file, result);
      afterMode = executable(file);
      const finalStamp = reviewStamp(file);
      if (
        !after ||
        stamp.mtimeNs !== finalStamp.mtimeNs ||
        stamp.ctimeNs !== finalStamp.ctimeNs ||
        (last.afterMode !== undefined && last.afterMode !== afterMode)
      )
        throw new Error(changed);
      stamps.push({ name, stamp });
    } else {
      if (fs.lstatSync(file, { throwIfNoEntry: false }) || !matchesFileVersion(file, result))
        throw new Error(changed);
      stamps.push({ name });
    }
  } catch {
    return { ...item, operation: 'unavailable', notice: changed };
  }
  if ((!before && !after) || (before && after && before.equals(after) && first.beforeMode === afterMode))
    return { ...item, operation: 'unchanged' };
  const review = reviewLines(before ?? empty, after ?? empty);
  if (review.truncated)
    return { ...item, operation: 'unavailable', notice: review.notice ?? '差异过大，未能完整预览。' };
  const operation = !before ? 'create' : !after ? 'delete' : 'edit';
  patches.push({ path: name, before, after, beforeMode: mode(first.beforeMode), afterMode: mode(afterMode) });
  const permissions =
    first.beforeMode !== afterMode && (operation === 'edit' || first.beforeMode || afterMode)
      ? afterMode
        ? '新增执行权限。'
        : '移除执行权限。'
      : undefined;
  return { ...item, operation, review, notice: permissions };
}

/** A read-only view of this reply's validated snapshots, independent of the Git index. */
export function reviewTurnChanges(dir: string, session: History, messageId: string): TurnReview {
  const rows = history(session, messageId);
  if (!path.isAbsolute(session.workspaceDir)) throw new Error('请核对工作目录。');
  const root = fs.realpathSync.native(session.workspaceDir);
  const groups = collect(dir, root, session.workspaceDir, rows);
  const stamps: ObservedFile[] = [];
  const patches: TurnPatchFile[] = [];
  const files: TurnReviewFile[] = [];
  const deadline = performance.now() + 400;
  let remaining = MAX_BYTES;
  for (const chain of groups.values()) {
    const file = compare(root, chain, patches, stamps);
    remaining -= Buffer.byteLength(JSON.stringify(file));
    if (remaining < 0 || performance.now() > deadline) throw new Error('本轮差异过大，请分文件查看。');
    files.push(file);
  }
  let patch: string | undefined;
  let notice: string | undefined;
  if (files.some((file) => file.operation === 'unavailable')) notice = unavailable;
  else if (patches.length) {
    try {
      patch = buildTurnPatch(patches);
    } catch (error) {
      notice = error instanceof Error ? error.message : '无法生成完整补丁。';
    }
  }
  // A different process can edit the first file while later files are being
  // compared. Check the whole set once more before handing out a patch.
  if (patch) {
    try {
      for (const { name, stamp } of stamps) {
        const file = path.resolve(root, name);
        if (!stamp) {
          if (fs.lstatSync(file, { throwIfNoEntry: false })) throw new Error(changed);
          continue;
        }
        const current = reviewStamp(file);
        if (
          current.ctimeNs !== stamp.ctimeNs ||
          current.mtimeNs !== stamp.mtimeNs ||
          fs.realpathSync.native(file) !== file
        )
          throw new Error(changed);
      }
    } catch {
      throw new Error('汇总期间文件已变化，请刷新后重新审阅。');
    }
  }
  const revision = createHash('sha256')
    .update(
      JSON.stringify([
        session.id,
        messageId,
        root,
        rows.map((item) => [
          item.id,
          item.snapshotId,
          item.selectionVersion,
          item.reverted,
          item.revertedBlocks,
          item.review
        ]),
        stamps,
        files,
        notice
      ])
    )
    .update(patch ?? '')
    .digest('hex');
  return { revision, files, patch, notice };
}
