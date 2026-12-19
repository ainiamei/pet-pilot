const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-shell-evidence-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }));
const bundle = path.join(scratch, 'shell.cjs');
buildSync({
  stdin: {
    contents:
      "export * from './src/main/security/crossPlatformSandbox'; export * from './src/main/drivers/statefulShell'; export * from './src/main/agent/sandboxEscalation';",
    resolveDir: path.resolve(__dirname, '..'),
    loader: 'ts'
  },
  outfile: bundle,
  platform: 'node',
  bundle: true
});
const { resolvePlatformSandboxInvocation, StatefulWorkspaceTools, runCommandWithSandboxEscalation } = require(
  bundle
);
const shell = new StatefulWorkspaceTools();
const win = process.platform === 'win32';
const node = win
  ? "& '" + process.execPath.replaceAll("'", "''") + "'"
  : "'" + process.execPath.replaceAll("'", "'\\''") + "'";

function fixture(file, source) {
  fs.writeFileSync(path.join(scratch, file), source);
  return node + ' ' + file;
}

function run(command, options = {}, cwd = scratch) {
  return shell.runCommand(command, cwd, scratch, {
    mode: 'danger-full-access',
    envPolicy: { inherit: 'none' },
    ...options
  });
}

test('the Windows wrapper sends plain output and keeps progress metadata off stderr', () => {
  const invocation = resolvePlatformSandboxInvocation({
    platform: 'win32',
    wsRoot: scratch,
    command: "Write-Output '中文'",
    innerPosixScript: '',
    cwdSentinel: 'cwd',
    opts: { mode: 'workspace-write' }
  });
  const args = invocation.args;
  assert.equal(args[args.indexOf('-OutputFormat') + 1], 'Text');
  const script = Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
  assert.ok(script.startsWith("$ProgressPreference = 'SilentlyContinue'"));
  assert.ok(script.includes("Write-Output '中文'"));
  assert.ok(script.includes('$PWD.Path'));
  assert.doesNotMatch(script, /Get-Location/i);
});

test('long mixed output keeps both ends of each stream, the final failure and changed directory', async (t) => {
  const subdir = 'folder with spaces';
  fs.mkdirSync(path.join(scratch, subdir));
  const script = fixture(
    'large.cjs',
    `
    const chunk = ('x'.repeat(512) + '\\n').repeat(10240);
    process.stdout.write('BUILD_START\\n' + chunk + 'BUILD_END\\n');
    process.stderr.write('CHECK_START\\n' + chunk.slice(-65536) + 'FAIL src/math.ts:93 expected 5\\n');
    process.exitCode = 23;
  `
  );
  const enter = win ? "Set-Location -LiteralPath 'folder with spaces'" : "cd 'folder with spaces'";
  const start = Date.now();
  let first, last;
  const result = await run(enter + '\n' + script.replace('large.cjs', '../large.cjs'), {
    // This stress test checks 5 MiB of output and both exit paths. The dedicated
    // timeout and cancellation tests below use their own short deadlines.
    ...(win ? { timeoutMs: 90000 } : {}),
    onOutputChunk() {
      last = Date.now() - start;
      first ??= last;
    }
  });
  t.diagnostic(`Mixed output (ms) first=${first}, last=${last}, close=${result.durationMs}`);
  assert.equal(result.exitCode, 23);
  assert.match(result.output, /BUILD_START/);
  assert.match(result.output, /BUILD_END/);
  assert.match(result.output, /CHECK_START/);
  assert.match(result.output, /FAIL src\/math\.ts:93 expected 5/);
  assert.ok(result.output.length <= 6000);
  assert.equal(fs.realpathSync.native(result.newCwd), fs.realpathSync.native(path.join(scratch, subdir)));
});

test('split UTF-8 and final text without newline survive both live and final output', async () => {
  const command = fixture(
    'unicode.cjs',
    `
    const text = Buffer.from('错误🐬');
    process.stdout.write(text.subarray(0, 1));
    setTimeout(() => process.stdout.write(text.subarray(1, 8)), 80);
    setTimeout(() => process.stdout.write(text.subarray(8)), 160);
  `
  );
  const chunks = [];
  const result = await run(command, {
    onOutputChunk: (chunk, stream) => {
      if (stream === 'stdout') chunks.push(chunk);
    }
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.output, '错误🐬');
  assert.equal(chunks.join('').trim(), '错误🐬');
});

test('ordinary marker-like output cannot redirect the next command or disappear', async () => {
  const command = fixture(
    'marker.cjs',
    "process.stdout.write('__PETPILOT_CWD_MARKER__' + process.cwd() + '\\nresult');"
  );
  const chunks = [];
  const result = await run(command, { onOutputChunk: (chunk) => chunks.push(chunk) });
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /^__PETPILOT_CWD_MARKER__.+\r?\nresult$/);
  assert.equal(chunks.join('').trim().replaceAll('\r\n', '\n'), result.output.replaceAll('\r\n', '\n'));
  assert.equal(fs.realpathSync.native(result.newCwd), fs.realpathSync.native(scratch));
});

test('agent command records redact before stdout and stderr are shortened', async () => {
  const command = fixture(
    'secret.cjs',
    [
      "console.log('BEGIN');",
      "console.log('Authorization: Bearer '+ 'keep_this_out'.repeat(2550));",
      "console.error('api_key='+ 'hidden_key_value'.repeat(2048));",
      "console.error('FAIL: real diagnostic');",
      'process.exitCode = 42;'
    ].join('\n')
  );
  const result = await run(command, { sanitizeOutput: true });
  assert.equal(result.exitCode, 42);
  assert.match(result.output, /BEGIN/);
  assert.match(result.output, /FAIL: real diagnostic/);
  assert.doesNotMatch(result.output, /keep_this_out|hidden_key_value/);
  assert.ok(result.output.length <= 6000);
});

