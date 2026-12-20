const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-turn-patch-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
const bundle = path.join(scratch, 'turn-patch.cjs');
buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/store/turnPatch.ts')],
  bundle: true,
  platform: 'node',
  outfile: bundle
});
const { buildTurnPatch } = require(bundle);

function roundTrip(files) {
  const repo = fs.mkdtempSync(path.join(scratch, 'repo-'));
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = path.join(scratch, 'empty.gitconfig');
  function git(args, input) {
    execFileSync('git', args, { cwd: repo, input, env, stdio: 'pipe' });
  }
  git(['init', '-q']);
  git(['config', 'core.autocrlf', 'false']);
  for (const { path: name, before, beforeMode } of files) {
    if (!before) continue;
    const target = path.join(repo, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, before, { mode: beforeMode === '100755' ? 0o755 : 0o644 });
  }
  git(['add', '--all']);
  function check(side) {
    for (const file of files) {
      const target = path.join(repo, file.path);
      const bytes = file[side];
      assert.equal(fs.existsSync(target), bytes !== undefined, file.path);
      if (!bytes) continue;
      assert.deepEqual(fs.readFileSync(target), bytes, file.path);
      if (process.platform === 'win32') continue;
      const executable = Boolean(fs.statSync(target).mode & 0o100);
      assert.equal(executable, file[side + 'Mode'] === '100755', file.path);
    }
  }
  const patch = buildTurnPatch(files);
  git(['apply', '--check', '-'], patch);
  check('before');
  git(['apply', '-'], patch);
  check('after');
  git(['apply', '--reverse', '--check', '-'], patch);
  check('after');
  git(['apply', '--reverse', '-'], patch);
  check('before');
  return patch;
}

test('git apply and reverse preserve UTF-8, mixed CR/LF, BOM, spaces and an unterminated last line', () => {
  const unchanged = Array.from({ length: 20 }, (_, i) => '第 ' + i + ' 行\r\n').join('');
  const patch = roundTrip([
    {
      path: '资料/一 份 🌿.txt',
      before: Buffer.from('\ufeff开头\r\n' + unchanged + '旧尾\r'),
      after: Buffer.from('首行\r\r\n' + unchanged + '\t新尾   ')
    },
    {
      path: 'nested/with space.txt',
      before: Buffer.from('甲\n乙\n'),
      after: Buffer.from('\ufeff甲\n乙\r\r\n丙\r\n')
    },
    { path: 'old.txt', before: Buffer.from('unchanged') },
    { path: 'new.txt', after: Buffer.from('unchanged') },
    { path: 'already.txt', before: Buffer.from('一致'), after: Buffer.from('一致') }
  ]);
  assert.equal(patch.match(/^diff --git /gm).length, 4);
  assert.equal(patch.match(/^@@ /gm).length, 5);
  assert.ok(patch.includes('\\ No newline at end of file\n'));
  assert.ok(!patch.includes('already.txt'));
});

test('Git distinguishes missing files from empty files and carries executable modes', () => {
  const patch = roundTrip([
    { path: '空 白/删除.txt', before: Buffer.alloc(0) },
    { path: 'empty file.txt', after: Buffer.alloc(0) },
    { path: 'zero.txt', before: Buffer.alloc(0), after: Buffer.from('x') },
    { path: 'clear.txt', before: Buffer.from('x'), after: Buffer.alloc(0) },
    { path: 'new script.sh', after: Buffer.from('#!/bin/sh\n'), afterMode: '100755' },
    { path: 'gone.sh', before: Buffer.from('#!/bin/sh\n'), beforeMode: '100755' },
    {
      path: 'mode only.sh',
      before: Buffer.from('no content change'),
      after: Buffer.from('no content change'),
      beforeMode: '100644',
      afterMode: '100755'
    },
    {
      path: 'edited.sh',
      before: Buffer.from('#!/bin/sh\n'),
      after: Buffer.from('readme'),
      beforeMode: '100755',
      afterMode: '100644'
    }
  ]);
  assert.ok(patch.includes('new file mode 100755\n'));
  assert.ok(patch.includes('deleted file mode 100755\n'));
  assert.ok(patch.includes('old mode 100644\nnew mode 100755\n'));
  assert.ok(patch.includes('old mode 100755\nnew mode 100644\n'));
});

test('patch-like content stays inside a single UTF-8 file', () => {
  const patch = roundTrip([
    {
      path: 'build b/diff.txt',
      before: Buffer.from('--- a/source\n+++ b/source\n@@ -1 +1 @@\n'),
      after: Buffer.from('diff --git a/other b/other\nnew file mode 100755\n\\ No newline at end of file')
    }
  ]);
  assert.equal(patch.match(/^diff --git /gm).length, 1);
});

test('unsafe, ambiguous or malformed entries make the entire patch unavailable', () => {
  const valid = { path: 'file.txt', after: Buffer.from('contents') };
  for (const file of [
    valid,
    { ...valid, path: 'File.txt' },
    { ...valid, path: 'dir/../other.txt' },
    { ...valid, path: '/other.txt' },
    { ...valid, path: '.git/config' },
    { ...valid, path: 'private-key.txt' },
    { ...valid, path: 'bad\ud800.txt' },
    { ...valid, path: 'bad\n--- a/new.txt' },
    { path: 'absent.txt' },
    { path: 'invalid', after: 'text' },
    { path: 'link', before: Buffer.alloc(0), beforeMode: '120000' },
    { path: 'invalid.txt', after: Buffer.from([0xc3, 0x28]) },
    { path: 'binary', before: Buffer.from('a\0b') }
  ])
    assert.throws(() => buildTurnPatch([valid, file]), /路径|文件|文本/);
  assert.throws(() => buildTurnPatch(null), /清单/);
  assert.equal(buildTurnPatch([]), '');
  assert.equal(buildTurnPatch([{ ...valid, before: valid.after }]), '');
});

test('patch limits account for UTF-8 bytes, all headers and all files without clipping a hunk', () => {
  const large = { path: 'a.txt', after: Buffer.from('字'.repeat(349525)) };
  assert.ok(large.after.length < 1024 * 1024);
  assert.throws(() => buildTurnPatch([large, { ...large, path: 'b.txt' }]), /2 MiB/);
  assert.throws(() => buildTurnPatch([{ ...large, after: Buffer.alloc(2 * 1024 * 1024 + 1) }]), /2 MiB/);
  assert.throws(() => buildTurnPatch([{ ...large, after: Buffer.alloc(120001, '\n') }]), /行数/);
  assert.throws(() => buildTurnPatch([{ ...large, after: Buffer.from('x\n'.repeat(4001)) }]), /范围/);
});
