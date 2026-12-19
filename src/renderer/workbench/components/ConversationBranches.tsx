import { useId, useRef, useState, type KeyboardEvent } from 'react';
import type { AgentSession } from '../../../shared/types';
import type { WorkbenchState } from '../useWorkbenchState';
import { WorkbenchIcon } from '../WorkbenchIcon';
import './conversationBranches.css';

interface BranchProps {
  model: WorkbenchState;
}

function useBranchNavigation(model: WorkbenchState) {
  const opening = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const visit = async (id: string, messageId?: string) => {
    if (opening.current) return;
    opening.current = true;
    setBusy(true);
    setError('');
    try {
      await model.openRelatedSession(id, messageId);
    } catch (reason) {
      setError((reason instanceof Error && reason.message) || '会话暂时无法打开，请稍后重试。');
    } finally {
      opening.current = false;
      setBusy(false);
    }
  };
  return { visit, busy, error };
}

export function BranchOrigin({ model }: BranchProps) {
  const current = model.currentSession;
  const origin = current?.forkedFrom;
  const { visit, busy, error } = useBranchNavigation(model);
  const description = useId();
  if (!origin) return null;
  const parent = model.sessions?.find((item) => item.id === origin.sessionId);
  const label = parent ? '返回原会话' : '恢复并返回原会话';
  const title = parent?.title || origin.title || '未命名会话';
  return (
    <div className="branch-origin">
      <button
        type="button"
        aria-label={label}
        aria-describedby={description}
        title={label + '「' + title + '」'}
        disabled={busy}
        onClick={() => void visit(origin.sessionId, origin.messageId)}
      >
        <WorkbenchIcon name="back" />
        <span className="branch-return">{label}</span>
        <span id={description} className="branch-title">
          {title}
        </span>
      </button>
      <span>
        共享工作区
        {origin.kind === 'edit' &&
          model.hasCurrentDraft &&
          !current.messages.some((message) => !message.inherited) &&
          ' · 修改后手动发送'}
      </span>
      {error && (
        <div className="branch-error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

export function BranchLinks({ model, messageId }: BranchProps & { messageId: string }) {
  const current = model.currentSession;
  if (!current || !model.sessions?.length) return null;
  const branches = model.sessions.filter(
    ({ forkedFrom }) => forkedFrom?.sessionId === current.id && forkedFrom.messageId === messageId
  );
  return branches.length ? <BranchChooser model={model} branches={branches} /> : null;
}

const branchTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' });

function BranchChooser({ model, branches }: BranchProps & { branches: AgentSession[] }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const startAtEnd = useRef(false);
  const [open, setOpen] = useState(false);
  const { visit, busy, error } = useBranchNavigation(model);
  const close = (menu: HTMLElement) => {
    menu.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  };

  const navigate = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.stopPropagation();
      if (event.key === 'Escape') event.preventDefault();
      close(event.currentTarget);
      return;
    }
    const items = Array.from(event.currentTarget.querySelectorAll('button'));
    const index = items.findIndex((item) => item === document.activeElement);
    const { key } = event;
    if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return;
    event.preventDefault();
    const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 };
    items.at(next[key] % items.length)?.focus();
  };

  return (
    <div className="branch-links">
      <button
        type="button"
        aria-label="查看分支"
        title={`查看分支（${branches.length}）`}
        aria-haspopup="menu"
        aria-expanded={open}
        popoverTarget={id}
        ref={trigger}
        disabled={busy}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
          event.preventDefault();
          startAtEnd.current = event.key === 'ArrowUp';
          event.currentTarget.click();
        }}
      >
        <WorkbenchIcon name="branch" />
        查看分支
        {branches.length > 1 && ` · ${branches.length}`}
        <WorkbenchIcon name="down" />
      </button>
      <div
        id={id}
        popover="auto"
        className="branch-chooser"
        role="menu"
        aria-label="会话分支"
        onBeforeToggle={(event) => setOpen(event.newState === 'open')}
        onToggle={(event) => {
          if (event.newState !== 'open') return;
          event.currentTarget
            .querySelector<HTMLButtonElement>(startAtEnd.current ? 'button:last-child' : 'button')
            ?.focus();
          startAtEnd.current = false;
        }}
        onKeyDown={navigate}
      >
        {open &&
          branches.map((item) => {
            const title = item.title || '未命名会话';
            const first = item.messages?.find((message) => message.role === 'user' && !message.inherited);
            const preview = (first?.originalPrompt || first?.content || '').trim().slice(0, 100);
            const created = new Date(item.createdAt);
            const detail = [
              model.savedSessionDrafts?.has(item.id) && '草稿',
              Number.isFinite(created.getTime()) && branchTime.format(created),
              preview
            ]
              .filter(Boolean)
              .join(' · ');
            return (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                data-branch-id={item.id}
                title={title + '\n' + detail}
                tabIndex={-1}
                onClick={(event) => {
                  const menu = event.currentTarget.parentElement;
                  if (menu) close(menu);
                  void visit(item.id);
                }}
              >
                <WorkbenchIcon name={item.forkedFrom?.kind === 'edit' ? 'edit' : 'branch'} />
                <span>
                  <span className="branch-title">{title}</span>
                  <span className="branch-detail">{detail}</span>
                </span>
                <WorkbenchIcon name="forward" />
              </button>
            );
          })}
      </div>
      {error && (
        <div className="branch-error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
