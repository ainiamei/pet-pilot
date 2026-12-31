const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-board-'));
const bundle = path.join(scratch, 'board.cjs');
const stub = path.join(scratch, 'electron.cjs');
fs.writeFileSync(stub, 'module.exports = {};');
buildSync({
  entryPoints: [path.resolve(__dirname, '../src/main/agent/parallelTaskBoard.ts')],
  alias: { electron: stub },
  bundle: true,
  platform: 'node',
  outfile: bundle,
  logLevel: 'silent'
});
const { ParallelTaskBoardManager } = require(bundle);

// Keep worktrees and Git settings local to this test process. A nested Node
// runner otherwise inherits NODE_TEST_CONTEXT and can silently skip its suite.
const overrides = {
  NODE_TEST_CONTEXT: undefined,
  GIT_DIR: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_WORK_TREE: undefined,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: path.join(scratch, 'gitconfig'),
  TMPDIR: scratch,
  TEMP: scratch,
  TMP: scratch
};
for (const [name, value] of Object.entries(overrides)) {
  const previous = process.env[name];
  before(() => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  });
  after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}
after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 4 }));

const command = 'node --test checks.cjs';
const pass = "test('value', () => assert.equal(require('./value.cjs'), 42));";
const skip = "test.skip('disabled', () => assert.fail());";

