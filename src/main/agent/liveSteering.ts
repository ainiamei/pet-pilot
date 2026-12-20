import { browserDraftOnly } from './browserEffects';
import { isSteeringRequest, type SteeringRequest, type SteeringResult } from '../../shared/steeringReceipt';
import type { AgentSession, ChatMessage } from '../../shared/types';
import { createSteeringNote, formatSteeringInjection, type SteeringNote } from './planAndSteering';

interface SteerResult {
  ok: boolean;
  queued: number;
  active: boolean;
  error?: string;
  recovered?: boolean;
}

interface SteeringWorker {
  steerActiveRun(
    sessionId: string,
    instruction: string,
    assistantMessageId: string,
    requestId?: string
  ): SteerResult;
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
  const requestId = isSteeringRequest(data) ? data.requestId : undefined;
  if ('requestId' in data && !requestId) return retiredTurn();
  for (const worker of workers) {
    const result = worker.steerActiveRun(
      data.sessionId,
      data.instruction,
      data.assistantMessageId,
      requestId
    );
    if (result.active || result.recovered) return result;
  }
  return retiredTurn();
}

interface SteeringStore {
  getSessions(): readonly AgentSession[];
}

const invalidRequest = (): SteeringResult => ({ ok: false, error: '补充请求无效，请核对轮次和输入内容。' });
const uncertain = (): SteeringResult => ({
  ok: false,
  error: '无法核对原会话的补充记录，请先核实送达情况。',
  uncertain: true
});
const noteId = (requestId: string) => 'steer_' + requestId;

// The original reply owns the receipt, even if a later turn applied a resumed note.
// A checkpoint alone cannot prove ownership because it can contain earlier turns' notes.
function lookupReceipt(sessions: readonly AgentSession[], request: SteeringRequest): SteeringResult {
  const { sessionId, assistantMessageId, requestId, instruction } = request;
  const id = noteId(requestId);
  let owner: ChatMessage | undefined;
  let saved: SteeringNote | undefined;
  let checkpointOnly = false;
  for (const session of sessions) {
    if (session.checkpoint?.steeringNotes?.some((item) => item.id === id)) checkpointOnly = true;
    for (const message of session.messages) {
      if (session.id === sessionId && message.id === assistantMessageId) {
        if (owner || message.role !== 'assistant' || message.inherited) return uncertain();
        owner = message;
      }
      for (const note of message.steeringNotes ?? []) {
        if (note.id !== id) continue;
        if (owner !== message || saved || note.text !== instruction) {
          return { ok: false, error: '该补充编号与原记录不匹配，未重复发送。' };
        }
        saved = note;
      }
    }
  }
  if (!owner || (!saved && checkpointOnly)) return uncertain();
  if (!saved) return { ok: false, error: '在本轮中未找到这条补充。', notFound: true };
  return {
    ok: true,
    sessionId,
    assistantMessageId,
    requestId,
    recovered: true,
    active: owner.runStatus === 'running' && owner.acceptsSteering === true,
    queued: owner.steeringNotes?.filter((note) => !note.appliedAt).length ?? 0,
    applied: Boolean(saved.appliedAt)
  };
}

/** Read-only even when no receipt can be found. */
export function readSteeringReceipt(store: SteeringStore, data: unknown): SteeringResult {
  if (!isSteeringRequest(data)) return invalidRequest();
  try {
    return lookupReceipt(store.getSessions(), data);
  } catch {
    return uncertain();
  }
}

export function requestSteering(
  store: SteeringStore,
  workers: readonly SteeringWorker[],
  data: unknown
): SteeringResult {
  if (!isSteeringRequest(data)) return invalidRequest();
  const existing = readSteeringReceipt(store, data);
  if (existing.ok || !existing.notFound) return existing;

  let result: SteerResult;
  try {
    result = routeSteering(workers, data);
  } catch {
    // A notification may have failed after the synchronous durable write.
    const saved = readSteeringReceipt(store, data);
    return saved.ok ? saved : uncertain();
  }
  if (!result.ok) return { ok: false, error: result.error ?? '无法提交补充要求。' };
  const saved = readSteeringReceipt(store, data);
  if (!saved.ok) return uncertain();
  if (result.recovered || !saved.active || saved.applied) return saved;
  const { sessionId, assistantMessageId, requestId } = data;
  return { ok: true, sessionId, assistantMessageId, requestId, active: true, queued: result.queued };
}

