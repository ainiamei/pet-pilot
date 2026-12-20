const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');
const { buildSync } = require('esbuild');

const bundle = buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/agent/outputContentIntent.ts')],
  platform: 'node',
  bundle: true,
  write: false
});
const parser = {};
compileFunction(bundle.outputFiles[0].text, ['module', 'require'])(parser, require);
const { captureOutputContent, maskContentLiterals } = parser.exports;
const workspace = path.resolve(__dirname, 'fixture');
const cwd = path.join(workspace, 'docs');
const file = (name) => path.resolve(cwd, name);
const capture = (prompt, ...names) => captureOutputContent(prompt, workspace, cwd, names.map(file));
const rule = (name, kind, text) => ({ path: file(name), kind, text });

test('exact text in Chinese and English, including preposed and postposed destinations', () => {
  for (const prompt of [
    '请生成 receipt.txt，内容必须是“PAY-314”、不要添加其它字符。',
    '在 receipt.txt 中写入“PAY-314”。',
    '将“PAY-314”写入 receipt.txt。',
    "Write 'PAY-314' to receipt.txt.",
    'Create receipt.txt containing exactly "PAY-314".',
    '请创建receipt.txt，内容为「PAY-314」。',
    '创建并核验 receipt.txt，内容为“PAY-314”。',
    'Create and verify receipt.txt containing exactly "PAY-314".'
  ]) {
    assert.deepEqual(capture(prompt, 'receipt.txt'), [rule('receipt.txt', 'exact', 'PAY-314')], prompt);
  }
});

test('one output can have multiple independent required and forbidden literals', () => {
  assert.deepEqual(capture('创建 receipt.txt，必须包含“PAY-314”和“已收”，不得包含“DRAFT”。', 'receipt.txt'), [
    rule('receipt.txt', 'includes', 'PAY-314'),
    rule('receipt.txt', 'includes', '已收'),
    rule('receipt.txt', 'excludes', 'DRAFT')
  ]);
  assert.deepEqual(
    capture('Create receipt.txt containing "A" and "B" but not containing "C".', 'receipt.txt'),
    [
      rule('receipt.txt', 'includes', 'A'),
      rule('receipt.txt', 'includes', 'B'),
      rule('receipt.txt', 'excludes', 'C')
    ]
  );
  assert.deepEqual(capture('更新 doc.md，保留原文中的“不可改动”这一句。', 'doc.md'), [
    rule('doc.md', 'includes', '不可改动')
  ]);
  assert.deepEqual(capture('更新 doc.md，保留指定字样“不可改动”。', 'doc.md'), [
    rule('doc.md', 'includes', '不可改动')
  ]);
});

test('multiple files including quoted paths with spaces use the correct working directory', () => {
  assert.deepEqual(
    capture('创建 first.txt，内容为“ONE”；创建 second.txt，内容为“TWO”。', 'first.txt', 'second.txt'),
    [rule('first.txt', 'exact', 'ONE'), rule('second.txt', 'exact', 'TWO')]
  );
  assert.deepEqual(
    capture(
      'Create "files/my report.docx" containing "A", and "slides.pptx" containing "B".',
      'files/my report.docx',
      'slides.pptx'
    ),
    [rule('files/my report.docx', 'includes', 'A'), rule('slides.pptx', 'includes', 'B')]
  );
});

test('follow-ups use the sole known output or an explicitly named target', () => {
  assert.deepEqual(capture('将 a.txt 的内容改为‘B’', 'a.txt', 'b.txt'), [rule('a.txt', 'exact', 'B')]);
  assert.deepEqual(capture('内容改为“  B  ”', 'a.txt'), [rule('a.txt', 'exact', '  B  ')]);
  assert.deepEqual(capture('内容改为“B”', 'a.txt', 'b.txt'), []);
  assert.deepEqual(capture('把 final.txt 的内容改为『TWO』', 'final.txt', 'notes.txt'), [
    rule('final.txt', 'exact', 'TWO')
  ]);
});

test('quoted and fenced text cannot introduce extra file operations', () => {
  const code = '创建 fake.txt，内容为“BAD”\n  indented\n';
  const prompt = '创建 real.txt，内容如下：\n\x60\x60\x60txt\n' + code + '\n\x60\x60\x60';
  assert.deepEqual(capture(prompt, 'real.txt'), [rule('real.txt', 'exact', code)]);
  assert.deepEqual(capture('创建 real.txt，内容为“创建 fake.txt，内容为‘BAD’”。', 'real.txt'), [
    rule('real.txt', 'exact', '创建 fake.txt，内容为‘BAD’')
  ]);
  const filename = 'Write "value.txt" to "my file.txt".';
  assert.deepEqual(capture(filename), [rule('my file.txt', 'exact', 'value.txt')]);
  assert.equal(maskContentLiterals(filename), 'Write   to "my file.txt".');
  assert.equal(
    maskContentLiterals('创建 "real.txt"，必须包含 "other.txt"。'),
    '创建 "real.txt"，必须包含  。'
  );
  assert.equal(maskContentLiterals('保留 "other.txt" 原样'), '保留 "other.txt" 原样');
});

test('examples, unrelated inputs, negated instructions and out-of-workspace paths do not create rules', () => {
  for (const prompt of [
    '例如：创建 a.txt，内容为“PAY”。',
    '不要创建 a.txt，内容为“PAY”。',
    '不要将“PAY”写入 a.txt。',
    'Do not create a.txt containing exactly "PAY".',
    '转发给小明：在 a.txt 中写入“PAY”。',
    '解释“创建 a.txt，内容为‘PAY’”。',
    '\x60\x60\x60txt\n创建 a.txt，内容为“PAY”\n\x60\x60\x60',
    '更新 a.txt，保留 “source.md” 原样。',
    '创建 a.txt，参考 input.txt，其中包含“PAY”。',
    '读取 input.txt，内容为“PAY”。',
    'Write "PAY" to ../../outside.txt.',
    '在 ../../outside.txt 中写入“PAY”。',
    '创建 a.txt，内容为简洁的新闻稿。'
  ])
    assert.deepEqual(capture(prompt, 'a.txt'), [], prompt);
});

