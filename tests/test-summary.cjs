const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-test-summary-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
const bundle = path.join(scratch, 'reader.cjs');
buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/agent/testSummary.ts')],
  outfile: bundle,
  bundle: true,
  platform: 'node'
});
const { TestSummaryReader, summarizeTests } = require(bundle);

function totals(partial = {}) {
  const counts = { passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0, ...partial };
  return { ...counts, total: Object.values(counts).reduce((sum, n) => sum + n, 0) };
}

function check(text, expected) {
  assert.deepEqual(summarizeTests(text), expected);
  for (const width of [1, 7, 64]) {
    const reader = new TestSummaryReader();
    for (let i = 0; i < text.length; i += width) reader.write(text.slice(i, i + width));
    assert.deepEqual(reader.finish(), expected);
    assert.deepEqual(reader.finish(), expected);
  }
}

function runNode(name, contents, args, expectedExit) {
  const file = path.join(scratch, name + '.test.cjs');
  fs.writeFileSync(file, "const test = require('node:test');\n" + contents);
  // A nested test process must use its own reporter, not the outer test protocol.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.FORCE_COLOR;
  const child = spawnSync(process.execPath, ['--test', ...args, file], {
    encoding: 'utf8',
    env,
    cwd: scratch,
    timeout: 15000,
    windowsHide: true
  });
  assert.equal(child.status, expectedExit, child.stderr + '\n' + child.stdout);
  return child.stdout;
}

test('actual Node TAP and spec output separates executed, skipped and todo cases', () => {
  for (const reporter of ['tap', 'spec']) {
    const stdout = runNode(
      reporter,
      [
        "test('pass',()=>{})",
        "test.skip('skip',()=>{})",
        "test.todo('todo')",
        "test.todo('known failure',()=>{throw Error('deferred')})"
      ].join('\n'),
      ['--test-reporter=' + reporter],
      0
    );
    check(stdout, totals({ passed: 1, skipped: 1, todo: 2 }));
  }
});

test('a real unmatched Node 22 filter cannot report a passing test for the file wrapper', () => {
  const stdout = runNode(
    'unmatched',
    "test('unrelated',()=>{})",
    ['--test-name-pattern=never', '--test-reporter=tap'],
    0
  );
  const summary = summarizeTests(stdout);
  assert.equal(summary.passed, 0);
  assert.equal(summary.failed, 0);
});

test('real TAP failure and cancellation remain visible before the parent exits successfully', () => {
  const failed = runNode(
    'failed',
    [
      "console.log('# tests 99\\n# pass 99\\n# fail 0\\nTests: 4 passed, 4 total')",
      "test('bad',()=>{throw Error('expected')})",
      "test('cancelled',async()=>new Promise(()=>{}))"
    ].join('\n'),
    ['--test-reporter=tap'],
    1
  );
  check(failed, totals({ failed: 1, cancelled: 1 }));
  const reader = new TestSummaryReader();
  reader.write('x'.repeat(1_000_000));
  reader.write('\n' + failed + '\n');
  reader.write('x'.repeat(1_000_000));
  reader.write('\n# tests 2\n# pass 2\n# fail 0\n');
  assert.deepEqual(reader.finish(), totals({ failed: 1, cancelled: 1, passed: 2 }));
});

test('ANSI, CRLF and chunk cuts do not hide cancelled or skipped Node tests', () => {
  check(
    '\x1b[33mℹ tests 4\x1b[0m\r\nℹ suites 0\r\nℹ pass 1\r\nℹ fail 0\r\nℹ cancelled 1\r\nℹ skipped 1\r\nℹ todo 1',
    totals({ passed: 1, skipped: 1, todo: 1, cancelled: 1 })
  );
  check('# tests 3\n# pass 0\n# fail 0\n# skipped 3\n', totals({ skipped: 3 }));
});

