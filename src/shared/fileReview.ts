import { isSessionId } from './sessionHistory';
import { parseSourceLocation } from './sourceLocations';

export interface FileVersionGuard {
  realPath: string;
  exists: boolean;
  digest?: string;
  identity?: string;
  size?: number;
}

export interface ReviewStamp {
  mtimeNs: string;
  ctimeNs: string;
}

/** References into sealed snapshots. The checkpoint never stores a second copy of the code. */
export interface ReviewFileReceipt {
  diffId: string;
  revision: string;
  sourceStamp: ReviewStamp;
  writes: string[];
  resultStamp: ReviewStamp;
}

export interface ReviewProgress {
  binding: string;
  files: ReviewFileReceipt[];
  /** Presentation only. Always recomputed from disk on resume. */
  verified: string[];
}

export interface ChangeProof {
  /** Source identity is independent of the backup's file identity. */
  original?: FileVersionGuard;
  executableBefore?: boolean;
  executableAfter?: boolean;
  /** Verified end of the chain after the user's undo/redo. Never changes the historical diff. */
  adjusted?: FileVersionGuard;
  adjustedPrevious?: FileVersionGuard;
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

export interface FileReviewBlock {
  id: string;
  /** Half-open interval in the original, immutable review lines. */
  start: number;
  end: number;
  state: 'active' | 'reverted' | 'conflict';
}

export interface ChangeSelection {
  revision: string;
  direction: 'undo' | 'redo';
  blockIds: string[];
}

export interface FileReview {
  lines: FileReviewLine[];
  blocks?: FileReviewBlock[];
  revision?: string;
  /** Issued together for a verified file in this session, independent of undo controls. */
  commentPath?: string;
  commentRevision?: string;
  additions: number;
  deletions: number;
  truncated: boolean;
  canRevert: boolean;
  notice?: string;
}

const PRIVATE_SEGMENT =
  /^(?:\.|node_modules$|library$|appdata$|devices?$|con$|aux$|prn$|nul$|(?:com|lpt)\d$)|(?:^|[-_. ])(?:credentials?|passwords?|secrets?|tokens?|private[-_]?key|id_rsa|id_ed25519)(?:$|[-_. ])/i;

/** A portable, workspace-relative path. The caller still verifies the real file on disk. */
export function isCommentPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    parseSourceLocation(value)?.path === value &&
    !/\.(?:pem|p12|pfx|key|kdbx|jks|env|der|crt|log|sqlite|db|gpg)$/i.test(value) &&
    value.split('/').every((part) => part && !PRIVATE_SEGMENT.test(part) && !/[:\\]|[. ]$/.test(part))
  );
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

function validRevision(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function validBlock(value: unknown): value is string {
  return typeof value === 'string' && /^block-[1-9][0-9]{0,2}$/.test(value);
}

export function parseChangeSelection(input: unknown): ChangeSelection {
  if (
    !record(input) ||
    !validRevision(input.revision) ||
    (input.direction !== 'undo' && input.direction !== 'redo') ||
    !Array.isArray(input.blockIds) ||
    !input.blockIds.length ||
    input.blockIds.length > 900 ||
    ![...input.blockIds].every(validBlock) ||
    new Set(input.blockIds).size !== input.blockIds.length
  )
    throw new Error('请选择同一次审阅中的有效改动。');
  return { revision: input.revision, direction: input.direction, blockIds: input.blockIds };
}

function validBlocks(blocks: unknown, revision: unknown, rows: number) {
  if (blocks === undefined && revision === undefined) return true;
  if (!Array.isArray(blocks) || !blocks.length || blocks.length > rows || !validRevision(revision))
    return false;
  let previous = 0;
  return [...blocks].every((block: unknown, index) => {
    if (
      !record(block) ||
      block.id !== 'block-' + (index + 1) ||
      !count(block.start) ||
      block.start < previous ||
      !count(block.end) ||
      block.end <= block.start ||
      block.end > rows
    )
      return false;
    previous = block.end;
    return block.state === 'active' || block.state === 'reverted' || block.state === 'conflict';
  });
}

export function isFileReview(value: unknown): value is FileReview {
  return (
    record(value) &&
    typeof value.canRevert === 'boolean' &&
    typeof value.truncated === 'boolean' &&
    ((value.commentRevision === undefined && value.commentPath === undefined) ||
      (!value.truncated && validRevision(value.commentRevision) && isCommentPath(value.commentPath))) &&
    (value.notice === undefined || typeof value.notice === 'string') &&
    count(value.additions) &&
    count(value.deletions) &&
    Array.isArray(value.lines) &&
    value.lines.length <= 1000 &&
    validBlocks(value.blocks, value.revision, value.lines.length) &&
    [...value.lines].every(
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
