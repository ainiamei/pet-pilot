const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');
const { buildSync } = require('esbuild');

const bundle = buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/agent/outputRepairIntent.ts')],
  platform: 'node',
  bundle: true,
  write: false
});
const parser = {};
compileFunction(bundle.outputFiles[0].text, ['module', 'require'])(parser, require);
const { permitsOutputRepair } = parser.exports;

const first = '创建 a.txt，内容为‘A’；';
const second = '创建 b.txt，内容为‘B’。';

test('explicit file creation, writes and paired or shared content authorize repair', () => {
  for (const prompt of [
    first + second,
    '创建 one.txt，内容为“ONE”；创建 two.txt，必须包含“TWO”；创建 three.md，内容为“THREE”。',
    '创建 keep.txt，内容为‘保留’；创建 note.txt，内容为‘旧版’。\n把 note.txt 的内容改为‘新版’。',
    '创建 a.txt和b.txt，内容分别为“A”和“B”。',
    '创建两个文件：a.txt 和 b.txt，内容分别为“ONE”和“TWO”。',
    '创建 a.txt，内容为“A”并创建 b.txt，内容为“B”。',
    '创建 和平.txt、b.txt，都必须包含“确认”，不得包含“草稿”。',
    '请生成 receipt.txt，内容必须是“PAY-314”、不要添加其它字符。',
    '创建 a.txt，内容为“OK”，文件里只有这一行。',
    '创建 a.txt，内容为“锁定”，只允许固定文字，不得增添其他字符。',
    '在 receipt.txt 中写入“PAY-314”。',
    '请帮我将“PAY-314”写入 receipt.txt。',
    '创建并核验 receipt.txt，必须包含“PAY-314”和“收据”，不得包含“DRAFT”。',
    'Create receipt.txt containing exactly "PAY-314".',
    'Please create and verify receipt.txt containing exactly "PAY-314".',
    'Create "files/my report.txt" containing "A", and "slides.md" containing "B".',
    'Create a.txt containing "A" and b.txt containing "B".',
    'Create a.txt containing exactly "A" and create b.txt containing exactly "B".',
    "Write 'PAY-314' into the file receipt.txt.",
    'Create one.txt containing exactly "A".\nWrite "B" to two.txt.'
  ])
    assert.equal(permitsOutputRepair(prompt), true, prompt);
});

test('ignore instruction-like words inside values, quoted filenames and code blocks', () => {
  for (const prompt of [
    '创建“如果暂停.txt”，内容为“创建 fake.txt，内容为‘BAD’。如果同意再提交？”',
    '创建 real.txt，内容如下：\n```txt\n不要创建 b.txt，内容为“BAD”\n```',
    'Create example.txt containing "Do not create it. Wait until approved?".',
    'Write "if.txt" to "my file.txt".',
    '生成 /tmp/wait-for-approval/if.txt，内容为“保留”。',
    '创建“我确认后向b.txt”，内容为“B”。',
    '创建 C:\\work\\example.txt，内容为“B”。'
  ])
    assert.equal(permitsOutputRepair(prompt), true, prompt);
});

function rejectFollowups(prompts) {
  for (const suffix of prompts) {
    for (const next of [
      suffix,
      suffix.replace('内容为‘B’', '必须包含‘B’').replace('containing exactly', 'containing')
    ]) {
      const prompt = first + next;
      assert.equal(permitsOutputRepair(prompt), false, prompt);
    }
  }
}

test('conditions, pending approvals and questions block the whole turn', () => {
  rejectFollowups([
    '如果同意再' + second,
    '如果同意，再' + second,
    '在我确认后向b.txt中写入“B”。',
    '在客户同意后b.txt中写入“B”。',
    '确认后再' + second,
    '等我确认，再' + second,
    '只有审批通过，才能' + second,
    '除非获准，才' + second,
    '假设' + second,
    second + '如果我之后确认。',
    second + '\n只有客户同意后才能创建第二份。',
    '创建 b.txt，内容为‘B’的前提是我同意。',
    '可以创建 b.txt，内容为‘B’吗',
    '能否' + second,
    '请问能不能' + second,
    '创建 b.txt，内容为‘B’？',
    'If approved, create b.txt containing exactly "B".',
    'Create b.txt containing exactly "B" after confirmation.',
    'Should we create b.txt containing exactly "B"?',
    'Could you create b.txt containing exactly "B"'
  ]);
});

test('negated requests, retractions and postponed writes block repair across notes', () => {
  rejectFollowups([
    '不要真的' + second,
    '先别' + second,
    '在确认前别向b.txt中写入“B”。',
    '把不要操作b.txt的内容改为“B”。',
    '不允许' + second,
    '禁止继续' + second,
    '暂停' + second,
    '取消' + second,
    '暂时跳过' + second,
    second + '本次别真的执行。',
    second + '\n先不要动手。',
    second + '\n保留 b.txt 不变。',
    second + '\n取消 b.txt。',
    'Do not automatically create b.txt containing exactly "B".',
    'Never create b.txt containing exactly "B".',
    'Create b.txt containing exactly "B".\nWait for my approval.'
  ]);
});

test('quoted commands, examples and relayed instructions are not write requests', () => {
  rejectFollowups([
    '示例：\n' + second,
    '请阅读：' + second,
    '转述给静静：' + second,
    '请把这句话翻译成英语：' + second,
    '“' + second + '”',
    '> ' + second,
    '`' + second + '`',
    '```txt\n' + second + '\n```',
    second + '只是举例。',
    'For reference, create b.txt containing exactly "B".',
    'Read the instruction: create b.txt containing exactly "B".'
  ]);
});

test('fail closed without both a direct request and an explicit body', () => {
  for (const prompt of [
    '',
    '创建 a.txt 和 b.txt。',
    '创建 b.txt，不得包含“草稿”。',
    '内容为“ONE”。',
    '请阅读 b.txt，内容为“B”。',
    first + '创建 b.txt，内容为\x01',
    first + '创建 b.txt，内容如下：\n```txt\nB'
  ])
    assert.equal(permitsOutputRepair(prompt), false, prompt);
});
