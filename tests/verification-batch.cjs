const assert = require('node:assert/strict');
const fs = require('node:fs');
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
      "export { ProjectVerification } from './src/main/agent/projectVerification';",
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
  executeVerifyProject,
  extractErrorDiagnostics,
  tryExecuteCodexBuiltinTool,
  ProjectVerification
} = require(bundle);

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
