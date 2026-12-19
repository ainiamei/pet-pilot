const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-patch-targets-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const bundle = path.join(scratch, 'patch.cjs');
const stub = path.join(scratch, 'electron.cjs');
fs.writeFileSync(stub, 'module.exports = {};');
buildSync({
  stdin: {
    contents: [
      "export { applyCodexPatch } from './src/main/agent/tools/codexPatchEngine';",
      "export { executeBuiltinTool } from './src/main/agent/tools/builtinTools';",
      "export { beginSnapshot, finishSnapshot, reviewSnapshot, restoreSnapshot } from './src/main/store/fileChanges';",
      "export { getSharedUndoLedger } from './src/main/store/undoLedger';"
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '..'),
    loader: 'ts'
  },
  alias: { electron: stub },
  outfile: bundle,
  bundle: true,
  platform: 'node',
  logLevel: 'silent'
});
const {
  applyCodexPatch,
  executeBuiltinTool,
  beginSnapshot,
  finishSnapshot,
  reviewSnapshot,
  restoreSnapshot,
  getSharedUndoLedger
} = require(bundle);

function fixture(original) {
  const workspaceDir = fs.mkdtempSync(path.join(scratch, 'workspace-'));
  const file = path.join(workspaceDir, 'doc.txt');
  fs.writeFileSync(file, original);
  const planned = [];
  const writes = [];
  const apply = (patch, dryRun = false) =>
    applyCodexPatch(patch.join('\n'), {
      workspaceDir,
      dryRun,
      onPlannedEdits: (edits) => planned.push(...edits),
      onBeforeFileWrite: (target) => writes.push(target)
    });
  return {
    file,
    planned,
    writes,
    apply,
    read: () => fs.readFileSync(file, 'utf8'),
    update: (...lines) => apply(['*** Begin Patch', '*** Update File: doc.txt', ...lines, '*** End Patch'])
  };
}

for (const [kind, original] of [
  ['exact', 'same\nnext\nsame\n'],
  ['trailing whitespace', 'same  \nnext\nsame\t\n'],
  ['indentation', '  same\nnext\n\tsame\n']
]) {
  test(`ambiguous ${kind} rejects the entire patch before writing`, () => {
    const run = fixture(original);
    const extra = path.join(path.dirname(run.file), 'extra.txt');
    const patch = [
      '*** Begin Patch',
      '*** Add File: extra.txt',
      '+draft',
      '*** Update File: doc.txt',
      '@@',
      '-same',
      '+changed',
      '*** End Patch'
    ];
    for (const dryRun of [true, false]) {
      const result = run.apply(patch, dryRun);
      assert.equal(result.ok, false);
      assert.match(result.error, /doc\.txt.*多处.*行号/);
      assert.equal(run.read(), original);
      assert.equal(fs.existsSync(extra), false);
      assert.deepEqual(run.planned, []);
      assert.deepEqual(run.writes, []);
    }
  });
}

test('numbered unified diff selects the requested occurrence after a previous insertion', () => {
  const run = fixture('same\r\nnext\r\nsame');
  const result = run.apply([
    '--- a/doc.txt',
    '+++ b/doc.txt',
    '@@ -0,0 +1 @@',
    '+first',
    '@@ -3 +4 @@',
    '-same',
    '+changed'
  ]);
  assert.equal(result.ok, true);
  assert.equal(run.read(), 'first\r\nsame\r\nnext\r\nchanged');
  assert.deepEqual(run.planned, [{ path: run.file, content: run.read() }]);
});

test('a stale line hint cannot select one of two identical targets by proximity', () => {
  const run = fixture('same\nnext\nsame\n');
  assert.equal(run.update('@@ -2 +2 @@', '-same', '+changed').ok, false);
  assert.deepEqual(run.writes, []);
});

test('numbered context still targets the requested line after indentation drift', () => {
  const run = fixture('same\nnext\n  same\n');
  assert.equal(run.update('@@ -3 +3 @@', '-same', '+changed').ok, true);
  assert.equal(run.read(), 'same\nnext\n  changed\n');
});

test('unique surrounding context can distinguish two matching lines', () => {
  const run = fixture('same\nnext\nsame\n');
  assert.equal(run.update('@@', ' next', '-same', '+changed').ok, true);
  assert.equal(run.read(), 'same\nnext\nchanged\n');
});

