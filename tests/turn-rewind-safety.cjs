const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');
const { buildSync } = require('esbuild');

const bundle = buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/agent/turnRewindEngine.ts')],
  bundle: true,
  write: false,
  platform: 'node'
});
const engine = {};
compileFunction(bundle.outputFiles[0].text, ['module', 'require'])(engine, require);
const { TurnRewindManager, normalizeRewindMode } = engine.exports;

function fixture(t, useGit = true) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-turn-rewind-')));
  const saved = Object.entries(process.env).filter(([key]) => /^GIT_/i.test(key));
  for (const [key] of saved) delete process.env[key];
  const isolated = {
    GIT_CONFIG_GLOBAL: path.join(root, 'empty.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: root
  };
  Object.assign(process.env, isolated);
  t.after(() => {
    for (const key of Object.keys(isolated)) delete process.env[key];
    Object.assign(process.env, Object.fromEntries(saved));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const workspace = path.join(root, 'project');
  const storageDir = path.join(root, 'sessions');
  const archive = path.join(storageDir, 'test.json');
  fs.mkdirSync(workspace);
  const git = (...args) => execFileSync('git', args, { cwd: workspace, encoding: 'utf8', stdio: 'pipe' });
  const write = (file, body) => fs.writeFileSync(path.join(workspace, file), body);
  const read = (file) => fs.readFileSync(path.join(workspace, file), 'utf8');
  if (useGit) {
    git('init', '--template=');
    git('config', 'user.name', 'PetPilot');
    git('config', 'user.email', 'bot@example.invalid');
    git('config', 'commit.gpgSign', 'false');
    git('config', 'core.autocrlf', 'false');
    write('app.txt', 'before\n');
    git('add', 'app.txt');
    git('commit', '-m', 'initial');
  }
  const manager = new TurnRewindManager(workspace, 'test', { storageDir });
  const record = () => manager.recordTurnCheckpoint({ label: 'First', messageCount: 1 });
  const json = () => fs.readFileSync(archive, 'utf8');
  const refs = () => git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/petpilot');
  return { root, workspace, storageDir, archive, git, write, read, manager, record, json, refs };
}

test('rewind preserves the index and every untracked file, even with legacy file lists', (t) => {
  const { manager, record, json, archive, write, read, git } = fixture(t);
  write('local.txt', 'local edits');
  const cp = record();
  assert.ok(cp.gitCheckpointId);
  assert.ok(!Object.hasOwn(cp, 'untrackedFiles'));
  const legacy = JSON.parse(json());
  legacy.checkpoints[0].untrackedFiles = ['local.txt'];
  fs.writeFileSync(archive, JSON.stringify(legacy));
  write('other.txt', 'created outside this session');
  write('工作 草稿.txt', '用户文件');
  write('app.txt', 'staged\n');
  git('add', 'app.txt');
  write('app.txt', 'unstaged\n');
  const before = json();
  const result = manager.rewindToTurn(1, 'code_only', ['first', 'last']);
  assert.equal(result.ok, true, result.summary);
  assert.equal(result.restoredChat, false);
  assert.deepEqual(result.removedUntrackedFiles, []);
  assert.equal(json(), before);
  assert.equal(read('app.txt'), 'before\n');
  assert.equal(git('show', ':app.txt'), 'staged\n');
  assert.equal(read('local.txt'), 'local edits');
  assert.equal(read('other.txt'), 'created outside this session');
  assert.equal(read('工作 草稿.txt'), '用户文件');
  assert.match(result.summary, /未追踪文件/);
  assert.match(result.summary, /暂存区/);
  const id = result.summary.match(/cp_[\w-]+/)?.[0];
  assert.ok(id && id !== cp.gitCheckpointId, result.summary);
  assert.equal(git('show', 'refs/petpilot/checkpoints/' + id + ':app.txt'), 'unstaged\n');
});

test('no snapshot means both and code-only fail without retiring the chat checkpoint', (t) => {
  const { manager, record, json } = fixture(t, false);
  assert.equal(record().gitCheckpointId, undefined);
  const history = json();
  for (const mode of ['both', 'code_only']) {
    const result = manager.rewindToTurn(1, mode, ['first', 'last']);
    assert.equal(result.ok, false);
    assert.equal(result.restoredChat, false);
    assert.equal(result.restoredCode, false);
    assert.equal(result.restoredMessages, undefined);
    assert.match(result.summary, /没有 Git 代码快照/);
    assert.equal(json(), history);
  }
  const result = manager.rewindToTurn(1, 'chat_only', ['first', 'last']);
  assert.equal(result.ok, true);
  assert.deepEqual(result.restoredMessages, ['first']);
  assert.deepEqual(manager.listCheckpoints(), []);
});

test('a different workspace or colliding session identifier cannot read, restore or replace records', (t) => {
  const { root, workspace, storageDir, archive, record, json } = fixture(t, false);
  record();
  const original = json();
  const switched = new TurnRewindManager(root, 'test', { storageDir });
  const first = new TurnRewindManager(workspace, 's:1', { storageDir });
  first.recordTurnCheckpoint({ label: 'session one', messageCount: 0 });
  const other = new TurnRewindManager(workspace, 's/1', { storageDir });
  for (const [manager, reason] of [
    [switched, /工作树/],
    [other, /会话/]
  ]) {
    assert.throws(() => manager.listCheckpoints(), reason);
    assert.throws(() => manager.recordTurnCheckpoint({ label: 'new', messageCount: 0 }), reason);
    const result = manager.rewindToTurn(1, 'chat_only', ['hello']);
    assert.equal(result.ok, false);
    assert.match(result.summary, reason);
  }
  assert.equal(fs.readFileSync(archive, 'utf8'), original);
  assert.equal(first.listCheckpoints()[0].label, 'session one');
});

test('corrupt entries block the entire history before either recording or restoring code', (t) => {
  const { manager, record, json, archive, write, read, refs } = fixture(t);
  record();
  const original = JSON.parse(json());
  const row = original.checkpoints[0];
  const history = refs();
  write('app.txt', 'keep this');
  for (const damaged of [
    '{bad',
    JSON.stringify({ ...original, version: 99 }),
    JSON.stringify({ ...original, checkpoints: [row, row] }),
    ...[
      null,
      { ...row, turnIndex: 0 },
      { ...row, messageCount: -1 },
      { ...row, messageCount: 1.5 },
      { ...row, messageCount: '0' },
      { ...row, createdAt: 'bad' },
      { ...row, label: 7 },
      { ...row, gitCheckpointId: '../../other' },
      { ...row, gitSha: undefined },
      { ...row, gitSha: 'abc' },
      { ...row, untrackedFiles: [false] }
    ].map((entry) => JSON.stringify({ ...original, checkpoints: [entry] }))
  ]) {
    fs.writeFileSync(archive, damaged);
    assert.throws(() => manager.listCheckpoints(), /损坏/);
    assert.throws(record, /损坏/);
    const result = manager.rewindToTurn(1, 'both', ['first', 'last']);
    assert.equal(result.ok, false);
    assert.equal(result.restoredCode, false);
    assert.equal(result.restoredChat, false);
    assert.equal(json(), damaged);
  }
  assert.equal(read('app.txt'), 'keep this');
  assert.equal(refs(), history);
});

test('check the conversation range and snapshot SHA before any worktree or conversation changes', (t) => {
  const { manager, record, json, archive, write, read, refs } = fixture(t);
  const cp = record();
  const history = refs();
  const original = json();
  write('app.txt', 'uncommitted work');
  for (const mode of ['both', 'chat_only']) {
    const result = manager.rewindToTurn(1, mode, []);
    assert.equal(result.ok, false);
    assert.match(result.summary, /消息数量/);
    assert.equal(json(), original);
  }
  const data = JSON.parse(original);
  data.checkpoints[0].gitSha = 'a'.repeat(cp.gitSha.length);
  fs.writeFileSync(archive, JSON.stringify(data));
  const result = manager.rewindToTurn(1, 'both', ['first', 'last']);
  assert.equal(result.ok, false);
  assert.equal(result.restoredChat, false);
  assert.equal(result.restoredCode, false);
  assert.equal(manager.listCheckpoints().length, 1);
  assert.equal(read('app.txt'), 'uncommitted work');
  assert.equal(refs(), history);
});

test('an invalid mode cannot silently trigger a combined rewind', (t) => {
  assert.equal(normalizeRewindMode(), 'both');
  assert.equal(normalizeRewindMode('CHAT'), 'chat_only');
  assert.equal(normalizeRewindMode('code-only'), 'code_only');
  assert.throws(() => normalizeRewindMode('chart'), /未知/);
  const { manager, record, json } = fixture(t, false);
  record();
  const history = json();
  assert.equal(manager.rewindToTurn(1, 'invalid', ['first', 'last']).ok, false);
  assert.equal(json(), history);
});

test('retargeting a workspace link invalidates the checkpoint even when the path string is unchanged', (t) => {
  const { root, workspace, storageDir } = fixture(t, false);
  const alias = path.join(root, 'alias');
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  fs.symlinkSync(workspace, alias, 'junction');
  const manager = new TurnRewindManager(alias, 'alias', { storageDir });
  manager.recordTurnCheckpoint({ label: 'initial', messageCount: 0 });
  fs.unlinkSync(alias);
  fs.symlinkSync(other, alias, 'junction');
  assert.throws(() => manager.listCheckpoints(), /工作树/);
  const result = manager.rewindToTurn(1, 'chat_only', ['first']);
  assert.equal(result.ok, false);
  assert.match(result.summary, /工作树/);
});

test('an explicitly chat-only checkpoint never probes Git or saves a working-tree snapshot', (t) => {
  const { manager } = fixture(t);
  const probe = t.mock.method(require('node:child_process'), 'execFileSync', () => {
    throw new Error('Unexpected Git invocation');
  });
  const cp = manager.recordTurnCheckpoint({ label: 'chat only', messageCount: 1, chatOnly: true });
  assert.equal(cp.gitSha, undefined);
  assert.equal(cp.gitCheckpointId, undefined);
  assert.equal(manager.rewindToTurn(1, 'both', ['one', 'two']).ok, false);
  assert.deepEqual(manager.rewindToTurn(1, 'chat_only', ['one', 'two']).restoredMessages, ['one']);
  assert.equal(probe.mock.callCount(), 0);
});
