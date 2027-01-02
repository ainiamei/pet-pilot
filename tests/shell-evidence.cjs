const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { after, test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-shell-evidence-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }));
const bundle = path.join(scratch, 'shell.cjs');
require('./build-stop-worker.cjs')(scratch);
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
  assert.ok(script.indexOf('Import-Module') > 0);
  for (const suffix of ['Utility', 'Management']) {
    const name = 'Microsoft.PowerShell.' + suffix;
    assert.ok(script.includes('"$PSHOME\\Modules\\' + name + '\\' + name + '.psd1"'));
  }
  assert.doesNotMatch(script, /PSModulePath|UserProfile/i);
});

test('Windows cmdlet loading leaves native commands untouched and installs policy guards last', () => {
  const scriptFor = (command) => {
    const { args } = resolvePlatformSandboxInvocation({
      platform: 'win32',
      wsRoot: scratch,
      command,
      innerPosixScript: '',
      cwdSentinel: 'cwd',
      opts: { mode: 'read-only', allowNetwork: false }
    });
    return Buffer.from(args.at(-1), 'base64').toString('utf16le');
  };
  assert.doesNotMatch(scriptFor('node index.cjs'), /Import-Module/);
  assert.doesNotMatch(scriptFor('npm run test:ci'), /Import-Module/);
  for (const command of [
    "Set-Location -LiteralPath '文件夹'",
    'node main.cjs | Out-String',
    'Get-ChildItem',
    'cd src',
    '& .\\build.ps1'
  ]) {
    const script = scriptFor(command);
    const start = script.indexOf('Import-Module');
    const guard = script.indexOf('function Set-Content');
    assert.ok(start > 0 && start < guard && guard < script.indexOf(command), command);
    assert.ok(script.indexOf('function Invoke-WebRequest') > start);
  }
});

test('Windows cmdlet startup preserves the read-only file guard', { skip: !win }, async (t) => {
  const target = path.join(scratch, 'guard-check.txt');
  const result = await run("Set-Content -LiteralPath 'guard-check.txt' -Value 'blocked'", {
    mode: 'read-only',
    allowNetwork: false
  });
  t.diagnostic('Guarded cmdlet (ms) close=' + result.durationMs);
  assert.equal(result.sandboxViolation, true);
  assert.match(result.output, /SANDBOX_VIOLATION/);
  assert.notEqual(result.exitCode, 0);
  assert.equal(fs.existsSync(target), false);
});

