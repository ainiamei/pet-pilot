import { useEffect, useRef, useState } from 'react';
import {
  MAX_REVIEW_COMMENT,
  parseSourceQuotes,
  reviewedLine,
  sameSourceRange,
  sourceQuoteLabel,
  type ReviewQuote,
  type TurnQuote
} from '../../../shared/sourceQuote';
import type { AgentSession } from '../../../shared/types';
import { sameDraftQuote } from '../../../shared/workbenchDrafts';
import type { WorkbenchState } from '../useWorkbenchState';
import { WorkbenchIcon } from '../WorkbenchIcon';
import './reviewComment.css';

const reviewPrompt = '请按这些批注修改代码，并验证结果。';

export function isReviewQuote(quote: TurnQuote): quote is ReviewQuote {
  return 'kind' in quote && quote.kind === 'review';
}

/** Show the last check only. The main process verifies the actual files again on resume. */
export function reviewProgressFor(session: AgentSession) {
  const checkpoint = session.checkpoint;
  const saved = checkpoint?.reviewProgress;
  if (!saved || !Array.isArray(saved.verified) || !Array.isArray(saved.files)) return;
  const owners = session.messages.filter((message) => message.id === checkpoint.userMessageId);
  const original = owners[0];
  if (owners.length !== 1 || original.role !== 'user' || original.inherited) return;
  try {
    const comments = parseSourceQuotes(original.sourceQuotes, session.id)?.filter(isReviewQuote);
    if (!comments?.length || saved.verified.length > comments.length) return;
    const verified = new Set(saved.verified);
    const rows = comments.map((quote) => ({ quote, done: verified.has(quote.id) }));
    if (
      verified.size !== saved.verified.length ||
      rows.filter((row) => row.done).length !== verified.size ||
      rows.some(
        ({ quote, done }) =>
          done &&
          !saved.files.some((file) => file?.diffId === quote.diffId && file.revision === quote.revision)
      )
    )
      return;
    return { rows, count: verified.size };
  } catch {
    return;
  }
}

export function ReviewProgress({ rows, count }: NonNullable<ReturnType<typeof reviewProgressFor>>) {
  return (
    <details className="review-progress">
      <summary>
        上次核验 {count}/{rows.length} 条批注
      </summary>
      <ul aria-label="上次核验的批注明细">
        {rows.map(({ quote, done }) => (
          <li key={quote.id}>
            <code>{sourceQuoteLabel(quote)}</code>
            <span data-verified={done}>{done ? '已核验' : '待处理'}</span>
            <div>{quote.comment}</div>
          </li>
        ))}
      </ul>
      <p>继续前会重新核对文件，保留已核验的改动。</p>
    </details>
  );
}

export function removeSourceQuote(model: WorkbenchState, id: string) {
  model.updateDraft((current) => {
    const sourceQuotes = current.sourceQuotes?.filter((item) => item.id !== id);
    const removedReview = current.sourceQuotes?.some((item) => item.id === id && isReviewQuote(item));
    return {
      sourceQuotes,
      error: '',
      ...(removedReview &&
        !sourceQuotes?.some(isReviewQuote) &&
        current.prompt === reviewPrompt && {
          prompt: ''
        })
    };
  });
  model.composerInput.current?.focus();
}

// The chat and inspector may have opened editors for the same line.
// Never overwrite an intervening edit or resurrect a removed comment.
function saveReview(model: WorkbenchState, original: ReviewQuote, comment: string) {
  if (model.currentSessionId !== original.sessionId) return '当前会话已切换。';
  try {
    model.updateDraft((current) => {
      const existing = current.sourceQuotes ?? [];
      const index = existing.findIndex((item) => sameSourceRange(item, original));
      if (original.comment ? index < 0 || !sameDraftQuote(existing[index], original) : index >= 0)
        throw new Error('这行的批注已变化，请先核对草稿。');
      const next = [...existing];
      next[index < 0 ? next.length : index] = { ...original, comment };
      return {
        sourceQuotes: parseSourceQuotes(next, original.sessionId),
        error: '',
        ...(index < 0 && !current.prompt.trim() && { prompt: reviewPrompt })
      };
    }, original.sessionId);
    model.composerInput.current?.focus();
    return '';
  } catch (error) {
    return error instanceof Error ? error.message : '无法添加批注。';
  }
}

