import { isSessionId } from './sessionHistory';

export interface FileVersionGuard {
  realPath: string;
  exists: boolean;
  digest?: string;
  identity?: string;
  size?: number;
}

export interface ChangeProof {
  result: FileVersionGuard;
  previous?: FileVersionGuard;
  backup?: FileVersionGuard;
  transactionId?: string;
  preview: FileVersionGuard;
}

export interface FileReviewLine {
  kind: 'add' | 'remove' | 'context' | 'gap';
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface FileReview {
  lines: FileReviewLine[];
  additions: number;
  deletions: number;
  truncated: boolean;
  canRevert: boolean;
  notice?: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseChangeTarget(input: unknown) {
  if (
    !record(input) ||
    !isSessionId(input.sessionId) ||
    typeof input.diffId !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,96}$/.test(input.diffId)
  )
    throw new Error('无法识别文件变更。');
  return { sessionId: input.sessionId, diffId: input.diffId };
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isFileReview(value: unknown): value is FileReview {
  return (
    record(value) &&
    typeof value.canRevert === 'boolean' &&
    typeof value.truncated === 'boolean' &&
    (value.notice === undefined || typeof value.notice === 'string') &&
    count(value.additions) &&
    count(value.deletions) &&
    Array.isArray(value.lines) &&
    value.lines.length <= 1000 &&
    value.lines.every(
      (line: unknown) =>
        record(line) &&
        typeof line.text === 'string' &&
        (line.kind === 'add' || line.kind === 'remove' || line.kind === 'context' || line.kind === 'gap') &&
        (line.oldLine === undefined || count(line.oldLine)) &&
        (line.newLine === undefined || count(line.newLine))
    )
  );
}

export function parseRevertResult(value: unknown) {
  if (!record(value) || typeof value.ok !== 'boolean' || typeof value.message !== 'string') {
    throw new Error('未能确认撤销结果，请重新检查文件。');
  }
  return { ok: value.ok, message: value.message };
}
