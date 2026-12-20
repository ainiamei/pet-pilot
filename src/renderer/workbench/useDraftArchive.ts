import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  hasDraft,
  isBlankDraftId,
  parseDraftArchive,
  sameDraftQuote,
  sameDraftQuotes,
  type DraftArchive,
  type PendingSteering,
  type PendingSubmission,
  type SavedDraft
} from '../../shared/workbenchDrafts';
import { eligibleCheckDraft, isLinkedCheck, type PendingCheck } from './checkFollowUpDraft';
import type { QueueEdit } from './components/TurnQueue';
import type { SteeringResult } from '../../shared/steeringReceipt';

export interface ComposerDraft extends SavedDraft {
  error: string;
  steeringPending?: boolean;
  missingReceipts?: string[];
  pastingImages?: boolean;
  queueEdit?: QueueEdit;
  // Only verified sourceQuotes are archived. In-flight hashes are tied to this edit.
  pendingCheck?: PendingCheck;
  followUpDismissed?: boolean;
}

type Drafts = Record<string, ComposerDraft>;
type StorageStatus = 'loading' | 'saved' | 'memory' | 'error' | 'unreadable';
export const emptyDraft: ComposerDraft = { prompt: '', attachments: [], images: [], mode: 'auto', error: '' };

function samePaths(a: string[], b: string[]) {
  return a.length === b.length && a.every((file, i) => file === b[i]);
}

export function matchesSubmission(current: ComposerDraft, pending?: PendingSubmission) {
  const sent = pending?.draft;
  return Boolean(
    sent &&
    !current.pendingCheck &&
    (!sent.sourceQuotes?.some(isLinkedCheck) || current.prompt.trim() === pending.input.prompt) &&
    current.promptRevision === sent.promptRevision &&
    current.mode === sent.mode &&
    current.skillId === sent.skillId &&
    sameDraftQuotes(current.sourceQuotes, sent.sourceQuotes) &&
    samePaths(current.attachments, sent.attachments) &&
    samePaths(
      current.images.map((item) => item.path),
      sent.images.map((item) => item.path)
    )
  );
}

// Both the normal acknowledgement and a receipt recovered on a later launch
// consume only the submitted revision, never edits made in the meantime.
export function consumeSubmission(current: ComposerDraft, submission: PendingSubmission): ComposerDraft {
  const next = { ...current, error: '', unconfirmed: undefined };
  const sent = submission.draft;
  if (sent) {
    const linked =
      current.pendingCheck ||
      current.sourceQuotes?.some(isLinkedCheck) ||
      sent.sourceQuotes?.some(isLinkedCheck);
    const preserveCheck = linked && !matchesSubmission(current, submission);
    if (!preserveCheck && current.promptRevision === sent.promptRevision) {
      next.prompt = '';
      delete next.followUpDismissed;
    }
    if (current.skillId === sent.skillId) next.skillId = undefined;
    next.attachments = current.attachments.filter((file) => !sent.attachments.includes(file));
    next.images = current.images.filter((image) => !sent.images.some((old) => old.path === image.path));
    if (sent.sourceQuotes && current.sourceQuotes) {
      const submitted = sent.sourceQuotes;
      const remaining = current.sourceQuotes.filter(
        (item) =>
          (isLinkedCheck(item) && preserveCheck) || !submitted.some((old) => sameDraftQuote(item, old))
      );
      if (remaining.length) next.sourceQuotes = remaining;
      else delete next.sourceQuotes;
    }
  }
  return next;
}

export async function steeringReceipt(pending: PendingSteering, checkOnly: boolean): Promise<SteeringResult> {
  const { sessionId, instruction, assistantMessageId, requestId } = pending.request;
  try {
    const result = await window.pilotAPI.steerAgentRun(
      sessionId,
      instruction,
      assistantMessageId,
      requestId,
      checkOnly
    );
    if (!result.ok) return result;
    if (
      result.sessionId === sessionId &&
      result.assistantMessageId === assistantMessageId &&
      result.requestId === requestId &&
      (!checkOnly || result.recovered)
    )
      return result;
  } catch {
    // The workbench may have lost contact after the main process saved the instruction.
  }
  return { ok: false, uncertain: true, error: '补充的送达状态未知。请核对原任务。' };
}

