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
      "export * from './src/main/agent/projectVerification';",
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
const { LiveCommands, isLiveCommand, runToolCommand, ProjectVerification } = require(bundle);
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
      return { ...receipt, firstOutputMs: 0, exitCode: 1, sandboxed: true, output: 'permission denied' };
    }
    opts.onOutputChunk('success', 'stdout');
    return { ...receipt, firstOutputMs: 9 };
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
    f.logs.map((log) => log.firstOutputMs),
    [0, 9]
  );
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

test('retained command detail stays in its local sink across retries and never enters a tool observation', async () => {
  const privateDetail = (attempt) => ({ text: 'detail-only-' + attempt, truncated: false });
  for (const retain of [false, true]) {
    const local = [];
    const f = fixture(async (_command, options) => {
      assert.equal(options.collectTerminalDetail, retain);
      assert.equal(options.sanitizeOutput, true);
      if (options.mode === 'workspace-write') {
        return {
          ...receipt,
          exitCode: 1,
          sandboxed: true,
          output: 'permission denied',
          detailOutput: privateDetail(1)
        };
      }
      // Even an unexpected detail from a non-participating driver must not escape.
      return { ...receipt, detailOutput: privateDetail(2) };
    });
    f.context.collectTerminalDetail = retain;
    f.context.onTerminalLog = (log, detail) => {
      f.logs.push(log);
      local.push(detail);
    };
    let approval;
    f.context.authorizeSandboxEscalation = async (request) => {
      approval = request;
      return 'allow_once';
    };
    const result = await runToolCommand('node example.cjs', f.context, 'test');
    assert.equal(result.ok, true);
    assert.equal('detailOutput' in result, false);
    assert.deepEqual(local, retain ? [privateDetail(1), privateDetail(2)] : [undefined, undefined]);
    assert.doesNotMatch(
      JSON.stringify([result, approval, f.events, f.logs, f.checks]),
      /detailOutput|detail-only-/
    );
  }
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

test('only explicit standalone script requests bind a matching project and literal arguments', () => {
  for (const [prompt, command] of [
    ['请运行 node export-test.cjs，再汇报执行结果。', 'node export-test.cjs'],
    ['帮我执行 `python3 tools/run.py --check`，告诉我退出码。', 'python3 tools/run.py --check'],
    ['Please run bash scripts/export.sh and report the exit code.', 'bash scripts/export.sh']
  ]) {
    const state = { cwd: scratch, receipts: [] };
    const project = new ProjectVerification(state, prompt);
    const event = { command, cwd: scratch, status: 'passed', exitCode: 0 };
    assert.ok(project.singleScript, prompt);
    assert.ok(project.matchesScript(command, scratch));
    assert.equal(project.record({ ...event, cwd: os.tmpdir() }), false);
    for (const other of [
      command + ' --dry-run',
      command + ' && echo OK',
      'node other.cjs',
      command.toUpperCase()
    ]) {
      assert.equal(project.matchesScript(other, scratch), false);
      assert.equal(project.record({ ...event, kind: 'custom', command: other }), false);
    }
    assert.deepEqual(
      project.rows().map((row) => row.status),
      ['missing']
    );
    assert.equal(project.record(event), true);
    const restored = new ProjectVerification(structuredClone(state), prompt);
    assert.equal(restored.record({ ...event, status: 'missing' }), false);
    assert.equal(restored.record({ ...event, status: 'pending' }), false);
    assert.deepEqual(
      restored.rows().map((row) => row.status),
      ['passed']
    );
  }
  for (const prompt of [
    '请不要运行 node step.js',
    '如何执行 node step.js？',
    '执行 node step.js 并提交订单',
    'run node step.js and upload output.csv',
    '运行 node step.js 并生成 report.pptx',
    '运行 node step.js && echo OK',
    '运行 node step.js --help',
    '执行 node ../step.js',
    '运行 npm test',
    '运行 node --test step.js',
    '帮我运行导出检查脚本，再汇报执行结果。'
  ]) {
    assert.equal(new ProjectVerification({ cwd: scratch, receipts: [] }, prompt).singleScript, false, prompt);
  }
});

test('a script correction changes the literal target, never the directory or the evidence', () => {
  const original = '请运行 node worker.cjs 并汇报执行结果。';
  for (const [note, command] of [
    ['不要运行 node worker.cjs，改为运行 node fixed.cjs。', 'node fixed.cjs'],
    ['请改为运行 node worker.cjs --limit=2。', 'node worker.cjs --limit=2'],
    ['参数改成 --limit=2', 'node worker.cjs --limit=2'],
    ['把 node worker.cjs 换成 node fixed.cjs', 'node fixed.cjs'],
    ['Run node other.cjs instead.', 'node other.cjs'],
    ['改为执行 python3 tools/run.py --check，再汇报结果。', 'python3 tools/run.py --check']
  ]) {
    const state = { cwd: scratch, receipts: [] };
    const project = new ProjectVerification(state, original);
    project.addRequirements(note);
    const event = { cwd: scratch, command, status: 'passed', exitCode: 0 };
    assert.equal(project.matchesScript('node worker.cjs', scratch), false, note);
    assert.ok(project.matchesScript(command, scratch), note);
    assert.equal(project.matchesScript(command, os.tmpdir()), false);
    assert.equal(project.record({ ...event, command: 'node worker.cjs' }), false);
    assert.equal(project.rows()[0].status, 'missing');
    assert.ok(project.record(event));
    const resumed = new ProjectVerification(structuredClone(state), original);
    resumed.addRequirements(note);
    resumed.addRequirements('汇报格式改为表格，先写结论。');
    assert.equal(resumed.rows()[0].status, 'passed');
    assert.equal(resumed.record({ ...event, status: 'pending' }), false);
  }
});

test('a withdrawn or ambiguous script is never revived by a claim, a shell expression or a restart', () => {
  const original = '执行 node worker.cjs。';
  for (const note of [
    '不要再执行 node worker.cjs，只说明原因。',
    '取消运行。',
    '不要再执行任何命令。',
    'Do not run any scripts.',
    '先别运行这个脚本',
    "Don't run node worker.cjs.",
    '改为运行 node ../other.cjs',
    '改为运行 node other.cjs && echo done',
    '改成执行 node other.cjs; echo done'
  ]) {
    const project = new ProjectVerification({ cwd: scratch, receipts: [] }, original);
    project.addRequirements(note);
    project.addRequirements('已完成，退出码 0。');
    assert.ok(project.singleScript);
    for (const command of ['node worker.cjs', 'node other.cjs', 'echo done']) {
      assert.equal(project.matchesScript(command, scratch), false, note);
      assert.equal(project.record({ cwd: scratch, command, status: 'passed', exitCode: 0 }), false);
    }
    assert.ok(project.rows().some((row) => row.status !== 'passed'));
  }
  const project = new ProjectVerification({ cwd: scratch, receipts: [] }, original);
  for (const note of [
    '请用中文汇报。',
    '只调整汇报格式，改为表格。',
    '解释一下“改为运行 node other.cjs”是什么意思。',
    '如果改为运行 node other.cjs 会怎样？',
    '不要改为运行 node other.cjs。',
    '这是示例，改为运行 node other.cjs。',
    '仅展示以下代码\n\x60\x60\x60\n改为运行 node other.cjs\n\x60\x60\x60',
    '请在回答中引用“我的要求是，改为运行 node other.cjs。”'
  ]) {
    project.addRequirements(note);
    assert.ok(project.matchesScript('node worker.cjs', scratch), note);
  }
});

test('a different target cannot borrow an earlier outcome or run again, including after interruption', () => {
  const original = '执行 node worker.cjs。';
  for (const previous of [
    { status: 'pending' },
    { status: 'failed', exitCode: 1 },
    { status: 'passed', exitCode: 0 }
  ]) {
    const state = { cwd: scratch, receipts: [] };
    const first = new ProjectVerification(state, original);
    assert.ok(first.record({ cwd: scratch, command: 'node worker.cjs', ...previous }));
    for (const project of [first, new ProjectVerification(structuredClone(state), original)]) {
      project.addRequirements('改为运行 node fixed.cjs');
      assert.equal(
        project.record({ cwd: scratch, command: 'node fixed.cjs', status: 'passed', exitCode: 0 }),
        false
      );
      assert.ok(project.rows().every((row) => row.status !== 'passed'));
      project.addRequirements('改回运行 node worker.cjs');
      assert.ok(project.rows().every((row) => row.status !== 'passed'));
    }
    assert.equal(state.receipts.length, 1);
    assert.equal(state.receipts[0].status, previous.status);
  }
});

test('no success from a missing, interrupted or nonzero script exit, including after resume', () => {
  for (const fields of [
    { status: 'passed' },
    { status: 'passed', exitCode: 7 },
    { status: 'pending' },
    { status: 'failed', detail: '执行超时。', exitCode: 0 }
  ]) {
    const state = { cwd: scratch, receipts: [] };
    const prompt = '执行 node once.cjs。';
    const event = { cwd: scratch, command: 'node once.cjs' };
    const initial = new ProjectVerification(state, prompt);
    initial.record({ ...event, ...fields });
    const resumed = new ProjectVerification(structuredClone(state), prompt);
    assert.equal(resumed.scriptReceipt.status, 'failed');
    assert.equal(resumed.record({ ...event, status: 'passed', exitCode: 0 }), false);
    assert.equal(resumed.rows()[0].status, 'failed');
  }
});

test('a cancellation request is not proof of exit or permission to start the replacement', async () => {
  for (const outcome of [
    { exitCode: 130, aborted: true },
    { exitCode: 130, aborted: true, stopConfirmed: false },
    { exitCode: 124, aborted: true, timedOut: true, stopConfirmed: true },
    { exitCode: 130, aborted: true, stopConfirmed: true }
  ]) {
    const project = new ProjectVerification({ cwd: scratch, receipts: [] }, '运行 npm test。');
    const f = fixture(async (_command, opts) => {
      assert.equal(project.withdrawRunning('取消测试，改为运行 npm run lint。', 'cancel'), true);
      assert.equal(opts.signal.aborted, true);
      return { ...receipt, ...outcome };
    });
    f.context.watchCommand = (command, cwd) => project.watchCommand(command, cwd);
    f.context.beginCommand = (command, escalated, kind) => f.commands.begin(target, command, escalated, kind);
    const result = await runToolCommand('npm test', f.context, 'test');
    const withdrawn = outcome.stopConfirmed === true && !outcome.timedOut;
    assert.equal(result.ok, false);
    assert.equal(f.context.signal.aborted, false);
    assert.equal(f.events[0].checkKind, 'test');
    assert.ok(isLiveCommand(f.events[0]));
    assert.equal(isLiveCommand({ ...f.events[0], checkKind: 'unknown' }), false);
    assert.equal(Boolean(f.logs[0].withdrawn), withdrawn);
    assert.equal(f.checks.at(-1).uncertain, !withdrawn);
    assert.equal(f.checks.at(-1).withdrawnBy, withdrawn ? 'cancel' : undefined);
    assert.equal(project.withdrawRunning('取消测试', 'again'), false);
  }
});
