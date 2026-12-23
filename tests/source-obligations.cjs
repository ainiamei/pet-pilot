const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'source-obligations-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
const bundle = path.join(scratch, 'suite.cjs');
buildSync({
  stdin: {
    resolveDir: path.resolve(__dirname, '..'),
    contents:
      "export * from './src/main/agent/sourceObligations';export { prepareTextWrite } from './src/main/agent/taskChecks';",
    loader: 'ts'
  },
  outfile: bundle,
  platform: 'node',
  bundle: true
});
const { sourceObligations, captureSourceBaseline, assessSourceObligations, prepareTextWrite } = require(
  bundle
);

const request = '实现订单金额计算函数并补充单元测试，最后运行 npm test。';
const replacement = '在 answer.cjs 中把「module.exports = 1;」替换为「module.exports = 42;」。';
const target = '将 answer.cjs 的返回值从 1 改成 42，然后运行 npm test。';
const suite = (name) =>
  "require('node:test')('" + name + "',()=>require('node:assert/strict').equal(7*6,42));\n";

function fixture(prompt) {
  const dir = fs.mkdtempSync(path.join(scratch, 'case-'));
  const plan = sourceObligations(prompt, dir, dir);
  assert.ok(plan, prompt);
  const writes = [];
  const verified = new Set();
  function change(name, oldText, newText) {
    const file = path.resolve(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (oldText !== null) fs.writeFileSync(file, oldText);
    const proof = prepareTextWrite(file, newText);
    proof.sourceBaseline = captureSourceBaseline(plan, dir, proof);
    fs.writeFileSync(file, newText);
    writes.push(proof);
    verified.add(file);
    return proof;
  }
  function rows(output, command = 'node --test') {
    const reports = typeof output === 'string' ? [{ cwd: dir, command, output }] : output;
    return assessSourceObligations(plan, dir, JSON.parse(JSON.stringify(writes)), verified, reports).map(
      (row) => row.passed
    );
  }
  return { dir, change, rows, verified };
}

test('source obligations apply to explicit features and separate test requests', () => {
  for (const prompt of [
    request,
    '请新增一个重置密码功能，并添加单元测试，最后运行 npm test。',
    '请改源码并添加测试',
    'Implement a new API endpoint and add regression tests.'
  ]) {
    const plan = sourceObligations(prompt, scratch, scratch);
    assert.ok(plan?.implementation && plan.tests, prompt);
  }
  for (const prompt of [
    '补写单元测试',
    '给 answer.cjs 补充测试',
    'Write a regression test for answer.cjs.'
  ]) {
    const plan = sourceObligations(prompt, scratch, scratch);
    assert.ok(!plan?.implementation && plan?.tests, prompt);
  }
  for (const prompt of [
    '请运行现有测试并修复失败的测试。',
    '如何实现登录功能并补测试？',
    '不要修改代码，不用添加测试，只运行现有测试。',
    '创建文档，正文为“修改 answer.cjs 并新增单元测试”。',
    '发给同事：新增缓存功能。',
    '编写测试报告。',
    '修复失败的测试然后构建。',
    '运行 npm run build 并检查退出代码。',
    '请新增测试账号',
    'Fix the failing tests and build the project.',
    'Explain how to implement a cache and add tests.',
    'Run npm test without modifying the code.'
  ]) {
    assert.equal(sourceObligations(prompt, scratch, scratch), undefined, prompt);
  }
});

test('source obligations reject missing and unrelated files, comments, formatting and reverted changes', () => {
  const { change, rows } = fixture(request);
  assert.deepEqual(rows(''), [false, false, false]);
  for (const [name, before, after] of [
    ['README.md', null, 'amount = 42'],
    ['dist/index.js', null, 'module.exports=1;'],
    ['tests/sample.js', null, 'module.exports=42;'],
    ['fixtures/example.js', null, 'module.exports=1;'],
    ['amount.ts', 'export const total=1;', '/** updated */\nexport const total = 1;'],
    ['price.py', 'return 1', 'return 1 # changed'],
    ['back.js', 'const x = 1;', 'const x = 1;'],
    ['noop.java', null, '// todo'],
    ['noop.js', null, '/** test */']
  ]) {
    change(name, before, after);
    assert.deepEqual(rows(''), [false, false, false], name);
  }
  change('src/net.ts', null, 'export const valid = (text: string) => /ok/.test(text);');
  assert.deepEqual(rows(''), [true, false, false]);
});

test('source obligations verify active return expressions, exact code and the correct original value', () => {
  for (const prompt of [
    target,
    'Change the return value in answer.cjs from 1 to 42, then run npm test.',
    replacement,
    'Replace 「module.exports = 1;」 with 「module.exports = 42;」 in answer.cjs.'
  ]) {
    for (const [before, after, ok] of [
      ['module.exports = 1;', 'module.exports = 42;', true],
      ['module.exports = 1;', 'module.exports = 2; // module.exports = 42;', false],
      ['module.exports = 1;', "module.exports = 2; const note='module.exports = 42;';", false],
      ['module.exports = 2;', 'module.exports = 42;', false]
    ]) {
      const { change, rows } = fixture(prompt);
      change('answer.cjs', before, after);
      assert.deepEqual(rows(), [true, ok], prompt + ' ' + before + ' to ' + after);
    }
  }
  const { change, rows } = fixture('修改 answer.cjs 的返回值为「ready」。');
  change('answer.cjs', "function status(){return 'waiting'}", "function status(){return 'ready'}");
  assert.deepEqual(rows(), [true, true]);
});

test('source obligations pin the original edit and final disk bytes to the same path', () => {
  const { change, rows, verified } = fixture(target);
  const other = change('other.cjs', 'module.exports = 1;', 'module.exports = 42;');
  assert.deepEqual(rows(), [false, false]);
  const proof = change('answer.cjs', 'module.exports = 1;', 'module.exports = 42;');
  assert.deepEqual(rows(), [true, true]);
  const original = proof.sourceBaseline;
  proof.sourceBaseline = other.sourceBaseline;
  assert.deepEqual(rows(), [false, false]);
  proof.sourceBaseline = original;
  verified.delete(proof.path);
  assert.deepEqual(rows(), [false, false]);
  verified.add(proof.path);
  fs.writeFileSync(proof.path, 'module.exports = 1;');
  assert.deepEqual(rows(), [false, false]);
});

test('source obligations keep test titles out of checkpoints and distinguish a new test from a green old suite', () => {
  const { change, rows } = fixture('补充测试并运行 npm test。');
  const initial = suite('existing secret title');
  const proof = change('amount.test.js', initial, initial + suite('two entries'));
  assert.doesNotMatch(JSON.stringify(proof), /existing secret title|two entries/);
  assert.deepEqual(rows(), [true]);
  for (const log of [
    '',
    'ok 1 - existing secret title',
    'ok 1 - two entries # SKIP',
    'ok 1 - two entries # TODO',
    '> echo ok 1 - two entries',
    'ok 2 - two entries\nok 3 - two entries',
    'ok 3 - two entries suffix'
  ])
    assert.deepEqual(rows(log), [true, false], log);
  for (const log of ['ok 2 - two entries', '✔ two entries (2.1ms)', '✓ two entries 3ms'])
    assert.deepEqual(rows(log), [true, true], log);
});

test('source obligations reject tests that exist only in comments or disabled, empty and renamed cases', () => {
  for (const [before, after] of [
    [null, '// ' + suite('new')],
    [null, "it.skip('new',()=>assert(true))"],
    [null, "test('new',()=>{})"],
    [null, "it('new',()=>{ /* assert(true) */ })"],
    [suite('before'), suite('new')]
  ]) {
    const { change, rows } = fixture('新增测试用例');
    change('amount.spec.ts', before, after);
    assert.deepEqual(rows('ok 1 - new'), [false, false], after);
  }
});

test('multiple replacements stay bound to their original files and cannot hide a missing earlier edit', () => {
  const request =
    '在 a.js 中把「one」替换为「first」，把「two」替换为「second」。在 b.js 中把「one」改成「last」。';
  for (const [a, b, expected] of [
    ['const one = 1, second = 2;', 'const last = 3;', [true, false, false, true]],
    ['const first = 1, second = 2;', 'const first = 3;', [true, true, true, false]],
    ['const first = 1, second = 2;', 'const last = 3;', [true, true, true, true]]
  ]) {
    const { change, rows } = fixture(request);
    change('a.js', 'const one = 1, two = 2;', a);
    change('b.js', 'const one = 3;', b);
    assert.deepEqual(rows(), expected);
  }
});

test('a nested object value, string, unrelated callback or comment is not the requested scalar', () => {
  for (const body of [
    'return { amount: 42 };',
    'return "42";',
    'return 2; // return 42',
    'const hint=()=>42;return 1;'
  ]) {
    const { change, rows } = fixture('修改 answer.cjs 的返回值为 42。');
    change('answer.cjs', 'function answer(){return 1;}', 'function answer(){\n' + body + '\n}');
    assert.deepEqual(rows(), [true, false], body);
  }
  for (const n of [41, 42]) {
    const { change, rows } = fixture(
      '修改 answer.cjs 的返回值为 { amount: 42, valid: true }，运行 npm test。'
    );
    change('answer.cjs', 'module.exports = 1;', 'module.exports = {amount:' + n + ',valid:true};');
    assert.deepEqual(rows(), [true, n === 42]);
  }
});

test('keeping old cases also protects the original assertion when its title stays unchanged', () => {
  const existing = suite('normal quantity');
  const addition = suite('empty order');
  for (const prompt of [
    '保留原有用例，补充单元测试并运行 npm test。',
    'Keep existing tests and add a unit test.'
  ]) {
    for (const [revision, expected] of [
      [existing.replace('7*6,42', '1,1'), false],
      [existing.replace('7*6', '7 * 6 /* old */'), true],
      [existing.replace('7*6,42', '42,42') + existing.replace('7*6,42', '0,0'), false],
      [existing, true]
    ]) {
      const { change, rows } = fixture(prompt);
      const proof = change('order.test.cjs', existing, revision + addition);
      assert.doesNotMatch(JSON.stringify(proof), /normal quantity|7\s*\*/);
      assert.deepEqual(rows('ok 1 - normal quantity\nok 2 - empty order'), [expected, expected]);
    }
  }
});

test('duplicate test titles across files are ambiguous even with one matching pass', () => {
  const { change, rows } = fixture('新增测试用例');
  change('a.test.ts', null, suite('same'));
  change('b.test.ts', null, suite('same'));
  assert.deepEqual(rows('ok 1 - same'), [true, false]);
});

test('a test pass must be for the edited file in the same command and project', () => {
  const { dir, change, rows } = fixture('补充测试并运行 npm test。');
  const ok = 'ok 1 - zero type';
  change('new/a.test.cjs', null, suite('zero type'));
  const report = (command, output) => ({ command, output, cwd: dir });
  assert.deepEqual(
    rows([report('node --test old/b.test.cjs', ok), report('node --test new/a.test.cjs', 'ok 1 - previous')]),
    [true, false]
  );
  assert.deepEqual(
    rows([report('node --test new/a.test.cjs', ok), report('node --test old/b.test.cjs', ok)]),
    [true, true]
  );
  for (const command of [
    'node --test old/*.test.cjs',
    'node --test --test-name-pattern=old',
    'node --test && echo ok',
    'node --test ../new/a.test.cjs',
    'node --test --test-skip-pattern zero'
  ]) {
    assert.deepEqual(rows(ok, command), [true, false], command);
  }
  for (const command of [
    'node --test',
    'node --test ./new/a.test.cjs',
    'node --test new/*.test.cjs',
    'node --test "new/**/*.test.cjs"',
    'node --test --test-reporter tap new/a.test.cjs'
  ]) {
    assert.deepEqual(rows(ok, command), [true, true], command);
  }
  assert.deepEqual(rows(ok + ' # SKIP\nok 2 - zero type'), [true, false]);
});

test('default Node discovery differs from explicitly selecting a file or following a script alias', () => {
  const { dir, change, rows } = fixture('补充测试并运行 npm test。');
  change('spec/billing cases.cjs', null, suite('quantity'));
  const log = 'ok 1 - quantity';
  const script = (test, extra = {}) => {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test, ...extra } }));
    return rows(log, 'npm test');
  };
  assert.deepEqual(rows(log), [true, false]);
  assert.deepEqual(script('npm run unit', { unit: 'node --test "spec/billing cases.cjs"' }), [true, true]);
  assert.deepEqual(script('node --test spec/*.cjs'), [true, true]);
  assert.deepEqual(script('node --test spec/*.cjs', { pretest: 'node --test old.cjs' }), [true, false]);
  assert.deepEqual(script('npm run unit', { unit: 'npm test' }), [true, false]);
  assert.deepEqual(script('node --test other/*.cjs'), [true, false]);
  assert.deepEqual(script('node --test "$TARGET"'), [true, false]);
});

