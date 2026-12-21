const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-file-requirements-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const bundle = path.join(scratch, 'requirements.cjs');
buildSync({
  stdin: {
    contents: `
      export * from './src/main/agent/taskRequirements';
      export {configureTaskChecks, verifyTaskChecks} from './src/main/agent/taskChecks';
    `,
    resolveDir: root,
    loader: 'ts'
  },
  outfile: bundle,
  bundle: true,
  platform: 'node',
  external: ['electron'],
  logLevel: 'silent'
});
const {
  captureTaskRequirements,
  attachRequiredOutputs,
  assessTaskRequirements,
  protectOriginalFiles,
  configureTaskChecks,
  verifyTaskChecks
} = require(bundle);

const capture = (prompt) => captureTaskRequirements(prompt, scratch, scratch);
const names = (files) =>
  files.map(({ path: file }) => path.relative(scratch, file).split(path.sep).join('/'));
const examples = [
  [
    '修改 pricing.cjs 的 subtotal 函数，让数量为 0 时小计是 0。保留原有用例，在 pricing.test.cjs 中补充单元测试覆盖零数量，然后运行 npm test。',
    ['pricing.cjs', 'pricing.test.cjs']
  ],
  ['保留原有测试，在「tests/unit price.test.ts」里补写回归用例。', ['tests/unit price.test.ts']],
  ['保留已有用例，在 billing.test.ts 中添加测试。', ['billing.test.ts']],
  ['Keep the existing tests, in pricing.test.cjs add a regression test.', ['pricing.test.cjs']],
  ['Preserve existing tests in pricing.test.cjs and add a test.', ['pricing.test.cjs']],
  ['Keep existing cases, add a new test in pricing.test.cjs.', ['pricing.test.cjs']],
  ['保留 a.ts，b.ts，在 c.test.ts 中新增测试。', ['c.test.ts'], ['a.ts', 'b.ts']],
  ['Keep a.js, b.js, in c.test.js add a new test.', ['c.test.js'], ['a.js', 'b.js']],
  ['保留 a.ts，b.ts，c.test.ts。', [], ['a.ts', 'b.ts', 'c.test.ts']],
  ['保留 a.ts，b.ts，新增 c.test.ts。', ['c.test.ts'], ['a.ts', 'b.ts']],
  ['不要修改 pricing.test.cjs，在 pricing.test.cjs 中补充单元测试。', [], ['pricing.test.cjs']],
  ['Keep pricing.test.cjs intact, add tests in other.test.cjs.', ['other.test.cjs'], ['pricing.test.cjs']],
  [
    'Keep existing tests in base.test.js unchanged and add tests in extra.test.js.',
    ['extra.test.js'],
    ['base.test.js']
  ],
  ['Keep existing tests in old.test.js and add tests in new.test.js.', ['new.test.js'], ['old.test.js']],
  ['Keep existing tests in "unit price.test.js" and add a test.', ['unit price.test.js']],

  ['修改 answer.cjs 的返回值为 42，然后运行 npm test。', ['answer.cjs']],
  ['修改 answer.cjs，保留 KEEP.md 不变。', ['answer.cjs'], ['KEEP.md']],
  ['如何运行测试？', []],
  ['请创建并检查 first-incomplete-file.txt。', ['first-incomplete-file.txt']],
  ['请创建并检查两份文件 first.txt 和 second.txt。', ['first.txt', 'second.txt'], [], 2],
  ['生成并核验两份报告。', [], [], 2],
  ['创建验收报告.md，检查old.md。', ['验收报告.md']],
  ['新建并检查两份文件：验收报告.md 和 复核清单.md。', ['验收报告.md', '复核清单.md'], [], 2],
  ['创建并检查 a.txt，并用 sample.csv 作参考。', ['a.txt']],
  ['生成并检查 a.txt，并核验old.txt。', ['a.txt']],
  ['生成并核验报告.md和明细.csv，不要覆盖旧版.md。', ['报告.md', '明细.csv'], ['旧版.md']],
  ['参照 模板.md，创建并校验「输出/甲 文件.md」和结果.json。', ['输出/甲 文件.md', '结果.json']],
  ['修改并验证 src/index.ts，然后运行 tests/main.ts。', ['src/index.ts']],
  ['生成并核验 result.json，输入文件为 samples/input.json。', ['result.json']],
  ['请只检查 old.txt，不要覆盖 old.txt。', [], ['old.txt']],
  ['仅核验已生成的 old.md，不要覆盖输入文件 data.csv。', [], ['data.csv']],
  ['只检查旧文件 old.txt，生成并验证 new.txt，不要覆盖源文件 old.txt。', ['new.txt'], ['old.txt']],
  ['仅检查生成并校验 demo.csv 的步骤。', []],
  ['先检查输入路径为 a.txt，再生成并检查 b.txt，输入路径为 c.txt。', ['b.txt']],
  ['请检查 old.txt，不要创建并检查 new.txt。', []],
  ['只读检查 old.md，解释为什么会创建并检查 a.txt。', []],
  ['如何创建并核验两个文件 x.md 和 y.md？', []],
  ['创建 a.txt 并检查 old.txt，再生成 b.txt 并核验 source.csv。', ['a.txt', 'b.txt']],
  ['创建并检查 a.txt，参照 old.txt，不要修改 keep.json。', ['a.txt'], ['keep.json']],
  ['Create and check two files a.md and b.md from template.md.', ['a.md', 'b.md'], [], 2],
  ['Generate and verify report.csv against data.csv, then validate input.csv.', ['report.csv']],
  ['Update and verify "src/check me.ts", do not overwrite src/old.ts.', ['src/check me.ts'], ['src/old.ts']],
  ['Do not create and check two files a.md and b.md.', []],
  ['Generate one.md and verify old.md. Check two.md.', ['one.md']],
  ['请创建以下文件：\nfoo.ts\nbar.ts', ['foo.ts', 'bar.ts']],
  [
    '把 src/main.ts 改为从 lib.ts 导入，更新 tests/main.ts 并说明如何测试。',
    ['src/main.ts', 'tests/main.ts']
  ],
  ['创建和平.md和计划.md，确保源文件.md不变。', ['和平.md', '计划.md'], ['源文件.md']],
  ['在 src/foo.ts 中新增一个函数，保留 src/foo.ts 中的其他函数。', ['src/foo.ts']],
  ['修复 a.ts；b.ts 不要改动。', ['a.ts'], ['b.ts']],
  ['请勿修改src/a.ts与src/b.ts，改动src/c.ts。', ['src/c.ts'], ['src/a.ts', 'src/b.ts']],
  ['Create a copy of data.csv as final.csv.', ['final.csv']],
  ['Write "Dockerfile" and "Makefile".', ['Dockerfile', 'Makefile']],
  ['Modify src/app.ts, then explain how to run tests.', ['src/app.ts']],
  [
    '创建 src/a.ts 和 src/b.ts，保留 README.md 不变，运行 npm test。',
    ['src/a.ts', 'src/b.ts'],
    ['README.md']
  ],
  [
    '请修改src/main.ts和src/util.tsx，保留src/main.test.ts不变。',
    ['src/main.ts', 'src/util.tsx'],
    ['src/main.test.ts']
  ],
  [
    '修复src/a.py中的错误，并更新tests/test_a.py，勿修改config.toml。',
    ['src/a.py', 'tests/test_a.py'],
    ['config.toml']
  ],
  ['将settings.json中的主题改为白色，保留其他字段不变。', ['settings.json']],
  [
    '修改「组件 目录/导航.tsx」及“样式 目录/导航.css”，不要覆盖“旧文件 首页.html”。',
    ['组件 目录/导航.tsx', '样式 目录/导航.css'],
    ['旧文件 首页.html']
  ],
  ['保留原始表.xlsx不变，根据输入.csv生成明细.xlsx和说明.md。', ['明细.xlsx', '说明.md'], ['原始表.xlsx']],
  [
    'Write `src/my file.rs` and "src/main.rs". Do not modify Cargo.toml or Cargo.lock.',
    ['src/my file.rs', 'src/main.rs'],
    ['Cargo.toml', 'Cargo.lock']
  ],
  [
    "Read src/create.ts and update 'apps/site/Edit file.vue' and src/edit.ts, preserving legacy.js.",
    ['apps/site/Edit file.vue', 'src/edit.ts'],
    ['legacy.js']
  ],
  [
    'Create report.md from source.csv, then update src/write.ts without changing src/index.ts.',
    ['report.md', 'src/write.ts'],
    ['src/index.ts']
  ],
  ['创建两个文件：\n- src/a.go\n- src/b.go\n读取 README.md。', ['src/a.go', 'src/b.go'], [], 2],
  ['保存结果到 output/data.json；上传附件 input.pdf。', ['output/data.json']],
  ['创建 ./out.md、out.md、../elsewhere.md 和 https://example.com/guide.md。', ['out.md']],
  ['请把 input.csv 另存为 result.csv，不要修改 input.csv。', ['result.csv'], ['input.csv']],
  ['如何修改 src/app.ts 并运行测试？', []],
  ['How do I create two files a.js and b.js?', []],
  ['只读检查 src/a.ts，解释为什么会生成 foo.txt。', []],
  ['仅举例说明如何生成示例文件，例如创建 demo.md。', []],
  ['不要生成两个文件 a.md 和 b.md，仅读取 source.md。', []],
  ['说明这段代码的作用。\n```sh\nwrite fake.ts\n```', []],
  ['在微信里给小张发送消息“请创建 example.ts”。', []],
  ['请创建 docs/result.md，内容为“如何修改 src/index.ts”。', ['docs/result.md']],
  ['请修改 src/main.ts，并参考 docs/guide.md 里的示例。', ['src/main.ts']],
  ['只创建 src/real.ts，不要创建 src/fake.ts。', ['src/real.ts']],
  ['Generate report.docx using data.csv and keep source.pdf unchanged.', ['report.docx'], ['source.pdf']]
];
for (const [prompt, outputs, preserve = [], count = 0] of examples) {
  test('file requirements — ' + prompt, async () => {
    const contract = await capture(prompt);
    assert.deepEqual(names(contract.outputs), outputs);
    assert.deepEqual(names(contract.preserve), preserve);
    assert.equal(contract.minimumOutputs, count);
  });
}

