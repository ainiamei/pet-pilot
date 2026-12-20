const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-project-revisions-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
const bundle = path.join(scratch, 'bundle.cjs');
const stub = path.join(scratch, 'electron.cjs');
fs.writeFileSync(stub, 'module.exports = {};');
buildSync({
  stdin: {
    contents: [
      "export { ProjectVerification } from './src/main/agent/projectVerification';",
      "export { executeVerifyProject } from './src/main/agent/tools/codexVerifyAndReview';"
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '..'),
    loader: 'ts'
  },
  alias: { electron: stub },
  bundle: true,
  platform: 'node',
  outfile: bundle
});
const { ProjectVerification, executeVerifyProject } = require(bundle);

function fixture(prompt) {
  const cwd = fs.mkdtempSync(path.join(scratch, 'app-'));
  const scripts = { test: 'node suite.cjs', lint: 'node lint.cjs', build: 'node build.cjs' };
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'app', scripts }));
  const state = { cwd, receipts: [] };
  const project = new ProjectVerification(state, prompt);
  function record(command, exitCode) {
    assert.ok(project.record({ cwd, command, status: 'pending' }));
    assert.ok(project.record({ cwd, command, status: exitCode === 0 ? 'passed' : 'failed', exitCode }));
  }
  return { cwd, state, project, record };
}

test('a replacement removes the old obligation and only an exact run satisfies the new one', () => {
  const { project, record } = fixture('修改 src/index.ts，然后运行 npm test。');
  project.addRequirements('不用运行 npm test，改为运行 npm run lint。');
  assert.deepEqual(
    project.rows().map((row) => row.label),
    ['静态检查']
  );
  record('npm run lint', 0);
  assert.deepEqual(
    project.rows().map((row) => row.status),
    ['passed']
  );
  assert.equal(project.withdrawnCommand('npm test'), true);
});

test('a retracted check stops participating without overwriting its real exit or an unrelated check', () => {
  const { project, cwd, state, record } = fixture('运行 npm test，再运行 npm run build。');
  record('npm test', 2);
  record('npm run build', 0);
  const prior = structuredClone(state.receipts);
  assert.equal(project.record({ cwd, command: 'npm test', status: 'missing' }), false);
  project.addRequirements('不要再跑测试了。改为运行 npm run lint。');
  assert.equal(project.record({ cwd, command: 'npm test', status: 'failed' }), false);
  assert.deepEqual(state.receipts, prior);
  assert.deepEqual(
    project.rows().map((row) => [row.label, row.status]),
    [
      ['项目构建', 'passed'],
      ['静态检查', 'missing']
    ]
  );
  assert.deepEqual(project.confirmedFailures({}), []);
  project.addRequirements('还是运行 npm test。');
  assert.equal(project.withdrawnCommand('npm test'), false);
  assert.equal(project.rows().find((row) => row.label === '自动化测试').exitCode, 2);
});

test('only explicitly retained checks of the same kind can run, including after replay', () => {
  const prompt = '运行 npm run test:unit，再运行 npm run test:e2e。';
  const { project, state, record } = fixture(prompt);
  const revisions = ['把 npm run test:e2e 改成 npm test -- "new filter"。', '还需要运行 npm run lint。'];
  record('npm run test:unit', 0);
  for (const item of [project, new ProjectVerification(structuredClone(state), prompt)]) {
    for (const note of revisions) item.addRequirements(note);
    assert.equal(item.withdrawnCommand('npm run test:e2e'), true);
    assert.equal(item.withdrawnCommand('npm test'), true);
    assert.equal(item.withdrawnCommand('npm run test:unit'), false);
    assert.equal(item.withdrawnCommand('npm run test -- "new filter"'), false);
    assert.equal(item.withdrawnCommand('npm run test -- "new  filter"'), true);
    assert.deepEqual(
      item.rows().map((row) => row.status),
      ['passed', 'missing', 'missing']
    );
  }
});