export function settleSteering(
  current: ComposerDraft,
  pending: PendingSteering,
  result: SteeringResult,
  initial = false
): ComposerDraft {
  const { requestId, instruction } = pending.request;
  if (!current.pendingSteering?.some((item) => item.request.requestId === requestId)) return current;
  const unchanged =
    (current.promptRevision ?? 0) === pending.promptRevision && current.prompt.trim() === instruction;
  const missing = (current.missingReceipts ?? []).filter((id) => id !== requestId);
  if (!result.ok && result.notFound) missing.push(requestId);
  // An explicit rejection allows the original editor contents to be sent again.
  // If the editor has changed, the pending entry may be the only copy left.
  const unhandled = result.ok && result.recovered && !result.active && !result.applied;
  const consume = result.ok ? !unhandled : initial && unchanged && !result.uncertain;
  const remaining = current.pendingSteering.filter(
    (item) => !consume || item.request.requestId !== requestId
  );
  return {
    ...current,
    prompt: result.ok && unchanged && !unhandled ? '' : current.prompt,
    error: !result.ok ? result.error : unhandled ? '原任务已结束，补充已记录但未处理。请查看原任务。' : '',
    pendingSteering: remaining.length ? remaining : undefined,
    missingReceipts: missing.length ? missing : undefined
  };
}

function snapshot(drafts: Drafts, selected: string): DraftArchive {
  const entries: Record<string, SavedDraft> = {};
  for (const [id, draft] of Object.entries(drafts)) {
    if (!hasDraft(draft)) continue;
    const {
      prompt,
      promptRevision,
      attachments,
      images,
      sourceQuotes,
      mode,
      skillId,
      workspaceDir,
      unconfirmed,
      pendingSteering
    } = draft;
    entries[id] = {
      prompt,
      promptRevision,
      attachments,
      images,
      sourceQuotes,
      mode,
      skillId,
      workspaceDir,
      unconfirmed,
      pendingSteering
    };
  }
  return { drafts: entries, activeId: Object.hasOwn(entries, selected) ? selected : '' };
}

function resultRecord(result: unknown): result is Record<string, unknown> {
  return Boolean(result && typeof result === 'object' && !Array.isArray(result));
}

function storageStatus(result: unknown): StorageStatus {
  if (!resultRecord(result) || result.ok !== true) return 'error';
  return result.persistent === true ? 'saved' : 'memory';
}

