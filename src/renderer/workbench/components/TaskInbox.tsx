import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { WorkbenchIcon, type WorkbenchIconName } from '../WorkbenchIcon';
import { needsAttention, taskKey, taskLabels, type InboxTask, type TaskKind } from '../taskInbox';
import type { TaskResult } from '../taskResults';
import './taskInbox.css';

const icons: Record<TaskKind, WorkbenchIconName> = {
  approval: 'check',
  takeover: 'pointer',
  resume: 'refresh',
  foreground: 'popup',
  review: 'search',
  held: 'pause',
  running: 'activity',
  queued: 'memory_cron',
  completed: 'check',
  answered: 'tasks',
  failed: 'alert',
  unverified: 'search'
};

const day = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });
const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

interface Props {
  items: readonly InboxTask[];
  results: readonly TaskResult[];
  markRead: (targets: readonly TaskResult[]) => Promise<boolean>;
  request: number;
  onSelect: (task: InboxTask) => void;
}

export function TaskInbox({ items, results, markRead, request, onSelect }: Props) {
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const [history, setHistory] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const lastRequest = useRef(request);
  const snapshot = useRef<readonly TaskResult[] | undefined>(undefined);
  const submitting = useRef(false);
  const count = items.filter(needsAttention).length;
  const unread = results.filter((row) => row.unread);
  const badge = count || unread.length || items.length;
  const summary =
    count + ' 项待处理，' + unread.length + ' 项未读，' + (items.length - count) + ' 项执行或排队中';
  const label = '任务动态，' + summary;
  const term = filter.trim().toLocaleLowerCase();
  const matches = (item: InboxTask) =>
    !term ||
    (item.title + ' ' + item.info + ' ' + taskLabels[item.kind] + (item.unread ? ' 未读' : ''))
      .toLocaleLowerCase()
      .includes(term);
  const visible = open ? items.filter(matches) : [];
  const targets = open ? unread.filter(matches) : [];
  // An isolated refusal is already listed under the foreground transfer action.
  const transfers = new Set(visible.filter((item) => item.kind === 'foreground').map((item) => item.id));
  const groups = history
    ? [{ title: '最近结果', rows: results.filter(matches) }]
    : [
        { title: '待处理', rows: visible.filter(needsAttention) },
        { title: '未读结果', rows: targets.filter((item) => !transfers.has(item.id)) },
        { title: '执行中和排队中', rows: visible.filter((item) => !needsAttention(item)) }
      ];
  const markVisible = async () => {
    const selected = snapshot.current ?? targets;
    snapshot.current = undefined;
    if (submitting.current || !selected.length) return;
    submitting.current = true;
    setSaving(true);
    setFailed(false);
    const ok = await markRead(selected);
    submitting.current = false;
    setSaving(false);
    if (!dialog.current?.open) return;
    setFailed(!ok);
    if (ok && !dialog.current.contains(document.activeElement))
      dialog.current.querySelector('input')?.focus();
  };

  useLayoutEffect(() => {
    if (lastRequest.current === request) return;
    lastRequest.current = request;
    setHistory(false);
    setFilter('');
    setOpen(true);
  }, [request]);

  useLayoutEffect(() => {
    const node = dialog.current;
    if (!open || !node) return;
    node.showModal();
    node.querySelector<HTMLInputElement>('input')?.focus();
    return () => node.close();
  }, [open]);

  const close = () => {
    dialog.current?.close();
    setOpen(false);
    setHistory(false);
    setFailed(false);
    snapshot.current = undefined;
    setFilter('');
    trigger.current?.focus({ preventScroll: true });
  };
  const keyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button[data-task-id]:enabled')];
    if (!rows.length) return;
    event.preventDefault();
    const index = rows.findIndex((row) => row === document.activeElement);
    const target =
      event.key === 'ArrowDown' ? (index + 1) % rows.length : index <= 0 ? rows.length - 1 : index - 1;
    rows[target].focus();
  };

  return (
    <>
      <button
        type="button"
        ref={trigger}
        className="toolbar-button task-inbox-trigger"
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        data-attention={count > 0}
        data-unread={unread.length > 0}
        onClick={() => setOpen(true)}
      >
        <WorkbenchIcon name="inbox" />
        {badge > 0 && (
          <span aria-hidden="true">
            {Math.min(badge, 99)}
            {badge > 99 ? '+' : ''}
          </span>
        )}
      </button>
      {open && (
        <dialog
          className="task-inbox"
          id={id}
          ref={dialog}
          aria-label="任务动态"
          onCancel={(event) => {
            event.preventDefault();
            close();
          }}
          onKeyDown={keyDown}
          onClick={(event) => {
            if (event.target === event.currentTarget) close();
          }}
        >
          <header>
            <h2>任务动态</h2>
            <span role="status">
              {count} 待处理 · {unread.length} 未读 · {items.length - count} 进行中
            </span>
            <button type="button" className="icon-button" aria-label="关闭任务动态" onClick={close}>
              <WorkbenchIcon name="close" />
            </button>
          </header>
          <label>
            <WorkbenchIcon name="search" />
            <input
              type="search"
              aria-label="筛选任务"
              placeholder="搜索会话或任务状态"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
          </label>
          <div className="task-inbox-controls">
            <div role="group" aria-label="任务视图">
              <button type="button" aria-pressed={!history} onClick={() => setHistory(false)}>
                当前动态
              </button>
              <button type="button" aria-pressed={history} onClick={() => setHistory(true)}>
                最近结果
              </button>
            </div>
            {targets.length > 0 && (
              <button
                type="button"
                className="task-inbox-read"
                aria-label={term ? '匹配项标为已读' : '全部标为已读'}
                onPointerDown={() => {
                  snapshot.current = targets;
                }}
                onKeyDown={(event) => {
                  if (!event.repeat && ['Enter', ' '].includes(event.key)) snapshot.current = targets;
                }}
                onBlur={() => {
                  snapshot.current = undefined;
                }}
                disabled={saving}
                onClick={(event) => {
                  if (event.detail < 2) void markVisible();
                }}
              >
                {saving ? '保存中…' : term ? '匹配项标为已读' : '全部标为已读'}
              </button>
            )}
          </div>
          {failed && (
            <p className="task-inbox-warning" role="alert">
              部分已读状态未保存，请核对后重试。
            </p>
          )}
          <div className="task-inbox-list" key={history ? 'history' : 'activity'}>
            {groups.map(
              ({ title, rows }) =>
                rows.length > 0 && (
                  <section aria-label={title} key={title}>
                    <h3>
                      {title} · {rows.length}
                    </h3>
                    {rows.map((item) => (
                      <button
                        type="button"
                        key={taskKey(item)}
                        data-task-id={item.id}
                        data-unread={item.unread}
                        data-kind={item.kind}
                        disabled={!!item.outcomeId && !item.messageId}
                        data-attention={needsAttention(item)}
                        onClick={(event) => {
                          if (!event.currentTarget.isConnected || !dialog.current?.open || event.detail > 1)
                            return;
                          close();
                          onSelect(item);
                        }}
                      >
                        <span className="task-kind">
                          <WorkbenchIcon name={icons[item.kind]} />
                          {item.unread && <span className="result-dot" role="img" aria-label="未读" />}
                          {taskLabels[item.kind]}
                        </span>
                        <span className="task-inbox-title">
                          <strong title={item.title}>{item.title}</strong>
                          <small title={item.info}>{item.info}</small>
                        </span>
                        {Number.isFinite(item.updatedAt) && Math.abs(item.updatedAt) <= 8640000000000000 && (
                          <time
                            dateTime={new Date(item.updatedAt).toISOString()}
                            title={new Date(item.updatedAt).toLocaleString('zh-CN')}
                          >
                            {new Date(item.updatedAt).toDateString() === new Date().toDateString()
                              ? time.format(item.updatedAt)
                              : day.format(item.updatedAt)}
                          </time>
                        )}
                        {(!item.outcomeId || item.messageId) && <WorkbenchIcon name="forward" />}
                      </button>
                    ))}
                  </section>
                )
            )}
            {groups.every((group) => !group.rows.length) && (
              <p>{term ? '没有匹配的任务' : history ? '暂无最近结果' : '当前没有待处理或进行中的任务'}</p>
            )}
          </div>
        </dialog>
      )}
    </>
  );
}
