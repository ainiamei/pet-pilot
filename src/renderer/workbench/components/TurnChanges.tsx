import { Fragment, memo, useCallback, useEffect, useMemo, useId, useRef, useState } from 'react';
import type { AgentSession, ChatMessage, FileDiffRecord, PendingPatch } from '../../../shared/types';
import type {
  ChangeSelection,
  FileReview,
  FileReviewBlock,
  FileReviewLine
} from '../../../shared/fileReview';
import { reviewedLine, type ReviewQuote } from '../../../shared/sourceQuote';
import type { WorkbenchState } from '../useWorkbenchState';
import { isReviewQuote, ReviewEditor } from './ReviewComment';
import { TurnSummary } from './TurnSummary';
import { copyText } from '../../shared/copyText';
import { WorkbenchIcon } from '../WorkbenchIcon';
import './turnChanges.css';

const timeFormat = new Intl.DateTimeFormat('zh-CN', { timeStyle: 'medium', hourCycle: 'h23' });
const mark = { add: '+', remove: '-', context: ' ', gap: '' };
const reverting = new Set<string>();

export function PatchProgress({ patch }: { patch: PendingPatch }) {
  const count = patch.targets.filter((target) => target.applied).length;
  const root = patch.workspace.replace(/[\\/]+$/, '') + (patch.workspace.includes('\\') ? '\\' : '/');
  return (
    <details className="turn-activity patch-progress">
      <summary>
        <WorkbenchIcon name="folder" />
        <span>
          文件修改记录 {count}/{patch.targets.length}
        </span>
        <WorkbenchIcon name="down" />
      </summary>
      <ul className="activity-workers" aria-label="中断前的文件修改记录">
        {patch.targets.map((target) => (
          <li key={target.path}>
            <bdi>{target.path.startsWith(root) ? target.path.slice(root.length) : target.path}</bdi>
            <span>{target.applied ? '已记录' : '待核对'}</span>
          </li>
        ))}
      </ul>
      <p>继续时将重新核对文件。若内容已变，会暂停并保留你的修改。</p>
    </details>
  );
}

const labels = { move: '移动', delete: '删除', create: '新增', edit: '修改' };
function operation(change: FileDiffRecord) {
  if (change.operation !== 'write') return change.operation;
  return change.existedBefore === false ? 'create' : 'edit';
}

function confirmText(change: FileDiffRecord) {
  switch (operation(change)) {
    case 'create':
      return '确定从磁盘移除这个新建文件吗？';
    case 'delete':
      return '确定在原路径恢复已删除的文件吗？';
    case 'move':
      return '确定将文件移回原路径，并恢复移动前的内容吗？';
    default:
      return '确定将文件还原到这次修改之前吗？';
  }
}

interface ChangeProps {
  model: WorkbenchState;
  sessionId: string;
  change: FileDiffRecord;
  running: boolean;
}

const blockLabels = {
  active: '可撤销',
  reverted: '已撤销，可重新应用',
  conflict: '有冲突，已保留'
};

interface ReviewRowProps {
  index: number;
  row: FileReviewLine;
  checked: boolean;
  source?: Pick<ReviewQuote, 'sessionId' | 'messageId' | 'diffId' | 'revision' | 'path'>;
  comment?: ReviewQuote;
  editing: boolean;
  disabled: boolean;
  tabStop: boolean;
  onFocus: (index: number) => void;
  onEdit: (button: HTMLButtonElement, quote: ReviewQuote) => void;
}

