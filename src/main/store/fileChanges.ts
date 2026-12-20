import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  isFileReview,
  parseChangeSelection,
  type ChangeSelection,
  type FileVersionGuard,
  type FileReview
} from '../../shared/fileReview';
import { isSessionId } from '../../shared/sessionHistory';
import type { AgentSession, FileDiffRecord } from '../../shared/types';
import { captureFileVersion, matchesFileVersion, restoreExisting, sourceFileName } from './fileVersionGuard';
import { reviewLines, unavailableReview, type CapturedEdit } from './reviewLines';
import { commitSelection, isCapturedEdits, planSelection } from './changeBlocks';

export interface PendingSnapshot {
  snapshotId: string;
  existedBefore: boolean;
  backup?: FileVersionGuard;
  original?: FileVersionGuard;
}

export interface FinishedChange {
  filePath: string;
  operation: FileDiffRecord['operation'];
  previousPath?: string;
  transactionId?: string;
}

function files(dir: string, id?: string) {
  if (!id || !/^snap_[0-9a-f-]{36}$/.test(id)) throw new Error('该记录没有可核验的快照。');
  return { backup: path.join(dir, id + '.bak'), preview: path.join(dir, id + '.review.json') };
}

export function beginSnapshot(dir: string, filePath: string): PendingSnapshot {
  const snapshotId = 'snap_' + randomUUID();
  const { backup } = files(dir, snapshotId);
  const original = captureFileVersion(filePath);
  if (!original.exists) return { snapshotId, existedBefore: false, original };
  fs.copyFileSync(filePath, backup, fs.constants.COPYFILE_EXCL);
  const version = captureFileVersion(backup);
  if (!version.exists || version.digest !== original.digest) {
    throw new Error('保存快照时源文件已变化，请重新读取后再编辑。');
  }
  return { snapshotId, existedBefore: true, backup: version, original };
}

function previewBytes(file: string, version: FileVersionGuard | undefined) {
  if (!version?.exists) return Buffer.alloc(0);
  const maxBytes = 2 * 1024 * 1024;
  if (typeof version.size !== 'number' || version.size > maxBytes) return;
  // Read through the same descriptor used to verify the digest and identity.
  const chunks: Buffer[] = [];
  const actual = captureFileVersion(file, { realPath: version.realPath, maxBytes, chunks });
  if (
    !actual.exists ||
    actual.identity !== version.identity ||
    actual.digest !== version.digest ||
    actual.size !== version.size
  )
    throw new Error('生成预览时文件已变更。');
  return Buffer.concat(chunks);
}

export function finishSnapshot(
  dir: string,
  snapshot: PendingSnapshot,
  change: FinishedChange
): FileDiffRecord {
  const { filePath, operation, previousPath, transactionId } = change;
  const { snapshotId, existedBefore, original, backup } = snapshot;
  const record: FileDiffRecord = {
    id: 'diff_' + randomUUID(),
    snapshotId,
    filePath,
    operation,
    previousPath,
    existedBefore,
    timestamp: Date.now(),
    beforeSnippet: '',
    afterSnippet: ''
  };
  // A completed mutation must be visible even when the disk fills during
  // review capture. Leave the change non-reversible if any evidence is missing.
  try {
    const saved = files(dir, snapshotId);
    const result = captureFileVersion(filePath);
    const previous = previousPath ? captureFileVersion(previousPath) : undefined;
    if (
      !original ||
      (operation === 'move') !== Boolean(previous) ||
      (operation === 'delete') === result.exists ||
      previous?.exists ||
      original.realPath !== (previous ?? result).realPath ||
      existedBefore !== Boolean(backup) ||
      (existedBefore && result.exists && original.identity !== result.identity) ||
      (backup && !matchesFileVersion(saved.backup, backup))
    ) {
      throw new Error('落盘后的文件与记录不一致。');
    }
    const before = previewBytes(saved.backup, backup);
    const after = previewBytes(filePath, result);
    const edits: CapturedEdit[] | undefined =
      existedBefore && (operation === 'edit' || operation === 'write') ? [] : undefined;
    const review =
      before && after
        ? reviewLines(before, after, edits)
        : unavailableReview('文件超过 2 MB，未生成行级预览。');
    if (!matchesFileVersion(filePath, result)) throw new Error('生成预览时文件已变更。');
    const recordText = edits?.length ? JSON.stringify({ ...review, edits }) : '';
    const stored =
      recordText && Buffer.byteLength(recordText) <= 2 * 1024 * 1024 ? recordText : JSON.stringify(review);
    fs.writeFileSync(saved.preview, stored, { flag: 'wx', mode: 0o600 });
    record.review = { result, previous, backup, transactionId, preview: captureFileVersion(saved.preview) };
  } catch {
    // Without the review field the UI offers inspection only.
  }
  return record;
}

