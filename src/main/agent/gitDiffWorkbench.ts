import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export type GitDiffScope = 'all' | 'unstaged' | 'staged' | 'base';

export interface GitChangedFileEntry {
  path: string;
  status: 'M' | 'A' | 'D' | 'R' | '?';
  staged: boolean;
  unstaged: boolean;
  additions: number;
  deletions: number;
}

export interface WorkspaceGitSnapshot {
  ok: boolean;
  isGitRepo: boolean;
  repoRoot?: string;
  branch?: string;
  scope: GitDiffScope;
  files: GitChangedFileEntry[];
  totalAdditions: number;
  totalDeletions: number;
  error?: string;
}

export interface GitDiffLine {
  type: 'add' | 'del' | 'ctx';
  oldLine?: number;
  newLine?: number;
  text: string;
}

export interface GitDiffHunk {
  header: string;
  oldStart: number;
  newStart: number;
  lines: GitDiffLine[];
}

export interface GitFileDiffResult {
  ok: boolean;
  file: string;
  diff: string;
  hunks: GitDiffHunk[];
  truncated?: boolean;
  error?: string;
}

function execGitSync(cwd: string, args: string[], timeoutMs = 10_000): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { ok: true, stdout: stdout || '', stderr: '' };
  } catch (err: any) {
    return {
      ok: false,
      stdout: String(err?.stdout || ''),
      stderr: String(err?.stderr || err?.message || '')
    };
  }
}

function resolveRepoRoot(cwd: string): string | null {
  if (!cwd || !fs.existsSync(cwd)) return null;
  const res = execGitSync(cwd, ['rev-parse', '--show-toplevel']);
  return res.ok && res.stdout.trim() ? res.stdout.trim() : null;
}

function assertSafeRepoRelPath(repoRoot: string, relFile: string): string {
  const cleaned = relFile.replace(/\\/g, '/').trim();
  if (!cleaned || path.isAbsolute(cleaned)) {
    throw new Error(`非法仓库相对路径：${relFile}`);
  }
  const abs = path.resolve(repoRoot, cleaned);
  const rel = path.relative(repoRoot, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`路径越界仓库根目录：${relFile}`);
  }
  return rel.replace(/\\/g, '/');
}

function parseNumstatMap(stdout: string): Map<string, { additions: number; deletions: number }> {
  const map = new Map<string, { additions: number; deletions: number }>();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const add = parseInt(parts[0], 10);
    const del = parseInt(parts[1], 10);
    const filePath = parts.slice(2).join('\t').replace(/^.*=>\s*/, '').replace(/[{}]/g, '').trim();
    const prev = map.get(filePath) || { additions: 0, deletions: 0 };
    map.set(filePath, {
      additions: prev.additions + (Number.isFinite(add) ? add : 0),
      deletions: prev.deletions + (Number.isFinite(del) ? del : 0)
    });
  }
  return map;
}