// Editing the composer should not rebuild every code row and comment control.
const ReviewRow = memo(function ReviewRow({
  index,
  row: { kind, text, oldLine, newLine },
  checked,
  source,
  comment,
  editing,
  disabled,
  tabStop,
  onFocus,
  onEdit
}: ReviewRowProps) {
  const line = kind === 'add' ? newLine : oldLine;
  const label = (comment ? '编辑批注' : '批注') + (kind === 'add' ? '新增' : '删除') + '第 ' + line + ' 行';

  return (
    <div data-kind={kind} data-selected={checked || undefined}>
      <span>{oldLine}</span>
      <span>{newLine}</span>
      <span>{mark[kind]}</span>
      <code>{text}</code>
      {source && line && (kind === 'add' || kind === 'remove') && (
        <button
          type="button"
          className="change-comment"
          aria-label={label}
          aria-expanded={editing}
          title={label + ' · ↑ ↓ 切换行'}
          disabled={disabled}
          data-commented={comment ? true : undefined}
          tabIndex={tabStop ? 0 : -1}
          onFocus={() => onFocus(index)}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            event.preventDefault();
            const buttons = event.currentTarget
              .closest('.change-lines')
              ?.querySelectorAll<HTMLButtonElement>('.change-comment:enabled');
            if (!buttons) return;
            const offset = Array.from(buttons).indexOf(event.currentTarget);
            buttons[offset + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
          }}
          onClick={(event) => {
            onEdit(
              event.currentTarget,
              comment ?? {
                ...source,
                kind: 'review',
                id: crypto.randomUUID(),
                lineIndex: index,
                side: kind,
                line,
                comment: ''
              }
            );
          }}
        >
          <WorkbenchIcon name={comment ? 'edit' : 'tasks'} />
        </button>
      )}
    </div>
  );
});

interface ReviewLinesProps extends Pick<ChangeProps, 'model' | 'sessionId' | 'change'> {
  review: FileReview;
  selectedIds: ReadonlySet<string>;
  selectedState?: FileReviewBlock['state'];
  disabled: boolean;
  onToggle: (id: string) => void;
}

function ReviewLines({
  model,
  sessionId,
  change,
  review,
  selectedIds,
  selectedState,
  disabled,
  onToggle
}: ReviewLinesProps) {
  const [copied, setCopied] = useState('');
  const [editor, setEditor] = useState<ReviewQuote>();
  const origin = useRef<HTMLButtonElement>(null);
  const [tabStop, setTabStop] = useState<number>();
  const { commentRevision, commentPath } = review;
  const { id: diffId, messageId } = change;
  const source = useMemo(() => {
    if (model.currentSessionId !== sessionId || !messageId || !commentRevision || !commentPath) return;
    return { sessionId, messageId, diffId, revision: commentRevision, path: commentPath };
  }, [model.currentSessionId, sessionId, messageId, diffId, commentRevision, commentPath]);
  const onEdit = useCallback((button: HTMLButtonElement, quote: ReviewQuote) => {
    origin.current = button;
    setEditor(quote);
  }, []);
  const firstLine = review.lines.findIndex((item) => item.kind === 'add' || item.kind === 'remove');
  const comments = new Map<number, ReviewQuote>();
  if (source) {
    for (const quote of model.sourceQuotes) {
      if (
        isReviewQuote(quote) &&
        quote.diffId === change.id &&
        quote.messageId === messageId &&
        quote.sessionId === sessionId &&
        reviewedLine(quote, review)
      ) {
        comments.set(quote.lineIndex, quote);
      }
    }
  }
  const copy = async () => {
    try {
      await copyText(review.lines.map(({ kind, text }) => mark[kind] + text).join('\n'));
      setCopied('已复制显示的差异');
    } catch {
      setCopied('复制失败，请选中文字后复制。');
    }
  };
  if (!review.lines.length) {
    return !review.truncated && !review.notice ? <p className="change-notice">没有文本差异</p> : null;
  }
  const byLine = new Map<number, { block: FileReviewBlock; order: number }>();
  review.blocks?.forEach((block, index) => {
    for (let i = block.start; i < block.end; i++) byLine.set(i, { block, order: index + 1 });
  });
  return (
    <>
      <div className="change-lines" role="region" tabIndex={0} aria-label="修改前和修改后的行号与内容">
        <div data-reviewable={source ? true : undefined}>
          {review.lines.map((row, index) => {
            const entry = byLine.get(index);
            const editing = editor?.lineIndex === index && reviewedLine(editor, review);
            const block = entry?.block;
            const checked = Boolean(block && selectedIds.has(block.id));
            return (
              <Fragment key={index}>
                {block?.start === index && (
                  <label className="change-block" data-state={block.state} data-block-id={block.id}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={
                        disabled ||
                        !review.revision ||
                        block.state === 'conflict' ||
                        (selectedState !== undefined && selectedState !== block.state)
                      }
                      onChange={() => onToggle(block.id)}
                    />
                    第 {entry?.order} 处 · {blockLabels[block.state]}
                  </label>
                )}
                <ReviewRow
                  index={index}
                  row={row}
                  checked={checked}
                  source={source}
                  comment={comments.get(index)}
                  editing={!!editing}
                  disabled={disabled || !!editor}
                  tabStop={(tabStop ?? firstLine) === index}
                  onFocus={setTabStop}
                  onEdit={onEdit}
                />
                {editor && editing && (
                  <ReviewEditor
                    model={model}
                    quote={editor}
                    disabled={disabled}
                    onClose={(cancelled) => {
                      setEditor(undefined);
                      if (cancelled) requestAnimationFrame(() => origin.current?.focus());
                    }}
                  />
                )}
              </Fragment>
            );
          })}
        </div>
      </div>
      <div className="change-counts">
        <span className="change-added" aria-label={'新增 ' + review.additions + ' 行'}>
          +{review.additions}
        </span>
        <span className="change-removed" aria-label={'删除 ' + review.deletions + ' 行'}>
          −{review.deletions}
        </span>
        <button type="button" className="change-copy" onClick={() => void copy()}>
          <WorkbenchIcon name="copy" />
          复制差异
        </button>
        <span role="status">{copied}</span>
      </div>
    </>
  );
}

