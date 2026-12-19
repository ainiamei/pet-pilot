import { useEffect, useId, useRef, useState } from 'react';
import type { AgentSession, ChatMessage, FileDiffRecord, PendingPatch } from '../../../shared/types';
import type { FileReview } from '../../../shared/fileReview';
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
  sessionId: string;
  change: FileDiffRecord;
  running: boolean;
}

function ReviewLines({ review }: { review: FileReview }) {
  const [copied, setCopied] = useState('');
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
  return (
    <>
      <div className="change-lines" role="region" tabIndex={0} aria-label="修改前和修改后的行号与内容">
        <div>
          {review.lines.map(({ kind, text, oldLine, newLine }, index) => (
            <div key={index} data-kind={kind}>
              <span>{oldLine}</span>
              <span>{newLine}</span>
              <span>{mark[kind]}</span>
              <code>{text}</code>
            </div>
          ))}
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

function ChangeReview({ sessionId, change, running }: ChangeProps) {
  const [review, setReview] = useState<FileReview>();
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const revertButton = useRef<HTMLButtonElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const warningId = useId();
  const reverted = change.reverted || confirmed;
  const canRevert = review?.canRevert && !running && !reverted && !busy && !notice;
  useEffect(() => {
    let current = true;
    async function load() {
      setBusy(true);
      setReview(undefined);
      setNotice('');
      try {
        const value = await window.pilotAPI.reviewFileChange(sessionId, change.id);
        if (current) setReview(value);
      } catch (error) {
        if (current) setNotice(error instanceof Error ? error.message : '暂时无法读取改动，请重试。');
      } finally {
        if (current) setBusy(false);
      }
    }
    void load();
    return () => {
      current = false;
    };
  }, [sessionId, change.id, refresh]);

  useEffect(() => {
    if (!canRevert) setConfirming(false);
  }, [canRevert]);

  const cancel = () => {
    setConfirming(false);
    requestAnimationFrame(() => revertButton.current?.focus());
  };

  const revert = async () => {
    // Chat and the inspector can show the same change at the same time.
    const key = sessionId + '/' + change.id;
    if (!confirming || !canRevert || reverting.has(key)) return;
    reverting.add(key);
    setBusy(true);
    setConfirming(false);
    try {
      const result = await window.pilotAPI.revertFileSnapshot(sessionId, change.id);
      setConfirmed(result.ok);
      setNotice(result.message || (result.ok ? '已撤销' : '未能撤销，请刷新后核对。'));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '未能确认撤销结果，请刷新后核对。');
    } finally {
      setBusy(false);
      reverting.delete(key);
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) refreshButton.current?.focus();
      });
    }
  };

  const warning =
    review?.notice ||
    (running ? '请在当前会话的任务结束后刷新并核对。' : review?.truncated ? '仅展示部分差异。' : '');
  return (
    <>
      {review && <ReviewLines review={review} />}
      <p className="change-notice" role="status">
        {busy
          ? review
            ? '正在撤销…'
            : '正在读取差异…'
          : notice || (reverted ? '已撤销，以上为原始记录。' : warning)}
      </p>
      {confirming && canRevert ? (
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
            {confirmText(change)}
            <strong>{change.filePath}</strong>
          </p>
          <button type="button" className="change-cancel" autoFocus onClick={cancel}>
            取消
          </button>
          <button type="button" className="change-confirm" onClick={() => void revert()}>
            {operation(change) === 'create' ? '确认移除' : '确认撤销'}
          </button>
        </div>
      ) : (
        <div className="change-actions">
          <button
            type="button"
            className="change-refresh"
            ref={refreshButton}
            disabled={busy}
            onClick={() => setRefresh((n) => n + 1)}
          >
            <WorkbenchIcon name="refresh" />
            {!review && notice ? '重试' : '刷新'}
          </button>
          {canRevert && (
            <button
              type="button"
              className="change-revert"
              ref={revertButton}
              onClick={() => setConfirming(true)}
            >
              撤销这次改动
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
  const path = change.previousPath ? change.previousPath + ' → ' + change.filePath : change.filePath;
  return (
    <div className="file-change" data-diff-id={change.id} data-reverted={Boolean(change.reverted)}>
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
        <span>{change.reverted ? '已撤销' : labels[operation(change)]}</span>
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
export function TurnChanges({ session, message }: { session: AgentSession; message?: ChatMessage }) {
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
      <div className="change-heading">
        {label} · {changes.length} 项
      </div>
      {changes.map((change, index) => (
        <FileChange
          key={session.id + '/' + change.id}
          sessionId={session.id}
          change={change}
          order={message && changes.length > 1 ? changes.length - index : undefined}
          running={running}
        />
      ))}
    </section>
  );
}
