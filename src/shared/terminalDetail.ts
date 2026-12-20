import { isSessionId } from './sessionHistory';
import type { TerminalTarget } from './terminalQuote';

// DOM selections, search offsets and the capture budget all use UTF-16.
export const MAX_TERMINAL_DETAIL = 256 * 1024;

export const MAX_DIAGNOSTIC_CHARS = 3200;
// Four independent diagnostics must fit the 8,000 UTF-16 unit quote budget.
export const COMPACT_DIAGNOSTIC_CHARS = 2000;

export interface TerminalDetailOutput {
  text: string;
  truncated: boolean;
}

export interface TerminalDetail {
  digest: string;
  length: number;
  truncated: boolean;
  temporary?: true;
  /** Offsets only. The text stays in the local output store. */
  diagnostic?: { start: number; end: number };
  compactDiagnostic?: { start: number; end: number };
}

export type TerminalDetailResult = ({ ok: true } & TerminalDetailOutput) | { ok: false; message: string };

export const detailUnavailable = '详细输出已过期或无法核对，仍可查看命令摘要。';

export function isTerminalDetailTarget(value: unknown): value is TerminalTarget {
  return (
    !!value &&
    typeof value === 'object' &&
    Object.keys(value).length === 3 &&
    'sessionId' in value &&
    isSessionId(value.sessionId) &&
    'messageId' in value &&
    isSessionId(value.messageId) &&
    'logId' in value &&
    isSessionId(value.logId)
  );
}

function validDiagnostic(value: unknown, length: number): value is { start: number; end: number } {
  return (
    !!value &&
    typeof value === 'object' &&
    Object.keys(value).length === 2 &&
    'start' in value &&
    typeof value.start === 'number' &&
    Number.isSafeInteger(value.start) &&
    'end' in value &&
    typeof value.end === 'number' &&
    Number.isSafeInteger(value.end) &&
    value.start >= 0 &&
    value.end <= length &&
    value.end > value.start &&
    value.end - value.start <= MAX_DIAGNOSTIC_CHARS
  );
}

export function isTerminalDetail(value: unknown): value is TerminalDetail {
  return (
    !!value &&
    typeof value === 'object' &&
    'digest' in value &&
    typeof value.digest === 'string' &&
    /^[0-9a-f]{64}$/.test(value.digest) &&
    'truncated' in value &&
    typeof value.truncated === 'boolean' &&
    'length' in value &&
    typeof value.length === 'number' &&
    Number.isSafeInteger(value.length) &&
    value.length > 0 &&
    value.length <= MAX_TERMINAL_DETAIL &&
    (!('diagnostic' in value) || validDiagnostic(value.diagnostic, value.length)) &&
    (!('compactDiagnostic' in value) ||
      ('diagnostic' in value &&
        validDiagnostic(value.diagnostic, value.length) &&
        value.diagnostic.end - value.diagnostic.start > COMPACT_DIAGNOSTIC_CHARS &&
        validDiagnostic(value.compactDiagnostic, value.diagnostic.end) &&
        value.compactDiagnostic.start >= value.diagnostic.start &&
        value.compactDiagnostic.end - value.compactDiagnostic.start <= COMPACT_DIAGNOSTIC_CHARS)) &&
    (!('temporary' in value) || value.temporary === true)
  );
}

export function validDetailText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_TERMINAL_DETAIL &&
    !/[\0\r\uD800-\uDFFF]/u.test(value)
  );
}

export function parseTerminalDetailResult(value: unknown): TerminalDetailResult {
  if (
    value &&
    typeof value === 'object' &&
    'ok' in value &&
    value.ok === true &&
    'text' in value &&
    validDetailText(value.text) &&
    'truncated' in value &&
    typeof value.truncated === 'boolean'
  ) {
    return { ok: true, text: value.text, truncated: value.truncated };
  }
  return { ok: false, message: detailUnavailable };
}
