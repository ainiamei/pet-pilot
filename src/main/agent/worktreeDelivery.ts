import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { executeGitOpsTool } from './tools/gitOpsTool';

const execFileAsync = promisify(execFile);

export interface WorktreeDeliveryArtifact {
  workerId: string;
  title?: string;
  baseRepoDir: string;
  worktreePath: string;
  hasChanges: boolean;
  filesChanged: string[];
  additions: number;
  deletions: number;
  statSummary: string;
  patchPath?: string;
  patchPreview?: string;
  conflictFree: boolean;
  conflictDetail?: string;
}

async function runGit(cwd: string, args: string[], timeoutMs = 15_000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 12 * 1024 * 1024
    });
    return { ok: true, stdout: stdout || '', stderr: stderr || '' };
  } catch (err: any) {
    return {
      ok: false,
      stdout: String(err?.stdout || ''),
      stderr: String(err?.stderr || err?.message || '')
    };
  }
}

/**
 * Collects all tracked + untracked changes from an isolated git worktree as a unified patch,
 * persists it to a temporary patch file, and dry-runs `git apply --check` against the base repo.
 */
export async function collectWorktreeArtifact(
  baseRepoDir: string,
  worktreePath: string,
  workerId: string,
  title?: string
): Promise<WorktreeDeliveryArtifact> {
  // Stage all changes inside the ISOLATED worktree so newly added untracked files are captured in the patch
  await runGit(worktreePath, ['add', '-A']);

  const diffRes = await runGit(worktreePath, ['diff', '--cached', '--binary', 'HEAD']);
  const patchText = diffRes.stdout || '';
  if (!patchText.trim()) {
    return {
      workerId,
      title,
      baseRepoDir,
      worktreePath,
      hasChanges: false,
      filesChanged: [],
      additions: 0,
      deletions: 0,
      statSummary: '无文件变更',
      conflictFree: true
    };
  }

  const numstatRes = await runGit(worktreePath, ['diff', '--cached', '--numstat', 'HEAD']);
  const statRes = await runGit(worktreePath, ['diff', '--cached', '--stat', 'HEAD']);

  const filesChanged: string[] = [];
  let additions = 0;
  let deletions = 0;
  for (const line of (numstatRes.stdout || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const add = parseInt(parts[0], 10);
    const del = parseInt(parts[1], 10);
    if (Number.isFinite(add)) additions += add;
    if (Number.isFinite(del)) deletions += del;
    filesChanged.push(parts.slice(2).join('\t'));
  }

  const patchDir = path.join(os.tmpdir(), 'petpilot-worktree-patches');
  fs.mkdirSync(patchDir, { recursive: true });
  const safeId = workerId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const patchPath = path.join(patchDir, `${safeId}.patch`);
  fs.writeFileSync(patchPath, patchText, 'utf-8');

  // Dry-run conflict check against the main repository working tree
  const checkRes = await runGit(baseRepoDir, ['apply', '--check', patchPath]);
  const conflictFree = checkRes.ok;
  const conflictDetail = checkRes.ok ? undefined : (checkRes.stderr || checkRes.stdout).trim().slice(0, 600);

  return {
    workerId,
    title,
    baseRepoDir,
    worktreePath,
    hasChanges: true,
    filesChanged,
    additions,
    deletions,
    statSummary: (statRes.stdout || '').trim() || `${filesChanged.length} files (+${additions} / -${deletions})`,
    patchPath,
    patchPreview: patchText.slice(0, 3000),
    conflictFree,
    conflictDetail
  };
}

export async function cleanupWorktree(baseRepoDir: string, worktreePath: string): Promise<boolean> {
  if (!worktreePath || !fs.existsSync(worktreePath)) return true;
  const rmRes = await runGit(baseRepoDir, ['worktree', 'remove', '--force', worktreePath]);
  if (!rmRes.ok) {
    try {
      fs.rmSync(worktreePath, { recursive: true, force: true });
      await runGit(baseRepoDir, ['worktree', 'prune']);
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Safely merges a collected Worktree patch into `baseRepoDir`:
 * 1. Dry-runs `git apply --check` first.
 * 2. Saves a zero-disruption `git_ops` safety checkpoint before mutating the working tree.
 * 3. Applies the patch cleanly and optionally cleans up the temporary worktree.
 */
export async function applyWorktreePatch(
  baseRepoDir: string,
  patchPath: string,
  opts?: { threeWay?: boolean; dryRun?: boolean; cleanupWorktreePath?: string }
): Promise<{ ok: boolean; summary: string; checkpointId?: string }> {
  if (!patchPath || !fs.existsSync(patchPath)) {
    return { ok: false, summary: `补丁文件不存在：${patchPath}` };
  }

  const checkArgs = opts?.threeWay ? ['apply', '--3way', '--check', patchPath] : ['apply', '--check', patchPath];
  const check = await runGit(baseRepoDir, checkArgs);
  if (!check.ok && !opts?.threeWay) {
    return {
      ok: false,
      summary: `合并冲突预检未通过（未修改主工作区）：\n${(check.stderr || check.stdout).trim().slice(0, 600)}`
    };
  }
  if (opts?.dryRun) {
    return {
      ok: check.ok,
      summary: check.ok
        ? `✅ 冲突预检通过，可无冲突合入主工作区（${path.basename(patchPath)}）。`
        : `⚠️ 存在潜在冲突：\n${(check.stderr || check.stdout).trim().slice(0, 600)}`
    };
  }

  // Create automatic safety checkpoint before applying worktree patch
  const cpRes = await executeGitOpsTool({ action: 'checkpoint_save', label: `pre-worktree-merge-${path.basename(patchPath, '.patch')}` }, baseRepoDir);
  const cpMatch = cpRes.text.match(/`([^`]+)`/);
  const checkpointId = cpMatch?.[1];

  const applyArgs = opts?.threeWay ? ['apply', '--3way', patchPath] : ['apply', patchPath];
  const applied = await runGit(baseRepoDir, applyArgs);
  if (!applied.ok) {
    return {
      ok: false,
      checkpointId,
      summary: `应用 Worktree 补丁失败：\n${(applied.stderr || applied.stdout).trim().slice(0, 600)}`
    };
  }

  if (opts?.cleanupWorktreePath) {
    await cleanupWorktree(baseRepoDir, opts.cleanupWorktreePath);
  }

  return {
    ok: true,
    checkpointId,
    summary: `✅ 已将 Worktree 补丁合入主工作区（${path.basename(patchPath)}）${checkpointId ? `；合入前已自动保存安全检查点 \`${checkpointId}\`` : ''}。`
  };
}

export async function discardWorktreeDelivery(
  baseRepoDir: string,
  opts: { worktreePath?: string; patchPath?: string }
): Promise<{ ok: boolean; summary: string }> {
  if (opts.worktreePath) {
    await cleanupWorktree(baseRepoDir, opts.worktreePath);
  }
  if (opts.patchPath && fs.existsSync(opts.patchPath)) {
    try {
      fs.unlinkSync(opts.patchPath);
    } catch {
      // ignore
    }
  }
  return { ok: true, summary: '已丢弃 Worktree 改动并清理临时目录与补丁文件。' };
}