test('a compound request still requires the second file when the model checks only the first', async () => {
  const first = path.join(scratch, 'report-a.txt');
  const second = path.join(scratch, 'report-b.txt');
  const source = path.join(scratch, 'source.txt');
  fs.writeFileSync(source, 'keep');
  fs.writeFileSync(second, 'old delivery');
  const contract = await capture(
    '参照 source.txt，创建并检查两份文件 report-a.txt 和 report-b.txt，不要覆盖 source.txt。'
  );
  const checks = await configureTaskChecks(
    [{ type: 'file_output', path: 'report-a.txt', expected: 'first' }],
    scratch
  );
  attachRequiredOutputs(contract, checks);
  assert.deepEqual(names(checks), ['report-a.txt', 'report-b.txt']);
  assert.throws(() => protectOriginalFiles(contract, [source]), /阻止覆盖/);
  const assess = async () => {
    const results = await verifyTaskChecks(checks, {});
    return (await assessTaskRequirements(contract, checks, results, [], scratch)).map((row) => row.passed);
  };
  fs.writeFileSync(first, 'first');
  assert.deepEqual(await assess(), [true, false, false, true]);
  fs.unlinkSync(second);
  assert.deepEqual(await assess(), [true, false, false, true]);
  fs.writeFileSync(second, 'new delivery');
  assert.deepEqual(await assess(), [true, true, true, true]);
  fs.writeFileSync(first, 'wrong content');
  assert.deepEqual(await assess(), [false, true, false, true]);
});

