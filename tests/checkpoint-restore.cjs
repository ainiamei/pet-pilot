const assert = require('node:assert/strict');
const child = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-restore-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
const bundle = path.join(scratch, 'git.cjs');
buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/agent/tools/gitOpsTool.ts')],
  platform: 'node',
  bundle: true,
  outfile: bundle
});
const { executeGitOpsTool } = require(bundle);

function fixture(name = 'a.txt') {
  const root = fs.mkdtempSync(path.join(scratch, 'repo-'));
  const git = (...args) =>
    child.execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const abs = (file = name) => path.join(root, file);
  const read = (file) => fs.readFileSync(abs(file), 'utf8');
  const write = (text, file) => fs.writeFileSync(abs(file), text);
  const save = () => {
    const result = executeGitOpsTool({ action: 'checkpoint_save', label: '变更前' }, root);
    assert.equal(result.ok, true, result.text);
    return result.data;
  };
  const restore = ({ checkpointId, sha }) =>
    executeGitOpsTool({ action: 'checkpoint_restore', checkpointId, expectedSha: sha }, root);
  git('init', '--template=', '-qb', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  fs.mkdirSync(path.dirname(abs()), { recursive: true });
  write('head\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  return { root, git, read, write, abs, save, restore };
}

test('restore keeps the current index and all untracked files, and its backup restores the exact prior worktree', () => {
  const name = '例子/[ab] 文稿.txt';
  const { git, read, write, save, restore } = fixture(name);
  write('existing', '例子/a 文稿.txt');
  write('index\n');
  git('add', '-u');
  write('snapshot\n');
  const target = save();
  assert.equal(git('show', ':' + name), 'index\n');
  write('new index\n');
  git('add', '-u');
  write('working draft\n');
  write('later', '例子/b 文稿.txt');
  const index = git('ls-files', '--stage', '-z');
  const result = restore(target);
  assert.equal(result.ok, true, result.text);
  assert.equal(read(), 'snapshot\n');
  assert.equal(git('ls-files', '--stage', '-z'), index);
  assert.equal(read('例子/a 文稿.txt'), 'existing');
  assert.equal(read('例子/b 文稿.txt'), 'later');
  assert.match(result.data.backupId, /^cp_/);
  const undo = restore({ checkpointId: result.data.backupId });
  assert.equal(undo.ok, true, undo.text);
  assert.equal(read(), 'working draft\n');
  assert.equal(git('ls-files', '--stage', '-z'), index);
});

test('a tracked deletion is restored without staging, and can be undone', () => {
  const { git, abs, read, save, restore } = fixture();
  const target = save();
  fs.unlinkSync(abs());
  const result = restore(target);
  assert.equal(result.ok, true, result.text);
  assert.equal(read(), 'head\n');
  assert.equal(git('diff', '--cached', '--name-only'), '');
  const undo = restore({ checkpointId: result.data.backupId });
  assert.equal(undo.ok, true, undo.text);
  assert.equal(fs.existsSync(abs()), false);
  assert.equal(git('show', ':a.txt'), 'head\n');
});

test('refuses to overwrite a now-untracked file with the same name, even when ignored', () => {
  const { git, write, save, restore, read } = fixture();
  const target = save();
  git('rm', '--cached', 'a.txt');
  write('a.txt\n', '.gitignore');
  write('private');
  assert.equal(restore(target).ok, false);
  assert.equal(read(), 'private');
  assert.equal(git('ls-files'), '');
});

test('refuses directory or hardlink replacements and leaves nested user files alone', () => {
  const { abs, save, restore, read, write } = fixture();
  const target = save();
  fs.unlinkSync(abs());
  fs.mkdirSync(abs());
  write('user', 'a.txt/extra');
  assert.equal(restore(target).ok, false);
  assert.equal(read('a.txt/extra'), 'user');
  fs.renameSync(abs(), abs('folder'));
  fs.linkSync(abs('folder/extra'), abs());
  assert.equal(restore(target).ok, false);
  assert.equal(read(), 'user');
});

test('refuses a parent directory redirected to another workspace', () => {
  const { abs, save, restore } = fixture('src/a.txt');
  const other = fixture();
  other.write('private');
  const target = save();
  fs.renameSync(abs('src'), abs('src-copy'));
  fs.symlinkSync(other.root, abs('src'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(restore(target).ok, false);
  assert.equal(other.read(), 'private');
});

test('refuses a symlink saved over an indexed ordinary file', { skip: process.platform === 'win32' }, () => {
  const { abs, write, read, git, save, restore } = fixture();
  git('config', 'core.symlinks', 'true');
  fs.unlinkSync(abs());
  fs.symlinkSync('outside', abs());
  const target = save();
  fs.unlinkSync(abs());
  write('current');
  assert.equal(restore(target).ok, false);
  assert.equal(read(), 'current');
});

test('rejects invalid SHA, old format, branch switch, new HEAD and redirected reference', () => {
  const { git, write, read, save, restore } = fixture();
  write('snapshot');
  const target = save();
  write('draft');
  assert.equal(restore({ ...target, sha: '0'.repeat(40) }).ok, false);
  git('update-ref', 'refs/petpilot/checkpoints/cp_old', target.sha);
  assert.equal(restore({ ...target, checkpointId: 'cp_old' }).ok, false);
  git('switch', '-qc', 'second');
  assert.equal(restore(target).ok, false);
  git('switch', '-q', 'main');
  git('update-ref', target.refName, 'HEAD');
  assert.equal(restore({ checkpointId: target.checkpointId }).ok, false);
  git('update-ref', target.refName, target.sha);
  git('commit', '--allow-empty', '-qm', 'advanced');
  assert.equal(restore(target).ok, false);
  assert.equal(read(), 'draft');
});

test('an interrupted restore never reports success and returns a usable backup ID', (context) => {
  const { save, write, read, restore } = fixture();
  const target = save();
  write('user draft');
  const original = child.execFileSync;
  const trap = context.mock.method(child, 'execFileSync', (program, args, opts) => {
    const output = original(program, args, opts);
    if (program === 'git' && args.includes('restore')) write('concurrent edit');
    return output;
  });
  const result = restore(target);
  trap.mock.restore();
  assert.equal(result.ok, false, result.text);
  assert.equal(read(), 'concurrent edit');
  const undo = restore({ checkpointId: result.data.backupId });
  assert.equal(undo.ok, true, undo.text);
  assert.equal(read(), 'user draft');
});

test('skip-worktree and assume-unchanged cannot conceal a failed restore', () => {
  for (const flag of ['--skip-worktree', '--assume-unchanged']) {
    const { git, save, restore, write, read } = fixture();
    const target = save();
    git('update-index', flag, 'a.txt');
    write('hidden local edits');
    assert.equal(restore(target).ok, false);
    assert.equal(read(), 'hidden local edits');
  }
});

test('a Git backup with lossy line-ending conversion must not authorize a write', () => {
  const { write, save, restore, read } = fixture();
  write('a.txt text eol=lf\n', '.gitattributes');
  const target = save();
  write('exact bytes\r\n');
  const result = restore(target);
  assert.equal(result.ok, false);
  assert.equal(result.data?.backupId, undefined);
  assert.equal(read(), 'exact bytes\r\n');
});
