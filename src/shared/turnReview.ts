import { isCommentPath, isFileReview, type FileReview } from './fileReview';
import { isSessionId } from './sessionHistory';

export interface TurnReviewFile {
  path: string;
  operation: 'create' | 'edit' | 'delete' | 'unchanged' | 'unavailable';
  changes: number;
  review?: FileReview;
  notice?: string;
}

export interface TurnReview {
  revision: string;
  files: TurnReviewFile[];
  patch?: string;
  notice?: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function revision(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export function parseTurnTarget(input: unknown) {
  if (!record(input) || !isSessionId(input.sessionId) || !isSessionId(input.messageId)) {
    throw new Error('请选择要查看的回复。');
  }
  return { sessionId: input.sessionId, messageId: input.messageId };
}

export function parsePatchTarget(input: unknown) {
  const target = parseTurnTarget(input);
  if (
    !record(input) ||
    !revision(input.revision) ||
    Object.keys(input).some((key) => !['sessionId', 'messageId', 'revision'].includes(key))
  ) {
    throw new Error('请重新核对最终差异。');
  }
  return { ...target, revision: input.revision };
}

function isTurnFile(value: unknown): value is TurnReviewFile {
  if (
    !record(value) ||
    !isCommentPath(value.path) ||
    typeof value.changes !== 'number' ||
    !Number.isSafeInteger(value.changes) ||
    value.changes < 1 ||
    (value.notice !== undefined && typeof value.notice !== 'string')
  )
    return false;
  if (value.operation === 'unavailable') return value.review === undefined && Boolean(value.notice);
  if (value.operation === 'unchanged' && value.review === undefined) return true;
  const review = value.review;
  return (
    (value.operation === 'create' ||
      value.operation === 'delete' ||
      value.operation === 'edit' ||
      value.operation === 'unchanged') &&
    isFileReview(review) &&
    !review.canRevert &&
    !review.blocks &&
    !review.commentPath &&
    !review.revision
  );
}

function isTurnReview(value: unknown): value is TurnReview {
  if (
    !record(value) ||
    !revision(value.revision) ||
    (value.notice !== undefined && typeof value.notice !== 'string') ||
    !Array.isArray(value.files) ||
    value.files.length > 200
  )
    return false;
  const files: unknown[] = [...value.files];
  if (!files.every(isTurnFile) || new Set(files.map((file) => file.path)).size !== files.length) return false;
  return (
    value.patch === undefined ||
    (typeof value.patch === 'string' &&
      value.patch.startsWith('diff --git ') &&
      value.patch.length <= 2 * 1024 * 1024 &&
      !value.patch.includes('\0') &&
      files.some((file) => file.operation !== 'unchanged') &&
      files.every((file) => file.operation !== 'unavailable' && !file.review?.truncated))
  );
}

export function parseTurnReview(value: unknown): TurnReview {
  if (!isTurnReview(value)) throw new Error('最终差异不完整，请刷新后重试。');
  return value;
}

export function parseSavePatchResult(value: unknown) {
  if (!record(value) || typeof value.ok !== 'boolean' || typeof value.message !== 'string') {
    throw new Error('未能确认保存结果，请检查目标文件。');
  }
  return { ok: value.ok, message: value.message };
}
