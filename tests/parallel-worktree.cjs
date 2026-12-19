const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const { app, nativeImage } = require('electron');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-p2-test-'));
const root = path.resolve(__dirname, '..');
const bundle = path.join(scratch, 'p2-bundle.cjs');

buildSync({
  stdin: {
    contents: [
      "export { ParallelTaskBoardManager, parseUnifiedGitDiff } from './src/main/agent/parallelTaskBoard';",
      "export { RealtimeScreenCompanion } from './src/main/voice/realtimeCompanion';"
    ].join('\n'),
    resolveDir: root,
    loader: 'ts'
  },
  outfile: bundle,
  bundle: true,
  platform: 'node',
  external: ['electron'],
  logLevel: 'silent'
});

const { ParallelTaskBoardManager, parseUnifiedGitDiff, RealtimeScreenCompanion } = require(bundle);
app.setPath('userData', path.join(scratch, 'userdata'));
app.on('window-all-closed', () => {});
process.once('exit', () => {
  try { fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }); }
  catch (error) { console.warn('Fixture profile cleanup:', error.code); }
});

function initTempGitRepo() {
  const repoDir = fs.mkdtempSync(path.join(scratch, 'repo-'));
  execFileSync('git', ['init'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@petpilot.local'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'PetPilot Test'], { cwd: repoDir });

  // Create a 20-line file so edits at top and bottom produce 2 distinct diff hunks!
  const lines = [];
  for (let i = 1; i <= 20; i++) {
    lines.push(`const line${i} = ${i};`);
  }
  fs.writeFileSync(path.join(repoDir, 'math.js'), lines.join('\n') + '\n', 'utf-8');
  fs.writeFileSync(path.join(repoDir, '.gitignore'), 'node_modules/\n', 'utf-8');
  fs.mkdirSync(path.join(repoDir, 'node_modules/fake-pkg'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'node_modules/fake-pkg/index.js'), 'module.exports = 42;\n');

  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'chore: initial commit'], { cwd: repoDir });
  return repoDir;
}

