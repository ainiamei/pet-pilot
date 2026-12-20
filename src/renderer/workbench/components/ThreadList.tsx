import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import type { AgentSession } from '../../../shared/types';
import type { WorkbenchState } from '../useWorkbenchState';
import { WorkbenchIcon, type WorkbenchIconName } from '../WorkbenchIcon';
import { taskLabels, needsAttention } from '../taskInbox';
import './threadList.css';

type Action = 'pin' | 'unpin' | 'rename' | 'archive' | 'delete';

interface ThreadListProps {
  model: WorkbenchState;
  onOpenArchive: () => void;
}

interface ThreadMenuProps {
  session: AgentSession;
  hasDraft: boolean;
  onChoose: (action: Action) => void;
  onOpenChange: (open: boolean) => void;
}

function ThreadMenu({ session, hasDraft, onChoose, onOpenChange }: ThreadMenuProps) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const startAtEnd = useRef(false);
  const title = '会话操作 ' + (session.title || '未命名会话');
  const actions: Array<[Action, string, WorkbenchIconName]> = [
    session.pinned ? ['unpin', '取消置顶', 'unpin'] : ['pin', '置顶', 'pin'],
    ['rename', '重命名', 'compose'],
    ['archive', '归档', 'archive'],
    ['delete', '删除', 'trash']
  ];

  const navigate = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button'));
    const index = items.findIndex((item) => item === document.activeElement);
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.stopPropagation();
      if (event.key === 'Escape') event.preventDefault();
      event.currentTarget.hidePopover();
      trigger.current?.focus();
      return;
    }
    const next = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: items.length - 1 };
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      items.at(next[event.key] % items.length)?.focus();
    }
  };

  return (
    <>
      <button
        type="button"
        ref={trigger}
        className="thread-more"
        title={title}
        aria-label={title}
        aria-haspopup="menu"
        aria-expanded={open}
        popoverTarget={id}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          startAtEnd.current = event.key === 'ArrowUp';
          event.currentTarget.click();
        }}
      >
        <WorkbenchIcon name="more" />
      </button>
      <div
        id={id}
        className="thread-menu"
        popover="auto"
        role="menu"
        aria-label={title}
        ref={menu}
        onBeforeToggle={(event) => {
          const opening = event.newState === 'open';
          setOpen(opening);
          onOpenChange(opening);
        }}
        onToggle={(event) => {
          if (event.newState !== 'open') return;
          event.currentTarget
            .querySelector<HTMLButtonElement>(startAtEnd.current ? 'button:last-child' : 'button')
            ?.focus({ preventScroll: true });
          startAtEnd.current = false;
        }}
        onKeyDown={navigate}
      >
        {open &&
          actions.map(([action, label, icon]) => {
            const blocked = action === 'archive' && hasDraft;
            return (
              <button
                type="button"
                role="menuitem"
                key={action}
                data-thread-action={action}
                aria-disabled={blocked || undefined}
                tabIndex={-1}
                title={blocked ? '请先发送或清空草稿，再归档会话。' : undefined}
                onClick={() => {
                  menu.current?.hidePopover();
                  trigger.current?.focus();
                  onChoose(action);
                }}
              >
                <WorkbenchIcon name={icon} />
                {label}
                {blocked && <small>有草稿</small>}
              </button>
            );
          })}
      </div>
    </>
  );
}

type Prompt = { action: 'rename' | 'delete'; session: AgentSession } | { action: 'error'; message: string };

function ThreadDialog({
  prompt,
  model,
  close
}: {
  prompt: Prompt;
  model: WorkbenchState;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState(prompt.action === 'rename' ? prompt.session.title : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const heading = useId();
  const description = useId();

  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node) return;
    node.showModal();
    input.current?.select();
    return () => node.close();
  }, []);

  const submit = async () => {
    if (busy || prompt.action === 'error') return;
    const {
      action,
      session: { id }
    } = prompt;
    setBusy(true);
    setError('');
    try {
      await model.manageSession(action === 'rename' ? { action, id, title: title.trim() } : { action, id });
      close();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '会话操作未完成，请重试。');
      setBusy(false);
    }
  };

  return (
    <dialog
      className="thread-dialog"
      ref={dialog}
      aria-labelledby={heading}
      aria-describedby={prompt.action !== 'rename' ? description : undefined}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <h2 id={heading}>
          {prompt.action === 'rename'
            ? '重命名会话'
            : prompt.action === 'delete'
              ? '删除会话'
              : '会话操作未完成'}
        </h2>
        {prompt.action === 'rename' ? (
          <input
            ref={input}
            aria-label="会话名称"
            autoComplete="off"
            required
            readOnly={busy}
            maxLength={80}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
        ) : (
          <p id={description}>
            {prompt.action === 'error' ? (
              prompt.message
            ) : (
              <>
                确定删除「{prompt.session.title || '未命名会话'}」
                {model.savedSessionDrafts.has(prompt.session.id) && '和未发送的草稿'}？删除后无法恢复。
              </>
            )}
          </p>
        )}
        {error && <p role="alert">{error}</p>}
        <div>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={close}>
            {prompt.action === 'error' ? '知道了' : '取消'}
          </button>
          {prompt.action !== 'error' && (
            <button
              type="submit"
              className={'btn ' + (prompt.action === 'rename' ? 'btn-primary' : 'btn-danger')}
              disabled={busy || (prompt.action === 'rename' && !title.trim())}
            >
              {prompt.action === 'rename' ? '保存' : '确认删除'}
            </button>
          )}
        </div>
      </form>
    </dialog>
  );
}