test('both edits must change since the request, and the protected source is checked again', async () => {
  const files = ['alpha.ts', 'beta.ts', 'untouched.ts'].map((name) => path.join(scratch, name));
  for (const file of files) fs.writeFileSync(file, 'original');
  const contract = await capture('更新 alpha.ts 和 beta.ts，保持 untouched.ts 原样。');
  assert.deepEqual(names(contract.outputs), ['alpha.ts', 'beta.ts']);
  assert.throws(() => protectOriginalFiles(contract, [files[2]]), /阻止覆盖/);
  const checks = [];
  attachRequiredOutputs(contract, checks);
  const assess = async () => {
    const live = await verifyTaskChecks(checks, {});
    const rows = await assessTaskRequirements(contract, checks, live, [], scratch);
    return rows.map((row) => row.passed);
  };
  fs.writeFileSync(files[0], 'first edit');
  assert.deepEqual(await assess(), [true, false, true]);
  fs.writeFileSync(files[1], 'second edit');
  assert.deepEqual(await assess(), [true, true, true]);
  fs.writeFileSync(files[2], 'mutated externally');
  assert.deepEqual(await assess(), [true, true, false]);
});

test('a hard-link alias does not grant write access to a protected original', async () => {
  const source = path.join(scratch, 'protected-link.ts');
  const alias = path.join(scratch, 'alternate-name.ts');
  fs.writeFileSync(source, 'keep this');
  fs.linkSync(source, alias);
  const requirements = await capture('不要修改 protected-link.ts。');
  assert.throws(() => protectOriginalFiles(requirements, [alias]), /阻止覆盖/);
  assert.doesNotThrow(() => protectOriginalFiles(requirements, [path.join(scratch, 'new.ts')]));
});

