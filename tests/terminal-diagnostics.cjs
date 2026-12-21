const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-diagnostics-'));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const bundle = path.join(root, 'diagnostics.cjs');
buildSync({
  stdin: {
    contents: [
      "export {detailDiagnostic} from './src/shared/terminalDiagnostics';",
      "export {isTerminalDetail,COMPACT_DIAGNOSTIC_CHARS} from './src/shared/terminalDetail';",
      "export {terminalQuoteVersion} from './src/shared/terminalQuote';",
      "export {TerminalDetails} from './src/main/store/terminalDetails';",
      "export {verifiedTerminalQuote} from './src/main/agent/terminalReferences';"
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '..'),
    loader: 'ts'
  },
  outfile: bundle,
  platform: 'node',
  bundle: true
});
const {
  detailDiagnostic,
  isTerminalDetail,
  COMPACT_DIAGNOSTIC_CHARS,
  terminalQuoteVersion,
  TerminalDetails,
  verifiedTerminalQuote
} = require(bundle);

const assertion =
  'AssertionError: 合计金额不匹配\n  Expected: 42\n  Received: 17\n    at sum (src/report.ts:51:9)';
const compiler = 'src/app.ts(33,10): error TS2322: Type "number" is not assignable to type "string".';
const omission = '\n…（已省略中间输出）…\n';

function picked(text, summary = '') {
  const range = detailDiagnostic(text, summary);
  if (!range) return;
  const { start, end } = range;
  assert.ok(start >= 0 && end > start && end <= text.length && end - start <= 3200);
  const value = text.slice(start, end);
  assert.doesNotMatch(value, /[\uD800-\uDFFF]/u);
  return value;
}

test('prefer a missing mismatch and source location to generic failures and known errors', () => {
  const prefix =
    '🌙 Building error-free code\nwarning: TypeError: legacy API\n' +
    compiler +
    '\n' +
    'progress 🐾\n'.repeat(800);
  const text = prefix + assertion + '\n' + 'stack frame\n'.repeat(2000) + 'npm error code 1';
  const summary = compiler + omission + assertion.split('\n')[0] + '\n…\nnpm error code 1';
  assert.deepEqual(detailDiagnostic(text, summary), {
    start: prefix.length,
    end: prefix.length + assertion.length
  });
  assert.equal(picked(text, summary + '\nExpected: 42\nReceived: 17'), assertion);
  assert.equal(picked(text, summary + '\n' + assertion.trim().replaceAll(/\n +/g, '\n')), undefined);
});

test('an assertion and its source location outrank the detached boolean footer', () => {
  const issue = 'AssertionError [ERR_ASSERTION]: minimum value is 40\n    at test (src/tax.cjs:3:4)';
  assert.equal(
    picked(issue + '\n    at node:internal/modules/foo:7:8\n  actual: false,\n  expected: true,'),
    issue
  );
});

for (const [format, message] of [
  [
    'TypeScript',
    compiler +
      "\n  Types of property 'amount' are incompatible.\n    Type 'null' is not assignable to type 'number'."
  ],
  [
    'Python',
    'Traceback (most recent call last):\n  File "app.py", line 27, in total\n    calc(item)\nValueError: invalid amount'
  ],
  [
    'Rust',
    'error[E0308]: mismatched types\n  --> src/main.rs:13:7\n   |\n13 | let a: usize = false;\n   |                ^^^^^ expected usize, found bool'
  ],
  ['pytest', '>     assert tax == 42\nE       assert 10 == 42\n\ntests/test_tax.py:19: AssertionError'],
  ['Node.js', 'TypeError [ERR_INVALID_ARG_TYPE]: Path must be a string\n    at open (src/io.js:12:8)'],
  [
    'TAP literal error',
    "not ok 7 - report\n  error: |-\n    Date should be formatted as YYYY-MM-DD\n  location: 'src/report.js:12:1'"
  ],
  ['Go', '--- FAIL: TestTotal (0.01s)\n    calc_test.go:17: got 3, want 4'],
  ['中文', '断言失败：税额不正确\n预期值：42\n实际值：17\n位置：src/税额.ts:51:9'],
  [
    'Java',
    'java.lang.IllegalArgumentException: invalid customer\n    at demo.User.load(User.java:22)\nCaused by: missing user id'
  ],
  [
    'TAP',
    [
      'not ok 1 - total',
      '  ---',
      '  duration_ms: 12.1',
      "  type: 'test'",
      "  location: '/app/test.js:14:5'",
      "  failureType: 'testCodeFailure'",
      '  error: |-',
      '    Expected values to be strictly equal:',
      '',
      '    2 !== 4',
      "  code: 'ERR_ASSERTION'",
      "  name: 'AssertionError'",
      '  expected: 4',
      '  actual: 2',
      "  operator: 'strictEqual'",
      '  stack: |-',
      '    TestContext.<anonymous> (C:\\app\\test.js:21:7)'
    ].join('\n')
  ],
  ['diff', 'AssertionError: values differ\n  + actual - expected\n\n  - true\n  + false']
]) {
  test(format + ' keeps contiguous evidence and excludes unrelated output', () => {
    const text = '开始\n' + message + '\nunrelated account data\nfinished\n';
    assert.equal(picked(text, '开始' + omission + 'finished'), message);
    assert.equal(picked(text, message), undefined);
  });
}