test('a disabled registration cannot borrow another passing test with the same name', () => {
  for (const body of [
    "test('case', {skip:true},()=>assert(true));",
    "test('case', {todo:'later'},()=>assert(true));",
    "describe('billing', {skip:true},()=>test('case',()=>assert(true)));",
    "describe.skip('billing',()=>test('case',()=>assert(true)));",
    "function hidden(){test('case',()=>assert(true));}",
    "if (false) test('case',()=>assert(true));"
  ]) {
    const { change, rows } = fixture('补充测试并运行 npm test。');
    change('name.test.cjs', null, body);
    assert.deepEqual(rows('ok 1 - case'), [false, false], body);
  }
  const { change, rows } = fixture('补充测试并运行 npm test。');
  change('name.test.cjs', null, "describe('billing',()=>test('case',{skip:false},()=>assert(true)));");
  assert.deepEqual(rows('ok 1 - case'), [true, true]);
});

test('verbose Jest and Vitest reports must identify the correct suite', () => {
  const { change, rows } = fixture('新增测试');
  change('components/a.spec.ts', null, "it('new',()=>expect(1).toBe(1));");
  for (const file of ['components/a.spec.ts', 'other/a.spec.ts']) {
    const expected = file.startsWith('components/');
    assert.deepEqual(rows('PASS ' + file + '\n  ✓ new (5 ms)', 'npx jest --verbose'), [true, expected]);
    assert.deepEqual(rows(' ✓ ' + file + ' > new 11ms', 'npx vitest run --reporter verbose'), [
      true,
      expected
    ]);
  }
});
