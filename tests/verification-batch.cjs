const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const { setImmediate: nextTick } = require('node:timers/promises');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-verification-batch-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
const bundle = path.join(scratch, 'bundle.cjs');
const stub = path.join(scratch, 'electron.cjs');
fs.writeFileSync(stub, 'module.exports = {};');
buildSync({
  stdin: {
    contents: [
      "export { checkFollowUp, checkQuestion, linkedCheckIntent } from './src/shared/checkFollowUp';",
      "export { SessionArchive } from './src/main/store/sessionArchive';",
      "export { TerminalDetails } from './src/main/store/terminalDetails';",
      "export { checkDiagnoses, explainChecks } from './src/main/agent/checkDiagnosis';",
      "export { checkRequestProblem } from './src/main/agent/checkFollowUpGuard';",
      "export { DurableTasks } from './src/main/agent/durableTasks';",
      "export { parseSourceQuotes } from './src/shared/sourceQuote';",
      "export { requiresEveryTest, verifiedTestReply, withdrawnCheckReply } from './src/main/agent/testOutcome';",
      "export { combineTests, testIssue } from './src/shared/testEvidence';",
      "export { recordPlannedEdits } from './src/main/agent/editEvidence';",
      "export { ProjectVerification, commandKind } from './src/main/agent/projectVerification';",
      "export { extendRepairChecks, reserveRepairSource } from './src/main/agent/repairAdditions';",
      "export { bindQuotedChecks, bindProjectRepair, quotedCheckIntent } from './src/main/agent/quotedChecks';",
      "export { executeVerifyProject, extractErrorDiagnostics } from './src/main/agent/tools/codexVerifyAndReview';",
      "export { tryExecuteCodexBuiltinTool } from './src/main/agent/tools/codexToolDispatch';"
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '..'),
    loader: 'ts'
  },
  alias: { electron: stub },
  bundle: true,
  platform: 'node',
  outfile: bundle,
  logLevel: 'silent'
});
const {
  checkRequestProblem,
  checkDiagnoses,
  explainChecks,
  checkFollowUp,
  checkQuestion,
  linkedCheckIntent,
  TerminalDetails,
  SessionArchive,
  DurableTasks,
  parseSourceQuotes,
  executeVerifyProject,
  extractErrorDiagnostics,
  tryExecuteCodexBuiltinTool,
  requiresEveryTest,
  verifiedTestReply,
  withdrawnCheckReply,
  combineTests,
  testIssue,
  ProjectVerification,
  recordPlannedEdits,
  commandKind,
  bindQuotedChecks,
  bindProjectRepair,
  reserveRepairSource,
  extendRepairChecks,
  quotedCheckIntent
} = require(bundle);

test('withdrawn checks drop unsupported verdicts without losing follow-up explanations', () => {
  const notice = withdrawnCheckReply('');
  assert.match(notice, /停止/);
  for (const claim of ['已全部通过。', '测试通过，退出码 0。', 'All tests passed.', 'Build succeeded.']) {
    assert.equal(withdrawnCheckReply(claim), notice);
  }
  const explanation = '类型检查通过静态分析帮助找出错误。';
  assert.equal(withdrawnCheckReply(explanation), explanation);
  assert.equal(withdrawnCheckReply('测试已通过。' + explanation), notice + '\n\n' + explanation);
  assert.equal(withdrawnCheckReply('All tests passed. Here is why.'), notice + '\n\nHere is why.');
});

test('npm aliases share receipts but quoted test filters and entry files retain their identity', () => {
  const { cwd } = fixture();
  const entry = path.join(cwd, '单元 检查.cjs');
  fs.writeFileSync(entry, 'initial');
  fs.writeFileSync(
    path.join(cwd, 'package.json'),
    JSON.stringify({ scripts: { test: 'node "单元 检查.cjs"' } })
  );
  const state = { cwd, receipts: [] };
  const command = 'npm   run-script  test -- "two  spaces"';
  const project = new ProjectVerification(state, '运行 npm test');
  project.record({ cwd, command, status: 'pending' });
  project.record({ cwd, command, status: 'passed', exitCode: 0 });
  assert.equal(project.disposition(cwd, 'npm.cmd test -- "two  spaces"'), 'passed');
  assert.equal(project.disposition(cwd, 'npm run test -- "two spaces"'), 'run');
  fs.writeFileSync(entry, 'changed after verification');
  assert.equal(project.disposition(cwd, command), 'uncertain');
});

test('long TAP logs retain the assertion message and file location after compaction', () => {
  const raw = [
    'routine output\n'.repeat(500),
    'not ok 1 - expected module value',
    '  location: target.test.cjs:12:3',
    '  error: |-',
    '    unique failed assertion',
    '    41 !== 42',
    '  code: ERR_ASSERTION',
    'more output\n'.repeat(500)
  ].join('\n');
  const diagnostic = extractErrorDiagnostics(raw, 1600);
  assert.match(diagnostic, /target\.test\.cjs:12:3/);
  assert.match(diagnostic, /unique failed assertion/);
  assert.ok(diagnostic.length <= 1600);
});

function fixture() {
  const cwd = fs.mkdtempSync(path.join(scratch, 'app-'));
  const scripts = { test: 'node tests.cjs', build: 'node build.cjs', lint: 'node lint.cjs' };
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'fixture', scripts }));
  const events = [];
  const deps = {
    workspaceDir: cwd,
    onUnavailable: (kind) => events.push('missing ' + kind),
    onPlanned: (_, command) => events.push('plan ' + command),
    runCommand: async (command) => {
      events.push('run ' + command);
      return { exitCode: 0, output: 'done', durationMs: 12 };
    }
  };
  return { cwd, events, deps };
}

test('resumed checks reuse exact receipts and plan only the new commands once', async () => {
  const { cwd, events, deps } = fixture();
  const report = await executeVerifyProject(
    { checks: ['build', 'test', 'build', 'test'] },
    {
      ...deps,
      verificationDisposition(dir, command) {
        assert.equal(dir, cwd);
        events.push('check ' + command);
        return command === 'npm run build' ? 'passed' : 'run';
      }
    }
  );
  assert.equal(report.ok, true, report.summary);
  assert.deepEqual(events, ['check npm run build', 'check npm test', 'plan npm test', 'run npm test']);
  assert.deepEqual(
    report.steps.map((step) => step.command),
    ['npm test']
  );
  assert.match(report.summary, /共 2 项检查/);
  assert.match(report.summary, /npm run build.*未重复执行/);
});

test('a later uncertain check prevents earlier writes, even for missing checks', async () => {
  const { events, deps } = fixture();
  const report = await executeVerifyProject(
    { checks: ['typecheck', 'build', 'test', 'lint'] },
    {
      ...deps,
      verificationDisposition: (_, command) => (command === 'npm run lint' ? 'uncertain' : 'run')
    }
  );
  assert.equal(report.ok, false);
  assert.deepEqual(events, []);
  assert.deepEqual(report.steps, []);
  assert.match(report.summary, /lint.*尚未确认/);
});

test('reusing an exact custom command never fabricates a new exit code', async () => {
  const { cwd, events, deps } = fixture();
  const customCommand = 'node --test specific.cjs';
  const report = await executeVerifyProject(
    { customCommand },
    {
      ...deps,
      verificationDisposition(dir, command) {
        assert.equal(dir, cwd);
        assert.equal(command, customCommand);
        return 'passed';
      }
    }
  );
  assert.equal(report.ok, true, report.summary);
  assert.deepEqual(events, []);
  assert.deepEqual(report.steps, []);
  assert.match(report.summary, /custom.*未重复执行/);
  assert.doesNotMatch(report.summary, /exit=/);
});

test('an unchanged failure blocks the batch until a repair invalidates that receipt', async () => {
  const { events, deps } = fixture();
  let repaired = false;
  const verify = () =>
    executeVerifyProject(
      { checks: ['build', 'test'] },
      {
        ...deps,
        verificationDisposition: (_, command) => (!repaired && command === 'npm test' ? 'failed' : 'run')
      }
    );
  const blocked = await verify();
  assert.equal(blocked.ok, false);
  assert.deepEqual(blocked.steps, []);
  assert.deepEqual(events, []);
  assert.match(blocked.summary, /test.*失败.*修正后再复验/);
  assert.doesNotMatch(blocked.summary, /未确认/);
  repaired = true;
  const success = await verify();
  assert.equal(success.ok, true);
  assert.deepEqual(events, ['plan npm run build', 'plan npm test', 'run npm run build', 'run npm test']);
});

test('a pending result takes precedence over a known failure in the same batch', async () => {
  const { events, deps } = fixture();
  const report = await executeVerifyProject(
    { checks: ['build', 'test'] },
    {
      ...deps,
      verificationDisposition: (_, command) => (command === 'npm test' ? 'uncertain' : 'failed')
    }
  );
  assert.equal(report.ok, false);
  assert.deepEqual(events, []);
  assert.match(report.summary, /test.*尚未确认/);
});

test('reused checks do not hide missing checks, fresh failures, or checks stopped by a failure', async () => {
  const { events, deps } = fixture();
  const report = await executeVerifyProject(
    { checks: ['typecheck', 'build', 'test', 'lint'] },
    {
      ...deps,
      verificationDisposition: (_, command) => (command === 'npm run build' ? 'passed' : 'run'),
      async runCommand(command) {
        events.push('run ' + command);
        return { exitCode: 1, output: 'AssertionError: 1 != 2', durationMs: 5 };
      }
    }
  );
  assert.equal(report.ok, false);
  assert.deepEqual(events, ['missing typecheck', 'plan npm test', 'plan npm run lint', 'run npm test']);
  assert.match(report.summary, /typecheck.*未找到/);
  assert.match(report.summary, /AssertionError: 1 != 2/);
  assert.match(report.summary, /lint.*尚未执行/);
  assert.equal(report.steps.length, 1);
});

