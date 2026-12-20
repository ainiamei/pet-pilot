import type { ProjectReceipt } from './types';

/** A short-lived snapshot for the local workbench, never a completion receipt. */
export interface CommandTarget {
  sessionId: string;
  messageId: string;
  toolId: string;
  /** A provider can reuse a tool-call ID in a later model round. */
  toolIndex: number;
}

export interface LiveCommand extends CommandTarget {
  checkKind?: ProjectReceipt['kind'];
  commandId: string;
  sequence: number;
  startedAt: number;
  command: string;
  commandTruncated?: boolean;
  output: string;
  truncated: boolean;
  escalated: boolean;
  closed: boolean;
}

export function isLiveCommand(value: unknown): value is LiveCommand {
  if (!value || typeof value !== 'object') return false;
  const event: Partial<LiveCommand> = value;
  return (
    typeof event.sessionId === 'string' &&
    Boolean(event.sessionId) &&
    typeof event.messageId === 'string' &&
    Boolean(event.messageId) &&
    typeof event.toolId === 'string' &&
    (event.checkKind === undefined ||
      event.checkKind === 'test' ||
      event.checkKind === 'lint' ||
      event.checkKind === 'build' ||
      event.checkKind === 'typecheck' ||
      event.checkKind === 'custom') &&
    typeof event.commandId === 'string' &&
    Boolean(event.commandId) &&
    typeof event.toolIndex === 'number' &&
    Number.isSafeInteger(event.toolIndex) &&
    event.toolIndex >= 0 &&
    typeof event.sequence === 'number' &&
    Number.isSafeInteger(event.sequence) &&
    event.sequence >= 0 &&
    typeof event.startedAt === 'number' &&
    Number.isFinite(event.startedAt) &&
    event.startedAt > 0 &&
    typeof event.command === 'string' &&
    (event.commandTruncated === undefined || typeof event.commandTruncated === 'boolean') &&
    typeof event.output === 'string' &&
    typeof event.truncated === 'boolean' &&
    typeof event.escalated === 'boolean' &&
    typeof event.closed === 'boolean'
  );
}
