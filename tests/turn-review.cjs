const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-net-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
const stub = path.join(scratch, 'electron.cjs');
fs.writeFileSync(
  stub,
  [
    'exports.app = {isPackaged:true,getPath:()=>exports.app.profile};',
    'exports.homedir=()=>exports.app.profile;'
  ].join('\n')
);
const bundle = path.join(scratch, 'summary.cjs');
buildSync({
  stdin: {
    contents: [
      "import {app} from 'electron';",
      "import {AppStore} from './src/main/store/appStore';",
      'export function openStore(profile) {app.profile=profile;return new AppStore();}',
      "export {registerSessionIpc} from './src/main/ipc/sessionIpc';",
      "export {parseTurnReview,parseSavePatchResult} from './src/shared/turnReview';",
      "export {applyProposedPatch} from './src/main/agent/applyProposedPatch';"
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '..'),
    loader: 'ts'
  },
  outfile: bundle,
  platform: 'node',
  bundle: true,
  alias: { electron: stub, os: stub }
});
const { openStore, registerSessionIpc, parseTurnReview, parseSavePatchResult, applyProposedPatch } = require(
  bundle
);

function fixture() {
  const profile = fs.mkdtempSync(path.join(scratch, 'profile-'));
  const workspace = path.join(profile, 'work');
  fs.mkdirSync(workspace);
  const file = (name) => path.join(workspace, name);
  const write = (name, content) => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), content);
  };
  const store = openStore(profile);
  const session = store.createSession('汇总', workspace);
  const message = {
    id: 'reply',
    role: 'assistant',
    content: '已修改',
    runStatus: 'completed',
    createdAt: Date.now()
  };
  session.messages.push(message);
  store.upsertSession(session, true);
  function edit(name, content, move) {
    const target = move ?? name;
    const snapshot = store.createFileSnapshot(file(name));
    if (content === null) fs.unlinkSync(file(name));
    else write(name, content);
    if (move) fs.renameSync(file(name), file(move));
    const row = store.finishFileSnapshot(snapshot, {
      filePath: file(target),
      operation: move ? 'move' : content === null ? 'delete' : snapshot.existedBefore ? 'edit' : 'write',
      previousPath: move ? file(name) : undefined
    });
    assert.ok(row.review);
    row.messageId = message.id;
    session.fileDiffs.unshift(row);
    store.removeExpiredSnapshots(session);
    return row;
  }
  const handlers = new Map();
  const frame = {};
  const access = { trusted: true, busy: false, choose: () => undefined };
  registerSessionIpc({
    store,
    ipc: { handle: (name, fn) => handlers.set(name, fn) },
    canManageSessions: (event) => event === frame && access.trusted,
    ownsSession: (id) => id === session.id && access.busy,
    choosePatchFile: async () => access.choose()
  });
  const target = { sessionId: session.id, messageId: message.id };
  const read = (input = target, event = frame) =>
    parseTurnReview(handlers.get('pilot:review-turn-changes')(event, input));
  const save = async (revision, extra = {}) =>
    parseSavePatchResult(
      await handlers.get('pilot:save-turn-patch')(frame, { ...target, revision, ...extra })
    );
  const get = () => store.reviewTurnChanges(session.id, message.id);
  return { profile, session, workspace, store, message, file, write, edit, access, target, read, save, get };
}

