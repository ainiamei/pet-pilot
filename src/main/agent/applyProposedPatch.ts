import type { AgentSession, ApprovalRequest } from '../../shared/types';
import { extractPatchBlockFromMessage } from '../../shared/patchProposal';
import { isSessionId } from '../../shared/sessionHistory';
import type { AppStore } from '../store/appStore';
import { applySelectiveHunkDecisions, type HunkDecision } from './hunkApprovalEngine';
import { assertTaskPath } from './taskPath';
import { createPatchRecorder } from './tools/patchRecorder';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function decisions(value: unknown): Record<string, HunkDecision> {
  if (!record(value)) throw new Error('请先选择要接受的修改。');
  const result: Record<string, HunkDecision> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (
      !/^hunk-\d+$/.test(key) ||
      !record(entry) ||
      (entry.action !== 'accept' && entry.action !== 'reject' && entry.action !== 'comment') ||
      (entry.comment !== undefined && typeof entry.comment !== 'string')
    )
      throw new Error('无法核对逐块审阅结果。');
    result[key] = { action: entry.action, comment: entry.comment };
  }
  return result;
}

/** Only apply the exact proposal shown by the original, finished assistant turn. */
export function applyProposedPatch(
  store: AppStore,
  raw: unknown,
  busy: (id: string) => boolean,
  publish: (session: AgentSession) => void,
  pending?: ApprovalRequest
) {
  if (record(raw) && raw.approvalId !== undefined) {
    if (
      !pending ||
      pending.id !== raw.approvalId ||
      !pending.patchText ||
      raw.patchText !== pending.patchText ||
      pending.toolName !== 'apply_patch' ||
      raw.dryRun !== true
    ) {
      throw new Error('该审批已变化，请重新打开当前补丁。');
    }
    const active = store.getSession(pending.sessionId);
    if (!active || raw.cwd !== (active.currentCwd || active.workspaceDir))
      throw new Error('请核对当前工作目录。');
    return applySelectiveHunkDecisions(pending.patchText, raw.cwd, decisions(raw.decisions), {
      dryRun: true
    });
  }
  if (
    !record(raw) ||
    !isSessionId(raw.sessionId) ||
    typeof raw.messageId !== 'string' ||
    typeof raw.patchText !== 'string' ||
    !raw.patchText.trim() ||
    (raw.dryRun !== undefined && typeof raw.dryRun !== 'boolean')
  )
    throw new Error('请选择原会话中的补丁。');
  const session = store.getSession(raw.sessionId);
  const message = session?.messages.find((item) => item.id === raw.messageId);
  if (
    !session ||
    !message ||
    extractPatchBlockFromMessage(message) !== raw.patchText ||
    (session.currentCwd || session.workspaceDir) !== raw.cwd
  )
    throw new Error('会话、目录或补丁已变化，请回到原回复重新核对。');
  if (busy(session.id)) throw new Error('该会话仍有任务，结束后再应用补丁。');
  const recorder = createPatchRecorder({
    store,
    onPlannedEdits: (edits) => {
      for (const edit of edits) assertTaskPath(session.workspaceDir, edit.path);
    },
    onFileDiff: (change) => {
      message.patchApplied = true;
      session.fileDiffs.unshift({ ...change, messageId: message.id });
      store.removeExpiredSnapshots(session);
      store.upsertSession(session, true);
      publish(session);
    }
  });
  const result = applySelectiveHunkDecisions(raw.patchText, raw.cwd, decisions(raw.decisions), {
    ...recorder.options,
    dryRun: raw.dryRun
  });
  if (result.ok && !raw.dryRun) recorder.seal();
  return result;
}
