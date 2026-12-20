import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { copyText } from '../../shared/copyText';
import './hunkApproval.css';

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
  onResolveDecisions?: (decisions: Record<string, HunkDecision>) => Promise<boolean>;
  onApplied?: (result: {
    ok: boolean;
    appliedCount: number;
    rejectedCount: number;
    reworkFeedbackPrompt?: string;
    summary: string;
  }) => void;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPlan(value: unknown, mode: string): value is PatchHunkReviewPlanView {
  return (
    record(value) &&
    (value.action === 'auto_approve' || value.action === 'require_approval') &&
    value.permissionMode === mode &&
    count(value.totalAdditions) &&
    count(value.totalDeletions) &&
    Array.isArray(value.hunks) &&
    value.hunks.length > 0 &&
    value.hunks.every(
      (hunk: unknown, index) =>
        record(hunk) &&
        hunk.id === `hunk-${index + 1}` &&
        typeof hunk.filePath === 'string' &&
        hunk.filePath.trim().length > 0 &&
        (hunk.opKind === 'update' || hunk.opKind === 'delete' || hunk.opKind === 'add') &&
        count(hunk.hunkIndex) &&
        typeof hunk.header === 'string' &&
        typeof hunk.rawDiff === 'string' &&
        count(hunk.additions) &&
        count(hunk.deletions)
    )
  );
}

const actions = { accept: '采纳', reject: '拒绝', comment: '批注打回' } as const;
const operations = { add: '新增', delete: '删除', update: '修改' } as const;

function selectAll(
  plan: PatchHunkReviewPlanView,
  action: 'accept' | 'reject',
  current?: Record<string, HunkDecision>
) {
  return Object.fromEntries(plan.hunks.map(({ id }) => [id, { ...current?.[id], action }]));
}

export function HunkApprovalModal(props: HunkApprovalModalProps) {
  if (!props.open) return null;
  // Hunk IDs restart at 1 for every patch. Never render a previous decision, even for one frame.
  const target = JSON.stringify([
    props.approvalId,
    props.origin?.sessionId,
    props.origin?.messageId,
    props.workspaceDir,
    props.permissionMode,
    Boolean(props.onResolveDecisions)
  ]);
  return <HunkReview key={target + props.patchText} {...props} />;
}

