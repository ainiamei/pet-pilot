import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import type { BackgroundTask, ExecutionMode } from '../../../shared/types';
import type { QueueChange, QueuedTurn, QueueResult } from '../../../shared/turnQueue';
import { copyText } from '../../shared/copyText';
import { WorkbenchIcon } from '../WorkbenchIcon';
import './turnQueue.css';

const modes: Record<ExecutionMode, string> = {
  auto: '自动',
  chat: '纯对话',
  safe_code: '代码与受控浏览器',
  plan: '只读规划',
  computer_use: '电脑操作',
  deep_research: '深度研究',
  background: '后台文件任务'
};
const uncertainDelivery = '暂时无法确认送达，请核对本轮补充和排队消息，避免重复发送。';

export interface QueueEdit {
  id: string;
  version: string;
  original: string;
  prompt: string;
  release: boolean;
}

type QueueFocus = Pick<QueuedTurn, 'id' | 'version'>;

interface QueueProps {
  sessionId: string;
  summaries: readonly BackgroundTask[];
  steeringTarget?: { assistantMessageId: string; executionId: string };
  onSteeringPending: (pending: boolean) => void;
  notify: (message: string) => void;
  edit?: QueueEdit;
  onEdit: (edit?: QueueEdit) => void;
  focusRequest?: QueueFocus;
  onFocusHandled?: (request: QueueFocus, found: boolean) => void;
}

interface Feedback {
  text: string;
  error?: boolean;
}

function ownTurns(result: QueueResult, sessionId: string): QueuedTurn[] {
  if (result.ok !== true) throw new Error(result.error);
  if (
    !Array.isArray(result.turns) ||
    !result.turns.every(
      (row) =>
        row?.sessionId === sessionId &&
        typeof row.id === 'string' &&
        typeof row.version === 'string' &&
        typeof row.prompt === 'string' &&
        typeof row.editable === 'boolean' &&
        (row.canSteer === undefined || typeof row.canSteer === 'boolean') &&
        (row.steeringPending === undefined || typeof row.steeringPending === 'boolean') &&
        (!row.steeringPending || (!row.editable && !row.canSteer && row.hold === 'manual')) &&
        Object.hasOwn(modes, row.mode) &&
        Array.isArray(row.attachmentNames) &&
        row.attachmentNames.every((name) => typeof name === 'string')
    )
  ) {
    throw new Error('无法核对当前会话的排队消息。');
  }
  return result.turns;
}

/** Only one mounted conversation requests queue details. An action supersedes any older read. */
function useQueueRows(
  sessionId: string,
  summaries: readonly BackgroundTask[],
  onSteeringPending: QueueProps['onSteeringPending'],
  executionId?: string
) {
  // Ignore updates to other sessions. A changed order, hold or version refreshes this queue.
  const signal = summaries.length
    ? JSON.stringify([
        executionId,
        summaries.map((task) => [task.id, task.queueVersion ?? task.updatedAt, task.queueHeld])
      ])
    : '';
  const [rows, setRows] = useState<QueuedTurn[]>([]);
  const [loadedSignal, setLoadedSignal] = useState('');
  const [loading, setLoading] = useState(Boolean(signal));
  const [busy, setBusy] = useState(false);
  const [readError, setReadError] = useState('');
  const [feedback, setFeedback] = useState<Feedback>();
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  const current = useRef(false);
  const readId = useRef(0);
  const locked = useRef(false);
  const refreshAfterChange = useRef(false);
  useLayoutEffect(() => {
    current.current = true;
    return () => {
      current.current = false;
      readId.current++;
    };
  }, []);
  useEffect(() => {
    if (!feedback || feedback.error) return;
    const timer = setTimeout(() => setFeedback(undefined), 3500);
    return () => clearTimeout(timer);
  }, [feedback]);
  useEffect(() => {
    if (!signal) {
      if (locked.current) refreshAfterChange.current = true;
      setRows([]);
      setLoadedSignal('');
      setReadError('');
      setLoading(false);
      return;
    }
    if (locked.current) {
      refreshAfterChange.current = true;
      return;
    }
    const id = ++readId.current;
    setLoading(true);
    void (async () => {
      try {
        const result: QueueResult = await window.pilotAPI.getQueuedTurns(sessionId);
        if (id !== readId.current) return;
        setRows(ownTurns(result, sessionId));
        setReadError('');
      } catch (error) {
        if (id === readId.current) setReadError(error instanceof Error ? error.message : '读取队列失败。');
      } finally {
        if (id === readId.current) {
          setLoadedSignal(signal);
          setLoading(false);
        }
      }
    })();
    return () => {
      readId.current++;
    };
  }, [revision, sessionId, signal]);

  const change = async (input: QueueChange) => {
    if (locked.current || !current.current) return;
    locked.current = true;
    readId.current++;
    setLoading(false);
    setBusy(true);
    setFeedback(undefined);
    const steering = input.action === 'steer' || input.action === 'checkSteering';
    let result: QueueResult | undefined;
    if (input.action === 'steer') onSteeringPending(true);
    try {
      result = await window.pilotAPI.changeQueuedTurn(input);
      if (!current.current) return;
      if (!result) throw new Error('未收到排队消息的操作结果。');
      const turns = ownTurns(result, sessionId);
      if (steering) {
        const row = turns.find((item) => item.id === input.id);
        if (row && (input.action === 'steer' || row.steeringPending || row.hold !== 'manual'))
          throw new Error(uncertainDelivery);
      }
      setRows(turns);
      setLoadedSignal(signal);
      setReadError('');
      return turns;
    } catch (error) {
      if (current.current) {
        refreshAfterChange.current = true;
        const message = error instanceof Error ? error.message : '未能更新排队消息。';
        setFeedback({ error: true, text: steering && !result ? uncertainDelivery : message });
      }
    } finally {
      locked.current = false;
      if (input.action === 'steer') onSteeringPending(false);
      if (current.current) {
        setBusy(false);
        if (refreshAfterChange.current) {
          refreshAfterChange.current = false;
          refresh();
        }
      }
    }
  };
  // Hide a dispatched row immediately, even while the replacement list is in flight.
  const queuedIds = new Set(summaries.map((task) => task.id));
  return {
    rows: rows.filter((row) => queuedIds.has(row.id)),
    // A layout effect can run before the new summary's async read starts.
    loading: loading || Boolean(signal && loadedSignal !== signal),
    busy,
    readError,
    feedback,
    setFeedback,
    change,
    refresh
  };
}