test('regular callers without a receipt callback still run every requested batch', async () => {
  const { events, deps } = fixture();
  for (let i = 0; i < 2; i++) {
    const report = await executeVerifyProject({ checks: ['test', 'test'] }, deps);
    assert.equal(report.ok, true, report.summary);
  }
  assert.deepEqual(events, ['plan npm test', 'run npm test', 'plan npm test', 'run npm test']);
});

test('the dispatcher checks the active project and preserves approval for outstanding commands', async () => {
  const { cwd, events } = fixture();
  const ctx = {
    workspaceDir: scratch,
    currentCwd: cwd,
    aiConfig: {},
    signal: new AbortController().signal,
    verificationDisposition(dir, command) {
      assert.equal(dir, cwd);
      return command === 'npm run build' ? 'passed' : 'run';
    },
    onProjectCheck({ command, status }) {
      events.push(status + ' ' + command);
    },
    async authorizeVerification(command) {
      events.push('approve ' + command);
      return 'approval denied';
    },
    workspaceTools: { runCommand: () => assert.fail('a declined command was dispatched') }
  };
  await assert.rejects(
    tryExecuteCodexBuiltinTool('verify_project', { checks: ['build', 'test'] }, ctx),
    /approval denied/
  );
  assert.deepEqual(
    events.filter((event) => event.startsWith('approve')),
    ['approve npm test']
  );
  assert.ok(events.every((event) => event.endsWith('npm test')));
});

const mixed = { total: 3, passed: 1, skipped: 1, todo: 1, failed: 0, cancelled: 0 };

test('a stronger no-skips instruction affects previous checks without changing ordinary prompts', () => {
  for (const phrase of [
    '测试一个也不能跳过',
    '所有测试用例都必须执行',
    '不能有跳过的测试',
    '不要跳过任何单测',
    'Do not skip any tests.'
  ]) {
    assert.equal(requiresEveryTest(phrase), true, phrase);
  }
  for (const phrase of [
    '运行所有测试',
    '为什么不能跳过测试？',
    '只运行匹配的测试',
    '解释「全部测试必须通过」',
    'Example: no skipped tests'
  ]) {
    assert.equal(requiresEveryTest(phrase), false, phrase);
  }
  const { cwd } = fixture();
  const project = new ProjectVerification({ cwd, receipts: [] }, '运行 npm test。');
  project.record({ cwd, command: 'npm test', status: 'passed', exitCode: 0, tests: mixed });
  assert.equal(project.rows()[0].status, 'passed');
  project.addRequirements('这次测试一个也不能跳过。');
  assert.equal(project.rows()[0].status, 'failed');
  assert.match(project.rows()[0].detail, /跳过/);
  assert.equal(testIssue(undefined), undefined);
  assert.match(testIssue(undefined, true), /统计/);
  const custom = new ProjectVerification({ cwd, receipts: [] }, '不要跳过任何测试。');
  custom.record({
    cwd,
    command: 'node custom-check.cjs',
    kind: 'custom',
    status: 'passed',
    exitCode: 0,
    tests: mixed
  });
  assert.equal(custom.rows()[0].status, 'failed');
});

test('test corrections preserve prose, quoted code and examples and do not repeat counts', () => {
  const tick = String.fromCharCode(96);
  const code = [tick + '全部测试通过' + tick, tick.repeat(3) + 'txt', '全部测试通过', tick.repeat(3)].join(
    '\n'
  );
  const rows = [{ status: 'passed', tests: mixed }];
  const answer = verifiedTestReply('构建全部通过。全部测试通过。All tests passed.\n' + code, rows);
  assert.ok(answer.includes(code));
  assert.ok(answer.startsWith('构建全部通过。已执行的用例通过。'));
  assert.doesNotMatch(answer, /All tests passed/i);
  assert.match(answer, /1 项通过，1 项跳过，1 项待办/);
  assert.equal(verifiedTestReply(answer, rows), answer);
  assert.equal(verifiedTestReply('未运行', [{ status: 'stale', tests: mixed }]), '未运行');
});

test('verify_project respects failed tests behind a zero exit without a desktop observer', async () => {
  const { deps } = fixture();
  const report = await executeVerifyProject(
    { checks: ['test', 'build'] },
    {
      ...deps,
      runCommand: async () => ({ exitCode: 0, durationMs: 3, output: 'Tests: 1 failed, 1 passed, 2 total' })
    }
  );
  assert.equal(report.ok, false);
  assert.equal(report.steps.length, 1);
  assert.equal(report.steps[0].tests.failed, 1);
  assert.match(report.summary, /1 项失败/);
  assert.equal(report.steps[0].exitCode, 0);
  const invalid = combineTests(mixed, { ...mixed, total: 2 });
  assert.match(testIssue(invalid), /统计/);
  assert.match(testIssue({ ...mixed, passed: '1' }), /统计/);
  assert.match(testIssue(combineTests(mixed, { ...mixed, passed: 0, total: 2 })), /统计/);
  assert.deepEqual(combineTests(mixed, mixed), { ...mixed, passed: 2, total: 6, todo: 2, skipped: 2 });
});

function resumeCheck(output, tests) {
  const { cwd } = fixture();
  const command = 'npm test';
  const state = { cwd, receipts: [] };
  const project = new ProjectVerification(state, '运行 npm test。');
  const log = {
    id: 'log',
    messageId: 'reply',
    toolId: 'test',
    toolIndex: 0,
    cwd,
    command,
    exitCode: 0,
    output,
    tests
  };
  project.record({ cwd, command, status: 'pending' });
  project.record({ cwd, command, status: 'passed', exitCode: 0, tests, log });
  const session = {
    terminalLogs: [structuredClone(log)],
    messages: [{ id: 'reply', role: 'assistant', toolCalls: [{ id: 'test', name: 'verify_project' }] }]
  };
  const saved = structuredClone(state);
  const restore = () => {
    const resumed = new ProjectVerification(saved, '运行 npm test。');
    resumed.reviewInputs(session);
    return resumed;
  };
  return { saved, session, restore };
}

test('old zero exits are rechecked from linked complete terminal output before reuse', () => {
  const old = resumeCheck('Tests: 3 skipped, 3 total');
  const restored = old.restore();
  assert.equal(restored.rows()[0].status, 'failed');
  assert.equal(restored.rows()[0].tests.skipped, 3);
  assert.equal(restored.confirmedFailures(old.session).length, 0);
  assert.equal(
    resumeCheck('…（已省略中间输出）…\nTests: 1 passed, 1 total').restore().rows()[0].status,
    'stale'
  );
  const good = resumeCheck('Tests: 1 passed, 1 total');
  assert.equal(good.restore().rows()[0].status, 'passed');
  assert.equal(good.restore().rows()[0].tests.passed, 1);
});

test('test counts are bound to the exact command output, including clipped logs', () => {
  const clipped = '…（已省略中间输出）…';
  assert.equal(resumeCheck(clipped, mixed).restore().rows()[0].status, 'passed');
  for (const target of ['log', 'receipt', 'both']) {
    const { saved, session, restore } = resumeCheck(clipped, mixed);
    if (target !== 'receipt') session.terminalLogs[0].tests.passed += 1;
    if (target !== 'log') saved.receipts[0].tests.passed += 1;
    assert.equal(restore().rows()[0].status, 'stale', target);
  }
});

test('quoted check intent requires an explicit instruction to repeat the selected check', () => {
  for (const input of [
    '请修复这个报错并重新验证。',
    '修好后按原命令重跑',
    'Fix this error and rerun the original test.'
  ]) {
    assert.equal(quotedCheckIntent(input), 'repair', input);
  }
  for (const input of ['重跑这条命令', '重新运行原检查', 'Please rerun the same command.']) {
    assert.equal(quotedCheckIntent(input), 'rerun', input);
  }
  for (const input of [
    '为什么会失败？',
    '解释“请修复这个报错并重新验证。”',
    '如果修好后重新验证会怎样',
    '修复后不要重跑',
    '改跑 npm run test:other',
    '修复后重跑？',
    '重新验证并提交',
    'do not rerun',
    'how to fix and rerun?'
  ]) {
    assert.equal(quotedCheckIntent(input), undefined, input);
  }
});

function quotedFixture(command = 'npm test', tests, instruction = '修复后重新验证') {
  const { cwd } = fixture();
  const file = (name) => path.join(cwd, name);
  fs.writeFileSync(file('tests.cjs'), 'before');
  const original = { cwd, receipts: [] };
  const start = new ProjectVerification(original, '运行 npm test');
  const step = { command, cwd };
  const log = {
    ...step,
    id: 'log',
    toolId: 'id',
    toolIndex: 0,
    messageId: 'owner',
    timestamp: 1,
    output: 'error\nnpm run test:other',
    tests,
    exitCode: 1
  };
  const owner = {
    id: 'owner',
    role: 'assistant',
    toolCalls: [{ id: 'id', name: 'run_shell', args: { command } }]
  };
  const session = { id: 'session', workspaceDir: cwd, messages: [owner], terminalLogs: [log] };
  const quote = { kind: 'terminal', sessionId: session.id, messageId: owner.id, logId: log.id };
  const prompt = { content: instruction, sourceQuotes: [quote, quote] };
  start.record({ ...step, status: 'pending' });
  start.record({ ...step, status: 'failed', exitCode: 1, tests, log });
  const checkpoint = { project: { cwd, receipts: [] }, fileOutputs: [], recentActions: [] };
  const bind = () => {
    const recheck = bindQuotedChecks(session, prompt, commandKind);
    const project = new ProjectVerification(checkpoint.project, prompt.content);
    project.bindRecheck(recheck, checkpoint);
    return { project, recheck };
  };
  return { bind, session, log, file, step, checkpoint, rows: start.rows() };
}