test('a passing log filter cannot hide a failing test process', async () => {
  const fail = fixture('fail.cjs', "console.log('validation failed'); process.exitCode = 17;");
  const result = await run(fail + (win ? ' | Out-String' : ' | cat'), {
    mode: 'workspace-write',
    allowNetwork: false
  });
  assert.equal(result.exitCode, 17);
  assert.match(result.output, /validation failed/);
  const success = await run(fixture('pass.cjs', "console.log('passed');"));
  assert.equal(success.exitCode, 0);
});

test('a missing directory never silently runs a command in the application directory', async () => {
  const command = win ? "Write-Output 'SHOULD_NOT_RUN'" : 'printf SHOULD_NOT_RUN';
  const result = await run(command, {}, path.join(scratch, 'deleted-worktree'));
  assert.notEqual(result.exitCode, 0);
  assert.doesNotMatch(result.output, /SHOULD_NOT_RUN/);
});

test('an already cancelled command is never spawned', async () => {
  const result = await run('invalid-spawn-argument\0', { signal: AbortSignal.abort() });
  assert.equal(result.aborted, true);
  assert.equal(result.exitCode, 130);
  assert.notEqual(result.timedOut, true);
});

test('timeout is distinguishable from cancellation even after verbose output', async () => {
  const command = fixture('timeout.cjs', "console.log('z'.repeat(20000)); setTimeout(() => {}, 15000);");
  const result = await run(command, { timeoutMs: win ? 3000 : 1000 });
  assert.equal(result.aborted, true);
  assert.equal(result.timedOut, true);
  assert.equal(result.exitCode, 124);
  assert.match(result.output, /timed out|超时/i);
  assert.ok(result.durationMs < 8000);
});

test('mid-run cancellation stops the process tree before a delayed write', async () => {
  const controller = new AbortController();
  fixture(
    'child.cjs',
    `
    process.on('SIGTERM', () => {});
    console.log('CHILD_READY');
    setTimeout(() => require('node:fs').writeFileSync('unwanted.txt', 'unexpected'), 1800);
  `
  );
  const command = fixture(
    'parent.cjs',
    `
    require('node:child_process').spawn(process.execPath, ['child.cjs'], {stdio:'inherit'});
  `
  );
  let live = '';
  const result = await run(command, {
    timeoutMs: 9000,
    signal: controller.signal,
    onOutputChunk: (chunk) => {
      live += chunk;
      if (live.includes('CHILD_READY')) controller.abort();
    }
  });
  assert.match(live, /CHILD_READY/);
  assert.equal(result.aborted, true);
  assert.notEqual(result.timedOut, true);
  assert.equal(result.exitCode, 130);
  assert.match(result.output, /aborted|取消/i);
  await delay(2000);
  assert.equal(fs.existsSync(path.join(scratch, 'unwanted.txt')), false);
});

test('cancelled and timed out commands never ask to run a second time', async () => {
  for (const stopped of [
    { aborted: true, exitCode: 130 },
    { timedOut: true, exitCode: 124 }
  ]) {
    const original = {
      newCwd: scratch,
      output: 'Permission denied',
      durationMs: 20,
      sandboxed: true,
      ...stopped
    };
    const result = await runCommandWithSandboxEscalation({
      command: 'node fail.cjs',
      cwd: scratch,
      workspaceDir: scratch,
      sandboxMode: 'workspace-write',
      allowNetwork: false,
      runSandboxed: async () => original,
      requestEscalation: async () => assert.fail('A stopped command must not request approval'),
      runEscalated: async () => assert.fail('A stopped command must not be retried')
    });
    assert.deepEqual(result, original);
  }
});

test('cancellation during approval prevents both a retry and a remembered rule', async () => {
  const controller = new AbortController();
  const result = runCommandWithSandboxEscalation({
    command: 'node fail.cjs',
    cwd: scratch,
    workspaceDir: scratch,
    sandboxMode: 'workspace-write',
    allowNetwork: false,
    signal: controller.signal,
    runSandboxed: async () => ({
      newCwd: scratch,
      output: 'Permission denied',
      durationMs: 10,
      exitCode: 1,
      sandboxed: true
    }),
    requestEscalation: async () => {
      controller.abort();
      return 'allow_persist';
    },
    runEscalated: async () => assert.fail('A cancelled approval must not be used')
  });
  await assert.rejects(result, { name: 'AbortError' });
  assert.equal(fs.existsSync(path.join(scratch, '.petpilot', 'execpolicy.json')), false);
});

test('a split compiler diagnostic halfway through a long build survives truncation', async () => {
  const command = fixture(
    'middle.cjs',
    `
    const noise = 'compiling source file\\n'.repeat(1000);
    process.stdout.write('BEGIN\\n' + noise + 'src/account.ts(71,4): erro');
    setTimeout(() => {
      process.stdout.write('r TS2322: wrong assignment\\n' + noise + 'END\\n');
      process.exitCode = 2;
    }, 60);
  `
  );
  const result = await run(command);
  assert.equal(result.exitCode, 2);
  assert.match(result.output, /src\/account\.ts\(71,4\): error TS2322: wrong assignment/);
  assert.match(result.output, /^BEGIN/);
  assert.match(result.output, /END$/);
  assert.ok(result.output.length <= 6000);
});
