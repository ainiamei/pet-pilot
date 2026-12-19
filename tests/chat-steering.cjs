// Last case in the isolated Spotlight window. Use the actual workbench state,
// preload, and keyboard input. Only the main process is replaced with receipts.
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { ipcMain } = require('electron');

module.exports = async function checkSteering(wc) {
  const session = (id, patch = {}) => ({
    id,
    title: '任务 ' + id,
    messages: [
      { id: 'user-' + id, role: 'user', content: '整理文件' },
      {
        id: 'answer-' + id,
        role: 'assistant',
        executionId: 'task-' + id,
        runStatus: 'running',
        acceptsSteering: true,
        content: '',
        ...patch
      }
    ]
  });
  const requests = [];
  const prompts = [];
  const deliveries = [];
  let delayDelivery = false;
  const stops = [];
  const handlers = {
    'pilot:get-init-state': () => ({
      sessions: [session('a'), session('b')],
      presence: { sessionId: 'a', phase: 'coding' },
      permissions: { platform: 'win32' }
    }),
    'pilot:claude-commands-list': () => [],
    'pilot:background-tasks': () => [],
    'pilot:turn-checkpoint-record': () => true,
    'pilot:cancel-background-task': (_event, id) => stops.push(id),
    'pilot:save-pasted-image': () => ({
      ok: true,
      image: {
        path: '/private/snapshot.png',
        label: '截图',
        preview: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='
      }
    }),
    'pilot:send-prompt': (_event, prompt) => {
      prompts.push(prompt);
      if (delayDelivery) return new Promise((resolve) => deliveries.push(resolve));
      return { ok: false, error: '未排队' };
    },
    'pilot:steer-run': (_event, input) => new Promise((resolve) => requests.push({ input, resolve }))
  };
  const js = (script) => wc.executeJavaScript(script);
  const until = async (condition) => {
    for (let i = 0; i < 100; i++) {
      if (await condition()) return;
      await delay(10);
    }
    assert.fail('Timed out waiting for ' + String(condition));
  };
  const field = "document.querySelector('.composer-textarea')";
  const primary = "document.querySelector('.composer-actions .btn-primary')";
  const switchTo = async (id) => {
    wc.send('pet:command', { type: 'switchWorkbenchTab', tab: 'tasks', sessionId: id });
    await until(() => js("document.querySelector('.topbar-title span')?.textContent === '任务 " + id + "'"));
  };
  const type = async (text) => {
    await js(field + '.focus();' + field + '.select()');
    await wc.debugger.sendCommand('Input.insertText', { text });
    await until(() => js(field + '.value === ' + JSON.stringify(text)));
  };
  const pasteImage = async () => {
    await js(`(() => {
      const data = new DataTransfer();
      data.items.add(new File(['a'],'snapshot.png',{type:'image/png'}));
      ${field}.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
    })()`);
    await until(() => js("!!document.querySelector('.attachment-preview')"));
  };
  const enter = async (shift = false) => {
    for (const type of ['keyDown', 'keyUp']) {
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type,
        key: 'Enter',
        code: 'Enter',
        modifiers: shift ? 8 : 0,
        text: type === 'keyDown' ? '\r' : '',
        windowsVirtualKeyCode: 13
      });
    }
  };
  const accepted = { ok: true, active: true, queued: 1 };
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, handler);
  }
  wc.debugger.attach();
  try {
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await js('window.showLiveConversation()');
    await switchTo('a');
    await type('先备份');
    await js(
      field + ".dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true}))"
    );
    await enter(true);
    await until(() => js(field + ".value.endsWith('\\n')"));
    await enter();
    await until(() => requests.length || prompts.length);
    assert.deepEqual(prompts, [], 'Enter must reach the active turn without creating a new task');
    assert.deepEqual(requests[0].input, {
      sessionId: 'a',
      instruction: '先备份',
      assistantMessageId: 'answer-a'
    });
    await enter();
    assert.equal(await js(primary + '.disabled'), true);
    await type('新的输入');
    await pasteImage();
    await switchTo('b');
    await type('保留原文');
    await js(primary + '.click();' + primary + '.click()');
    await until(() => requests.length >= 2);
    assert.deepEqual(requests[1].input, {
      sessionId: 'b',
      instruction: '保留原文',
      assistantMessageId: 'answer-b'
    });
    requests[0].resolve(accepted);
    requests[1].resolve({ ok: false, active: false, queued: 0, error: '该任务已结束' });
    await until(() => js("document.querySelector('.composer-feedback')?.innerText.includes('该任务已结束')"));
    assert.equal(await js(field + '.value'), '保留原文');
    assert.equal(requests.length, 2);
    assert.equal(prompts.length, 0);
    await switchTo('a');
    assert.equal(await js(field + '.value'), '新的输入');
    assert.ok(await js("!!document.querySelector('.attachment-preview')"));
    await enter();
    await until(() => prompts.length === 1);
    assert.deepEqual(prompts[0].attachments, ['/private/snapshot.png']);
    assert.equal(prompts[0].prompt, '新的输入');
    assert.equal(requests.length, 2);
    await until(() => js("document.querySelector('.composer-feedback')?.innerText.includes('未排队')"));
    await js("document.querySelector('.attachment-preview button').click()");
    await type('保留公式');
    await enter();
    await until(() => requests.length === 3);
    requests[2].resolve(accepted);
    await until(() => js(field + ".value === ''"));
    const steeringNotes = [
      { id: 'n1', createdAt: 1, text: '先备份', appliedAt: 3 },
      { id: 'n2', createdAt: 2, text: '保留公式 <img src=x>' + 'a'.repeat(160) }
    ];
    wc.send('pilot:session-updated', session('a', { steeringNotes }));
    const notes = "Array.from(document.querySelectorAll('.steering-notes li'), n=>n.innerText)";
    await until(() => js(notes + '.length === 2'));
    const rows = await js(notes);
    assert.match(rows[0], /已送入处理/);
    assert.match(rows[1], /待处理/);
    assert.match(rows[1], /<img src=x>/);
    assert.equal(await js("document.querySelectorAll('.steering-notes img').length"), 0);
    await type('下一轮指令');
    assert.ok(
      await js(`(() => {
      const queue = document.querySelector('.queue-turn-button');
      queue.focus();
      const fits = Array.from(document.querySelectorAll('.steering-notes, .composer-actions, .composer-box'))
        .every(element => element.scrollWidth <= element.clientWidth && element.getBoundingClientRect().right <= innerWidth);
      return fits && document.activeElement === queue && getComputedStyle(queue).outlineStyle !== 'none';
    })()`)
    );
    await js("document.querySelector('.queue-turn-button').click()");
    await until(() => prompts.length === 2);
    assert.equal(prompts[1].prompt, '下一轮指令');
    assert.equal(requests.length, 3);
    wc.send('pilot:session-updated', session('a', { steeringNotes, acceptsSteering: false }));
    await until(() => js("!document.querySelector('.queue-turn-button')"));
    assert.doesNotMatch(await js(primary + '.innerText'), /补充/);
    await js("document.querySelector('.stop-turn-button').click()");
    await until(() => stops.length === 1);
    assert.deepEqual(stops, ['task-a']);
    wc.send('pilot:session-updated', session('a', { steeringNotes, runStatus: 'stopped' }));
    await until(() => js(notes + "[1]?.includes('未处理')"));
    assert.doesNotMatch(await js(primary + '.innerText'), /补充/);
    await switchTo('b');
    await type('/new');
    await enter();
    await until(() => js("document.querySelector('.topbar-title span')?.textContent === '新聊天'"));
    assert.equal(requests.length, 3);
    assert.equal(prompts.length, 2);
    await switchTo('b');
    await type('任务还在运行吗');
    await enter();
    await until(() => requests.length === 4);
    await js("document.querySelector('.stop-turn-button').click()");
    await until(() => stops.length === 2);
    assert.deepEqual(stops, ['task-a', 'task-b']);
    wc.send('pilot:session-updated', session('b', { id: 'another-turn', executionId: 'task-c' }));
    requests[3].resolve({ ok: false, active: false, queued: 0, error: '补充未送达' });
    await until(() => js("document.querySelector('.composer-feedback')?.innerText.includes('补充未送达')"));
    assert.equal(await js(field + '.value'), '任务还在运行吗');
    assert.equal(requests.length, 4);
    assert.equal(prompts.length, 2);
    await enter();
    await until(() => requests.length === 5);
    assert.equal(requests[4].input.assistantMessageId, 'another-turn');
    await type('重新编辑');
    await type('任务还在运行吗');
    requests[4].resolve(accepted);
    await until(() => js('!' + primary + ".innerText.includes('补充中')"));
    assert.equal(await js(field + '.value'), '任务还在运行吗');
    console.log(
      'PASS 9. In-flight instructions stay bound to their turn, with distinct receipts, draft retention and queue controls'
    );

    const newChat = async () => {
      await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'n',ctrlKey:true}))");
      await until(() => js("document.querySelector('.topbar-title span')?.textContent === '新聊天'"));
      await until(() => js(field + ".value === ''"));
    };
    delayDelivery = true;
    await newChat();
    await type('首条任务');
    await pasteImage();
    await enter();
    await until(() => deliveries.length === 1);
    await newChat();
    await type('第二项任务');
    await js(primary + '.click();' + primary + '.click()');
    await until(() => deliveries.length === 2);
    assert.deepEqual(
      prompts.slice(2).map(({ prompt, sessionId, attachments }) => [prompt, sessionId, attachments]),
      [
        ['首条任务', undefined, ['/private/snapshot.png']],
        ['第二项任务', undefined, []]
      ]
    );
    await type('重新编辑');
    await type('第二项任务');
    deliveries[1]({ ok: true, sessionId: 'new-session', executionId: 'new-execution' });
    await until(() => js('!' + primary + ".innerText.includes('正在提交')"));
    deliveries[0]({ ok: false, error: '首次提交被拒' });
    const recover = "document.querySelector('.restore-blank-draft:not(:disabled)')";
    await until(() => js(recover + "?.innerText.includes('恢复未发送的草稿 · 首条任务')"));
    assert.equal(
      await js(field + '.value'),
      '第二项任务',
      'A newly typed identical draft is a separate edit'
    );
    assert.equal(await js("!!document.querySelector('.attachment-preview, .composer-feedback')"), false);
    await js(recover + '.click()');
    await until(() => js(field + ".value === '首条任务'"));
    await js(field + '.focus()');
    assert.ok(await js("!!document.querySelector('.attachment-preview')"));
    assert.match(await js("document.querySelector('.composer-feedback')?.innerText"), /首次提交被拒/);
    for (const receipt of [
      { ok: true, sessionId: 'session-only' },
      { ok: true, sessionId: ' ', executionId: 'missing-session' }
    ]) {
      const count = deliveries.length;
      await enter();
      await until(() => deliveries.length === count + 1);
      await until(() => js(primary + '.disabled'));
      deliveries[count](receipt);
      await until(() => js("document.querySelector('.composer-feedback')?.innerText.includes('核对')"));
      assert.equal(await js(field + '.value'), '首条任务');
      assert.ok(await js("!!document.querySelector('.attachment-preview')"));
      assert.equal(await js(primary + '.disabled'), false);
    }
    assert.equal(prompts.length, 6);
    await switchTo('a');
    await type('在后台整理报告');
    await enter();
    await until(() => deliveries.length === 5);
    deliveries[4]({ ok: true, sessionId: 'not-a', executionId: 'wrong-session' });
    await until(() => js("document.querySelector('.composer-feedback')?.innerText.includes('核对')"));
    assert.equal(await js(field + '.value'), '在后台整理报告');
    await js(`(() => {
      const mode = document.querySelector('[aria-label="回复模式"]');
      mode.value = 'background';
      mode.dispatchEvent(new Event('change', {bubbles:true}));
    })()`);
    await js(primary + '.click()');
    await until(() => deliveries.length === 6);
    assert.equal(prompts.at(-1).mode, 'background');
    wc.send('pilot:session-updated', session('isolated', { runStatus: 'answered' }));
    deliveries[5]({ ok: true, sessionId: 'isolated', executionId: 'task-isolated' });
    await until(() => js("document.querySelector('.topbar-title span')?.textContent === '任务 isolated'"));
    assert.equal(await js(field + '.value'), '');
    assert.equal(prompts.length, 8);
    console.log(
      'PASS New chats send independently and unacknowledged drafts retain their original attachments'
    );
  } finally {
    wc.debugger.detach();
    for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel);
  }
};