test('quoted rechecks reject legacy, redirected, masked or untrusted command records before any operation', () => {
  for (const command of [
    'npm test && echo ok',
    'npm test -- --updateSnapshot',
    'npm test -- "--updateSnapshot"',
    'pytest "-p" foo',
    'npm test -- --"update"Snapshot',
    'node --test --eval=arg',
    'npm test -- "../other.test.js"',
    'npm test -- [REDACTED]',
    'npm test -- --prefix=subdir',
    'node other.cjs'
  ]) {
    const { bind, log } = quotedFixture(command);
    assert.equal(log.checkStamp, undefined, command);
    assert.throws(bind, /无法.*复验/, command);
  }
  for (const changes of [
    { checkStamp: undefined },
    { aborted: true },
    { timedOut: true },
    { escalated: true },
    { sandboxViolation: true },
    { command: 'npm run test:other' },
    { output: 'changed' }
  ]) {
    const { bind, log } = quotedFixture();
    assert.ok(log.checkStamp);
    Object.assign(log, changes);
    assert.throws(bind);
  }
  const { bind, session, step } = quotedFixture();
  session.currentCwd = path.join(step.cwd, 'different');
  assert.throws(bind, /目录/);
});

test('incremental additions survive a restart in order without restoring a withdrawn check', () => {
  const { cwd } = fixture();
  const notes = [];
  const session = {
    workspaceDir: cwd,
    messages: [
      { id: 'original', role: 'user' },
      { id: 'owner', role: 'assistant', steeringNotes: notes }
    ]
  };
  const original = bindProjectRepair(session, ['test'], commandKind);
  const checkpoint = {
    userMessageId: 'original',
    project: { cwd: original.cwd, receipts: [] },
    recentActions: []
  };
  reserveRepairSource(original, checkpoint);
  const project = new ProjectVerification(checkpoint.project, '');
  let current = original;
  project.bindRecheck(current, checkpoint);
  function add(text) {
    const note = { id: randomUUID(), text, createdAt: 1, appliedAt: 2 };
    notes.push(note);
    const result = extendRepairChecks(current, checkpoint, [note], commandKind);
    current = result.targets;
    checkpoint.project.checkAdditions = result.proofs;
    checkpoint.steeringNotes = structuredClone(notes);
    project.bindRecheck(current, checkpoint);
    project.addRequirements(note.text, cwd, note.id);
  }
  add('再跑一下构建');
  add('取消测试');
  add('also run npm run lint');
  add('再跑一下构建');
  assert.deepEqual(project.activeRepairCommands(), ['npm run build', 'npm run lint']);
  assert.equal(checkpoint.project.checkAdditions.length, 2);
  const replay = (saved) => {
    const { targets } = extendRepairChecks(original, saved, saved.steeringNotes, commandKind, true);
    const resumed = new ProjectVerification(saved.project, '');
    resumed.bindRecheck(targets, saved);
    for (const note of saved.steeringNotes) resumed.addRequirements(note.text, cwd, note.id);
    return resumed.activeRepairCommands();
  };
  assert.deepEqual(replay(checkpoint), project.activeRepairCommands());
  for (const mutate of [
    (saved) => saved.steeringNotes.splice(1, 1),
    (saved) => saved.steeringNotes.reverse(),
    (saved) => (saved.steeringNotes[0].text = '也跑一下测试'),
    (saved) => saved.project.checkAdditions.reverse(),
    (saved) => (saved.project.checkAdditions[0].revision = 'a'.repeat(64)),
    (saved) => delete saved.project.checkAdditions,
    (saved) => delete saved.project.steeringSourceStamp
  ]) {
    const saved = structuredClone(checkpoint);
    mutate(saved);
    assert.throws(() => replay(saved));
  }
  add('取消静态检查');
  assert.deepEqual(replay(checkpoint), ['npm run build']);
});

test('adding a check never broadens explicit filters, swaps runners or falls back to a partial group', () => {
  const { bind, checkpoint } = quotedFixture('npm test -- --test-name-pattern=cart');
  const { recheck } = bind();
  reserveRepairSource(recheck, checkpoint);
  const expand = (text) =>
    extendRepairChecks(recheck, checkpoint, [{ id: 'note', text }], commandKind).targets;
  assert.deepEqual(
    expand('再加上构建和 lint').checks.map((row) => row.command),
    ['npm test -- --test-name-pattern=cart', 'npm run build', 'npm run lint']
  );
  assert.throws(() => expand('再跑一下 npm test'), /原检查参数/);
  assert.throws(() => expand('also run pnpm run build'), /不一致/);
  assert.throws(() => expand('再加上构建和类型检查'), /类型检查/);
  assert.equal(recheck.checks.length, 1);
  assert.equal(checkpoint.project.receipts.length, 0);
  delete checkpoint.project.steeringSourceStamp;
  assert.throws(() => expand('再跑一下构建'), /源码/);
});

test('adding a check after a quoted edit never grants a fourth distinct repair attempt', () => {
  const { bind, checkpoint, file, step, session } = quotedFixture();
  const { project, recheck } = bind();
  const source = file('price.ts');
  fs.writeFileSync(source, 'before');
  reserveRepairSource(recheck, checkpoint);
  const note = { id: 'late', text: '再跑一下构建' };
  let targets = recheck;
  for (let index = 0; index < 4; index++) {
    const edits = [{ path: source, content: 'version ' + index }];
    const protect = targets.prepare(edits, checkpoint.fileOutputs);
    recordPlannedEdits(
      checkpoint,
      { outputs: [], minimumOutputs: 0, preserve: [], effects: [] },
      edits,
      () => {}
    ).forEach(protect);
    fs.writeFileSync(source, edits[0].content);
    project.invalidate(true);
    if (!index) {
      targets = extendRepairChecks(targets, checkpoint, [note], commandKind).targets;
      project.bindRecheck(targets, checkpoint);
      project.addRequirements(note.text, session.workspaceDir, note.id);
    }
    if (index === 3) {
      assert.equal(project.nextRecheck(), undefined);
      assert.equal(project.canRepair(session), false);
      break;
    }
    for (const command of ['npm test', 'npm run build']) {
      const id = randomUUID();
      const toolId = randomUUID();
      const owner = session.messages[0];
      const log = {
        ...step,
        command,
        id,
        toolId,
        toolIndex: owner.toolCalls.length,
        messageId: owner.id,
        timestamp: index + 2,
        exitCode: 1,
        output: 'error'
      };
      owner.toolCalls.push({ id: toolId, name: 'verify_project' });
      session.terminalLogs.unshift(log);
      assert.equal(project.nextRecheck(), command);
      project.record({ ...step, command, status: 'pending' });
      project.record({ ...step, command, status: 'failed', exitCode: 1, log });
    }
    assert.equal(project.canRepair(session), index < 2);
  }
});

test('cross-file repairs guard previous sources and count only net changes', () => {
  const { bind, checkpoint, file, step } = quotedFixture();
  const { project, recheck } = bind();
  const requirements = { outputs: [], minimumOutputs: 0, preserve: [], effects: [] };
  const first = file('a.ts');
  const second = file('b.ts');
  fs.writeFileSync(first, 'before');
  fs.writeFileSync(second, 'before');
  function edit(path, content) {
    const edits = [{ path, content }];
    const preserve = recheck.prepare(edits, checkpoint.fileOutputs);
    recordPlannedEdits(checkpoint, requirements, edits, () => {}).forEach(preserve);
    fs.writeFileSync(path, content);
    project.invalidate(true);
  }
  edit(first, 'changed');
  assert.equal(project.nextRecheck(), step.command);
  project.record({ ...step, status: 'pending' });
  project.record({ ...step, status: 'failed', exitCode: 1 });
  fs.writeFileSync(first, 'external');
  assert.throws(() => edit(second, 'changed'), /其他变化/);
  assert.equal(fs.readFileSync(second, 'utf8'), 'before');
  assert.equal(project.nextRecheck(), undefined);
  fs.writeFileSync(first, 'changed');
  edit(first, 'before');
  assert.equal(project.nextRecheck(), undefined);
  edit(second, 'changed');
  assert.equal(project.nextRecheck(), step.command);
  edit(first, 'changed');
  edit(second, 'before');
  assert.equal(project.nextRecheck(), undefined, 'restored files must not unlock the same attempt');
});

test('quoted repairs require changed source bytes, exact arguments and only one attempt per revision', () => {
  const command = 'npm test -- "two  spaces"';
  const { bind, file, step, checkpoint } = quotedFixture(command);
  const { project, recheck } = bind();
  assert.equal(project.rows().length, 1);
  assert.equal(project.nextRecheck(), undefined);
  assert.equal(project.disposition(step.cwd, command), 'failed');
  for (const bad of ['npm test', 'npm test -- "two spaces"', 'npm run test:other', 'npm test && echo ok']) {
    assert.throws(() => project.disposition(step.cwd, bad), /原参数/);
  }
  for (const name of [
    'package.json',
    'tests.cjs',
    'src.test.ts',
    'spec/unit.py',
    'test/entry.cjs',
    'app.config.ts'
  ]) {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    if (!fs.existsSync(file(name))) fs.writeFileSync(file(name), 'before');
    assert.throws(() => recheck.prepare([{ path: file(name), content: 'skip' }]), /不能改动/);
  }
  const source = file('source.ts');
  fs.writeFileSync(source, 'before');
  const { createHash } = require('node:crypto');
  const edit = (content) => {
    const prepare = recheck.prepare([{ path: source, content }]);
    const proof = checkpoint.fileOutputs[0] ?? { path: source, baseline: 'old' };
    proof.content = { sha256: createHash('sha256').update(content).digest('hex') };
    prepare(proof);
    checkpoint.fileOutputs = [proof];
    project.invalidate(true);
    fs.writeFileSync(source, content);
  };
  edit('before');
  assert.equal(project.nextRecheck(), undefined);
  for (const version of ['first', 'second', 'third']) {
    edit(version);
    assert.equal(project.nextRecheck(), command);
    project.record({ ...step, status: 'pending' });
    project.record({ ...step, status: 'failed', exitCode: 1 });
    edit(version);
    assert.equal(project.nextRecheck(), undefined);
  }
  edit('fourth');
  assert.equal(project.nextRecheck(), undefined);
  assert.equal(bind().project.nextRecheck(), undefined);
});