async function fixture(
  body,
  { auto = true, prompt = '运行测试', repair = false, testCommand = command, beforeSetup, subdir = '' } = {}
) {
  const root = fs.mkdtempSync(path.join(scratch, 'repo-'));
  const workspaceDir = path.join(root, subdir);
  fs.mkdirSync(workspaceDir, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(scratch, 'data-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  fs.writeFileSync(path.join(workspaceDir, 'value.cjs'), 'module.exports = 42;\n');
  fs.writeFileSync(
    path.join(workspaceDir, 'checks.cjs'),
    "const test = require('node:test');\nconst assert = require('node:assert/strict');\n" + body + '\n'
  );
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'Initial');

  const calls = [];
  const ready = Promise.withResolvers();
  function open() {
    return new ParallelTaskBoardManager({
      dataDir,
      store: {
        getSettings: () => ({ workspaceDir, ai: {} }),
        getWorkflowFile: () => path.join(dataDir, 'workflows.json'),
        createFileSnapshot: () => ({ snapshotId: 'fixture', existedBefore: true })
      },
      modelRouter: {
        async streamChatWithTools(_config, messages) {
          calls.push(messages.at(-1).content);
          if (repair && calls.length === 2) {
            const args = { path: 'value.cjs', content: 'module.exports = 43;\n' };
            return {
              content: '',
              toolCalls: [{ id: 'repair', name: 'write_file', argumentsJson: JSON.stringify(args) }]
            };
          }
          return { content: '请核对测试结果。', toolCalls: [] };
        }
      },
      pluginManager: { getDynamicToolSpecs: () => [], isDynamicPluginTool: () => false },
      onUpdate({ tasks: [task] }) {
        if (task.baseCommit && !task.worktreePath && task.status === 'running') beforeSetup?.(git);
        if (!['queued', 'running', 'testing'].includes(task.status)) ready.resolve();
      }
    });
  }
  const board = open();
  await board.dispatchTasks([
    { title: '检查模块', prompt, useWorktree: true, autoTestHeal: auto, testCommand }
  ]);
  await ready.promise;
  const task = board.getState().tasks[0];
  assert.ok(task.worktreePath, task.error || 'Expected an isolated Git worktree');
  return { board, task, calls, open, dataDir, git };
}

test('isolated initialization errors never reach the model, project diff, test runner or commit path', async () => {
  for (const mode of ['blocked', 'unborn', 'outside', 'remote', 'occupied', 'branch']) {
    const workspaceDir = fs.mkdtempSync(path.join(scratch, 'blocked-'));
    const dataDir = fs.mkdtempSync(path.join(scratch, 'data-'));
    const git = (...args) => execFileSync('git', args, { cwd: workspaceDir, encoding: 'utf8' }).trim();
    const initialized = !['unborn', 'outside'].includes(mode);
    let occupied;
    let branch;
    if (mode !== 'outside') git('init', '-q');
    const file = path.join(workspaceDir, 'value.cjs');
    if (initialized) {
      fs.writeFileSync(file, 'module.exports = 1;\n');
      git('add', '.');
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'Initial');
      // A normal user branch prevents creation of petpilot/task-... refs.
      if (mode === 'blocked' || mode === 'remote') git('branch', 'petpilot');
    }
    fs.writeFileSync(file, 'module.exports = 2;\n');
    const done = Promise.withResolvers();
    let calls = 0;
    const board = new ParallelTaskBoardManager({
      dataDir,
      store: { getSettings: () => ({ workspaceDir, ai: {} }) },
      modelRouter: {
        async streamChatWithTools() {
          calls++;
          return { content: 'Done.', toolCalls: [] };
        }
      },
      pluginManager: { getDynamicToolSpecs: () => [] },
      onUpdate({ tasks: [task] }) {
        if (task?.status === 'queued') {
          const short = task.id.replace(/^ptask_/, '');
          if (mode === 'occupied') {
            occupied = path.join(scratch, 'petpilot-worktrees', 'wt-' + short, 'keep.txt');
            fs.mkdirSync(path.dirname(occupied), { recursive: true });
            fs.writeFileSync(occupied, 'owned by another task');
          }
          if (mode === 'branch') {
            branch = 'petpilot/task-' + short;
            git('branch', branch);
          }
        }
        if (task && !['running', 'queued', 'testing'].includes(task.status)) done.resolve(task);
      }
    });
    await board.dispatchTasks(
      [{ title: '隔离检查', prompt: '检查代码', useWorktree: mode !== 'remote', autoTestHeal: false }],
      undefined,
      mode === 'remote' ? { onCreated() {} } : undefined
    );
    const task = await done.promise;
    assert.equal(task.status, 'failed', mode);
    assert.match(task.error, /Worktree/);
    assert.equal(calls, 0);
    assert.equal(task.worktreePath, undefined);
    assert.deepEqual(task.diffs, []);
    assert.deepEqual(await board.refreshTaskDiff(task.id), []);
    const test = await board.runManualTestAndHeal(task.id, 'node --version');
    assert.equal(test.ok, false);
    assert.match(test.error, /Worktree/);
    const commit = await board.commitSelectedHunks({
      taskId: task.id,
      selectedHunkIds: ['stale'],
      commitMessage: 'test'
    });
    assert.equal(commit.ok, false);
    assert.match(commit.error, /Worktree/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'module.exports = 2;\n');
    if (initialized) {
      assert.equal(git('status', '--porcelain'), 'M value.cjs');
      if (occupied) assert.equal(fs.readFileSync(occupied, 'utf8'), 'owned by another task');
      else assert.equal(git('rev-parse', branch ?? 'petpilot'), git('rev-parse', 'HEAD'));
    }
  }
});

test('an isolated task pins the selected commit even when the main branch advances during setup', async () => {
  const { task, git } = await fixture(pass, {
    auto: false,
    beforeSetup: (run) => {
      run(
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.org',
        'commit',
        '--allow-empty',
        '-qm',
        'Later'
      );
    }
  });
  assert.equal(task.status, 'review', task.error);
  assert.equal(task.baseCommit, git('rev-parse', 'HEAD~1'));
  assert.equal(git('rev-parse', task.branchName), task.baseCommit);
});

