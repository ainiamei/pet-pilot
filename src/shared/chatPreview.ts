import type { SlideContent } from './presentation';

export interface PreviewTarget {
  messageId?: string;
  file: string;
  sessionId?: string;
}
export interface PreviewRequest extends PreviewTarget {
  revision?: string;
  page?: number;
  sheet?: number;
}

export type ChatPreview =
  | { kind: 'error'; message: string }
  | {
      revision?: string;
      bytes: number;
      pages: number;
      content:
        | { kind: 'slide'; text: string; aspect: number; layout: SlideContent; incomplete: boolean }
        | { kind: 'text'; text: string; label?: string }
        | { kind: 'image' | 'pdf' | 'video' | 'audio'; url: string }
        | { kind: 'table'; rows: string[][]; sheets?: string[]; label: string };
    };

export function isPreviewRequest(raw: unknown): raw is PreviewRequest {
  if (
    !raw ||
    typeof raw !== 'object' ||
    !('file' in raw) ||
    typeof raw.file !== 'string' ||
    !raw.file ||
    raw.file.length > 8192 ||
    raw.file.includes('\0')
  )
    return false;
  if (
    'sessionId' in raw &&
    (typeof raw.sessionId !== 'string' || !raw.sessionId || raw.sessionId.length > 256)
  )
    return false;
  if (
    'messageId' in raw &&
    (!('sessionId' in raw) ||
      typeof raw.messageId !== 'string' ||
      !raw.messageId ||
      raw.messageId.length > 256)
  )
    return false;
  if ('revision' in raw && (typeof raw.revision !== 'string' || !/^[a-f0-9]{64}$/.test(raw.revision)))
    return false;
  const index = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value < 100000;
  return (!('page' in raw) || index(raw.page)) && (!('sheet' in raw) || index(raw.sheet));
}