test('a quoted failing suite cannot go green by dropping statistics, running fewer cases or adding skips', () => {
  const tests = { total: 2, passed: 1, failed: 1, todo: 0, skipped: 0, cancelled: 0 };
  for (const report of [undefined, { ...tests, total: 1, failed: 0 }, { ...tests, failed: 0, skipped: 1 }]) {
    const { bind, step } = quotedFixture('npm test', tests, '重跑这条命令');
    const { project } = bind();
    assert.equal(project.nextRecheck(), step.command);
    project.record({ ...step, status: 'pending' });
    project.record({ ...step, status: 'passed', exitCode: 0, tests: report });
    assert.equal(project.rows()[0].status, 'failed');
    assert.match(project.rows()[0].detail, /统计/);
    assert.deepEqual(project.rows()[0].recheck.tests, tests);
  }
});

function repairBatch(initial = counts(0, 1)) {
  const { bind, session, file, step, checkpoint } = quotedFixture('npm test', initial);
  const details = new TerminalDetails(path.join(scratch, randomUUID()), {
    isEncryptionAvailable: () => false
  });
  const archive = new SessionArchive(path.join(scratch, randomUUID()));
  let active = bind();
  function edit(name) {
    const source = file(name);
    fs.writeFileSync(source, 'before');
    const edits = [{ path: source, content: 'after' }];
    const preserve = active.recheck.prepare(edits, checkpoint.fileOutputs);
    const requirements = { outputs: [], minimumOutputs: 0, preserve: [], effects: [] };
    recordPlannedEdits(checkpoint, requirements, edits, () => {}).forEach(preserve);
    fs.writeFileSync(source, 'after');
    active.project.invalidate(true);
    assert.equal(active.project.nextRecheck(), step.command);
  }
  function run(tests, exitCode, output = 'test result') {
    const { project } = active;
    assert.ok(project.record({ ...step, status: 'pending' }));
    const issue = project.coverageIssue(step.command, tests);
    const log = {
      ...step,
      id: randomUUID(),
      messageId: randomUUID(),
      toolIndex: 0,
      toolId: randomUUID(),
      timestamp: Date.now(),
      tests,
      exitCode,
      output
    };
    session.messages.push({
      id: log.messageId,
      role: 'assistant',
      toolCalls: [{ id: log.toolId, name: 'verify_project' }]
    });
    session.terminalLogs.unshift(log);
    assert.ok(project.record({ ...step, status: exitCode ? 'failed' : 'passed', exitCode, tests, log }));
    return { log, issue };
  }
  function restore(reader = details) {
    archive.store({
      ...session,
      checkpoint,
      title: 'repair',
      createdAt: 1,
      updatedAt: 2,
      screenActions: [],
      fileDiffs: [],
      messages: session.messages.map((message) => ({ content: '', createdAt: 1, ...message }))
    });
    const saved = archive.read(session.id);
    assert.deepEqual(saved.checkpoint, JSON.parse(JSON.stringify(checkpoint)));
    Object.assign(checkpoint, saved.checkpoint);
    Object.assign(session, saved);
    active = bind();
    return active.project.reviewInputs(session, reader);
  }
  return {
    session,
    checkpoint,
    details,
    edit,
    run,
    restore,
    current: () => active,
    row: () => active.project.rows()[0]
  };
}

function counts(passed, failed, skipped = 0, todo = 0) {
  return { total: passed + failed + skipped + todo, passed, failed, skipped, todo, cancelled: 0 };
}

for (const resume of [false, true]) {
  test(
    'a second file repair retains the largest prior execution count' + (resume ? ' across restart' : ''),
    () => {
      for (const report of [counts(1, 0), counts(5, 0), undefined]) {
        const batch = repairBatch();
        batch.edit('a.cjs');
        batch.run(counts(4, 1), 1);
        if (resume) assert.equal(batch.restore(), false);
        batch.edit('b.cjs');
        const { issue } = batch.run(report, 0);
        const enough = report?.passed === 5;
        assert.equal(batch.row().status, enough ? 'passed' : 'failed');
        assert.equal(batch.row().recheck.tests.total, 1);
        if (enough) {
          assert.equal(issue, undefined);
          assert.equal(batch.restore(), false);
          assert.equal(batch.row().status, 'passed');
        } else {
          assert.match(issue, /统计/);
          assert.match(batch.row().detail, /统计/);
        }
      }
    }
  );
}

test('a checkpoint saved after editing B still checks the superseded A receipt', () => {
  for (const changed of [false, true]) {
    const batch = repairBatch();
    batch.edit('a.cjs');
    const { log } = batch.run(counts(4, 1), 1);
    batch.edit('b.cjs');
    if (changed) log.tests = counts(0, 1);
    assert.equal(batch.restore(), changed);
    if (!changed) {
      assert.match(batch.run(counts(1, 0), 0).issue, /统计/);
      assert.equal(batch.row().status, 'failed');
    }
  }
});

test('later revisions cannot reintroduce skipped or pending tests removed by the first fix', () => {
  for (const report of [counts(5, 0, 1, 0), counts(5, 0, 0, 1)]) {
    const batch = repairBatch(counts(0, 1, 1, 1));
    batch.edit('a.cjs');
    batch.run(counts(4, 1), 1);
    batch.edit('b.cjs');
    assert.match(batch.run(report, 0).issue, /统计/);
    assert.equal(batch.row().status, 'failed');
  }
});

test('a third repair preserves earlier coverage and verifies the saved receipts', () => {
  for (const damage of ['none', 'earlier log', 'earlier receipt', 'missing history']) {
    const batch = repairBatch();
    batch.edit('a.cjs');
    const { log } = batch.run(counts(4, 1), 1);
    batch.edit('b.cjs');
    batch.run(counts(1, 1), 1);
    if (damage === 'earlier log') log.tests = counts(0, 1);
    if (damage === 'earlier receipt')
      batch.checkpoint.project.receipts[0].priorRechecks[0].tests = counts(0, 1);
    if (damage === 'missing history') delete batch.checkpoint.project.receipts[0].priorRechecks;
    const interrupted = batch.restore();
    if (damage !== 'none') {
      assert.equal(interrupted, true, damage);
      assert.equal(batch.row().status, 'stale');
    } else {
      assert.equal(interrupted, false);
      batch.edit('c.cjs');
      assert.match(batch.run(counts(2, 0), 0).issue, /统计/);
      assert.equal(batch.row().status, 'failed');
    }
  }
});

test('only the current failed attempt can contribute a verified diagnostic at inference time', () => {
  const batch = repairBatch();
  const { session, checkpoint, details } = batch;
  batch.edit('source.ts');
  const { log } = batch.run(counts(1, 1), 1, 'short summary');
  const excerpt = 'AssertionError: incorrect amount\n  Expected: 150\n  Received: 5';
  details.retain(session, log, { text: 'unrelated\n' + excerpt + '\nprivate line', truncated: false });
  const output = { role: 'tool', tool_call_id: log.toolId, content: log.output };
  const history = [{ ...output }, output];
  const outputs = new Map([[log.id, output]]);
  const request = (messages = history) => {
    const out = messages.slice();
    const { recheck, project } = batch.current();
    recheck.attachDiagnostics(
      messages,
      out,
      outputs,
      project.confirmedFailures(session),
      checkpoint,
      details
    );
    return out;
  };
  assert.equal(request()[0].content, log.output, 'a reused call ID is not sufficient');
  assert.ok(request()[1].content.endsWith(excerpt));
  assert.ok(!JSON.stringify(request()).includes('unrelated'));
  assert.ok(!JSON.stringify(request()).includes('private line'));
  assert.ok(!JSON.stringify({ history, session, checkpoint }).includes(excerpt.split('\n')[0]));
  const compacted = request([]);
  assert.deepEqual(
    compacted.map((item) => item.role),
    ['assistant', 'tool']
  );
  assert.equal(compacted[0].tool_calls[0].id, compacted[1].tool_call_id);
  assert.ok(compacted[1].content.endsWith(excerpt));
  const range = log.detail.diagnostic;
  range.start++;
  assert.deepEqual(request(), history);
  range.start--;
  assert.ok(request()[1].content.endsWith(excerpt));
  fs.writeFileSync(checkpoint.fileOutputs[0].path, 'external');
  assert.deepEqual(request(), history);
});

test('resume only a known failed clipped check with a verified complete local record', () => {
  const clipped = 'start\n…（已省略中间输出）…\nend';
  for (const scenario of [
    'full',
    'counts',
    'inconsistent',
    'missing',
    'truncated',
    'reader clipped',
    'wrong bytes',
    'zero exit',
    'wrong stamp'
  ]) {
    const batch = repairBatch();
    batch.edit('a.cjs');
    const { log } = batch.run(undefined, scenario === 'zero exit' ? 0 : 1, clipped);
    const diagnostic =
      scenario === 'counts'
        ? 'Tests: 1 failed, 4 passed, 5 total'
        : scenario === 'inconsistent'
          ? 'Tests: 1 failed, 3 total'
          : 'AssertionError: wrong tax';
    const text = 'start\n' + 'progress\n'.repeat(1000) + diagnostic + '\nend';
    if (scenario !== 'missing')
      batch.details.retain(batch.session, log, { text, truncated: scenario === 'truncated' });
    if (scenario === 'wrong stamp') log.checkStamp = 'check:bad';
    const reader =
      scenario === 'wrong bytes'
        ? { read: () => ({ text: text.replace('start', 'other'), truncated: false }) }
        : scenario === 'reader clipped'
          ? { read: () => ({ text, truncated: true }) }
          : batch.details;
    const interrupted = batch.restore(reader);
    if (scenario === 'full' || scenario === 'counts') {
      assert.equal(interrupted, false, scenario);
      assert.equal(batch.row().status, 'failed');
      if (scenario === 'counts') assert.deepEqual(batch.row().tests, counts(4, 1));
      batch.edit('b.cjs');
      batch.run(counts(5, 0), 0);
      assert.equal(batch.row().status, 'passed');
      assert.equal(batch.restore(), false);
      assert.ok(!JSON.stringify(batch.checkpoint).includes('wrong tax'));
    } else {
      assert.equal(interrupted, true, scenario);
      assert.equal(batch.row().status, 'stale', scenario);
    }
  }
});

