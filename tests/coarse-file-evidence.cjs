const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-coarse-file-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
const bundle = path.join(scratch, 'evidence.cjs');
buildSync({
  stdin: {
    contents: [
      "export { fileVersion, prepareFileOutput, prepareTextWrite, verifyTaskChecks } from './src/main/agent/taskChecks';",
      "export { recordPlannedEdits } from './src/main/agent/editEvidence';",
      "export { applyCodexPatch, guardEditTarget } from './src/main/agent/tools/codexPatchEngine';"
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '..'),
    loader: 'ts'
  },
  outfile: bundle,
  bundle: true,
  platform: 'node',
  external: ['electron'],
  logLevel: 'silent'
});
const {
  fileVersion,
  prepareFileOutput,
  prepareTextWrite,
  verifyTaskChecks,
  recordPlannedEdits,
  applyCodexPatch,
  guardEditTarget
} = require(bundle);

// Model several writes in one filesystem tick without depending on wall-clock timing.
// Keep the inode, size and file bytes real, including reads through an open descriptor.
function fixture(t) {
  const workspaceDir = fs.mkdtempSync(path.join(scratch, 'case-'));
  const file = path.join(workspaceDir, 'amount.txt');
  const write = (amount) => fs.writeFileSync(file, amount + '\n');
  write('1');
  const original = fs.statSync(file, { bigint: true });
  const tick = (original.mtimeNs / 1_000_000_000n) * 1_000_000_000n;
  function coarse(info) {
    if (info?.dev === original.dev && info.ino === original.ino) {
      info.mtimeNs = tick;
      info.ctimeNs = tick;
    }
    return info;
  }
  for (const method of ['statSync', 'lstatSync', 'fstatSync']) {
    const read = fs[method];
    t.mock.method(fs, method, (...args) => coarse(read(...args)));
  }
  for (const method of ['stat', 'lstat']) {
    const read = fs.promises[method];
    t.mock.method(fs.promises, method, async (...args) => coarse(await read(...args)));
  }
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args);
    if (args[0] === file) {
      const stat = handle.stat.bind(handle);
      t.mock.method(handle, 'stat', async (...options) => coarse(await stat(...options)));
    }
    return handle;
  });

  const version = () => fileVersion(fs.statSync(file, { bigint: true }));
  const initial = version();
  const checkpoint = {};
  const requirements = { outputs: [], minimumOutputs: 0, preserve: [], effects: [] };
  function plan(amount) {
    const edits = [{ path: file, content: amount + '\n' }];
    recordPlannedEdits(checkpoint, requirements, edits, (target) => assert.equal(target, file));
    assert.equal(checkpoint.fileOutputs.length, 1);
    return checkpoint.fileOutputs[0];
  }
  async function verify(check, expected) {
    assert.equal(version(), initial, 'the simulated metadata must be indistinguishable');
    const saved = JSON.parse(JSON.stringify(check));
    assert.deepEqual(await verifyTaskChecks([saved], {}), [expected]);
  }
  return { workspaceDir, file, write, plan, verify, version };
}

for (const mode of ['direct write', 'planned edit']) {
  test(mode + ' requires both a change and the requested bytes in one filesystem tick', async (t) => {
    const f = fixture(t);
    const prepare = (value) =>
      mode === 'direct write' ? prepareTextWrite(f.file, value + '\n') : f.plan(value);
    await f.verify(await prepare('1'), false);
    const check = await prepare('7');
    await f.verify(check, false);
    f.write('9');
    await f.verify(check, false);
    f.write('7');
    await f.verify(check, true);
    f.write('8');
    await f.verify(check, false);
  });
}

test('a matching readback cannot substitute for missing, mismatched or corrupt write evidence', async (t) => {
  const f = fixture(t);
  const declared = await prepareFileOutput(f.file, '7\n');
  const planned = await prepareTextWrite(f.file, '7\n');
  assert.equal(planned.baselineContent.version, f.version());
  f.write('7');
  await f.verify(declared, false);
  await f.verify({ ...planned, baselineContent: undefined }, false);
  await f.verify({ ...planned, baselineContent: { ...planned.baselineContent, version: 'other' } }, false);
  await f.verify({ ...planned, baselineContent: { ...planned.baselineContent, sha256: 'truncated' } }, false);
  await f.verify(planned, true);
});

test('later planned edits retain the original baseline even when reverting to the original bytes', async (t) => {
  const f = fixture(t);
  const change = f.plan('7');
  f.write('7');
  await f.verify(change, true);
  const revert = f.plan('1');
  f.write('1');
  await f.verify(revert, false);
});

test('edits that return to the original size still compare against the original bytes', async (t) => {
  const f = fixture(t);
  f.plan('42');
  f.write('42');
  const corrected = f.plan('7');
  f.write('7');
  await f.verify(corrected, true);
});

test('a write larger than the diff preview still checks the entire original file', async (t) => {
  const f = fixture(t);
  const header = 'x'.repeat(2 * 1024 * 1024);
  f.write(header + '1');
  const guard = guardEditTarget(f.file);
  const check = prepareTextWrite(f.file, header + '7\n');
  f.write(header + '9');
  assert.throws(guard, /变化|变更|重新读取/);
  assert.deepEqual(await verifyTaskChecks([check], {}), [false]);
  f.write(header + '7');
  assert.deepEqual(await verifyTaskChecks([check], {}), [true]);
});

test('a same-size edit invalidates a guard even when both timestamps match', (t) => {
  const f = fixture(t);
  const version = f.version();
  const guard = guardEditTarget(f.file);
  assert.doesNotThrow(guard);
  f.write('9');
  assert.equal(f.version(), version);
  assert.throws(guard, /变化|变更|重新读取/);
});

test('a patch cannot overwrite a same-size user edit made while recording backups', (t) => {
  const f = fixture(t);
  const version = f.version();
  let backups = 0;
  let committed = 0;
  const patch = ['*** Begin Patch', '*** Update File: amount.txt', '@@', '-1', '+7', '*** End Patch'].join(
    '\n'
  );
  const apply = () =>
    applyCodexPatch(patch, {
      workspaceDir: f.workspaceDir,
      onBeforeChange: () => () => committed++,
      onBeforeFileWrite(target) {
        assert.equal(target, f.file);
        backups++;
        f.write('9');
      }
    });
  assert.throws(apply, /变化|变更|重新读取/);
  assert.equal(f.version(), version);
  assert.equal(backups, 1);
  assert.equal(committed, 0);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '9\n');
});
