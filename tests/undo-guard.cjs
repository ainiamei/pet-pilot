const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-undo-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const bundle = path.join(scratch, 'ledger.cjs');
buildSync({
  stdin: {
    contents:
      "export * from './src/main/store/undoLedger'; export * from './src/main/store/fileVersionGuard';",
    resolveDir: path.resolve(__dirname, '..'),
    loader: 'ts'
  },
  bundle: true,
  platform: 'node',
  outfile: bundle
});
const { ActionUndoLedger, captureFileVersion, matchesFileVersion, restoreExisting } = require(bundle);
const read = (file) => fs.readFileSync(file, 'utf8');
const write = (file, text) => fs.writeFileSync(file, text);
const guarded = { requireSeal: true };

function fixture() {
  const dir = fs.mkdtempSync(path.join(scratch, 'history-'));
  const file = (name) => path.join(dir, name);
  const restart = () => new ActionUndoLedger(dir);
  return { file, restart, ledger: restart() };
}

test('a captured version covers the entire file and rejects identical-byte replacement or extra links', () => {
  const { file } = fixture();
  const target = file('说明');
  const original = 'A'.repeat(2 * 1024 * 1024) + 'x';
  write(target, original);
  const version = captureFileVersion(target);
  assert.ok(matchesFileVersion(target, version));
  assert.ok(matchesFileVersion(fs.realpathSync.native(target), version));
  write(target, original.slice(0, -1) + 'y');
  assert.equal(matchesFileVersion(target, version), false);
  fs.renameSync(target, file('earlier'));
  write(target, original);
  assert.equal(matchesFileVersion(target, version), false);
  const single = captureFileVersion(target);
  fs.linkSync(target, file('link'));
  assert.equal(matchesFileVersion(target, single), false);
  assert.throws(() => captureFileVersion(target));
  assert.throws(() => captureFileVersion(path.dirname(target)));
});

test('missing paths retain the identity of their parent through alias resolution', () => {
  const { file } = fixture();
  const dir = file('before');
  fs.mkdirSync(dir);
  const absent = path.join(dir, 'absent');
  const proof = captureFileVersion(absent);
  assert.equal(proof.exists, false);
  assert.ok(matchesFileVersion(path.join(fs.realpathSync.native(dir), 'absent'), proof));
  fs.renameSync(dir, file('renamed'));
  fs.mkdirSync(dir);
  assert.equal(matchesFileVersion(absent, proof), false);
});

test('pending or explicitly retired writes cannot be reversed, including after restart', () => {
  const { file, ledger, restart } = fixture();
  const target = file('draft');
  const tx = ledger.recordFileBeforeChange(target, guarded);
  write(target, 'independent');
  assert.equal(restart().rollback(tx.id).ok, false);
  assert.equal(read(target), 'independent');
  ledger.sealTransaction(tx.id);
  ledger.retireTransaction(tx.id);
  assert.equal(restart().rollback(tx.id).ok, false);
  assert.equal(read(target), 'independent');
});

test('sealed edit then rename, deletion and creation restore in reverse across restart', () => {
  const { file, ledger, restart } = fixture();
  const src = file('before');
  const dst = file('after');
  const removed = file('removed');
  const extra = file('new');
  write(src, 'initial');
  write(removed, 'old bytes');
  const tx = ledger.recordFileBeforeChange(src, guarded);
  const opts = { ...guarded, txId: tx.id };
  write(src, 'edited');
  fs.renameSync(src, dst);
  ledger.recordFileMove(src, dst, opts);
  ledger.recordFileBeforeChange(removed, opts);
  fs.unlinkSync(removed);
  write(extra, 'new');
  ledger.recordCreatedFile(extra, '新增', opts);
  ledger.sealTransaction(tx.id);
  const result = restart().rollback(tx.id);
  assert.ok(result.ok, result.summary);
  assert.equal(result.restoredCount, 4);
  assert.equal(read(src), 'initial');
  assert.equal(fs.existsSync(dst), false);
  assert.equal(read(removed), 'old bytes');
  assert.equal(fs.existsSync(extra), false);
  assert.equal(restart().rollback(tx.id).ok, false);
});

