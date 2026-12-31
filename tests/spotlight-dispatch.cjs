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
    const userData = path.join(owned, 'renderer');
    fs.mkdirSync(userData);
    const worker = spawnSync(process.execPath, [__filename, '--user-data-dir=' + userData], {
      env: { ...process.env, PETPILOT_SPOTLIGHT_FIXTURE_NAME: path.basename(owned) },
      stdio: 'inherit',
      // Windows CI can exceed two minutes across the whole renderer run.
      // The 30-second watchdog still applies to every individual suite.
      timeout: process.platform === 'win32' ? 240000 : 120000,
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
const profile = path.join(os.tmpdir(), fixtureName);
const scratch = path.join(profile, 'renderer');
fs.copyFileSync(path.join(root, 'src/renderer/public/intovo.png'), path.join(profile, 'intovo.png'));

const identity = path.join(profile, 'identity.cjs');
buildSync({
  entryPoints: [path.join(root, 'src/main/system/productIdentity.ts')],
  bundle: true,
  platform: 'node',
  outfile: identity
});
const { configureProductIdentity } = require(identity);
const paths = new Map();
configureProductIdentity({
  commandLine: { getSwitchValue: () => '' },
  getPath: (key) => {
    assert.equal(key, 'appData');
    return profile;
  },
  setName: (name) => assert.equal(name, 'Intovo'),
  setPath: (key, dir) => paths.set(key, dir)
});
for (const key of ['userData', 'sessionData']) assert.equal(paths.get(key), path.join(profile, 'PetPilot'));
configureProductIdentity(app);
assert.equal(app.getName(), 'Intovo');
for (const key of ['userData', 'sessionData']) {
  assert.equal(fs.realpathSync(app.getPath(key)), fs.realpathSync(scratch));
}
console.log('PASS Intovo retains the legacy data path and honors isolated Electron profiles');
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
const lookups = [];
let lookup = () => ({ ok: false, notFound: true });
let enqueue;
ipcMain.handle('pilot:spotlight-resize', () => true);
ipcMain.handle('pilot:spotlight-hide', () => true);
ipcMain.handle('pilot:spotlight-open-workbench', (_e, sessionId) => {
  workbench.push(sessionId);
  return true;
});
ipcMain.handle('pilot:send-prompt', async (_e, input) => {
  prompts.push(input);
  const result = await enqueue(input);
  return result?.ok ? { requestId: input.requestId, ...result } : result;
});
ipcMain.handle('pilot:prompt-receipt', (_e, input) => {
  lookups.push(input);
  return lookup(input);
});
ipcMain.handle('pilot:resolve-contact-choice', (_e, input) => {
  choices.push(input);
  return enqueue();
});
const stopTargets = [];
ipcMain.handle('pilot:cancel-background-task', (_e, id, target) => {
  stopTargets.push(target);
  if (target?.queueVersion === 'obsolete') return false;
  stops.push(id);
  return true;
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
  assert.equal(win.webContents.getTitle(), 'Intovo Spotlight');
  assert.equal(await js("document.querySelector('.brand-dot').naturalWidth"), 80);

  open(sid);
  enqueue = () => {
    queue('a', 'queued');
    session(message('old', 'completed', '旧回复'));
    return receipt('a');
  };
  await submit('测试指令');
  const queued = await waitFor(/已排队/);
  const requestId = prompts[0].requestId;
  assert.match(requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.deepEqual(prompts, [{ sessionId: sid, prompt: '测试指令', mode: 'auto', requestId }]);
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
  ipcMain.handle('pilot:background-tasks', () => [
    { id: 'c', status: 'queued', sessionId: sid, queueVersion: 'queued-c' }
  ]);
  release(receipt('c'));
  for (let i = 0; i < 100 && !stops.length; i++) await delay(10);
  assert.deepEqual(stops, ['c']);
  ipcMain.removeHandler('pilot:background-tasks');
  assert.deepEqual(stopTargets, [{ sessionId: sid, queueVersion: 'queued-c' }]);
  assert.equal((await state()).disabled, true);
  queue('c', 'cancelled');
  assert.equal((await waitFor(/已停止/)).disabled, false);
  session(message('c', 'completed', '迟到的回复'));
  assert.match((await state()).status, /已停止/);
  console.log('PASS 4. Stop before acknowledgement cancels by execution ID and waits for confirmation');

  enqueue = () => {
    send('pilot:background-updated', [
      { id: 'stale-stop', sessionId: sid, status: 'running', queueVersion: 'obsolete' }
    ]);
    return receipt('stale-stop');
  };
  await submit('上次执行已过期');
  await waitFor(/正在执行/);
  await js("document.getElementById('stop-btn').click()");
  await waitFor(/状态已变化/);
  assert.equal(await js("document.getElementById('stop-btn').disabled"), false);
  assert.deepEqual(stopTargets.at(-1), { sessionId: sid, queueVersion: 'obsolete' });
  session(message('stale-stop', 'answered', '保留新一轮的结果'));
  await waitFor(/已回答/);
  assert.deepEqual(stops, ['c']);
  console.log('PASS Spotlight refuses stale stop requests and keeps the next answer usable');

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
  const selected = () => js('document.getSelection().toString()');
  const selectStreamingResult = async (id) => {
    enqueue = () => receipt(id);
    await submit(id);
    assert.equal((await waitFor(/已排队/)).body, '');
    assert.equal(await selected(), '');
    session(message(id, 'running', '这段文字可复制'));
    assert.equal((await waitFor(/正在执行/)).body, '这段文字可复制');
    await js(`{
      const text = document.getElementById('result-body').firstChild;
      document.getSelection().setBaseAndExtent(text, text.length, text, 2);
    }`);
    assert.equal(await selected(), '文字可复制');
  };
  await selectStreamingResult('stream');
  session(message('stream', 'running', '这段文字可复制，仍在输出'));
  assert.equal((await state()).body, '这段文字可复制，仍在输出');
  assert.equal(await selected(), '文字可复制');
  const final = '这段文字可复制，仍在输出。已结束。';
  session(message('stream', 'answered', final));
  const answer = await waitFor(/已回答/);
  assert.equal(answer.body, final);
  assert.doesNotMatch(answer.hide, /自动收起/);
  assert.equal(await selected(), '文字可复制');
  await js("document.getElementById('copy-result-btn').click()");
  for (let i = 0; i < 100 && copied.at(-1) !== final; i++) await delay(10);
  assert.equal(copied.at(-1), final);
  await selectStreamingResult('stop-selection');
  queue('stop-selection', 'cancelled');
  await waitFor(/已停止/);
  assert.equal(await selected(), '文字可复制');
  await selectStreamingResult('failed-selection');
  session(message('failed-selection', 'running', '重试中'));
  assert.match((await state()).hide, /取消选中/);
  session(message('failed-selection', 'running', '这段文字可复制'));
  assert.equal((await state()).hide, '');
  session(message('failed-selection', 'failed', '请求失败'));
  assert.match((await waitFor(/执行中断/)).hide, /取消选中/);
  await js("document.getElementById('copy-result-btn').click()");
  for (let i = 0; i < 100 && copied.at(-1) !== '请求失败'; i++) await delay(10);
  assert.equal(copied.at(-1), '请求失败');
  assert.equal(await selected(), '文字可复制');
  await js('document.getSelection().removeAllRanges()');
  for (let i = 0; i < 100 && (await state()).body !== '请求失败'; i++) await delay(10);
  assert.equal((await state()).body, '请求失败');
  await selectStreamingResult('old-selection');
  session(message('old-selection', 'completed', '旧任务改写了内容'));
  await waitFor(/已完成/);
  assert.equal(await selected(), '文字可复制');
  await selectStreamingResult('new-selection');
  session(message('new-selection', 'completed', '这段文字可复制，新结果'));
  assert.equal((await waitFor(/已完成/)).body, '这段文字可复制，新结果');
  await js('document.getSelection().removeAllRanges()');
  assert.equal((await state()).body, '这段文字可复制，新结果');
  console.log(
    'PASS Spotlight preserves streaming selections through completion, stop and failure and resets on dispatch'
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
  const found = (input, executionId, status, messages = []) => ({
    ...receipt(executionId),
    requestId: input.requestId,
    recovered: true,
    status,
    session: { id: sid, messages }
  });
  // The old answer is present in storage only. No session or job event will follow.
  const count = prompts.length;
  const pendingLookup = Promise.withResolvers();
  const oldLookups = lookups.length;
  lookup = () => pendingLookup.promise;
  enqueue = () => undefined;
  await submit('单次提交');
  for (let i = 0; i < 100 && lookups.length === oldLookups; i++) await delay(10);
  assert.equal(lookups.length, oldLookups + 1);
  assert.deepEqual(lookups.at(-1), prompts.at(-1));
  await js("document.getElementById('stop-btn').click()");
  await waitFor(/正在请求停止/);
  pendingLookup.resolve(
    found(prompts.at(-1), 'recovered-1', 'completed', [
      message('recovered-1', 'answered', '实际原回复'),
      message('unrelated', 'completed', '错误会话内容')
    ])
  );
  const restored = await waitFor(/找回.*已回答/);
  assert.equal(restored.body, '实际原回复');
  assert.equal(restored.disabled, false);
  assert.equal(restored.input, '');
  assert.deepEqual(stops, ['c'], 'Recovery must not cancel an already terminal job');
  assert.equal(prompts.length, count + 1);
  const firstId = prompts.at(-1).requestId;
  // The first lookup found nothing. The next click must look up the original ID before sending again.
  lookup = () => ({ ok: false, notFound: true });
  await submit('单次提交');
  const unknown = await waitFor(/核对|未收到/);
  assert.equal(unknown.input, '单次提交');
  const second = prompts.at(-1);
  assert.notEqual(second.requestId, firstId, 'An intentional repeat after acknowledgement is a new action');
  lookup = (input) => found(input, 'recovered-2', 'cancelled');
  await js('run.click();run.click()');
  const cancelled = await waitFor(/找回.*停止/);
  assert.equal(cancelled.disabled, false);
  assert.equal(cancelled.input, '');
  assert.deepEqual(lookups.at(-1), second);
  assert.equal(prompts.length, count + 2, 'Looking up the cancelled job must not requeue it');
  assert.deepEqual(stops, ['c']);
  lookup = (input) => ({
    ...found(input, 'recovered-3', 'completed'),
    session: {
      id: 'different',
      messages: [message('recovered-3', 'answered', '其他会话的内容')]
    }
  });
  await submit('隔离会话');
  const mismatch = await waitFor(/缺少结果|未收到匹配/);
  assert.equal(mismatch.disabled, false);
  assert.doesNotMatch(mismatch.body, /其他会话的内容/);
  lookup = (input) => ({ ...found(input, 'recovered-4', 'failed'), detail: '原任务被拒绝' });
  await submit('查询失败原因');
  const interrupted = await waitFor(/找回.*中断/);
  assert.equal(interrupted.body, '原任务被拒绝');
  assert.equal(interrupted.disabled, false);
  lookup = (input) => ({ ...found(input, 'recovered-5', 'queued'), queueHeld: true });
  await submit('查询暂停任务');
  const held = await waitFor(/找回.*已暂停/);
  assert.equal(held.disabled, true);
  queue('recovered-5', 'running');
  await waitFor(/找回.*执行/);
  session(message('recovered-5', 'awaiting_user', '还需确认身份'));
  assert.equal((await waitFor(/等待接管/)).body, '还需确认身份');
  console.log(
    'PASS Spotlight reconciles lost receipts without duplicate submission, stale stops or cross-session answers'
  );
  ipcMain.removeHandler('pilot:prompt-receipt');
  const memoryDrafts = () => ({ ok: true, persistent: false });
  const preparations = [];
  ipcMain.handle('pilot:prepare-local-chat', (_event, ...args) => {
    preparations.push(args);
  });
  ipcMain.handle('pilot:select-session', (_event, id) => assert.equal(typeof id, 'string'));
  ipcMain.handle('pilot:load-workbench-drafts', memoryDrafts);
  ipcMain.handle('pilot:save-workbench-drafts', memoryDrafts);
  // Each suite shares the same renderer but has its own watchdog and failure label.
  await runSuite('chat-copy', win, root, scratch, copied);
  await runSuite('chat-steering', win.webContents);
  await runSuite('chat-permission-recovery', win, scratch);
  await runSuite('chat-queue', win, root, scratch, copied);
  await runSuite('chat-progress', win, root, scratch, copied);
  await runSuite('chat-find', win, root, scratch);
  await runSuite('task-inbox-ui', win, root, scratch, copied);
  await runSuite('presentation-preview', win, root, scratch, copied);
  await runSuite('task-results-ui', win, root, scratch, copied);
  await runSuite('visible-results', win, root, scratch);
  await runSuite('hunk-approval-ui', win, root, scratch, copied);
  await runSuite('git-review-ui', win, root, scratch);
  await runSuite('composer-mentions', win, root, scratch);
  await runSuite('source-selection', win, root, scratch, copied);
  await runSuite('activation-ui', win, root, scratch, copied);
  await runSuite('pet-dispatch', win, root, scratch, copied);
  ipcMain.removeHandler('pilot:load-workbench-drafts');
  ipcMain.removeHandler('pilot:save-workbench-drafts');
  await runSuite('chat-draft-recovery', win, scratch);
  await runSuite('chat-message-quote', win, scratch, copied);
  await runSuite('chat-review', win, scratch, copied);
  ipcMain.removeHandler('pilot:prepare-local-chat');
  assert.ok(preparations.length > 0);
  assert.ok(
    preparations.every((args) => !args.length),
    'Model preparation must not send the draft'
  );
  ipcMain.removeHandler('pilot:select-session');
  win.destroy();
}

let activeSuite = 'spotlight-dispatch';
const watchdog = setTimeout(() => {
  console.error('UI test timed out after 30s in ' + activeSuite);
  app.exit(1);
}, 30000);

function runSuite(name, ...args) {
  activeSuite = name;
  watchdog.refresh();
  return require('./' + name + '.cjs')(...args);
}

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
