const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { setTimeout: wait } = require('node:timers/promises');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-progress-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
const bundle = path.join(scratch, 'commands.cjs');
buildSync({
  stdin: {
    contents: [
      "export * from './src/main/agent/liveCommands';",
      "export * from './src/main/agent/tools/toolCommand';",
      "export * from './src/shared/commandProgress';"
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '..'),
    loader: 'ts'
  },
  outfile: bundle,
  bundle: true,
  platform: 'node'
});
const { LiveCommands, isLiveCommand, runToolCommand } = require(bundle);
const target = { sessionId: 'one', messageId: 'turn', toolId: 'reused-id', toolIndex: 0 };

test('only a live command is readable by its own session and turn, even across subscriptions', () => {
  const frames = [];
  const commands = new LiveCommands((event) => frames.push(event));
  const a = commands.begin(target, 'one', false);
  const b = commands.begin({ ...target, sessionId: 'two' }, 'two', false);
  a.write('第一轮', 'stdout');
  b.write('第二轮', 'stderr');
  assert.equal(commands.read('two', 'older'), null);
  assert.equal(commands.read({}, 'turn'), null);
  assert.equal(commands.read('one', 'turn').output, '第一轮');
  const snapshot = commands.read('two', 'turn');
  assert.equal(snapshot.output, '第二轮');
  snapshot.output = 'tamper';
  assert.equal(commands.read('two', 'turn').output, '第二轮');
  a.close();
  assert.equal(commands.read('one', 'turn'), null);
  assert.equal(commands.read('two', 'turn').commandId, b.id);
  b.close();
  assert.ok(frames.every(isLiveCommand));
  for (const value of [
    null,
    1,
    {},
    { ...snapshot, toolIndex: -1 },
    { ...snapshot, sequence: NaN },
    { ...snapshot, startedAt: Infinity },
    { ...snapshot, output: {} },
    { ...snapshot, closed: 'true' }
  ]) {
    assert.equal(isLiveCommand(value), false);
  }
});

test('a burst produces bounded snapshots, late timers cannot re-open a retired command', async () => {
  const events = [];
  const commands = new LiveCommands((event) => events.push(event));
  const first = commands.begin(target, 'node check.cjs', false);
  first.write('BEGIN\n', 'stdout');
  assert.ok(events.at(-1).output.includes('BEGIN'));
  for (let i = 0; i < 500; i++) first.write('进度' + i + '\n', 'stdout');
  first.write('FAIL: check 42', 'stderr');
  await wait(175);
  assert.ok(events.length < 12, 'throttle output without re-sending every chunk');
  assert.match(events.at(-1).output, /FAIL: check 42/);
  first.write('discarded', 'stdout');
  first.write('delayed', 'stdout');
  const second = commands.begin({ ...target, toolIndex: 1 }, 'node verify.cjs', true);
  first.close();
  first.write('too late', 'stderr');
  second.write('current', 'stdout');
  const end = events.length;
  await wait(175);
  assert.equal(events.length, end);
  assert.equal(commands.read('one', 'turn').commandId, second.id);
  assert.equal(events.at(-1).output, 'current');
  assert.equal(events.at(-1).escalated, true);
  assert.equal(events.at(-1).toolIndex, 1);
  second.close();
  second.close();
  assert.equal(events.length, end + 1);
  assert.ok(events.at(-1).closed);
  assert.ok(events.every((event, index) => !index || events[index - 1].sequence < event.sequence));
});

function fixture(execute) {
  const events = [],
    logs = [],
    checks = [];
  const commands = new LiveCommands((event) => events.push(event));
  const controller = new AbortController();
  const context = {
    workspaceDir: scratch,
    currentCwd: scratch,
    signal: controller.signal,
    aiConfig: { sandboxMode: 'workspace-write', sandboxAllowNetwork: false },
    beginCommand: (command, escalated) => commands.begin(target, command, escalated),
    onTerminalLog: (log) => logs.push(log),
    onProjectCheck: (check) => checks.push(check),
    workspaceTools: { runCommand: (command, cwd, workspace, options) => execute(command, options) }
  };
  return { context, commands, events, logs, checks, controller };
}

const receipt = { durationMs: 17, exitCode: 0, output: 'OK', newCwd: scratch };