export function getWorkspaceGitChanges(
  cwd: string,
  scope: GitDiffScope = 'all',
  baseRef?: string
): WorkspaceGitSnapshot {
  const repoRoot = resolveRepoRoot(cwd);
  if (!repoRoot) {
    return {
      ok: false,
      isGitRepo: false,
      scope,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      error: '当前工作区不是 Git 仓库'
    };
  }

  const branchRes = execGitSync(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = branchRes.ok ? branchRes.stdout.trim() : 'HEAD';

  if (scope === 'base') {
    const targetRef = (baseRef || 'main').trim();
    const nameStatus = execGitSync(repoRoot, ['diff', '--name-status', targetRef]);
    if (!nameStatus.ok) {
      return {
        ok: false,
        isGitRepo: true,
        repoRoot,
        branch,
        scope,
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
        error: `无法对比基线 ${targetRef}：${nameStatus.stderr.trim()}`
      };
    }
    const numstat = parseNumstatMap(execGitSync(repoRoot, ['diff', '--numstat', targetRef]).stdout);
    const files: GitChangedFileEntry[] = [];
    for (const line of nameStatus.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      const code = (parts[0] || 'M')[0] as 'M' | 'A' | 'D' | 'R';
      const fp = parts[parts.length - 1];
      const counts = numstat.get(fp) || { additions: 0, deletions: 0 };
      files.push({
        path: fp,
        status: ['M', 'A', 'D', 'R'].includes(code) ? code : 'M',
        staged: true,
        unstaged: false,
        additions: counts.additions,
        deletions: counts.deletions
      });
    }
    return {
      ok: true,
      isGitRepo: true,
      repoRoot,
      branch,
      scope,
      files,
      totalAdditions: files.reduce((s, f) => s + f.additions, 0),
      totalDeletions: files.reduce((s, f) => s + f.deletions, 0)
    };
  }

  const porcelain = execGitSync(repoRoot, ['status', '--porcelain=v1', '-uall']);
  const unstagedStat = parseNumstatMap(execGitSync(repoRoot, ['diff', '--numstat']).stdout);
  const stagedStat = parseNumstatMap(execGitSync(repoRoot, ['diff', '--cached', '--numstat']).stdout);

  const files: GitChangedFileEntry[] = [];
  for (const rawLine of porcelain.stdout.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    const x = rawLine[0];
    const y = rawLine[1];
    let fp = rawLine.slice(3).trim();
    if (fp.includes(' -> ')) fp = fp.split(' -> ').pop()!.trim();
    if (fp.startsWith('"') && fp.endsWith('"')) fp = fp.slice(1, -1);

    const isUntracked = x === '?' && y === '?';
    const isStaged = !isUntracked && x !== ' ';
    const isUnstaged = isUntracked || y !== ' ';

    if (scope === 'staged' && !isStaged) continue;
    if (scope === 'unstaged' && !isUnstaged) continue;

    let status: GitChangedFileEntry['status'] = 'M';
    if (isUntracked) status = '?';
    else if (x === 'A' || y === 'A') status = 'A';
    else if (x === 'D' || y === 'D') status = 'D';
    else if (x === 'R' || y === 'R') status = 'R';

    let additions = 0;
    let deletions = 0;
    if (isUntracked) {
      try {
        const abs = path.join(repoRoot, fp);
        const stat = fs.statSync(abs);
        if (stat.isFile() && stat.size <= 512 * 1024) {
          additions = fs.readFileSync(abs, 'utf-8').split(/\r?\n/).length;
        }
      } catch {
        // ignore
      }
    } else {
      const u = unstagedStat.get(fp) || { additions: 0, deletions: 0 };
      const s = stagedStat.get(fp) || { additions: 0, deletions: 0 };
      if (scope === 'staged') {
        additions = s.additions;
        deletions = s.deletions;
      } else if (scope === 'unstaged') {
        additions = u.additions;
        deletions = u.deletions;
      } else {
        additions = u.additions + s.additions;
        deletions = u.deletions + s.deletions;
      }
    }

    files.push({ path: fp, status, staged: isStaged, unstaged: isUnstaged, additions, deletions });
  }

  return {
    ok: true,
    isGitRepo: true,
    repoRoot,
    branch,
    scope,
    files,
    totalAdditions: files.reduce((s, f) => s + f.additions, 0),
    totalDeletions: files.reduce((s, f) => s + f.deletions, 0)
  };
}

export function parseUnifiedDiffHunks(diffText: string): GitDiffHunk[] {
  const hunks: GitDiffHunk[] = [];
  let current: GitDiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const line of diffText.split(/\r?\n/)) {
    const hdr = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/.exec(line);
    if (hdr) {
      oldLine = parseInt(hdr[1], 10);
      newLine = parseInt(hdr[2], 10);
      current = { header: line, oldStart: oldLine, newStart: newLine, lines: [] };
      hunks.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      current.lines.push({ type: 'add', newLine: newLine++, text: line.slice(1) });
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      current.lines.push({ type: 'del', oldLine: oldLine++, text: line.slice(1) });
    } else if (line.startsWith(' ')) {
      current.lines.push({ type: 'ctx', oldLine: oldLine++, newLine: newLine++, text: line.slice(1) });
    }
  }
  return hunks;
}

