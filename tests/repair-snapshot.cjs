const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-repair-snapshot-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
const bundle = path.join(scratch, 'bundle.cjs');
buildSync({
  stdin: {
    contents: [
      "export { repairSourceStamp } from './src/main/agent/repairSnapshot';",
      "export { prepareTextWrite } from './src/main/agent/taskChecks';"
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '..'),
    loader: 'ts'
  },
  platform: 'node',
  bundle: true,
  outfile: bundle
});
const { repairSourceStamp, prepareTextWrite } = require(bundle);

function fixture() {
  const cwd = fs.mkdtempSync(path.join(scratch, 'project-'));
  const write = (name, text = 'original') => {
    const file = path.join(cwd, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  return { cwd, write, stamp: (outputs) => repairSourceStamp(cwd, outputs) };
}

function repair(file, text) {
  const proof = prepareTextWrite(file, text);
  proof.baselineContent ??= {
    version: proof.baseline,
    sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  };
  fs.writeFileSync(file, text);
  return proof;
}

test('unobserved source, test and configuration changes invalidate the stamp without a Git index', () => {
  const { write, stamp } = fixture();
  const initial = stamp();
  assert.match(initial, /^[a-f0-9]{64}$/);
  for (const name of [
    'src/新增.tsx',
    'src/nested/code.mjs',
    'src/add.py',
    'lib.rs',
    'main.go',
    'App.swift',
    'tests/case.cjs',
    'fixtures/expected.txt',
    '__snapshots__/actual.snap',
    'package.json',
    '.eslintrc',
    'tsconfig.json',
    '.env.local',
    'pyproject.toml',
    'settings.yaml',
    'Cargo.lock',
    'go.sum'
  ]) {
    const file = write(name);
    const before = stamp();
    assert.notEqual(before, initial, name);
    write(name, 'modified by another editor');
    assert.notEqual(stamp(), before, name);
    fs.unlinkSync(file);
    assert.equal(stamp(), initial, name);
  }
  const before = write('source.js');
  const previous = stamp();
  fs.renameSync(before, write('replacement.js'));
  assert.notEqual(stamp(), previous);
});

test('build output, generated logs and nested dependencies do not invalidate a check', () => {
  const { write, stamp } = fixture();
  write('src/main.ts');
  const previous = stamp();
  for (const name of [
    'dist/main.js',
    'packages/ui/node_modules/a/index.js',
    'out/test.cjs',
    'build/output.json',
    'coverage/result.json',
    'target/debug/config.toml',
    '.next/index.js',
    '.git/HEAD',
    '.venv/a.py',
    'runs.txt',
    'build.log',
    'tsconfig.tsbuildinfo'
  ])
    write(name);
  assert.equal(stamp(), previous);
});

test('checkpointed edits reproduce the original stamp, without masking an unrelated external change', () => {
  const { write, stamp } = fixture();
  const a = write('src/a.ts');
  const b = write('src/b.ts');
  write('src/c.ts');
  const before = stamp();
  const outputs = [repair(b, 'changed b'), repair(a, 'changed a')];
  assert.notEqual(stamp(), before);
  assert.equal(stamp(outputs), before);
  const resumed = JSON.parse(JSON.stringify(outputs.reverse()));
  assert.equal(stamp(resumed), before);
  write('src/c.ts', 'unplanned change');
  assert.notEqual(stamp(resumed), before);
});

test('a canonical cwd accepts repair proofs recorded through a system directory alias', () => {
  const { cwd, write } = fixture();
  write('src/code.ts');
  const root = fs.realpathSync.native(cwd);
  const alias = path.join(fixture().cwd, 'alias');
  fs.symlinkSync(scratch, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const before = repairSourceStamp(root);
  const output = repair(path.join(alias, path.basename(cwd), 'src/code.ts'), 'fixed');
  assert.equal(repairSourceStamp(root, [output]), before);
});

test('coarse timestamps preserve the original digest and detect same-size external edits', (t) => {
  const { write, stamp } = fixture();
  const source = write('source.js', 'old');
  const ino = fs.lstatSync(source, { bigint: true }).ino;
  for (const method of ['lstatSync', 'fstatSync']) {
    const original = fs[method];
    t.mock.method(fs, method, (...args) => {
      const info = original(...args);
      if (info?.ino === ino) {
        info.mtimeNs = 1000000n;
        info.ctimeNs = 2000000n;
      }
      return info;
    });
  }
  const before = stamp();
  const output = repair(source, 'new');
  assert.notEqual(stamp(), before);
  assert.equal(stamp([output]), before);
  assert.throws(() => stamp([{ ...output, baselineContent: undefined }]), /修复前/);
  assert.throws(
    () => stamp([{ ...output, baselineContent: { ...output.baselineContent, version: 'wrong' } }]),
    /修复前/
  );
});

test('a missing, linked, duplicate or unrecognised edit cannot be silently excluded', () => {
  const { write, stamp } = fixture();
  const file = write('source.js');
  const output = repair(file, 'fixed');
  assert.throws(() => stamp([output, output]), /修复前/);
  assert.throws(() => stamp([{ ...output, baseline: null }]), /修复前/);
  assert.throws(() => stamp([{ ...output, path: path.join(scratch, 'other.js') }]), /源码路径/);
  fs.unlinkSync(file);
  assert.throws(() => stamp([output]), /源码路径/);
  const outside = fixture().write('outside.js');
  fs.linkSync(outside, file);
  assert.throws(() => stamp([output]), /链接/);
  fs.unlinkSync(file);
  if (process.platform !== 'win32') {
    fs.symlinkSync(outside, file);
    assert.throws(() => stamp([output]), /链接/);
  }
});

test('directory links and incomplete listings never yield a stamp', () => {
  const { cwd, stamp } = fixture();
  const link = path.join(cwd, 'other');
  fs.symlinkSync(fixture().cwd, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => stamp(), /链接/);
  assert.throws(() => repairSourceStamp(link), /链接/);
  fs.unlinkSync(link);
  fs.mkdirSync(path.join(cwd, 'a/'.repeat(33)), { recursive: true });
  assert.throws(() => stamp(), /项目过大/);
});