test('long mixed output keeps both ends of each stream, the final failure and changed directory', async (t) => {
  const subdir = 'folder with spaces';
  fs.mkdirSync(path.join(scratch, subdir));
  const script = fixture(
    'large.cjs',
    `
    const fs=require('node:fs');
    const chunk = ('x'.repeat(512) + '\\n').repeat(10240);
    process.stdout.write('BUILD_START\\n');
    const deadline=Date.now()+7000;
    const poll=setInterval(()=>{
      if(!fs.existsSync('ready.signal')){
        if(Date.now()>deadline) {clearInterval(poll); process.exitCode=24;}
        return;
      }
      clearInterval(poll);
      process.stdout.write(chunk + 'BUILD_END\\n');
      process.stderr.write('CHECK_START\\n' + chunk.slice(-65536) + 'FAIL src/math.ts:93 expected 5\\n');
      process.exitCode = 23;
    },15);
  `
  );
  const enter = win ? "Set-Location -LiteralPath 'folder with spaces'" : "cd 'folder with spaces'";
  const start = Date.now();
  let first, last;
  let initial = '';
  let notified = false;
  const result = await run(enter + '\n' + script.replace('large.cjs', '../large.cjs'), {
    // This stress test checks 5 MiB of output and both exit paths. The dedicated
    // timeout and cancellation tests below use their own short deadlines.
    ...(win ? { timeoutMs: 90000 } : {}),
    onOutputChunk(chunk, stream) {
      last = Date.now() - start;
      first ??= last;
      if (stream === 'stdout' && !notified) {
        initial += chunk;
        if (initial.includes('BUILD_START')) {
          // Only a live delivery can unblock the child. A replay at exit is too late.
          fs.writeFileSync(path.join(scratch, subdir, 'ready.signal'), 'go');
          notified = true;
        }
      }
    }
  });
  t.diagnostic(`Mixed output (ms) first=${first}, last=${last}, close=${result.durationMs}`);
  assert.equal(result.exitCode, 23);
  assert.ok(notified);
  assert.ok(
    Number.isSafeInteger(result.firstOutputMs) &&
      result.firstOutputMs >= 0 &&
      result.firstOutputMs < result.durationMs
  );
  assert.ok(first < 15000, 'first output took ' + first + ' ms');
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

test('only opted-in sanitized commands retain a missing middle line without changing the short receipt', async () => {
  const command = fixture(
    'retained.cjs',
    [
      "const lines = '核对条目 🧾\\r\\n'.repeat(1800);",
      "process.stdout.write('  start\\r\\n' + lines + '\\x1b[32m  票据 PP88888\\x1b[0m\\r\\napi_');",
      "process.stderr.write('Authorization: Bearer sensitive\\r\\n');",
      'setTimeout(() => {',
      "  process.stdout.write('key=hidden\\r\\n\\x1b]52;c;hidden-clipboard\\x07' + lines + 'finish');",
      "  process.stderr.write('Tests: 1 failed, 2 passed, 3 total\\r\\n');",
      '  process.exitCode = 10;',
      '}, 20);'
    ].join('\n')
  );
  const options = { sanitizeOutput: true, collectTests: true };
  const normal = await run(command, options);
  assert.equal('detailOutput' in normal, false);
  const result = await run(command, { ...options, collectTerminalDetail: true });
  assert.equal(result.exitCode, 10);
  assert.equal(result.output, normal.output);
  assert.ok(result.output.length <= 6000);
  assert.doesNotMatch(result.output, /PP88888/);
  assert.equal(result.tests.failed, 1);
  assert.equal(result.tests.passed, 2);
  assert.deepEqual(result.tests, normal.tests);
  const { text, truncated } = result.detailOutput;
  assert.equal(truncated, false);
  assert.match(text, /^  start\n核对条目 🧾\n/);
  assert.match(text, /\n  票据 PP88888\napi_key=\[REDACTED\]\n/);
  assert.match(text, /\nfinish\nAuthorization: \[REDACTED\]\nTests: 1 failed, 2 passed, 3 total\n$/);
  assert.doesNotMatch(text, /hidden|sensitive|\x1b|\r|\uFFFD/);
  assert.ok(text.isWellFormed());
});

test('detail uses a shared limit, always retaining ends and the shorter stream', async () => {
  const command = fixture(
    'bounded.cjs',
    [
      "const short='只出现一次 🐬';",
      "const long='BEGIN\\n' + '🧭'.repeat(260000) + '\\nEND';",
      "process.stdout.write(process.argv[2]==='err' ? short : long);",
      "process.stderr.write(process.argv[2]==='out' ? short : long);",
      'process.exitCode=9;'
    ].join('\n')
  );
  for (const direction of ['out', 'err', 'both']) {
    const result = await run(command + ' ' + direction, {
      sanitizeOutput: true,
      collectTerminalDetail: true
    });
    const { text, truncated } = result.detailOutput;
    assert.equal(result.exitCode, 9);
    assert.ok(truncated);
    assert.ok(text.length <= 256 * 1024 && text.length >= 256 * 1024 - 4);
    assert.ok(text.isWellFormed());
    assert.ok(!text.includes('\uFFFD'));
    const count = direction === 'both' ? 2 : 1;
    for (const needle of ['BEGIN\n', '\nEND', '…（已省略中间输出）…'])
      assert.equal(text.split(needle).length, count + 1);
    if (direction === 'err') assert.ok(text.startsWith('只出现一次 🐬\nBEGIN\n'));
    if (direction === 'out') assert.ok(text.endsWith('\nEND\n只出现一次 🐬'));
    if (direction === 'both') assert.ok(text.includes('\nEND\nBEGIN\n'));
  }
});

test('detail counts normalized, masked UTF-16 text before deciding whether to clip', async (t) => {
  let child;
  t.mock.method(childProcess, 'spawn', () => {
    child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough()
    });
    return child;
  });
  const capture = async (stdout, stderr = '') => {
    const finished = run('fixture', { collectTerminalDetail: true, sanitizeOutput: true });
    child.stdout.end(stdout);
    child.stderr.end(stderr);
    child.emit('close', 0);
    return (await finished).detailOutput;
  };
  const limit = 256 * 1024;
  const redacted = 'api_key=[REDACTED]\n';
  const stderr = '诊断🔧\n';
  const body = ' ' + 'x'.repeat(limit - redacted.length - stderr.length - 4) + '🧾';
  const raw = 'api_key=' + 'private'.repeat(60000) + '\r\n' + body;
  const exact = await capture(raw + '\r\n', stderr);
  assert.equal(exact.text.length, limit);
  assert.equal(exact.truncated, false);
  assert.equal(exact.text, redacted + body + '\n' + stderr);
  assert.deepEqual(await capture(raw, stderr), exact);
  const over = await capture(raw + '!', stderr);
  assert.equal(over.truncated, true);
  assert.ok(over.text.length <= limit && over.text.endsWith('🧾!\n' + stderr));
  assert.ok(over.text.isWellFormed() && !over.text.includes('private'));
  assert.equal(await capture(' '.repeat(limit + 1)), undefined);
});