test('a cancelled quoted recheck cannot restart before launch or after a live interruption', () => {
  for (const note of [
    '不用重跑了',
    '停止复验',
    '停止所有检查',
    '不要执行原命令和写入操作，说明原因就好',
    '先别改，为什么会失败？',
    '先别运行命令，能否看出原因？',
    '不要再改了，只分析原因',
    '不要再运行命令，只分析原因',
    'Please stop editing, why did this fail?',
    '不要再执行任何命令',
    'do not run any commands',
    'Cancel all checks.',
    '先别重跑，先看日志。',
    '不要再运行 npm test，先看 A 为什么失败。',
    '取消这条命令',
    'do not rerun it'
  ]) {
    const { bind, step } = quotedFixture('npm test', undefined, '重跑这条命令');
    const { project } = bind();
    assert.equal(project.nextRecheck(), step.command);
    const watch = project.watchCommand(step.command, step.cwd);
    assert.equal(project.withdrawRunning('如果我说先别重跑，先看日志会怎样？', 'example'), false);
    assert.equal(project.withdrawRunning('不要再运行 npm test，是否会影响其他检查？', 'question'), false);
    assert.equal(project.withdrawRunning('不要再改代码吗？', 'question'), false);
    assert.equal(project.withdrawRunning('如果失败，先别改。', 'condition'), false);
    assert.equal(project.withdrawRunning('解释“注意，别改任何文件”。', 'quote'), false);
    assert.equal(watch.signal.aborted, false);
    assert.ok(project.withdrawRunning(note, 'note'), note);
    assert.ok(watch.signal.aborted);
    assert.equal(watch.withdrawnBy, 'note');
    assert.equal(project.withdrawRunning(note, 'duplicate'), false);
    assert.equal(watch.withdrawnBy, 'note');
    watch.close();
    project.addRequirements(note);
    assert.equal(project.nextRecheck(), undefined);
    assert.throws(() => project.assertAllowedCommand(step.command));
  }
});

test('a no-edit instruction keeps only its named running check and retires any other one', () => {
  for (const [note, expected] of [
    ['不要改代码，只跑测试', 'npm test'],
    ['不要改代码，只跑构建', 'npm run build'],
    ['Do not modify files, only run tests.', 'npm test'],
    ['别动代码，只执行 npm run build', 'npm run build'],
    ['先别改，为什么会失败？', undefined],
    ['不要执行原命令和写入操作，只跑测试', undefined],
    ['别改任何文件，只跑静态检查', undefined]
  ]) {
    const { cwd } = fixture();
    const targets = bindProjectRepair({ workspaceDir: cwd }, ['test', 'build'], commandKind);
    const checkpoint = { project: { cwd: targets.cwd, receipts: [] }, recentActions: [] };
    const project = new ProjectVerification(checkpoint.project, '');
    project.bindRecheck(targets, checkpoint);
    assert.equal(project.nextRecheck(), 'npm test');
    const active = project.watchCommand('npm test', cwd);
    const stopped = expected !== 'npm test';
    assert.equal(project.withdrawRunning(note, 'directive'), stopped, note);
    assert.equal(active.signal.aborted, stopped, note);
    assert.equal(active.withdrawnBy, stopped ? 'directive' : undefined, note);
    active.close();
    project.addRequirements(note, cwd, 'directive');
    assert.equal(project.nextRecheck(), expected, note);
    assert.equal(project.selectedChecksOnly, Boolean(expected), note);
    for (const command of ['npm test', 'npm run build', 'npm run lint']) {
      if (command === expected) project.assertAllowedCommand(command);
      else assert.throws(() => project.assertAllowedCommand(command), note);
    }
    assert.throws(() => project.assertAllowedTool('edit_file', {}), note);
    assert.throws(() => project.assertAllowedTool('apply_patch', {}), note);
  }
});

test('indirect npm scripts and lifecycle hooks are protected even for cycles', () => {
  const { cwd } = fixture();
  const manifest = {
    scripts: {
      test: 'npm run unit',
      unit: 'node checks.cjs',
      preunit: 'node prepare.cjs',
      postunit: 'npm run test'
    }
  };
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify(manifest));
  const state = { cwd, receipts: [] };
  const project = new ProjectVerification(state, '运行 npm test');
  project.record({ cwd, command: 'npm test', status: 'pending' });
  const names = state.receipts[0].inputs.paths.map((file) => path.basename(file));
  assert.equal(names.filter((name) => name === 'checks.cjs').length, 1);
  assert.ok(names.includes('prepare.cjs'));
});

const repairPrompt = '修复刚才的报错并重新验证';

function followUpFixture() {
  const { session, log, file, rows, checkpoint } = quotedFixture();
  const [owner] = session.messages;
  Object.assign(owner, { executionId: 'first', projectChecks: rows, runStatus: 'needs_verification' });
  session.messages.unshift({
    id: 'question',
    role: 'user',
    content: '运行 npm test',
    executionId: 'first',
    executionMode: 'safe_code'
  });
  session.checkpoint = { ...checkpoint, userMessageId: 'question', assistantMessageId: owner.id };
  const match = (prompt, mode = 'auto') => checkFollowUp(session, prompt, mode);
  const input = (prompt = repairPrompt) => {
    const current = match(prompt);
    assert.ok(current?.items?.length, current?.issue);
    const quotes = current.items.map(({ payload, range }) => ({
      kind: 'terminal',
      followUp: true,
      id: randomUUID(),
      ...range,
      digest: createHash('sha256').update(payload).digest('hex')
    }));
    return {
      sessionId: session.id,
      source: 'chat',
      label: prompt,
      prompt,
      mode: 'auto',
      workspaceDir: session.workspaceDir,
      promptIdentity: { requestId: randomUUID(), digest: 'a'.repeat(64) },
      sourceQuotes: parseSourceQuotes(quotes, session.id)
    };
  };
  return { session, log, file, rows, owner, input, match };
}

test('short repairs bind one failed project check, never an arbitrary manual quote', () => {
  const { session, log, input, match } = followUpFixture();
  for (const text of ['帮我修好', '请帮我修一下', '修复这个错误', 'fix it', '帮我把刚才的报错修好']) {
    assert.equal(linkedCheckIntent(text), 'repair', text);
    assert.equal(quotedCheckIntent(text), undefined, text);
    assert.equal(match(text)?.intent, 'repair', text);
    const request = input(text);
    assert.equal(checkRequestProblem(session, request), undefined, text);
    const original = { content: text, sourceQuotes: request.sourceQuotes };
    const bound = bindQuotedChecks(session, original, commandKind);
    assert.equal(bound.intent, 'repair');
    assert.deepEqual(
      bound.checks.map((item) => item.reference.before.logId),
      [log.id]
    );
    const manual = structuredClone(original);
    delete manual.sourceQuotes[0].followUp;
    assert.equal(bindQuotedChecks(session, manual, commandKind), undefined, text);
    assert.equal(
      bindQuotedChecks(session, { ...manual, content: repairPrompt }, commandKind).intent,
      'repair'
    );
  }
});

test('questions, refusals, unrelated work and ambiguous checks cannot authorize a short repair', () => {
  const { session, owner, rows, input, match } = followUpFixture();
  const text = '帮我修好';
  const request = input(text);
  for (const prompt of [
    '不要帮我修好',
    '请先别修这个错误',
    '帮我修好？',
    '能帮我修一下吗',
    '解释一下“修复这个错误”',
    '帮我修好并部署',
    '换个话题，帮我修好这张照片',
    'do not fix it',
    'fix it?',
    'fix it\nrun npm test'
  ]) {
    assert.equal(linkedCheckIntent(prompt), undefined, prompt);
    assert.equal(match(prompt), undefined, prompt);
    assert.ok(checkRequestProblem(session, { ...request, prompt }), prompt);
  }
  for (const mode of ['chat', 'plan', 'background', 'deep_research']) {
    assert.equal(match(text, mode), undefined, mode);
    assert.ok(checkRequestProblem(session, { ...request, mode }), mode);
  }
  assert.ok(checkRequestProblem(session, { ...request, mode: 'chat', requestedMode: 'auto' }));
  assert.ok(checkRequestProblem(session, { ...request, requestedMode: 'chat' }));
  assert.ok(checkRequestProblem(undefined, request));
  const [testRow] = rows;
  for (const candidates of [
    [],
    [{ ...testRow, status: 'passed' }],
    [testRow, { ...testRow, logId: 'other', kind: 'build' }]
  ]) {
    owner.projectChecks = candidates;
    assert.equal(match(text)?.items?.[0]?.range, undefined);
    assert.ok(checkRequestProblem(session, request));
  }
  owner.projectChecks = [testRow, { ...testRow, logId: 'other', kind: 'build', status: 'passed' }];
  assert.ok(match(text).issue, 'An unverified sibling cannot silently drop out of a group repair');
  assert.ok(checkRequestProblem(session, request));
  assert.equal(match('修复测试报错').items[0].range.logId, testRow.logId);
  session.messages.push(
    { id: 'unrelated', role: 'user', content: '换个话题' },
    { id: 'new-reply', role: 'assistant', runStatus: 'answered' }
  );
  assert.equal(match(text), undefined);
  assert.ok(checkRequestProblem(session, request));
});

