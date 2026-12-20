import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { captureFileVersion } from '../../store/fileVersionGuard';

const refs = 'refs/petpilot/checkpoints/';
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z'];
const changed = '仓库、分支、提交或检查点已变化，请重新核对。';

function gitBytes(root: string, args: string[], input?: string) {
  return execFileSync('git', ['--literal-pathspecs', '--no-optional-locks', ...args], {
    cwd: root,
    timeout: 15000,
    maxBuffer: 16 * 1024 * 1024,
    input,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });
}

function git(root: string, args: string[], input?: string) {
  return utf8.decode(gitBytes(root, args, input));
}

function current(root: string) {
  const [head, branch] = git(root, ['rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD'])
    .trimEnd()
    .split(/\r?\n/);
  if (!head || !branch) throw new Error('无法核对分支与提交。');
  return { head, branch };
}

// Preserve the existing checkpoint ref format and stash object. The suffix
// prevents reusing a ref in another checkout, even at the same commit.
function binding(root: string, sha: string, context: ReturnType<typeof current>) {
  return createHash('sha256')
    .update(JSON.stringify([fs.realpathSync.native(root), context, sha]))
    .digest('hex')
    .slice(0, 32);
}

function checkedRef(root: string, id: string, expectedSha?: string) {
  const sha = git(root, ['rev-parse', '--verify', '--end-of-options', refs + id + '^{commit}']).trim();
  const context = current(root);
  if ((expectedSha !== undefined && sha !== expectedSha) || !id.endsWith('_' + binding(root, sha, context))) {
    throw new Error(changed + '旧版检查点缺少分支记录时，请在 Git 中手动检查。');
  }
  return { sha, head: context.head };
}

export function saveGitCheckpoint(root: string, label = 'snapshot') {
  const context = current(root);
  const stash = git(root, ['stash', 'create', label.trim() || 'petpilot-checkpoint']).trim();
  const sha = stash || context.head;
  const safe = label.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 28);
  const checkpointId = ['cp', Date.now(), randomUUID().slice(0, 8), safe, binding(root, sha, context)].join(
    '_'
  );
  const refName = refs + checkpointId;
  git(root, ['update-ref', refName, sha, '']);
  checkedRef(root, checkpointId, sha);
  return { checkpointId, sha, refName, hadDirtyChanges: Boolean(stash) };
}

function verifyBackup(root: string, name: string, sha: string) {
  let file = root;
  for (const part of name.split('/')) {
    if (
      !part ||
      /[\\\0]/.test(part) ||
      ['.', '..', '.git'].includes(part.toLowerCase()) ||
      (process.platform === 'win32' && /:|[. ]$/.test(part))
    )
      throw new Error('无法安全处理文件路径。');
    file = path.join(file, part);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw new Error('路径包含链接，已停止恢复。');
  }
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (
    stat &&
    (!stat.isFile() || stat.nlink !== 1 || path.relative(file, fs.realpathSync.native(file)) !== '')
  )
    throw new Error('文件已被替换为目录、链接或其他特殊文件，已停止恢复。');
  if (stat) {
    // A clean filter or newline conversion may hide loss of user content from git diff.
    const bytes = gitBytes(root, ['cat-file', '--filters', sha + ':' + name]);
    if (captureFileVersion(file).digest !== createHash('sha256').update(bytes).digest('hex'))
      throw new Error('Git 备份不能完整还原工作区文件，请先另存。');
  }
}

function verifyTree(root: string, sha: string, index: string) {
  if (git(root, ['write-tree']).trim() !== index || git(root, [...diff, sha, '--'])) {
    throw new Error('暂存区或工作区与预期不符，请核对文件。');
  }
}

export function restoreGitCheckpoint(root: string, checkpointId: string, expectedSha?: string) {
  const { sha, head } = checkedRef(root, checkpointId, expectedSha);
  const index = git(root, ['write-tree']).trim();
  // The second parent of a stash is the saved index. A clean snapshot
  // references HEAD directly. Never turn a now-untracked file into a target.
  const previousIndex = sha === head ? head : sha + '^2';
  if (git(root, [...diff, '--diff-filter=ADT', previousIndex, index, '--'])) {
    throw new Error('暂存区的跟踪路径或文件类型已变化，无法安全恢复。');
  }
  if (git(root, [...diff, '--diff-filter=AT', index, sha, '--']))
    throw new Error('检查点包含当前未跟踪的文件或链接，已停止恢复。');
  // skip-worktree and assume-unchanged can hide edits from both stash and diff.
  const tracked = new Set<string>();
  for (const line of git(root, ['ls-files', '--stage', '-v', '-z']).split('\0')) {
    if (!line) continue;
    if (!line.startsWith('H ')) throw new Error('存在 Git 跳过核验的文件，无法安全恢复。');
    const match = /^H 100(?:644|755) [a-f0-9]+ 0\t([\s\S]+)$/.exec(line);
    if (match) tracked.add(match[1]);
  }
  const backup = saveGitCheckpoint(root, 'before_restore');
  const paths = git(root, [...diff, sha, backup.sha, '--']);
  for (const name of paths.split('\0').filter(Boolean)) {
    if (!tracked.has(name)) throw new Error('只允许恢复普通的已跟踪文件。');
    verifyBackup(root, name, backup.sha);
  }
  checkedRef(root, checkpointId, sha);
  checkedRef(root, backup.checkpointId, backup.sha);
  verifyTree(root, backup.sha, index);
  const data = { checkpointId, sha, backupId: backup.checkpointId };
  try {
    if (paths) {
      git(
        root,
        ['restore', '--worktree', '--source=' + sha, '--pathspec-from-file=-', '--pathspec-file-nul'],
        paths
      );
    }
    verifyTree(root, sha, index);
    checkedRef(root, checkpointId, sha);
    return {
      ok: true,
      text: '已恢复已跟踪文件，保留暂存区和未跟踪文件。恢复前备份：' + backup.checkpointId,
      data
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : '无法核对恢复结果。';
    return { ok: false, text: '未完成恢复：' + reason + ' 恢复前备份：' + backup.checkpointId, data };
  }
}