test('short receipts and unfiltered streams never create a detail record', async () => {
  const command = fixture('detail-disabled.cjs', "process.stdout.write('abc'.repeat(+process.argv[2]));");
  for (const [n, sanitizeOutput] of [
    [1, true],
    [4000, false]
  ]) {
    const result = await run(command + ' ' + n, { sanitizeOutput, collectTerminalDetail: true });
    assert.equal(result.exitCode, 0);
    assert.equal('detailOutput' in result, false);
  }
});

test('a passing log filter cannot hide a failing test process', async (t) => {
  const fail = fixture('fail.cjs', "console.log('validation failed'); process.exitCode = 17;");
  const result = await run(fail + (win ? ' | Out-String' : ' | cat'), {
    mode: 'workspace-write',
    allowNetwork: false
  });
  t.diagnostic('Filtered output (ms) first=' + result.firstOutputMs + ', close=' + result.durationMs);
  assert.equal(result.exitCode, 17);
  assert.ok(result.firstOutputMs < 15000, 'filter took ' + result.firstOutputMs + ' ms');
  assert.match(result.output, /validation failed/);
  const success = await run(fixture('pass.cjs', "console.log('passed');"));
  assert.equal(success.exitCode, 0);
  assert.equal(success.stopConfirmed, undefined);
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
  assert.equal(result.stopConfirmed, true);
  assert.equal(result.exitCode, 130);
  assert.notEqual(result.timedOut, true);
});

test('timeout is distinguishable from cancellation even after verbose output', async () => {
  const command = fixture('timeout.cjs', "console.log('z'.repeat(20000)); setTimeout(() => {}, 15000);");
  const result = await run(command, { timeoutMs: win ? 3000 : 1000 });
  assert.equal(result.aborted, true);
  assert.equal(result.timedOut, true);
  assert.equal(result.stopConfirmed, true);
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
  assert.equal(result.stopConfirmed, true);
  assert.notEqual(result.timedOut, true);
  assert.equal(result.exitCode, 130);
  assert.match(result.output, /aborted|取消/i);
  await delay(2000);
  assert.equal(fs.existsSync(path.join(scratch, 'unwanted.txt')), false);
});

test('cancel and timeout stop descendants with closed stdio before resuming, without stopping a neighbouring task', async () => {
  fixture(
    'quiet-child.cjs',
    `
      const fs = require('node:fs');
      const name = process.argv[2];
      process.on('SIGTERM', () => {});
      process.send('ready');
      process.disconnect();
      const poll = setInterval(() => {
        if (fs.existsSync(name + '.resume')) {
          fs.writeFileSync(name + '.late', 'unexpected');
          clearInterval(poll);
        }
      }, 20);
      setTimeout(() => clearInterval(poll), 12000).unref();
    `
  );
  const launch = fixture(
    'quiet-parent.cjs',
    `
      const leaf = require('node:child_process').fork('quiet-child.cjs', [process.argv[2]], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc']
      });
      leaf.on('message', () => console.log('LEAF_READY'));
    `
  );
  const neighbour = run(
    fixture(
      'neighbour.cjs',
      `
      const fs = require('node:fs');
      const poll = setInterval(() => {
        if (fs.existsSync('cancel.resume') && fs.existsSync('timeout.resume')) {
          clearInterval(poll);
          console.log('NEIGHBOUR_FINISHED');
        }
      }, 20);
      setTimeout(() => process.exit(7), 15000).unref();
    `
    )
  );
  const attempts = ['cancel', 'timeout'].map(async (name) => {
    const controller = new AbortController();
    const timeoutMs = name === 'timeout' ? (win ? 4500 : 1800) : 9000;
    let output = '';
    const result = await run(launch + ' ' + name, {
      timeoutMs,
      signal: controller.signal,
      onOutputChunk(chunk) {
        output += chunk;
        if (name === 'cancel' && output.includes('LEAF_READY')) controller.abort();
      }
    });
    fs.writeFileSync(path.join(scratch, name + '.resume'), '');
    return { name, output, result };
  });
  const results = await Promise.all(attempts);
  const control = await neighbour;
  assert.equal(control.exitCode, 0);
  assert.match(control.output, /NEIGHBOUR_FINISHED/);
  await delay(300);
  for (const { name, output, result } of results) {
    assert.match(output, /LEAF_READY/);
    assert.equal(result.exitCode, name === 'cancel' ? 130 : 124);
    assert.equal(fs.existsSync(path.join(scratch, name + '.late')), false);
    assert.equal(result.stopConfirmed, true);
  }
});

