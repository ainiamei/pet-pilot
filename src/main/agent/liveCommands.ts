import { randomUUID } from 'node:crypto';
import type { CommandTarget, LiveCommand } from '../../shared/commandProgress';
import { CommandOutput, sanitizeCommandText } from './commandOutput';

const FRAME_MS = 100;
const MAX_COMMAND_LENGTH = 2000;

export interface CommandStream {
  id: string;
  write: (chunk: string, stream: 'stdout' | 'stderr') => void;
  close: () => void;
}

/** One running foreground command per session. Output never goes through session persistence. */
export class LiveCommands {
  private readonly latest = new Map<string, LiveCommand>();
  private sequence = 0;

  constructor(private readonly send: (event: LiveCommand) => void) {}

  read(sessionId: unknown, messageId: unknown): LiveCommand | null {
    if (typeof sessionId !== 'string' || typeof messageId !== 'string') return null;
    const event = this.latest.get(sessionId);
    return event?.messageId === messageId ? { ...event } : null;
  }

  begin(
    target: CommandTarget,
    command: string,
    escalated: boolean,
    checkKind?: LiveCommand['checkKind']
  ): CommandStream {
    const { sessionId } = target;
    const output = new CommandOutput();
    const id = randomUUID();
    const safeCommand = sanitizeCommandText(command);
    const label =
      safeCommand.length > MAX_COMMAND_LENGTH
        ? safeCommand.slice(0, MAX_COMMAND_LENGTH).replace(/[\uD800-\uDBFF]$/, '') + '…'
        : safeCommand;
    const attempt = {
      ...target,
      commandId: id,
      ...(checkKind && { checkKind }),
      startedAt: Date.now(),
      command: label,
      commandTruncated: safeCommand.length > MAX_COMMAND_LENGTH,
      escalated
    };
    const current = () => this.latest.get(sessionId)?.commandId === id;
    const publish = (closed = false) => {
      const event: LiveCommand = {
        ...attempt,
        sequence: ++this.sequence,
        ...(closed ? { output: '', truncated: false } : output.snapshot()),
        closed
      };
      if (closed) this.latest.delete(sessionId);
      else this.latest.set(sessionId, event);
      // A closed or reloading window must not change command execution or its exit code.
      try {
        this.send({ ...event });
      } catch {
        // A remounted workbench can read the last frame.
      }
    };
    publish();
    let lastOutputAt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      timer = undefined;
      if (!current()) return;
      lastOutputAt = Date.now();
      publish();
    };
    return {
      id,
      write(chunk, stream) {
        if (!chunk || !current()) return;
        output.write(chunk, stream);
        if (timer) return;
        const delay = lastOutputAt + FRAME_MS - Date.now();
        if (delay <= 0) flush();
        else timer = setTimeout(flush, Math.min(delay, FRAME_MS));
      },
      close() {
        clearTimeout(timer);
        if (current()) publish(true);
      }
    };
  }
}
