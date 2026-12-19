import { execFileSync } from 'node:child_process';
import { smartHeadTailTruncate } from './toolResilience';

export interface GitOpsArgs {
  action:
    | 'status'
    | 'diff'
    | 'log'
    | 'blame'
    | 'branches'
    | 'checkpoint_save'
    | 'checkpoint_list'
    | 'checkpoint_restore';
  file?: string;
  baseRef?: string;
  stagedOnly?: boolean;
  limit?: number;
  startLine?: number;
  endLine?: number;
  label?: string;
  checkpointId?: string;
}

const DESTRUCTIVE_GIT_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\bgit\s+reset\s+--hard\b/i, reason: 'git reset --hard 会永久丢弃未提交工作区代码' },
  { re: /\bgit\s+push\b[^\n]*(?:--force(?:-with-lease)?|\s-f\b)/i, reason: 'git push --force 会覆盖远端提交历史' },
  { re: /\bgit\s+clean\b[^\n]*-[a-z]*f/i, reason: 'git clean -f 会永久删除未跟踪文件' },
  { re: /\bgit\s+checkout\s+--\s+\.(?:\s|$)/i, reason: 'git checkout -- . 会丢弃整个工作区修改' },
  { re: /\bgit\s+branch\s+-D\b/i, reason: 'git branch -D 会强制删除未合并分支' }
];