for (const conflict of [
  'changed',
  'replaced',
  'backup-changed',
  'backup-missing',
  'occupied-source',
  'occupied-deletion',
  'new-file-replaced',
  'guard-missing'
]) {
  test('one conflict prevents the entire sealed undo before any writes: ' + conflict, () => {
    const { file, ledger, restart } = fixture();
    const src = file('before');
    const dst = file('after');
    const removed = file('removed');
    const created = file('created');
    const last = file('untouched');
    write(src, 'old text');
    write(removed, 'removed text');
    const tx = ledger.recordFileBeforeChange(src, guarded);
    const opts = { ...guarded, txId: tx.id };
    write(src, 'edited');
    fs.renameSync(src, dst);
    ledger.recordFileMove(src, dst, opts);
    ledger.recordFileBeforeChange(removed, opts);
    fs.unlinkSync(removed);
    write(created, 'mine');
    ledger.recordCreatedFile(created, '新增', opts);
    write(last, 'must remain');
    ledger.recordCreatedFile(last, '最后', opts);
    ledger.sealTransaction(tx.id);
    if (conflict === 'changed') write(dst, 'edited outside');
    if (conflict === 'replaced' || conflict === 'new-file-replaced') {
      const target = conflict === 'replaced' ? dst : created;
      fs.renameSync(target, file('saved'));
      fs.copyFileSync(file('saved'), target);
    }
    if (conflict === 'backup-changed') write(tx.ops[0].snapshotFile, 'fake');
    if (conflict === 'backup-missing') fs.unlinkSync(tx.ops[0].snapshotFile);
    if (conflict === 'occupied-source') write(src, 'external');
    if (conflict === 'occupied-deletion') write(removed, 'external');
    if (conflict === 'guard-missing') {
      const json = file('undo-ledger.json');
      const saved = JSON.parse(read(json));
      saved.transactions[0].seal.pop();
      write(json, JSON.stringify(saved));
    }
    const before = [src, dst, removed, created, last].map((name) =>
      fs.existsSync(name) ? read(name) : null
    );
    const cold = restart();
    cold.sealTransaction(tx.id);
    const result = cold.rollback(tx.id);
    assert.equal(result.ok, false);
    assert.equal(result.restoredCount, 0);
    assert.deepEqual(
      [src, dst, removed, created, last].map((name) => (fs.existsSync(name) ? read(name) : null)),
      before
    );
  });
}