export function priorInstructions(message: ChatMessage, exclude: ReadonlySet<string> = new Set()): string {
  const applied = message.steeringNotes?.filter(
    (note) => note.appliedAt && !note.control && !exclude.has(note.id)
  );
  return applied?.length ? '该轮用户补充：\n' + applied.map((note) => note.text).join('\n') : '';
}

/** A standalone control message must not become a prompt on a later resume. */
export function isTurnStop(text: string): boolean {
  return /^(?:(?:请|先|马上|立即|现在|暂时)*(?:停|停下|停止|暂停|终止|取消)(?:一下)?(?:当前|这个|本轮|这次|这轮|本次)?(?:任务|执行|回答|生成)?(?:吧|了)?|(?:please\s+)?(?:stop|pause|cancel)(?:\s+(?:(?:this|the|current|the current)\s+)?(?:turn|task|generation|execution|response|run))?(?:\s+now)?)(?:[!！。.]*)$/iu.test(
    text.trim()
  );
}

/** Open only while a turn can still apply a correction before its next action. */
export class LiveSteering {
  private controller?: AbortController;
  private onInstruction?: (instruction: string, noteId: string) => void;
  private stopTurn?: () => void;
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

  open(onInstruction?: (instruction: string, noteId: string) => void, stopTurn?: () => void) {
    this.stopTurn = stopTurn;
    this.onInstruction = onInstruction;
    this.message.acceptsSteering = true;
    this.notify();
  }

  close() {
    this.onInstruction = undefined;
    this.stopTurn = undefined;
    delete this.message.acceptsSteering;
    delete this.message.steeringHint;
    this.controller?.abort();
  }

  submit(
    sessionId: string,
    instruction: string,
    assistantMessageId: string,
    requestId?: string
  ): SteerResult {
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
    if (requestId !== undefined) {
      const request = { requestId, sessionId, assistantMessageId, instruction };
      if (!isSteeringRequest(request)) return reject('补充请求无效。');
      const existing = lookupReceipt([this.session], request);
      if (existing.ok) return { ok: true, active: true, queued: pending.length, recovered: true };
      if (!existing.notFound) return reject(existing.error);
      if (this.notes.some((note) => note.id === noteId(requestId)))
        return reject('该补充编号已用于其他轮次。');
    }
    const stop = isTurnStop(instruction) ? this.stopTurn : undefined;
    if (!stop && pending.at(-1)?.text === instruction.trim()) {
      if (requestId !== undefined) return reject('相同的补充正在等待处理，未重复发送。');
      return { ok: true, queued: pending.length, active: true };
    }
    if (
      !stop &&
      (this.notes.length >= 24 ||
        pending.length >= 8 ||
        this.notes.reduce((size, note) => size + note.text.length, instruction.length) > 12000)
    ) {
      return reject('这轮补充内容已达上限，可将新要求作为下一条消息排队。');
    }
    const note: SteeringNote =
      requestId === undefined
        ? createSteeringNote(instruction.trim())
        : { id: noteId(requestId), text: instruction, createdAt: Date.now() };
    if (stop) {
      note.control = 'stop';
      note.appliedAt = note.createdAt;
    }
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
    // Cancel obsolete inference. Each deterministic path owns any interruptible reads.
    if (stop) stop();
    else this.onInstruction?.(note.text, note.id);
    this.controller?.abort();
    this.notify();
    return { ok: true, queued: pending.length + (stop ? 0 : 1), active: true };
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
          /^(?:(?:别|不要|不再|停止|禁止)(?:再)?(?:执行|运行|跑)(?:任何|所有|一切)(?:脚本|命令)|(?:please )?(?:do not|don't|never) (?:execute|run) any (?:scripts?|commands?))(?:了)?[.]?$/iu.test(
            directive
          )
        )
          return true;
        return (
          /^(?:只读(?:模式|操作|检查|分析)?|只(?:需|要)?查看|(?:别|不要|不再|停止)(?:再)?(?:做任何|执行任何)?(?:修改任何|(?:改|修改|改动)(?:代码|源码|源代码)(?:了)?$|改动任何|执行原命令|(?:执行|操作|改动|修改|写入)(?:文件|操作|命令)?(?:了)?$))/u.test(
            directive
          ) ||
          /^(?:read[- ]only\b|(?:please )?(?:do not|don't) (?:execute|run|edit|modify|write)(?: any(?:thing)?| files?| (?:the )?(?:source )?code)?\.?$)/i.test(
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
    return this.notes.filter((note) => note.appliedAt && !note.control);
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