function detectedConflict(dir: string, change: FileDiffRecord): string | undefined {
  if (change.reverted) return '已撤销这条变更。';
  if (change.revertedBlocks?.length) return '已撤销部分改动。请勾选剩余部分操作。';
  const { review, operation, previousPath, existedBefore, filePath } = change;
  if (!review || !review.result || !review.preview) return '这条记录没有完整的版本凭据，不能自动撤销。';
  const { backup, preview } = files(dir, change.snapshotId);
  if (!matchesFileVersion(preview, review.preview) || !review.preview.exists)
    return '差异记录已损坏，请手动核对。';
  if (
    (operation === 'move') !== Boolean(previousPath) ||
    (operation === 'delete') === review.result.exists ||
    (operation !== 'write' && !existedBefore) ||
    typeof existedBefore !== 'boolean' ||
    existedBefore !== Boolean(review.backup?.exists) ||
    (review.backup && !matchesFileVersion(backup, review.backup))
  ) {
    return '原始备份缺失或已变化，不能自动撤销。';
  }
  if (!matchesFileVersion(filePath, review.result))
    return '文件已变化或被替换，已保留当前内容。请先核对后续修改。';
  if (
    previousPath &&
    (!review.previous || review.previous.exists || !matchesFileVersion(previousPath, review.previous))
  ) {
    return '原路径已被占用或变化，不能移回。';
  }
  if (review.backup && operation !== 'move' && review.result.digest === review.backup.digest)
    return '写入前后内容相同，无需撤销。';
}

function readReview(dir: string, change: FileDiffRecord) {
  const file = files(dir, change.snapshotId).preview;
  if (!change.review?.preview?.exists) throw new Error('差异记录不可用。');
  const bytes = previewBytes(file, change.review.preview);
  if (!bytes) throw new Error('差异记录不可用。');
  const stored: unknown = JSON.parse(bytes.toString('utf8'));
  if (!isFileReview(stored) || stored.blocks || 'commentRevision' in stored || 'commentPath' in stored)
    throw new Error('差异格式错误。');
  if (!('edits' in stored)) return { review: stored };
  const { edits, ...review } = stored;
  if (stored.truncated || !isCapturedEdits(edits, stored.lines.length)) throw new Error('差异块格式错误。');
  return { review, edits };
}

export function reviewSnapshot(dir: string, change: FileDiffRecord): FileReview {
  try {
    const { review, edits } = readReview(dir, change);
    const conflict = detectedConflict(dir, change);
    if (edits) {
      try {
        const { blocks, revision, changed } = planSelection(
          files(dir, change.snapshotId).backup,
          change,
          edits
        );
        const notice = changed
          ? blocks.some((block) => block.state === 'conflict')
            ? '文件已变化，无法准确定位的部分已锁定。'
            : '文件已变化，勾选操作将保留其他编辑。'
          : conflict;
        return { ...review, blocks, revision, canRevert: !conflict, notice };
      } catch {
        // The original diff remains useful even if the live file was replaced.
      }
    }
    return {
      ...review,
      canRevert: !conflict,
      notice: [conflict, review.notice].filter(Boolean).join(' ') || undefined
    };
  } catch {
    return unavailableReview('差异备份已丢失或损坏，请手动核对文件。');
  }
}

