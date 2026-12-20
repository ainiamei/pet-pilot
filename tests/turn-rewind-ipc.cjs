// Exercise the production rewind IPC and its Git operations without launching Electron.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { buildSync } = require('esbuild');

const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-rewind-ipc-')));
const saved = Object.entries(process.env).filter(([key]) => /^(GIT_|XDG_CONFIG_HOME$)/i.test(key));
for (const [key] of saved) delete process.env[key];
const isolated = {
  GIT_CONFIG_GLOBAL: path.join(scratch, 'empty.gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_CEILING_DIRECTORIES: scratch,
  XDG_CONFIG_HOME: scratch
};
Object.assign(process.env, isolated);
after(() => {
  for (const key of Object.keys(isolated)) delete process.env[key];
  Object.assign(process.env, Object.fromEntries(saved));
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
});

const electron = path.join(scratch, 'electron.js');
const bundle = path.join(scratch, 'rewind.cjs');
fs.writeFileSync(electron, 'export const ipcMain = {}, dialog = {}, BrowserWindow = {};');
buildSync({
  stdin: {
    contents:
      "export { registerTurnRewindIpc } from './src/main/ipc/turnRewindIpc'; export { ipcMain } from 'electron';",
    resolveDir: path.resolve(__dirname, '..'),
    loader: 'ts'
  },
  alias: { electron },
  outfile: bundle,
  platform: 'node',
  bundle: true
});
const { registerTurnRewindIpc, ipcMain } = require(bundle);

const name = '项目 记录.txt';
const label = '任务一';
const before = '本轮开始前\n';
const afterTurn = '本轮之后\n';
const staged = '独立暂存版本\n';

async function fixture({ subdir = false, nestedCwd = false } = {}) {
  const dir = fs.mkdtempSync(path.join(scratch, 'case-'));
  const repo = path.join(dir, 'repo');
  const workspaceDir = subdir ? path.join(repo, 'child') : repo;
  fs.mkdirSync(workspaceDir, { recursive: true });
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: repo,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  const write = (text) => fs.writeFileSync(path.join(repo, name), text);
  const read = (file) => fs.readFileSync(path.join(repo, file), 'utf8');
  git('init', '-q', '--template=');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'core.autocrlf', 'false');
  write('基线\n');
  git('add', '--', name);
  git('commit', '-qm', 'base');
  write(staged);
  git('add', '--', name);
  write(before);
  fs.writeFileSync(path.join(repo, '原有草稿.txt'), '原有');
  const state = {
    session: { id: 's', workspaceDir, messages: [], updatedAt: 1 },
    confirmations: [],
    events: [],
    writes: [],
    busy: false,
    answer: () => false
  };
  if (nestedCwd) {
    state.session.currentCwd = path.join(repo, 'child');
    fs.mkdirSync(state.session.currentCwd);
    git('config', 'diff.relative', 'true');
  }
  const event = {};
  const handlers = new Map();
  ipcMain.handle = (channel, handler) => handlers.set(channel, handler);
  registerTurnRewindIpc({
    storageDir: path.join(dir, 'checkpoints'),
    store: {
      getSession: (id) => (id === state.session.id ? state.session : undefined),
      getSettings: () => ({ workspaceDir: dir }),
      upsertSession: (session, durable) => {
        state.session = session;
        state.writes.push({ id: session.id, durable });
      }
    },
    canManageSessions: (sender) => sender === event,
    ownsSession: (id) => id === state.session.id && state.busy,
    broadcastToAll: (channel, payload) => state.events.push([channel, structuredClone(payload)]),
    confirm: async (options) => {
      state.confirmations.push(options);
      return state.answer();
    }
  });
  const invoke = async (method, body = {}, sender = event) => {
    const handler = handlers.get('pilot:turn-' + method);
    assert.ok(handler, method);
    return handler(sender, { sessionId: 's', ...body });
  };
  const record = () => invoke('checkpoint-record', { label });
  const checkpoints = () => invoke('checkpoints-list');
  const rewind = (mode = 'both', messageId = 'a') => invoke('rewind', { messageId, mode });
  const checkpoint = await record();
  assert.equal(checkpoint.messageCount, 0);
  assert.equal(checkpoint.label, label);
  if (!subdir) assert.ok(checkpoint.gitSha);
  const append = (suffix) =>
    state.session.messages.push(
      { id: 'u' + suffix, role: 'user', content: label },
      { id: 'a' + suffix, role: 'assistant', content: '已处理', runStatus: 'completed' }
    );
  append('');
  write(afterTurn);
  fs.writeFileSync(path.join(repo, 'user-notes.txt'), '新增');
  const checkFiles = (text = afterTurn, index = staged) => {
    assert.equal(read(name), text);
    assert.equal(read('原有草稿.txt'), '原有');
    assert.equal(read('user-notes.txt'), '新增');
    assert.equal(git('show', ':' + name), index);
    assert.equal(git('show', 'HEAD:' + name), '基线\n');
  };
  return { state, invoke, rewind, record, checkpoints, append, checkFiles, git, write, dir };
}

