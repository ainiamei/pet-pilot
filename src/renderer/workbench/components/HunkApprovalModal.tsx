import { useEffect, useState } from 'react';

export type HunkDecisionAction = 'accept' | 'reject' | 'comment';

export interface HunkDecision {
  action: HunkDecisionAction;
  comment?: string;
}

export interface ReviewablePatchHunkView {
  id: string;
  filePath: string;
  opKind: 'add' | 'update' | 'delete';
  hunkIndex: number;
  header: string;
  additions: number;
  deletions: number;
  rawDiff: string;
}

export interface PatchHunkReviewPlanView {
  action: 'auto_approve' | 'require_approval' | 'blocked';
  reason?: string;
  permissionMode: string;
  hunks: ReviewablePatchHunkView[];
  totalAdditions: number;
  totalDeletions: number;
}

export interface HunkApprovalModalProps {
  open: boolean;
  patchText: string;
  workspaceDir?: string;
  approvalId?: string;
  origin?: { sessionId: string; messageId: string };
  permissionMode?: string;
  onClose: () => void;
  onResolveDecisions?: (decisions: Record<string, HunkDecision>) => void | Promise<void>;
  onApplied?: (result: {
    ok: boolean;
    appliedCount: number;
    rejectedCount: number;
    reworkFeedbackPrompt?: string;
    summary: string;
  }) => void;
}

/**
 * Interactive Pre-Apply Per-Hunk Diff Approval Modal.
 * Calls `window.pilotAPI.prepareHunkReview` to split a proposed patch into discrete hunks,
 * lets the user Accept / Reject / Comment each hunk independently, and invokes
 * `window.pilotAPI.applyHunkDecisions` cleanly before disk mutation.
 */