test('Jest and Vitest distinguish suite counts from skipped and todo cases', () => {
  check(
    'Test Suites: 2 passed, 2 total\nTests:       3 skipped, 2 todo, 5 passed, 10 total\nSnapshots:   0 total',
    totals({ passed: 5, skipped: 3, todo: 2 })
  );
  check('Test Suites: 1 skipped, 1 total\nTests: 2 skipped, 2 total\n', totals({ skipped: 2 }));
  check(
    'Test Suites: 1 failed, 1 passed, 2 total\nTests: 1 failed, 4 passed, 5 total\n',
    totals({ failed: 1, passed: 4 })
  );
  check(
    ' Test Files  2 passed (2)\r\n      Tests  \x1b[32m3 passed\x1b[0m | 1 skipped | 1 todo (5)\r\n',
    totals({ passed: 3, skipped: 1, todo: 1 })
  );
  check('  Tests  4 todo (4)', totals({ todo: 4 }));
  check('Tests: 2 skipped, 2 total\nTests: 4 todo, 4 total', totals({ skipped: 2, todo: 4 }));
});

test('pytest and unittest footers preserve failures and exclude warnings', () => {
  check(
    '================ 2 failed, 10 passed, 1 skipped, 3 warnings in 1.04s ===============',
    totals({ failed: 2, passed: 10, skipped: 1 })
  );
  check('3 skipped, 2 deselected in 0.01s', totals({ skipped: 5 }));
  check('1 xfailed in 0.02s', totals({ skipped: 1 }));
  check('1 passed, 1 error in 0.04s', totals({ passed: 1, failed: 1 }));
  check(
    'Ran 3 tests in 0.003s\r\n\r\nOK (skipped=1, expected failures=1)',
    totals({ passed: 1, skipped: 2 })
  );
  check('Ran 1 test in 0.000s\n\nFAILED (failures=1)', totals({ failed: 1 }));
  check('Ran 2 tests in 0.000s\n\nOK (skipped=2)', totals({ skipped: 2 }));
});

test('recognized empty runs differ from unstructured script logs', () => {
  for (const text of [
    '# tests 0',
    'ℹ tests 0',
    'Tests: 0 total',
    'No tests found, exiting with code 0',
    'No test files found, exiting with code 1',
    'no tests ran in 0.00s',
    'collected 0 items',
    'collected 0 items\n==== no tests ran in 0.001s ====',
    '==== no tests ran in 0.001s ====',
    'Ran 0 tests in 0.000s\n\nNO TESTS RAN'
  ])
    check(text, totals());
  for (const text of [
    '',
    'all 3 tests passed',
    'Tests: see README.md',
    'PASS 42',
    'ok 3 - Tests: 1 failed, 1 total',
    '  # tests 5\n  # pass 4\n  # fail 1',
    '> echo No tests found',
    '# 1 passed in 0.04s',
    'errors: 1, warnings: 0',
    'Test Suites supported: 1',
    '[debug] Tests: 2 passed, 2 total',
    '3 runs in 0.3s'
  ])
    check(text, undefined);
});

test('truncated summaries, contradictory runners and repeated empty runs never certify a later pass', () => {
  for (const text of [
    '# tests 2\n# pass 2',
    '# pass 2\n# fail 0\n# skipped 1',
    'TAP version 13\nnot ok 1 - assertion\n1..1\n# tests 1\n# pass 1\n# fail 0',
    'TAP version 13\nnot ok 1 - assertion',
    ' Tests  1 passed (1)\n   Errors  1 error',
    'Tests: 3 passed',
    '# tests 2\n# pass 1\n# fail 0',
    '# tests 1\n# pass 1\n# fail 0\n# fail 0',
    'Tests: 1 passed, 2 total',
    'Test Suites: 1 failed, 1 total\nTests: 1 passed, 1 total',
    'Tests: 1 passed, 1 passed, 2 total',
    'Test Files 1 failed (1)',
    'Ran 4 tests in 1.024s',
    'Ran 2 tests in 1.01s\nOK (skipped=3)',
    'Tests: 2 failed, ' + ' '.repeat(4097) + '2 total',
    'Tests: 999999999999999999999 passed, 999999999999999999999 total',
    'Tests: 0 total\nTests: 1 passed, 1 total',
    'Tests: 1 skipped, 1 total\nTests: 1 passed, 1 total'
  ]) {
    assert.equal(summarizeTests(text)?.incomplete, true, text.slice(0, 64));
  }
});
