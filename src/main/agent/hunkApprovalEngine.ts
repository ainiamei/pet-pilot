import { mapClaudePermissionModeToCodex, type ClaudePermissionMode } from './execPolicy';
import {
  applyCodexPatch,
  type PatchOptions,
  parseCodexOrUnifiedPatch,
  type ApplyPatchResult,
  type PatchFileOp,
  type PatchHunk
} from './tools/codexPatchEngine';

export type HunkDecisionAction = 'accept' | 'reject' | 'comment';

export interface HunkDecision {
  action: HunkDecisionAction;
  comment?: string;
}

export interface ReviewablePatchHunk {
  id: string;
  filePath: string;
  opKind: 'add' | 'update' | 'delete';
  hunkIndex: number;
  header: string;
  additions: number;
  deletions: number;
  rawDiff: string;
}

export interface PatchHunkReviewPlan {
  action: 'auto_approve' | 'require_approval' | 'blocked';
  reason?: string;
  permissionMode: ClaudePermissionMode;
  hunks: ReviewablePatchHunk[];
  totalAdditions: number;
  totalDeletions: number;
}

export interface SelectiveHunkApplyResult {
  ok: boolean;
  appliedCount: number;
  rejectedCount: number;
  patchResult?: ApplyPatchResult;
  reviewNotes?: string;
  reworkFeedbackPrompt?: string;
  summary: string;
}

function formatHunkRawDiff(hunk: PatchHunk): string {
  const head = hunk.header ? `@@ ${hunk.header.replace(/^@@\s*/, '')}` : '@@';
  return [head, ...hunk.lines.map((l) => `${l.op}${l.text}`)].join('\n');
}

/** A rename without text edits still needs an explicit decision and a stable hunk ID. */
function reviewHunks(op: PatchFileOp): PatchHunk[] {
  if (op.moveTo && !op.hunks?.length) return [{ lines: [] }];
  return op.hunks ?? [];
}

/**
 * Inspects a proposed patch before disk write, breaks it into discrete reviewable hunks,
 * and decides whether to auto-approve (`acceptEdits`/`bypassPermissions`), gate for
 * interactive hunk-by-hunk approval (`default`), or block (`plan`).
 */