function groupFixture(size = 2, long = false, allFail = false) {
  const base = followUpFixture();
  const { session, owner, input } = base;
  const cwd = session.workspaceDir;
  const commands = [
    'npm test -- --test-name-pattern=cart',
    'npm run build',
    'npm run lint',
    'npx tsc --noEmit'
  ].slice(0, size);
  const prompt = '运行这些检查，不要跳过任何测试';
  session.messages[0].content = prompt;
  function recordGroup(reply) {
    const initial = new ProjectVerification({ cwd, receipts: [] }, prompt);
    const logs = commands.map((command, index) => {
      const failure = allFail || index % 2 === 0;
      const output = failure ? 'error TS2322: wrong value' : 'all good';
      const log = {
        command,
        cwd,
        id: randomUUID(),
        timestamp: index + 1,
        messageId: reply.id,
        toolIndex: index,
        toolId: randomUUID(),
        output: long ? '😀'.repeat(3001) + '\n' + output + '\n' + '🔧'.repeat(3001) : output,
        exitCode: failure ? 1 : 0,
        tests: index === 0 ? counts(3, 1) : undefined
      };
      assert.ok(initial.record({ command, cwd, status: 'pending' }));
      assert.ok(
        initial.record({
          command,
          cwd,
          status: failure ? 'failed' : 'passed',
          exitCode: log.exitCode,
          tests: log.tests,
          log
        })
      );
      assert.ok(log.checkStamp);
      return log;
    });
    reply.toolCalls = logs.map(({ toolId }) => ({ id: toolId, name: 'verify_project' }));
    reply.projectChecks = initial.rows();
    // The terminal shows newest first, while the requested order must survive.
    session.terminalLogs.unshift(...[...logs].reverse());
    return logs;
  }
  session.terminalLogs = [];
  const logs = recordGroup(owner);
  function repeat() {
    const reply = { id: randomUUID(), role: 'assistant', runStatus: 'needs_verification' };
    session.messages.push({ id: randomUUID(), role: 'user', content: prompt }, reply);
    recordGroup(reply);
  }
  function answer(text) {
    const request = input(text);
    assert.equal(checkRequestProblem(session, request), undefined);
    const question = {
      id: randomUUID(),
      role: 'user',
      executionMode: 'chat',
      content: text,
      sourceQuotes: request.sourceQuotes
    };
    session.messages.push(question, { id: randomUUID(), role: 'assistant', runStatus: 'answered' });
    return question;
  }
  return { ...base, answer, logs, commands, repeat };
}

test('all four diagnostic inputs fit the original budget and bind only the protected excerpt of each attempt', () => {
  const { session, logs, input } = groupFixture(4, false, true);
  const details = new TerminalDetails(path.join(scratch, randomUUID()), {
    isEncryptionAvailable: () => false
  });
  for (const [index, log] of logs.entries()) {
    const text =
      '🚀 hidden setup\n' +
      'AssertionError: total'.padEnd(2820, 'x') +
      '\n  Expected: ' +
      (100 + index) +
      '\n  Actual: ' +
      index +
      '\n    at calculate (lib/cart.ts:' +
      (30 + index) +
      ':2)\nend of this run';
    details.retain(session, log, { text, truncated: false });
    assert.ok(log.detail?.compactDiagnostic);
  }
  const request = input('分别为什么失败？');
  const quotes = request.sourceQuotes;
  assert.equal(quotes.length, 4);
  assert.ok(quotes.every((q) => q.detail && q.diagnosis));
  assert.ok(quotes.reduce((length, q) => length + q.end - q.start, 0) <= 8000);
  assert.equal(checkRequestProblem(session, request, details), undefined);
  const entries = checkDiagnoses(session, quotes, details);
  assert.deepEqual(
    entries.map((e) => e.label),
    ['测试', '构建', '静态检查', '类型检查']
  );
  for (const [index, entry] of entries.entries()) {
    const selected = JSON.parse(entry.evidence).output;
    assert.ok(selected.includes('Expected: ' + (100 + index)));
    assert.ok(selected.includes('Actual: ' + index));
    assert.ok(selected.includes('lib/cart.ts:' + (30 + index) + ':2'));
    assert.doesNotMatch(selected, /hidden setup|end of this run/);
    assert.ok(selected.isWellFormed());
    assert.equal(selected.length, quotes[index].end - quotes[index].start);
  }
  const original = logs[3].detail;
  logs[3].detail = { ...original, digest: '0'.repeat(64) };
  assert.ok(checkRequestProblem(session, request, details));
  assert.throws(() => checkDiagnoses(session, quotes, details));
  logs[3].detail = original;
  assert.equal(checkRequestProblem(session, request, details), undefined);
  for (const log of logs) delete log.detail.compactDiagnostic;
  assert.match(checkFollowUp(session, request.prompt, 'auto').issue, /8,000/);
  assert.equal(checkFollowUp(session, '测试和构建为什么都失败了？', 'auto').items.length, 2);
});

test('diagnosis keeps green siblings for repair but never quotes them to the model', () => {
  const { session, logs, input, answer } = groupFixture(4);
  const follow = answer('分别为什么失败？');
  assert.deepEqual(
    follow.sourceQuotes.map((q) => q.logId),
    [logs[0].id, logs[2].id]
  );
  assert.equal(input('接着修').sourceQuotes.length, 4);
  assert.equal(input('全部重跑').sourceQuotes.length, 4);
  assert.ok(input('全部重跑').sourceQuotes.every((q) => !q.diagnosis && !q.detail));
  const question = answer('测试和构建为什么都失败了？');
  assert.deepEqual(
    question.sourceQuotes.map((q) => q.logId),
    [logs[0].id]
  );
  assert.equal(question.sourceQuotes[0].diagnosis, true);
  const request = input('接着修');
  assert.deepEqual(
    request.sourceQuotes.map((q) => q.logId),
    [logs[0].id, logs[1].id]
  );
  assert.equal(checkRequestProblem(session, request), undefined);
  follow.sourceQuotes[1].digest = 'c'.repeat(64);
  assert.ok(checkRequestProblem(session, request));
});

test('an older single explanation preserves the scope it had when originally answered', () => {
  for (const afterStatus of [false, true]) {
    const { session, input, answer } = groupFixture();
    if (afterStatus) answer('刚才哪项失败了？');
    // Before group explanations, an implicit "why" used the same untagged
    // range as a question about the one failed check.
    const single = input('测试为什么失败了？');
    assert.equal(single.sourceQuotes[0].diagnosis, undefined);
    const question = '为什么失败了？';
    assert.ok(checkRequestProblem(session, { ...single, prompt: question }));
    const old = answer(question);
    old.sourceQuotes = single.sourceQuotes;
    const next = input('接着修');
    assert.equal(next.sourceQuotes.length, afterStatus ? 2 : 1);
    assert.equal(checkRequestProblem(session, next), undefined);
    old.sourceQuotes[0].digest = 'f'.repeat(64);
    assert.ok(checkRequestProblem(session, next));
  }
});

test('late deltas, silent commands and missing inference never contaminate a later explanation', async () => {
  const controller = new AbortController();
  const items = ['a', 'b', 'c'].map((label, index) => ({
    label,
    heading: 'check ' + label,
    evidence: index ? label : undefined
  }));
  const streamed = [];
  let content = '';
  const options = {
    signal: controller.signal,
    progress: () => {},
    record: () => {},
    append: (delta) => {
      streamed.push(delta);
      content += delta;
    },
    replace: (text) => {
      content = text;
    }
  };
  assert.equal(await explainChecks(items, options), 3);
  assert.match(content, /没有输出[\s\S]*模型未配置/);
  let late;
  const sent = [];
  const infer = async (evidence, emit) => {
    sent.push(evidence);
    late?.('should not reach chat');
    late = emit;
    emit('body ' + evidence);
    return { toolCalls: [], content: 'body ' + evidence };
  };
  assert.equal(await explainChecks(items, { ...options, infer }), 1);
  late('too late');
  assert.deepEqual(sent, ['b', 'c']);
  assert.doesNotMatch(streamed.join(''), /should not|too late/);
  assert.match(content, /没有输出[\s\S]*body b[\s\S]*body c$/);
  await assert.rejects(
    explainChecks(items, {
      ...options,
      infer,
      record: () => {
        throw Error('record failed');
      }
    }),
    /record failed/
  );
});

test('a read-only diagnosis cannot inherit or confer command authority', () => {
  const { session, input } = groupFixture(4, false, true);
  const request = input('为什么失败了？');
  assert.ok(request.sourceQuotes.every((q) => q.diagnosis));
  const [a, b] = request.sourceQuotes;
  const ordinary = { ...b };
  delete ordinary.diagnosis;
  assert.throws(() => parseSourceQuotes([a, ordinary], session.id));
  const manual = { ...a };
  delete manual.followUp;
  assert.throws(() => parseSourceQuotes([manual], session.id));
  for (const prompt of ['全部重跑', '接着修', '刚才哪些失败了？']) {
    assert.ok(checkRequestProblem(session, { ...request, prompt }));
    assert.equal(
      bindQuotedChecks(session, { content: prompt, sourceQuotes: request.sourceQuotes }, commandKind),
      undefined
    );
  }
  const replay = input('全部重跑');
  const tagged = replay.sourceQuotes.map((q) => ({ ...q, diagnosis: true }));
  assert.ok(checkRequestProblem(session, { ...request, sourceQuotes: tagged }));
  assert.ok(checkRequestProblem(session, { ...request, sourceQuotes: [...request.sourceQuotes].reverse() }));
  assert.ok(checkRequestProblem(session, { ...request, sourceQuotes: [a, b] }));
});