export function getFileGitDiff(
  cwd: string,
  relFile: string,
  scope: GitDiffScope = 'all',
  baseRef?: string
): GitFileDiffResult {
  const repoRoot = resolveRepoRoot(cwd);
  if (!repoRoot) return { ok: false, file: relFile, diff: '', hunks: [], error: '当前目录不是 Git 仓库' };

  let safeRel: string;
  try {
    safeRel = assertSafeRepoRelPath(repoRoot, relFile);
  } catch (err: any) {
    return { ok: false, file: relFile, diff: '', hunks: [], error: err?.message || String(err) };
  }

  let diffText = '';
  if (scope === 'staged') {
    diffText = execGitSync(repoRoot, ['diff', '--cached', '--', safeRel]).stdout;
  } else if (scope === 'unstaged') {
    diffText = execGitSync(repoRoot, ['diff', '--', safeRel]).stdout;
  } else if (scope === 'base') {
    diffText = execGitSync(repoRoot, ['diff', (baseRef || 'main').trim(), '--', safeRel]).stdout;
  } else {
    // Check if HEAD exists
    const hasHead = execGitSync(repoRoot, ['rev-parse', '--verify', 'HEAD']).ok;
    diffText = hasHead
      ? execGitSync(repoRoot, ['diff', 'HEAD', '--', safeRel]).stdout
      : execGitSync(repoRoot, ['diff', '--cached', '--', safeRel]).stdout;
  }

  // Synthesize diff for brand-new untracked files
  if (!diffText.trim()) {
    const abs = path.join(repoRoot, safeRel);
    const untrackedCheck = execGitSync(repoRoot, ['ls-files', '--others', '--exclude-standard', '--', safeRel]);
    if (untrackedCheck.stdout.trim() && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const content = fs.readFileSync(abs, 'utf-8');
      const lines = content.split(/\r?\n/);
      diffText = [
        `--- /dev/null`,
        `+++ b/${safeRel}`,
        `@@ -0,0 +1,${lines.length} @@`,
        ...lines.map((l) => `+${l}`)
      ].join('\n');
    }
  }

  const MAX_CHARS = 24_000;
  const truncated = diffText.length > MAX_CHARS;
  const clipped = truncated ? diffText.slice(0, MAX_CHARS) : diffText;

  return {
    ok: true,
    file: safeRel,
    diff: clipped,
    hunks: parseUnifiedDiffHunks(clipped),
    truncated
  };
}

export function revertWorkspaceFile(cwd: string, relFile: string): { ok: boolean; message: string } {
  const repoRoot = resolveRepoRoot(cwd);
  if (!repoRoot) return { ok: false, message: '当前目录不是 Git 仓库' };

  let safeRel: string;
  try {
    safeRel = assertSafeRepoRelPath(repoRoot, relFile);
  } catch (err: any) {
    return { ok: false, message: err?.message || String(err) };
  }

  const trackedInHead = execGitSync(repoRoot, ['cat-file', '-e', `HEAD:${safeRel}`]).ok;
  if (trackedInHead) {
    const res = execGitSync(repoRoot, ['checkout', 'HEAD', '--', safeRel]);
    if (!res.ok) return { ok: false, message: `还原失败：${res.stderr.trim()}` };
    return { ok: true, message: `⏪ 已将 ${safeRel} 还原至 HEAD 版本。` };
  }

  // Untracked or newly staged file (not in HEAD): unstage + remove from disk
  execGitSync(repoRoot, ['reset', 'HEAD', '--', safeRel]);
  const abs = path.join(repoRoot, safeRel);
  if (fs.existsSync(abs)) {
    fs.rmSync(abs, { recursive: true, force: true });
  }
  return { ok: true, message: `🗑️ 已移除未追踪的新增文件 ${safeRel}。` };
}

export function stageWorkspaceFile(cwd: string, relFile: string, unstage = false): { ok: boolean; message: string } {
  const repoRoot = resolveRepoRoot(cwd);
  if (!repoRoot) return { ok: false, message: '当前目录不是 Git 仓库' };

  let safeRel: string;
  try {
    safeRel = assertSafeRepoRelPath(repoRoot, relFile);
  } catch (err: any) {
    return { ok: false, message: err?.message || String(err) };
  }

  const res = unstage
    ? execGitSync(repoRoot, ['reset', 'HEAD', '--', safeRel])
    : execGitSync(repoRoot, ['add', '--', safeRel]);

  if (!res.ok) return { ok: false, message: `${unstage ? '取消暂存' : '暂存'}失败：${res.stderr.trim()}` };
  return { ok: true, message: `${unstage ? '已取消暂存' : '已暂存'} ${safeRel}` };
}

export function formatReviewCommentForAgent(comment: {
  file: string;
  line?: number;
  note: string;
  diffExcerpt?: string;
}): string {
  const loc = comment.line ? `${comment.file}:${comment.line}` : comment.file;
  return [
    `【🔍 代码审查批注返工】`,
    `目标位置：\`${loc}\``,
    `审查意见：${comment.note.trim()}`,
    comment.diffExcerpt ? `\n相关变更片段：\n\`\`\`diff\n${comment.diffExcerpt.slice(0, 1200)}\n\`\`\`` : '',
    `\n请使用 read_file 和 apply_patch 精准修复上述审查意见，并在修改后运行 verify_project 复验。`
  ].filter(Boolean).join('\n');
}
