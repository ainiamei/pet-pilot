import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { applyWorktreePatch, cleanupWorktree } from './worktreeDelivery';

const execFileAsync = promisify(execFile);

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

function sanitizeBranchSlug(raw?: string): string {
  const cleaned = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/--+/g, '-')
    .slice(0, 32);
  return cleaned || 'thread';
}

export interface SessionWorktreeCreateResult {
  ok: boolean;
  baseRepoDir?: string;
  worktreePath?: string;
  branch?: string;
  error?: string;
}

/**
 * Creates a persistent Git Worktree & dedicated branch (`petpilot/<slug>-<id>`) for a main chat session.
 */
export async function createSessionWorktree(
  baseDir: string,
  opts?: {
    sessionId?: string;
    branchSlug?: string;
    baseRef?: string;
    worktreeRootDir?: string;
  }
): Promise<SessionWorktreeCreateResult> {
  if (!baseDir || !fs.existsSync(baseDir)) {
    return { ok: false, error: '工作目录不存在，无法创建 Git Worktree。' };
  }
  const topRes = await runGit(baseDir, ['rev-parse', '--show-toplevel']);
  if (!topRes.ok || !topRes.stdout.trim()) {
    return { ok: false, error: '当前工作区不是 Git 仓库，无法创建隔离 Worktree 线程。' };
  }
  const baseRepoDir = topRes.stdout.trim();
  const hasHead = await runGit(baseRepoDir, ['rev-parse', '--verify', 'HEAD']);
  if (!hasHead.ok) {
    return { ok: false, error: '当前 Git 仓库尚无任何提交（HEAD 不存在），请先创建初始提交。' };
  }

  const slug = sanitizeBranchSlug(opts?.branchSlug);
  const suffix = (opts?.sessionId || Date.now().toString(36)).replace(/[^a-z0-9]/gi, '').slice(-6) || 'wt';
  const branch = `petpilot/${slug}-${suffix}`;
  const repoName = path.basename(baseRepoDir).replace(/[^a-zA-Z0-9._-]/g, '_') || 'repo';
  const wtRoot = opts?.worktreeRootDir || path.join(os.homedir(), '.petpilot', 'worktrees', repoName);
  fs.mkdirSync(wtRoot, { recursive: true });
  const worktreePath = path.join(wtRoot, `${slug}-${suffix}`);

  if (fs.existsSync(worktreePath)) {
    await cleanupWorktree(baseRepoDir, worktreePath);
  }

  const baseRef = (opts?.baseRef || 'HEAD').trim();
  const addRes = await runGit(baseRepoDir, ['worktree', 'add', '-b', branch, worktreePath, baseRef]);
  if (!addRes.ok) {
    return {
      ok: false,
      error: `创建 Git Worktree 失败：${(addRes.stderr || addRes.stdout).trim().slice(0, 400)}`
    };
  }

  return {
    ok: true,
    baseRepoDir,
    worktreePath,
    branch
  };
}

export interface SessionWorktreeStatus {
  ok: boolean;
  exists: boolean;
  branch: string;
  aheadCommits: number;
  uncommittedFiles: number;
  statSummary: string;
  error?: string;
}

export async function inspectSessionWorktree(
  baseRepoDir: string,
  worktreePath: string,
  branch: string
): Promise<SessionWorktreeStatus> {
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    return { ok: false, exists: false, branch, aheadCommits: 0, uncommittedFiles: 0, statSummary: '目录已不存在' };
  }
  const mainHead = (await runGit(baseRepoDir, ['rev-parse', 'HEAD'])).stdout.trim();
  const mergeBase = (await runGit(worktreePath, ['merge-base', 'HEAD', mainHead])).stdout.trim() || mainHead;
  const aheadRes = await runGit(worktreePath, ['rev-list', '--count', `${mergeBase}..HEAD`]);
  const aheadCommits = parseInt(aheadRes.stdout.trim(), 10) || 0;
  const statusRes = await runGit(worktreePath, ['status', '--porcelain=v1']);
  const uncommittedFiles = statusRes.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
  const statRes = await runGit(worktreePath, ['diff', '--stat', mergeBase]);

  return {
    ok: true,
    exists: true,
    branch,
    aheadCommits,
    uncommittedFiles,
    statSummary: statRes.stdout.trim() || (uncommittedFiles ? `${uncommittedFiles} 个未提交变更` : '暂无改动')
  };
}

