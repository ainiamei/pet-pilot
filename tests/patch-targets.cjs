const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-patch-targets-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const bundle = path.join(scratch, 'patch.cjs');
buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/agent/tools/codexPatchEngine.ts')],
  outfile: bundle,
  bundle: true,
  platform: 'node',
  logLevel: 'silent'
});
const { applyCodexPatch } = require(bundle);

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
