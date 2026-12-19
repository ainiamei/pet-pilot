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
      export {verifyTaskChecks} from './src/main/agent/taskChecks';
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
  verifyTaskChecks
} = require(bundle);

const capture = (prompt) => captureTaskRequirements(prompt, scratch, scratch);
const names = (files) =>
  files.map(({ path: file }) => path.relative(scratch, file).split(path.sep).join('/'));
const examples = [
  ['修改 answer.cjs 的返回值为 42，然后运行 npm test。', ['answer.cjs']],
  ['修改 answer.cjs，保留 KEEP.md 不变。', ['answer.cjs'], ['KEEP.md']],
  ['如何运行测试？', []],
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
