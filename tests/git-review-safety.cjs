const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const { buildSync } = require('esbuild');

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-git-review-'));
after(() => fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 3 }));
const bundle = path.join(sandbox, 'review.cjs');
buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/agent/gitDiffWorkbench.ts')],
  platform: 'node',
  bundle: true,
  outfile: bundle
});
const { getWorkspaceGitChanges, getFileGitDiff, stageWorkspaceFile, revertWorkspaceFile } = require(bundle);

function fixture() {
  const root = fs.mkdtempSync(path.join(sandbox, 'repo-'));
  const backups = path.join(sandbox, 'backups');
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const abs = (file) => path.join(root, file);
  const write = (file, text) => fs.writeFileSync(abs(file), text);
  const read = (file) => fs.readFileSync(abs(file), 'utf8');
  const list = (scope) => getWorkspaceGitChanges(root, scope);
  const inspect = (file, scope = 'all') => getFileGitDiff(root, file, scope);
  const revision = (file, scope = 'all') => {
    const preview = inspect(file, scope);
    assert.ok(preview.revision, preview.readOnlyReason || preview.error || file);
    return preview.revision;
  };
  const discard = (file, scope, rev, dir = backups) => revertWorkspaceFile(root, file, scope, rev, dir);
  const stage = (file, scope, rev, undo = false) => stageWorkspaceFile(root, file, undo, scope, rev);
  const commit = () => {
    git('add', '-A');
    git('commit', '-qm', 'base');
  };
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'core.quotePath', 'true');
  git('config', 'core.autocrlf', 'false');
  git('config', 'commit.gpgSign', 'false');
  return { root, git, abs, write, read, list, inspect, revision, discard, stage, commit };
}

test('restoring an unstaged edit preserves the reviewed index, verifies the backup and rejects a repeated click', () => {
  const { write, commit, git, read, list, inspect, revision, stage, discard } = fixture();
  const file = '项目 一.txt';
  write(file, 'base\n');
  commit();
  write(file, 'previously staged\n');
  git('add', file);
  write(file, 'later edit\n');
  const [entry] = list('unstaged').files;
  assert.deepEqual(entry, {
    path: file,
    status: 'M',
    staged: true,
    unstaged: true,
    additions: 1,
    deletions: 1
  });
  assert.equal(list('all').totalAdditions, 1);
  assert.equal(inspect(file).revision, undefined);
  assert.match(inspect(file, 'staged').diff, /\+previously staged/);
  assert.match(inspect(file, 'unstaged').diff, /-previously staged/);
  const index = revision(file, 'staged');
  const pending = revision(file, 'unstaged');
  assert.equal(stage(file, 'staged', index).ok, false);
  assert.equal(discard(file, 'staged', index).ok, false);
  assert.equal(discard(file, 'unstaged', index).ok, false);
  const result = discard(file, 'unstaged', pending);
  assert.equal(result.ok, true, result.message);
  assert.equal(read(file), 'previously staged\n');
  assert.equal(git('show', ':' + file), 'previously staged\n');
  assert.equal(fs.readFileSync(result.backupPath, 'utf8'), 'later edit\n');
  assert.equal(discard(file, 'unstaged', pending).ok, false);
  assert.equal(list('unstaged').files.length, 0);
});

test('literal Git paths, Chinese characters and diff markers survive staging, unstage and restore', () => {
  const { git, read, write, commit, list, inspect, stage, revision, discard } = fixture();
  const file = '[ab]中文.ts',
    sibling = 'a中文.ts';
  for (const name of [file, sibling]) write(name, '--before\n');
  commit();
  for (const name of [file, sibling]) write(name, '++after\n');
  const preview = inspect(file);
  assert.ok(preview.diff.includes(file));
  assert.deepEqual(
    preview.hunks[0].lines.map((line) => line.text),
    ['--before', '++after']
  );
  assert.equal(stage(file, 'all', preview.revision).ok, true);
  assert.deepEqual(
    list('staged').files.map((row) => row.path),
    [file]
  );
  assert.equal(stage(file, 'staged', revision(file, 'staged'), true).ok, true);
  assert.equal(git('diff', '--cached', '--name-only'), '');
  assert.equal(discard(file, 'all', revision(file)).ok, true);
  assert.equal(read(file), '--before\n');
  assert.equal(read(sibling), '++after\n');
});