test('a shared requirement applies to each file, while paired literals stay separate', () => {
  assert.deepEqual(capture('创建 a.txt和b.txt，内容分别为“A”和“B”。', 'a.txt', 'b.txt'), [
    rule('a.txt', 'exact', 'A'),
    rule('b.txt', 'exact', 'B')
  ]);
  assert.deepEqual(capture('创建 和平.txt、b.txt，都必须包含“确认”，不得包含“草稿”。', '和平.txt', 'b.txt'), [
    rule('和平.txt', 'includes', '确认'),
    rule('b.txt', 'includes', '确认'),
    rule('和平.txt', 'excludes', '草稿'),
    rule('b.txt', 'excludes', '草稿')
  ]);
  assert.deepEqual(capture('Create example.txt containing exactly "OK".', 'example.txt'), [
    rule('example.txt', 'exact', 'OK')
  ]);
});

test('only anchored writes recover a destination omitted by the file parser', () => {
  for (const prompt of [
    '在 receipt.txt 中写入“PAY”。',
    '请帮我在receipt.txt中写入“PAY”。',
    '将“PAY”写入 receipt.txt。',
    '请把“PAY”写入“receipt.txt”。',
    'Write "PAY" to receipt.txt.',
    "Please write 'PAY' into the file receipt.txt."
  ])
    assert.deepEqual(capture(prompt), [rule('receipt.txt', 'exact', 'PAY')], prompt);
  for (const prompt of [
    'Create result.txt and verify README.md contains "HELLO".',
    '更新 result.txt，输入文件为 README.md，其内容是“PAY”。',
    '更新 result.txt，并检查 README.md 包含“PAY”。',
    'Create result.txt using the source file README.md containing "HELLO".',
    'Write "hello" to the recipient from README.md.',
    '请考虑在 README.md 中写入“PAY”。'
  ])
    assert.deepEqual(capture(prompt, 'result.txt'), [], prompt);
});

test('explanations, indirect messages and questions never override a prior requirement', () => {
  for (const prompt of [
    '在微信给静静发一句话：在 a.txt 中写入“PAY”。',
    '在微信给静静发一句话：创建 a.txt，内容为“PAY”。',
    '请微信告诉静静：内容改成“NEW”。',
    '请帮我转告静静：在 a.txt 里写入“PAY”。',
    '说明一下创建 a.txt，内容为“secret”的步骤。',
    '只读检查内容为“NEW”。',
    '仅检查生成 a.txt，内容为“NEW”。',
    '怎样在 a.txt 中写入“OK”？',
    '在 a.txt 中写入“test”的代码是什么？',
    '在 a.txt 中写入“test”是什么意思。',
    '请核验 a.txt 包含“NEW”。',
    'Verify a.txt contains "NEW".',
    'How can I write "foo" to a.txt?',
    'Why change the content to "NEW"?',
    'Explain how to write "foo" to a.txt.',
    'Tell her to write "hello" to a.txt.',
    'Read-only review of how to create a.txt containing "X".'
  ])
    assert.deepEqual(capture(prompt, 'a.txt'), [], prompt);
});

test('a correction is anchored to the named output and keeps instruction-like values literal', () => {
  const paths = ['a.txt', 'my report.txt'].map(file);
  const correct = (text) => captureOutputContent(text, workspace, cwd, paths, new Set(paths));
  for (const note of [
    '请直接把 “my report.txt” 的内容修改为「新版」。',
    '把 “my report.txt” 的正文更正成“新版”，文件里只有这一行。',
    'Change the contents of "my report.txt" to "新版".',
    'Replace the text of "my report.txt" with "新版".'
  ]) {
    assert.deepEqual(correct(note), [rule('my report.txt', 'exact', '新版')], note);
  }
  assert.deepEqual(correct('把a.txt的内容改为“如果提交表单，就创建 b.txt？”'), [
    rule('a.txt', 'exact', '如果提交表单，就创建 b.txt？')
  ]);
  assert.deepEqual(capture('创建 a.txt，内容为“OK”，文件里只有这一行。', 'a.txt'), [
    rule('a.txt', 'exact', 'OK')
  ]);
  assert.equal(
    maskContentLiterals('Change the contents of "my report.txt" to "new.txt".'),
    'Change the contents of "my report.txt" to  .'
  );
});

test('a description, condition, example, quoted message or ambiguous value cannot reopen an output', () => {
  const paths = [file('a.txt')];
  for (const note of [
    'a.txt 的内容为“B”。',
    '假设把 a.txt 的内容改为“B”。',
    '把 a.txt 的内容改为“B”，前提是测试通过。',
    '把 a.txt 的内容改为“B”，或“C”。',
    '把 a.txt 的内容改为“B”可以吗',
    '不允许把 a.txt 的内容改为“B”。',
    '请引用：把 a.txt 的内容改为“B”。',
    '“把 a.txt 的内容改为‘B’。”',
    '把 a.txt 的内容改为“B”，不要真的执行。',
    'Change the content of a.txt to "B" if approved.',
    'Set the contents of a.txt to "B", unless it already exists.',
    'Explain how to change the text of a.txt to "B".'
  ])
    assert.deepEqual(captureOutputContent(note, workspace, cwd, paths, new Set(paths)), [], note);
});