test('missing POSIX worker falls back to bounded local escalation', { skip: win }, async () => {
  const dir = path.join(scratch, 'no-worker');
  fs.mkdirSync(dir);
  const target = path.join(dir, 'shell.cjs');
  fs.copyFileSync(bundle, target);
  const isolated = new (require(target).StatefulWorkspaceTools)();
  const controller = new AbortController();
  const command = fixture(
    'ignore-term.cjs',
    "process.on('SIGTERM', () => {});console.log('READY');setTimeout(() => {}, 9000);"
  );
  const result = await isolated.runCommand(command, scratch, scratch, {
    mode: 'danger-full-access',
    envPolicy: { inherit: 'none' },
    signal: controller.signal,
    onOutputChunk(chunk) {
      if (chunk.includes('READY')) controller.abort();
    }
  });
  assert.equal(result.stopConfirmed, true);
  assert.equal(result.exitCode, 130);
});

for (const persistent of [false, true]) {
  test(
    'POSIX stop requires positive evidence after ' +
      (persistent ? 'persistent' : 'transient') +
      ' probe denial',
    { skip: win },
    async (t) => {
      const controller = new AbortController();
      let group;
      let probes = 0;
      const kill = process.kill.bind(process);
      t.mock.method(process, 'kill', (pid, signal) => {
        if (pid < -1 && signal === 'SIGTERM') group = pid;
        if (group && pid === group && signal === 0) {
          probes++;
          if (persistent || probes === 1) throw Object.assign(new Error('denied'), { code: 'EPERM' });
        }
        return kill(pid, signal);
      });
      const command = fixture('probe-denial.cjs', "console.log('READY');setTimeout(() => {}, 12000);");
      const result = await run(command, {
        signal: controller.signal,
        onOutputChunk(chunk) {
          if (chunk.includes('READY')) controller.abort();
        }
      });
      assert.ok(probes >= 2);
      assert.equal(result.exitCode, 130);
      assert.equal(result.stopConfirmed, !persistent);
      if (persistent) assert.match(result.output, /未能确认/);
    }
  );
}

test('Windows waits for taskkill even after early shell close and distinguishes tree cleanup failure', async (t) => {
  const target = path.join(scratch, 'win-shell.cjs');
  buildSync({
    entryPoints: [path.resolve(__dirname, '../src/main/drivers/statefulShell.ts')],
    define: { 'process.platform': '"win32"' },
    outfile: target,
    platform: 'node',
    bundle: true
  });
  const windowsShell = new (require(target).StatefulWorkspaceTools)();
  let child;
  let complete;
  t.mock.method(childProcess, 'spawn', () => {
    child = Object.assign(new EventEmitter(), {
      pid: 7777,
      exitCode: null,
      signalCode: null,
      unref() {},
      stdout: new PassThrough(),
      stderr: new PassThrough()
    });
    return child;
  });
  t.mock.method(childProcess, 'execFile', (file, args, opts, callback) => {
    assert.match(file, /taskkill\.exe$/i);
    assert.deepEqual(args, ['/PID', String(child.pid), '/T', '/F']);
    complete = callback;
  });
  const start = () => {
    const controller = new AbortController();
    const attempt = windowsShell.runCommand('test', scratch, scratch, {
      mode: 'danger-full-access',
      envPolicy: { inherit: 'none' },
      signal: controller.signal
    });
    controller.abort();
    return attempt;
  };
  for (const [error, stderr] of [
    [null, ''],
    [new Error('taskkill failed'), ''],
    [null, 'Access denied']
  ]) {
    const run = start();
    child.emit('close', 1);
    assert.equal(await Promise.race([run, delay(20, 'pending')]), 'pending');
    complete(error, '', stderr);
    const result = await run;
    assert.equal(result.stopConfirmed, !error && !stderr);
    if (error || stderr) assert.match(result.output, /未能确认/);
  }
  // Either a stalled taskkill or an inherited pipe can outlast the shell.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const closed of [true, false]) {
    const run = start();
    if (closed) child.emit('close', 1);
    else complete(null, '', '');
    t.mock.timers.tick(2500);
    const result = await run;
    assert.equal(result.stopConfirmed, false);
    assert.match(result.output, /未能确认/);
  }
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

test('the private directory marker is never counted as output, while stderr alone is timed', async () => {
  const silent = await run(win ? '$null = 1' : ':');
  assert.equal(silent.exitCode, 0);
  assert.equal(silent.firstOutputMs, undefined);
  const error = await run(fixture('error.cjs', "process.stderr.write('诊断信息');process.exitCode=5;"));
  assert.equal(error.exitCode, 5);
  assert.equal(error.output, '诊断信息');
  assert.ok(
    Number.isSafeInteger(error.firstOutputMs) &&
      error.firstOutputMs >= 0 &&
      error.firstOutputMs <= error.durationMs
  );
});