test('two links to one artifact cannot satisfy a request for independent deliverables', async () => {
  const contract = await capture('创建两份独立的文件：first.txt 和 second.txt。');
  const [first, second] = contract.outputs.map(({ path: file }) => file);
  const checks = [];
  attachRequiredOutputs(contract, checks);
  const complete = async () => {
    const live = await verifyTaskChecks(checks, {});
    const rows = await assessTaskRequirements(contract, checks, live, [], scratch);
    return rows.every((item) => item.passed);
  };
  fs.writeFileSync(first, 'same initial contents');
  fs.linkSync(first, second);
  assert.equal(await complete(), false);
  fs.unlinkSync(second);
  fs.copyFileSync(first, second);
  assert.equal(await complete(), true);
});

test('filename-shaped contents and quoted actions never add a target or a submission', async () => {
  for (const [prompt, value] of [
    ['Write "other.txt" to answer.txt.', 'other.txt'],
    ['在 answer.txt 中写入“上传文件，提交表单”。', '上传文件，提交表单'],
    ['创建 answer.txt，内容为“在微信中给小明发送消息”。', '在微信中给小明发送消息']
  ]) {
    const contract = await capture(prompt);
    assert.deepEqual(names(contract.outputs), ['answer.txt']);
    assert.deepEqual(contract.effects, []);
    assert.deepEqual(contract.deliveries, []);
    assert.deepEqual(contract.outputContent, [
      { path: path.join(scratch, 'answer.txt'), kind: 'exact', text: value }
    ]);
  }
});

test('read back UTF-8 fully including whitespace and reject unreadable negative matches', async () => {
  const dir = fs.mkdtempSync(path.join(scratch, 'text-'));
  const file = path.join(dir, 'receipt.txt');
  const contract = await captureTaskRequirements(
    '创建 receipt.txt，内容为：\n' + '\x60\x60\x60txt\n  保留 \nA\n\x60\x60\x60' + '。不得包含“DRAFT”。',
    dir,
    dir
  );
  const read = async (value) => {
    fs.writeFileSync(file, value);
    const results = await verifyTaskChecks(contract.outputs, {});
    const rows = await assessTaskRequirements(contract, contract.outputs, results, [], dir);
    return rows.map((row) => row.passed);
  };
  assert.deepEqual(await read('  保留 \r\nA'), [true, true, true]);
  assert.deepEqual(await read('保留 \nA'), [true, false, true]);
  assert.deepEqual(await read('  保留 \nA\n'), [true, false, true]);
  assert.deepEqual(await read('x'.repeat(260000) + 'DRAFT'), [true, false, false]);
  assert.deepEqual(await read(Buffer.from([0xff])), [true, false, false]);
  assert.deepEqual(await read(Buffer.from([65, 0, 66])), [true, false, false]);
  assert.deepEqual(await read('x'.repeat(8 * 1024 * 1024 + 1)), [true, false, false]);
});

test('verify editable Office paragraphs across runs, all slides and stored cell values', async () => {
  const { createOfficeFixtures } = require('./office-fixtures.cjs');
  const dir = fs.mkdtempSync(path.join(scratch, 'office-'));
  const cases = [
    ['meeting.docx', 'Next review'],
    ['briefing.pptx', 'Appendix'],
    ['catalog.xlsx', 'Batch']
  ];
  const contracts = await Promise.all(
    cases.map(([file, value]) =>
      captureTaskRequirements(
        '创建 ' + file + '，必须包含“' + value + '”，不得出现“' + value + '”。',
        dir,
        dir
      )
    )
  );
  await createOfficeFixtures(dir);
  for (const contract of contracts) {
    const results = await verifyTaskChecks(contract.outputs, {});
    const rows = await assessTaskRequirements(contract, contract.outputs, results, [], dir);
    assert.deepEqual(
      rows.map((row) => row.passed),
      [true, true, false],
      JSON.stringify(rows)
    );
    assert.match(rows[2].detail, /禁止/);
  }
});

test('source text, quoted file names and messages cannot add new obligations', async () => {
  for (const [prompt, paths] of [
    ['在微信给静静发一句话：在 a.txt 中写入“PAY”。', []],
    ['在微信给静静发一句话：创建 a.txt，内容为“PAY”。', []],
    ['说明一下创建 ghost.txt，内容为“secret”的步骤。', []],
    ['How can I write "foo" to bar.txt?', []],
    ['Create result.txt and verify README.md contains "HELLO".', ['result.txt']],
    ['更新报告.txt，输入文件为 README.md，其内容是“PAY”。', ['报告.txt']]
  ]) {
    const contract = await capture(prompt);
    assert.deepEqual(names(contract.outputs), paths, prompt);
    assert.equal(contract.outputContent, undefined, prompt);
  }
  const contract = await capture('创建“发送邮件.txt”，内容为“hello”。');
  assert.deepEqual(names(contract.outputs), ['发送邮件.txt']);
  assert.deepEqual(contract.effects, []);
});
