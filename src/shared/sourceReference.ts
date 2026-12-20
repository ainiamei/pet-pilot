import type { FileVersionGuard } from './fileReview';
import type { SourceLocation } from './sourceLocations';
import { isSessionId } from './sessionHistory';

export interface SourceReference extends SourceLocation {
  id: string;
  target: string;
  logId?: string;
  version: FileVersionGuard;
}

export interface SourceRequest {
  sessionId: string;
  messageId: string;
  referenceId: string;
  line?: number;
  endLine?: number;
}

export type SourcePreviewResult =
  | { ok: true; path: string; firstLine: number; totalLines: number; lines: string[] }
  | { ok: false; message: string };

export const MAX_SOURCE_LINES = 80;
export const MAX_SOURCE_LINE_LENGTH = 8192;

export function validSourceReferences(raw: unknown): SourceReference[] | undefined {
  if (
    !Array.isArray(raw) ||
    raw.length > 64 ||
    !raw.every(
      (item: unknown) =>
        record(item) &&
        isSessionId(item.id) &&
        typeof item.target === 'string' &&
        typeof item.path === 'string' &&
        lineNumber(item.line) &&
        lineNumber(item.endLine) &&
        item.endLine >= item.line &&
        (item.column === undefined || lineNumber(item.column)) &&
        (item.logId === undefined || isSessionId(item.logId)) &&
        record(item.version) &&
        item.version.exists === true &&
        typeof item.version.realPath === 'string' &&
        typeof item.version.identity === 'string' &&
        typeof item.version.digest === 'string' &&
        typeof item.version.size === 'number'
    )
  )
    return;
  return raw;
}

function record(raw: unknown): raw is Record<string, unknown> {
  return !!raw && typeof raw === 'object' && !Array.isArray(raw);
}

function lineNumber(raw: unknown): raw is number {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0;
}

export function parseSourceRequest(raw: unknown): SourceRequest | undefined {
  if (
    !record(raw) ||
    Object.keys(raw).some(
      (key) => !['sessionId', 'messageId', 'referenceId', 'line', 'endLine'].includes(key)
    )
  )
    return;
  const { sessionId, messageId, referenceId, line, endLine } = raw;
  if (
    !isSessionId(sessionId) ||
    !isSessionId(messageId) ||
    !isSessionId(referenceId) ||
    (line !== undefined && !lineNumber(line)) ||
    (endLine !== undefined &&
      (!lineNumber(line) || !lineNumber(endLine) || endLine < line || endLine - line >= MAX_SOURCE_LINES))
  )
    return;
  return { sessionId, messageId, referenceId, line, ...(endLine !== undefined && { endLine }) };
}

export function parseRevealSource(raw: unknown): { ok: boolean; message: string } {
  if (!record(raw) || typeof raw.ok !== 'boolean' || typeof raw.message !== 'string') {
    throw new Error('无法确认文件位置。');
  }
  return { ok: raw.ok, message: raw.message };
}

export function parseSourcePreview(raw: unknown): SourcePreviewResult {
  if (record(raw)) {
    if (raw.ok === false && typeof raw.message === 'string') return { ok: false, message: raw.message };
    const { path, firstLine, totalLines, lines } = raw;
    if (
      raw.ok === true &&
      typeof path === 'string' &&
      path &&
      lineNumber(firstLine) &&
      lineNumber(totalLines) &&
      Array.isArray(lines) &&
      lines.length &&
      lines.length <= MAX_SOURCE_LINES &&
      firstLine + lines.length - 1 <= totalLines &&
      lines.every((s: unknown) => typeof s === 'string' && s.length <= MAX_SOURCE_LINE_LENGTH)
    ) {
      return { ok: true, path, firstLine, totalLines, lines };
    }
  }
  return { ok: false, message: '文件预览不完整，请重新读取。' };
}