test('automatic and reopened manual checks stay in the Git-reported project subdirectory', async () => {
  const { task, open, git } = await fixture(pass, { subdir: '项目 甲/测试目录' });
  assert.equal(task.worktreeSubdir, '项目 甲/测试目录/');
  assert.equal(task.testPassed, true, task.error || task.lastTestOutput);
  const board = open();
  const result = await board.runManualTestAndHeal(task.id);
  assert.equal(result.testPassed, true, result.error);
  const restored = board.getState().tasks[0];
  restored.worktreeSubdir = '../';
  assert.equal((await board.runManualTestAndHeal(task.id)).ok, false);
  assert.equal(git('status', '--porcelain'), '');
});

test('explicit shared workspace mode remains available without Git', async () => {
  const workspaceDir = fs.mkdtempSync(path.join(scratch, 'shared-'));
  const dataDir = fs.mkdtempSync(path.join(scratch, 'data-'));
  const done = Promise.withResolvers();
  let calls = 0;
  const board = new ParallelTaskBoardManager({
    dataDir,
    store: { getSettings: () => ({ workspaceDir, ai: {} }) },
    modelRouter: {
      async streamChatWithTools() {
        calls++;
        return { content: 'Done.', toolCalls: [] };
      }
    },
    pluginManager: { getDynamicToolSpecs: () => [] },
    onUpdate({ tasks: [task] }) {
      if (task && !['queued', 'running', 'testing'].includes(task.status)) done.resolve(task);
    }
  });
  await board.dispatchTasks([
    { title: '原目录检查', prompt: '查看文件', useWorktree: false, autoTestHeal: false }
  ]);
  const task = await done.promise;
  assert.equal(task.status, 'review', task.error);
  assert.equal(calls, 1);
  assert.equal(task.worktreePath, undefined);
});