/** A second editor may be open in the inspector when the composer submits. */
export function focusPendingReview(model: WorkbenchState) {
  const editors = document.querySelectorAll<HTMLTextAreaElement>('textarea[data-pending-review]');
  for (const editor of editors) {
    if (editor.dataset.pendingReview !== model.currentSessionId || !editor.checkVisibility()) continue;
    editor.focus();
    model.flashBanner('还有批注正在编辑，请先保存或取消。');
    return true;
  }
  return false;
}

interface EditorProps {
  quote: ReviewQuote;
  model: WorkbenchState;
  onClose: (cancelled: boolean) => void;
  disabled?: boolean;
}

export function ReviewEditor({ quote, model, onClose, disabled }: EditorProps) {
  const [original] = useState(quote);
  const [text, setText] = useState(original.comment);
  const [error, setError] = useState('');
  const label = '批注 ' + sourceQuoteLabel(original);
  const save = () => {
    if (disabled || !text.trim()) return;
    const issue = saveReview(model, original, text.trim());
    if (issue) setError(issue);
    else onClose(false);
  };
  return (
    <div
      className="review-editor"
      role="group"
      aria-label={label}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onClose(true);
        } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          event.stopPropagation();
          save();
        }
      }}
    >
      <label>
        <bdi>{label}</bdi>
        <textarea
          value={text}
          autoFocus
          data-pending-review={text !== original.comment ? original.sessionId : undefined}
          rows={2}
          maxLength={MAX_REVIEW_COMMENT}
          placeholder="这行需要怎样改进？"
          onChange={(event) => {
            setText(event.currentTarget.value);
            setError('');
          }}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <div className="review-controls">
        <small>
          {text.length} / {MAX_REVIEW_COMMENT}
        </small>
        <button type="button" onClick={() => onClose(true)}>
          取消
        </button>
        <button type="button" disabled={disabled || !text.trim()} className="review-save" onClick={save}>
          {original.comment ? '保存批注' : '加入草稿'}
        </button>
      </div>
    </div>
  );
}

export function ReviewComment({ quote, model }: { quote: ReviewQuote; model?: WorkbenchState }) {
  const [editing, setEditing] = useState(false);
  const edit = useRef<HTMLButtonElement>(null);
  return (
    <>
      {model && (
        <button
          type="button"
          ref={edit}
          className="review-edit"
          aria-label={'编辑批注 ' + sourceQuoteLabel(quote)}
          aria-expanded={editing}
          onClick={() => setEditing(!editing)}
        >
          <WorkbenchIcon name="edit" />
        </button>
      )}
      {editing && model ? (
        <ReviewEditor
          quote={quote}
          model={model}
          onClose={(cancelled) => {
            setEditing(false);
            if (cancelled) edit.current?.focus();
          }}
        />
      ) : (
        <div dir="auto" className="review-comment">
          {quote.comment}
        </div>
      )}
    </>
  );
}

export function ReviewExcerpt({ quote }: { quote: ReviewQuote }) {
  const [preview, setPreview] = useState<string | null>();
  useEffect(() => {
    let current = true;
    const load = async () => {
      try {
        const review = await window.pilotAPI.reviewFileChange(quote.sessionId, quote.diffId);
        if (current) setPreview(reviewedLine(quote, review)?.text ?? null);
      } catch {
        if (current) setPreview(null);
      }
    };
    void load();
    return () => {
      current = false;
    };
  }, [quote]);
  if (preview === undefined) return <span role="status">正在核对改动…</span>;
  if (preview === null) return <span role="alert">文件已变化或原改动无法核对，请重新审阅。</span>;
  return (
    <pre>
      <code>{preview || '（空行）'}</code>
    </pre>
  );
}