test('one final diff per path survives reload and applies to the pre-turn tree, independent of Git state', async () => {
  const { profile, session, store, workspace, file, write, edit, access, read, save } = fixture();
  write('代码/主 文件.js', 'return 7;\r\n');
  write('old.md', '旧名\n');
  write('empty', '');
  write('kept', '用户已有的未提交内容');
  write('reused', 'old');
  const repo = path.join(profile, 'clone');
  fs.cpSync(workspace, repo, { recursive: true });
  edit('代码/主 文件.js', 'return 8;\r\n');
  edit('old.md', '过渡文本', 'relocated.md');
  edit('empty', null);
  edit('kept', '临时');
  edit('临时.tmp', '临时文件');
  edit('代码/主 文件.js', 'return 12;\r\n');
  edit('relocated.md', '移动并修改');
  edit('kept', '用户已有的未提交内容');
  edit('临时.tmp', null);
  edit('new.txt', '');
  edit('reused', null);
  edit('reused', 'new');
  write('not-from-this-turn', '用户的其他内容');
  const first = read();
  assert.deepEqual(
    first.files.map((f) => [f.path, f.operation, f.changes]),
    [
      ['代码/主 文件.js', 'edit', 2],
      ['relocated.md', 'create', 2],
      ['old.md', 'delete', 1],
      ['empty', 'delete', 1],
      ['kept', 'unchanged', 2],
      ['临时.tmp', 'unchanged', 2],
      ['new.txt', 'create', 1],
      ['reused', 'edit', 2]
    ]
  );
  const review = first.files[0].review;
  assert.deepEqual(
    review.lines.map((line) => line.text),
    ['return 7;', 'return 12;']
  );
  assert.deepEqual([review.additions, review.deletions, review.canRevert], [1, 1, false]);
  assert.equal(first.patch.match(/^diff --git /gm).length, 6);
  assert.doesNotMatch(first.patch, /return 8|过渡文本|用户已有|用户的其他|临时|kept/);
  assert.ok(!first.patch.includes(profile));
  store.upsertSession(session, true);
  const reloaded = openStore(profile).reviewTurnChanges(session.id, 'reply');
  assert.deepEqual(reloaded, first);
  const patch = path.join(profile, '结果.patch');
  access.choose = () => patch;
  assert.equal((await save(first.revision)).ok, true);
  assert.deepEqual(fs.readFileSync(patch), Buffer.from(first.patch));
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(profile, 'empty-config')
  };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key];
  const git = (...args) =>
    execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd: repo, env, stdio: 'pipe' });
  git('init', '-q');
  git('apply', '--check', patch);
  git('apply', patch);
  for (const item of first.files) {
    const other = path.join(repo, item.path);
    assert.equal(fs.existsSync(file(item.path)), fs.existsSync(other), item.path);
    if (fs.existsSync(other)) assert.deepEqual(fs.readFileSync(other), fs.readFileSync(file(item.path)));
  }
  git('apply', '--reverse', patch);
  assert.equal(fs.readFileSync(path.join(repo, '代码/主 文件.js'), 'utf8'), 'return 7;\r\n');
  assert.ok(!fs.existsSync(file('.git')));
});

test('real selective patch excludes rejected changes and never exports another reply', () => {
  const { store, message, session, workspace, target, read, edit } = fixture();
  const patchText =
    '*** Begin Patch\n*** Add File: added.txt\n+accepted\n*** Add File: skip.txt\n+rejected\n*** End Patch';
  message.content = patchText;
  message.runStatus = 'answered';
  const result = applyProposedPatch(
    store,
    {
      ...target,
      patchText,
      cwd: workspace,
      decisions: { 'hunk-1': { action: 'accept' }, 'hunk-2': { action: 'reject' } }
    },
    () => false,
    () => {}
  );
  assert.ok(result.ok, result.summary);
  const other = edit('other.txt', 'another turn');
  other.messageId = 'another';
  session.messages.push({ ...message, id: other.messageId });
  const { patch } = read();
  assert.match(patch, /accepted/);
  assert.doesNotMatch(patch, /rejected|skip.txt|other.txt|another turn/);
});

test('partial undo, redo, full undo and returning to the same contents invalidate old exports', async () => {
  const { file, write, edit, read, save, access, session, store } = fixture();
  write('manual.md', 'original\nmiddle\nend\n');
  const change = edit('manual.md', 'first\nmiddle\nlast\n');
  const initial = read();
  const apply = (direction, id) => {
    const review = store.reviewFileChange(session.id, change.id);
    assert.ok(
      store.revertFileSnapshot(session.id, change.id, {
        direction,
        revision: review.revision,
        blockIds: [review.blocks[id].id]
      }).ok
    );
  };
  apply('undo', 0);
  assert.equal(fs.readFileSync(file('manual.md'), 'utf8'), 'original\nmiddle\nlast\n');
  const partial = read();
  assert.notEqual(partial.revision, initial.revision);
  assert.doesNotMatch(partial.patch, /first/);
  assert.match(partial.patch, /\+last/);
  apply('redo', 0);
  assert.equal(read().patch, initial.patch);
  assert.notEqual(read().revision, initial.revision);
  access.choose = () => assert.fail('stale revision must not open a dialog');
  assert.equal((await save(initial.revision)).ok, false);
  assert.ok(store.revertFileSnapshot(session.id, change.id).ok);
  assert.equal(read().files[0].operation, 'unchanged');
  assert.equal(read().patch, undefined);
});

test('one intervening edit or replacement prevents exporting even the unaffected files', () => {
  for (const replace of [false, true]) {
    const { file, write, edit, read } = fixture();
    edit('ok.txt', 'ok');
    edit('mixed', 'first');
    if (replace) fs.renameSync(file('mixed'), file('renamed'));
    write('mixed', replace ? 'first' : 'private user edit');
    edit('mixed', 'last');
    const result = read();
    assert.ok(result.files[0].review);
    assert.equal(result.files[1].operation, 'unavailable');
    assert.equal(result.patch, undefined);
    assert.doesNotMatch(JSON.stringify(result), /private user edit/);
  }
});

