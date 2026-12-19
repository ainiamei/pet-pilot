import * as path from 'node:path';
import { getSharedUndoLedger } from '../../store/undoLedger';
import type { ToolExecutionContext } from './builtinTools';
import type { PatchOptions } from './codexPatchEngine';

/** Share one transaction across approved edits, but retain a separate review for each completed file. */
export function createPatchRecorder(
  context: Pick<ToolExecutionContext, 'store' | 'onFileDiff' | 'onPlannedEdits' | 'onPatchCreate'>
) {
  const { store } = context;
  const ledger = getSharedUndoLedger(path.dirname(store.getWorkflowFile()));
  let transactionId: string | undefined;
  const options: PatchOptions = {
    onPlannedEdits: context.onPlannedEdits,
    onPatchCreate: context.onPatchCreate,
    onBeforeChange(filePath) {
      if (!context.onFileDiff || !store.createFileSnapshot || !store.finishFileSnapshot) return;
      const snapshot = store.createFileSnapshot(filePath);
      return (change) => {
        const record = store.finishFileSnapshot(snapshot, { ...change, transactionId });
        context.onFileDiff(record);
      };
    },
    onBeforeFileWrite(filePath) {
      const transaction = ledger.recordFileBeforeChange(filePath, {
        txId: transactionId,
        requireSeal: true,
        label: `多文件补丁 (${path.basename(filePath)})`
      });
      transactionId = transaction.id;
    },
    onFileMove(fromPath, toPath) {
      const transaction = ledger.recordFileMove(fromPath, toPath, {
        txId: transactionId,
        requireSeal: true,
        label: `补丁重命名 ${path.basename(fromPath)}`
      });
      transactionId = transaction.id;
    }
  };
  return {
    options,
    // On interruption an incomplete transaction must not undo writes that never succeeded.
    seal() {
      if (transactionId) ledger.sealTransaction(transactionId);
    }
  };
}