/** Resolve a review from session history. Only a complete, unchanged diff may be quoted. */
export function reviewSessionChange(
  dir: string,
  session: Pick<AgentSession, 'id' | 'workspaceDir' | 'messages' | 'fileDiffs'>,
  diffId: string
): FileReview {
  const records = session.fileDiffs.filter((item) => item.id === diffId);
  if (records.length !== 1) throw new Error('无法确定此会话的文件变更记录。');
  const change = records[0];
  const review = reviewSnapshot(dir, change);
  const { filePath, messageId, operation, snapshotId, review: proof } = change;
  if (
    !review.canRevert ||
    review.truncated ||
    review.notice ||
    !review.lines.some((line) => line.kind === 'add' || line.kind === 'remove') ||
    !proof?.result.exists ||
    change.selectionVersion ||
    (operation !== 'write' && operation !== 'edit') ||
    !isSessionId(session.id) ||
    !isSessionId(diffId) ||
    !isSessionId(messageId)
  )
    return review;
  const owners = session.messages.filter((message) => message.id === messageId);
  if (owners.length !== 1 || owners[0].role !== 'assistant' || owners[0].inherited) return review;
  try {
    // Resolve only the workspace root. A symlink or junction below it must
    // never turn a visible relative path into another file or a private path.
    if (!path.isAbsolute(session.workspaceDir) || path.resolve(filePath) !== filePath) return review;
    const root = fs.realpathSync.native(session.workspaceDir);
    const commentPath = sourceFileName(session.workspaceDir, filePath) ?? sourceFileName(root, filePath);
    if (!commentPath || path.resolve(root, commentPath) !== proof.result.realPath) return review;
    const stat = fs.lstatSync(filePath, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) return review;
    const commentRevision = createHash('sha256')
      .update(
        JSON.stringify([
          session.id,
          messageId,
          diffId,
          snapshotId,
          operation,
          commentPath,
          proof.result.realPath,
          proof.result.identity,
          proof.result.digest,
          proof.preview.digest,
          proof.backup?.digest,
          String(stat.mtimeNs),
          String(stat.ctimeNs)
        ])
      )
      .digest('hex');
    return { ...review, commentPath, commentRevision };
  } catch {
    return review;
  }
}

export function applyChangeSelection(dir: string, change: FileDiffRecord, input: ChangeSelection) {
  const selection = parseChangeSelection(input);
  const { edits } = readReview(dir, change);
  if (!edits) throw new Error('此记录不支持分段撤销。');
  const plan = planSelection(files(dir, change.snapshotId).backup, change, edits);
  commitSelection(dir, change, plan, selection);
}

export function restoreSnapshot(dir: string, change: FileDiffRecord) {
  const conflict = detectedConflict(dir, change);
  if (conflict || !change.review) throw new Error(conflict ?? '变更记录不完整。');
  const { filePath, operation, previousPath, review } = change;
  const { backup } = files(dir, change.snapshotId);
  if (operation === 'delete' || operation === 'move') {
    const target = previousPath ?? filePath;
    fs.copyFileSync(backup, target, fs.constants.COPYFILE_EXCL);
    if (operation === 'move') {
      if (!matchesFileVersion(filePath, review.result))
        throw new Error('已恢复原路径，移动后的文件已变化，两个版本均已保留。');
      fs.unlinkSync(filePath);
    }
  } else if (change.existedBefore) {
    restoreExisting(backup, filePath, review.result, review.backup);
  } else {
    fs.unlinkSync(filePath);
  }
  const restored = captureFileVersion(previousPath ?? filePath);
  if (
    restored.exists !== change.existedBefore ||
    restored.digest !== review.backup?.digest ||
    (previousPath && fs.existsSync(filePath))
  )
    throw new Error('未能核验还原结果，请检查文件。');
}

export function discardSnapshot(dir: string, change: FileDiffRecord) {
  if (!change.review) return;
  for (const file of Object.values(files(dir, change.snapshotId))) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // A cleanup failure should never cause a successful edit to be replayed.
    }
  }
}
