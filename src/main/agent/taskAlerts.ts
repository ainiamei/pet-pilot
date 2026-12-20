import type { BackgroundTask, PetPresenceState } from '../../shared/types';

type AlertKind = 'approval' | 'waiting' | 'failed' | 'completed';
type Publisher = (body: string, open: () => void) => () => void;

function summary(kinds: AlertKind[]): string {
  if (kinds.length > 1) return '有 ' + kinds.length + ' 项新动态，点击查看。';
  switch (kinds[0]) {
    case 'approval':
      return '有操作等待你审批。';
    case 'waiting':
      return '有任务需要你接管或核对。';
    case 'failed':
      return '有任务未完成，点击查看结果。';
    case 'completed':
      return '有新回复或任务结果。';
  }
}

/** Compare durable versions, with no task text, filenames or user names in OS notifications. */
export class TaskAlerts {
  private tasks: readonly BackgroundTask[] = [];
  private approval?: PetPresenceState['pendingApproval'];
  private current?: Map<string, AlertKind>;
  private readonly pending = new Set<string>();
  private timer?: NodeJS.Timeout;
  private shown?: { keys: string[]; close: () => void };

  constructor(
    private readonly allowed: () => boolean,
    private readonly publish: Publisher,
    private readonly open: () => void
  ) {}

  updateTasks(tasks: readonly BackgroundTask[]) {
    this.tasks = tasks;
    this.update();
  }

  updatePresence(state: PetPresenceState) {
    const request = state.pendingApproval;
    const valid =
      state.phase === 'approval_needed' &&
      request?.id &&
      request.sessionId &&
      request.sessionId === state.sessionId
        ? request
        : undefined;
    if (!valid && !this.approval) return;
    this.approval = valid;
    this.update();
  }

  dismiss() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
    this.hide();
  }

  private hide() {
    if (!this.shown) return;
    const { close } = this.shown;
    this.shown = undefined;
    try {
      close();
    } catch {
      // The OS can remove the alert before Electron dismisses it.
    }
  }

  private update() {
    const current = new Map<string, AlertKind>();
    for (const task of this.tasks) {
      const { sessionId, id, status, outcome } = task;
      if ((status === 'failed' || status === 'completed') && outcome?.unread) {
        current.set(JSON.stringify([sessionId, id, status, outcome.id]), status);
      } else if (status === 'waiting' && task.checkpointMessageId) {
        current.set(
          JSON.stringify([sessionId, id, status, task.checkpointMessageId, task.queueVersion]),
          'waiting'
        );
      }
    }
    const approval = this.approval;
    if (
      approval &&
      (!approval.executionId ||
        this.tasks.some(
          (task) =>
            task.status === 'running' &&
            task.id === approval.executionId &&
            task.sessionId === approval.sessionId
        ))
    ) {
      current.set(
        JSON.stringify([approval.sessionId, approval.executionId, 'approval', approval.id]),
        'approval'
      );
    }
    const previous = this.current;
    this.current = current;
    // The constructor's queue publication includes earlier results and crash recovery.
    if (!previous || !this.allowed()) return this.dismiss();
    if (this.shown && !this.shown.keys.some((key) => current.has(key))) {
      this.hide();
    }
    for (const key of this.pending) if (!current.has(key)) this.pending.delete(key);
    for (const key of current.keys()) if (!previous.has(key)) this.pending.add(key);
    if (this.pending.size && !this.timer) this.timer = setTimeout(() => this.flush(), 600);
  }

  private flush() {
    const keys = [...this.pending];
    this.pending.clear();
    this.timer = undefined;
    const kinds = keys.flatMap((key) => this.current?.get(key) ?? []);
    if (!kinds.length || !this.allowed()) return;
    this.dismiss();
    try {
      const close = this.publish(summary(kinds), () => {
        if (this.shown?.keys !== keys || !keys.some((key) => this.current?.has(key))) return;
        this.dismiss();
        this.open();
      });
      this.shown = { keys, close };
    } catch {
      // An unavailable desktop notification service cannot interrupt task delivery.
    }
  }
}