test('group repairs reproduce every original command with its arguments, previous coverage and order', () => {
  const { session, commands, logs, match, input, file } = groupFixture();
  const { checkpoint } = session;
  for (const text of ['刚才哪项失败了？', '通过了吗？', '帮我修好', '接着修', '全部重跑']) {
    const result = match(text);
    assert.deepEqual(
      result.items.map((item) => item.command),
      commands,
      text
    );
    const request = input(text);
    assert.deepEqual(
      request.sourceQuotes.map((quote) => quote.logId),
      logs.map((log) => log.id),
      text
    );
    assert.equal(checkRequestProblem(session, request), undefined, text);
    if (result.intent === 'status') continue;
    const original = { content: text, sourceQuotes: request.sourceQuotes };
    const targets = bindQuotedChecks(session, original, commandKind);
    assert.deepEqual(
      targets.discovery.map((item) => item.command),
      commands
    );
    assert.deepEqual(
      targets.checks.map((item) => item.reference.before.logId),
      logs.map((log) => log.id)
    );
    assert.equal(targets.allows('edit_file'), text !== '全部重跑');
    const project = new ProjectVerification(checkpoint.project, text);
    project.bindRecheck(targets, checkpoint);
    assert.equal(project.requireEveryTest, true);
    assert.ok(project.coverageIssue(commands[0], counts(3, 0)));
    assert.equal(project.canRepair(session), false);
    assert.equal(project.nextRecheck(), commands[0]);
    assert.throws(() => project.assertAllowedCommand('npm test'));
  }
  const request = input('接着修');
  fs.writeFileSync(file('build.cjs'), 'changed after the user picked the checks');
  assert.ok(
    checkRequestProblem(session, request),
    'a change to the previously passing entry blocks the entire batch'
  );
});

test('four long logs fit in a group, retain UTF-16 boundaries and narrow only on an explicit follow-up', () => {
  const { session, logs, match, input, answer } = groupFixture(4, true);
  const first = answer('刚才哪项失败了？');
  assert.equal(first.sourceQuotes.length, 4);
  let length = 0;
  for (const [index, quote] of first.sourceQuotes.entries()) {
    assert.equal(quote.detail, undefined);
    const excerpt = logs[index].output.slice(quote.start, quote.end);
    assert.ok(excerpt.length && excerpt.isWellFormed());
    if (logs[index].exitCode) assert.match(excerpt, /wrong value/);
    length += excerpt.length;
  }
  assert.ok(length <= 8000);
  const repair = input('接着修');
  assert.equal(repair.sourceQuotes.length, 4);
  assert.equal(checkRequestProblem(session, repair), undefined);
  const second = answer('测试和构建分别通过了吗？');
  assert.deepEqual(
    second.sourceQuotes.map((q) => q.logId),
    [logs[0].id, logs[1].id]
  );
  assert.ok(match('重跑刚才的静态检查').issue);
  const one = answer('刚才的测试通过了吗？');
  assert.deepEqual(
    one.sourceQuotes.map((q) => q.logId),
    [logs[0].id]
  );
  assert.ok(match('重跑构建').issue);
  const narrowed = input('帮我修好');
  assert.deepEqual(
    narrowed.sourceQuotes.map((q) => q.logId),
    [logs[0].id]
  );
  assert.equal(checkRequestProblem(session, narrowed), undefined);
  assert.ok(checkRequestProblem(session, repair), 'a narrower question invalidates the earlier group');
});

test('manual, duplicate, mixed and forged selections cannot run a different group', () => {
  const { session, input, owner } = groupFixture();
  const request = input('接着修');
  const [a, b] = request.sourceQuotes;
  const manual = structuredClone(request.sourceQuotes);
  for (const quote of manual) delete quote.followUp;
  assert.equal(
    bindQuotedChecks(session, { content: request.prompt, sourceQuotes: manual }, commandKind),
    undefined
  );
  for (const invalid of [
    [a, manual[1]],
    [manual[0], b],
    [a, { ...b, messageId: 'elsewhere' }],
    [a, { ...b, detail: true }],
    [a, { ...b, logId: a.logId }]
  ])
    assert.throws(() => parseSourceQuotes(invalid, session.id));
  for (const sourceQuotes of [
    [a],
    [b],
    [b, a],
    [a, manual[1]],
    [a, { ...b, digest: '0'.repeat(64) }],
    [a, { ...b, start: 1 }]
  ])
    assert.ok(checkRequestProblem(session, { ...request, sourceQuotes }));
  for (const override of [
    { prompt: '修复测试报错' },
    { prompt: '不要接着修' },
    { mode: 'chat', requestedMode: 'auto' },
    { remote: true },
    { skillId: 'unrelated' },
    { attachments: ['other.txt'] }
  ])
    assert.ok(checkRequestProblem(session, { ...request, ...override }));
  owner.projectChecks.reverse();
  assert.ok(checkRequestProblem(session, request));
  owner.projectChecks.reverse();
  session.messages.push(
    { id: 'topic', role: 'user', content: '现在几点？' },
    { id: 'time', role: 'assistant', runStatus: 'answered' }
  );
  assert.ok(checkRequestProblem(session, request));
  assert.equal(checkFollowUp(session, '接着修', 'auto'), undefined);
});

test('side questions cannot drop, reorder or replace a prior proof even when targeting only one check', () => {
  const { session, input, answer, logs } = groupFixture();
  const question = answer('通过了吗？');
  const request = input('重跑测试');
  assert.equal(checkRequestProblem(session, request), undefined);
  const [a, b] = question.sourceQuotes;
  for (const sourceQuotes of [[a], [b, a], [a, { ...b, digest: '0'.repeat(64) }]]) {
    question.sourceQuotes = sourceQuotes;
    assert.ok(checkRequestProblem(session, request));
  }
  question.sourceQuotes = [a, b];
  logs[1].output = 'changed receipt for the passing sibling';
  assert.ok(checkRequestProblem(session, request));
});

test('a genuine earlier group for the same commands cannot take the place of the latest attempt', () => {
  const { session, input, answer, repeat } = groupFixture();
  const prior = answer('刚才哪项失败了？');
  const old = input('接着修');
  repeat();
  const latest = answer('刚才哪项失败了？');
  const current = input('接着修');
  assert.equal(checkRequestProblem(session, current), undefined);
  assert.ok(checkRequestProblem(session, old));
  latest.sourceQuotes = prior.sourceQuotes;
  assert.ok(checkRequestProblem(session, old));
  assert.ok(checkRequestProblem(session, current));
});

test('resuming a linked batch pins its exact execution records and cannot turn a rerun into an edit', () => {
  const { session, input, repeat } = groupFixture();
  const bind = ({ prompt, sourceQuotes }, resume) =>
    bindQuotedChecks(session, { content: prompt, sourceQuotes }, commandKind, resume);
  const first = input('全部重跑');
  const targets = bind(first);
  const resume = {
    project: {
      cwd: targets.cwd,
      receipts: [],
      repair: targets.discovery,
      repairSourceStamp: targets.sourceStamp
    }
  };
  assert.deepEqual(bind(first, resume).discovery, targets.discovery);
  assert.throws(() => bind({ ...first, prompt: '接着修' }, resume));
  repeat();
  const later = input('全部重跑');
  assert.equal(checkRequestProblem(session, later), undefined);
  assert.throws(() => bind(later, resume));
});

test('only direct requests about the latest known check attach evidence or request a repeat', () => {
  const { session, owner, rows, match } = followUpFixture();
  for (const text of [
    '刚才的测试通过了吗？',
    '刚才的测试为什么失败？',
    '为什么会失败？',
    '哪里出错了？',
    '请帮我分析一下失败的原因',
    '上次的退出码是多少',
    'why did the tests fail?'
  ]) {
    assert.ok(checkQuestion(text), text);
    assert.equal(match(text, 'safe_code').items[0].range.messageId, owner.id);
  }
  for (const text of ['再跑一次刚才的测试', 'rerun the last tests', '按原命令重跑'])
    assert.equal(match(text).intent, 'rerun', text);
  for (const text of [
    repairPrompt,
    '修复这个问题再跑一次测试',
    '修复后再按原命令重跑',
    'fix this error and rerun the tests'
  ])
    assert.equal(match(text)?.intent, 'repair', text);
  for (const text of [
    '我应该重新验证吗？',
    '不用重跑',
    '修复后重跑并部署',
    '重跑\nnpm test',
    'do not rerun the tests',
    '为什么我需要测试？',
    '新建一个项目'
  ])
    assert.equal(match(text), undefined, text);
  assert.equal(match(repairPrompt, 'plan'), undefined);
  assert.equal(match(repairPrompt, 'chat'), undefined);
  assert.ok(match('重跑构建').issue);
  for (const text of ['重跑刚才的静态检查', 'rerun lint'])
    assert.throws(() => quotedFixture('npm run build', undefined, text).bind(), /复验/, text);
  for (const text of [
    '修复测试报错并重跑构建',
    'fix failing tests and rerun build',
    '修复失败的测试并重跑构建'
  ]) {
    // A new multi-check task must not retain a draft's single implicit quote.
    assert.equal(linkedCheckIntent(text), undefined, text);
    assert.equal(match(text), undefined, text);
    assert.throws(() => quotedFixture('npm test', undefined, text).bind(), /分别指定/, text);
  }
  for (const text of ['修复刚才的测试报错并重跑类型检查', '重跑刚才的ｌｉｎｔ']) {
    assert.ok(match(text)?.issue, text);
    assert.throws(() => quotedFixture('npm test', undefined, text).bind(), undefined, text);
  }
  for (const text of ['重跑失败用例', '重跑失败测试', 'rerun failed tests']) {
    rows[0].status = 'passed';
    assert.match(match(text).issue, /没有匹配/);
    rows[0].status = 'failed';
  }
  rows.push({ ...rows[0], kind: 'build', logId: 'other' });
  assert.ok(match(repairPrompt).issue);
  for (const text of ['重跑测试', 'rerun ＴＥＳＴＳ', '重跑刚才的测 试'])
    assert.equal(match(text).items[0].range.logId, 'log', text);
  session.messages.push(
    { id: 'later', role: 'user', content: '新话题' },
    { id: 'answer', role: 'assistant', runStatus: 'answered' }
  );
  assert.equal(match(repairPrompt), undefined);
});