export function detectDestructiveGitCommand(command: string): { destructive: boolean; reason?: string } {
  const cmd = (command || '').trim();
  for (const rule of DESTRUCTIVE_GIT_PATTERNS) {
    if (rule.re.test(cmd)) {
      return { destructive: true, reason: rule.reason };
    }
  }
  return { destructive: false };
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    timeout: 10_000,
    maxBuffer: 4 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function assertGitRepo(cwd: string): string {
  try {
    return runGit(cwd, ['rev-parse', '--show-toplevel']).trim();
  } catch {
    throw new Error(`当前目录不是 Git 仓库：${cwd}`);
  }
}

export function executeGitOpsTool(
  args: GitOpsArgs,
  cwd: string
): { ok: boolean; text: string; data?: Record<string, unknown> } {
  try {
    const repoRoot = assertGitRepo(cwd);
    const act = args.action || 'status';

    if (act === 'status') {
      const branch = runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
      const shortStatus = runGit(repoRoot, ['--no-optional-locks', 'status', '--short', '--branch']).trim();
      return {
        ok: true,
        text: `🌿 Git 状态（分支: ${branch} | 根目录: ${repoRoot}）：\n${shortStatus || '(工作区干净)'}`,
        data: { repoRoot, branch, status: shortStatus }
      };
    }

    if (act === 'diff') {
      const gitArgs = ['diff', '--no-ext-diff', '--no-textconv', '--unified=3'];
      if (args.stagedOnly) {
        gitArgs.push('--cached');
      } else if (args.baseRef?.trim()) {
        // Only pass a verified commit ID to diff. A revision must never become a command option.
        const ref = args.baseRef.trim();
        if (ref.startsWith('-')) return { ok: false, text: 'baseRef 需要指定分支、标签或提交。' };
        const sha = runGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).trim();
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) {
          return { ok: false, text: '无法确定 baseRef 对应的提交。' };
        }
        gitArgs.push(`${sha}...HEAD`);
      }
      if (args.file?.trim()) gitArgs.push('--', args.file.trim());
      const out = runGit(repoRoot, gitArgs);
      return {
        ok: true,
        text: out.trim()
          ? smartHeadTailTruncate(out, 9500)
          : '（当前范围无 Git Diff 改动）'
      };
    }

    if (act === 'log') {
      const limit = Math.max(1, Math.min(40, Number(args.limit) || 12));
      const gitArgs = ['log', `-n`, String(limit), '--pretty=format:%h | %ad | %an | %s', '--date=short'];
      if (args.file?.trim()) gitArgs.push('--', args.file.trim());
      const out = runGit(repoRoot, gitArgs).trim();
      return {
        ok: true,
        text: out ? `📜 最近 ${limit} 条提交记录：\n${out}` : '暂无提交历史。'
      };
    }

    if (act === 'blame') {
      if (!args.file?.trim()) {
        return { ok: false, text: 'blame 需要提供文件路径 file。' };
      }
      const gitArgs = ['blame', '--date=short'];
      if (typeof args.startLine === 'number' && typeof args.endLine === 'number') {
        gitArgs.push(`-L`, `${Math.max(1, args.startLine)},${Math.max(args.startLine, args.endLine)}`);
      }
      gitArgs.push('--', args.file.trim());
      const out = runGit(repoRoot, gitArgs);
      return {
        ok: true,
        text: smartHeadTailTruncate(`🔎 Git Blame (${args.file.trim()})：\n${out}`, 8500)
      };
    }

    if (act === 'branches') {
      const out = runGit(repoRoot, ['branch', '-a', '--no-color']).trim();
      return { ok: true, text: `🌿 分支列表：\n${out || '(暂无分支)'}` };
    }

    if (act === 'checkpoint_save') {
      // Zero-disruption safety snapshot: `git stash create` captures staged+unstaged changes
      // into a real Git commit object WITHOUT touching working tree or index!
      const rawStashSha = runGit(repoRoot, ['stash', 'create', args.label?.trim() || 'petpilot-checkpoint']).trim();
      const sha = rawStashSha || runGit(repoRoot, ['rev-parse', 'HEAD']).trim();
      const safeLabel = (args.label || 'snapshot').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 28) || 'snapshot';
      const checkpointId = `cp_${Date.now()}_${safeLabel}`;
      const refName = `refs/petpilot/checkpoints/${checkpointId}`;
      runGit(repoRoot, ['update-ref', refName, sha]);
      return {
        ok: true,
        text: `🛡️ 已创建零干扰 Git 安全工作区检查点：\`${checkpointId}\`（快照 SHA: ${sha.slice(0, 8)}，${rawStashSha ? '包含当前全部未提交改动' : '当前工作区干净，锁定 HEAD'}）。如需一键恢复，调用 git_ops(action="checkpoint_restore", checkpointId="${checkpointId}")。`,
        data: { checkpointId, sha, refName, hadDirtyChanges: Boolean(rawStashSha) }
      };
    }

    if (act === 'checkpoint_list') {
      const out = runGit(repoRoot, [
        'for-each-ref',
        '--sort=-creatordate',
        '--format=%(refname:short) | %(objectname:short) | %(creatordate:short)',
        'refs/petpilot/checkpoints'
      ]).trim();
      return {
        ok: true,
        text: out
          ? `🛡️ 已保存的 Git 安全检查点：\n${out}`
          : '当前仓库暂无已保存的 PetPilot Git 安全检查点。'
      };
    }

    if (act === 'checkpoint_restore') {
      const id = (args.checkpointId || '').trim().replace(/^refs\/petpilot\/checkpoints\//, '');
      if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) {
        return { ok: false, text: '请提供有效的 checkpointId（可通过 checkpoint_list 查看）。' };
      }
      const refName = `refs/petpilot/checkpoints/${id}`;
      const sha = runGit(repoRoot, ['rev-parse', '--verify', refName]).trim();
      runGit(repoRoot, ['checkout', sha, '--', '.']);
      return {
        ok: true,
        text: `↩️ 已从安全检查点 \`${id}\` (${sha.slice(0, 8)}) 恢复工作区跟踪文件内容。`,
        data: { checkpointId: id, sha }
      };
    }

    return { ok: false, text: `未知 git_ops 操作：${String(act)}` };
  } catch (err: any) {
    return {
      ok: false,
      text: `Git 操作失败：${err?.stderr?.toString?.() || err?.message || String(err)}`
    };
  }
}