async function runAll() {
  // 1. Verify multi-hunk unified diff parser
  const sampleDiff = [
    'diff --git a/demo.ts b/demo.ts',
    'index 1111111..2222222 100644',
    '--- a/demo.ts',
    '+++ b/demo.ts',
    '@@ -1,3 +1,4 @@',
    ' const a = 1;',
    '+const addedTop = true;',
    ' const b = 2;',
    ' const c = 3;',
    '@@ -18,3 +19,3 @@',
    ' const x = 18;',
    '-const y = 19;',
    '+const y = 190;',
    ' const z = 20;'
  ].join('\n');
  const parsed = parseUnifiedGitDiff(sampleDiff);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].hunks.length, 2);
  assert.equal(parsed[0].additions, 2);
  assert.equal(parsed[0].deletions, 1);
  console.log('PASS 1. parseUnifiedGitDiff parses multi-hunk patches with exact stats');

  // 2. Verify ParallelTaskBoardManager: Git Worktree + Auto Test Self-Heal + Selective Hunk Commit + Merge!
  const repoDir = initTempGitRepo();
  let callIdx = 0;

  const mockModelRouter = {
    isModelLikelyMultimodal: () => false,
    streamChatWithTools: async (_cfg, messages, _tools, onDelta) => {
      callIdx++;
      const lastMsg = String(messages[messages.length - 1]?.content || '');

      // Step A: Initial edit introduces two hunks in math.js + a bug in sum.js so test fails first!
      if (callIdx === 1) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'tc_1',
              name: 'edit_file',
              argumentsJson: JSON.stringify({
                path: 'math.js',
                target: 'const line1 = 1;',
                replacement: 'const line1 = 100;'
              })
            },
            {
              id: 'tc_2',
              name: 'edit_file',
              argumentsJson: JSON.stringify({
                path: 'math.js',
                target: 'const line20 = 20;',
                replacement: 'const line20 = 200;'
              })
            },
            {
              id: 'tc_3',
              name: 'write_file',
              argumentsJson: JSON.stringify({
                path: 'sum.js',
                content: 'module.exports = (a, b) => a - b;\n' // deliberate bug!
              })
            }
          ],
          usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 }
        };
      }
      if (callIdx === 2) {
        onDelta('初版代码已写入，等待单测验证。');
        return {
          content: '初版代码已写入，等待单测验证。',
          toolCalls: [],
          usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 }
        };
      }
      // Step B: Self-heal round triggered after test failure!
      if (callIdx === 3) {
        assert.match(lastMsg, /exitCode=1/);
        return {
          content: '',
          toolCalls: [
            {
              id: 'tc_heal_1',
              name: 'write_file',
              argumentsJson: JSON.stringify({
                path: 'sum.js',
                content: 'module.exports = (a, b) => a + b;\n' // fixed!
              })
            }
          ],
          usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 }
        };
      }
      onDelta('已通过 AI 自愈修复 sum.js 加法逻辑。');
      return {
        content: '已通过 AI 自愈修复 sum.js 加法逻辑。',
        toolCalls: [],
        usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 }
      };
    }
  };

  const mockStore = {
    getWorkflowFile: () => path.join(scratch, 'board-data', 'workflows.json'),
    getSettings: () => ({
      workspaceDir: repoDir,
      ai: {
        provider: 'openai',
        baseUrl: 'http://127.0.0.1:1/v1',
        apiKey: 'test',
        mainModel: 'deepseek-v4.1-flash-1017',
        coderModel: 'deepseek-v4.1-flash-1017',
        visionModel: 'gui-plus',
        systemPrompt: '',
        requireApprovalForSensitive: false,
        shakeToTakeover: false
      },
      pet: { ghostMode: false },
      mcpServers: []
    }),
    createFileSnapshot: () => 'snap_1'
  };

  const board = new ParallelTaskBoardManager({
    dataDir: path.join(scratch, 'board-data'),
    store: mockStore,
    modelRouter: mockModelRouter,
    osDriver: {},
    somAnnotator: {},
    browserEngine: {},
    pluginManager: { getDynamicToolSpecs: () => [], isDynamicPluginTool: () => false },
    knowledgeBase: {},
    getPetWindow: () => null,
    getWorkbenchWindow: () => null,
    onUpdate: () => {}
  });

  await board.dispatchTasks([
    {
      title: '修改 math 并新增 sum 模块',
      role: '测试专员',
      prompt: '更新 math.js 首尾常量并创建 sum.js',
      useWorktree: true,
      autoTestHeal: true,
      testCommand: `node -e "const sum = require('./sum.js'); const dep = require('fake-pkg'); if (sum(2, 3) !== 5 || dep !== 42) process.exit(1);"`
    }
  ]);

  // Wait for async task + self-heal loop to reach 'review'
  for (let i = 0; i < 60; i++) {
    const t = board.getState().tasks[0];
    if (t && (t.status === 'review' || t.status === 'failed')) break;
    await wait(100);
  }

  const task = board.getState().tasks[0];
  assert.equal(task.status, 'review', `Expected review status, got ${task.status}: ${task.error}`);
  assert.equal(
    task.testPassed,
    true,
    `Self-heal should pass test on retry. Output: ${task.lastTestOutput} | tools: ${JSON.stringify(task.toolCalls.map((t) => [t.name, t.status, t.result]))}`
  );
  assert.equal(task.healAttempts, 1, 'Should record exactly 1 self-heal attempt');
  assert.ok(task.worktreePath && fs.existsSync(task.worktreePath), 'Isolated worktree created');

  const mathDiff = task.diffs.find((d) => d.filePath === 'math.js');
  const sumDiff = task.diffs.find((d) => d.filePath === 'sum.js');
  assert.ok(mathDiff && mathDiff.hunks.length === 2, 'math.js should have 2 separate hunks');
  assert.ok(sumDiff && sumDiff.status === 'added', 'sum.js should appear as added untracked file');
  console.log('PASS 2. ParallelTaskBoardManager runs isolated Git Worktree + node_modules symlink + Edit->Test->Self-Heal');

  // 3. Commit ONLY hunk_0 of math.js + sum.js (leaving math.js::hunk_1 unstaged!)
  const partialCommit = await board.commitSelectedHunks({
    taskId: task.id,
    selectedHunkIds: ['math.js::hunk_0', 'sum.js::hunk_0'],
    commitMessage: 'feat: commit hunk 0 and sum.js only'
  });
  assert.equal(partialCommit.ok, true, partialCommit.error);

  const committedMath = execFileSync('git', ['show', 'HEAD:math.js'], {
    cwd: task.worktreePath,
    encoding: 'utf-8'
  });
  assert.match(committedMath, /const line1 = 100;/);
  assert.match(committedMath, /const line20 = 20;/, 'Unselected hunk_1 must NOT be in HEAD commit');

  const afterPartial = board.getState().tasks[0];
  assert.equal(afterPartial.diffSource, 'working_tree');
  assert.equal(afterPartial.diffs.length, 1);
  assert.equal(afterPartial.diffs[0].filePath, 'math.js');
  assert.equal(afterPartial.diffs[0].hunks.length, 1);
  const unsafePush = await board.pushBranchAndCreatePr({ taskId: task.id });
  assert.equal(unsafePush.ok, false, 'A partial commit must not create a PR by staging the remaining Hunk.');
  assert.match(unsafePush.error, /未审阅|通过测试的文件版本不同/);
  assert.match(fs.readFileSync(path.join(task.worktreePath, 'math.js'), 'utf8'), /const line20 = 200;/);

  console.log('PASS 3. Selective Hunk staging (git apply --cached) commits chosen hunk and preserves remaining hunk');

  // Commit remaining hunk and merge into main repoDir!
  const secondCommit = await board.commitSelectedHunks({
    taskId: task.id,
    selectedHunkIds: [afterPartial.diffs[0].hunks[0].id],
    commitMessage: 'feat: commit remaining hunk'
  });
  assert.equal(secondCommit.ok, true);

  const mergeRes = await board.mergeTaskToWorkspace(task.id);
  assert.equal(mergeRes.ok, true, mergeRes.error);
  const mergedMainMath = fs.readFileSync(path.join(repoDir, 'math.js'), 'utf-8');
  assert.match(mergedMainMath, /const line1 = 100;/);
  assert.match(mergedMainMath, /const line20 = 200;/);
  assert.ok(fs.existsSync(path.join(repoDir, 'sum.js')));
  await board.deleteTask(task.id, true);
  console.log('PASS 4. Branch merge cleanly lands changes into main workspace and cleans up worktree');

  const concurrentRepo = initTempGitRepo();
  let startAccepting;
  const gate = new Promise((resolve) => { startAccepting = resolve; });
  let active = 0;
  let peak = 0;
  const concurrentBoard = new ParallelTaskBoardManager({
    dataDir: path.join(scratch, 'parallel-slot-test'),
    store: { getSettings: () => ({ ...mockStore.getSettings(), workspaceDir: concurrentRepo }) },
    modelRouter: { streamChatWithTools: async () => {
      active++;
      peak = Math.max(peak, active);
      await gate;
      active--;
      return { content: 'Fixture task done.', toolCalls: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } };
    } },
    osDriver: {}, somAnnotator: {}, browserEngine: {},
    pluginManager: { getDynamicToolSpecs: () => [], isDynamicPluginTool: () => false },
    knowledgeBase: {}, getPetWindow: () => null, getWorkbenchWindow: () => null, onUpdate: () => {}
  });
  try {
    await concurrentBoard.dispatchTasks(Array.from({ length: 5 }, (_, i) => ({
      title: 'Concurrent fixture ' + i, prompt: 'Inspect isolated worktree.', useWorktree: true, autoTestHeal: false
    })));
    for (let attempts = 0; active !== 4 && attempts < 60; attempts++) await wait(100);
    assert.equal(peak, 4);
    assert.equal(concurrentBoard.getState().tasks.filter((item) => item.status === 'queued').length, 1);
    const worktrees = concurrentBoard.getState().tasks.flatMap((item) => item.worktreePath ? [item.worktreePath] : []);
    assert.equal(new Set(worktrees).size, 4);
    startAccepting();
    for (let attempts = 0; concurrentBoard.getState().tasks.some((item) =>
      ['queued', 'running', 'testing'].includes(item.status)) && attempts < 60; attempts++) await wait(100);
    assert.equal(concurrentBoard.getState().tasks.filter((item) => item.status === 'review').length, 5);
    console.log('PASS 6. Four isolated Worktrees run together and release the fifth queued task');
  } finally {
    startAccepting();
    for (const item of concurrentBoard.getState().tasks) await concurrentBoard.deleteTask(item.id, true);
  }

  // 4. Verify RealtimeScreenCompanion: live screen OCR co-reading + mid-stream barge-in interruption!
  let resolveSlowStream;
  const mockRtRouter = {
    isModelLikelyMultimodal: () => false,
    streamChatWithTools: async (_cfg, messages, _tools, onDelta, signal) => {
      const userContent = String(messages[messages.length - 1]?.content || '');
      assert.match(userContent, /VS Code/);
      assert.match(userContent, /TypeError: cannot read x/);
      onDelta('我看到你当前打开了 VS Code，报错原因是变量未初始化。');
      await new Promise((resolve) => {
        resolveSlowStream = resolve;
        signal?.addEventListener('abort', resolve, { once: true });
      });
      return {
        content: '我看到你当前打开了 VS Code，报错原因是变量未初始化。',
        toolCalls: [],
        usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 }
      };
    }
  };

  const tinyPng = nativeImage
    .createFromBuffer(
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64'
      )
    )
    .toDataURL();

  const companion = new RealtimeScreenCompanion({
    store: mockStore,
    osDriver: {
      observeDesktopContext: async () => ({
        trusted: true,
        isSelf: false,
        appName: 'VS Code',
        windowTitle: 'index.ts — pet-pilot',
        selectedText: 'TypeError: cannot read x'
      }),
      captureScreenClean: async () => ({
        dataUrl: tinyPng,
        base64Jpeg: '',
        displayId: 1,
        displayBounds: { x: 0, y: 0, width: 1440, height: 900 },
        thumbnailWidth: 1440,
        thumbnailHeight: 900,
        ocrBlocks: [{ text: 'line 42: TypeError: cannot read x', confidence: 0.98, x: 10, y: 10, w: 100, h: 20 }]
      })
    },
    voiceEngine: {
      transcribeWavBase64: async () => ({ ok: true, text: '帮我看下屏幕上的报错', engine: 'native' })
    },
    modelRouter: mockRtRouter,
    getWindowsToEvade: () => [],
    onUpdate: () => {},
    onPetSpeak: () => {}
  });

  await companion.startSession({ ttsEnabled: false, coReadScreen: true });
  const turnPromise = companion.handleUtteranceWav('ZmFrZV93YXZfYmFzZTY0');
  await wait(80);
  assert.equal(companion.getState().phase, 'speaking' === companion.getState().phase ? 'speaking' : 'thinking');

  // Trigger voice barge-in while stream is still open!
  const afterInterrupt = companion.interrupt(true);
  resolveSlowStream?.();
  await turnPromise.catch(() => {});

  assert.equal(afterInterrupt.bargeInCount, 1);
  assert.equal(afterInterrupt.phase, 'listening');
  assert.equal(afterInterrupt.turns.at(-1)?.interrupted, true);
  companion.stopSession();
  console.log('PASS 5. RealtimeScreenCompanion injects live window/OCR context and handles instant voice barge-in');
}

app.whenReady().then(async () => {
  try {
    await runAll();
    app.exit(0);
  } catch (err) {
    console.error(err);
    app.exit(1);
  }
});