function blocked(result, expected) {
  assert.equal(result.ok, false);
  assert.match(result.error, expected);
}

test('rejects untrusted senders, arbitrary directories, stale sessions and legacy turn indices', async () => {
  const { state, invoke, checkFiles } = await fixture();
  const request = { messageId: 'a', mode: 'both' };
  await assert.rejects(invoke('rewind', request, {}), /工作台/);
  await assert.rejects(invoke('rewind', { ...request, cwd: state.session.workspaceDir }), /工作台/);
  await assert.rejects(invoke('rewind', { ...request, sessionId: 'missing' }), /失效/);
  await assert.rejects(invoke('rewind', { ...request, turnIndex: 1 }), /回溯范围/);
  await assert.rejects(invoke('rewind', { ...request, mode: 'all' }), /回溯范围/);
  assert.equal(state.confirmations.length, 0);
  checkFiles();
});

test('an unmatched assistant reply cannot fall back to the latest checkpoint even with the same prompt', async () => {
  const { state, rewind, append, checkFiles } = await fixture();
  append('2');
  blocked(await rewind('both', 'a2'), /检查点/);
  blocked(await rewind('both', 'u'), /轮次/);
  state.session.messages[0].content = '另一任务';
  blocked(await rewind(), /检查点/);
  assert.equal(state.confirmations.length, 0);
  assert.equal(state.session.messages.length, 4);
  checkFiles();
});

test('repeated identical prompts use the selected assistant turn and retain the earlier conversation', async () => {
  const { state, record, append, rewind, checkFiles, checkpoints, write } = await fixture();
  const first = structuredClone(state.session.messages);
  await record();
  append('2');
  write('第二轮的更改\n');
  state.answer = () => true;
  const result = await rewind('both', 'a2');
  assert.equal(result.ok, true, result.error);
  checkFiles(afterTurn);
  assert.deepEqual(state.session.messages, first);
  assert.deepEqual(
    (await checkpoints()).map((item) => item.messageCount),
    [0]
  );
});

test('cancel is the default and leaves Git, the conversation and the original checkpoint untouched', async () => {
  const { state, rewind, checkpoints, checkFiles } = await fixture();
  const original = structuredClone(state.session);
  const list = await checkpoints();
  blocked(await rewind(), /取消/);
  assert.equal(state.confirmations.length, 1);
  const dialog = state.confirmations[0];
  assert.equal(dialog.defaultId, dialog.cancelId);
  assert.equal(dialog.buttons[dialog.cancelId], '取消');
  for (const text of [label, name, '暂存区', '未跟踪', '2 条消息'])
    assert.ok(dialog.detail.includes(text), text);
  assert.deepEqual(state.session, original);
  assert.deepEqual(await checkpoints(), list);
  assert.deepEqual(state.writes, []);
  assert.deepEqual(state.events, []);
  checkFiles();
});

test('a replaced workspace cannot reuse the previous workspace checkpoint', async () => {
  const { state, rewind, dir, checkFiles } = await fixture();
  state.session.workspaceDir = fs.mkdtempSync(path.join(dir, 'other-'));
  blocked(await rewind(), /工作区/);
  assert.equal(state.confirmations.length, 0);
  checkFiles();
});

test('a session restricted to a subdirectory cannot snapshot or restore files in its parent repository', async () => {
  const { state, rewind, checkFiles, git, checkpoints } = await fixture({ subdir: true });
  assert.equal((await checkpoints())[0].gitSha, undefined);
  assert.equal(git('for-each-ref', '--format=%(refname)', 'refs/petpilot/checkpoints/'), '');
  state.answer = () => true;
  blocked(await rewind(), /没有.*Git.*快照/);
  assert.equal(state.confirmations.length, 0);
  checkFiles();
  assert.equal(state.session.messages.length, 2);
  const chat = await rewind('chat_only');
  assert.equal(chat.ok, true, chat.error);
  assert.deepEqual(state.session.messages, []);
  checkFiles();
});

