import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FileVersionGuard } from '../../shared/fileReview';
import { captureFileVersion, matchesFileVersion, restoreExisting } from '../store/fileVersionGuard';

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
  head?: string;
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
  revision?: string;
  target?: {
    repoRoot: string;
    branch: string;
    head: string;
    scope: GitDiffScope;
    staged: boolean;
    unstaged: boolean;
    status: GitChangedFileEntry['status'];
  };
  readOnlyReason?: string;
  error?: string;
}

const maxBytes = 8 * 1024 * 1024;
const maxPreview = 24_000;
const stale = '审阅后分支、暂存区或文件已变化。请刷新差异后重新确认。';
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];
const message = (err: unknown) => (err instanceof Error ? err.message : '无法核验 Git 状态。');

function gitBytes(cwd: string, args: string[], input?: Buffer): Buffer {
  try {
    return execFileSync(
      'git',
      ['--literal-pathspecs', '--no-optional-locks', '-c', 'core.quotePath=false', ...args],
      {
        cwd,
        input,
        timeout: 10000,
        maxBuffer: maxBytes,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      }
    );
  } catch (error: unknown) {
    const detail =
      error && typeof error === 'object' && 'stderr' in error && Buffer.isBuffer(error.stderr)
        ? error.stderr.toString('utf8').trim().slice(0, 360)
        : '';
    throw new Error(detail || 'Git 操作未完成，可能超时或结果过大，请刷新后重试。');
  }
}

function git(cwd: string, args: string[], input?: Buffer): string {
  return utf8.decode(gitBytes(cwd, args, input));
}

function repoRoot(cwd: string): string {
  if (!cwd || !path.isAbsolute(cwd)) throw new Error('请选择工作目录。');
  const root = git(cwd, ['rev-parse', '--show-toplevel']).replace(/\r?\n$/, '');
  if (!path.isAbsolute(root)) throw new Error('当前工作区不是 Git 仓库。');
  return fs.realpathSync.native(root);
}

// Git outputs repo-relative names separated by '/', including on Windows. Do
// not trim, unquote or expand a valid name into a pathspec or another file.
function filePath(root: string, name: string): string {
  if (
    typeof name !== 'string' ||
    !name ||
    path.isAbsolute(name) ||
    /[\\\0\r\n]/.test(name) ||
    name.split('/').some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git') ||
    (process.platform === 'win32' && name.split('/').some((part) => /:|[. ]$/.test(part)))
  )
    throw new Error('无效或不支持的仓库文件路径。');
  let current = root;
  for (const part of name.split('/')) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw new Error('无法安全操作链接文件或目录。');
  }
  const stat = fs.lstatSync(current, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('仅支持无链接的普通文件。');
  return current;
}

interface StatusEntry {
  name: string;
  x: string;
  y: string;
  headMode?: string;
  indexMode?: string;
  workMode?: string;
  headId?: string;
  indexId?: string;
  unsupported?: boolean;
}

function status(root: string, file?: string) {
  const lines = git(root, [
    'status',
    '--porcelain=v2',
    '--branch',
    '-z',
    '--no-renames',
    '--untracked-files=all',
    ...(file ? ['--', file] : [])
  ]).split('\0');
  const entries = new Map<string, StatusEntry>();
  let head = '',
    branch = '';
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('# branch.oid ')) {
      head = line.slice('# branch.oid '.length);
      continue;
    }
    if (line.startsWith('# branch.head ')) {
      branch = line.slice('# branch.head '.length);
      continue;
    }
    if (line.startsWith('# ')) continue;
    if (line.startsWith('? ')) {
      const name = line.slice(2);
      const old = entries.get(name);
      entries.set(name, old ? { ...old, y: '?', unsupported: true } : { name, x: '.', y: '?' });
      continue;
    }
    // A conflicted index has three owners. List it, but never resolve it implicitly.
    if (line.startsWith('u ')) {
      const name = line.split(' ').slice(10).join(' ');
      entries.set(name, { name, x: 'U', y: 'U', unsupported: true });
      continue;
    }
    const parts = /^1 (..) (\S+) (\d+) (\d+) (\d+) ([a-f0-9]+) ([a-f0-9]+) ([\s\S]+)$/.exec(line);
    if (!parts) throw new Error('无法完整读取 Git 状态。');
    const [, xy, sub, headMode, indexMode, workMode, headId, indexId, name] = parts;
    entries.set(name, {
      name,
      x: xy[0],
      y: xy[1],
      headMode,
      indexMode,
      workMode,
      headId,
      indexId,
      unsupported:
        sub !== 'N...' ||
        !/^[.MAD]{2}$/.test(xy) ||
        [headMode, indexMode, workMode].some((mode) => !['000000', '100644', '100755'].includes(mode))
    });
  }
  if (!head || !branch) throw new Error('无法验证 Git 分支。');
  return { head, branch, entries };
}