export function useDraftArchive(
  selected: string,
  restoreSelection: (id: string) => void,
  onRecovery: (id: string, destination: string) => void
) {
  const [drafts, renderDrafts] = useState<Drafts>({});
  const [status, setStatus] = useState<StorageStatus>('loading');
  const [checking, setChecking] = useState<string[]>([]);
  const ready = useRef(false);
  const current = useRef<Drafts>({});
  const active = useRef(selected);
  const generation = useRef(0);

  // A send can follow an input event before the next render. Always save the
  // latest complete set, including other chats with concurrent submissions.
  const save = useCallback(async (flush = false) => {
    if (!ready.current) return;
    const version = ++generation.current;
    const archive = snapshot(current.current, active.current);
    let next: StorageStatus;
    try {
      next = storageStatus(await window.pilotAPI.saveWorkbenchDrafts(archive, flush));
    } catch {
      next = 'error';
    }
    if (version === generation.current) setStatus(next);
    if (next === 'error' && flush)
      throw new Error('草稿保存失败，本次未发送。请检查可用空间或清理草稿后重试。');
  }, []);

  const setDrafts = useCallback(
    (change: (previous: Drafts) => Drafts, flush = false) => {
      const next = change(current.current);
      if (next === current.current && !flush) return Promise.resolve();
      current.current = next;
      renderDrafts(next);
      return save(flush);
    },
    [save]
  );

  const removeDraft = useCallback(
    (id: string) => {
      void setDrafts((all) => {
        const next = { ...all };
        delete next[id];
        return next;
      });
    },
    [setDrafts]
  );

  const resetUnreadable = async () => {
    if (status !== 'unreadable') return;
    try {
      const result = await window.pilotAPI.saveWorkbenchDrafts({ activeId: '', drafts: {} }, true);
      if (storageStatus(result) === 'error') return;
      ready.current = true;
      await save();
    } catch {
      setStatus('unreadable');
    }
  };

  useLayoutEffect(() => {
    if (active.current === selected) return;
    active.current = selected;
    if (Object.keys(current.current).length) void save();
  }, [selected, save]);

  useEffect(() => {
    let alive = true;
    async function restore() {
      const api = window.pilotAPI;
      if (!api?.loadWorkbenchDrafts) {
        if (alive) setStatus('memory');
        return;
      }
      let result: unknown;
      try {
        result = await api.loadWorkbenchDrafts();
      } catch {
        if (alive) setStatus('memory');
        return;
      }
      if (!alive) return;
      if (!resultRecord(result) || result.ok !== true) {
        setStatus('unreadable');
        return;
      }
      const archive = parseDraftArchive(result.archive ?? { activeId: '', drafts: {} });
      const editedWhileLoading = Object.keys(current.current).length > 0;
      const merged = { ...current.current };
      const recoveries: Array<[string, PendingSubmission]> = [];
      const notes: Array<[string, PendingSteering[]]> = [];
      for (const [id, saved] of Object.entries(archive.drafts)) {
        const fresh = merged[id];
        const pending = saved.unconfirmed;
        const restored = {
          ...saved,
          error: '',
          // Never silently associate old question text with a new check on restart.
          followUpDismissed: !saved.sourceQuotes?.length && eligibleCheckDraft(saved)
        };
        if (fresh && hasDraft(fresh)) {
          // A user may have started typing during a delayed load.
          if (pending || saved.pendingSteering)
            merged[id] = {
              ...fresh,
              promptRevision:
                Math.max(
                  fresh.promptRevision ?? 0,
                  pending?.draft?.promptRevision ?? 0,
                  ...(saved.pendingSteering ?? []).map((note) => note.promptRevision)
                ) + 1,
              pendingSteering: saved.pendingSteering,
              unconfirmed: pending
            };
        } else {
          merged[id] = restored;
        }
        if (saved.pendingSteering) notes.push([id, saved.pendingSteering]);
        if (pending) {
          if (id === archive.activeId) recoveries.unshift([id, pending]);
          else recoveries.push([id, pending]);
        }
      }
      ready.current = true;
      current.current = merged;
      renderDrafts(merged);
      setStatus(storageStatus(result));
      setChecking([...recoveries, ...notes].map(([id]) => id));
      if (archive.activeId) restoreSelection(archive.activeId);
      if (editedWhileLoading) void save();

      // Recover independent sessions concurrently. No lookup ever submits a new instruction.
      for (const [id, pending] of notes) {
        void Promise.all(pending.map((note) => steeringReceipt(note, true))).then((results) => {
          if (!alive) return;
          void setDrafts((all) => {
            if (!all[id]) return all;
            const restored = pending.reduce(
              (draft, note, index) => settleSteering(draft, note, results[index]),
              all[id]
            );
            return { ...all, [id]: restored };
          });
          setChecking((ids) => ids.filter((_, index) => index !== ids.indexOf(id)));
        });
      }
      for (const [id, pending] of recoveries) {
        // Recovery is always read-only. Only an explicit retry may enqueue.
        let receipt: unknown;
        try {
          receipt = await api.sendAgentPrompt(pending.input, pending.key, true, {
            requestId: pending.requestId,
            recover: true
          });
        } catch {
          receipt = undefined;
        }
        if (!alive) return;
        setChecking((ids) => ids.filter((_, index) => index !== ids.indexOf(id)));
        const draft = current.current[id];
        if (draft?.unconfirmed?.requestId !== pending.requestId) continue;
        if (
          resultRecord(receipt) &&
          receipt.ok === true &&
          receipt.recovered === true &&
          receipt.requestId === pending.requestId &&
          typeof receipt.sessionId === 'string' &&
          typeof receipt.executionId === 'string'
        ) {
          const destination = receipt.sessionId;
          const remaining = consumeSubmission(draft, pending);
          void setDrafts((all) => ({ ...all, [id]: remaining }));
          if (id === archive.activeId && (!isBlankDraftId(id) || !hasDraft(remaining)))
            onRecovery(id, destination);
        } else {
          const error =
            resultRecord(receipt) && typeof receipt.error === 'string'
              ? receipt.error
              : '暂时无法核对上次提交，没有重新发送。';
          void setDrafts((all) => ({ ...all, [id]: { ...draft, error } }));
        }
      }
    }
    void restore().catch(() => {
      if (alive) setStatus('unreadable');
    });
    return () => {
      alive = false;
      generation.current++;
    };
  }, [onRecovery, restoreSelection, save, setDrafts]);

  return {
    drafts,
    readDraft: (id: string) => current.current[id] ?? emptyDraft,
    setDrafts,
    removeDraft,
    status,
    resetUnreadable,
    checking: checking.includes(selected)
  };
}
