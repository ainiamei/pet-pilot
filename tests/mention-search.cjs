const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-mentions-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
const bundle = path.join(scratch, 'mentions.cjs');
buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/agent/mentionSearch.ts')],
  platform: 'node',
  bundle: true,
  outfile: bundle
});
const { searchMentionFiles } = require(bundle);

function workspace(...files) {
  const root = fs.mkdtempSync(path.join(scratch, '中文 工程-'));
  for (const relative of files) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '', { flag: 'wx' });
  }
  return root;
}

test('mention search keeps Chinese names, spaces, punctuation, original normalization and path separators', async () => {
  const name = '前端 逻辑/方案 A，最终版.ts';
  const root = workspace(name, '前端 逻辑/方案', '前端 逻辑/方案 B.ts', '资料/Café.md');
  for (const query of [
    'file:前端 逻辑/方案 A',
    '前端 逻辑\\方案 A',
    '方案 A，最终',
    '前逻案最ts',
    '案最终版'
  ]) {
    assert.equal((await searchMentionFiles(root, query))[0], name);
  }
  const actual = fs.readdirSync(path.join(root, '资料'))[0];
  assert.deepEqual(await searchMentionFiles(root, 'cafe\u0301'), ['资料/' + actual]);
});

test('exact paths precede basenames, substrings and fuzzy matches, with deterministic limits', async () => {
  const root = workspace(
    'api.ts',
    'src/api.ts',
    'api.tsx',
    'client-api.ts',
    'api/types.ts',
    'area/previous/index.ts'
  );
  assert.deepEqual(await searchMentionFiles(root, 'API', 3), ['api.ts', 'api.tsx', 'src/api.ts']);
  assert.deepEqual(await searchMentionFiles(root, './src/api.ts', 1), ['src/api.ts']);
  assert.deepEqual(await searchMentionFiles(root, 'api.ts', 3), ['api.ts', 'src/api.ts', 'api.tsx']);
  assert.deepEqual(await searchMentionFiles(root, '', 3), ['api.ts', 'api.tsx', 'client-api.ts']);
  assert.deepEqual(await searchMentionFiles(root, 'api/', 1), ['api/types.ts']);
  assert.deepEqual(await searchMentionFiles(root, 'api', 0), []);
});

test('only eligible files in the selected workspace are returned, without cached results or symlink traversal', async () => {
  const other = workspace('other-only.ts');
  const root = workspace(
    'src/demo.ts',
    'src/密码图.png',
    'src/.ignored.ts',
    '.agents/skills/one/SKILL.md',
    'private-key.txt',
    'credentials.json',
    'secrets/example.js',
    'nested/.hidden/demo.ts',
    'Library/config.js',
    'node_modules/app/index.ts',
    'build/generated.ts',
    'dist/dist.ts',
    'target/test.ts',
    'coverage/report.html'
  );
  const link = path.join(root, 'elsewhere');
  fs.symlinkSync(other, link, process.platform === 'win32' ? 'junction' : 'dir');
  if (process.platform !== 'win32')
    fs.symlinkSync(path.join(other, 'other-only.ts'), path.join(root, 'file-link.ts'));
  assert.deepEqual(await searchMentionFiles(root, ''), ['src/demo.ts']);
  assert.deepEqual(await searchMentionFiles(root, 'other-only'), []);
  assert.deepEqual(await searchMentionFiles(link, 'other-only'), []);
  assert.deepEqual(await searchMentionFiles(other, 'other-only'), ['other-only.ts']);
  fs.renameSync(path.join(root, 'src/demo.ts'), path.join(root, 'new.ts'));
  assert.deepEqual(await searchMentionFiles(root, ''), ['new.ts']);
  for (const invalid of ['', 'relative', path.join(root, 'gone'), path.join(root, 'new.ts')]) {
    assert.deepEqual(await searchMentionFiles(invalid, ''), []);
  }
});

test('a better match beyond 1,800 entries wins, with deeper folders, a large flat directory and cancellation', async () => {
  const nested = 'x/'.repeat(10) + 'invoice.ts';
  const root = workspace(nested);
  for (let i = 0; i < 1850; i++) fs.writeFileSync(path.join(root, 'invoice.tsx-' + i), '');
  const controller = new AbortController();
  const cancelled = searchMentionFiles(root, 'invoice', 1, controller.signal);
  setImmediate(() => controller.abort());
  await assert.rejects(cancelled, { name: 'AbortError' });
  await assert.rejects(searchMentionFiles(root, '', 12, controller.signal), { name: 'AbortError' });
  assert.deepEqual(await searchMentionFiles(root, 'invoice.ts', 1), [nested]);
});
