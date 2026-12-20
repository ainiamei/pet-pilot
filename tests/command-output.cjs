const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-command-output-'));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const bundle = path.join(root, 'command-output.cjs');
buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/agent/commandOutput.ts')],
  outfile: bundle,
  platform: 'node',
  bundle: true
});
const { CommandOutput, CommandTextFilter, sanitizeCommandText } = require(bundle);
const limit = 12 * 1024;

test('CR replaces progress in place and a split CRLF still commits the visible line', () => {
  const log = new CommandOutput();
  assert.deepEqual(log.snapshot(), { output: '', truncated: false });
  log.write('开始\r\n1%\r', 'stdout');
  assert.equal(log.snapshot().output, '开始\n1%');
  log.write('20%\r完成\r', 'stdout');
  log.write('\n最后没有换行', 'stdout');
  assert.deepEqual(log.snapshot(), { output: '开始\n完成\n最后没有换行', truncated: false });
  assert.equal(sanitizeCommandText('10%\r100%\r\nOK'), '100%\nOK');
});

test('split ANSI, OSC, DCS and invisible direction controls cannot enter any preview', () => {
  const log = new CommandOutput();
  const source =
    '\x1b[32m就绪\x1b[0m\x1b]8;;https://hidden.example\x1b\\链接\x1b]8;;\x07' +
    '\x1bPclipboard-data\x1b\\\x9b31m红\x9b0m\x9dprivate\x9c' +
    '\u0000\u0007\u0008\u007f\u200b\u202e\u2066\u2069\uFEFF\t完成';
  for (const ch of source.split('')) {
    log.write(ch, 'stderr');
    assert.doesNotMatch(
      log.snapshot().output,
      /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202e\u2066\u2069]|hidden|clipboard|private|31m|32m/
    );
  }
  assert.equal(log.snapshot().output, '就绪链接红\t完成');
  assert.equal(sanitizeCommandText(source), log.snapshot().output);
});

test('independent streams preserve progress and never join a secret to an unrelated line', () => {
  const log = new CommandOutput();
  log.write('1%\r', 'stdout');
  log.write('警告\n', 'stderr');
  log.write('99%\nAPI_', 'stdout');
  log.write('错误\n', 'stderr');
  log.write('KEY=concealed', 'stdout');
  assert.match(log.snapshot().output, /警告\n99%\n错误\nAPI_KEY=\[REDACTED\]/);
  log.write('\n\x1b]title', 'stdout');
  log.write('诊断', 'stderr');
  log.write('\x07', 'stdout');
  assert.match(log.snapshot().output, /诊断/);
  assert.doesNotMatch(log.snapshot().output, /concealed|title/);
});

test('partial UTF-16 pairs and a multibyte tail boundary preserve whole Chinese and emoji characters', () => {
  const log = new CommandOutput();
  const family = '协作👩‍💻';
  for (const ch of family.split('')) {
    log.write(ch, 'stdout');
    assert.doesNotMatch(log.snapshot().output, /[\ud800-\udfff\ufffd]/u);
  }
  assert.equal(log.snapshot().output, family);
  log.write('汉🚀'.repeat(5000) + '尾巴', 'stdout');
  const view = log.snapshot();
  assert.equal(view.truncated, true);
  assert.ok(Buffer.byteLength(view.output) <= limit);
  assert.ok(Buffer.byteLength(view.output) >= limit - 3);
  assert.doesNotMatch(view.output, /[\ud800-\udfff\ufffd]/u);
  assert.ok(view.output.endsWith('汉🚀尾巴'));
});

test('every refresh masks labeled credentials and recognizable standalone key prefixes', () => {
  for (const prefix of [
    'api_key=',
    'OPENAI_API_KEY = ',
    '--api-key ',
    '--token=',
    'Bearer ',
    'Authorization: Bearer ',
    'Authorization: Basic ',
    'X-API-Key: ',
    'access_token=',
    'refreshToken:',
    'clientSecret=',
    'AWS_SECRET_ACCESS_KEY=',
    'PASSWORD=',
    'Cookie: session=',
    'https://example.test/?token=',
    'api_\x1b[32mkey\x1b[0m=',
    'sk-',
    'sk-proj-',
    'ghp_',
    'github_pat_',
    'AKIA',
    'AIza',
    'glpat-',
    'xoxb-',
    'hf_'
  ]) {
    const log = new CommandOutput();
    const raw = 'before ' + prefix + 'qZ-private1234567890';
    for (const ch of raw) {
      log.write(ch, 'stdout');
      assert.doesNotMatch(log.snapshot().output, /qZ|private123|567890/, prefix);
    }
    assert.match(log.snapshot().output, /REDACTED/, prefix);
    assert.equal(sanitizeCommandText(raw), log.snapshot().output, prefix);
    log.write('\nsafe next line', 'stdout');
    assert.ok(log.snapshot().output.endsWith('safe next line'));
  }
});

test('redaction preserves adjacent options, escaped quoted values and ordinary output', () => {
  const raw =
    'run --password "pass phrase \\"more\\"" --token=abc123 --test start\n' +
    '{"api_key":"another secret","message":"ok"}\n' +
    "TOKEN='two words' npm test";
  const safe = sanitizeCommandText(raw);
  assert.doesNotMatch(safe, /pass phrase|more|abc123|another secret|two words/);
  assert.match(safe, /--test start/);
  assert.match(safe, /"message":"ok"/);
  assert.match(safe, /npm test$/);
  const ordinary =
    'npm run check -- --verbose\nToken usage 120\nbasic usage\nnpm_package_name\nPWD=/tmp\ncode 42\n';
  assert.equal(sanitizeCommandText(ordinary), ordinary);
});