test('abstain when the detail only adds noise, warnings, summaries or unrelated stack frames', () => {
  const text = [
    'error-free run',
    '0 errors',
    'warning: error: obsolete flag',
    'npm ERR! code 1',
    'npm ERR! command failed',
    'error: could not compile due to 1 previous error',
    'Test Suites: 1 failed, 1 total',
    'FAIL src/total.test.ts',
    'Tests: 1 failed',
    'not ok 1 - total',
    '  ---',
    '  duration_ms: 90.45',
    '  ...',
    'Expected: 3',
    'updating fixture',
    'Received: 2',
    '    at sum (src/test.ts:12:43)',
    '完成'
  ].join('\n');
  assert.equal(picked(text), undefined);
  assert.equal(picked(assertion + '\n    at async test (node:internal/test:34:7)', assertion), undefined);
  assert.equal(picked('ok 1 - login\n' + compiler, compiler), undefined);
});

test('never join adjacent failures or bridge omissions and blank sections', () => {
  for (const boundary of [omission, '\n…\n', '\n...\n', '\n\n\n', '\nplain output\n']) {
    const [heading, ...rest] = assertion.split('\n');
    const message = rest.join('\n');
    assert.equal(picked(heading + boundary + message, heading), message);
  }
  assert.equal(picked(compiler + '\n' + assertion), assertion);
  assert.equal(picked(assertion + '\n' + compiler), assertion);
});

test('bound a very long diagnostic in UTF-16 without splitting an emoji', () => {
  const message = 'TypeError: ' + '🌙'.repeat(65000);
  const text = 'test\n' + message + '\nuser log';
  assert.equal(picked(text, message.slice(0, 240)), message.slice(0, 3199));
  assert.equal(picked('x'.repeat(180000) + '\n' + compiler), compiler);
  assert.equal(picked('a'.repeat(260000)), undefined);
});

test('avoid masked credentials even when they follow a stack frame or look like diagnostics', () => {
  const masked = '   password=[REDACTED]';
  assert.equal(picked(assertion + '\n' + masked, assertion), undefined);
  assert.equal(picked(assertion + '\n' + masked + '\n' + compiler), assertion);
  assert.equal(picked('TypeError: [REDACTED_PRIVATE_KEY]'), undefined);
  assert.equal(picked('Expected: [REDACTED]\nActual: [REDACTED_TOKEN]'), undefined);
});

test('unbounded indentation and one remaining UTF-16 unit never yield empty excerpts', () => {
  const huge = ' '.repeat(38000) + compiler;
  assert.equal(picked(huge), compiler);
  assert.equal(picked(huge, compiler), undefined);
  const first = 'Error: conversion failed'.padEnd(3198, 'a');
  assert.equal(picked(first + '\n🌙.ts:14:8', first), undefined);
  assert.equal(picked(first + '\n🌙.ts:14:8'), first);
  assert.equal(picked(' '.repeat(260000)), undefined);
});