function counts(root: string, refArgs: string[]) {
  const result = new Map<string, { additions: number; deletions: number }>();
  for (const row of git(root, [...diffArgs, '--numstat', '-z', ...refArgs, '--']).split('\0')) {
    if (!row) continue;
    const [added, deleted, ...parts] = row.split('\t');
    result.set(parts.join('\t'), { additions: Number(added) || 0, deletions: Number(deleted) || 0 });
  }
  return result;
}

function fileStatus(code: string): GitChangedFileEntry['status'] {
  return code === 'A' || code === 'D' || code === '?' ? code : 'M';
}

function baseCommit(root: string, ref = 'main') {
  const id = git(root, [
    'rev-parse',
    '--verify',
    '--end-of-options',
    (ref.trim() || 'main') + '^{commit}'
  ]).trim();
  if (!/^[a-f0-9]{40,64}$/.test(id)) throw new Error('无法核对 Git 基线。');
  return id;
}

function diffRefs(scope: GitDiffScope, head: string) {
  if (scope === 'staged' || (scope === 'all' && head === '(initial)')) return ['--cached'];
  return scope === 'unstaged' ? [] : [head];
}

function textContent(bytes: Buffer) {
  if (bytes.includes(0)) throw new Error('二进制文件不支持文本预览。');
  return utf8.decode(bytes);
}

function lineCount(text: string) {
  let count = 0;
  for (const ch of text) if (ch === '\n') count++;
  return text && !text.endsWith('\n') ? count + 1 : count;
}

function newFileCount(root: string, name: string) {
  try {
    const file = filePath(root, name);
    const chunks: Buffer[] = [];
    captureFileVersion(file, { realPath: file, maxBytes: 512 * 1024, chunks });
    return lineCount(textContent(Buffer.concat(chunks)));
  } catch {
    return 0;
  }
}

export function getWorkspaceGitChanges(
  cwd: string,
  scope: GitDiffScope = 'all',
  baseRef?: string
): WorkspaceGitSnapshot {
  let root: string | undefined;
  try {
    root = repoRoot(cwd);
    const { head, branch, entries } = status(root);
    const files: GitChangedFileEntry[] = [];
    if (scope === 'base') {
      const ref = baseCommit(root, baseRef);
      const stats = counts(root, [ref]);
      const names = git(root, [...diffArgs, '--name-status', '-z', ref, '--']).split('\0');
      for (let i = 0; i < names.length - 1; i += 2) {
        const file = names[i + 1];
        files.push({
          path: file,
          status: fileStatus(names[i]),
          staged: true,
          unstaged: false,
          ...(stats.get(file) ?? { additions: 0, deletions: 0 })
        });
      }
    } else {
      const stats = counts(root, diffRefs(scope, head));
      for (const { name, x, y } of entries.values()) {
        const staged = x !== '.',
          unstaged = y !== '.';
        if ((scope === 'staged' && !staged) || (scope === 'unstaged' && !unstaged)) continue;
        const code = scope === 'unstaged' || !staged ? y : x;
        const delta =
          code === '?'
            ? { additions: newFileCount(root, name), deletions: 0 }
            : (stats.get(name) ?? { additions: 0, deletions: 0 });
        files.push({ path: name, status: fileStatus(code), staged, unstaged, ...delta });
      }
    }
    return {
      ok: true,
      isGitRepo: true,
      repoRoot: root,
      branch,
      head,
      scope,
      files,
      totalAdditions: files.reduce((s, f) => s + f.additions, 0),
      totalDeletions: files.reduce((s, f) => s + f.deletions, 0)
    };
  } catch (err) {
    return {
      ok: false,
      isGitRepo: !!root,
      repoRoot: root,
      scope,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      error: message(err)
    };
  }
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
    if (line.startsWith('+')) {
      current.lines.push({ type: 'add', newLine: newLine++, text: line.slice(1) });
    } else if (line.startsWith('-')) {
      current.lines.push({ type: 'del', oldLine: oldLine++, text: line.slice(1) });
    } else if (line.startsWith(' ')) {
      current.lines.push({ type: 'ctx', oldLine: oldLine++, newLine: newLine++, text: line.slice(1) });
    }
  }
  return hunks;
}