export function preparePatchHunkReview(
  patchText: string,
  permissionMode: ClaudePermissionMode = 'default'
): PatchHunkReviewPlan {
  const ops = parseCodexOrUnifiedPatch(patchText);
  const hunks: ReviewablePatchHunk[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  let seq = 1;

  for (const op of ops) {
    if (op.kind === 'add') {
      const lines = op.addLines || [];
      totalAdditions += lines.length;
      hunks.push({
        id: `hunk-${seq++}`,
        filePath: op.filePath,
        opKind: 'add',
        hunkIndex: 0,
        header: `Add File: ${op.filePath}`,
        additions: lines.length,
        deletions: 0,
        rawDiff: lines.map((l) => `+${l}`).join('\n')
      });
    } else if (op.kind === 'delete') {
      hunks.push({
        id: `hunk-${seq++}`,
        filePath: op.filePath,
        opKind: 'delete',
        hunkIndex: 0,
        header: `Delete File: ${op.filePath}`,
        additions: 0,
        deletions: 1,
        rawDiff: `- (Delete ${op.filePath})`
      });
    } else if (op.kind === 'update') {
      reviewHunks(op).forEach((h, idx) => {
        const adds = h.lines.filter((l) => l.op === '+').length;
        const dels = h.lines.filter((l) => l.op === '-').length;
        totalAdditions += adds;
        totalDeletions += dels;
        hunks.push({
          id: `hunk-${seq++}`,
          filePath: op.moveTo ? `${op.filePath} → ${op.moveTo}` : op.filePath,
          opKind: 'update',
          hunkIndex: idx,
          header: h.header || `Hunk #${idx + 1}`,
          additions: adds,
          deletions: dels,
          rawDiff: [
            ...(op.moveTo ? [`*** Move to: ${op.moveTo}`] : []),
            ...(h.lines.length ? [formatHunkRawDiff(h)] : [])
          ].join('\n')
        });
      });
    }
  }

  const profile = mapClaudePermissionModeToCodex(permissionMode);
  if (profile.planOnly) {
    return {
      action: 'blocked',
      reason: '当前处于 Plan（严格只读）模式，已阻止代码写入；切回 Default 或 AcceptEdits 模式即可应用改动。',
      permissionMode,
      hunks,
      totalAdditions,
      totalDeletions
    };
  }

  if (profile.autoAcceptFileEdits) {
    return {
      action: 'auto_approve',
      permissionMode,
      hunks,
      totalAdditions,
      totalDeletions
    };
  }

  return {
    action: 'require_approval',
    permissionMode,
    hunks,
    totalAdditions,
    totalDeletions
  };
}

/** Rebuild a patch without touching disk. A move and its source edits stay together. */
export function selectPatchHunks(
  patchText: string,
  decide: (id: string, op: PatchFileOp) => HunkDecision
) {
  const ops = parseCodexOrUnifiedPatch(patchText);
  const rebuiltLines: string[] = ['*** Begin Patch'];
  const reworkNotes: string[] = [];
  let seq = 1;
  let appliedCount = 0;
  let rejectedCount = 0;

  for (const op of ops) {
    if (op.kind === 'add') {
      const id = `hunk-${seq++}`;
      const dec = decide(id, op);
      if (dec.action === 'accept') {
        rebuiltLines.push(`*** Add File: ${op.filePath}`);
        for (const l of op.addLines || []) rebuiltLines.push(`+${l}`);
        appliedCount++;
      } else {
        rejectedCount++;
        reworkNotes.push(`- [${id}] 新增文件 \`${op.filePath}\` 已拒绝${dec.comment ? `：${dec.comment}` : ''}`);
      }
    } else if (op.kind === 'delete') {
      const id = `hunk-${seq++}`;
      const dec = decide(id, op);
      if (dec.action === 'accept') {
        rebuiltLines.push(`*** Delete File: ${op.filePath}`);
        appliedCount++;
      } else {
        rejectedCount++;
        reworkNotes.push(`- [${id}] 删除文件 \`${op.filePath}\` 已拒绝${dec.comment ? `：${dec.comment}` : ''}`);
      }
    } else if (op.kind === 'update') {
      const acceptedHunks: PatchHunk[] = [];
      for (const [idx, h] of reviewHunks(op).entries()) {
        const id = `hunk-${seq++}`;
        const dec = decide(id, op);
        if (dec.action === 'accept') {
          acceptedHunks.push(h);
          appliedCount++;
        } else {
          rejectedCount++;
          reworkNotes.push(
            `- [${id}] \`${op.filePath}\` (${h.header || `Hunk #${idx + 1}`}) ${dec.action === 'comment' ? '批注要求返工' : '已拒绝'}${dec.comment ? `：${dec.comment}` : ''}`
          );
        }
      }
      if (acceptedHunks.length > 0) {
        rebuiltLines.push(`*** Update File: ${op.filePath}`);
        if (op.moveTo) rebuiltLines.push(`*** Move to: ${op.moveTo}`);
        for (const h of acceptedHunks) {
          if (h.lines.length) rebuiltLines.push(formatHunkRawDiff(h));
        }
      }
    }
  }

  rebuiltLines.push('*** End Patch');

  const reworkFeedbackPrompt =
    reworkNotes.length > 0
      ? `用户对本次补丁完成了逐块审查（已采纳 ${appliedCount} 块，驳回/批注 ${rejectedCount} 块）。请针对以下未采纳块按意见修改：\n${reworkNotes.join('\n')}`
      : undefined;

  return { text: rebuiltLines.join('\n'), appliedCount, rejectedCount, reworkFeedbackPrompt, reviewNotes: reworkNotes.join('\n') };
}

/** Only accepted hunks may reach the write engine and its recovery journal. */
export function applySelectiveHunkDecisions(
  patchText: string,
  workspaceDir: string,
  decisions: Record<string, HunkDecision>,
  opts?: PatchOptions
): SelectiveHunkApplyResult {
  const { text, appliedCount, rejectedCount, reworkFeedbackPrompt, reviewNotes } = selectPatchHunks(
    patchText, (id) => decisions[id] || { action: 'reject' }
  );
  if (appliedCount === 0) {
    return {
      ok: true,
      appliedCount: 0,
      rejectedCount,
      reviewNotes,
      reworkFeedbackPrompt,
      summary: `已驳回全部 ${rejectedCount} 个代码变更块，工作区文件保持不变。`
    };
  }

  const patchResult = applyCodexPatch(text, {
    ...opts,
    workspaceDir
  });

  return {
    ok: patchResult.ok,
    appliedCount,
    rejectedCount,
    patchResult,
    reviewNotes,
    reworkFeedbackPrompt,
    summary: patchResult.ok
      ? `✅ 已按逐块审批落盘（采纳 ${appliedCount} 块 / 跳过 ${rejectedCount} 块）。`
      : `❌ 选定变更块应用失败：${patchResult.error}`
  };
}
