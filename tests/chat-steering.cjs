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
  const lookups = [];
  let lookup = () => ({ ok: false, notFound: true });
  const stops = [];
  const deferredStops = [];
  const handlers = {
    'pilot:get-init-state': () => ({
      sessions: [session('a'), session('b')],
      presence: { sessionId: 'a', phase: 'coding' },
      permissions: { platform: 'win32' }
    }),
    'pilot:claude-commands-list': () => [],
    'pilot:background-tasks': () => [],
    'pilot:turn-checkpoint-record': () => true,
    'pilot:cancel-background-task': (_event, id, target) => {
      stops.push(id);
      if (id === 'task-interrupt') return new Promise((resolve) => deferredStops.push({ target, resolve }));
      return true;
    },
    'pilot:save-pasted-image': () => ({
      ok: true,
      image: {
        path: '/private/snapshot.png',
        label: '截图',
        preview: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='
      }
    }),
    'pilot:prompt-receipt': (_, input) => {
      lookups.push(input);
      return lookup(input);
    },
    'pilot:send-prompt': (_event, prompt) => {
      prompts.push(prompt);
      if (delayDelivery)
        return new Promise((resolve) =>
          deliveries.push((receipt) => resolve(receipt && { requestId: prompt.requestId, ...receipt }))
        );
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
  const accepted = ({ sessionId, assistantMessageId, requestId }) => ({
    ok: true,
    active: true,
    queued: 1,
    sessionId,
    assistantMessageId,
    requestId
  });
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, handler);
  }
  wc.debugger.attach();
  try {
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await js('window.showLiveConversation()');
    await switchTo('a');
    const steeringHint = '按 Enter 补充，如「只保留金额」「改名为清单.xlsx」「只预览」或「停止」';
    wc.send('pilot:session-updated', session('a', { steeringHint, routeBadge: '网页表格导出' }));
    wc.send('pilot:presence', {
      sessionId: 'a',
      phase: 'approval_needed',
      pendingApproval: {
        id: 'xlsx',
        sessionId: 'a',
        title: '允许本次保存 Excel 工作簿？',
        detail: '保存原表.xlsx'
      }
    });
    const allowWorkbook = "document.querySelector('.approval-actions .btn-primary')";
    await until(() => js(allowWorkbook + ' && !' + allowWorkbook + '.disabled'));
    assert.equal(await js(field + '.placeholder'), steeringHint);
    await type('改名为清单.xlsx');
    await js(
      field + ".dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true}))"
    );
    await enter(true);
    await until(() => js(field + ".value.endsWith('\\n')"));
    await enter();
    await until(() => requests.length || prompts.length);
    assert.deepEqual(prompts, [], 'Enter must reach the active turn without creating a new task');
    assert.match(requests[0].input.requestId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(requests[0].input, {
      requestId: requests[0].input.requestId,
      sessionId: 'a',
      instruction: '改名为清单.xlsx',
      assistantMessageId: 'answer-a'
    });
    await enter();
    assert.equal(await js(primary + '.disabled'), true);
    assert.equal(await js(allowWorkbook + '.disabled'), true);
    assert.equal(await js("document.querySelector('[aria-label=复制审批详情]').disabled"), false);
    wc.send('pilot:presence', { sessionId: 'a', phase: 'planning' });
    await until(() => js('!' + allowWorkbook));
    await type('新的输入');
    await pasteImage();
    await switchTo('b');
    await type('保留原文');
    await js(primary + '.click();' + primary + '.click()');
    await until(() => requests.length >= 2);
    assert.match(requests[1].input.requestId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(requests[1].input, {
      requestId: requests[1].input.requestId,
      sessionId: 'b',
      instruction: '保留原文',
      assistantMessageId: 'answer-b'
    });
    requests[0].resolve(accepted(requests[0].input));
    requests[1].resolve({ ok: false, error: '该任务已结束' });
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
    await js("document.querySelector('.attachment-preview button[aria-label^=移除]').click()");
    await type('保留公式');
    await enter();
    await until(() => requests.length === 3);
    requests[2].resolve(accepted(requests[2].input));
    await until(() => js(field + ".value === ''"));
    const steeringNotes = [
      { id: 'n1', createdAt: 1, text: '改名为清单.xlsx', appliedAt: 3 },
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
    requests[3].resolve({ ok: false, error: '补充未送达' });
    await until(() => js("document.querySelector('.composer-feedback')?.innerText.includes('补充未送达')"));
    assert.equal(await js(field + '.value'), '任务还在运行吗');
    assert.equal(requests.length, 4);
    assert.equal(prompts.length, 2);
    await enter();
    await until(() => requests.length === 5);
    assert.equal(requests[4].input.assistantMessageId, 'another-turn');
    await type('重新编辑');
    await type('任务还在运行吗');
    requests[4].resolve(accepted(requests[4].input));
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
    assert.match(prompts[4].requestId, /^[0-9a-f-]{36}$/);
    assert.equal(prompts[4].requestId, prompts[5].requestId);
    assert.equal(lookups.length, 3, 'A retry checks the original task before sending');
    const checkOnly = "document.querySelector('.composer-feedback button')";
    await js(checkOnly + '.click()');
    await until(() => js("document.querySelector('.composer-feedback')?.innerText.includes('没有重新发送')"));
    assert.equal(prompts.length, 6);
    assert.equal(lookups.length, 4);
    assert.equal(await js(field + '.value'), '首条任务');
    assert.ok(await js("!!document.querySelector('.attachment-preview')"));
    let confirm;
    lookup = () =>
      new Promise((resolve) => {
        confirm = resolve;
      });
    await js(checkOnly + '.click();' + checkOnly + '.click()');
    await until(() => !!confirm);
    assert.equal(lookups.length, 5);
    assert.deepEqual(lookups.at(-1), prompts[5]);
    await type('等待回执时输入的下一条');
    confirm({
      requestId: prompts[5].requestId,
      ok: true,
      recovered: true,
      status: 'completed',
      sessionId: 'recovered',
      executionId: 'task-recovered',
      session: session('recovered', { runStatus: 'answered', content: '找回的真实回复' })
    });
    await until(() => js("document.querySelector('.topbar-title span')?.textContent === '任务 recovered'"));
    await until(() => js("document.body.textContent.includes('找回的真实回复')"));
    assert.equal(await js(field + '.value'), '等待回执时输入的下一条');
    assert.equal(await js("!!document.querySelector('.attachment-preview, .composer-feedback')"), false);
    assert.equal(prompts.length, 6);
    lookup = () => ({ ok: false, notFound: true });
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
    assert.notEqual(prompts[6].requestId, prompts[7].requestId, 'Changed mode needs a distinct request');
    await newChat();
    await type('新建会议纪要');
    await enter();
    await until(() => deliveries.length === 7);
    const original = prompts.at(-1);
    lookup = (input) => ({
      ok: true,
      recovered: true,
      requestId: input.requestId,
      status: 'completed',
      sessionId: 'late',
      executionId: 'task-late',
      session: session('late', { runStatus: 'answered', content: '迟到的回复' })
    });
    await switchTo('isolated');
    deliveries[6]({ ok: true, requestId: prompts[7].requestId, sessionId: 'wrong', executionId: 'wrong' });
    await until(() => lookups.some((item) => item.requestId === original.requestId));
    await until(() => js("!document.querySelector('.restore-blank-draft:disabled')"));
    assert.equal(await js("document.querySelector('.topbar-title span').textContent"), '任务 isolated');
    assert.equal(await js("document.body.textContent.includes('迟到的回复')"), false);
    assert.equal(prompts.length, 9);
    await newChat();
    await js(`(() => {
      const mode = document.querySelector('[aria-label="回复模式"]');
      mode.value = 'plan';
      mode.dispatchEvent(new Event('change', {bubbles:true}));
    })()`);
    for (const command of ['/image 画苹果', '/research 做报告', '/search 搜索线路', '/brief']) {
      await type(command);
      await enter();
      await until(() => js("document.querySelector('.composer-feedback')?.innerText.includes('只读规划')"));
      assert.equal(prompts.length, 9);
      assert.equal(await js(field + '.value'), command);
    }
    await type('创建计划文档.md');
    await enter();
    await until(() => deliveries.length === 8);
    assert.equal(prompts.at(-1).mode, 'plan');
    wc.send(
      'pilot:session-updated',
      session('plan', {
        runStatus: 'answered',
        content: '拟先归纳要求。',
        quickActions: [
          {
            id: 'approve',
            kind: 'approve_plan',
            prompt: '执行批准的计划',
            label: '批准计划并执行',
            targetMode: 'safe_code'
          }
        ]
      })
    );
    deliveries[7]({ ok: true, sessionId: 'plan', executionId: 'task-plan' });
    const approve = "document.querySelector('.chat-artifact-links button')";
    await until(() => js(approve + "?.textContent === '批准计划并执行'"));
    await type('讨论下一份计划');
    await js(approve + '.click();' + approve + '.click()');
    await until(() => deliveries.length === 9);
    assert.equal(prompts.at(-1).mode, 'safe_code');
    assert.equal(prompts.at(-1).prompt, '执行批准的计划');
    deliveries[8]({ ok: false, error: '执行未入队' });
    await until(() => js("document.querySelector('.composer-feedback')?.innerText.includes('未入队')"));
    assert.equal(await js(field + '.value'), '讨论下一份计划');
    assert.equal(await js(`document.querySelector('[aria-label="回复模式"]').value`), 'plan');
    await newChat();
    await type('/plan 设计下一步');
    await enter();
    await until(() => deliveries.length === 10);
    assert.equal(prompts.at(-1).mode, 'plan');
    deliveries[9]({ ok: false, error: '规划请求未入队' });
    await until(() =>
      js("document.querySelector('.composer-feedback')?.innerText.includes('规划请求未入队')")
    );
    // Until the first task list arrives the only available run identity is the assistant message.
    const stop = "document.querySelector('.stop-turn-button')";
    wc.send('pilot:session-updated', session('interrupt'));
    await switchTo('interrupt');
    await type('继续保留这份草稿');
    await js(stop + '.click()');
    await until(() => deferredStops.length === 1);
    assert.deepEqual(deferredStops[0].target, {
      sessionId: 'interrupt',
      assistantMessageId: 'answer-interrupt'
    });
    wc.send('pilot:background-updated', [
      { sessionId: 'interrupt', id: 'task-interrupt', status: 'running', queueVersion: 'late-first-list' }
    ]);
    wc.send('pilot:session-updated', session('interrupt', { content: '收到本轮任务进度' }));
    await until(() => js("document.body.innerText.includes('收到本轮任务进度')"));
    assert.equal(await js(stop + '.disabled'), true, 'Loading queue metadata must not allow a second stop');
    wc.send('pilot:background-updated', []);
    wc.send('pilot:session-updated', session('interrupt', { runStatus: 'stopped' }));
    await until(() => js('!' + stop));
    wc.send('pilot:session-updated', session('interrupt', { id: 'resumed-answer' }));
    await until(() => js('!!' + stop + ' && !' + stop + '.disabled'));
    await js(stop + '.click()');
    await until(() => deferredStops.length === 2);
    assert.deepEqual(deferredStops[1].target, {
      sessionId: 'interrupt',
      assistantMessageId: 'resumed-answer'
    });
    deferredStops[0].resolve(false);
    await js(
      'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))'
    );
    assert.equal(await js(stop + '.disabled'), true, 'A delayed rejection cannot unlock another run');
    assert.equal(await js(primary + '.disabled'), true);
    deferredStops[1].resolve(false);
    await until(() => js('!' + stop + '.disabled && !' + primary + '.disabled'));
    assert.equal(await js(field + '.value'), '继续保留这份草稿');
    console.log('PASS Out-of-order stop receipts affect only the original attempt and preserve the draft');
    console.log(
      'PASS Plan mode blocks direct commands, approval keeps the next draft read-only and /plan routes explicitly'
    );
    console.log(
      'PASS Checking an uncertain send is read-only, restores its exact answer and preserves edits and active chat'
    );
    console.log(
      'PASS New chats send independently and unacknowledged drafts retain their original attachments'
    );
  } finally {
    wc.debugger.detach();
    for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel);
  }
};
