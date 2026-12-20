import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

interface Props {
  taskId: string;
  sessionId: string;
  version: string;
  disabled: boolean;
  notify: (message: string) => void;
  children: ReactNode;
}

/** The parent remounts this confirmation if a new attempt replaces the wait. */
export function TakeoverActions({ taskId, sessionId, version, disabled, notify, children }: Props) {
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const keep = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const sent = useRef(false);

  useLayoutEffect(() => {
    if (confirming) keep.current?.focus();
    else if (restoreFocus.current) trigger.current?.focus();
    restoreFocus.current = confirming;
  }, [confirming]);

  const cancel = async () => {
    if (sent.current || disabled) return;
    sent.current = true;
    setPending(true);
    try {
      if (
        (await window.pilotAPI.cancelBackgroundTask(taskId, { sessionId, queueVersion: version })) === true
      ) {
        notify('已取消等待。');
        return;
      }
      notify('任务状态已变化，请在任务动态中重新核对。');
    } catch {
      notify('取消请求未确认，请核对任务状态。');
    }
    sent.current = false;
    setPending(false);
    setConfirming(false);
  };

  if (!confirming)
    return (
      <>
        <button
          type="button"
          ref={trigger}
          className="btn btn-ghost"
          disabled={disabled}
          onClick={() => setConfirming(true)}
        >
          取消等待
        </button>
        {children}
      </>
    );
  return (
    <div
      role="group"
      aria-label="取消等待"
      className="takeover-confirm"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !pending) {
          event.preventDefault();
          event.stopPropagation();
          setConfirming(false);
        }
      }}
    >
      <span>取消后，这项任务将停止，已执行的操作会保留。</span>
      <button
        type="button"
        className="btn btn-ghost"
        ref={keep}
        disabled={pending}
        onClick={() => setConfirming(false)}
      >
        保留等待
      </button>
      <button
        type="button"
        className="btn btn-ghost"
        disabled={pending || disabled}
        onClick={(event) => {
          if (event.detail < 2) void cancel();
        }}
      >
        {pending ? '正在取消…' : '确认取消等待'}
      </button>
    </div>
  );
}
