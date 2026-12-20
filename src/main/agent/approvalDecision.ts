import type { ApprovalRequest } from '../../shared/types';
import type { HunkDecision } from './hunkApprovalEngine';

export interface ApprovalDecision {
  approved: boolean;
  rememberPrefix?: boolean;
  hunkDecisions?: Record<string, HunkDecision>;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Omitted choices mean the explicit whole-patch button. A submitted list must be complete. */
export function parseApprovalDecision(
  request: ApprovalRequest,
  approved: unknown,
  options: unknown = {}
): ApprovalDecision | undefined {
  if (!record(options) || typeof approved !== 'boolean') return;
  const { rememberPrefix, hunkDecisions } = options;
  if (rememberPrefix !== undefined && typeof rememberPrefix !== 'boolean') return;
  if (rememberPrefix && (!approved || !request.rememberPrefix || request.toolName !== 'run_shell')) return;
  if (hunkDecisions === undefined) return { approved, rememberPrefix: rememberPrefix === true };
  if (
    !approved ||
    request.toolName !== 'apply_patch' ||
    !request.patchText ||
    !request.hunkCount ||
    !record(hunkDecisions) ||
    Object.keys(hunkDecisions).length !== request.hunkCount
  )
    return;
  const decisions: Record<string, HunkDecision> = {};
  for (let i = 1; i <= request.hunkCount; ++i) {
    const key = 'hunk-' + i;
    if (!Object.hasOwn(hunkDecisions, key)) return;
    const item = hunkDecisions[key];
    if (!record(item)) return;
    const { action, comment } = item;
    if (action !== 'accept' && action !== 'reject' && action !== 'comment') return;
    if (comment !== undefined && typeof comment !== 'string') return;
    decisions[key] = comment === undefined ? { action } : { action, comment };
  }
  return { approved, hunkDecisions: decisions };
}

export interface PendingApproval {
  request: ApprovalRequest;
  settle: (result: ApprovalDecision) => void;
}

export const approvalLifetimeMs = 10 * 60_000;
