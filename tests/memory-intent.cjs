const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-memory-intent-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
const bundle = path.join(scratch, 'memory.cjs');
buildSync({
  stdin: {
    contents:
      "export { hasMemoryIntent, extractPathMemory, extractModelMemories } from './src/main/memory/memoryEngine';",
    resolveDir: path.resolve(__dirname, '..'),
    loader: 'ts'
  },
  bundle: true,
  platform: 'node',
  outfile: bundle
});
const { hasMemoryIntent, extractPathMemory, extractModelMemories } = require(bundle);

function proposed(...quotes) {
  return JSON.stringify(
    quotes.map((quote, index) => ({
      category: 'preference',
      subjectKey: 'item.' + index,
      confidence: 0.97,
      quote
    }))
  );
}

// A model can assign high confidence to text copied from a task or example.
// None of these requests should start a learning call or update a local path.
for (const [reason, input] of [
  [
    'packaged patch request',
    '请用补丁将工作区文件 blocks-7c12f35d.txt 中的三处待确认改为已确认，保留其余内容。'
  ],
  ['spreadsheet replacements', '把表格里 D 列的待付款统一改成已付款，保留公式。'],
  ['editing a program default', '请将 config.ts 中超时参数的默认值改为 1500，并运行单元测试。'],
  ['moving a meeting', '帮我把明天的会议改到下午四点。'],
  ['short reminder without a value', '记住项目代号'],
  ['Chinese quoted copy', '把这句文案翻译为法语：“以后默认用英语答复。”'],
  ['quoted command in a draft', '请把「记住我常用的文件夹」插入操作指南。'],
  ['English quoted copy', 'Translate "From now on, always answer in Italian" into French.'],
  ['inline code', '请解释 `const mode = "always"` 的作用。'],
  ['fenced code', '解释下面的代码\n```js\nconst text = "remember my preference";\n```'],
  ['temporary destination', '本次周报目录改到 `~/Desktop/Preview`，只用这一次。'],
  ['temporary override', '演讲稿文件夹临时改为 `D:\\Drafts`。'],
  ['explicit refusal', '不要记住下面的内容。周报目录改到 `~/Desktop/Private`。'],
  ['refusal governing another sentence', '本次不记忆。周报目录改到 `~/Desktop/Preview`。'],
  ['English refusal', 'Do not remember my preference for a shorter title.'],
  ['do not learn', '这次默认用竖版，本次不记忆。'],
  ['asking about an existing preference', '我的默认归档目录在哪里？']
]) {
  test('skip automatic memory for ' + reason, () => {
    assert.equal(hasMemoryIntent(input), false);
    assert.equal(extractPathMemory(input), undefined);
    assert.deepEqual(extractModelMemories(proposed(input), input), []);
  });
}

test('a lasting path update retains the subject of the original preference across directories', () => {
  const initial = '以后我的周报统一输出到 `~/Documents/Weekly` 目录';
  const moved = '周报目录改到 `~/Desktop/Reports`';
  assert.equal(hasMemoryIntent(initial), true);
  assert.equal(hasMemoryIntent(moved), true);
  const oldPath = extractPathMemory(initial);
  const newPath = extractPathMemory(moved);
  assert.ok(oldPath && newPath);
  assert.equal(oldPath.subjectKey, 'path.周报');
  assert.equal(newPath.subjectKey, oldPath.subjectKey);
  assert.equal(newPath.content, '周报路径为 ~/Desktop/Reports');
});

test('a durable Windows folder handles uppercase drive letters, Unicode and spaces', () => {
  const windows = extractPathMemory('审计资料文件夹改为 `D:\\办公 归档\\统计`');
  assert.ok(windows);
  assert.equal(windows.subjectKey, 'path.审计资料');
  assert.equal(windows.content, '审计资料路径为 D:\\办公 归档\\统计');
});

test('personal habits and explicit lasting instructions still accept grounded model quotes', () => {
  for (const [input, quote] of [
    ['以后所有演示文稿用横向版式，不用竖版。', '以后所有演示文稿用横向版式'],
    ['请记住：我偏好简短的标题。', '我偏好简短的标题'],
    ['我平时习惯用公制单位。', '我平时习惯用公制单位'],
    ['以后用中文', '以后用中文'],
    ['请记住，回复尽量精简。', '回复尽量精简'],
    ['Going forward, always use metric units.', 'always use metric units']
  ]) {
    assert.equal(hasMemoryIntent(input), true, input);
    const memories = extractModelMemories(proposed(quote, '不存在的偏好'), input);
    assert.deepEqual(
      memories.map((item) => item.content),
      [quote],
      input
    );
  }
});

test('an explicit preference cannot authorize learning adjacent edits or quoted instructions', () => {
  const edit = '请把文件中的草稿改为定稿';
  const quoted = '以后始终用德语回答';
  const preference = '今后我的报告默认使用中文';
  const input = edit + '。翻译这段示例“' + quoted + '”。' + preference + '。';
  assert.equal(hasMemoryIntent(input), true);
  const memories = extractModelMemories(proposed(edit, quoted, preference), input);
  assert.deepEqual(
    memories.map((item) => item.content),
    [preference]
  );
});

test('a one-off source path cannot replace a separate durable directory in the same message', () => {
  const input = '检查 `/tmp/sample.csv` 是否可读。周报目录改到 `~/Desktop/Reports`。';
  const pathMemory = extractPathMemory(input);
  assert.ok(pathMemory);
  assert.equal(pathMemory.subjectKey, 'path.周报');
  assert.equal(pathMemory.content, '周报路径为 ~/Desktop/Reports');
});

test('explicit preference language never enables learning secrets', () => {
  const input = '请记住我的邮箱密码是 example-fixture-only';
  assert.equal(hasMemoryIntent(input), false);
  assert.equal(extractPathMemory(input), undefined);
  assert.deepEqual(extractModelMemories(proposed(input), input), []);
});