test('incomplete PEM blocks are private even across writes and blank lines', () => {
  const log = new CommandOutput();
  for (const part of [
    'header\n-----BE',
    'GIN RSA PRIVATE KEY-----\r',
    '\nkeymaterial\n\n',
    'secondpayload',
    '\n-----END RSA PRI',
    'VATE KEY-----\nOK'
  ]) {
    log.write(part, 'stdout');
    assert.doesNotMatch(log.snapshot().output, /keymaterial|secondpayload/);
  }
  assert.match(log.snapshot().output, /REDACTED/);
  assert.ok(log.snapshot().output.endsWith('OK'));
  assert.doesNotMatch(sanitizeCommandText('-----BEGIN PRIVATE KEY-----\nkeymaterial'), /keymaterial/);
});

test('a secret spanning the truncation boundary never leaves its suffix in an output frame', () => {
  for (const prefix of ['TOKEN=', 'sk-proj-', 'Bearer ', 'api_key="']) {
    const log = new CommandOutput();
    log.write('x'.repeat(limit - 4) + ' ' + prefix, 'stdout');
    for (let i = 0; i < 16; i++) {
      log.write('neverPrint'.repeat(1200), 'stdout');
      assert.doesNotMatch(log.snapshot().output, /neverPrint/);
    }
    log.write('privateTail' + (prefix.endsWith('"') ? '"' : '') + ' --safe\ndone', 'stdout');
    assert.doesNotMatch(log.snapshot().output, /privateTail|neverPrint/);
    assert.ok(log.snapshot().output.endsWith('--safe\ndone'));
  }
});

test('5 MiB of build logs and a 5 MiB single line retain only recent output with bounded processing time', (t) => {
  for (const line of ['build: ' + 'a'.repeat(504) + '\n', 'x'.repeat(512)]) {
    const log = new CommandOutput();
    const input = line.repeat(10240);
    const start = performance.now();
    log.write('HEAD\n', 'stdout');
    log.write(input, 'stdout');
    log.write('DONE', 'stderr');
    const frame = log.snapshot();
    const took = performance.now() - start;
    t.diagnostic('5 MiB in ' + Math.round(took) + ' ms');
    assert.ok(took < 5000);
    assert.ok(Buffer.byteLength(frame.output) <= limit);
    assert.equal(frame.truncated, true);
    assert.doesNotMatch(frame.output, /HEAD/);
    assert.ok(frame.output.endsWith('DONE'));
  }
});

test('one-shot sanitization has no display length cap', () => {
  const raw = '安全文字'.repeat(18000) + ' API_KEY=private\nEND';
  const clean = sanitizeCommandText(raw);
  assert.equal(clean, raw.replace('private', '[REDACTED]'));
});

test('a long unfinished stream does not hide a more recent diagnostic on the other pipe', () => {
  const log = new CommandOutput();
  log.write('old'.repeat(15000), 'stdout');
  log.write('FAIL: latest\n', 'stderr');
  assert.ok(log.snapshot().output.endsWith('FAIL: latest\n'));
});

test('the per-pipe filter emits before truncation and finishes incomplete lines exactly once', () => {
  const pieces = [];
  const filter = new CommandTextFilter((text) => pieces.push(text));
  filter.write('0%\r100%\r');
  filter.write('\nAPI_');
  assert.equal(pieces.join(''), '100%\n');
  filter.write('KEY=' + 'never-visible'.repeat(25000));
  filter.write('privateTail\n');
  filter.write('final');
  filter.finish();
  filter.finish();
  filter.write('late');
  assert.equal(pieces.join(''), '100%\nAPI_KEY=[REDACTED]\nfinal');
  assert.ok(pieces.every((part) => !part.includes('never-visible')));
});

test('the final-output filter emits large unterminated lines incrementally, without splitting emoji', () => {
  const raw = 'a'.repeat(limit - 1) + '🐬' + 'z'.repeat(5 * 1024 * 1024);
  let size = 0;
  const filter = new CommandTextFilter((text) => {
    assert.ok(text.length <= limit * 3);
    assert.doesNotMatch(text, /[\ud800-\udfff\ufffd]/u);
    size += text.length;
  });
  filter.write(raw);
  assert.ok(size > raw.length / 2);
  filter.finish();
  assert.equal(size, raw.length);
});

test('multiline quoted credentials and CR-only private-key records cannot escape redaction', () => {
  const lines = 'password="privateValue\nprivateTail" --verbose\nOK';
  assert.doesNotMatch(sanitizeCommandText(lines), /privateValue|privateTail/);
  assert.match(sanitizeCommandText(lines), /--verbose\nOK/);
  assert.doesNotMatch(sanitizeCommandText('-----BEGIN PRIVATE KEY-----\rprivateTail'), /privateTail/);
});

test('a burst of short lines is sanitized and delivered in bounded batches on every read', () => {
  const pieces = [];
  const filter = new CommandTextFilter((text) => pieces.push(text));
  filter.write('first\n');
  assert.deepEqual(pieces, ['first\n']);
  const repeated = 'build output 📝\n'.repeat(16000);
  filter.write(repeated + 'api_key=hide_this_value\nlast');
  assert.ok(pieces.length < 36);
  assert.ok(pieces.every((text) => text.length <= limit * 3 && text.isWellFormed()));
  assert.equal(pieces.join(''), 'first\n' + repeated + 'api_key=[REDACTED]\n');
  filter.finish();
  assert.equal(pieces.at(-1), 'last');
});