test('a single canceled check leaves no missing row and no alternate way to dispatch it', () => {
  const { project } = fixture('运行 npm test。');
  project.addRequirements('先跳过测试。');
  assert.deepEqual(project.rows(), []);
  for (const command of [
    'npm t',
    'npm.cmd run-script test',
    'pnpm test',
    'yarn run test',
    'bun test',
    'npm test -- unit.test.js',
    'npm run build && CI=1 npm run test',
    'env CI=1 npm --silent test > result.txt',
    'echo $(npm test)',
    'bash -lc "npm test"',
    'node --test',
    'python3 -m pytest',
    'cargo test',
    'go test ./...'
  ]) {
    for (const [name, args] of [
      ['run_shell', { command }],
      ['background_process', { action: 'start', command }],
      ['verify_project', { action: 'verify', customCommand: command }]
    ])
      assert.throws(() => project.assertAllowedTool(name, args), /已撤回/, command);
  }
  assert.throws(() => project.assertAllowedTool('verify_project', { checks: ['lint', 'test'] }), /已撤回/);
  project.assertAllowedTool('verify_project', { action: 'review_diff' });
  project.assertAllowedTool('verify_project', { checks: ['lint'] });
  project.assertAllowedTool('run_shell', { command: 'echo "npm test" && npm run lint' });
});

test('an implicit or mixed verification batch stops before any command, plan or approval', async () => {
  const { project, cwd } = fixture('运行 npm test。');
  project.addRequirements('Replace npm test with npm run test:unit.');
  for (const checks of [undefined, [], ['lint', 'test']]) {
    const events = [];
    await assert.rejects(
      executeVerifyProject(
        { checks },
        {
          workspaceDir: cwd,
          verificationDisposition: (dir, command) => project.disposition(dir, command),
          onPlanned: () => events.push('planned'),
          onUnavailable: () => events.push('missing'),
          runCommand: async () => events.push('run')
        }
      ),
      /已撤回/
    );
    assert.deepEqual(events, []);
  }
});

test('additions, examples and questions cannot cancel or restore the wrong command', () => {
  const { project } = fixture('运行 npm test。');
  for (const note of [
    '能否把 npm test 改为 npm run lint？',
    '请解释一下“取消测试，改为运行 npm run lint”。',
    '如果不要跑测试，改为运行 npm run lint 会怎样？',
    '不要修改 npm test 的脚本。',
    '不要取消 npm test。',
    'Should we skip tests?',
    'Please explain how to replace npm test with npm run lint.',
    'Example: skip tests, run lint instead.',
    '请摘录“不要运行 npm test，改为运行 npm run lint”。'
  ]) {
    project.addRequirements(note);
    assert.deepEqual(
      project.rows().map((row) => row.label),
      ['自动化测试'],
      note
    );
    assert.equal(project.withdrawnCommand('npm test'), false, note);
  }
  project.addRequirements('Run npm run lint and npm run build.');
  assert.deepEqual(
    project.rows().map((row) => row.label),
    ['自动化测试', '静态检查', '项目构建']
  );
  project.addRequirements("Don't run npm test.");
  project.addRequirements('npm test 通过了。');
  project.addRequirements('为什么没有运行 npm test？');
  assert.equal(project.withdrawnCommand('npm test'), true);
  assert.deepEqual(
    project.rows().map((row) => row.label),
    ['静态检查', '项目构建']
  );
});

test('an explicit switch applies to each supported project check family', () => {
  for (const [before, revision, after] of [
    ['pnpm test', '改为运行 pnpm run lint。', 'pnpm run lint'],
    ['npm run build', '取消构建，改成 npm test。', 'npm test'],
    ['yarn lint', 'Switch yarn lint to yarn typecheck.', 'yarn typecheck'],
    ['bun run typecheck', '把类型检查改为运行 bun test。', 'bun test'],
    [
      'node --test old.cjs',
      '不要执行 node --test old.cjs，改为运行 node --test new.cjs。',
      'node --test new.cjs'
    ]
  ]) {
    const { project, record } = fixture('运行 ' + before + '。');
    project.addRequirements(revision);
    assert.equal(project.withdrawnCommand(before), true, revision);
    assert.equal(project.withdrawnCommand(after), false, revision);
    record(after, 0);
    assert.deepEqual(
      project.rows().map((row) => row.status),
      ['passed'],
      revision
    );
  }
});