test('a nested working directory and diff.relative cannot hide changed files within the workspace', async () => {
  const { state, rewind, checkFiles, write } = await fixture({ nestedCwd: true });
  const manual = '确认期间在仓库根目录修改\n';
  state.answer = () => {
    write(manual);
    return true;
  };
  blocked(await rewind(), /变化/);
  assert.equal(state.confirmations.length, 1);
  assert.ok(state.confirmations[0].detail.includes(name));
  assert.equal(state.session.messages.length, 2);
  checkFiles(manual);
});

test('another pending rewind, a new checkpoint or a job starting during confirmation cannot race this turn', async () => {
  const { state, record, rewind, checkFiles } = await fixture();
  const pending = Promise.withResolvers();
  state.answer = () => pending.promise;
  const first = rewind();
  assert.equal(state.confirmations.length, 1);
  blocked(await rewind(), /确认/);
  await assert.rejects(record(), /执行中/);
  state.busy = true;
  pending.resolve(true);
  blocked(await first, /变化/);
  assert.equal(state.confirmations.length, 1);
  assert.equal(state.session.messages.length, 2);
  checkFiles();
});

test('the same message ID and Git status cannot mask changed reply text or tracked file bytes during confirmation', async () => {
  const { state, rewind, checkpoints, checkFiles, write } = await fixture();
  state.answer = () => {
    state.session.messages[1].content = '新的回复';
    return true;
  };
  blocked(await rewind(), /变化/);
  checkFiles();
  const newer = '手动修改\n';
  state.answer = () => {
    write(newer);
    return true;
  };
  blocked(await rewind(), /变化/);
  assert.equal(state.confirmations.length, 2);
  assert.equal(state.session.messages[1].content, '新的回复');
  assert.deepEqual(state.writes, []);
  assert.deepEqual(state.events, []);
  assert.equal((await checkpoints()).length, 1);
  checkFiles(newer);
});

test('an index-only change during confirmation invalidates the preview even with identical worktree bytes', async () => {
  const { state, rewind, git, write, checkFiles } = await fixture();
  const newIndex = '重新暂存的内容\n';
  state.answer = () => {
    write(newIndex);
    git('add', '--', name);
    write(afterTurn);
    return true;
  };
  blocked(await rewind(), /变化/);
  checkFiles(afterTurn, newIndex);
  assert.equal(state.session.messages.length, 2);
  assert.deepEqual(state.events, []);
});

test('both restores the exact worktree version, leaves the index and untracked files intact, and backs up the displaced bytes', async () => {
  const { state, rewind, checkpoints, checkFiles, git, append } = await fixture();
  append('2');
  Object.assign(state.session, {
    checkpoint: { assistantMessageId: 'a2' },
    rollingSummary: '后续任务',
    compactedThroughMessageId: 'a2',
    plan: [{ title: '下一步' }]
  });
  state.answer = () => true;
  const result = await rewind();
  assert.equal(result.ok, true, result.error);
  checkFiles(before);
  const backup = result.summary.match(/cp_[a-zA-Z0-9_-]+/)?.[0];
  assert.ok(backup, result.summary);
  assert.equal(git('show', 'refs/petpilot/checkpoints/' + backup + ':' + name), afterTurn);
  assert.deepEqual(state.session.messages, []);
  for (const key of ['checkpoint', 'rollingSummary', 'compactedThroughMessageId', 'plan'])
    assert.equal(state.session[key], undefined);
  assert.deepEqual(await checkpoints(), []);
  assert.deepEqual(state.writes, [{ id: 's', durable: true }]);
  assert.deepEqual(state.events, [['pilot:session-updated', state.session]]);
});

test('code-only retains the turn for later chat-only removal without disturbing a subsequent edit', async () => {
  const { state, rewind, write, checkFiles, checkpoints } = await fixture();
  state.answer = () => true;
  const original = structuredClone(state.session);
  const code = await rewind('code_only');
  assert.equal(code.ok, true, code.error);
  checkFiles(before);
  assert.deepEqual(state.session, original);
  assert.equal((await checkpoints()).length, 1);
  const newer = '回溯后又修改了工作区\n';
  write(newer);
  const chat = await rewind('chat_only');
  assert.equal(chat.ok, true, chat.error);
  checkFiles(newer);
  assert.deepEqual(state.session.messages, []);
  assert.deepEqual(await checkpoints(), []);
  assert.equal(state.confirmations.length, 2);
  assert.doesNotMatch(state.confirmations[1].detail, /仓库|跟踪文件/);
});
