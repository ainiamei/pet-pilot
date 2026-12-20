import { lstatSync, realpathSync, statSync } from 'node:fs';
import * as path from 'node:path';
import type { AgentSession, PendingPatch, TaskCheckpoint } from '../../shared/types';
import { selectPatchHunks } from './hunkApprovalEngine';
import { fileOutputContent, fileVersion } from './taskChecks';
import { assertTaskPath } from './taskPath';
import { parseCodexOrUnifiedPatch } from './tools/codexPatchEngine';

type Target = PendingPatch['targets'][number];
type Edit = { path: string; content: string | null };
type Location = Pick<AgentSession, 'workspaceDir' | 'currentCwd'>;
type Action = TaskCheckpoint['recentActions'][number];

/** Protect the paths on later retries even if the model switches tools after a disconnect. */
export function rememberCompletedPatch(checkpoint: TaskCheckpoint, action: Action) {
  if (!action.patch) return;
  const files = action.patch.targets.map((target) => target.path);
  checkpoint.completedPatchFiles = [...new Set([...(checkpoint.completedPatchFiles ?? []), ...files])];
  delete action.patch;
}

function changed(file: string): never {
  throw new Error('文件或目录已变化，已停止自动补写。请核对 ' + file + '。');
}

function directoryId(dir: string) {
  const info = statSync(dir, { bigint: true });
  if (!info.isDirectory()) changed(dir);
  return JSON.stringify([realpathSync.native(dir), String(info.dev), String(info.ino)]);
}

function version(file: string) {
  const entry = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!entry) return null;
  if (!entry.isFile() || entry.nlink !== 1n) changed(file);
  return fileVersion(entry);
}

// Remember the closest existing directory. An interrupted mkdir may have created
// descendants, but it must never redirect a write to a different directory.
function anchor(cwd: string, file: string) {
  assertTaskPath(cwd, file);
  let dir = path.dirname(file);
  while (dir !== cwd && !lstatSync(dir, { throwIfNoEntry: false })) {
    const next = path.dirname(dir);
    if (next === dir) changed(file);
    dir = next;
  }
  return dir;
}

function digest(content: string | null) {
  return content === null ? null : fileOutputContent(content).sha256;
}

export function capturePendingPatch(
  { workspaceDir: workspace, currentCwd }: Location,
  text: string,
  edits: readonly Edit[]
): PendingPatch {
  const cwd = currentCwd || workspace;
  const targets = edits.map(({ path: file, content }) => {
    assertTaskPath(workspace, file);
    const parent = anchor(cwd, file);
    return {
      path: file,
      before: version(file),
      parent,
      parentId: directoryId(parent),
      expected: digest(content)
    };
  });
  return { workspace, cwd, text, targets };
}

function checkLocation(plan: PendingPatch, location: Location, target: Target) {
  const file = target.path;
  if (
    location.workspaceDir !== plan.workspace ||
    (location.currentCwd || location.workspaceDir) !== plan.cwd
  ) {
    changed(file);
  }
  assertTaskPath(location.workspaceDir, file);
  const dir = anchor(plan.cwd, file);
  if (
    directoryId(target.parent) !== target.parentId ||
    realpathSync.native(dir) !==
      path.resolve(realpathSync.native(target.parent), path.relative(target.parent, dir))
  ) {
    changed(file);
  }
  return version(file);
}

/** A filename can point at a different file by the time the review closes. Include both ends of moves. */
export function guardPatchApproval(location: Location, text: string) {
  const cwd = location.currentCwd || location.workspaceDir;
  const files = new Set<string>();
  for (const op of parseCodexOrUnifiedPatch(text)) {
    files.add(path.resolve(cwd, op.filePath));
    if (op.moveTo) files.add(path.resolve(cwd, op.moveTo));
  }
  const snapshot = capturePendingPatch(
    location,
    text,
    [...files].map((file) => ({ path: file, content: null }))
  );
  return () => {
    for (const target of snapshot.targets) {
      if (checkLocation(snapshot, location, target) !== target.before) changed(target.path);
    }
  };
}

export interface PatchRetry {
  action: Action;
  text: string;
  remaining: ReadonlySet<string>;
  verify: (location: Location, args: Record<string, unknown>) => void;
  verifyEdits: (edits: readonly Edit[]) => void;
}

export type PatchReview =
  | { state: 'complete'; action: Action }
  | { state: 'conflict'; reason: string }
  | { state: 'remaining'; retry: PatchRetry };

function conflict(error: unknown): PatchReview {
  return { state: 'conflict', reason: error instanceof Error ? error.message : '无法确认中断的文件修改。' };
}

/** Pin identities before async content readback, then recheck them on both sides of approval. */
export function observePendingPatch(checkpoint: TaskCheckpoint, session: Location) {
  const action = checkpoint.recentActions.at(-1);
  const plan = action?.patch;
  if (action?.tool !== 'apply_patch' || !plan) return;
  try {
    if (!Array.isArray(plan.targets) || !plan.targets.length || typeof plan.text !== 'string') {
      throw new Error('未找到完整的文件修改记录，已停止自动补写。');
    }
    const versions = plan.targets.map((target) => checkLocation(plan, session, target));
    const verifyVersions = (location: Location) => {
      plan.targets.forEach((target, index) => {
        if (checkLocation(plan, location, target) !== versions[index]) changed(target.path);
      });
    };
    return (verified: ReadonlyMap<string, boolean>): PatchReview => {
      try {
        verifyVersions(session);
        const remaining = new Map<string, Target>();
        const outputs = new Map(checkpoint.fileOutputs?.map((item) => [item.path, item.content?.sha256]));
        const removed = new Set(checkpoint.removedFiles);
        plan.targets.forEach((target, index) => {
          const file = target.path;
          const expected = removed.has(file) ? null : outputs.get(file);
          if (expected === undefined || expected !== target.expected || !verified.has(file)) changed(file);
          if (verified.get(file)) return;
          if (target.applied || target.creating || versions[index] !== target.before) changed(file);
          remaining.set(file, target);
        });
        if (!remaining.size) return { state: 'complete', action };
        const { text, appliedCount } = selectPatchHunks(plan.text, (_, op) => {
          const file = path.resolve(plan.cwd, op.filePath);
          const needed = remaining.has(file);
          if (op.moveTo && needed !== remaining.has(path.resolve(plan.cwd, op.moveTo))) changed(file);
          return { action: needed ? 'accept' : 'reject' };
        });
        if (!appliedCount) throw new Error('无法还原未完成的文件修改。');
        return {
          state: 'remaining',
          retry: {
            action,
            text,
            remaining: new Set(remaining.keys()),
            verify(location, args) {
              if (args.patch !== text || args.dryRun) throw new Error('待恢复的补丁已变化，未写入。');
              verifyVersions(location);
            },
            verifyEdits(edits) {
              verifyVersions(session);
              if (edits.length !== remaining.size) throw new Error('待恢复的文件清单已变化，未写入。');
              for (const edit of edits) {
                if (remaining.get(edit.path)?.expected !== digest(edit.content)) changed(edit.path);
              }
            }
          }
        };
      } catch (error) {
        return conflict(error);
      }
    };
  } catch (error) {
    return () => conflict(error);
  }
}