/**
 * Exports all changes (both committed on the worktree branch AND uncommitted/untracked working edits)
 * relative to the branch merge-base, runs conflict pre-check & safety checkpoint on `baseRepoDir`,
 * and merges cleanly into `baseRepoDir`.
 */
export async function mergeSessionWorktreeToMain(
  baseRepoDir: string,
  worktreePath: string,
  branch: string,
  opts?: { cleanupAfterMerge?: boolean; threeWay?: boolean; deleteBranch?: boolean }
): Promise<{ ok: boolean; summary: string; checkpointId?: string; filesChanged?: number }> {
  if (!fs.existsSync(worktreePath)) {
    return { ok: false, summary: `Worktree 目录不存在：${worktreePath}` };
  }

  const mainHead = (await runGit(baseRepoDir, ['rev-parse', 'HEAD'])).stdout.trim();
  const mergeBase = (await runGit(worktreePath, ['merge-base', 'HEAD', mainHead])).stdout.trim() || mainHead;

  // Stage all working tree + untracked edits inside the isolated worktree so diff vs mergeBase captures everything
  await runGit(worktreePath, ['add', '-A']);
  const diffRes = await runGit(worktreePath, ['diff', '--cached', '--binary', mergeBase]);
  const patchText = diffRes.stdout || '';

  if (!patchText.trim()) {
    return { ok: true, summary: `Worktree 分支 ${branch} 相对于主工作区无新增改动，无需合并。`, filesChanged: 0 };
  }

  const nameOnly = await runGit(worktreePath, ['diff', '--cached', '--name-only', mergeBase]);
  const filesChanged = nameOnly.stdout.split(/\r?\n/).filter(Boolean).length;

  const patchDir = path.join(os.tmpdir(), 'petpilot-worktree-patches');
  fs.mkdirSync(patchDir, { recursive: true });
  const safeName = branch.replace(/[^a-zA-Z0-9_-]/g, '_');
  const patchPath = path.join(patchDir, `session_${safeName}_${Date.now()}.patch`);
  fs.writeFileSync(patchPath, patchText, 'utf-8');

  try {
    const applied = await applyWorktreePatch(baseRepoDir, patchPath, {
      threeWay: opts?.threeWay,
      cleanupWorktreePath: opts?.cleanupAfterMerge ? worktreePath : undefined
    });
    if (!applied.ok) {
      return { ok: false, summary: applied.summary, checkpointId: applied.checkpointId, filesChanged };
    }
    if (opts?.cleanupAfterMerge && opts?.deleteBranch !== false) {
      await runGit(baseRepoDir, ['branch', '-D', branch]);
    }
    return {
      ok: true,
      checkpointId: applied.checkpointId,
      filesChanged,
      summary: `✅ 已将 Worktree 分支 \`${branch}\` 的 ${filesChanged} 个文件改动安全合入主工作区${applied.checkpointId ? `（合入前已保存检查点 \`${applied.checkpointId}\`）` : ''}${opts?.cleanupAfterMerge ? '，并已清理临时 Worktree' : ''}。`
    };
  } finally {
    try {
      fs.unlinkSync(patchPath);
    } catch {
      // ignore
    }
  }
}

export async function removeSessionWorktree(
  baseRepoDir: string,
  worktreePath: string,
  branch?: string,
  deleteBranch = true
): Promise<{ ok: boolean; summary: string }> {
  const cleaned = await cleanupWorktree(baseRepoDir, worktreePath);
  if (branch && deleteBranch) {
    await runGit(baseRepoDir, ['branch', '-D', branch]);
  }
  return {
    ok: cleaned,
    summary: cleaned
      ? `🗑️ 已移除隔离 Worktree${branch && deleteBranch ? ` 并删除临时分支 \`${branch}\`` : ''}。`
      : `⚠️ 未能完全清理 Worktree 目录：${worktreePath}`
  };
}