function reviewState(root: string, name: string, scope: GitDiffScope, baseRef?: string) {
  if (!['all', 'unstaged', 'staged', 'base'].includes(scope)) throw new Error('无效的差异范围。');
  const file = filePath(root, name);
  const { head, branch, entries } = status(root, name);
  const entry = entries.get(name);
  if (entries.size && (!entry || entries.size !== 1)) throw new Error('未找到唯一对应的 Git 文件，请刷新。');
  const base = scope === 'base' ? baseCommit(root, baseRef) : head;
  const chunks: Buffer[] = [];
  const version = captureFileVersion(file, { realPath: file, maxBytes, chunks });
  if (version.realPath !== file) throw new Error('文件路径已变化。');
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  const directory = fs.statSync(root, { bigint: true });
  const binding = JSON.stringify([
    root,
    String(directory.dev),
    String(directory.ino),
    String(directory.birthtimeNs),
    name,
    branch,
    head,
    base,
    scope,
    entry,
    version,
    stat?.mode.toString(),
    stat?.ctimeNs.toString()
  ]);
  const revision = createHash('sha256').update(binding).digest('hex');
  return {
    root,
    file,
    name,
    branch,
    head,
    base,
    scope,
    revision,
    entry,
    version,
    mode: Number(stat?.mode ?? 0n),
    bytes: Buffer.concat(chunks)
  };
}

type ReviewState = ReturnType<typeof reviewState>;

function canWrite(state: ReviewState) {
  const { entry, scope } = state;
  if (scope === 'base') return '对比基线只供查看。';
  if (!entry) return '没有待处理的改动。';
  if (entry.unsupported) return '该文件存在冲突或特殊状态，请在 Git 中核对。';
  if ((scope === 'staged' && entry.x === '.') || (scope === 'unstaged' && entry.y === '.'))
    return '所选范围没有改动，请刷新。';
  if (scope === 'all' && entry.x !== '.' && entry.y !== '.')
    return '文件同时有暂存和未暂存改动，请切换到对应范围后单独操作。';
  if (
    scope !== 'staged' &&
    entry.indexMode &&
    entry.indexMode !== '000000' &&
    entry.workMode !== '000000' &&
    entry.indexMode !== entry.workMode
  )
    return '文件的可执行权限已变化，请在 Git 中核对权限。';
  return undefined;
}