function identity(row: QueuedTurn) {
  return { sessionId: row.sessionId, id: row.id, version: row.version };
}

function requiresConfirmation(row: QueuedTurn) {
  return row.hold === 'predecessor' || row.predecessorFailed || row.replacesCheckpoint;
}

export function TurnQueue({
  sessionId,
  summaries = [],
  steeringTarget,
  onSteeringPending,
  notify,
  edit,
  onEdit,
  focusRequest,
  onFocusHandled
}: QueueProps) {
  const { rows, loading, busy, readError, feedback, setFeedback, change, refresh } = useQueueRows(
    sessionId,
    summaries,
    onSteeringPending,
    steeringTarget?.executionId
  );
  const [collapsed, setCollapsed] = useState(false);
  const [confirm, setConfirm] = useState<{ id: string; version: string }>();
  const target = useRef<HTMLLIElement>(null);
  const handled = useRef<QueueFocus | undefined>(undefined);
  const locked = busy || Boolean(edit) || Boolean(readError);
  const held = rows.filter((row) => row.hold).length;
  const editing = rows.find((row) => row.id === edit?.id);
  const canSave = Boolean(
    edit && editing?.editable && editing.hold === 'manual' && editing.prompt === edit.original
  );
  const release = Boolean(
    edit?.release && editing?.version === edit.version && !requiresConfirmation(editing)
  );

  useLayoutEffect(() => {
    if (!focusRequest) {
      handled.current = undefined;
      return;
    }
    if (handled.current === focusRequest) return;
    const finish = (found: boolean) => {
      if (handled.current === focusRequest) return;
      handled.current = focusRequest;
      onFocusHandled?.(focusRequest, found);
    };
    const task = summaries.find((item) => item.id === focusRequest.id);
    if (
      !task ||
      task.sessionId !== sessionId ||
      task.source !== 'chat' ||
      task.status !== 'queued' ||
      !focusRequest.version ||
      task.queueVersion !== focusRequest.version
    )
      return finish(false);

    if (loading || busy) {
      // Navigation loses priority as soon as the user starts another interaction.
      const cancel = () => finish(false);
      const events = ['pointerdown', 'keydown', 'compositionstart', 'beforeinput', 'input'];
      for (const event of events) document.addEventListener(event, cancel, true);
      return () => {
        for (const event of events) document.removeEventListener(event, cancel, true);
      };
    }
    const row = target.current;
    if (!row || readError) return finish(false);
    if (collapsed) {
      setCollapsed(false);
      return;
    }
    row.focus({ preventScroll: true });
    if (document.activeElement !== row) return finish(false);
    row.scrollIntoView({ block: 'start', inline: 'nearest' });
    finish(true);
  }, [busy, collapsed, focusRequest, loading, onFocusHandled, readError, sessionId, summaries]);

  const copy = async (prompt: string) => {
    try {
      await copyText(prompt);
      setFeedback({ text: '已复制消息。' });
    } catch {
      setFeedback({ error: true, text: '复制失败，可选中文字手动复制。' });
    }
  };

  const startEdit = async (row: QueuedTurn) => {
    if (!row.editable || locked) return;
    setConfirm(undefined);
    // A predecessor hold can disappear as soon as that checkpoint succeeds.
    const heldRow =
      row.hold === 'manual'
        ? row
        : (await change({ ...identity(row), action: 'pause' }))?.find((item) => item.id === row.id);
    if (!heldRow) return;
    if (heldRow.hold !== 'manual' || !heldRow.editable) {
      setFeedback({ error: true, text: '没有确认暂停，无法编辑这条消息。' });
      return;
    }
    onEdit({
      id: row.id,
      version: heldRow.version,
      original: heldRow.prompt,
      prompt: heldRow.prompt,
      release: !row.hold
    });
  };

  const save = async () => {
    if (!edit || !editing || !canSave || !edit.prompt.trim() || busy || readError) return;
    const updated = await change({
      ...identity(editing),
      action: 'edit',
      prompt: edit.prompt.trim(),
      release
    });
    if (!updated) return;
    onEdit(undefined);
    const paused = updated.find((row) => row.id === editing.id)?.hold;
    setFeedback({ text: paused ? '已保存，这条消息仍暂停。' : '已保存，按排队顺序继续。' });
  };

  const discard = () => {
    if (busy) return;
    onEdit(undefined);
    setFeedback({ text: editing?.hold ? '已取消编辑，这条消息仍暂停。' : '已取消编辑，未修改排队消息。' });
  };

  const operate = async (row: QueuedTurn, action: 'pause' | 'release' | 'cancel') => {
    setConfirm(undefined);
    const updated = await change({ ...identity(row), action });
    if (updated)
      setFeedback({
        text: {
          pause: '已暂停这条消息。',
          release: '已继续这条消息，仍按队列顺序处理。',
          cancel: row.steeringPending ? '已移除排队记录，已送达的补充仍会生效。' : '已撤回这条消息。'
        }[action]
      });
  };

  const steer = async (row: QueuedTurn) => {
    if (locked || loading) return;
    setConfirm(undefined);
    if (row.steeringPending) {
      const updated = await change({ ...identity(row), action: 'checkSteering' });
      if (!updated) return;
      notify(updated.some((item) => item.id === row.id) ? '未查到补充，消息仍暂停' : '原任务已收到补充');
    } else if (row.canSteer && steeringTarget) {
      const updated = await change({ ...identity(row), action: 'steer', ...steeringTarget });
      if (updated) notify('当前任务已收到补充');
    }
  };

  const move = async (row: QueuedTurn, other: QueuedTurn) => {
    if (!row.editable || !other?.editable) return;
    setConfirm(undefined);
    const updated = await change({ ...identity(row), action: 'move', otherId: other.id });
    if (updated) setFeedback({ text: '已调整排队顺序。' });
  };

  if (!rows.length && !edit && !readError && !feedback && !loading) return null;

  const editor = edit && (
    <div className="queue-editor">
      <textarea
        autoFocus
        rows={3}
        aria-label="编辑排队消息"
        aria-describedby="queue-edit-hint"
        value={edit.prompt}
        readOnly={busy || !canSave}
        onChange={(event) => onEdit({ ...edit, prompt: event.target.value })}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            discard();
          }
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void save();
          }
        }}
      />
      <div className="queue-edit-foot">
        <span id="queue-edit-hint">
          {!canSave
            ? '原消息已变化，请先复制草稿再取消。'
            : release
              ? '保存后继续，取消编辑后仍会暂停。'
              : '保存或取消编辑后，这条消息仍会暂停。'}
        </span>
        <div className="queue-actions">
          <button type="button" data-action="copy" onClick={() => void copy(edit.prompt)}>
            复制草稿
          </button>
          <button type="button" data-action="discard" disabled={busy} onClick={discard}>
            取消编辑
          </button>
          <button
            type="button"
            data-action="save"
            aria-keyshortcuts="Control+Enter Meta+Enter"
            disabled={!canSave || busy || Boolean(readError) || !edit.prompt.trim()}
            onClick={() => void save()}
          >
            {release ? '保存并继续' : '保存'}
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <section className="turn-queue" aria-label="排队消息">
      {(rows.length > 0 || loading) && (
        <button
          type="button"
          className="queue-summary"
          aria-controls="turn-queue-list"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed(!collapsed)}
        >
          <WorkbenchIcon name="down" />
          {rows.length ? `排队消息 · ${rows.length}` : '正在读取排队消息…'}
          {held > 0 && <span>{held} 条暂停</span>}
        </button>
      )}
      <ol id="turn-queue-list" hidden={collapsed} aria-busy={busy || loading}>
        {rows.map((row, i) => {
          const active = edit?.id === row.id;
          const confirming = confirm?.id === row.id && confirm.version === row.version;
          const label = `第 ${i + 1} 条消息`;
          const status = row.steeringPending ? '补充待核对' : row.hold ? '已暂停' : '排队中';
          return (
            <li
              key={row.id}
              data-turn-id={row.id}
              tabIndex={-1}
              ref={
                row.sessionId === sessionId &&
                row.id === focusRequest?.id &&
                row.version === focusRequest.version
                  ? target
                  : undefined
              }
            >
              <div className="queue-row">
                <span className="queued-index">{i + 1}</span>
                <div className="queued-content">
                  {!active && <div className="queued-prompt">{row.prompt}</div>}
                  <div className="queued-meta">
                    <span className="queued-state" data-held={Boolean(row.hold)}>
                      {status}
                    </span>
                    <span className="queued-mode">{modes[row.mode]}</span>
                    {row.attachmentNames.length > 0 && (
                      <span className="queued-attachments">附件 · {row.attachmentNames.join('、')}</span>
                    )}
                  </div>
                  {row.detail && <div className="queued-detail">{row.detail}</div>}
                </div>
                {!active && (
                  <div className="queue-actions" role="group" aria-label={label}>
                    {row.steeringPending ? (
                      <button
                        type="button"
                        data-action="check-steering"
                        disabled={locked || loading}
                        title="只查原任务，不会重发"
                        onClick={() => void steer(row)}
                      >
                        核对送达
                      </button>
                    ) : (
                      row.canSteer &&
                      steeringTarget && (
                        <button
                          type="button"
                          data-action="steer"
                          disabled={locked || loading}
                          title="把这条消息交给当前任务，不再单独排队"
                          onClick={() => void steer(row)}
                        >
                          补充当前任务
                        </button>
                      )
                    )}
                    <button
                      type="button"
                      data-action="copy"
                      aria-label={'复制' + label}
                      title="复制消息"
                      onClick={() => void copy(row.prompt)}
                    >
                      <WorkbenchIcon name="copy" />
                    </button>
                    <button
                      type="button"
                      data-action="up"
                      aria-label={'上移' + label}
                      title="上移"
                      disabled={locked || !row.editable || !rows[i - 1]?.editable}
                      onClick={() => void move(row, rows[i - 1])}
                    >
                      <WorkbenchIcon name="down" />
                    </button>
                    <button
                      type="button"
                      data-action="down"
                      aria-label={'下移' + label}
                      title="下移"
                      disabled={locked || !row.editable || !rows[i + 1]?.editable}
                      onClick={() => void move(row, rows[i + 1])}
                    >
                      <WorkbenchIcon name="down" />
                    </button>
                    {row.editable && (
                      <button
                        type="button"
                        data-action="edit"
                        disabled={locked}
                        onClick={() => void startEdit(row)}
                      >
                        编辑
                      </button>
                    )}
                    {row.steeringPending ? null : row.hold ? (
                      <button
                        type="button"
                        data-action="release"
                        disabled={locked}
                        title="仅继续这条消息"
                        onClick={() =>
                          requiresConfirmation(row) ? setConfirm(identity(row)) : void operate(row, 'release')
                        }
                      >
                        继续
                      </button>
                    ) : (
                      <button
                        type="button"
                        data-action="pause"
                        disabled={locked}
                        onClick={() => void operate(row, 'pause')}
                      >
                        暂停
                      </button>
                    )}
                    <button
                      type="button"
                      data-action="cancel"
                      disabled={busy || Boolean(readError)}
                      onClick={() => void operate(row, 'cancel')}
                    >
                      {row.steeringPending ? '移除记录' : '撤回'}
                    </button>
                  </div>
                )}
              </div>
              {active && editor}
              {confirming && (
                <div
                  className="queue-confirm"
                  role="alert"
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') setConfirm(undefined);
                  }}
                >
                  {row.replacesCheckpoint
                    ? '继续这条消息将改做新任务，并终止上一轮未完成的检查点。之后将无法从该处恢复。'
                    : '前一轮尚未完成，确定继续这条消息吗？'}
                  <div className="queue-actions">
                    <button
                      type="button"
                      data-action="discard-release"
                      autoFocus
                      onClick={() => setConfirm(undefined)}
                    >
                      保持暂停
                    </button>
                    <button
                      type="button"
                      data-action="confirm-release"
                      disabled={locked}
                      onClick={() => void operate(row, 'release')}
                    >
                      确认继续
                    </button>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ol>
      {edit && !editing && !loading && editor}
      {readError ? (
        <div className="queue-feedback" role="alert">
          {readError}
          <button type="button" className="link-btn" onClick={refresh}>
            重试
          </button>
        </div>
      ) : (
        feedback && (
          <div className="queue-feedback" role={feedback.error ? 'alert' : 'status'}>
            {feedback.text}
            {feedback.error && (
              <button type="button" onClick={() => setFeedback(undefined)}>
                关闭
              </button>
            )}
          </div>
        )
      )}
    </section>
  );
}