function HunkReview({
  patchText,
  workspaceDir,
  approvalId,
  origin,
  permissionMode = 'default',
  onClose,
  onResolveDecisions,
  onApplied
}: HunkApprovalModalProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const submitting = useRef(false);
  const [plan, setPlan] = useState<PatchHunkReviewPlanView>();
  const [decisions, setDecisions] = useState<Record<string, HunkDecision>>({});
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState('');
  const [copyStatus, setCopyStatus] = useState('');

  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node) return;
    node.showModal();
    return () => node.close();
  }, []);

  useEffect(() => {
    let cancelled = false;
    const prepare = async () => {
      try {
        if (!patchText.trim()) throw new Error('没有可审阅的补丁。');
        const result: unknown = await window.pilotAPI.prepareHunkReview({ patchText, permissionMode });
        if (cancelled) return;
        if (record(result) && result.action === 'blocked') {
          throw new Error((typeof result.reason === 'string' && result.reason) || '当前模式不允许修改文件。');
        }
        if (!isPlan(result, permissionMode)) throw new Error('无法核对补丁中的改动，请重新打开审阅。');
        setDecisions(selectAll(result, 'accept'));
        setPlan(result);
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : '加载补丁失败。');
      }
    };
    void prepare();
    return () => {
      cancelled = true;
    };
  }, [patchText, permissionMode]);

  const update = (next: Record<string, HunkDecision>) => {
    setPreview('');
    setError('');
    setDecisions(next);
  };

  const copy = async (text: string) => {
    try {
      await copyText(text);
      setCopyStatus('已复制');
    } catch {
      setCopyStatus('复制失败，请选中文字后复制。');
    }
  };

  const acceptedCount = Object.values(decisions).filter((d) => d.action === 'accept').length;
  const rejectedCount = (plan?.hunks.length ?? 0) - acceptedCount;
  const ready = Boolean(plan) && !applying;

  const handleApply = async (dryRun: boolean) => {
    if (!ready || submitting.current || !dialog.current?.open) return;
    submitting.current = true;
    setApplying(true);
    setError('');
    setPreview('');
    try {
      if (Boolean(approvalId) !== Boolean(onResolveDecisions)) {
        throw new Error('审批已变化，请重新打开审阅。');
      }
      if (!dryRun && onResolveDecisions) {
        const confirmed = await onResolveDecisions(decisions);
        if (!dialog.current?.open) return;
        if (confirmed === true) onClose();
        else setError('未确认提交，请核对当前审批。');
        return;
      }
      const result: unknown = await window.pilotAPI.applyHunkDecisions({
        patchText,
        decisions,
        approvalId,
        sessionId: origin?.sessionId,
        messageId: origin?.messageId,
        cwd: workspaceDir,
        dryRun
      });
      if (!dialog.current?.open) return;
      if (
        !record(result) ||
        result.ok !== true ||
        typeof result.summary !== 'string' ||
        result.appliedCount !== acceptedCount ||
        result.rejectedCount !== rejectedCount
      ) {
        throw new Error(
          record(result) && result.ok === false && typeof result.summary === 'string'
            ? result.summary
            : '无法确认应用结果，请核对文件。'
        );
      }
      if (dryRun) {
        setPreview('预演通过，未修改文件。');
      } else {
        onApplied?.({
          ok: true,
          appliedCount: acceptedCount,
          rejectedCount,
          summary: result.summary,
          reworkFeedbackPrompt:
            typeof result.reworkFeedbackPrompt === 'string' ? result.reworkFeedbackPrompt : undefined
        });
        onClose();
      }
    } catch (cause) {
      if (dialog.current?.open) setError(cause instanceof Error ? cause.message : '应用补丁失败。');
    } finally {
      submitting.current = false;
      if (dialog.current?.open) setApplying(false);
    }
  };

  return (
    <dialog
      ref={dialog}
      className="hunk-review"
      aria-label="逐块审阅补丁"
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        if (!applying) onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !applying) onClose();
      }}
    >
      <header>
        <div>
          <h2>逐块审阅补丁</h2>
          {plan && (
            <p>
              共 {plan.hunks.length} 处 · <span className="hunk-added">+{plan.totalAdditions}</span>{' '}
              <span className="hunk-removed">−{plan.totalDeletions}</span> · 采纳 {acceptedCount}，拒绝或批注{' '}
              {rejectedCount}
            </p>
          )}
        </div>
        <div className="hunk-controls">
          <button
            type="button"
            className="btn btn-ghost"
            disabled={!ready}
            onClick={() => plan && update(selectAll(plan, 'accept'))}
          >
            全部采纳
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={!ready}
            onClick={() => plan && update(selectAll(plan, 'reject', decisions))}
          >
            全部拒绝
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={!patchText}
            onClick={() => void copy(patchText)}
          >
            复制完整补丁
          </button>
          <button type="button" className="btn btn-ghost" disabled={applying} onClick={onClose}>
            关闭
          </button>
        </div>
      </header>
      <div className="hunk-body">
        {!plan && !error && <p role="status">正在解析补丁…</p>}
        {plan?.hunks.map((hunk, index) => {
          const { id, rawDiff } = hunk;
          const decision = decisions[id];
          const label = `第 ${index + 1} 处`;
          return (
            <section key={id} aria-label={`${label} · ${hunk.filePath}`}>
              <header>
                <p>
                  {operations[hunk.opKind]} <bdi>{hunk.filePath}</bdi>{' '}
                  <span className="hunk-added">+{hunk.additions}</span>{' '}
                  <span className="hunk-removed">−{hunk.deletions}</span>
                </p>
                <div className="hunk-controls">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    aria-label={`复制${label}差异`}
                    disabled={!rawDiff}
                    onClick={() => void copy(rawDiff)}
                  >
                    复制差异
                  </button>
                  {(['accept', 'reject', 'comment'] as const).map((action) => (
                    <button
                      key={action}
                      type="button"
                      disabled={applying}
                      className={decision.action === action ? 'btn btn-primary' : 'btn btn-ghost'}
                      aria-pressed={decision.action === action}
                      onClick={() =>
                        update({
                          ...decisions,
                          [id]: action === 'accept' ? { action } : { ...decision, action }
                        })
                      }
                    >
                      {actions[action]}
                    </button>
                  ))}
                </div>
              </header>
              <pre tabIndex={0} aria-label={`${label}差异`}>
                {rawDiff.split('\n').map((line, i) => (
                  <span
                    key={i}
                    className={
                      line.startsWith('+') ? 'hunk-added' : line.startsWith('-') ? 'hunk-removed' : undefined
                    }
                  >
                    {i > 0 ? '\n' : ''}
                    {line}
                  </span>
                ))}
              </pre>
              {decision.action !== 'accept' && (
                <input
                  aria-label={`${label}的返工意见`}
                  placeholder="填写拒绝理由或返工意见"
                  disabled={applying}
                  value={decision.comment || ''}
                  onChange={(event) =>
                    update({ ...decisions, [id]: { ...decision, comment: event.target.value } })
                  }
                />
              )}
            </section>
          );
        })}
      </div>
      <footer>
        {error && <p role="alert">{error}</p>}
        <span role="status">{[preview, copyStatus].filter(Boolean).join(' · ')}</span>
        <div className="hunk-controls">
          <button
            type="button"
            className="btn btn-ghost"
            disabled={!ready}
            onClick={() => void handleApply(true)}
          >
            预演校验
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!ready}
            onClick={() => void handleApply(false)}
          >
            {applying
              ? '处理中…'
              : plan && !acceptedCount
                ? '提交全部拒绝'
                : `应用已采纳的 ${acceptedCount} 处改动`}
          </button>
        </div>
      </footer>
    </dialog>
  );
}
