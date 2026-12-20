import { memo, useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import type { TurnReview, TurnReviewFile } from '../../../shared/turnReview';
import type { FileDiffRecord } from '../../../shared/types';
import { copyText } from '../../shared/copyText';
import { WorkbenchIcon } from '../WorkbenchIcon';
import './turnSummary.css';

const operations = {
  create: '新增',
  edit: '修改',
  delete: '删除',
  unchanged: '无净变化',
  unavailable: '无法汇总'
};
const mark = { add: '+', remove: '-', context: ' ', gap: '' };

function Counts({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="net-counts">
      <span className="change-added" aria-label={'新增 ' + additions + ' 行'}>
        +{additions}
      </span>
      <span className="change-removed" aria-label={'删除 ' + deletions + ' 行'}>
        −{deletions}
      </span>
    </span>
  );
}

const SummaryFile = memo(function SummaryFile({ file, first }: { file: TurnReviewFile; first: boolean }) {
  const { path, operation, review, changes } = file;
  const [open, setOpen] = useState(first || operation === 'unavailable');
  const notice = [file.notice, review?.notice].filter(Boolean).join(' ');
  return (
    <details
      className="net-file"
      data-operation={operation}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <WorkbenchIcon name={open ? 'down' : 'forward'} />
        <bdi>{path}</bdi>
        <span>{operations[operation]}</span>
        {review && operation !== 'unchanged' && (
          <Counts additions={review.additions} deletions={review.deletions} />
        )}
      </summary>
      {open && (
        <>
          {changes > 1 && <p>已记录 {changes} 次操作</p>}
          {notice && <p>{notice}</p>}
          {review?.lines.length ? (
            <div className="change-lines" role="region" aria-label={path + ' 最终差异'} tabIndex={0}>
              <div>
                {review.lines.map(({ kind, oldLine, newLine, text }, index) => (
                  <div key={index} data-kind={kind}>
                    <span>{oldLine}</span>
                    <span>{newLine}</span>
                    <span>{mark[kind]}</span>
                    <code>{text}</code>
                  </div>
                ))}
              </div>
            </div>
          ) : !notice ? (
            <p>{operation === 'unchanged' ? '文件内容与本轮开始时一致。' : '没有文本差异。'}</p>
          ) : null}
        </>
      )}
    </details>
  );
});

function Totals({ files }: { files: TurnReviewFile[] }) {
  if (!files.length) return null;
  const changed = files.filter((file) => file.operation !== 'unchanged' && file.review);
  const partial = files.some((file) => file.operation === 'unavailable');
  if (!changed.length) return partial ? '暂时无法汇总' : '无净变化';
  return (
    <>
      {partial && '已核验 '}
      {changed.length} 个文件
      <Counts
        additions={changed.reduce((n, file) => n + (file.review?.additions ?? 0), 0)}
        deletions={changed.reduce((n, file) => n + (file.review?.deletions ?? 0), 0)}
      />
    </>
  );
}

interface TurnTarget {
  sessionId: string;
  messageId: string;
}

const progress = { read: '正在核对文件…', copy: '正在核对补丁…', save: '正在保存补丁…' };
type Action = keyof typeof progress;

// Preserve guidance such as expired history or unsupported paths without
// exposing Electron's channel names or raw filesystem errors.
function failureMessage(error: unknown, fallback: string) {
  if (!(error instanceof Error)) return fallback;
  const reason = error.message.split('Error: ').at(-1)?.trim();
  return reason && /^\p{Script=Han}/u.test(reason) ? reason : fallback;
}

function SummaryContent({ sessionId, messageId }: TurnTarget) {
  const [review, setReview] = useState<TurnReview>();
  const [status, setStatus] = useState('');
  const [pending, setPending] = useState<Action>();
  const active = useRef<symbol | undefined>(undefined);
  const refresh = useRef<HTMLButtonElement>(null);
  const copy = useRef<HTMLButtonElement>(null);

  const request = useCallback(
    async (action: Action, previous?: TurnReview) => {
      if (active.current || (action !== 'read' && !previous?.patch)) return;
      const token = Symbol();
      active.current = token;
      setPending(action);
      try {
        if (action === 'save' && previous) {
          const result = await window.pilotAPI.saveTurnPatch(sessionId, messageId, previous.revision);
          if (active.current === token) setStatus(result.message);
          return;
        }
        const fresh = await window.pilotAPI.reviewTurnChanges(sessionId, messageId);
        if (active.current !== token) return;
        if (!fresh.patch && document.activeElement === copy.current) refresh.current?.focus();
        setReview(fresh);
        if (previous && (previous.revision !== fresh.revision || previous.patch !== fresh.patch)) {
          setStatus('文件已变化，请重新审阅。');
        } else if (action === 'copy' && fresh.patch) {
          try {
            await copyText(fresh.patch);
            if (active.current === token) setStatus('已复制补丁');
          } catch {
            if (active.current === token) setStatus('复制失败，请重试或保存补丁。');
          }
        } else {
          setStatus(previous ? '已刷新' : '');
        }
      } catch (error) {
        if (active.current !== token) return;
        if (action === 'save') {
          setStatus(failureMessage(error, '保存结果未知，请先核对目标文件。'));
        } else {
          if (document.activeElement === copy.current) refresh.current?.focus();
          setReview(undefined);
          setStatus(failureMessage(error, '无法核对最终差异，请刷新后重试。'));
        }
      } finally {
        if (active.current === token) {
          active.current = undefined;
          setPending(undefined);
        }
      }
    },
    [sessionId, messageId]
  );

  // Invalidate synchronously on collapse, session switches and new undo receipts.
  // A reply arriving afterwards must never put the old patch on the clipboard.
  useLayoutEffect(() => {
    let mounted = true;
    queueMicrotask(() => {
      if (mounted) void request('read');
    });
    return () => {
      mounted = false;
      active.current = undefined;
    };
  }, [request]);

  const first = review?.files.findIndex((file) => file.review?.lines.length);
  return (
    <>
      <div className="net-toolbar">
        <div className="net-total">{review && <Totals files={review.files} />}</div>
        <div className="net-actions">
          <button
            ref={refresh}
            className="net-refresh"
            type="button"
            aria-label="刷新"
            title="刷新"
            aria-disabled={!!pending}
            onClick={() => void request('read', review)}
          >
            <WorkbenchIcon name="refresh" />
            <span>刷新</span>
          </button>
          <button
            ref={copy}
            className="net-copy"
            type="button"
            disabled={!review?.patch}
            aria-disabled={!!pending || !review?.patch}
            onClick={() => void request('copy', review)}
          >
            <WorkbenchIcon name="copy" />
            复制补丁
          </button>
          <button
            className="net-save"
            type="button"
            disabled={!review?.patch}
            aria-disabled={!!pending || !review?.patch}
            onClick={() => void request('save', review)}
          >
            保存补丁
          </button>
        </div>
      </div>
      <p className="net-status" role="status">
        {pending ? progress[pending] : status}
      </p>
      {review?.notice && <p>{review.notice}</p>}
      {review?.patch && <p>如需保留原始换行，请保存补丁。</p>}
      {review?.files.map((file, i) => (
        <SummaryFile
          key={review.revision + '/' + file.path}
          file={file}
          first={i === (first === -1 ? 0 : first)}
        />
      ))}
    </>
  );
}

export function TurnSummary({ sessionId, messageId, changes }: TurnTarget & { changes: FileDiffRecord[] }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  return (
    <>
      <div className="change-heading net-heading">
        本轮改动 · {changes.length} 项
        <button
          className="net-toggle"
          ref={toggle}
          type="button"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          onClick={() => setOpen(!open)}
        >
          最终差异
          <WorkbenchIcon name={open ? 'up' : 'down'} />
        </button>
      </div>
      {open && (
        <section
          id={panelId}
          className="net-review"
          aria-label="最终差异"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              setOpen(false);
              toggle.current?.focus();
            }
          }}
        >
          <SummaryContent
            key={JSON.stringify(
              changes.map(({ id, selectionVersion, reverted, revertedBlocks }) => [
                id,
                selectionVersion,
                reverted,
                revertedBlocks
              ])
            )}
            sessionId={sessionId}
            messageId={messageId}
          />
        </section>
      )}
    </>
  );
}