const media = window.matchMedia('(max-width: 600px)');
function listenForResize(callback: () => void) {
  media.addEventListener('change', callback);
  return () => media.removeEventListener('change', callback);
}

export function ThreadList({ model, onOpenArchive }: ThreadListProps) {
  const compact = useSyncExternalStore(listenForResize, () => media.matches);
  const [prompt, setPrompt] = useState<Prompt>();
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  // A streaming turn may become the most recent while the menu is under the pointer.
  const [menuOrder, setMenuOrder] = useState<{ owner: string; ranks: Map<string, number> }>();
  const ranks =
    menuOrder && model.sessions.some((item) => item.id === menuOrder.owner) ? menuOrder.ranks : undefined;
  const ordered = [...model.sessions].sort((a, b) =>
    ranks
      ? (ranks.get(a.id) ?? ranks.size) - (ranks.get(b.id) ?? ranks.size)
      : Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt
  );
  const revealCurrent = () => {
    if (list.current?.querySelector('.thread-menu:popover-open')) return;
    list.current?.querySelector('.thread-item.active')?.scrollIntoView({ block: 'nearest' });
  };

  useLayoutEffect(() => {
    if (!compact && model.sidebarOpen) revealCurrent();
  }, [compact, model.sidebarOpen, model.currentSessionId, model.activeNav]);

  const choose = async (session: AgentSession, action: Action) => {
    if (action === 'rename' || action === 'delete') {
      setPrompt({ session, action });
      return;
    }
    if (action === 'archive' && model.savedSessionDrafts.has(session.id)) {
      setPrompt({ action: 'error', message: '这条会话中有未发送的草稿。请先发送或清空草稿，再归档会话。' });
      return;
    }
    try {
      await model.manageSession(
        action === 'archive'
          ? { action, id: session.id }
          : { action: 'pin', id: session.id, pinned: action === 'pin' }
      );
    } catch (cause) {
      setPrompt({ action: 'error', message: cause instanceof Error ? cause.message : '请稍后重试。' });
    }
  };

  return (
    <>
      {compact && (
        <button
          className="thread-list-trigger nav-tab"
          type="button"
          popoverTarget={id}
          aria-label="管理会话"
          title="管理会话"
        >
          <WorkbenchIcon name="tasks" />
        </button>
      )}
      <div
        ref={list}
        id={id}
        className="thread-list"
        popover={compact ? 'auto' : undefined}
        onToggle={(event) => {
          if (event.currentTarget === event.target && event.newState === 'open') revealCurrent();
        }}
        aria-labelledby="thread-list-label"
      >
        {!ordered.length && (
          <button type="button" className="thread-empty link-btn" onClick={onOpenArchive}>
            查看归档会话
          </button>
        )}
        {ordered.map((session) => {
          const current = model.activeNav === 'tasks' && session.id === model.currentSessionId;
          const draft = model.savedSessionDrafts.has(session.id);
          const title = session.title || '未命名会话';
          const task = model.threadTasks?.get(session.id);
          const taskHint = task && (task.unread ? '未读 · ' : '') + taskLabels[task.kind];
          return (
            <div
              key={session.id}
              className={'thread-item' + (current ? ' active' : '') + (session.pinned ? ' is-pinned' : '')}
              data-session-id={session.id}
            >
              <button
                type="button"
                className="thread-title"
                title={title}
                aria-current={current ? 'true' : undefined}
                onClick={() => {
                  if (compact) list.current?.hidePopover();
                  model.setCurrentSessionId(session.id);
                  model.setActiveNav('tasks');
                }}
              >
                {session.pinned && (
                  <span aria-label="已置顶" role="img">
                    <WorkbenchIcon name="pin" />
                  </span>
                )}
                {draft && <span className="thread-draft-hint">草稿</span>}
                {title}
              </button>
              {task && (
                <button
                  type="button"
                  className="thread-task"
                  title={taskHint}
                  aria-label={taskHint + ' · ' + title}
                  data-unread={task.unread}
                  data-kind={task.kind}
                  data-attention={needsAttention(task)}
                  onClick={() => {
                    if (compact) list.current?.hidePopover();
                    model.openTask(task);
                  }}
                >
                  <WorkbenchIcon
                    name={
                      task.unread
                        ? task.kind === 'failed' || task.kind === 'unverified'
                          ? 'alert'
                          : 'check'
                        : needsAttention(task)
                          ? 'inbox'
                          : task.kind === 'running'
                            ? 'activity'
                            : 'memory_cron'
                    }
                  />
                </button>
              )}
              <ThreadMenu
                session={session}
                hasDraft={draft}
                onOpenChange={(open) =>
                  setMenuOrder(
                    open
                      ? { owner: session.id, ranks: new Map(ordered.map((item, index) => [item.id, index])) }
                      : undefined
                  )
                }
                onChoose={(action) => void choose(session, action)}
              />
            </div>
          );
        })}
      </div>
      {prompt && <ThreadDialog model={model} prompt={prompt} close={() => setPrompt(undefined)} />}
    </>
  );
}
