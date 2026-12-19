import type { AgentSession } from '../../shared/types';
import type { ActionUndoLedger } from '../store/undoLedger';

// Wall-clock proximity cannot establish ownership while conversations run in parallel.
export function conversationTransactions(ledger: ActionUndoLedger, session?: AgentSession) {
  if (!session) return [];
  const owned = new Set<string>();
  for (const change of session.fileDiffs) {
    if (change.messageId && change.review?.transactionId) owned.add(change.review.transactionId);
  }
  for (const message of session.messages) {
    if (message.inherited) continue;
    for (const id of message.undoTransactionIds ?? []) owned.add(id);
  }
  return ledger.list(50).filter((tx) => owned.has(tx.id));
}

export function selectTransaction(ledger: ActionUndoLedger, session: AgentSession | undefined, id: unknown) {
  const candidates = conversationTransactions(ledger, session);
  // A repeated implicit request must not fall through to an older transaction.
  return id === undefined ? candidates[0] : candidates.find((tx) => tx.id === id);
}