test('only the active isolated check can be interrupted, including aliases and real filtered commands', () => {
  const { project, cwd } = fixture('运行 npm test，再运行 npm run build。');
  assert.equal(project.watchCommand('npm test && echo done', cwd), undefined);
  assert.equal(project.watchCommand('echo npm test', cwd), undefined);
  assert.equal(project.watchCommand('npm test', path.dirname(cwd)), undefined);
  for (const command of [
    'npm t',
    'npm.cmd tst',
    'npm --silent test',
    'npm run test -- --silent',
    'npm run-script test'
  ]) {
    const attempt = project.watchCommand(command, cwd);
    assert.equal(attempt.kind, 'test');
    for (const note of [
      '取消构建',
      '改为运行 npm test -- --silent 会怎么样？',
      '不要取消测试',
      '取消 npm run test:e2e',
      '例如：取消测试。',
      '取消 npm test -- --only'
    ]) {
      assert.equal(project.withdrawRunning(note, 'other'), false, note);
    }
    assert.equal(project.withdrawRunning('不要运行 npm test。', 'stop'), true, command);
    assert.ok(attempt.signal.aborted);
    assert.equal(project.withdrawRunning('取消测试', 'later'), false);
    assert.equal(attempt.withdrawnBy, 'stop');
    attempt.close();
    assert.equal(project.withdrawRunning('取消测试', 'closed'), false);
  }
  const active = project.watchCommand('npm run build', cwd);
  assert.equal(project.withdrawRunning('如果停止检查，现在只读会怎样？', 'hypothetical'), false);
  assert.ok(project.withdrawRunning('停止检查，现在只读。', 'stop'));
  assert.equal(active.signal.aborted, true);
  active.close();
  const unit = project.watchCommand('npm run test:unit', cwd);
  const build = project.watchCommand('npm run build', cwd);
  unit.close();
  assert.equal(project.withdrawRunning('取消测试。', 'lost'), false);
  assert.ok(project.withdrawRunning('停止当前命令。', 'build'));
  assert.equal(unit.signal.aborted, false);
  assert.equal(build.signal.aborted, true);
  build.close();
});

test('a withdrawal stays bound to the original log, note and command when a project is reopened', () => {
  const prompt = '运行 npm run build，再运行 npm test。';
  const { project, cwd, state } = fixture(prompt);
  const note = { text: '改跑 npm run lint。', id: 'note', appliedAt: 10, createdAt: 1 };
  const command = 'npm test';
  const log = {
    id: 'log',
    toolId: 'tool',
    messageId: 'msg',
    toolIndex: 0,
    command,
    cwd,
    output: 'partial',
    aborted: true,
    withdrawn: true,
    stopConfirmed: true,
    exitCode: 130
  };
  const owner = {
    id: 'msg',
    role: 'assistant',
    toolCalls: [{ id: 'tool', name: 'run_shell' }],
    steeringNotes: [note]
  };
  project.record({ command, cwd, status: 'pending' });
  project.record({ command, cwd, status: 'failed', exitCode: 130, withdrawnBy: note.id, log });
  function restore(saved, entry, msg) {
    const replay = new ProjectVerification(saved, prompt);
    replay.addRequirements(note.text, cwd, note.id);
    return {
      uncertain: replay.reviewInputs({ terminalLogs: [entry], messages: [msg] }),
      rows: replay.rows()
    };
  }
  const restored = restore(structuredClone(state), log, owner);
  assert.equal(restored.uncertain, false);
  assert.deepEqual(
    restored.rows.map((row) => row.label),
    ['项目构建', '静态检查']
  );
  for (const change of [
    { stopConfirmed: false },
    { withdrawn: false },
    { output: 'replaced' },
    { toolIndex: 1 }
  ]) {
    assert.ok(restore(structuredClone(state), { ...log, ...change }, owner).uncertain);
  }
  assert.ok(restore(structuredClone(state), log, { ...owner, steeringNotes: [] }).uncertain);
  state.receipts[0].withdrawnBy = 'another';
  assert.ok(restore(state, log, { ...owner, steeringNotes: [{ ...note, id: 'another' }] }).uncertain);
});