test('approval precedes the first live frame and an approved retry has its own output and exit record', async () => {
  const gate = Promise.withResolvers();
  const f = fixture(async (command, opts) => {
    assert.equal(command, 'node example.cjs');
    if (opts.mode === 'workspace-write') {
      opts.onOutputChunk('permission denied', 'stderr');
      return { ...receipt, exitCode: 1, sandboxed: true, output: 'permission denied' };
    }
    opts.onOutputChunk('success', 'stdout');
    return receipt;
  });
  f.context.authorizeVerification = () => gate.promise;
  f.context.authorizeSandboxEscalation = async () => {
    assert.ok(f.events.at(-1).closed);
    assert.equal(f.commands.read('one', 'turn'), null);
    return 'allow_once';
  };
  const completion = runToolCommand('node example.cjs', f.context, 'test');
  assert.deepEqual(f.events, []);
  gate.resolve();
  const result = await completion;
  assert.equal(result.ok, true);
  assert.deepEqual(
    f.logs.map((log) => [log.escalated, log.exitCode]),
    [
      [false, 1],
      [true, 0]
    ]
  );
  assert.notEqual(f.logs[0].id, f.logs[1].id);
  assert.deepEqual(
    f.events.filter((e) => e.closed).map((e) => e.commandId),
    f.logs.map((log) => log.id)
  );
  assert.ok(!f.events.some((e) => e.escalated && e.output.includes('denied')));
  assert.deepEqual(
    f.checks.map((c) => c.status),
    ['pending', 'passed']
  );
});

test('denied or already cancelled commands cannot produce running output', async () => {
  const f = fixture(() => assert.fail('not authorized'));
  f.context.authorizeVerification = async () => '未授权';
  await assert.rejects(runToolCommand('node check.cjs', f.context, 'test'), /未授权/);
  f.controller.abort();
  await assert.rejects(runToolCommand('node check.cjs', f.context), { name: 'AbortError' });
  assert.equal(f.events.length, 0);
  assert.equal(f.logs.length, 0);
});

test('a command transport failure closes the stream without inventing success', async () => {
  const f = fixture((_command, opts) => {
    opts.onOutputChunk('still working', 'stdout');
    throw Error('transport lost');
  });
  await assert.rejects(runToolCommand('node check.cjs', f.context), /transport lost/);
  assert.ok(f.events.at(-1).closed);
  assert.equal(f.commands.read('one', 'turn'), null);
  assert.equal(f.checks.at(-1).status, 'failed');
  assert.equal(f.logs.length, 0);
});

test('a destroyed UI cannot break command execution or turn a timeout into a successful check', async () => {
  const f = fixture((_command, opts) => {
    opts.onOutputChunk('PASSED 12 tests', 'stdout');
    return { ...receipt, exitCode: 124, timedOut: true, aborted: true };
  });
  const commands = new LiveCommands(() => {
    throw Error('window closed');
  });
  f.context.beginCommand = (command, escalated) => commands.begin(target, command, escalated);
  const result = await runToolCommand('node check.cjs', f.context);
  assert.equal(result.ok, false);
  assert.equal(f.logs[0].timedOut, true);
  assert.equal(f.checks.at(-1).status, 'failed');
  assert.equal(commands.read('one', 'turn'), null);
});

test('live frames, local output records and model observations omit credentials without rewriting the execution', async () => {
  const secret = 'sk-proj-' + 'a'.repeat(30);
  const input = 'node fixture.cjs --api-key=' + secret;
  const f = fixture((command, opts) => {
    assert.equal(command, input);
    opts.onOutputChunk('Authorization: Bearer ', 'stdout');
    opts.onOutputChunk(secret, 'stdout');
    return { ...receipt, output: 'Authorization: Bearer ' + secret };
  });
  const result = await runToolCommand(input, f.context);
  assert.ok(result.ok);
  assert.ok(!JSON.stringify([result.output, f.logs, f.events]).includes(secret));
});

test('long command previews signal truncation without breaking a Unicode pair', () => {
  const commands = new LiveCommands(() => {});
  const stream = commands.begin(target, 'a'.repeat(1999) + '🖥️'.repeat(2000), false);
  const event = commands.read('one', 'turn');
  assert.ok(event.commandTruncated);
  assert.ok(event.command.length <= 2001);
  assert.doesNotMatch(event.command, /[\ud800-\udfff]/u);
  stream.close();
});