test('lost previews, broken intermediate backups, oversized files, binary and external edits fail closed', () => {
  for (const fault of ['preview', 'backup', 'replace', 'edit', 'large', 'binary', 'delete', 'hardlink']) {
    const { file, write, edit, read } = fixture();
    write('a', 'before');
    edit('a', 'first');
    const change = edit(
      'a',
      fault === 'large'
        ? 'a'.repeat(2 * 1024 * 1024 + 1)
        : fault === 'binary'
          ? Buffer.from([0, 1])
          : 'second'
    );
    if (fault === 'preview') fs.unlinkSync(change.review.preview.realPath);
    if (fault === 'backup') fs.writeFileSync(change.review.backup.realPath, 'corrupt');
    if (fault === 'replace') {
      fs.renameSync(file('a'), file('tmp'));
      write('a', 'second');
    }
    if (fault === 'edit') write('a', 'unrelated edit');
    if (fault === 'delete') fs.unlinkSync(file('a'));
    if (fault === 'hardlink') fs.linkSync(file('a'), file('linked'));
    const summary = read();
    assert.equal(summary.files[0].operation, 'unavailable', fault);
    assert.equal(summary.patch, undefined);
  }
});
test('UI review is bound to one original reply, trusted frame, workspace and complete history', async () => {
  const { session, read, save, message, edit, access, target, profile } = fixture();
  const change = edit('safe.txt', 'content');
  const review = read();
  assert.throws(() => read(target, {}));
  assert.throws(() => read({ ...target, messageId: 'missing' }));
  assert.throws(() => read({ ...target, sessionId: '../fake' }));
  await assert.rejects(save(review.revision, { filePath: 'evil.patch', patch: review.patch }));
  access.busy = true;
  assert.throws(() => read());
  await assert.rejects(save(review.revision));
  access.busy = false;
  const original = { ...message };
  for (const bad of [
    { role: 'user' },
    { inherited: true },
    { runStatus: 'running' },
    { changeHistoryTruncated: true }
  ]) {
    Object.assign(message, bad);
    assert.throws(() => read());
    for (const key of Object.keys(bad)) delete message[key];
    Object.assign(message, original);
  }
  session.messages.push({ ...message });
  assert.throws(() => read());
  session.messages.pop();
  session.fileDiffs.push({ ...change, messageId: 'other' });
  assert.throws(() => read());
  session.fileDiffs.pop();
  session.workspaceDir = path.join(profile, 'other');
  fs.mkdirSync(session.workspaceDir);
  assert.throws(() => read());
  for (const name of ['.env', 'api-token.txt', 'credentials.json']) {
    const other = fixture();
    other.edit(name, 'sensitive');
    assert.throws(other.read);
  }
});
test('a cut across snapshot retention never becomes a partial patch after restart', () => {
  const { profile, store, message, session, edit } = fixture();
  edit('old.txt', 'first');
  edit('old.txt', 'second');
  session.messages.push({ ...message, id: 'new' });
  const rows = Array.from({ length: 99 }, (_, i) => ({ id: 'row' + i, messageId: 'new' }));
  session.fileDiffs.unshift(...rows);
  store.removeExpiredSnapshots(session);
  assert.ok(message.changeHistoryTruncated);
  store.upsertSession(session, true);
  assert.throws(() => openStore(profile).reviewTurnChanges(session.id, message.id), /过期/);
});

test('saving rechecks ownership and disk after the picker, refuses overwrites and preserves deleted targets', async () => {
  for (const cause of [
    'edit',
    'busy',
    'untrusted',
    'cancel',
    'exists',
    'deleted',
    'extension',
    'concurrent'
  ]) {
    const { access, edit, write, file, read, save } = fixture();
    write('old.patch', 'to delete');
    edit('old.patch', null);
    edit('new.ts', 'text');
    const { revision } = read();
    const out = file(cause === 'deleted' ? 'old.patch' : cause === 'extension' ? 'x.js' : 'result.patch');
    access.choose = async () => {
      if (cause === 'cancel') return;
      if (cause === 'edit') write('new.ts', 'user edit');
      if (cause === 'busy') access.busy = true;
      if (cause === 'untrusted') access.trusted = false;
      if (cause === 'exists') fs.writeFileSync(out, 'mine');
      if (cause === 'concurrent') assert.equal((await save(revision)).ok, false);
      return out;
    };
    const outcome = await save(revision);
    assert.equal(outcome.ok, cause === 'concurrent', cause);
    if (cause === 'exists') assert.equal(fs.readFileSync(out, 'utf8'), 'mine');
    else assert.equal(fs.existsSync(out), cause === 'concurrent', cause);
  }
});