function retained(text) {
  const details = new TerminalDetails(root, { isEncryptionAvailable: () => false });
  const target = { sessionId: 'session', messageId: 'assistant', logId: 'log' };
  const log = {
    id: target.logId,
    messageId: target.messageId,
    toolId: 'tool',
    toolIndex: 0,
    command: 'npm test',
    timestamp: 1,
    cwd: root,
    exitCode: 1,
    output: 'Tests failed'
  };
  const session = {
    id: target.sessionId,
    terminalLogs: [log],
    messages: [
      { id: target.messageId, role: 'assistant', toolCalls: [{ id: log.toolId, name: 'verify_project' }] }
    ]
  };
  details.retain(session, log, { text, truncated: false });
  assert.ok(log.detail?.diagnostic);
  function verify(range, options = {}) {
    const quote = {
      ...target,
      kind: 'terminal',
      id: 'quote',
      followUp: true,
      detail: true,
      ...range,
      ...options
    };
    quote.digest = createHash('sha256').update(terminalQuoteVersion(session, quote)).digest('hex');
    return verifiedTerminalQuote(session, quote, details).text;
  }
  return { details, target, session, meta: log.detail, verify };
}

test('a compact diagnosis stays within its selected failure and preserves the mismatch', () => {
  const prefix = '🌙 progress\n' + compiler + '\nnot relevant\n';
  const marker = 'AssertionError: conversion failed'.padEnd(2100, 'x');
  const proof = '  Expected: 42\n  Received: 17\n    at sum (src/report.ts:51:9)';
  const { meta, verify } = retained(prefix + marker + '\n' + proof + '\n' + compiler);
  assert.ok(isTerminalDetail(meta));
  assert.equal(verify(meta.diagnostic), marker + '\n' + proof);
  assert.ok(meta.compactDiagnostic);
  assert.equal(verify(meta.compactDiagnostic, { diagnosis: true }), proof);
  assert.equal(verify(meta.diagnostic, { diagnosis: true }), marker + '\n' + proof);
  assert.throws(() => verify(meta.compactDiagnostic));
  assert.throws(() =>
    verify({ ...meta.compactDiagnostic, start: meta.compactDiagnostic.start + 1 }, { diagnosis: true })
  );
  assert.equal(verify(meta.compactDiagnostic, { followUp: undefined }), proof);
});

test('compact selection never splits a fitting mismatch at a budget boundary', () => {
  const proof = '  Expected: 42\n  Received: 17\n    at sum (src/report.ts:51:9)';
  for (const size of [1971, 1977, 1985]) {
    const heading = 'AssertionError: mismatch'.padEnd(size, 'x');
    const { meta, verify } = retained(heading + '\n' + proof);
    assert.equal(verify(meta.compactDiagnostic, { diagnosis: true }), proof);
  }
});

test('long UTF-16 diagnostics have a bounded subrange with no split emoji', () => {
  const body = 'TypeError: ' + '🌙'.repeat(2500);
  const { meta, verify } = retained('prefix 🐾\n' + body + '\nend');
  assert.equal(COMPACT_DIAGNOSTIC_CHARS, 2000);
  const snippet = verify(meta.compactDiagnostic, { diagnosis: true });
  assert.equal(snippet, body.slice(0, 1999));
  assert.doesNotMatch(snippet, /[\uD800-\uDFFF]/u);
  assert.equal(verify(meta.diagnostic), body.slice(0, 3199));
  assert.equal(retained('Error: X'.padEnd(2000, 'a')).meta.compactDiagnostic, undefined);
});

test('compact metadata is contained, authenticated and optional for existing records', () => {
  const { meta, details, session, target } = retained(
    'start\n' + 'Error: too many arguments'.padEnd(2700, 'x') + '\nend'
  );
  const { diagnostic, compactDiagnostic } = meta;
  assert.ok(compactDiagnostic);
  for (const bad of [
    { start: diagnostic.start - 1, end: diagnostic.start + 30 },
    { start: diagnostic.end - 30, end: diagnostic.end + 1 },
    { start: diagnostic.start, end: diagnostic.start + 2001 },
    { ...compactDiagnostic, start: NaN },
    { ...compactDiagnostic, unexpected: true }
  ])
    assert.equal(isTerminalDetail({ ...meta, compactDiagnostic: bad }), false);
  assert.equal(isTerminalDetail({ ...meta, diagnostic: compactDiagnostic }), false);
  delete meta.compactDiagnostic;
  assert.ok(isTerminalDetail(meta));
  assert.throws(() => details.read(session, target));
  meta.compactDiagnostic = { ...compactDiagnostic, end: compactDiagnostic.end - 1 };
  assert.ok(isTerminalDetail(meta));
  assert.throws(() => details.read(session, target));
  meta.compactDiagnostic = compactDiagnostic;
  assert.ok(details.read(session, target));
});
