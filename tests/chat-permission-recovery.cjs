// The real workbench and preload run in a private Electron window. Neither
// the system settings nor any real messaging application are opened.
const assert = require('node:assert/strict');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { ipcMain } = require('electron');

module.exports = async function chatPermissionRecovery(win, scratch) {
  const wc = win.webContents;
  const js = (source) => wc.executeJavaScript(source);
  const target = { recipient: '测试联系人', text: '你几点下班？' };
  const session = (id, receipt = false) => ({
    id: 'permission-chat',
    title: '桌面任务',
    messages: [
      { id: 'ask', role: 'user', content: '微信给项目同事发：你几点下班？' },
      { id, role: 'assistant', content: '需要核对权限', runStatus: 'needs_verification' }
    ],
    checkpoint: {
      userMessageId: 'ask',
      assistantMessageId: id,
      actionAttempted: receipt,
      desktopPermission: { missing: ['accessibility', 'screen-recording'] },
      ...(receipt
        ? { weChatDispatch: { ...target, windowId: 4, previousCount: 0 } }
        : { weChatTarget: { alias: '项目同事', ...target } })
    }
  });
  const grant = (accessibility, screenRecording) => ({ platform: 'darwin', accessibility, screenRecording });
  let status = grant(false, false);
  let hold;
  let checking = 0;
  const opened = [];
  const resumed = [];
  const handlers = {
    'pilot:get-init-state': () => ({ sessions: [session('new')], permissions: grant(true, true) }),
    'pilot:claude-commands-list': () => [],
    'pilot:background-tasks': () => [],
    'pilot:turn-checkpoint-record': () => true,
    'pilot:check-permissions': () => {
      checking++;
      return hold?.promise ?? status;
    },
    'pilot:request-permissions': (_event, which) => opened.push(which),
    'pilot:resume-task': (_event, request) => {
      resumed.push(request);
      return { ok: true };
    }
  };
  for (const [channel, handler] of Object.entries(handlers)) ipcMain.handle(channel, handler);
  const [width, height] = win.getContentSize();
  const panel = "document.querySelector('.permission-recovery')";
  const button = "document.querySelector('.permission-recovery .btn-primary')";
  async function until(expr) {
    for (let i = 0; i < 160; i++) {
      if (await js(expr)) return;
      await delay(25);
    }
    assert.fail(expr + ' | ' + (await js('document.body.innerText.slice(-480)')));
  }
  const focus = () => js("window.dispatchEvent(new Event('focus'))");
  const ready = (text) =>
    until(button + '?.textContent.trim()===' + JSON.stringify(text) + ' && !' + button + '.disabled');
  try {
    win.setContentSize(480, 710);
    await win.loadFile(path.join(scratch, 'chat.html'));
    await js('window.showLiveConversation()');
    await ready('打开辅助功能设置');
    assert.match(await js(panel + '.innerText'), /测试联系人.*你几点下班/);
    assert.equal(await js("!!document.querySelector('.desktop-permission-note')"), false);
    assert.equal(await js(panel + '.scrollWidth <= ' + panel + '.clientWidth'), true);
    await js(button + '.focus()');
    assert.ok(await js('document.activeElement === ' + button));
    wc.debugger.attach('1.3');
    try {
      for (const type of ['keyDown', 'keyUp'])
        await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
          type,
          key: 'Enter',
          code: 'Enter',
          text: type === 'keyDown' ? '\r' : '',
          windowsVirtualKeyCode: 13
        });
    } finally {
      wc.debugger.detach();
    }
    for (let i = 0; i < 80 && !opened.length; i++) await delay(20);
    assert.deepEqual(opened, ['accessibility']);
    await ready('打开辅助功能设置');
    status = grant(true, false);
    await focus();
    await ready('打开屏幕录制设置');
    await js(button + '.click()');
    await ready('打开屏幕录制设置');
    assert.deepEqual(opened, ['accessibility', 'screen-recording']);
    status = { ...grant(false, false), unavailable: true };
    await focus();
    await until(panel + ".innerText.includes('无法检测')");
    assert.equal(await js('!!' + button), false);
    const pending = Promise.withResolvers();
    hold = pending;
    const before = checking;
    await focus();
    for (let i = 0; i < 80 && before === checking; i++) await delay(10);
    assert.ok(checking > before);
    hold = undefined;
    status = grant(true, true);
    await focus();
    await ready('核对并继续发送');
    pending.resolve(grant(false, false));
    await delay(80);
    await ready('核对并继续发送');
    assert.deepEqual(resumed, []);
    await js(button + '.click();' + button + '.click()');
    for (let i = 0; i < 80 && !resumed.length; i++) await delay(20);
    assert.deepEqual(resumed, [{ sessionId: 'permission-chat', assistantMessageId: 'new' }]);
    const drafted = session('draft');
    drafted.checkpoint.weChatDraft = { ...target, windowId: 4, heading: target.recipient, previousCount: 0 };
    wc.send('pilot:session-updated', drafted);
    await ready('核对原草稿');
    assert.match(await js(panel + '.innerText'), /不会重新粘贴/);
    assert.equal(resumed.length, 1);
    wc.send('pilot:session-updated', session('receipt', true));
    await ready('只核对发送记录');
    assert.match(await js(panel + '.innerText'), /不会再次发送/);
    assert.equal(resumed.length, 1);
    await js(button + '.click()');
    for (let i = 0; i < 80 && resumed.length < 2; i++) await delay(20);
    assert.deepEqual(resumed.slice(1), [{ sessionId: 'permission-chat', assistantMessageId: 'receipt' }]);
    console.log(
      'PASS Desktop permissions refresh in order. Focus never sends and receipt recovery stays distinct from sending'
    );
  } finally {
    for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel);
    win.setContentSize(width, height);
  }
};