test('linked check excerpts keep character boundaries, silent receipts and exact evidence across side questions', () => {
  const { session, log, input, match } = followUpFixture();
  log.output = '🤖'.repeat(2400) + '\nerror TS2322\n' + '🔧'.repeat(4200);
  const prompt = '刚才的测试通过了吗？';
  const { start, end } = match(prompt).items[0].range;
  const excerpt = log.output.slice(start, end);
  assert.ok(excerpt.length <= 3200 && excerpt.isWellFormed());
  assert.match(excerpt, /error TS2322/);
  const request = input(prompt);
  assert.equal(checkRequestProblem(session, request), undefined);
  const [quote] = request.sourceQuotes;
  assert.throws(() =>
    parseSourceQuotes([quote, { ...quote, id: randomUUID(), followUp: undefined }], session.id)
  );
  session.messages.push(
    { role: 'user', id: 'side', executionMode: 'chat', content: prompt, sourceQuotes: [quote] },
    { id: 'local', role: 'assistant', runStatus: 'answered' }
  );
  assert.equal(checkRequestProblem(session, input(prompt)), undefined);
  log.output = log.output.replace('🔧', '🔨');
  assert.ok(checkRequestProblem(session, input(prompt)));
  session.messages.splice(-2);
  log.output = '';
  const silent = input(prompt);
  assert.equal(silent.sourceQuotes[0].end, 0);
  assert.equal(checkRequestProblem(session, silent), undefined);
  assert.ok(match(repairPrompt).issue);
  assert.ok(match('刚才的测试为什么失败？').issue);
  assert.throws(() => parseSourceQuotes([{ ...silent.sourceQuotes[0], followUp: undefined }], session.id));
});

function detailedFollowUpFixture() {
  const base = followUpFixture();
  const { session, log } = base;
  const details = new TerminalDetails(path.join(session.workspaceDir, 'logs'), {
    isEncryptionAvailable: () => false
  });
  const prefix = 'processing 🌙\n'.repeat(640);
  const failure = 'AssertionError: expected 42 but received 1';
  const text = prefix + failure + '\n' + 'stack frame\n'.repeat(680);
  details.retain(session, log, { text, truncated: false });
  assert.deepEqual(log.detail?.diagnostic, { start: prefix.length, end: prefix.length + failure.length });
  assert.ok(!JSON.stringify(session).includes(failure));
  return { ...base, details, failure, expire: () => details.remove(session.id, log.id) };
}

test('side questions independently verify the summary and retained failure in either order', () => {
  const status = '通过了吗';
  const why = '为什么失败了？';
  for (const [previous, next] of [
    [status, why],
    [status, '帮我修好'],
    [why, status],
    [why, '重新运行']
  ]) {
    const { session, log, input, details, expire } = detailedFollowUpFixture();
    const first = input(previous);
    const [prior] = first.sourceQuotes;
    assert.equal(checkRequestProblem(session, first, details), undefined);
    session.messages.push(
      { role: 'user', id: 'side', executionMode: 'chat', content: previous, sourceQuotes: [prior] },
      { id: 'answer', role: 'assistant', runStatus: 'answered' }
    );
    const request = input(next);
    const [current] = request.sourceQuotes;
    assert.equal(current.logId, prior.logId);
    assert.equal(current.logId, log.id);
    assert.notEqual(current.digest, prior.digest);
    assert.equal(prior.detail, previous === why ? true : undefined);
    assert.equal(current.detail, previous === why ? undefined : true);
    const check = () => checkRequestProblem(session, request, details);
    assert.equal(check(), undefined, next);
    assert.ok(checkRequestProblem(session, { ...request, sourceQuotes: [prior] }, details));
    for (const changes of [
      { digest: current.digest },
      { start: prior.start + 1 },
      { detail: current.detail }
    ]) {
      session.messages.at(-2).sourceQuotes = [{ ...prior, ...changes }];
      assert.ok(check(), JSON.stringify(changes));
    }
    session.messages.at(-2).sourceQuotes = [prior];
    expire();
    if (current.detail) assert.ok(check(), next);
    else assert.equal(check(), undefined, next);
  }
});

test('automatic repairs reject forged detailed ranges, missing records and changed bytes', () => {
  const { session, log, input, details, failure } = detailedFollowUpFixture();
  const request = input('帮我修好');
  const [quote] = request.sourceQuotes;
  assert.equal(quote.detail, true);
  assert.equal(checkRequestProblem(session, request, details), undefined);
  assert.ok(checkRequestProblem(session, request));
  for (const changes of [
    { detail: undefined },
    { start: quote.start + 1 },
    { end: quote.end - 1 },
    { messageId: 'other' },
    { logId: 'other' },
    { sessionId: 'other' },
    { digest: '0'.repeat(64) }
  ]) {
    const forged = { ...request, sourceQuotes: [{ ...quote, ...changes }] };
    assert.ok(checkRequestProblem(session, forged, details), JSON.stringify(changes));
  }
  const output = details.read(session, quote);
  assert.equal(output.text.slice(quote.start, quote.end), failure);
  const replaced = { ...output, text: output.text.replace('processing', 'PROCESSING') };
  assert.ok(checkRequestProblem(session, request, { read: () => replaced }));
  // Even a newly computed quote cannot move the saved diagnostic elsewhere in the same log.
  log.detail.diagnostic = { start: 0, end: failure.length };
  assert.ok(checkRequestProblem(session, input('帮我修好'), details));
});

for (const scenario of [
  'changed before dispatch',
  'group changed before dispatch',
  'detail expired before release',
  'detail expired before dispatch',
  'detailed repair accepted',
  'worker rejected',
  'worker accepted',
  'restart before replacement',
  'restart after replacement'
]) {
  test('waiting check survives only until its confirmed replacement takes over - ' + scenario, async (t) => {
    const detailed = scenario.startsWith('detail');
    const group = scenario === 'group changed before dispatch';
    const { session, file, input, details, expire, failure } = detailed
      ? detailedFollowUpFixture()
      : group
        ? groupFixture()
        : followUpFixture();
    const disk = path.join(scratch, randomUUID() + '.json');
    const prior = {
      id: 'first',
      sessionId: session.id,
      workspaceDir: session.workspaceDir,
      source: 'chat',
      label: 'prior',
      prompt: '运行 npm test',
      mode: 'safe_code',
      status: 'waiting',
      resume: 'owner',
      createdAt: 1,
      updatedAt: 1
    };
    fs.writeFileSync(disk, JSON.stringify([prior]));
    const replaced = ['worker accepted', 'detailed repair accepted', 'restart after replacement'].includes(
      scenario
    );
    let calls = 0;
    const deps = {
      session: () => session,
      terminalDetails: details,
      available: () => true,
      changed() {},
      stop() {},
      execute: async (job) => {
        calls++;
        session.messages.push(
          { id: 'repair-request', role: 'user', executionId: job.id },
          {
            id: 'result',
            role: 'assistant',
            executionId: job.id,
            runStatus: replaced ? 'completed' : 'failed'
          }
        );
        if (replaced) delete session.checkpoint;
        return session;
      }
    };
    let queue = new DurableTasks(disk, deps);
    t.after(() => queue.close());
    const request = input(group ? '接着修' : detailed ? '帮我修好' : repairPrompt);
    const job = queue.enqueue(request);
    queue.drain();
    if (detailed) {
      assert.ok(!fs.readFileSync(disk, 'utf8').includes(failure));
      assert.deepEqual(job.sourceQuotes, request.sourceQuotes);
    }
    const item = () => queue.getQueuedTurns(session.id).turns.find((row) => row.id === job.id);
    const change = (action, extra = {}) =>
      queue.changeQueuedTurn({
        id: job.id,
        version: item().version,
        sessionId: session.id,
        action,
        ...extra
      });
    assert.equal(item().replacesCheckpoint, true);
    assert.equal(change('edit', { prompt: '重跑构建', release: true }).ok, false);
    if (detailed) assert.equal(change('edit', { prompt: '通过了吗', release: true }).ok, false);
    if (scenario === 'detail expired before release') {
      expire();
      const release = change('release');
      assert.equal(release.ok, false);
      assert.match(release.error, /详细输出已过期/);
      const retry = input('帮我修好');
      assert.throws(() => queue.enqueue(retry), /详细输出已过期/);
      queue.drain();
      await nextTick();
      assert.equal(calls, 0);
      assert.equal(item().replacesCheckpoint, true);
      assert.equal(queue.list().find((row) => row.id === 'first').status, 'waiting');
      return;
    }
    const approved = change('release');
    assert.equal(approved.ok, true, approved.error);
    if (scenario === 'changed before dispatch') fs.writeFileSync(file('tests.cjs'), 'changed');
    if (group) fs.writeFileSync(file('build.cjs'), 'changed');
    if (scenario === 'detail expired before dispatch') expire();
    queue.drain();
    const snapshot = fs.readFileSync(disk);
    await nextTick();
    if (scenario.startsWith('restart')) {
      queue.close();
      fs.writeFileSync(disk, snapshot);
      queue = new DurableTasks(disk, deps);
    }
    const state = (id) => queue.list().find((row) => row.id === id).status;
    assert.equal(state(job.id), replaced ? 'completed' : 'failed');
    assert.equal(state('first'), replaced ? 'cancelled' : 'waiting');
    if (!replaced) assert.equal(queue.canReopenCheckpoint(session.id, 'owner'), true);
    const blocked =
      group || scenario === 'changed before dispatch' || scenario === 'detail expired before dispatch';
    assert.equal(calls, blocked ? 0 : 1);
  });
}
