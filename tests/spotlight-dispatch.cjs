// Run with electron tests/spotlight-dispatch.cjs. Uses the real preload/renderer,
// a private profile and a fake main process with no messaging or desktop drivers.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { buildSync } = require('esbuild');
const { app, BrowserWindow, ipcMain } = require('electron');

// Chromium keeps the profile open through Electron's exit event on Windows.
// Only the launcher creates and deletes a directory, after the worker has exited.
const fixtureName = process.env.PETPILOT_SPOTLIGHT_FIXTURE_NAME;
if (fixtureName === undefined) {
  const { spawnSync } = require('node:child_process');
  const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-spotlight-test-'));
  let status = 1;
  try {
    const worker = spawnSync(process.execPath, [__filename, '--user-data-dir=' + owned], {
      env: { ...process.env, PETPILOT_SPOTLIGHT_FIXTURE_NAME: path.basename(owned) },
      stdio: 'inherit',
      timeout: 45000,
      killSignal: 'SIGKILL'
    });
    if (worker.error) throw worker.error;
    status = worker.status ?? 1;
  } catch (error) {
    console.error('Spotlight fixture launch failed', error);
  } finally {
    try {
      fs.rmSync(owned, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    } catch (error) {
      console.error('Spotlight fixture profile cleanup failed', error);
      status = 1;
    }
  }
  app.exit(status);
  return;
}

assert.match(fixtureName, /^petpilot-spotlight-test-[a-zA-Z0-9]{6}$/);
const root = path.resolve(__dirname, '..');
const scratch = path.join(os.tmpdir(), fixtureName);
app.setPath('userData', scratch);
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const preload = path.join(scratch, 'preload.cjs');
buildSync({
  entryPoints: [path.join(root, 'src/preload/index.ts')],
  outfile: preload,
  bundle: true,
  format: 'cjs',
  platform: 'node',
  external: ['electron']
});
const renderer = path.join(root, 'src/renderer/spotlight');
buildSync({
  entryPoints: [path.join(renderer, 'spotlight.ts')],
  outfile: path.join(scratch, 'spotlight.js'),
  bundle: true,
  platform: 'browser'
});
fs.writeFileSync(
  path.join(scratch, 'index.html'),
  fs.readFileSync(path.join(renderer, 'index.html'), 'utf8').replace('spotlight.ts', 'spotlight.js')
);
fs.copyFileSync(path.join(renderer, 'spotlight.css'), path.join(scratch, 'spotlight.css'));

const copied = [];
ipcMain.handle('pilot:copy-text', (_e, text) => {
  copied.push(text);
});
const prompts = [];
const choices = [];
const stops = [];
const workbench = [];
let enqueue;
ipcMain.handle('pilot:spotlight-resize', () => true);
ipcMain.handle('pilot:spotlight-hide', () => true);
ipcMain.handle('pilot:spotlight-open-workbench', (_e, sessionId) => {
  workbench.push(sessionId);
  return true;
});
ipcMain.handle('pilot:send-prompt', (_e, input) => {
  prompts.push(input);
  return enqueue();
});
ipcMain.handle('pilot:resolve-contact-choice', (_e, input) => {
  choices.push(input);
  return enqueue();
});
ipcMain.handle('pilot:cancel-background-task', (_e, id) => {
  stops.push(id);
});

const sid = 'fixture';
const receipt = (executionId) => ({ ok: true, sessionId: sid, executionId });
const message = (executionId, runStatus, content, extra = {}) => ({
  role: 'assistant',
  executionId,
  runStatus,
  content,
  ...extra
});

async function check() {
  const win = new BrowserWindow({
    show: false,
    width: 660,
    height: 480,
    webPreferences: {
      preload,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });
  const wc = win.webContents;
  const send = (...args) => wc.send(...args);
  const js = (code) => wc.executeJavaScript(code);
  const session = (...messages) => send('pilot:session-updated', { id: sid, messages });
  const queue = (id, status, sessionId = sid) =>
    send('pilot:background-updated', [{ id, status, sessionId }]);
  const state = () =>
    js(
      "({status:document.getElementById('status-badge').textContent, body:document.getElementById('result-body').textContent, disabled:document.getElementById('run-btn').disabled, input:document.getElementById('cmd-input').value, actions:document.querySelectorAll('.pill-action').length, hide:document.getElementById('auto-hide-note').textContent})"
    );
  const waitFor = async (expected) => {
    for (let i = 0; i < 200; i++) {
      const current = await state();
      if (expected.test(current.status)) return current;
      await delay(15);
    }
    assert.fail('Expected ' + expected + ' found ' + JSON.stringify(await state()));
  };
  const submit = async (prompt) =>
    js(
      "document.getElementById('cmd-input').value=" +
        JSON.stringify(prompt) +
        ";document.getElementById('run-btn').click()"
    );
  const open = (sessionId) =>
    send('pilot:spotlight-open', { sessionId, modelLabel: 'local', isLocalModel: true });
  await win.loadFile(path.join(scratch, 'index.html'));

  open(sid);
  enqueue = () => {
    queue('a', 'queued');
    session(message('old', 'completed', '旧回复'));
    return receipt('a');
  };
  await submit('测试指令');
  const queued = await waitFor(/已排队/);
  assert.deepEqual(prompts, [{ sessionId: sid, prompt: '测试指令', mode: 'auto' }]);
  assert.equal(queued.disabled, true);
  assert.equal(queued.input, '');
  assert.equal(queued.body, '');
  send('pilot:background-updated', [{ id: 'a', status: 'queued', sessionId: sid, queueHeld: true }]);
  assert.equal((await waitFor(/已暂停.*管理队列/)).disabled, true);
  queue('a', 'queued');
  await waitFor(/已排队/);
  session(message('wrong', 'completed', '错误的执行单'));
  queue('a', 'cancelled', 'different');
  send('pilot:session-updated', { id: 'different', messages: [message('a', 'completed', '错误的会话')] });
  send('pilot:presence', { sessionId: sid, phase: 'completed', statusText: '误报已完成' });
  assert.equal((await state()).status, queued.status);
  assert.equal((await state()).body, '');
  console.log('PASS 1. Only the matching execution and session can affect a queued prompt');

  queue('a', 'running');
  session(message('a', 'running', '正在核对目标'), message('old', 'completed', '旧回复'));
  assert.equal((await waitFor(/正在执行/)).body, '正在核对目标');
  send('pilot:presence', {
    phase: 'approval_needed',
    statusText: '审批',
    sessionId: sid,
    pendingApproval: { sessionId: sid }
  });
  assert.equal((await waitFor(/审批.*工作台/)).disabled, true);
  open('another-session');
  await js(
    "document.getElementById('cmd-input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',metaKey:true}))"
  );
  await state();
  assert.deepEqual(workbench, [sid]);
  assert.equal(prompts.length, 1);
  const choice = {
    app: 'wechat',
    resolvedName: '测试候选',
    alias: '候选',
    pendingAction: 'send_text',
    text: '无实际发送'
  };
  session(
    message('a', 'partially_completed', '仍有一项待核对', {
      quickActions: [{ kind: 'contact_disambiguate', label: '选择候选', contactChoice: choice }]
    })
  );
  const partial = await waitFor(/部分完成/);
  assert.equal(partial.disabled, false);
  assert.equal(partial.actions, 1);
  assert.equal(partial.hide, '');
  console.log(
    'PASS 2. Approval, streaming, workspace navigation and partial delivery keep the right session'
  );

  enqueue = () => {
    queue('b', 'queued');
    return receipt('b');
  };
  await js("const pick = document.querySelector('.pill-action');pick.click();pick.click()");
  const waiting = await waitFor(/已排队/);
  assert.equal(waiting.body, '');
  assert.equal(waiting.disabled, true);
  assert.deepEqual(choices, [{ sessionId: sid, choice }]);
  session(message('a', 'completed', '旧任务成功'));
  assert.equal((await state()).status, waiting.status);
  session(message('b', 'needs_verification', '发送结果未知'));
  const unverified = await waitFor(/待核实/);
  assert.equal(unverified.body, '发送结果未知');
  assert.equal(unverified.hide, '');
  console.log('PASS 3. Contact resolution queues once and waits for actual delivery evidence');

  let release;
  enqueue = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  await submit('排队时停止');
  await waitFor(/正在提交/);
  await js("document.getElementById('stop-btn').click()");
  await waitFor(/正在请求停止/);
  release(receipt('c'));
  for (let i = 0; i < 100 && !stops.length; i++) await delay(10);
  assert.deepEqual(stops, ['c']);
  assert.equal((await state()).disabled, true);
  queue('c', 'cancelled');
  assert.equal((await waitFor(/已停止/)).disabled, false);
  session(message('c', 'completed', '迟到的回复'));
  assert.match((await state()).status, /已停止/);
  console.log('PASS 4. Stop before acknowledgement cancels by execution ID and waits for confirmation');

  open(undefined);
  enqueue = () => {
    queue('d', 'running');
    session(message('d', 'answered', '快速回答'));
    queue('d', 'completed');
    return receipt('d');
  };
  await submit('没有历史会话');
  const done = await waitFor(/已回答/);
  assert.equal(prompts.at(-1).sessionId, undefined);
  assert.equal(done.body, '快速回答');
  assert.equal(done.disabled, false);
  enqueue = () => ({ ok: false, error: '模拟队列拒绝' });
  await submit('保存未提交内容');
  const failed = await waitFor(/提交失败/);
  assert.equal(failed.input, '保存未提交内容');
  assert.equal(failed.body, '模拟队列拒绝');
  assert.equal(failed.disabled, false);
  console.log('PASS 5. Early completion survives IPC races and rejected submissions preserve user input');

  enqueue = () => receipt('e');
  await submit('断线重试');
  await waitFor(/已排队/);
  queue('e', 'running');
  session(message('e', 'failed', '正在重试', { failed: true, retryable: true }));
  queue('e', 'queued');
  assert.equal((await waitFor(/等待重试/)).disabled, true);
  queue('e', 'running');
  session(
    message('e', 'failed', '正在重试', { failed: true, retryable: true }),
    message('e', 'completed', '已核对结果')
  );
  assert.equal((await waitFor(/已完成/)).body, '已核对结果');
  await js("document.getElementById('copy-result-btn').click()");
  for (let i = 0; i < 100 && !copied.length; i++) await delay(10);
  assert.deepEqual(copied, ['已核对结果']);
  enqueue = () => receipt('f');
  await submit('缺失回执');
  await waitFor(/已排队/);
  queue('f', 'completed');
  const missing = await waitFor(/缺少结果/);
  assert.equal(missing.disabled, false);
  assert.equal(missing.hide, '');
  console.log(
    'PASS 6. Retries preserve a live turn and completion without an assistant receipt stays unverified'
  );
  const input = "document.getElementById('cmd-input')";
  const edit = (text) =>
    js(`${input}.value = ${JSON.stringify(text)}; ${input}.dispatchEvent(new Event('input'))`);
  const reopen = async (label) => {
    send('pilot:spotlight-open', { sessionId: 'different', modelLabel: label, isLocalModel: true });
    for (let i = 0; i < 100; i++) {
      if (
        await js("document.getElementById('model-pill').textContent.includes(" + JSON.stringify(label) + ')')
      )
        return;
      await delay(10);
    }
    assert.fail('Spotlight did not reopen');
  };
  enqueue = () => ({ ok: false, error: '请先激活' });
  await submit('保留我的第一条指令');
  await waitFor(/提交失败/);
  await js("document.getElementById('expand-btn').click()");
  await reopen('已激活');
  assert.equal((await state()).input, '保留我的第一条指令');
  assert.equal(workbench.at(-1), sid);
  await js(`${input}.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))`);
  await reopen('再次打开');
  assert.equal((await state()).input, '保留我的第一条指令');
  enqueue = () => ({ ok: true, sessionId: 'different', executionId: 'foreign' });
  await js("document.getElementById('run-btn').click()");
  await waitFor(/核对|未收到|不匹配/);
  assert.equal(prompts.at(-1).sessionId, sid);
  assert.equal((await state()).input, '保留我的第一条指令');
  enqueue = () => ({ ok: true, sessionId: sid, executionId: ' ' });
  await js("document.getElementById('run-btn').click()");
  await waitFor(/未收到/);
  assert.equal((await state()).input, '保留我的第一条指令');
  const previous = prompts.length;
  release = undefined;
  enqueue = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  await js("const run = document.getElementById('run-btn'); run.click(); run.click()");
  await waitFor(/正在提交/);
  await edit('新的输入');
  await edit('保留我的第一条指令');
  release(receipt('g'));
  await waitFor(/已排队/);
  assert.equal(prompts.length, previous + 1);
  assert.equal(prompts.at(-1).sessionId, sid);
  assert.equal((await state()).input, '保留我的第一条指令');
  session(
    message('g', 'answered', '回复', {
      quickActions: [{ label: '继续执行', prompt: '保留我的第一条指令' }]
    })
  );
  await waitFor(/已回答/);
  enqueue = () => receipt('h');
  await js("document.querySelector('.pill-action').click()");
  await waitFor(/已排队/);
  assert.equal(
    (await state()).input,
    '保留我的第一条指令',
    'A separate quick action must not clear a matching draft'
  );
  session(message('h', 'answered', '第二条回复'));
  await waitFor(/已回答/);
  await reopen('保持原目标');
  assert.equal((await state()).input, '保留我的第一条指令');
  console.log(
    'PASS Spotlight preserves a draft and its intended session through activation, reopen and ambiguous receipts'
  );
  await require('./chat-copy.cjs')(win, root, scratch, copied);
  await require('./activation-ui.cjs')(win, root, scratch, copied);
  await require('./pet-dispatch.cjs')(win, root, scratch);
  win.destroy();
}

const watchdog = setTimeout(() => {
  console.error('Spotlight test timed out');
  app.exit(1);
}, 30000);
app
  .whenReady()
  .then(check)
  .then(
    () => finish(0),
    (error) => {
      console.error(error);
      finish(1);
    }
  );
function finish(code) {
  clearTimeout(watchdog);
  for (const win of BrowserWindow.getAllWindows()) win.destroy();
  app.exit(code);
}
