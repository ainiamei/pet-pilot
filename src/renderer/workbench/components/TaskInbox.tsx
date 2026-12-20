import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { WorkbenchIcon, type WorkbenchIconName } from '../WorkbenchIcon';
import { needsAttention, taskKey, taskLabels, type InboxTask, type TaskKind } from '../taskInbox';
import './taskInbox.css';

const icons: Record<TaskKind, WorkbenchIconName> = {
  approval: 'check',
  takeover: 'pointer',
  resume: 'refresh',
  foreground: 'popup',
  review: 'search',
  held: 'pause',
  running: 'activity',
  queued: 'memory_cron'
};

const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

interface Props {
  items: readonly InboxTask[];
  onSelect: (task: InboxTask) => void;
}

export function TaskInbox({ items, onSelect }: Props) {
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const count = items.filter(needsAttention).length;
  const summary = count + ' 项待处理，' + (items.length - count) + ' 项执行或排队中';
  const label = '任务动态，' + summary;
  const term = filter.trim().toLocaleLowerCase();
  const visible = !open
    ? []
    : !term
      ? items
      : items.filter((item) =>
          (item.title + ' ' + item.info + ' ' + taskLabels[item.kind]).toLocaleLowerCase().includes(term)
        );
  const groups = [
    { title: '待处理', rows: visible.filter(needsAttention) },
    { title: '执行中和排队中', rows: visible.filter((item) => !needsAttention(item)) }
  ];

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
    const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button[data-task-id]')];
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
        onClick={() => setOpen(true)}
      >
        <WorkbenchIcon name="inbox" />
        {items.length > 0 && (
          <span aria-hidden="true">
            {Math.min(count || items.length, 99)}
            {(count || items.length) > 99 ? '+' : ''}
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
            <span role="status">{summary}</span>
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
          <div className="task-inbox-list">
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
                          {taskLabels[item.kind]}
                        </span>
                        <span className="task-inbox-title">
                          <strong title={item.title}>{item.title}</strong>
                          <small>{item.info}</small>
                        </span>
                        {Number.isFinite(item.updatedAt) && <time>{time.format(item.updatedAt)}</time>}
                        <WorkbenchIcon name="forward" />
                      </button>
                    ))}
                  </section>
                )
            )}
            {!visible.length && <p>{items.length ? '没有匹配的任务' : '当前没有待处理或进行中的任务'}</p>}
          </div>
        </dialog>
      )}
    </>
  );
}