test('the preload rejects partial, ambiguous or malformed review responses', () => {
  const { read, edit } = fixture();
  edit('a', 'b');
  const summary = read();
  const [file] = summary.files;
  for (const invalid of [
    undefined,
    null,
    { revision: 'stale' },
    { patch: 'bad' },
    { files: [] },
    { files: [{ ...file, path: '../bad' }] },
    { files: [{ ...file, review: { ...file.review, canRevert: true } }] },
    { files: [{ path: 'a', changes: 1, operation: 'unavailable', notice: 'no' }] },
    { files: [{ ...file, review: { ...file.review, truncated: true } }] }
  ]) {
    assert.throws(() => parseTurnReview(invalid ? { ...summary, ...invalid } : invalid));
  }
  assert.throws(() => parseSavePatchResult({ ok: 1 }));
});

test('undo of a move or deletion retains the earlier edit, even after restart, without trusting a replacement', () => {
  for (const action of ['move', 'delete']) {
    const { write, edit, store, session, read, profile, file } = fixture();
    write('a', 'start');
    edit('a', 'finish');
    const row = action === 'delete' ? edit('a', null) : edit('a', 'moved', 'b');
    assert.ok(store.revertFileSnapshot(session.id, row.id).ok);
    const summary = read();
    assert.equal(summary.files.find((item) => item.path === 'a').operation, 'edit', action);
    assert.match(summary.patch, /\+finish/);
    assert.doesNotMatch(summary.patch, /moved|diff --git a\/b/);
    assert.deepEqual(openStore(profile).reviewTurnChanges(session.id, 'reply'), summary);
    fs.renameSync(file('a'), file('swapped'));
    write('a', 'finish');
    assert.equal(read().patch, undefined);
  }
});
test('undoing an earlier single block keeps later edits while never absorbing user changes', () => {
  const middle = Array.from({ length: 12 }, (_, i) => 'unchanged ' + i + '\n').join('');
  const render = (first, second, last) =>
    first + '\n' + middle + second + '\n' + middle.replaceAll('unchanged', 'unchanged-next') + last + '\n';
  for (const external of [false, true]) {
    const { write, edit, read, store, session, file } = fixture();
    write('notes', render('start', 'second', 'end'));
    const change = edit('notes', render('first', 'next', 'end'));
    edit('notes', render('first', 'next', 'final'));
    if (external) fs.appendFileSync(file('notes'), 'private edit\n');
    function select(direction) {
      const { blocks, revision } = store.reviewFileChange(session.id, change.id);
      assert.equal(blocks[0].state, direction === 'undo' ? 'active' : 'reverted');
      assert.ok(
        store.revertFileSnapshot(session.id, change.id, { direction, blockIds: [blocks[0].id], revision }).ok
      );
    }
    select('undo');
    const result = read();
    if (external) {
      assert.equal(result.patch, undefined);
      assert.doesNotMatch(JSON.stringify(result), /private edit/);
      continue;
    }
    assert.match(result.patch, /\+next/);
    assert.match(result.patch, /\+final/);
    assert.doesNotMatch(result.patch, /\+first/);
    select('redo');
    assert.match(read().patch, /\+first/);
    edit('notes', render('first', 'next', 'latest'));
    assert.match(read().patch, /\+latest/);
  }
});
test('an absent preview never exposes raw filesystem errors or a partial patch', () => {
  const { edit, read } = fixture();
  const row = edit('lost', 'ok');
  delete row.review.preview;
  assert.equal(read().files[0].operation, 'unavailable');
  assert.equal(read().patch, undefined);
});
test('legacy edit snapshots may not infer an unrelated executable bit or replacement identity', () => {
  function legacy(row) {
    delete row.review.original;
    delete row.review.executableBefore;
    delete row.review.executableAfter;
  }
  for (const replace of [true, false]) {
    if (!replace && process.platform === 'win32') continue;
    const { file, write, edit, read } = fixture();
    write('a', 'start');
    legacy(edit('a', 'first'));
    assert.match(read().patch, /\+first/);
    if (replace) {
      fs.renameSync(file('a'), file('backup'));
      write('a', 'first');
      legacy(edit('a', 'second'));
    } else fs.chmodSync(file('a'), 0o755);
    assert.equal(read().patch, undefined);
  }
});

test('a user edit to the first file during the second comparison invalidates the entire preview', (t) => {
  const { file, write, edit, read } = fixture();
  edit('first.txt', 'one');
  edit('second.txt', 'two');
  let touched = false;
  const second = fs.realpathSync.native(file('second.txt'));
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (target, ...args) => {
    if (!touched && target === second) {
      touched = true;
      write('first.txt', 'my change');
    }
    return lstat(target, ...args);
  });
  assert.throws(read, /汇总期间文件已变化/);
  assert.ok(touched);
  assert.equal(read().patch, undefined);
});
