import { useEffect, useId, useRef, useState } from 'react';
import {
  MAX_REVIEW_COMMENT,
  MAX_REVIEW_REPLACEMENT,
  parseSourceQuotes,
  reviewedLine,
  sameSourceRange,
  sourceQuoteLabel,
  type ReviewQuote,
  type TurnQuote
} from '../../../shared/sourceQuote';
import type { AgentSession } from '../../../shared/types';
import { sameDraftQuote } from '../../../shared/workbenchDrafts';
import { QuoteActions } from './QuoteActions';
import type { WorkbenchState } from '../useWorkbenchState';
import { isLinkedCheck } from '../checkFollowUpDraft';
import { WorkbenchIcon } from '../WorkbenchIcon';
import './reviewComment.css';

const reviewPrompt = '请按这些批注修改代码，并验证结果。';
const replacementComment = '请按指定内容替换这一行。';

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

function ReviewReplacement({ quote }: { quote: ReviewQuote }) {
  if (!quote.replacement) return null;
  return (
    <figure className="review-replacement">
      <figcaption>指定替换内容</figcaption>
      <pre>
        <code>{quote.replacement}</code>
      </pre>
    </figure>
  );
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
            <ReviewReplacement quote={quote} />
          </li>
        ))}
      </ul>
      <p>继续前会重新核对文件，保留已核验的改动。</p>
    </details>
  );
}

export function removeSourceQuote(model: WorkbenchState, id: string) {
  model.updateDraft((current) => {
    const removeGroup = current.sourceQuotes?.some((item) => item.id === id && isLinkedCheck(item));
    const sourceQuotes = current.sourceQuotes?.filter(
      (item) => item.id !== id && !(removeGroup && isLinkedCheck(item))
    );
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
function saveReview(model: WorkbenchState, original: ReviewQuote, comment: string, replacement?: string) {
  if (model.currentSessionId !== original.sessionId) return '当前会话已切换。';
  try {
    model.updateDraft((current) => {
      const existing = current.sourceQuotes?.filter((quote) => !isLinkedCheck(quote)) ?? [];
      const index = existing.findIndex((item) => sameSourceRange(item, original));
      if (original.comment ? index < 0 || !sameDraftQuote(existing[index], original) : index >= 0)
        throw new Error('这行的批注已变化，请先核对草稿。');
      const next = [...existing];
      const updated = { ...original, comment };
      if (replacement === undefined) delete updated.replacement;
      else updated.replacement = replacement;
      next[index < 0 ? next.length : index] = updated;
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

function replacementError(code: string) {
  if (code.length > MAX_REVIEW_REPLACEMENT) return `替换内容不能超过 ${MAX_REVIEW_REPLACEMENT} 个字符。`;
  if (!code.trim()) return '替换内容不能只有空白字符。';
  if (code.endsWith('\n')) return '请移除替换内容末尾的多余换行。';
  if (/[\0\uD800-\uDFFF]/u.test(code)) return '替换内容含有无效字符。';
  return '';
}

export function ReviewEditor({ quote, model, onClose, disabled }: EditorProps) {
  const [original] = useState(quote);
  const [text, setText] = useState(original.comment);
  const [replacing, setReplacing] = useState(original.replacement !== undefined);
  const [code, setCode] = useState(original.replacement ?? '');
  const codeId = useId();
  const codeInput = useRef<HTMLTextAreaElement>(null);
  const [error, setError] = useState('');
  const label = '批注 ' + sourceQuoteLabel(original);
  // Ignore one final line break from a pasted line without trimming any indentation or spaces.
  const replacement = replacing ? code.replace(/\n$/, '') : undefined;
  const codeError = replacement ? replacementError(replacement) : '';
  const canSave = !disabled && !codeError && (replacing ? !!replacement : !!text.trim());
  const pendingCode = replacing && code !== original.replacement;
  const pendingText = text !== original.comment || (!replacing && original.replacement !== undefined);
  const toggleReplacement = () => {
    setError('');
    setReplacing(!replacing);
    if (!replacing) requestAnimationFrame(() => codeInput.current?.focus());
    else if (original.replacement && text === replacementComment) setText('');
  };
  const save = () => {
    if (!canSave) return;
    const issue = saveReview(model, original, text.trim() || replacementComment, replacement);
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
          data-pending-review={pendingText && !pendingCode ? original.sessionId : undefined}
          rows={2}
          maxLength={MAX_REVIEW_COMMENT}
          placeholder={replacing ? '补充说明（选填）' : '这行需要怎样改进？'}
          onChange={(event) => {
            setText(event.currentTarget.value);
            setError('');
          }}
        />
      </label>
      <div className="review-controls">
        <small>
          {text.length} / {MAX_REVIEW_COMMENT}
        </small>
        {original.side === 'add' && (
          <button
            type="button"
            className="review-replacement-toggle"
            aria-expanded={replacing}
            aria-controls={replacing ? codeId : undefined}
            onClick={toggleReplacement}
          >
            <WorkbenchIcon name={replacing ? 'close' : 'down'} />
            {replacing ? '移除替换内容' : '指定替换内容'}
          </button>
        )}
        {replacement !== undefined && (
          <>
            <label>
              替换内容（整行，含缩进，可多行）
              <textarea
                id={codeId}
                ref={codeInput}
                className="review-replacement-input"
                data-pending-review={pendingCode ? original.sessionId : undefined}
                value={code}
                required
                rows={3}
                spellCheck={false}
                autoCorrect="off"
                autoCapitalize="off"
                aria-invalid={!!codeError}
                aria-describedby={codeError ? codeId + '-error' : undefined}
                onChange={(event) => {
                  setCode(event.currentTarget.value.replace(/\r\n?/g, '\n'));
                  setError('');
                }}
              />
            </label>
            {codeError && (
              <p role="alert" id={codeId + '-error'}>
                {codeError}
              </p>
            )}
            <small>
              {replacement.length} / {MAX_REVIEW_REPLACEMENT}
            </small>
          </>
        )}
        {error && <p role="alert">{error}</p>}
        <div className="review-actions">
          <button type="button" onClick={() => onClose(true)}>
            取消
          </button>
          <button type="button" disabled={!canSave} className="review-save" onClick={save}>
            {original.comment ? '保存批注' : '加入草稿'}
          </button>
        </div>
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
        <>
          <div dir="auto" className="review-comment">
            {quote.comment}
          </div>
          <ReviewReplacement quote={quote} />
        </>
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
    <>
      <QuoteActions text={preview} />
      <pre>
        <code>{preview || '（空行）'}</code>
      </pre>
    </>
  );
}