function assertUnverified({ task, calls }, status, code) {
  assert.notEqual(task.testPassed, true, task.stepText);
  assert.doesNotMatch(task.stepText, /已完成|全部通过/);
  assert.equal(task.lastCheck?.status, status, task.error || task.lastTestOutput);
  assert.equal(task.lastCheck.exitCode, code);
  assert.equal(task.testedTree, undefined);
  assert.equal(task.healAttempts, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(
    task.terminalLogs.map((log) => log.exitCode),
    [code]
  );
}

test('automatic verification rejects a zero exit with every test skipped', async () => {
  const run = await fixture(skip);
  assertUnverified(run, 'failed', 0);
  assert.equal(run.task.lastCheck.tests.skipped, 1);
  assert.equal(run.task.lastCheck.tests.passed, 0);
});

test('manual verification accepts a real pass with skips and retains the counts on restart', async () => {
  const { board, task, git, open, calls } = await fixture(pass + skip, { auto: false });
  const result = await board.runManualTestAndHeal(task.id);
  assert.equal(result.testPassed, true, result.error || task.lastTestOutput);
  assert.equal(task.lastCheck?.status, 'passed');
  assert.equal(task.lastCheck.tests.passed, 1);
  assert.equal(task.lastCheck.tests.skipped, 1);
  assert.equal(task.testedTree, git('rev-parse', 'HEAD^{tree}'));
  assert.doesNotMatch(task.stepText, /全部通过/);
  assert.equal(calls.length, 1);
  const restored = open().getState().tasks[0];
  assert.equal(restored.testPassed, true);
  assert.equal(restored.lastCheck.status, 'passed');
  assert.deepEqual(restored.lastCheck.tests, task.lastCheck.tests);
});

test('an explicit no-skips requirement applies to the same mixed suite', async () => {
  const run = await fixture(pass + skip, { prompt: '运行测试，不得跳过任何用例。' });
  assertUnverified(run, 'failed', 0);
  assert.equal(run.task.lastCheck.tests.passed, 1);
  assert.equal(run.task.lastCheck.tests.skipped, 1);
});

test('an automatic run with no command requests verification without starting repairs', async () => {
  const { task, calls } = await fixture(pass, { testCommand: '' });
  assert.equal(task.lastCheck?.status, 'missing');
  assert.notEqual(task.testPassed, true);
  assert.doesNotMatch(task.stepText, /已完成|全部通过/);
  assert.equal(task.terminalLogs.length, 0);
  assert.equal(calls.length, 1);
});

test('cancelling manual revalidation cannot reuse the earlier success or start a repair', async () => {
  const { board, task, calls } = await fixture(pass);
  assert.equal(task.testPassed, true);
  const rerun = board.runManualTestAndHeal(task.id);
  const pending = board.getState().tasks[0].lastCheck?.status;
  const passed = task.testPassed;
  board.cancelTask(task.id);
  const result = await rerun;
  assert.equal(pending, 'pending');
  assert.notEqual(passed, true);
  assert.notEqual(result.testPassed, true);
  assert.equal(task.status, 'cancelled');
  assert.equal(task.lastCheck?.status, 'stale');
  assert.equal(task.testedTree, undefined);
  assert.notEqual(task.testPassed, true);
  assert.equal(task.healAttempts, 0);
  assert.equal(calls.length, 1);
});

test('a cancelled Node test exits nonzero without starting an edit loop', async () => {
  const run = await fixture("test('cancelled', () => new Promise(() => {}));");
  assertUnverified(run, 'failed', 1);
  assert.equal(run.task.lastCheck.tests.cancelled, 1);
  assert.equal(run.task.lastCheck.tests.failed, 0);
});

test('a write during testing invalidates the passing run until a stable rerun', async () => {
  const run = await fixture(pass + "require('node:fs').writeFileSync('changed.txt', 'changed');");
  const { board, task } = run;
  assert.ok(task.diffs.some((file) => file.filePath === 'changed.txt'));
  assertUnverified(run, 'stale', 0);
  assert.equal(task.lastCheck.tests.passed, 1);
  const result = await board.runManualTestAndHeal(task.id);
  assert.equal(result.testPassed, true, result.error || task.stepText);
  assert.equal(task.lastCheck.status, 'passed');
  assert.ok(task.testedTree);
});

test('legacy success without structured evidence requires a fresh manual check', async () => {
  const { task, open, dataDir, calls } = await fixture(pass);
  assert.equal(task.testPassed, true, task.lastTestOutput);
  const legacy = { ...task, stepText: '已完成 ✓' };
  delete legacy.lastCheck;
  fs.writeFileSync(path.join(dataDir, 'parallel-tasks.json'), JSON.stringify([legacy]));
  const restored = open();
  const previous = restored.getState().tasks[0];
  assert.notEqual(previous.testPassed, true);
  assert.doesNotMatch(previous.stepText, /已完成|全部通过/);
  assert.equal(previous.lastCheck?.status, 'stale');
  assert.equal(previous.testedTree, undefined);
  const result = await restored.runManualTestAndHeal(task.id);
  assert.equal(result.testPassed, true, result.error || previous.stepText);
  assert.equal(previous.lastCheck.status, 'passed');
  assert.equal(previous.terminalLogs.length, 2);
  assert.equal(calls.length, 1);
});

test('genuine assertion failures still allow repair followed by fresh verification', async () => {
  const { task, calls, git } = await fixture(
    "test('expected value', () => assert.equal(require('./value.cjs'), 43));",
    { repair: true }
  );
  assert.equal(task.testPassed, true, task.lastTestOutput);
  assert.equal(task.healAttempts, 1);
  assert.deepEqual(
    task.terminalLogs.map((log) => log.exitCode),
    [1, 0]
  );
  assert.equal(task.lastCheck?.status, 'passed');
  assert.equal(task.lastCheck.tests.passed, 1);
  assert.equal(task.toolCalls[0].status, 'done');
  assert.match(calls[1], /exitCode=1/);
  assert.notEqual(task.testedTree, git('rev-parse', 'HEAD^{tree}'));
  assert.equal(git('status', '--porcelain'), '');
});
