import { createHash } from 'node:crypto';
import path from 'node:path';
import type { AgentSession, ChatMessage, TaskCheckpoint } from '../../shared/types';
import type { FileVersionGuard } from '../../shared/fileReview';
import { captureFileVersion, matchesFileVersion } from '../store/fileVersionGuard';
import { getSharedUndoLedger } from '../store/undoLedger';
import { tableDestination } from './chatTableExport';
import type { PageLookup } from './tabLookupIntent';
import { assertTaskPath } from './taskPath';

type Publication = NonNullable<TaskCheckpoint['pageExport']>;

/** Pin the exact request and destination across login, without storing a browser handle or page snapshot. */
export function bindTabWorkbook(
  request: { lookup: PageLookup; filename?: string },
  session: AgentSession,
  original: ChatMessage,
  origin: string,
  previous?: Publication,
  revision?: { filename?: string; notes: NonNullable<TaskCheckpoint['steeringNotes']> }
) {
  const workspace = session.workspaceDir;
  const cwd = session.currentCwd || workspace;
  const destination = { filename: revision?.filename ?? request.filename };
  const outputPath = previous?.outputPath ?? tableDestination(destination, workspace, cwd).outputPath;
  const identity = () =>
    createHash('sha256')
      .update(
        JSON.stringify([
          session.id,
          original.id,
          original.content,
          origin,
          session.workspaceDir,
          session.currentCwd || session.workspaceDir,
          outputPath,
          request,
          // Preserve older pins with no revisions. A recovery must match the
          // exact ordered edits and can only verify the already published file.
          ...(revision?.notes.length ? [revision.notes.map(({ id, text }) => [id, text])] : [])
        ])
      )
      .digest('hex');
  const requestId = identity();
  if (previous && previous.requestId !== requestId) throw new Error('导出要求或目录已改变，请重新发起导出。');
  assertTaskPath(workspace, outputPath);
  const pin: Publication = previous ?? { requestId, outputPath, destination: captureFileVersion(outputPath) };
  if (pin.destination.exists || !pin.destination.identity) throw new Error('无法核实原保存目录。');
  if (pin.publication) {
    if (
      !pin.publication.exists ||
      !pin.publication.identity ||
      !pin.publication.digest ||
      pin.publication.realPath !== pin.destination.realPath ||
      !matchesFileVersion(outputPath, pin.publication)
    ) {
      throw new Error('原工作簿不存在或已被更改。为避免重复写入，请核对文件后重新提出要求。');
    }
    return { recovered: true as const, outputPath, publication: pin.publication };
  }
  if (pin.observed) throw new Error('网页核对已中断，请在原账号中重新发起导出。');
  const target = tableDestination({ filename: path.basename(outputPath) }, workspace, cwd);
  const verifyDestination = (file: string) => {
    if (identity() !== requestId || file !== outputPath || target.outputPath !== outputPath) {
      throw new Error('导出目标已改变，请重新发起导出。');
    }
    target.verifyDestination(outputPath);
    if (!matchesFileVersion(outputPath, pin.destination))
      throw new Error('原保存目录已被替换，请重新发起导出。');
  };
  verifyDestination(outputPath);
  return { recovered: false as const, outputPath, pin, verifyDestination };
}

/** An interrupted writer may only reclaim its own sealed undo entry. */
export function recoveredUndo(
  dataDir: string,
  sessionId: string,
  outputPath: string,
  proof: FileVersionGuard
) {
  const ledger = getSharedUndoLedger(dataDir);
  return ledger
    .list(50, true)
    .find(
      (tx) =>
        tx.sessionId === sessionId &&
        tx.ops.length === 1 &&
        tx.ops[0].kind === 'file_write' &&
        tx.ops[0].filePath === outputPath &&
        tx.ops[0].existedBefore === false &&
        tx.seal?.length === 1 &&
        tx.seal[0].filePath === outputPath &&
        tx.seal[0].version.identity === proof.identity &&
        tx.seal[0].version.digest === proof.digest
    );
}
