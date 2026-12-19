import { browserDraftOnly } from './browserEffects';
import type { AgentSession, ChatMessage } from '../../shared/types';
import { createSteeringNote, formatSteeringInjection, type SteeringNote } from './planAndSteering';

interface SteerResult {
  ok: boolean;
  queued: number;
  active: boolean;
  error?: string;
}

interface SteeringWorker {
  steerActiveRun(sessionId: string, instruction: string, assistantMessageId: string): SteerResult;
}

export const retiredTurn = (): SteerResult => ({
  ok: false,
  active: false,
  queued: 0,
  error: '这轮任务已结束或不接受补充，输入已保留。'
});

export function routeSteering(workers: readonly SteeringWorker[], data: unknown): SteerResult {
  if (
    !data ||
    typeof data !== 'object' ||
    !('sessionId' in data) ||
    typeof data.sessionId !== 'string' ||
    !data.sessionId ||
    !('assistantMessageId' in data) ||
    typeof data.assistantMessageId !== 'string' ||
    !data.assistantMessageId ||
    !('instruction' in data) ||
    typeof data.instruction !== 'string'
  )
    return retiredTurn();
  for (const worker of workers) {
    const result = worker.steerActiveRun(data.sessionId, data.instruction, data.assistantMessageId);
    if (result.active) return result;
  }
  return retiredTurn();
}

export function priorInstructions(message: ChatMessage, exclude: ReadonlySet<string> = new Set()): string {
  const applied = message.steeringNotes?.filter((note) => note.appliedAt && !exclude.has(note.id));
  return applied?.length ? '该轮用户补充：\n' + applied.map((note) => note.text).join('\n') : '';
}

/** Active only for paths that can actually feed a new instruction to the model. */
export class LiveSteering {
  private controller?: AbortController;
  private readonly notes: SteeringNote[];

  constructor(
    readonly session: AgentSession,
    readonly message: ChatMessage,
    private readonly signal: AbortSignal,
    private readonly persist: (notes: SteeringNote[]) => void,
    private readonly notify: () => void,
    prior: readonly SteeringNote[] = []
  ) {
    this.notes = prior.map((note) => ({ ...note }));
  }

  open() {
    this.message.acceptsSteering = true;
    this.notify();
  }

  close() {
    delete this.message.acceptsSteering;
    this.controller?.abort();
  }

  submit(sessionId: string, instruction: string, assistantMessageId: string): SteerResult {
    if (
      !this.message.acceptsSteering ||
      this.message.id !== assistantMessageId ||
      this.session.id !== sessionId ||
      this.signal.aborted ||
      this.message.runStatus !== 'running'
    ) {
      return retiredTurn();
    }
    const pending = this.pending();
    const reject = (error: string): SteerResult => ({
      ok: false,
      queued: pending.length,
      active: true,
      error
    });
    if (typeof instruction !== 'string' || !instruction.trim() || instruction.length > 4000) {
      return reject('补充内容需为 1 至 4000 个字符。');
    }
    if (pending.at(-1)?.text === instruction.trim()) {
      return { ok: true, queued: pending.length, active: true };
    }
    if (
      this.notes.length >= 24 ||
      pending.length >= 8 ||
      this.notes.reduce((size, note) => size + note.text.length, instruction.length) > 12000
    ) {
      return reject('这轮补充内容已达上限，可将新要求作为下一条消息排队。');
    }
    const note = createSteeringNote(instruction.trim());
    const previous = this.message.steeringNotes;
    this.notes.push(note);
    this.message.steeringNotes = [...(previous ?? []), note];
    try {
      this.persist(this.notes);
    } catch {
      this.notes.pop();
      this.message.steeringNotes = previous;
      return reject('未能保存补充内容，请检查可用空间后重试。');
    }
    // Only the obsolete inference is interrupted. A tool may already have performed a real action.
    this.controller?.abort();
    this.notify();
    return { ok: true, queued: pending.length + 1, active: true };
  }

  get readOnly() {
    return this.isReadOnly(false);
  }

  isReadOnly(replacingScript: boolean) {
    return this.applied.some(({ text }) =>
      text.split(/[，。；,;！!\n]/u).some((part) => {
        const directive = part.trim().replace(/^(?:请|改为|先|现在|暂时|这次)+/u, '');
        // Only the old command was withdrawn. A full read-only instruction
        // elsewhere still applies, even after a valid replacement was supplied.
        if (replacingScript && /^(?:别|不要|不再|停止)(?:再)?执行原命令(?:了)?$/u.test(directive))
          return false;
        if (
          replacingScript &&
          /^(?:(?:别|不要|不再|停止|禁止)(?:再)?(?:执行|运行|跑)(?:任何|所有|一切)(?:脚本|命令)|(?:please )?(?:do not|don't|never) (?:execute|run) any (?:scripts?|commands?))/iu.test(
            directive
          )
        )
          return true;
        return (
          /^(?:只读(?:模式|操作|检查|分析)?|只(?:需|要)?查看|(?:别|不要|不再|停止)(?:再)?(?:做任何|执行任何)?(?:修改任何|改动任何|执行原命令|(?:执行|操作|改动|修改|写入)(?:文件|操作|命令)?(?:了)?$))/u.test(
            directive
          ) ||
          /^(?:read[- ]only\b|(?:please )?(?:do not|don't) (?:execute|run|edit|modify|write)(?: any(?:thing)?| files?)?\.?$)/i.test(
            directive
          )
        );
      })
    );
  }

  blocksSend(name: string, args: Record<string, unknown>) {
    const sends =
      name === 'wechat_send' ||
      (['im_messenger', 'native_desktop_skill'].includes(name) && /send/.test(String(args.action)));
    return sends && this.applied.some(({ text }) => browserDraftOnly(text));
  }

  pending() {
    return this.notes.filter((note) => !note.appliedAt);
  }
  get changed() {
    return this.notes.some((note) => !note.appliedAt);
  }
  get applied() {
    return this.notes.filter((note) => note.appliedAt);
  }

  deliver(notes: readonly SteeringNote[]) {
    if (!notes.length) return;
    const updated = new Set<SteeringNote>();
    for (const note of notes) {
      if (note.appliedAt) continue;
      updated.add(note);
      // On resume the original bubble owns the note. Keep its status in sync.
      if (!this.message.steeringNotes?.includes(note)) {
        const earlier = this.session.messages.find((msg) =>
          msg.steeringNotes?.some((item) => item.id === note.id)
        );
        const entry = earlier?.steeringNotes?.find((item) => item.id === note.id);
        if (entry && !entry.appliedAt) updated.add(entry);
      }
    }
    if (!updated.size) return;
    const at = Date.now();
    for (const item of updated) item.appliedAt = at;
    try {
      this.persist(this.notes);
    } catch (error) {
      for (const item of updated) delete item.appliedAt;
      throw error;
    }
    this.notify();
  }

  prompt(original: string): string {
    return [original, ...this.applied.map((note) => note.text)].join('\n');
  }

  injection() {
    const notes = this.applied;
    return notes.length ? formatSteeringInjection(notes) : '';
  }

  async infer<T>(call: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    this.signal.throwIfAborted();
    if (this.changed) return;
    const controller = new AbortController();
    this.controller = controller;
    try {
      return await call(AbortSignal.any([this.signal, controller.signal]));
    } catch (error) {
      if (!this.changed || this.signal.aborted) throw error;
      return;
    } finally {
      this.controller = undefined;
    }
  }
}
