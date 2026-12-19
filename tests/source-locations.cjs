const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-source-locations-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
const bundle = path.join(scratch, 'locations.cjs');
buildSync({
  entryPoints: [path.resolve(__dirname, '../src/shared/sourceLocations.ts')],
  bundle: true,
  platform: 'node',
  outfile: bundle
});
const { parseSourceLocation, findDiagnosticLocations } = require(bundle);

test('parses complete source locations without losing directory, case, line or column', () => {
  const examples = [
    ['README', 'README', 1, 1],
    ['./src/a.ts', './src/a.ts', 1, 1],
    ['src/项目 1/表单.ts:11', 'src/项目 1/表单.ts', 11, 11],
    ['/opt/My App (Dev)/main.ts:14:2', '/opt/My App (Dev)/main.ts', 14, 14, 2],
    ['src/component.tsx:3-9', 'src/component.tsx', 3, 9],
    ['src/入口%20定义.ts#L121', 'src/入口 定义.ts', 121, 121],
    ['%E5%BC%80%E5%8F%91%2Fmain.go#L4-L8', '开发/main.go', 4, 8],
    ['C:\\Dev\\Dir 1\\Foo.ts(2, 8)', 'C:\\Dev\\Dir 1\\Foo.ts', 2, 2, 8],
    ['d:/project/INDEX.ts:8:99', 'd:/project/INDEX.ts', 8, 8, 99],
    ['file:///C:/My%20App/index.ts:9:3', 'C:/My App/index.ts', 9, 9, 3],
    ['file://localhost/tmp/src/main.ts#L5-L15', '/tmp/src/main.ts', 5, 15],
    ['file:///Users/张%20三/app.js:42', '/Users/张 三/app.js', 42, 42],
    ['File "pkg/test_main.py", line 21', 'pkg/test_main.py', 21, 21]
  ];
  for (const [input, path, line, endLine, column] of examples) {
    const expected = { path, line, endLine };
    if (column) expected.column = column;
    assert.deepEqual(parseSourceLocation(input), expected, input);
  }
});

test('rejects malformed coordinates, ambiguous references, control characters and nonlocal targets', () => {
  const invalid = [
    null,
    42,
    {},
    '',
    ' ',
    '.',
    '/dir/',
    'src/.',
    'src/app.ts:0',
    'a.ts:5:0',
    'a.ts:-1',
    'a.ts:1:2:3',
    'a.ts:6-5',
    'a.ts(7,0)',
    'a.ts(7,x)',
    'a.ts#L4-L2',
    'a.ts#L3-4',
    'a.ts#L9007199254740992',
    'a.ts:4#L6',
    'a.ts:4 followup',
    '12:34:56',
    'file:///a.ts?x=1',
    'https://example.org/src/foo.ts:9',
    'vscode://file/tmp/file.ts:19',
    'node:internal/modules/foo.js:5',
    'data:text/plain,foo.ts',
    'javascript:alert(1)',
    'file:src/main.ts',
    'file://remote/tmp/main.ts:3',
    'file:////host/path.ts',
    '//server/share/app.ts',
    '\\\\server\\share\\src.ts',
    'C:src/main.ts',
    'dir/../src/a.ts',
    'C:\\dir\\..\\a.ts',
    'file:///tmp/%2e%2e/foo.ts',
    'src%2F..%2Fother.ts',
    '%2E%2E%5Cfile.ts',
    '%252E%252E/file.ts',
    '%2f%2fhost/one.ts',
    'file.ts%00',
    'a%0Ab.ts',
    'a\r\nb.ts',
    '\u202efoo.ts',
    'a%E0%A4.ts',
    'a'.repeat(4097)
  ];
  for (const input of invalid) assert.equal(parseSourceLocation(input), undefined, String(input));
});

test('extracts TS, Go, Rust, Node and Python references in order and deduplicates exact locations', () => {
  const log = [
    'src/billing.ts(18,7): error TS2322: Type mismatch.',
    'src/billing.ts:18:7 - error TS2322: Type mismatch.',
    'src/billing.ts:18:5 - error TS2345: Invalid argument.',
    'C:\\工 作\\src\\component.tsx:8:12: error TS2322: ...',
    '\x1b[31mserver_test.go:27:\x1b[0m expected 200, got 500',
    '   --> src/lib.rs:14:9',
    '    at Object.run (/opt/测试 (A)/app.js:7:8)',
    '    at async file:///Users/dev/My%20App/index.mjs:10:2',
    '  File "tests/测试 1.py", line 8, in test_main',
    'tests/test_auth.py:42: in test_login',
    'tests/test_auth.py:44: AssertionError',
    'FAILED tests/test_auth.py::test_login - AssertionError'
  ].join('\r\n');
  const expected = [
    'src/billing.ts(18,7)',
    'src/billing.ts:18:5',
    'C:\\工 作\\src\\component.tsx:8:12',
    'server_test.go:27',
    'src/lib.rs:14:9',
    '/opt/测试 (A)/app.js:7:8',
    'file:///Users/dev/My%20App/index.mjs:10:2',
    'File "tests/测试 1.py", line 8',
    'tests/test_auth.py:42',
    'tests/test_auth.py:44'
  ];
  const locations = findDiagnosticLocations(log);
  assert.deepEqual(
    locations.map((item) => item.target),
    expected
  );
  for (const { target, ...location } of locations) {
    assert.deepEqual(parseSourceLocation(target), location);
  }
});

test('never retries a rejected prefix as a matching shorter file or links plain log text', () => {
  const lines = [
    'Error: see src/app.ts:4:5',
    'FAILED tests/test_example.py::test_x',
    'at main (https://example.org/src/main.js:2:3)',
    'at https://example.org (src/main.js:2:3)',
    'at ../outside (app.ts:4:5)',
    'file://other-host/src/main.ts:33:4',
    'at node:internal/loader.js:7:8',
    'at run (../src/entry.js:3:9)',
    'File "../src/example.py", line 3, in main',
    '--> %2e%2e/lib.rs:8:9',
    'C:\\files\\..\\other.ts:6:9: error',
    'http://unknown/a.ts:9: error src/b.ts:1:2',
    'src/missing.ts',
    'src/broken.ts:0: error',
    '12:34:56',
    'npm ERR! code 1'
  ];
  assert.deepEqual(findDiagnosticLocations(lines.join('\n')), []);
  assert.deepEqual(findDiagnosticLocations(null), []);
});

test('bounds diagnostic work and discards partial log lines without interpreting their tail as a path', () => {
  const budget = 128 * 1024;
  const tail = 'src/forged.ts:1:1\n';
  const truncated = 'https://host/' + tail + 'a'.repeat(budget - tail.length);
  assert.deepEqual(findDiagnosticLocations(truncated), []);
  const intact = 'previous line\n' + tail + 'a'.repeat(budget - tail.length);
  assert.equal(findDiagnosticLocations(intact)[0].target, tail.trim());
  const many = Array.from({ length: 1000 }, (_, i) => 'src/file.ts:' + (i + 1));
  assert.equal(findDiagnosticLocations(many.join('\n')).length, 32);
  const noisy = [
    'x'.repeat(1024 * 1024),
    ...Array(20).fill('(:1'.repeat(1300) + '(2,' + ' '.repeat(3900)),
    'src/real.ts:2: error'
  ].join('\n');
  const start = performance.now();
  assert.deepEqual(
    findDiagnosticLocations(noisy).map((item) => item.target),
    ['src/real.ts:2']
  );
  assert.ok(performance.now() - start < 1000);
});