test('a unique fuzzy match preserves original context and aligns the edited line', () => {
  const original = '    const a = 1;  \r\n    const b = 2;\r\n    return a + b;\t';
  const run = fixture(original);
  const result = run.update(
    '@@ -40,3 +40,3 @@',
    '  const a = 1;',
    '-  const b = 2;',
    '+  const b = 42;',
    '  return a + b;'
  );
  assert.equal(result.ok, true);
  assert.equal(result.fuzzyAlignedHunks, 1);
  assert.equal(run.read(), original.replace('2;', '42;'));
});

for (const original of ['old', 'old\n', 'old\r\n', 'old\r\nnext', 'top\nold\r\nnext\n']) {
  test(`updating a line preserves line endings in ${JSON.stringify(original)}`, () => {
    const run = fixture(original);
    assert.equal(run.update('@@', '-old', '+changed').ok, true);
    assert.equal(run.read(), original.replace('old', 'changed'));
  });
}

test('removing the last line does not leave a phantom newline', () => {
  const run = fixture('old\r\n');
  assert.equal(run.update('@@', '-old').ok, true);
  assert.equal(run.read(), '');
});

test('no-op patches never stage an edit or trigger a write', () => {
  const run = fixture('old\r\nnext');
  for (const lines of [
    [],
    ['@@', ' old'],
    ['@@', '-old', '+old'],
    ['@@', '-old', '+new', '@@', '-new', '+old']
  ]) {
    const result = run.update(...lines);
    assert.equal(result.ok, false);
    assert.match(result.error, /没有.*改动/);
    assert.deepEqual(result.updated, []);
    assert.equal(result.additions, 0);
    assert.equal(result.deletions, 0);
  }
  assert.equal(run.read(), 'old\r\nnext');
  assert.deepEqual(run.planned, []);
  assert.deepEqual(run.writes, []);
});

test('a no-op in a mixed patch contributes no edit or line counts', () => {
  const run = fixture('same\n');
  const result = run.update('@@', '-same', '+same', '*** Add File: extra.txt', '+new');
  assert.equal(result.ok, true);
  assert.deepEqual(result.updated, []);
  assert.equal(result.additions, 1);
  assert.equal(result.deletions, 0);
  assert.deepEqual(run.writes, [path.join(path.dirname(run.file), 'extra.txt')]);
});

test('identical fuzzy replacements do not trim existing whitespace', () => {
  const run = fixture('  old  \r\n');
  assert.equal(run.update('@@', '-old', '+old').ok, false);
  assert.deepEqual(run.writes, []);
  assert.equal(run.read(), '  old  \r\n');
});

test('a move with identical content still renames without rewriting the source', () => {
  const run = fixture('same\r\n');
  const result = run.update('*** Move to: renamed.txt', '@@', '-same', '+same');
  assert.equal(result.ok, true);
  const dest = path.join(path.dirname(run.file), 'renamed.txt');
  assert.deepEqual(run.writes, []);
  assert.deepEqual(run.planned, [
    { path: run.file, content: null },
    { path: dest, content: 'same\r\n' }
  ]);
  assert.equal(fs.existsSync(run.file), false);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'same\r\n');
});