test('revokes the preview when user edits, file identity, index, branch, HEAD or repository changes', () => {
  const { root, git, write, commit, abs, read, stage, revision, discard } = fixture();
  const file = 'source.txt';
  write(file, 'before');
  commit();
  write(file, 'preview');
  assert.equal(revertWorkspaceFile(root, file).ok, false);
  assert.equal(stageWorkspaceFile(root, file, false).ok, false);
  const first = revision(file);
  const other = fixture();
  other.write(file, 'before');
  other.commit();
  other.write(file, 'preview');
  assert.equal(other.discard(file, 'all', first).ok, false);
  write(file, 'user');
  assert.equal(stage(file, 'all', first).ok, false);
  assert.equal(discard(file, 'all', first).ok, false);
  assert.equal(read(file), 'user');
  const replaced = revision(file);
  fs.renameSync(abs(file), abs('moved'));
  write(file, 'user');
  assert.equal(discard(file, 'all', replaced).ok, false);
  const beforeHead = revision(file);
  git('commit', '--allow-empty', '-qm', 'new head');
  assert.equal(discard(file, 'all', beforeHead).ok, false);
  const beforeBranch = revision(file);
  git('switch', '-qc', 'other');
  assert.equal(discard(file, 'all', beforeBranch).ok, false);
  const beforeIndex = revision(file, 'unstaged');
  git('add', file);
  assert.equal(discard(file, 'unstaged', beforeIndex).ok, false);
  assert.equal(read(file), 'user');
});

test('new files are backed up, never deleted on stale review, directory replacement or failed backup', () => {
  const { abs, read, write, revision, discard, stage, list, inspect } = fixture();
  const file = '未跟踪.txt';
  write(file, 'one line\n');
  assert.equal(list('all').files[0].additions, 1);
  const first = revision(file);
  write(file, 'new content');
  assert.equal(discard(file, 'all', first).ok, false);
  assert.equal(read(file), 'new content');
  const second = revision(file);
  fs.renameSync(abs(file), abs('moved'));
  fs.mkdirSync(abs(file));
  write(file + '/unrelated.txt', 'unrelated');
  assert.equal(discard(file, 'all', second).ok, false);
  assert.equal(stage(file, 'all', second).ok, false);
  assert.equal(inspect(file).ok, false);
  assert.equal(read(file + '/unrelated.txt'), 'unrelated');
  const next = revision('moved');
  assert.equal(discard('moved', 'all', next, abs('moved')).ok, false);
  assert.equal(read('moved'), 'new content');
  assert.equal(discard('moved', 'all', next, abs('unsafe-backup')).ok, false);
  assert.equal(fs.existsSync(abs('unsafe-backup')), false);
  const result = discard('moved', 'all', next);
  assert.equal(result.ok, true, result.message);
  assert.equal(fs.readFileSync(result.backupPath, 'utf8'), 'new content');
  assert.equal(fs.existsSync(abs('moved')), false);
});

test('unborn HEAD and staged deletion can be unstaged without writing the worktree', () => {
  const { abs, read, write, commit, list, revision, stage, discard } = fixture();
  const file = 'new.txt';
  write(file, 'data');
  assert.equal(stage(file, 'all', revision(file)).ok, true);
  assert.equal(stage(file, 'staged', revision(file, 'staged'), true).ok, true);
  assert.equal(read(file), 'data');
  assert.equal(list('all').files[0].status, '?');
  commit();
  fs.unlinkSync(abs(file));
  assert.equal(stage(file, 'all', revision(file)).ok, true);
  assert.equal(stage(file, 'all', revision(file), true).ok, true);
  assert.equal(fs.existsSync(abs(file)), false);
  assert.equal(discard(file, 'all', revision(file)).ok, true);
  assert.equal(read(file), 'data');
});

test('no preview permission for truncated, binary, out-of-repo, linked or special files', () => {
  const { abs, write, inspect } = fixture();
  write('large.txt', 'z'.repeat(25000));
  write('binary.txt', Buffer.from([0, 1, 2]));
  assert.equal(inspect('large.txt').truncated, true);
  fs.linkSync(abs('large.txt'), abs('hard.txt'));
  for (const name of ['hard.txt', 'binary.txt', '../elsewhere', '.git/config', './large.txt'])
    assert.equal(inspect(name).revision, undefined);
});

test('replacing a parent with a link cannot redirect any Git operation', () => {
  const { abs, write, inspect, discard, revision, stage } = fixture();
  const other = fixture();
  fs.mkdirSync(abs('folder'));
  write('folder/child.txt', 'value');
  other.write('child.txt', 'private');
  const token = revision('folder/child.txt');
  fs.renameSync(abs('folder'), abs('original'));
  fs.symlinkSync(other.root, abs('folder'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(inspect('folder/child.txt').ok, false);
  assert.equal(discard('folder/child.txt', 'all', token).ok, false);
  assert.equal(stage('folder/child.txt', 'all', token).ok, false);
  assert.equal(other.read('child.txt'), 'private');
});

test('staging a child never removes a staged file at its parent path', () => {
  const { abs, write, read, commit, git, revision, stage } = fixture();
  write('parent', 'base');
  commit();
  write('parent', 'staged');
  git('add', 'parent');
  fs.unlinkSync(abs('parent'));
  fs.mkdirSync(abs('parent'));
  write('parent/child.txt', 'draft');
  const item = 'parent/child.txt';
  const index = git('ls-files', '--stage');
  assert.equal(stage(item, 'all', revision(item)).ok, false);
  assert.equal(git('ls-files', '--stage'), index);
  assert.equal(git('show', ':parent'), 'staged');
  assert.equal(read(item), 'draft');
});
