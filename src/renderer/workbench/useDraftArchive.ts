import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  hasDraft,
  isBlankDraftId,
  parseDraftArchive,
  sameDraftQuote,
  sameDraftQuotes,
  type DraftArchive,
  type PendingSubmission,
  type SavedDraft
} from '../../shared/workbenchDrafts';
import type { QueueEdit } from './components/TurnQueue';

export interface ComposerDraft extends SavedDraft {
  error: string;
  steeringPending?: boolean;
  pastingImages?: boolean;
  queueEdit?: QueueEdit;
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
    if (current.promptRevision === sent.promptRevision) next.prompt = '';
    if (current.skillId === sent.skillId) next.skillId = undefined;
    next.attachments = current.attachments.filter((file) => !sent.attachments.includes(file));
    next.images = current.images.filter((image) => !sent.images.some((old) => old.path === image.path));
    if (sent.sourceQuotes && current.sourceQuotes) {
      const submitted = sent.sourceQuotes;
      const remaining = current.sourceQuotes.filter(
        (item) => !submitted.some((old) => sameDraftQuote(item, old))
      );
      if (remaining.length) next.sourceQuotes = remaining;
      else delete next.sourceQuotes;
    }
  }
  return next;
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
      unconfirmed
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
      unconfirmed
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
      for (const [id, saved] of Object.entries(archive.drafts)) {
        const fresh = merged[id];
        const pending = saved.unconfirmed;
        const restored = { ...saved, error: '' };
        if (fresh && hasDraft(fresh)) {
          // A user may have started typing during a delayed load.
          if (pending)
            merged[id] = {
              ...fresh,
              promptRevision: (pending.draft?.promptRevision ?? 0) + 1,
              unconfirmed: pending
            };
        } else {
          merged[id] = restored;
        }
        if (pending) {
          if (id === archive.activeId) recoveries.unshift([id, pending]);
          else recoveries.push([id, pending]);
        }
      }
      ready.current = true;
      current.current = merged;
      renderDrafts(merged);
      setStatus(storageStatus(result));
      setChecking(recoveries.map(([id]) => id));
      if (archive.activeId) restoreSelection(archive.activeId);
      if (editedWhileLoading) void save();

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
        setChecking((ids) => ids.filter((item) => item !== id));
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
    setDrafts,
    removeDraft,
    status,
    resetUnreadable,
    checking: checking.includes(selected)
  };
}