type ChangeAction = ChangeSelection['direction'] | 'whole';

function ChangeReview({ model, sessionId, change, running }: ChangeProps) {
  const [loaded, setLoaded] = useState<{ key: string; review?: FileReview; error?: string }>();
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState('');
  const nextNotice = useRef('');
  const [pending, setPending] = useState<ChangeAction>();
  const [confirming, setConfirming] = useState<ChangeAction>();
  const [selected, setSelected] = useState<string[]>([]);
  const revertButton = useRef<HTMLButtonElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const warningId = useId();
  // A local change and a broadcast from the other view both invalidate old confirmations.
  const key = JSON.stringify([
    sessionId,
    change.id,
    change.selectionVersion,
    change.reverted,
    change.revertedBlocks,
    running,
    refresh
  ]);
  const loading = key !== loaded?.key;
  const review = loaded?.review;
  const ready = !loading && !pending && !running && Boolean(review);
  const selectedIds = new Set(selected);
  const selectedBlocks = review?.blocks?.filter((block) => selectedIds.has(block.id)) ?? [];
  const redo = selectedBlocks[0]?.state === 'reverted';
  const canApply =
    ready &&
    review?.revision &&
    selected.length > 0 &&
    selectedBlocks.length === selected.length &&
    selectedBlocks.every((block) => block.state === (redo ? 'reverted' : 'active'));
  const canRevert = ready && review?.canRevert && !change.reverted && !selected.length;
  const action = canApply ? (redo ? 'redo' : 'undo') : canRevert ? 'whole' : undefined;
  const actionLabel = redo ? '重新应用' : '撤销';

  useEffect(() => {
    if (pending) return;
    let current = true;
    async function load() {
      setSelected([]);
      setConfirming(undefined);
      try {
        const value = await window.pilotAPI.reviewFileChange(sessionId, change.id);
        if (current) setLoaded({ key, review: value });
      } catch (error) {
        if (current)
          setLoaded({ key, error: error instanceof Error ? error.message : '暂时无法读取改动，请重试。' });
      } finally {
        if (current) {
          setNotice(nextNotice.current);
          nextNotice.current = '';
        }
      }
    }
    void load();
    return () => {
      current = false;
    };
  }, [sessionId, change.id, key, pending]);

  useEffect(() => {
    if (!pending && !loading && restoreFocus.current) {
      restoreFocus.current = false;
      if (document.activeElement === document.body) refreshButton.current?.focus();
    }
  }, [pending, loading]);

  const cancel = () => {
    setConfirming(undefined);
    requestAnimationFrame(() => revertButton.current?.focus());
  };

  const apply = async () => {
    // Chat and the inspector can show the same change at the same time.
    const target = sessionId + '/' + change.id;
    if (!confirming || confirming !== action || reverting.has(target)) return;
    const revision = review?.revision;
    if (!revision && confirming !== 'whole') return;
    reverting.add(target);
    setPending(confirming);
    setConfirming(undefined);
    setSelected([]);
    try {
      const result =
        confirming === 'whole'
          ? await window.pilotAPI.revertFileSnapshot(sessionId, change.id)
          : await window.pilotAPI.applyChangeSelection(sessionId, change.id, {
              revision: revision ?? '',
              blockIds: selectedBlocks.map((block) => block.id),
              direction: confirming
            });
      nextNotice.current = result.message || (result.ok ? '文件已更新。' : '未能更新文件，请刷新后核对。');
    } catch (error) {
      nextNotice.current = error instanceof Error ? error.message : '未能确认结果，请刷新后核对。';
    } finally {
      reverting.delete(target);
      restoreFocus.current = true;
      setRefresh((n) => n + 1);
      setPending(undefined);
    }
  };

  const warning = running
    ? '当前会话仍有任务，结束后可操作。'
    : review?.notice ||
      (change.reverted ? '已撤销，以上为原始记录。' : review?.truncated ? '仅展示部分差异。' : '');
  return (
    <>
      {review && (
        <ReviewLines
          key={review.commentRevision}
          sessionId={sessionId}
          change={change}
          model={model}
          review={review}
          selectedIds={selectedIds}
          selectedState={selectedBlocks[0]?.state}
          disabled={!ready || Boolean(confirming)}
          onToggle={(id) => {
            setNotice('');
            setSelected((items) =>
              items.includes(id) ? items.filter((item) => item !== id) : [...items, id]
            );
          }}
        />
      )}
      <p className="change-notice" role="status">
        {pending
          ? pending === 'redo'
            ? '正在重新应用…'
            : '正在撤销…'
          : loading
            ? '正在读取差异…'
            : [notice, loaded?.error || warning].filter(Boolean).join(' ')}
      </p>
      {confirming && confirming === action ? (
        <div
          key="confirm"
          role="group"
          aria-labelledby={warningId}
          className="change-confirmation"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              cancel();
            }
          }}
        >
          <p id={warningId}>
            {confirming === 'whole'
              ? confirmText(change)
              : '确定' + actionLabel + '选中的 ' + selected.length + ' 处改动吗？其余内容将保留。'}
            <strong>{change.filePath}</strong>
          </p>
          <button type="button" className="change-cancel" autoFocus onClick={cancel}>
            取消
          </button>
          <button type="button" className="change-confirm" onClick={() => void apply()}>
            {operation(change) === 'create' ? '确认移除' : '确认' + actionLabel}
          </button>
        </div>
      ) : (
        <div className="change-actions">
          <button
            type="button"
            className="change-refresh"
            ref={refreshButton}
            disabled={Boolean(pending) || loading}
            onClick={() => {
              restoreFocus.current = true;
              setNotice('');
              setRefresh((n) => n + 1);
            }}
          >
            <WorkbenchIcon name="refresh" />
            {loaded?.error ? '重试' : '刷新'}
          </button>
          {canApply && (
            <button type="button" onClick={() => setSelected([])}>
              清空选择
            </button>
          )}
          {action && (
            <button
              type="button"
              className={action === 'whole' ? 'change-revert' : 'change-' + action + '-selected'}
              ref={revertButton}
              onClick={() => setConfirming(action)}
            >
              {action === 'whole' ? '撤销这次改动' : actionLabel + '所选 (' + selected.length + ')'}
            </button>
          )}
        </div>
      )}
    </>
  );
}

