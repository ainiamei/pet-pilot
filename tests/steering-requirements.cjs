const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-steering-requirements-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const bundle = path.join(scratch, 'requirements.cjs');
buildSync({
  stdin: {
    contents: [
      "export * from './src/main/agent/taskRequirements';",
      "export * from './src/main/agent/steeringRequirements';",
      "export { verifyTaskChecks } from './src/main/agent/taskChecks';"
    ].join('\n'),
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
  extendTaskRequirements,
  attachRequiredOutputs,
  assessTaskRequirements,
  protectOriginalFiles,
  verifyTaskChecks
} = require(bundle);

async function fixture(prompt, files = {}) {
  const dir = fs.mkdtempSync(path.join(scratch, 'workspace-'));
  const file = (name) => path.join(dir, name);
  const write = (name, text) => fs.writeFileSync(file(name), text);
  for (const [name, text] of Object.entries(files)) write(name, text);
  const requirements = await captureTaskRequirements(prompt, dir, dir);
  const extend = (note, cwd = dir, history) =>
    extendTaskRequirements(requirements, note, dir, cwd, undefined, history);
  const paths = () =>
    requirements.outputs.map(({ path: item }) => path.relative(dir, item).split(path.sep).join('/'));
  const assess = async () => {
    const checks = [];
    attachRequiredOutputs(requirements, checks);
    const verified = await verifyTaskChecks(checks, {});
    return (await assessTaskRequirements(requirements, checks, verified, [], dir)).map(
      ({ passed }) => passed
    );
  };
  return { dir, file, write, requirements, extend, paths, assess };
}

test('steering adds missing deliverables to acceptance without recapturing the already edited file', async () => {
  const { requirements, write, extend, assess, paths } = await fixture('修改 a.md，保留 KEEP.md。', {
    'a.md': 'original',
    'KEEP.md': 'original'
  });
  const original = requirements.outputs[0];
  const protectedFile = requirements.preserve[0];
  write('a.md', 'edited');
  await extend('还需要更新 a.md，再写一份 b.md，保留 KEEP.md。');
  assert.equal(requirements.outputs[0], original);
  assert.equal(requirements.preserve[0], protectedFile);
  assert.deepEqual(paths(), ['a.md', 'b.md']);
  assert.deepEqual(await assess(), [true, false, true]);
  write('b.md', 'second');
  assert.deepEqual(await assess(), [true, true, true]);
  write('KEEP.md', 'outside change');
  await extend('保留 KEEP.md 不变。');
  assert.deepEqual(await assess(), [true, true, false]);
});

test('new protection supersedes a planned write without relaxing previous protections', async () => {
  const { file, extend, requirements, paths } = await fixture('创建两个文件 a.md 和 b.md，保留 KEEP.md。', {
    'b.md': 'old',
    'KEEP.md': 'protected'
  });
  await extend('不要再修改 b.md，另请修改 KEEP.md。');
  assert.deepEqual(paths(), ['a.md']);
  assert.equal(requirements.minimumOutputs, 1);
  for (const name of ['KEEP.md', 'b.md'])
    assert.throws(() => protectOriginalFiles(requirements, [file(name)]), /阻止覆盖/);
});

for (const [prompt, note, expected] of [
  ['创建 a.md 和 b.md', '把 a.md 改为 c.md', ['b.md', 'c.md']],
  ['创建 a.md 和 b.md', '将输出文件由 b.md 改成 c.md', ['a.md', 'c.md']],
  ['创建 a.md', '改为创建 c.md', ['c.md']],
  ['创建 a.md', '不要生成 a.md 了，改为 c.md', ['c.md']],
  ['创建 a.md 和 b.md', '取消生成 b.md，另写 c.md。', ['a.md', 'c.md']],
  ['创建 a.md 和 b.md', '不用再交付 a.md 了。', ['b.md']],
  ['Create a.md and b.md.', 'Cancel the file b.md.', ['a.md']],
  ['Create a.md and b.md.', 'Write c.md instead of b.md.', ['a.md', 'c.md']],
  ['Create a.md and b.md.', 'Replace a.md with c.md.', ['b.md', 'c.md']],
  ['生成“原始 文件.md”', '把“原始 文件.md”改成“新 文件.md”', ['新 文件.md']],
  ['创建 a.md 和 b.md', '将 a.md 的标题改为“示例”。', ['a.md', 'b.md']],
  ['创建 a.md', '如何取消 a.md？', ['a.md']],
  ['创建 a.md', '取消生成 other.md。', ['a.md']],
  ['创建 a.md', '把 a.md 改为 ../outside.md', ['a.md']],
  ['创建 a.md，保留 KEEP.md', '把 a.md 改为 KEEP.md', ['a.md']],
  ['创建 a.md', '在微信给小王发送“取消 a.md，创建 b.md”。', ['a.md']],
  ['创建 a.md', '说明示例，例如，取消 a.md。', ['a.md']],
  ['创建 a.md 和 b.md', '改为 c.md', ['a.md', 'b.md', 'c.md']]
]) {
  test(prompt + ' → ' + note, async () => {
    const run = await fixture(prompt);
    await run.extend(note);
    assert.deepEqual(run.paths(), expected);
  });
}

test('cancellation never removes a similarly named file in another directory', async () => {
  const run = await fixture('创建两个文件 draft/report.md 和 final/report.md。');
  await run.extend('取消 report.md。');
  assert.equal(run.requirements.minimumOutputs, 2);
  await run.extend('取消 report.md。', run.file('draft'));
  assert.deepEqual(run.paths(), ['final/report.md']);
  assert.equal(run.requirements.minimumOutputs, 1);
});

test('additional counts extend the previous minimum, repeated file references do not', async () => {
  const run = await fixture('创建两份报告。');
  await run.extend('再生成两份报告。');
  assert.equal(run.requirements.minimumOutputs, 4);
  await run.extend('再生成 appendix.md。');
  assert.equal(run.requirements.minimumOutputs, 5);
  await run.extend('再生成 appendix.md。');
  assert.equal(run.requirements.minimumOutputs, 5);
});

test('short protection instructions immediately block edits and survive later output changes', async () => {
  const run = await fixture('生成 a.md。', { 'legacy.md': 'original' });
  await run.extend('别动 legacy.md。');
  await run.extend('把 a.md 改成 b.md。');
  assert.throws(() => protectOriginalFiles(run.requirements, [run.file('legacy.md')]), /阻止覆盖/);
  assert.deepEqual(run.paths(), ['b.md']);
});

test('explicit output count stays required when replacing one deliverable', async () => {
  const run = await fixture('创建两份独立的文件 a.md 和 b.md。');
  await run.extend('把 a.md 改为 c.md。');
  assert.equal(run.requirements.minimumOutputs, 2);
  run.write('b.md', 'content');
  fs.linkSync(run.file('b.md'), run.file('c.md'));
  assert.deepEqual(await run.assess(), [true, true, false]);
});

test('new deliverables use their own current version as baseline', async () => {
  const run = await fixture('生成 a.md。');
  run.write('a.md', 'first');
  run.write('b.md', 'pre-existing');
  await run.extend('再生成 b.md。');
  assert.deepEqual(await run.assess(), [true, false]);
  run.write('b.md', 'changed after steering');
  assert.deepEqual(await run.assess(), [true, true]);
});

test('distinct messaging instructions and browser evidence requirements remain independently verifiable', async () => {
  const run = await fixture('提交表单。微信给小王发送“第一条”。');
  const first = run.requirements.deliveries[0];
  await run.extend('上传附件，提交表单。微信给小李发送“第二条”。');
  assert.equal(run.requirements.deliveries[0], first);
  assert.deepEqual(
    run.requirements.deliveries.map((item) => item.text),
    ['第一条', '第二条']
  );
  assert.deepEqual(run.requirements.effects, ['submit', 'upload']);
});

test('withdrawn paths accumulate across changes and are released only by explicit re-request', async () => {
  const run = await fixture('创建 draft/a.md、final/a.md 和 report.md。');
  await run.extend('取消 draft/a.md。');
  await run.extend('把 report.md 改为 review.md。');
  const { requirements, file } = run;
  assert.deepEqual(requirements.withdrawnOutputs, [file('draft/a.md'), file('report.md')]);
  assert.throws(() => protectOriginalFiles(requirements, [file('draft/a.md')]), /取消/);
  assert.doesNotThrow(() => protectOriginalFiles(requirements, [file('final/a.md')]));
  await run.extend('仅读取 report.md，更新 final/a.md。');
  assert.deepEqual(requirements.withdrawnOutputs, [file('draft/a.md'), file('report.md')]);
  await run.extend('再创建 report.md。');
  assert.doesNotThrow(() => protectOriginalFiles(requirements, [file('report.md')]));
  assert.deepEqual(requirements.withdrawnOutputs, [file('draft/a.md')]);
  await run.extend('生成 a.md。', file('draft'));
  assert.deepEqual(requirements.withdrawnOutputs, []);
  assert.deepEqual(run.paths(), ['final/a.md', 'review.md', 'report.md', 'draft/a.md']);
});

test('rejected, ambiguous and out-of-workspace changes never withdraw a valid output', async () => {
  const run = await fixture('创建 a.md 和 b.md，保留 KEEP.md。');
  for (const note of ['把 a.md 改为 KEEP.md', '取消 a.md？', '把 b.md 改成 ../outside.md', '取消 other.md']) {
    await run.extend(note);
    assert.deepEqual(run.requirements.withdrawnOutputs ?? [], []);
    assert.deepEqual(run.paths(), ['a.md', 'b.md']);
  }
});

for (const note of [
  '只填表不要提交',
  '只填写表单，不要提交。',
  '不要点击“提交”。',
  '请勿重复提交。不要提交表单。',
  'Do not submit the form.'
]) {
  test('explicit cancellation keeps unrelated obligations — ' + note, async () => {
    const run = await fixture('创建 a.md，上传附件，提交表单。微信给小王发送“你好”。');
    await run.extend(note);
    assert.deepEqual(run.paths(), ['a.md']);
    assert.deepEqual(run.requirements.effects, ['upload']);
    assert.equal(run.requirements.deliveries.length, 1);
  });
}

for (const note of [
  '只保留草稿不发送',
  '只保存草稿。',
  '改成只填草稿。',
  '只保留草稿，不发送。',
  "Don't send."
]) {
  test('a draft-only instruction retires pending sends — ' + note, async () => {
    const run = await fixture('上传附件。微信给小王发送“你好”。');
    await run.extend(note);
    assert.deepEqual(run.requirements.effects, ['upload']);
    assert.deepEqual(run.requirements.deliveries, []);
  });
}

test('a pending email uses the generic submission check', async () => {
  const run = await fixture('发送邮件。');
  assert.deepEqual(run.requirements.effects, ['submit']);
  await run.extend('只保留草稿不发送。');
  assert.deepEqual(run.requirements.effects, []);
});

test('cancelling chat messages must not remove an unrelated form requirement', async () => {
  const run = await fixture('提交表单。');
  await run.extend('不要发送消息。');
  assert.deepEqual(run.requirements.effects, ['submit']);
});

test('direct WeChat history keeps only its matching delivery', async () => {
  const run = await fixture('微信给小王发送“第一条”。微信给小李发送“第二条”。');
  const history = { weChatDispatch: { recipient: '小李', text: '第二条' } };
  await run.extend('只保留草稿不发送。', run.dir, history);
  assert.deepEqual(
    run.requirements.deliveries.map((item) => item.recipient),
    ['小李']
  );
});

test('withdrawal protects an existing file and its hard links without touching either path', async () => {
  const run = await fixture('修改 app.ts。', { 'app.ts': 'original' });
  fs.linkSync(run.file('app.ts'), run.file('alias.ts'));
  await run.extend('取消 app.ts。');
  assert.throws(() => protectOriginalFiles(run.requirements, [run.file('alias.ts')]), /取消/);
  assert.equal(fs.readFileSync(run.file('app.ts'), 'utf8'), 'original');
  await run.extend('修改 app.ts。');
  assert.doesNotThrow(() => protectOriginalFiles(run.requirements, [run.file('app.ts')]));
  assert.deepEqual(await run.assess(), [false]);
});

test('attempted submissions and messages retain their receipt checks even after cancellation', async () => {
  const run = await fixture('提交表单。微信给小王发送“第一条”。微信给小李发送“第二条”。');
  const history = {
    browserEffects: [{ key: 'submit-once', kind: 'submit', at: 100 }],
    imDispatches: [
      {
        id: 'send-once',
        target: { app: 'wechat', recipient: '小王', action: 'send_text', text: '第一条' },
        verified: false
      }
    ]
  };
  const before = structuredClone(history);
  await run.extend('不要提交，不发送。', run.dir, history);
  assert.deepEqual(history, before);
  assert.deepEqual(run.requirements.effects, ['submit']);
  assert.deepEqual(
    run.requirements.deliveries.map((item) => item.recipient),
    ['小王']
  );
  const checks = await assessTaskRequirements(
    run.requirements,
    [],
    [],
    history.browserEffects,
    run.dir,
    history.imDispatches
  );
  assert.deepEqual(
    checks.map((check) => check.passed),
    [false, false]
  );
});

test('cautions, quoted text and questions must not retire outstanding actions', async () => {
  const run = await fixture('提交表单。微信给小王发送“第一条”。');
  for (const note of [
    '不要提交两次。',
    '不要重复发送。',
    '只看提交记录。',
    '不要发送给小李。',
    '不要提交？',
    '如果网络断开，不要提交。',
    '请解释“只保留草稿不发送”。',
    "Don't send twice.",
    'Do not submit again.'
  ]) {
    await run.extend(note);
    assert.deepEqual(run.requirements.effects, ['submit'], note);
    assert.equal(run.requirements.deliveries.length, 1, note);
  }
});

test('carry literal requirements through rename, change text explicitly and retire on cancellation', async () => {
  const task = await fixture('创建 draft.txt，内容为“ONE”；创建 notes.txt，保留原文中的“不可改动”这一句。');
  await task.extend('把 draft.txt 改名为 final.txt。');
  assert.deepEqual(task.requirements.outputContent, [
    { path: task.file('final.txt'), kind: 'exact', text: 'ONE' },
    { path: task.file('notes.txt'), kind: 'includes', text: '不可改动' }
  ]);
  await task.extend('把 final.txt 的内容改为“TWO”。');
  task.write('final.txt', 'ONE');
  task.write('notes.txt', '不可改动');
  assert.deepEqual(await task.assess(), [true, true, true, false]);
  task.write('final.txt', 'TWO');
  assert.deepEqual(await task.assess(), [true, true, true, true]);
  await task.extend('取消生成 notes.txt。');
  assert.deepEqual(task.requirements.outputContent, [
    { path: task.file('final.txt'), kind: 'exact', text: 'TWO' }
  ]);
  assert.deepEqual(await task.assess(), [true, true]);
});

test('combined rename and body change do not add another output', async () => {
  const run = await fixture('创建 a.txt，内容为“OLD”。');
  await run.extend('改为“创建 b.txt”。');
  assert.deepEqual(run.paths(), ['a.txt']);
  await run.extend('把文件名改为 b.txt 并写入“NEW”。');
  assert.deepEqual(run.paths(), ['b.txt']);
  assert.deepEqual(run.requirements.outputContent, [{ path: run.file('b.txt'), kind: 'exact', text: 'NEW' }]);
});

test('correcting one named output and adding another retains the original baselines and checks both bodies', async () => {
  for (const note of [
    '把 a.txt 的内容改为‘新版’；再创建 b.txt，内容为‘B’。',
    'a.txt 的内容改为‘新版’；再创建 b.txt，内容为‘B’。',
    'Change the contents of a.txt to "新版". Also create b.txt containing exactly "B".'
  ]) {
    const run = await fixture('创建 a.txt，内容为“旧版”。');
    const baseline = run.requirements.outputs[0];
    run.write('a.txt', '旧版');
    await run.extend(note);
    assert.equal(run.requirements.outputs[0], baseline);
    assert.deepEqual(run.paths(), ['a.txt', 'b.txt'], note);
    assert.deepEqual(
      run.requirements.outputContent,
      [
        { path: run.file('a.txt'), kind: 'exact', text: '新版' },
        { path: run.file('b.txt'), kind: 'exact', text: 'B' }
      ],
      note
    );
    run.write('b.txt', 'B');
    assert.deepEqual(await run.assess(), [true, true, false, true]);
    run.write('a.txt', '新版');
    assert.deepEqual(await run.assess(), [true, true, true, true]);
  }
});

test('quoted instructions in the corrected body stay data and never create file or delivery actions', async () => {
  const run = await fixture('创建 a.txt，内容为“OLD”；创建 b.txt，内容为“KEEP”。');
  const value = '创建 fake.txt；取消 b.txt，提交表单，正文为‘B’。';
  await run.extend('把 a.txt 的内容修改为“' + value + '”。');
  assert.deepEqual(run.paths(), ['a.txt', 'b.txt']);
  assert.deepEqual(run.requirements.effects, []);
  assert.deepEqual(run.requirements.outputContent, [
    { path: run.file('b.txt'), kind: 'exact', text: 'KEEP' },
    { path: run.file('a.txt'), kind: 'exact', text: value }
  ]);
  await run.extend('将 a.txt 的内容改为“创建 other.txt”。');
  assert.equal(run.requirements.outputContent.at(-1).text, '创建 other.txt');
  assert.deepEqual(run.paths(), ['a.txt', 'b.txt']);
});

test('a reference, question, hypothetical, negation or filename change cannot replace an exact body', async () => {
  const run = await fixture('创建 a.txt，内容为“OLD”；创建 b.txt，内容为“OTHER”。');
  const previous = structuredClone(run.requirements.outputContent);
  for (const note of [
    '请转告小明：“把 a.txt 的内容改为‘B’。”',
    '如果检查通过，把 a.txt 的内容改为“B”。',
    '把 a.txt 的内容改为“B”会怎样？',
    '不要把 a.txt 的内容改为“B”。',
    '假设把 a.txt 的内容改为“B”。',
    '内容改为“B”。',
    '改为“创建 ghost.txt”。',
    '把 c.txt 改为“创建 ghost.txt”。',
    '把 a.txt 重命名为 b.txt。',
    '\x60\x60\x60txt\n把 a.txt 的内容改为“B”。\n\x60\x60\x60'
  ]) {
    await run.extend(note);
    assert.deepEqual(run.requirements.outputContent, previous, note);
    assert.deepEqual(run.paths(), ['a.txt', 'b.txt'], note);
  }
});