function inspect(root: string, name: string, scope: GitDiffScope, baseRef?: string) {
  const state = reviewState(root, name, scope, baseRef);
  let diff: string;
  if (scope !== 'staged' && scope !== 'base' && state.entry?.y === '?') {
    const text = textContent(state.bytes);
    const lines = text
      ? text
          .slice(0, maxPreview + 1)
          .replace(/\r?\n$/, '')
          .split(/\r?\n/)
      : [];
    diff = [
      '--- /dev/null',
      '+++ b/' + name,
      '@@ -0,0 +1,' + lineCount(text) + ' @@',
      ...lines.map((line) => '+' + line)
    ].join('\n');
  } else {
    diff = git(root, [...diffArgs, ...diffRefs(scope, state.base), '--', name]);
  }
  if (reviewState(root, name, scope, baseRef).revision !== state.revision) throw new Error(stale);
  const truncated = diff.length > maxPreview;
  const clipped = diff.slice(0, maxPreview);
  const hunks = parseUnifiedDiffHunks(clipped);
  const readOnlyReason =
    canWrite(state) ??
    (truncated
      ? '预览已截断，请在 Git 中核对完整内容。'
      : !hunks.length
        ? '没有可完整核验的文本改动，请在 Git 中处理。'
        : undefined);
  const preview: GitFileDiffResult = {
    ok: true,
    file: name,
    diff: clipped,
    hunks,
    truncated,
    readOnlyReason,
    target: state.entry && {
      repoRoot: root,
      branch: state.branch,
      head: state.head,
      scope,
      staged: state.entry.x !== '.',
      unstaged: state.entry.y !== '.',
      status: fileStatus(scope === 'unstaged' || state.entry.x === '.' ? state.entry.y : state.entry.x)
    },
    revision: readOnlyReason
      ? undefined
      : createHash('sha256').update(state.revision).update(diff).digest('hex')
  };
  return { preview, state };
}

export function getFileGitDiff(
  cwd: string,
  relFile: string,
  scope: GitDiffScope = 'all',
  baseRef?: string
): GitFileDiffResult {
  try {
    return inspect(repoRoot(cwd), relFile, scope, baseRef).preview;
  } catch (err) {
    return { ok: false, file: relFile, diff: '', hunks: [], error: message(err) };
  }
}

function reviewed(cwd: string, file: string, scope: GitDiffScope, revision: string) {
  if (typeof revision !== 'string' || !revision || scope === 'base')
    throw new Error('请先查看要操作的文件差异。');
  const { state, preview } = inspect(repoRoot(cwd), file, scope);
  if (revision !== preview.revision || !state.entry) throw new Error(stale);
  return { ...state, entry: state.entry };
}

function ensureCurrent(state: ReviewState) {
  if (reviewState(state.root, state.name, state.scope).revision !== state.revision) throw new Error(stale);
}

interface FileActionResult {
  ok: boolean;
  message: string;
  backupPath?: string;
}

/** Write exactly one index entry from the reviewed bytes. In particular a file
 * replaced by a directory cannot make Git recursively stage unrelated work. */
export function stageWorkspaceFile(
  cwd: string,
  relFile: string,
  unstage: boolean,
  scope: GitDiffScope,
  revision: string
): FileActionResult {
  try {
    const state = reviewed(cwd, relFile, scope, revision);
    const { root, name, entry } = state;
    if (
      typeof unstage !== 'boolean' ||
      (unstage ? scope === 'unstaged' || entry.x === '.' : scope === 'staged' || entry.y === '.')
    )
      throw new Error('暂存状态与审阅范围不符，请刷新。');
    let id = entry.headId;
    let mode = entry.headMode;
    if (!unstage) {
      if (state.version.exists) {
        id = git(root, ['hash-object', '-w', '--path=' + name, '--stdin'], state.bytes).trim();
        mode = entry.workMode || (state.mode & 0o100 && process.platform !== 'win32' ? '100755' : '100644');
      } else {
        mode = '000000';
      }
    }
    if (mode === '000000') id = '0'.repeat(entry.indexId?.length ?? state.head.length);
    if (!id || !/^[a-f0-9]{40,64}$/.test(id) || !mode || !['000000', '100644', '100755'].includes(mode))
      throw new Error('无法核对文件的暂存状态。');
    // update-index --index-info implicitly removes conflicting ancestors or
    // descendants when inserting a path. Never stage a file/directory swap as
    // a side effect of reviewing only one of those paths.
    if (mode !== '000000' && (!entry.indexMode || entry.indexMode === '000000')) {
      const files = git(root, ['ls-files', '-z', '--', name.split('/')[0]]).split('\0');
      if (
        files.some(
          (file) => file && (file === name || file.startsWith(name + '/') || name.startsWith(file + '/'))
        )
      ) {
        throw new Error('路径与暂存区的其他文件冲突，请在 Git 中核对目录变更。');
      }
    }
    ensureCurrent(state);
    git(root, ['update-index', '-z', '--index-info'], Buffer.from(mode + ' ' + id + '\t' + name + '\0'));
    const actual = git(root, ['ls-files', '--stage', '-z', '--', name]);
    const expected = mode === '000000' ? '' : mode + ' ' + id + ' 0\t' + name + '\0';
    if (actual !== expected) throw new Error('更新后暂存状态已变化，请重新核对。');
    return { ok: true, message: (unstage ? '已取消暂存 ' : '已暂存 ') + name };
  } catch (err) {
    return { ok: false, message: message(err) };
  }
}