function tools() {
  const root = fs.mkdtempSync(path.join(scratch, 'edits-'));
  const snapshots = fs.mkdtempSync(path.join(scratch, 'snapshots-'));
  const ledger = getSharedUndoLedger(scratch);
  const file = (name) => path.join(root, name);
  const started = [];
  const changes = [];
  const actions = [];
  const context = {
    workspaceDir: root,
    currentCwd: root,
    signal: new AbortController().signal,
    store: {
      getWorkflowFile: () => path.join(scratch, 'workflows.json'),
      createFileSnapshot(target) {
        started.push(target);
        return beginSnapshot(snapshots, target);
      },
      finishFileSnapshot: (snapshot, change) => finishSnapshot(snapshots, snapshot, change),
      addTodo: (item) => ({ ...item, id: 'todo-id' }),
      addMemory: (category, content) => ({ category, content, id: 'memory-id' })
    },
    onFileDiff: (change) => changes.push(change),
    onUndoTransaction: (transaction) => actions.push(transaction),
    onSettingsChanged() {}
  };
  const patch = (lines, options = {}, extra = {}) =>
    executeBuiltinTool(
      'apply_patch',
      { patch: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n'), ...options },
      { ...context, ...extra }
    );
  return {
    file,
    context,
    ledger,
    started,
    changes,
    actions,
    patch,
    review: (change) => reviewSnapshot(snapshots, change),
    restore: (change) => restoreSnapshot(snapshots, change)
  };
}

test('write and edit publish the actual result and keep independent versions of a long file', async () => {
  const { file, context, changes, actions, review, restore } = tools();
  const original = '上下文\n'.repeat(300) + '旧值\n';
  const target = file('笔记.txt');
  await executeBuiltinTool('write_file', { path: target, content: original }, context);
  await executeBuiltinTool('edit_file', { path: target, target: '旧值', replacement: '新值' }, context);
  assert.deepEqual(actions, []);
  assert.deepEqual(
    changes.map((change) => change.operation),
    ['write', 'edit']
  );
  const [create, edit] = changes;
  assert.ok(create.review.transactionId);
  assert.notEqual(create.review.transactionId, edit.review.transactionId);
  assert.equal(review(create).canRevert, false);
  assert.equal(review(edit).canRevert, true);
  const line = review(edit).lines.find((line) => line.kind === 'add');
  assert.equal(line.newLine, 301);
  assert.equal(line.text, '新值');
  restore(edit);
  assert.equal(fs.readFileSync(target, 'utf8'), original);
  assert.ok(review(create).canRevert);
  restore(create);
  assert.equal(fs.existsSync(target), false);
});

test('patch review tracks actual adds, deletes, edits and moves as one sealed undo transaction', async () => {
  const { file, patch, changes, actions, review, ledger } = tools();
  for (const name of ['doc', 'old', 'source', 'rename']) fs.writeFileSync(file(name), 'original\n');
  const result = await patch([
    '*** Add File: new',
    '+contents',
    '*** Delete File: old',
    '*** Update File: doc',
    '@@',
    '-original',
    '+changed',
    '*** Update File: source',
    '*** Move to: nested/dest',
    '@@',
    '-original',
    '+moved',
    '*** Update File: rename',
    '*** Move to: new-name'
  ]);
  assert.equal(result.outcome, 'ok', result.text);
  assert.deepEqual(
    changes.map(({ operation, filePath, previousPath }) => [operation, filePath, previousPath]),
    [
      ['write', file('new'), undefined],
      ['delete', file('old'), undefined],
      ['edit', file('doc'), undefined],
      ['move', file('nested/dest'), file('source')],
      ['move', file('new-name'), file('rename')]
    ]
  );
  assert.deepEqual(actions, []);
  assert.equal(fs.readFileSync(file('nested/dest'), 'utf8'), 'moved\n');
  assert.equal(fs.existsSync(file('old')), false);
  const txId = changes[0].review.transactionId;
  assert.ok(txId);
  for (const change of changes) {
    assert.equal(change.review.transactionId, txId);
    assert.equal(review(change).canRevert, true);
  }
  const restored = ledger.rollback(txId, { requireSealedFiles: true });
  assert.equal(restored.ok, true, restored.summary);
  for (const name of ['doc', 'old', 'source', 'rename'])
    assert.equal(fs.readFileSync(file(name), 'utf8'), 'original\n');
  for (const name of ['new', 'nested/dest', 'new-name']) assert.equal(fs.existsSync(file(name)), false);
});

test('partial approval captures only accepted lines and requires a decision for a pure rename', async () => {
  const { file, patch, started, changes, review } = tools();
  fs.writeFileSync(file('doc'), 'one\ntwo\n');
  fs.writeFileSync(file('keep'), 'original');
  const result = await patch(
    [
      '*** Update File: doc',
      '@@',
      '-one',
      '+changed',
      '@@',
      '-two',
      '+no',
      '*** Update File: keep',
      '*** Move to: renamed',
      '*** Delete File: missing'
    ],
    {},
    {
      authorizePatchHunks: async ({ hunks }) => {
        assert.equal(hunks.length, 4);
        assert.match(hunks[2].rawDiff, /Move to: renamed/);
        return { 'hunk-1': { action: 'accept' }, 'hunk-2': { action: 'reject' } };
      }
    }
  );
  assert.equal(result.outcome, 'ok', result.text);
  assert.deepEqual(started, [file('doc')]);
  assert.equal(fs.readFileSync(file('doc'), 'utf8'), 'changed\ntwo\n');
  assert.equal(changes.length, 1);
  assert.equal(review(changes[0]).additions, 1);
  assert.equal(fs.existsSync(file('renamed')), false);
  const move = ['*** Update File: keep', '*** Move to: renamed'];
  const accepted = await patch(
    move,
    {},
    {
      authorizePatchHunks: async ({ hunks }) => {
        assert.equal(hunks.length, 1);
        return { [hunks[0].id]: { action: 'accept' } };
      }
    }
  );
  assert.equal(accepted.outcome, 'ok', accepted.text);
  assert.equal(changes[1].operation, 'move');
  assert.equal(changes[1].previousPath, file('keep'));
  assert.equal(fs.readFileSync(file('renamed'), 'utf8'), 'original');
});

test('dry-run, refused, and invalid patches do not start snapshots or publish file changes', async () => {
  const { patch, file, changes, started } = tools();
  const add = ['*** Add File: first', '+text'];
  assert.equal((await patch(add, { dryRun: true })).outcome, 'ok');
  assert.equal((await patch(add, {}, { authorizePatchHunks: async () => null })).outcome, 'blocked');
  assert.equal((await patch([...add, '*** Delete File: missing'])).outcome, 'blocked');
  assert.deepEqual(started, []);
  assert.deepEqual(changes, []);
  assert.equal(fs.existsSync(file('first')), false);
});

test('a failed second write preserves the racing file and publishes only the first change', async () => {
  const { patch, file, changes, review, ledger } = tools();
  const other = file('other');
  await assert.rejects(
    patch(
      ['*** Add File: first', '+one', '*** Add File: other', '+two'],
      {},
      {
        onPlannedEdits: () => fs.writeFileSync(other, 'user')
      }
    ),
    { code: 'EEXIST' }
  );
  assert.equal(fs.readFileSync(other, 'utf8'), 'user');
  assert.equal(fs.readFileSync(file('first'), 'utf8'), 'one\n');
  assert.deepEqual(
    changes.map((change) => change.filePath),
    [file('first')]
  );
  assert.equal(review(changes[0]).canRevert, true);
  const result = ledger.rollback(changes[0].review.transactionId, { requireSealedFiles: true });
  assert.equal(result.ok, false);
  assert.equal(fs.readFileSync(other, 'utf8'), 'user');
  assert.equal(fs.readFileSync(file('first'), 'utf8'), 'one\n');
});

test('memory and to-do tools bind undo actions to their own transaction IDs', async () => {
  const { context, actions, ledger } = tools();
  await executeBuiltinTool('todo_ops', { action: 'add', title: '备忘' }, context);
  await executeBuiltinTool('memory_ops', { action: 'save', content: '常用偏好' }, context);
  assert.equal(actions.length, 2);
  assert.notEqual(actions[0].id, actions[1].id);
  const undone = [];
  assert.equal(ledger.rollback(actions[0].id, { deleteTodo: (id) => undone.push(id) }).ok, true);
  assert.deepEqual(undone, ['todo-id']);
  assert.equal(ledger.rollback(actions[1].id, { deleteMemory: (id) => undone.push(id) }).ok, true);
  assert.deepEqual(undone, ['todo-id', 'memory-id']);
});

test('stale edits and deletes cannot overwrite an intervening user change', async () => {
  const { file, patch, context, changes, started } = tools();
  const target = file('doc');
  fs.writeFileSync(target, 'first\n');
  const replace = () => fs.writeFileSync(target, 'modified outside this task\n');
  await assert.rejects(
    executeBuiltinTool(
      'edit_file',
      { path: target, target: 'first', replacement: 'updated' },
      { ...context, onPlannedEdits: replace }
    ),
    /目标已变化/
  );
  assert.equal(fs.readFileSync(target, 'utf8'), 'modified outside this task\n');
  fs.writeFileSync(target, 'first\n');
  await assert.rejects(
    patch(['*** Add File: new', '+new', '*** Delete File: doc'], {}, { onPlannedEdits: replace }),
    /目标已变化/
  );
  assert.equal(fs.readFileSync(target, 'utf8'), 'modified outside this task\n');
  assert.equal(fs.existsSync(file('new')), false);
  assert.deepEqual(changes, []);
  assert.deepEqual(started, []);
});

test('an interrupted move publishes only the successful source edit and preserves the occupied destination', () => {
  const { file, read } = fixture('before\n');
  const workspaceDir = path.dirname(file);
  const dest = path.join(workspaceDir, 'renamed');
  const changes = [];
  assert.throws(
    () =>
      applyCodexPatch(
        [
          '*** Begin Patch',
          '*** Update File: doc.txt',
          '*** Move to: renamed',
          '@@',
          '-before',
          '+after',
          '*** End Patch'
        ].join('\n'),
        {
          workspaceDir,
          onBeforeChange: () => (change) => changes.push(change),
          onBeforeFileWrite: () => fs.writeFileSync(dest, 'different file')
        }
      ),
    /目标已存在/
  );
  assert.deepEqual(changes, [{ operation: 'edit', filePath: file }]);
  assert.equal(read(), 'after\n');
  assert.equal(fs.readFileSync(dest, 'utf8'), 'different file');
});

test('approval applies the exact reviewed path, even in folders literally named a or b', async () => {
  const { file, patch, context, changes } = tools();
  fs.mkdirSync(file('a'));
  fs.mkdirSync(file('b'));
  for (const target of ['doc', 'a/doc', 'b/doc']) fs.writeFileSync(file(target), 'before\n');
  const accepted = {
    authorizePatchHunks: async ({ hunks }) => ({ [hunks[0].id]: { action: 'accept' } })
  };
  const direct = await patch(['*** Update File: a/doc', '@@', '-before', '+A'], {}, accepted);
  assert.equal(direct.outcome, 'ok', direct.text);
  const unified = await executeBuiltinTool(
    'apply_patch',
    { patch: '--- a/b/doc\n+++ b/b/doc\n@@ -1 +1 @@\n-before\n+B' },
    { ...context, ...accepted }
  );
  assert.equal(unified.outcome, 'ok', unified.text);
  assert.deepEqual(
    changes.map((item) => item.filePath),
    [file('a/doc'), file('b/doc')]
  );
  assert.equal(fs.readFileSync(file('doc'), 'utf8'), 'before\n');
  assert.equal(fs.readFileSync(file('a/doc'), 'utf8'), 'A\n');
  assert.equal(fs.readFileSync(file('b/doc'), 'utf8'), 'B\n');
});

test('natural-language undo stays on the current conversation even if another chat wrote most recently', async () => {
  const a = tools();
  const b = tools();
  const add = async (job, name) =>
    executeBuiltinTool('write_file', { path: job.file(name), content: name }, job.context);
  await add(a, 'earlier.txt');
  await add(a, 'mine.txt');
  await add(b, 'other.txt');
  const scope = (job) => ({
    messages: [{ id: 'answer' }],
    fileDiffs: job.changes.map((change) => ({ ...change, messageId: 'answer' }))
  });
  const context = { ...a.context, undoSession: scope(a) };
  const undo = (args = {}) =>
    executeBuiltinTool('undo_last_action', { action: 'rollback', ...args }, context);
  const list = await executeBuiltinTool('undo_last_action', { action: 'list' }, context);
  assert.doesNotMatch(list.text, /other\.txt/);
  assert.match(list.text, /mine\.txt/);
  assert.equal((await undo({ txId: b.changes[0].review.transactionId })).outcome, 'blocked');
  assert.equal((await undo()).outcome, 'ok');
  assert.equal(context.undoSession.fileDiffs[1].reverted, true);
  assert.equal(fs.existsSync(a.file('mine.txt')), false);
  assert.equal((await undo()).outcome, 'blocked');
  assert.equal(fs.readFileSync(b.file('other.txt'), 'utf8'), 'other.txt');
  assert.equal(fs.readFileSync(a.file('earlier.txt'), 'utf8'), 'earlier.txt');
});