function FileChange(props: ChangeProps & { order?: number }) {
  const { change } = props;
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const parts = change.filePath.split(/[\\/]/);
  const name = parts.at(-1);
  const folder = parts.at(-2);
  const stamp = new Date(change.timestamp);
  const partial = !change.reverted && Boolean(change.revertedBlocks?.length);
  const path = change.previousPath ? change.previousPath + ' → ' + change.filePath : change.filePath;
  return (
    <div
      className="file-change"
      data-diff-id={change.id}
      data-reverted={Boolean(change.reverted)}
      data-partial={partial}
    >
      <button
        className="file-change-toggle"
        type="button"
        title={path}
        aria-controls={open ? bodyId : undefined}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <WorkbenchIcon name={open ? 'down' : 'forward'} />
        {props.order && <span className="change-order">#{props.order}</span>}
        <span className="change-name">
          {name}
          {folder && <span className="change-folder"> · {folder}</span>}
        </span>
        <span>{change.reverted ? '已撤销' : partial ? '部分撤销' : labels[operation(change)]}</span>
        {Number.isFinite(stamp.getTime()) && (
          <time dateTime={stamp.toISOString()} title={stamp.toLocaleString('zh-CN')}>
            {timeFormat.format(stamp)}
          </time>
        )}
      </button>
      {open && (
        <div id={bodyId} className="change-detail">
          <p className="change-path">{path}</p>
          {change.review ? (
            <ChangeReview {...props} />
          ) : (
            <div className="change-legacy">
              <p className="change-notice">
                {change.beforeSnippet || change.afterSnippet
                  ? '只有历史片段，无法核对文件版本或撤销。'
                  : '这次改动缺少完整的版本记录，请手动核对文件。'}
              </p>
              {change.beforeSnippet && (
                <>
                  <p>修改前</p>
                  <pre>{change.beforeSnippet}</pre>
                </>
              )}
              {change.afterSnippet && (
                <>
                  <p>修改后</p>
                  <pre>{change.afterSnippet}</pre>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// The inspector lists all retained entries. A reply only owns changes explicitly bound to it.
export function TurnChanges({
  model,
  session,
  message
}: {
  model: WorkbenchState;
  session: AgentSession;
  message?: ChatMessage;
}) {
  if (message && (message.role !== 'assistant' || message.inherited)) return null;
  const changes = (session.fileDiffs ?? []).filter(
    (entry) =>
      entry &&
      typeof entry.filePath === 'string' &&
      typeof entry.id === 'string' &&
      (!message || entry.messageId === message.id)
  );
  if (!changes.length) return null;
  const running = session.messages.some((item) => item.runStatus === 'running');
  const label = message ? '本轮改动' : '文件改动';
  return (
    <section className="turn-changes" data-turn-id={message?.id} aria-label={label}>
      {message && !running ? (
        <TurnSummary
          key={session.id + '/' + message.id}
          sessionId={session.id}
          messageId={message.id}
          changes={changes}
        />
      ) : (
        <div className="change-heading">
          {label} · {changes.length} 项
        </div>
      )}
      {changes.map((change, index) => (
        <FileChange
          key={session.id + '/' + change.id}
          model={model}
          sessionId={session.id}
          change={change}
          order={message && changes.length > 1 ? changes.length - index : undefined}
          running={running}
        />
      ))}
    </section>
  );
}