test('a substituted parent junction cannot redirect undo into a different folder', () => {
  const { file, ledger, restart } = fixture();
  const base = file('directory');
  fs.mkdirSync(base);
  const target = path.join(base, 'deleted');
  write(target, 'original');
  const tx = ledger.recordFileBeforeChange(target, guarded);
  fs.unlinkSync(target);
  ledger.sealTransaction(tx.id);
  fs.renameSync(base, file('old'));
  fs.mkdirSync(file('new'));
  fs.symlinkSync(file('new'), base, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(restart().rollback(tx.id).ok, false);
  assert.equal(fs.existsSync(target), false);
});

test('a substituted symlink or hard link cannot redirect a sealed rollback', () => {
  const { file, ledger, restart } = fixture();
  const target = file('target');
  write(target, 'before');
  const tx = ledger.recordFileBeforeChange(target, guarded);
  write(target, 'after');
  ledger.sealTransaction(tx.id);
  fs.linkSync(target, file('other'));
  assert.equal(restart().rollback(tx.id).ok, false);
  if (process.platform !== 'win32') {
    fs.unlinkSync(target);
    fs.symlinkSync(file('other'), target);
    assert.equal(restart().rollback(tx.id).ok, false);
  }
  assert.equal(read(file('other')), 'after');
});

test('legacy callers still support ordinary unsealed undo without changing the guarded path', () => {
  const { file, ledger } = fixture();
  write(file('legacy'), 'A');
  const tx = ledger.recordFileBeforeChange(file('legacy'), {});
  write(file('legacy'), 'B');
  assert.equal(ledger.rollback(tx.id).ok, true);
  assert.equal(read(file('legacy')), 'A');
});

test('public rollback refuses unguarded legacy writes without affecting non-file transactions', () => {
  const { file, ledger } = fixture();
  write(file('legacy'), 'A');
  const legacy = ledger.recordFileBeforeChange(file('legacy'), {});
  write(file('legacy'), 'later change');
  const hooks = { requireSealedFiles: true };
  assert.equal(ledger.rollback(legacy.id, hooks).ok, false);
  assert.equal(read(file('legacy')), 'later change');
  const todo = ledger.recordTodoAdded('todo', 'title', {});
  let removed;
  assert.equal(
    ledger.rollback(todo.id, {
      ...hooks,
      deleteTodo: (id) => {
        removed = id;
      }
    }).ok,
    true
  );
  assert.equal(removed, 'todo');
});

test('two successive guarded edits restore in order and preserve file identity', () => {
  const { file, ledger, restart } = fixture();
  const target = file('file');
  write(target, 'first');
  const edit = (text) => {
    const tx = ledger.recordFileBeforeChange(target, guarded);
    write(target, text);
    ledger.sealTransaction(tx.id);
    return tx.id;
  };
  const one = edit('second');
  const two = edit('third');
  assert.equal(restart().rollback(one).ok, false);
  assert.equal(restart().rollback(two).ok, true);
  assert.equal(read(target), 'second');
  assert.equal(restart().rollback(one).ok, true);
  assert.equal(read(target), 'first');
});

test('sealed batch renames protect all items together', () => {
  const { file, ledger, restart } = fixture();
  const from = file('source');
  const to = file('destination');
  write(to, 'content');
  const tx = ledger.recordBatchFileMoves('已重命名', [{ from, to }], guarded);
  assert.equal(restart().rollback(tx.id).ok, false);
  ledger.sealTransaction(tx.id);
  const result = restart().rollback(tx.id, { requireSealedFiles: true });
  assert.equal(result.ok, true, result.summary);
  assert.equal(read(from), 'content');
  assert.equal(fs.existsSync(to), false);
});

test('verified restoration handles short writes and recovers the prior bytes after an interrupted write', () => {
  const { file } = fixture();
  const current = file('current');
  const backup = file('backup');
  const before = 'first line\n' + '界'.repeat(75000);
  write(current, before);
  write(backup, 'after'.repeat(30000));
  const version = captureFileVersion(current);
  const saved = captureFileVersion(backup);
  const writeSync = fs.writeSync;
  let calls = 0;
  try {
    fs.writeSync = (fd, bytes, offset, count, position) => {
      if (++calls === 3) throw new Error('interrupted');
      return writeSync(fd, bytes, offset, Math.min(count, 13001), position);
    };
    assert.throws(() => restoreExisting(backup, current, version, saved), /interrupted/);
    assert.ok(matchesFileVersion(current, version));
    restoreExisting(backup, current, version, saved);
  } finally {
    fs.writeSync = writeSync;
  }
  assert.ok(calls > 10);
  assert.equal(read(current), read(backup));
  assert.deepEqual(
    fs.readdirSync(path.dirname(current)).filter((name) => name.startsWith('.recovery-')),
    []
  );
});

test('an interrupted repair preserves the recovery file if the destination cannot be written', () => {
  const { file } = fixture();
  const current = file('current');
  const backup = file('backup');
  write(current, 'keep this');
  write(backup, 'replace');
  const version = captureFileVersion(current);
  const writeSync = fs.writeSync;
  try {
    fs.writeSync = () => 0;
    assert.throws(() => restoreExisting(backup, current, version), /已保留操作前的副本/);
  } finally {
    fs.writeSync = writeSync;
  }
  const copy = fs.readdirSync(path.dirname(current)).find((name) => name.startsWith('.recovery-'));
  assert.equal(read(file(copy)), 'keep this');
});

test('an already occupied move source prevents undoing another valid move in the same batch', () => {
  const { file, ledger, restart } = fixture();
  const src = file('occupied');
  const dst = file('first');
  const second = file('second');
  write(src, 'mine');
  write(dst, 'earlier');
  write(second, 'later');
  const tx = ledger.recordBatchFileMoves(
    'two',
    [
      { from: src, to: dst },
      { from: file('missing'), to: second }
    ],
    guarded
  );
  ledger.sealTransaction(tx.id);
  const result = restart().rollback(tx.id);
  assert.equal(result.ok, false);
  assert.equal(result.restoredCount, 0);
  assert.equal(read(second), 'later');
  assert.equal(read(src), 'mine');
});

test('chained moves can restore a temporarily occupied original path', () => {
  const { file, ledger, restart } = fixture();
  const middle = file('middle');
  const last = file('last');
  const first = file('first');
  write(middle, 'B');
  write(last, 'A');
  const tx = ledger.recordBatchFileMoves(
    'chained',
    [
      { from: middle, to: last },
      { from: first, to: middle }
    ],
    guarded
  );
  ledger.sealTransaction(tx.id);
  const result = restart().rollback(tx.id);
  assert.equal(result.ok, true, result.summary);
  assert.equal(read(first), 'B');
  assert.equal(read(middle), 'A');
  assert.equal(fs.existsSync(last), false);
});