function backupLocation(directory: string, state: ReviewState) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new Error('缺少可恢复的备份目录。');
  const outsideRepository = (dir: string) => {
    const relative = path.relative(state.root, dir);
    if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
      throw new Error('备份必须存放在仓库之外。');
  };
  const existing = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory()) throw new Error('备份路径必须是普通目录。');
  outsideRepository(existing ? fs.realpathSync.native(directory) : captureFileVersion(directory).realPath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const root = fs.realpathSync.native(directory);
  outsideRepository(root);
  return fs.mkdtempSync(path.join(root, 'git-revert-'));
}

function saveBytes(file: string, bytes: Buffer) {
  fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600, flush: true });
  const version = captureFileVersion(file);
  if (version.digest !== createHash('sha256').update(bytes).digest('hex'))
    throw new Error('备份内容核验失败，未还原文件。');
  return version;
}

/** Discard only the selected worktree edit, leaving the user's index untouched. */
export function revertWorkspaceFile(
  cwd: string,
  relFile: string,
  scope: GitDiffScope,
  revision: string,
  backupDir: string
): FileActionResult {
  let backupPath: string | undefined;
  try {
    const state = reviewed(cwd, relFile, scope, revision);
    const { root, name, file, entry, version } = state;
    if (scope === 'staged' || entry.y === '.') throw new Error('请先取消暂存，再审阅未暂存改动。');
    const untracked = entry.y === '?';
    let content: Buffer | undefined;
    if (!untracked) {
      if (!entry.indexId || !entry.indexMode || !['100644', '100755'].includes(entry.indexMode))
        throw new Error('找不到可还原的暂存版本。');
      content = gitBytes(root, ['cat-file', '--filters', '--path=' + name, entry.indexId]);
    }
    let original: FileVersionGuard | undefined;
    let replacement: { path: string; version: FileVersionGuard } | undefined;
    if (version.exists) {
      const backup = backupLocation(backupDir, state);
      const saved = path.join(backup, path.basename(name));
      original = saveBytes(saved, state.bytes);
      backupPath = saved;
      if (content) {
        const target = path.join(backup, '.replacement-' + Date.now());
        replacement = { path: target, version: saveBytes(target, content) };
      }
    }
    try {
      ensureCurrent(state);
      if (untracked) {
        if (!version.exists || !matchesFileVersion(file, version)) throw new Error(stale);
        fs.unlinkSync(file);
      } else if (content) {
        if (version.exists && replacement)
          restoreExisting(replacement.path, file, version, replacement.version);
        else {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          if (filePath(root, name) !== file) throw new Error(stale);
          fs.writeFileSync(file, content, { flag: 'wx', mode: entry.indexMode === '100755' ? 0o755 : 0o644 });
        }
      }
    } finally {
      if (replacement) fs.rmSync(replacement.path, { force: true });
    }
    const after = captureFileVersion(file);
    if (
      (untracked && after.exists) ||
      (content && after.digest !== createHash('sha256').update(content).digest('hex')) ||
      (backupPath && original && !matchesFileVersion(backupPath, original))
    )
      throw new Error('未能核对还原结果，请重新检查文件。');
    const result = untracked ? '已移除未跟踪文件 ' : '已还原到暂存区版本 ';
    return {
      ok: true,
      message: result + name + (backupPath ? '。原文件备份在 ' + backupPath : ''),
      backupPath
    };
  } catch (err) {
    return {
      ok: false,
      message: message(err) + (backupPath ? ' 原文件备份在 ' + backupPath : ''),
      backupPath
    };
  }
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
  ]
    .filter(Boolean)
    .join('\n');
}
