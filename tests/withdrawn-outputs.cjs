const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-withdrawn-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
const bundle = path.join(scratch, 'requirements.cjs');
buildSync({
  stdin: {
    contents: [
      "export * from './src/main/agent/taskRequirements';",
      "export { extendTaskRequirements } from './src/main/agent/steeringRequirements';",
      "export { prepareFileOutput, verifyTaskChecks } from './src/main/agent/taskChecks';"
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
  captureTaskRequirements,
  extendTaskRequirements,
  attachRequiredOutputs,
  assessTaskRequirements,
  prepareFileOutput,
  verifyTaskChecks
} = require(bundle);

async function fixture(prompt) {
  const dir = fs.mkdtempSync(path.join(scratch, 'case-'));
  const file = (name) => path.join(dir, name);
  const requirements = await captureTaskRequirements(prompt, dir, dir);
  const history = [];
  const record = async (name) => history.push(await prepareFileOutput(file(name)));
  async function write(name, content = 'text') {
    await record(name);
    fs.writeFileSync(file(name), content);
  }
  async function link(name, alias) {
    await record(alias);
    fs.linkSync(file(name), file(alias));
  }
  const extend = (instruction) => extendTaskRequirements(requirements, instruction, dir, dir);
  async function assess() {
    // The checkpoint still contains every earlier write, including withdrawn paths.
    const checks = structuredClone(history);
    attachRequiredOutputs(requirements, checks);
    const results = await verifyTaskChecks(checks, {});
    const before = structuredClone({ requirements, checks, results });
    const rows = await assessTaskRequirements(requirements, checks, results, [], dir);
    assert.deepEqual({ requirements, checks, results }, before);
    return rows.map(({ passed }) => passed);
  }
  return { write, link, extend, assess, requirements };
}

for (const [instruction, protectedChecks] of [
  ['取消 a.md。', []],
  ['不要再修改 a.md。', [true]]
]) {
  test(instruction + ' 已完成的写入及其硬链接不再抵扣剩余份数', async () => {
    const f = await fixture('创建三份独立的文件，其中包括 a.md 和 b.md。');
    await f.write('a.md');
    await f.link('a.md', 'alias.md');
    await f.extend(instruction);
    assert.equal(f.requirements.minimumOutputs, 2);
    await f.write('b.md');
    assert.deepEqual(await f.assess(), [true, false, ...protectedChecks]);
    await f.link('b.md', 'same-file.md');
    assert.deepEqual(await f.assess(), [true, false, ...protectedChecks]);
    await f.write('remaining.md');
    assert.deepEqual(await f.assess(), [true, true, ...protectedChecks]);
  });
}

test('renaming an output preserves the quota and unrelated paths cannot substitute for named files', async () => {
  const f = await fixture('创建两份独立的文件 a.md 和 b.md。');
  await f.write('a.md');
  await f.extend('把 a.md 改为 c.md。');
  await f.write('b.md');
  assert.deepEqual(await f.assess(), [true, false, false]);
  await f.link('b.md', 'c.md');
  assert.deepEqual(await f.assess(), [true, true, false]);
  await f.write('unrelated.md');
  assert.deepEqual(await f.assess(), [true, true, false]);
});

test('a withdrawn alias cannot become a named replacement through an extra receipt', async () => {
  const f = await fixture('创建两份独立的文件 a.md 和 b.md。');
  await f.write('a.md');
  await f.extend('把 a.md 改为 c.md。');
  await f.write('b.md');
  await f.link('a.md', 'c.md');
  await f.write('unrelated.md');
  assert.deepEqual(await f.assess(), [true, true, false]);
});

test('unnamed slots may be filled independently but cannot compensate for aliases among named outputs', async () => {
  const f = await fixture('创建三份独立的文件，其中包括 a.md 和 b.md。');
  await f.write('a.md');
  await f.link('a.md', 'b.md');
  await f.write('first-extra.md');
  await f.write('second-extra.md');
  assert.deepEqual(await f.assess(), [true, true, false]);
});

test('an explicit re-request resets the file baseline and restores eligibility after a fresh write', async () => {
  const f = await fixture('创建两份独立的文件 a.md 和 b.md。');
  await f.write('a.md');
  await f.write('b.md');
  await f.extend('取消 a.md。');
  await f.extend('再生成 a.md。');
  assert.equal(f.requirements.minimumOutputs, 2);
  assert.deepEqual(await f.assess(), [true, false, false]);
  await f.write('a.md', 'fresh');
  assert.deepEqual(await f.assess(), [true, true, true]);
});

test('a count-only request allows verified unnamed files and later additions', async () => {
  const f = await fixture('创建两份独立的文件。');
  await f.write('first.md');
  await f.write('second.md');
  assert.deepEqual(await f.assess(), [true]);
  await f.extend('再创建 summary.md。');
  assert.deepEqual(await f.assess(), [false, false]);
  await f.write('summary.md');
  assert.deepEqual(await f.assess(), [true, true]);
});