export function HunkApprovalModal({
  open,
  patchText,
  workspaceDir,
  approvalId,
  origin,
  permissionMode = 'default',
  onClose,
  onResolveDecisions,
  onApplied
}: HunkApprovalModalProps) {
  const [plan, setPlan] = useState<PatchHunkReviewPlanView | null>(null);
  const [decisions, setDecisions] = useState<Record<string, HunkDecision>>({});
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState('');
  useEffect(() => setPreview(''), [decisions, patchText]);

  useEffect(() => {
    if (!open || !patchText.trim()) return;
    let cancelled = false;
    setLoading(true);
    setError('');
    setPreview('');
    window.pilotAPI
      ?.prepareHunkReview?.({ patchText, permissionMode })
      .then((res: PatchHunkReviewPlanView) => {
        if (cancelled) return;
        setPlan(res);
        const init: Record<string, HunkDecision> = {};
        for (const h of res?.hunks || []) {
          init[h.id] = { action: 'accept' };
        }
        setDecisions(init);
      })
      .catch((err: any) => {
        if (!cancelled) setError(err?.message || String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, patchText, permissionMode]);

  if (!open) return null;

  const setHunkAction = (id: string, action: HunkDecisionAction) => {
    setDecisions((prev) => ({
      ...prev,
      [id]: { action, comment: prev[id]?.comment || '' }
    }));
  };

  const setHunkComment = (id: string, comment: string) => {
    setDecisions((prev) => ({
      ...prev,
      [id]: { action: prev[id]?.action === 'accept' ? 'comment' : (prev[id]?.action || 'comment'), comment }
    }));
  };

  const setAll = (action: HunkDecisionAction) => {
    if (!plan) return;
    const next: Record<string, HunkDecision> = {};
    for (const h of plan.hunks) {
      next[h.id] = { action, comment: decisions[h.id]?.comment || '' };
    }
    setDecisions(next);
  };

  const handleApply = async (dryRun = false) => {
    if (!plan) return;
    if (!dryRun && onResolveDecisions) {
      setApplying(true);
      try {
        await onResolveDecisions(decisions);
        onClose();
      } catch (err: any) {
        setError(err?.message || String(err));
      } finally {
        setApplying(false);
      }
      return;
    }
    setApplying(true);
    setError('');
    setPreview('');
    try {
      const res = await window.pilotAPI?.applyHunkDecisions?.({
        patchText,
        decisions,
        approvalId,
        sessionId: origin?.sessionId,
        messageId: origin?.messageId,
        cwd: workspaceDir,
        dryRun
      });
      if (!res?.ok) {
        setError(res?.summary || '应用补丁失败');
        return;
      }
      if (dryRun) {
        setPreview('预演通过，未修改文件。');
      } else {
        onApplied?.(res);
        onClose();
      }
    } catch (err: any) {
      setError(err?.message || String(err));
    } finally {
      setApplying(false);
    }
  };

  const acceptedCount = Object.values(decisions).filter((d) => d.action === 'accept').length;
  const rejectedCount = Object.values(decisions).filter((d) => d.action !== 'accept').length;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="逐块 Diff 审阅与审批"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1200,
        background: 'rgba(10, 14, 24, 0.68)',
        backdropFilter: 'blur(6px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !applying) onClose();
      }}
    >
      <div
        style={{
          width: 'min(900px, 94vw)',
          maxHeight: '86vh',
          display: 'flex',
          flexDirection: 'column',
          borderRadius: 14,
          background: 'var(--bg-elevated, #151923)',
          color: 'var(--text-primary, #e6edf3)',
          border: '1px solid var(--border-subtle, rgba(148,163,184,0.28))',
          boxShadow: '0 24px 64px rgba(0,0,0,0.45)',
          overflow: 'hidden'
        }}
      >
        <div
          style={{
            padding: '14px 18px',
            borderBottom: '1px solid var(--border-subtle, rgba(148,163,184,0.2))',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 10,
            flexWrap: 'wrap'
          }}
        >
          <div>
            <strong style={{ fontSize: 15 }}>🔍 逐块补丁审阅（Pre-Apply Hunk Approval）</strong>
            {plan && (
              <div style={{ fontSize: 12, opacity: 0.8, marginTop: 2 }}>
                共 {plan.hunks.length} 处改动块 ·{' '}
                <span style={{ color: '#22c55e' }}>+{plan.totalAdditions}</span>{' '}
                <span style={{ color: '#ef4444' }}>-{plan.totalDeletions}</span> · 已勾选采纳 {acceptedCount}，拒绝/批注 {rejectedCount}
              </div>
            )}
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" className="btn btn-ghost" style={{ fontSize: 11.5 }} onClick={() => setAll('accept')}>
              全部采纳
            </button>
            <button type="button" className="btn btn-ghost" style={{ fontSize: 11.5 }} onClick={() => setAll('reject')}>
              全部拒绝
            </button>
            <button type="button" className="btn btn-ghost" style={{ fontSize: 11.5 }} onClick={onClose} disabled={applying}>
              关闭
            </button>
          </div>
        </div>

        <div style={{ padding: 16, overflowY: 'auto', flex: 1, display: 'flex', flexDirection: 'column', gap: 12 }}>
          {loading && <div style={{ fontSize: 13, opacity: 0.75 }}>正在解析补丁块…</div>}
          {preview && <div role="status">{preview}</div>}
          {error && (
            <div style={{ padding: '8px 12px', borderRadius: 8, background: 'rgba(239,68,68,0.14)', color: '#f87171', fontSize: 12.5 }}>
              ⚠️ {error}
            </div>
          )}
          {!loading && plan && plan.hunks.length === 0 && (
            <div style={{ fontSize: 13, opacity: 0.75 }}>未解析到可审阅的代码改动块。</div>
          )}
          {!loading &&
            plan?.hunks.map((hunk) => {
              const dec = decisions[hunk.id] || { action: 'accept' };
              return (
                <div
                  key={hunk.id}
                  style={{
                    borderRadius: 10,
                    border:
                      dec.action === 'accept'
                        ? '1px solid rgba(34,197,94,0.4)'
                        : dec.action === 'reject'
                          ? '1px solid rgba(239,68,68,0.4)'
                          : '1px solid rgba(245,158,11,0.45)',
                    background: 'rgba(128,128,128,0.06)',
                    overflow: 'hidden'
                  }}
                >
                  <div
                    style={{
                      padding: '8px 12px',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 8,
                      flexWrap: 'wrap',
                      background: 'rgba(128,128,128,0.09)'
                    }}
                  >
                    <div style={{ fontSize: 12.5, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}>
                      <strong>{hunk.filePath}</strong>{' '}
                      <span style={{ opacity: 0.7 }}>({hunk.opKind})</span>{' '}
                      <span style={{ color: '#22c55e' }}>+{hunk.additions}</span>{' '}
                      <span style={{ color: '#ef4444' }}>-{hunk.deletions}</span>
                    </div>
                    <div style={{ display: 'flex', gap: 5 }}>
                      <button
                        type="button"
                        className={dec.action === 'accept' ? 'btn btn-primary' : 'btn btn-ghost'}
                        style={{ fontSize: 11, padding: '3px 9px' }}
                        onClick={() => setHunkAction(hunk.id, 'accept')}
                      >
                        ✅ 采纳
                      </button>
                      <button
                        type="button"
                        className={dec.action === 'reject' ? 'btn btn-primary' : 'btn btn-ghost'}
                        style={{ fontSize: 11, padding: '3px 9px' }}
                        onClick={() => setHunkAction(hunk.id, 'reject')}
                      >
                        ❌ 拒绝
                      </button>
                      <button
                        type="button"
                        className={dec.action === 'comment' ? 'btn btn-primary' : 'btn btn-ghost'}
                        style={{ fontSize: 11, padding: '3px 9px' }}
                        onClick={() => setHunkAction(hunk.id, 'comment')}
                      >
                        💬 批注打回
                      </button>
                    </div>
                  </div>
                  <pre
                    style={{
                      margin: 0,
                      padding: '10px 12px',
                      fontSize: 11.5,
                      lineHeight: 1.48,
                      overflowX: 'auto',
                      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace'
                    }}
                  >
                    {hunk.rawDiff.split('\n').map((line, idx) => {
                      const color = line.startsWith('+')
                        ? '#4ade80'
                        : line.startsWith('-')
                          ? '#f87171'
                          : line.startsWith('@@')
                            ? '#60a5fa'
                            : 'inherit';
                      return (
                        <div key={idx} style={{ color }}>
                          {line || ' '}
                        </div>
                      );
                    })}
                  </pre>
                  {dec.action !== 'accept' && (
                    <div style={{ padding: '8px 12px', borderTop: '1px solid rgba(148,163,184,0.16)' }}>
                      <input
                        className="input"
                        style={{ width: '100%', fontSize: 12 }}
                        placeholder="填写拒绝理由或返工意见（会自动回传给模型按批注重写）…"
                        value={dec.comment || ''}
                        onChange={(e) => setHunkComment(hunk.id, e.target.value)}
                      />
                    </div>
                  )}
                </div>
              );
            })}
        </div>

        <div
          style={{
            padding: '12px 18px',
            borderTop: '1px solid var(--border-subtle, rgba(148,163,184,0.2))',
            display: 'flex',
            justifyContent: 'flex-end',
            gap: 8
          }}
        >
          <button
            type="button"
            className="btn btn-ghost"
            style={{ fontSize: 12 }}
            disabled={applying || !plan?.hunks.length}
            onClick={() => void handleApply(true)}
          >
            🧪 预演校验 (Dry-Run)
          </button>
          <button
            type="button"
            className="btn btn-primary"
            style={{ fontSize: 12 }}
            disabled={applying || !plan?.hunks.length}
            onClick={() => void handleApply(false)}
          >
            {applying ? '应用中…' : `✅ 应用已采纳的 ${acceptedCount} 处改动`}
          </button>
        </div>
      </div>
    </div>
  );
}
