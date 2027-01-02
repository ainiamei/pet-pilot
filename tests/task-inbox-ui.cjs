// Run in the temporary profile and real preload provided by spotlight-dispatch.
// A task link can navigate but must never submit, approve or resume a request.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { ipcMain } = require('electron');
const { buildSync } = require('esbuild');

function fixture(scratch) {
  const session = (id, messages = []) => ({
    id,
    title: '同名会话',
    workspaceDir: scratch,
    messages,
    createdAt: 1,
    updatedAt: 2,
    fileDiffs: [],
    screenActions: []
  });
  const turn = (executionId, runStatus) => [
    { id: 'question', role: 'user', content: '原任务', createdAt: 1, executionId },
    { id: 'answer', role: 'assistant', content: '', createdAt: 2, executionId, runStatus }
  ];
  const approval = session('approval', turn('review', 'running'));
  const running = session('elsewhere', turn('parallel', 'running'));
  const waiting = session('takeover', turn('original', 'awaiting_user'));
  waiting.messages[1].content = '请在原窗口核对身份。';
  waiting.checkpoint = {
    userMessageId: 'question',
    assistantMessageId: 'answer',
    reason: '请核对身份。',
    checks: [],
    actionAttempted: false,
    recentActions: []
  };
  // Newer answers must not obscure an actionable checkpoint, even when it is offscreen.
  for (let i = 0; i < 45; i++) {
    waiting.messages.push(
      { id: 'q' + i, role: 'user', content: '追问 ' + i, createdAt: 3 + i * 2 },
      {
        id: 'a' + i,
        role: 'assistant',
        content: '最新答复 ' + i,
        runStatus: 'answered',
        createdAt: 4 + i * 2
      }
    );
  }
  const task = (id, owner, status, extra = {}) => ({
    id,
    sessionId: owner.id,
    source: 'chat',
    status,
    label: '任务 ' + id,
    createdAt: 2,
    updatedAt: 3,
    queueVersion: 'version-' + id,
    ...extra
  });
  const held = ['first', 'second'].map((id) => task(id, waiting, 'queued', { queueHeld: true }));
  const tasks = [
    ...Array.from({ length: 16 }, (_, i) => task('old' + i, waiting, 'completed')),
    task('parallel', running, 'running', { lane: 'background' }),
    ...held.slice().reverse(),
    task('original', waiting, 'waiting', { checkpointMessageId: 'answer' }),
    task('review', approval, 'running')
  ];
  const turns = held.map((row) => ({
    id: row.id,
    sessionId: row.sessionId,
    version: row.queueVersion,
    editable: true,
    attachmentNames: [],
    mode: 'safe_code',
    prompt: '排队私有正文-' + row.id,
    hold: 'predecessor',
    replacesCheckpoint: true
  }));
  const presence = {
    sessionId: approval.id,
    phase: 'approval_needed',
    statusText: '确认操作',
    pendingApproval: {
      id: 'decision',
      sessionId: approval.id,
      executionId: 'review',
      toolName: 'browser_control',
      title: '确认操作',
      detail: '仅在审批卡可见的内容',
      riskLevel: 'high',
      createdAt: 1
    }
  };
  const actions = [];
  const reads = [];
  const gate = Promise.withResolvers();
  return {
    sessions: [session('draft'), approval, waiting, running],
    tasks,
    running,
    presence,
    gate,
    actions,
    reads,
    handlers: {
      'pilot:cancel-background-task': (_, id, target) => {
        actions.push({ id, target });
        return true;
      },
      'pilot:get-queued-turns': async (_, sessionId) => {
        reads.push(sessionId);
        await gate.promise;
        return { ok: true, turns: turns.filter((turn) => turn.sessionId === sessionId) };
      }
    }
  };
}

// Both task suites load a fresh workbench with the production preload and isolated IPC.
async function runTaskWorkbench(win, root, scratch, copied, scenario, exercise) {
  const { sessions, tasks, actions, presence = { phase: 'idle', statusText: '' } } = scenario;
  const permissions = { platform: process.platform, accessibility: true, screenRecording: true };
  const handlers = {
    'pilot:get-init-state': () => ({
      sessions,
      presence,
      permissions,
      settings: {
        workspaceDir: scratch,
        workbenchTheme: 'light',
        ai: { modelMode: 'auto' },
        pet: {},
        automations: [],
        eventRules: [],
        customSkills: []
      }
    }),
    'pilot:background-tasks': () => tasks,
    'pilot:license-status': () => ({ activated: true }),
    'pilot:check-permissions': () => permissions,
    'pilot:mobile-bridge-status': () => null,
    'pilot:mail-connection': () => ({ provider: 'off', port: 993 })
  };
  for (const name of [
    'resolve-approval',
    'resume-task',
    'change-queued-turn',
    'cancel-background-task',
    'send-prompt',
    'stop-run'
  ]) {
    handlers['pilot:' + name] = () => {
      actions.push(name);
      return false;
    };
  }
  // The real Settings tab mounts its read-only panels while the inbox is open.
  for (const name of [
    'claude-commands-list',
    'skills-discover',
    'remote-channels',
    'offline-model-catalog',
    'execpolicy-list',
    'hooks-list',
    'patrol-list',
    'bg-subagent-list'
  ])
    handlers['pilot:' + name] = () => [];
  for (const name of [
    'get-live-command',
    'telemetry-summary',
    'hardware-brain-profile',
    'get-app-bundle-info',
    'offline-model-status',
    'harness-status',
    'model-version-status',
    'codex-config-inspect',
    'project-memory-list',
    'audit-trail-query',
    'patrol-daemon-status',
    'inbox-list'
  ])
    handlers['pilot:' + name] = () => null;
  Object.assign(handlers, scenario.handlers);
  const wc = win.webContents;
  const initialCopies = copied.length;
  const js = (source) => wc.executeJavaScript(source);
  const until = async (source) => {
    for (let i = 0; i < 180; i++) {
      if (await js(source)) return;
      await delay(20);
    }
    assert.fail('Task inbox did not reach: ' + source);
  };
  const input = (method, params) => wc.debugger.sendCommand('Input.' + method, params);
  const key = async (name) => {
    for (const type of ['keyDown', 'keyUp']) {
      await input('dispatchKeyEvent', {
        type,
        key: name,
        code: name,
        windowsVirtualKeyCode: { Enter: 13, Escape: 27, ArrowDown: 40 }[name],
        text: type === 'keyDown' && name === 'Enter' ? '\r' : ''
      });
    }
  };
  const activate = async (selector) => {
    await until(`!!el('${selector}:enabled')`);
    await js(`el('${selector}').focus()`);
    assert.equal(await js(`document.activeElement===el('${selector}')`), true, selector);
    await key('Enter');
  };
  const open = async () => {
    await activate('.task-inbox-trigger');
    await until("el('dialog.task-inbox[open]')?.contains(document.activeElement)");
  };
  const row = (id) => '.task-inbox [data-task-id="' + id + '"]';
  const go = async (id, sessionId) => {
    await activate(row(id));
    await until(`!el('dialog.task-inbox[open]') && activeSession()==='${sessionId}'`);
  };
  const focus = (selector) => until(`focused('${selector}')`);
  const send = (name, frame) => wc.send('pilot:' + name, frame);
  buildSync({
    stdin: {
      contents:
        "import './src/renderer/workbench/workbench.css'; import './src/renderer/workbench/main.tsx';",
      resolveDir: root
    },
    bundle: true,
    jsx: 'automatic',
    platform: 'browser',
    outfile: path.join(scratch, 'task-inbox.js')
  });
  const page = path.join(scratch, 'task-inbox.html');
  fs.writeFileSync(
    page,
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="task-inbox.css"><body><div id="root"></div><script src="task-inbox.js"></script></body></html>'
  );
  for (const [channel, handler] of Object.entries(handlers)) ipcMain.handle(channel, handler);
  wc.debugger.attach();
  try {
    win.setSize(980, 740);
    await win.loadFile(page);
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await js(`
      const el = selector => document.querySelector(selector);
      const activeSession = () => el('.thread-item.active')?.dataset.sessionId;
      const focused = selector => {
        const target=el(selector);
        if(!target || document.activeElement!==target) return false;
        const box=target.getBoundingClientRect();
        return box.width>0 && box.height>0 && target.contains(document.elementFromPoint(
          box.left+box.width/2,box.top+box.height/2));
      };
    `);
    await until("activeSession()==='draft' && !!el('.composer-textarea')");
    const sidebarHidden = await js("el('#workbench-sidebar').hidden");
    if (sidebarHidden) await activate('button[aria-label="显示侧边栏"]');
    await js("el('.composer-textarea').focus()");
    await input('insertText', { text: '这里保留未发送草稿' });
    await until("el('.composer-textarea').value==='这里保留未发送草稿'");
    await exercise({ js, until, input, key, activate, open, row, go, focus, send });
    if (sidebarHidden !== (await js("el('#workbench-sidebar').hidden"))) {
      await activate(sidebarHidden ? 'button[aria-label="隐藏侧边栏"]' : 'button[aria-label="显示侧边栏"]');
    }
    assert.deepEqual(actions, []);
    assert.equal(copied.length, initialCopies);
  } finally {
    scenario.gate?.resolve();
    for (const name of Object.keys(handlers)) ipcMain.removeHandler(name);
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false });
    wc.debugger.detach();
  }
}

module.exports = async function checkTaskInbox(win, root, scratch, copied) {
  const scenario = fixture(scratch);
  const { tasks, running, presence, gate, actions, reads } = scenario;
  await runTaskWorkbench(win, root, scratch, copied, scenario, async (ui) => {
    const { js, until, input, key, activate, open, row, go, focus, send } = ui;
    await activate('.settings-nav');
    await until("!!el('.settings-page')");
    await activate('button[aria-label="隐藏侧边栏"]');
    win.setSize(390, 710);
    await until("innerWidth<=390 && el('#workbench-sidebar').hidden");
    await open();
    await until(`el('${row('review')}')?.textContent.includes('待审批')`);
    assert.ok(
      await js(`(() => {
      const dialog=el('.task-inbox');
      const box=dialog.getBoundingClientRect();
      return box.left>=0 && box.right<=innerWidth && dialog.scrollWidth<=dialog.clientWidth;
    })()`)
    );
    assert.deepEqual(
      await js(
        "Array.from(document.querySelectorAll('.task-inbox [data-task-id]'),node=>node.dataset.taskId).sort()"
      ),
      ['first', 'original', 'parallel', 'review', 'second']
    );
    for (const [id, label] of [
      ['original', '需要接管'],
      ['parallel', '执行中'],
      ['first', '已暂停'],
      ['second', '已暂停']
    ]) {
      assert.ok(await js(`el('${row(id)}').textContent.includes('${label}')`), id);
    }
    assert.equal(
      await js("/仅在审批卡可见|排队私有正文|未发送草稿/.test(el('.task-inbox').outerHTML)"),
      false
    );
    assert.deepEqual(reads, []);
    await focus('.task-inbox input');
    await input('insertText', { text: '待审批' });
    await until("document.querySelectorAll('.task-inbox [data-task-id]').length===1");
    await key('ArrowDown');
    await focus(row('review'));
    await key('Escape');
    await focus('.task-inbox-trigger');
    assert.ok(await js("!!el('.settings-page') && !el('dialog.task-inbox[open]')"));

    await open();
    await go('review', 'approval');
    await focus('.inline-approval');
    assert.equal(await js("el('.approval-detail').textContent"), '仅在审批卡可见的内容');
    assert.equal(await js("el('.composer-textarea').value"), '');
    assert.deepEqual(actions, []);
    await open();
    // A stale decision for another session or a previous run must disappear
    // from the original conversation as well as the cross-session list.
    for (const mismatch of [{ sessionId: 'elsewhere' }, { executionId: 'parallel' }]) {
      send('presence', { ...presence, pendingApproval: { ...presence.pendingApproval, ...mismatch } });
      await until(`!el('.inline-approval') && el('${row('review')}')?.textContent.includes('执行中')`);
      assert.equal(await js("el('.task-inbox').textContent.includes('待审批')"), false);
      send('presence', presence);
      await until(`!!el('.inline-approval') && el('${row('review')}')?.textContent.includes('待审批')`);
    }
    send('presence', { phase: 'planning', sessionId: 'approval', statusText: '继续执行' });
    await until(`!el('.inline-approval') && el('${row('review')}')?.textContent.includes('执行中')`);
    assert.equal(await js("el('.task-inbox').textContent.includes('待审批')"), false);

    // Complete a task while its row is pressed. Releasing the mouse must not
    // navigate to a stale session or activate the row now under the pointer.
    const point = await js(`(() => {
      const node=el('${row('parallel')}');
      node.scrollIntoView({block:'center'});
      const box=node.getBoundingClientRect();
      return {x:box.left+box.width/2,y:box.top+box.height/2};
    })()`);
    const mouse = (type, buttons) =>
      input('dispatchMouseEvent', { ...point, type, buttons, button: 'left', clickCount: 1 });
    await mouse('mousePressed', 1);
    running.messages.at(-1).runStatus = 'completed';
    tasks.find((task) => task.id === 'parallel').status = 'completed';
    send('session-updated', running);
    send('background-updated', tasks);
    await until(`!el('${row('parallel')}')`);
    await mouse('mouseReleased', 0);
    assert.ok(await js("!!el('dialog.task-inbox[open]') && activeSession()==='approval'"));

    await go('original', 'takeover');
    await focus('[data-message-id="answer"] .turn-recovery');
    assert.ok(await js("!!el('.takeover-banner') && el('.turn-recovery')?.textContent.includes('继续任务')"));
    assert.ok(await js("!!el('[data-message-id=a44]')"));
    const cancel = '.takeover-banner > button:first-of-type';
    await activate(cancel);
    await focus('.takeover-confirm button:first-of-type');
    await key('Escape');
    await focus(cancel);
    await activate(cancel);
    await focus('.takeover-confirm button:first-of-type');
    // A replacement attempt invalidates the earlier confirmation.
    const original = tasks.find((task) => task.id === 'original');
    original.queueVersion = 'new-attempt';
    send('background-updated', tasks);
    await until("!el('.takeover-confirm') && !!el('.takeover-banner')");
    assert.deepEqual(actions, []);
    await activate(cancel);
    await activate('.takeover-confirm button:last-child');
    await until("el('.takeover-confirm button:last-child')?.disabled");
    await key('Enter');
    assert.deepEqual(actions.splice(0), [
      { id: 'original', target: { sessionId: 'takeover', queueVersion: 'new-attempt' } }
    ]);
    original.status = 'cancelled';
    send('background-updated', tasks);
    await until(`!el('.takeover-banner') && !el('[data-message-id="answer"] .turn-recovery')`);
    await open();
    assert.equal(await js(`!!el('${row('original')}')`), false);
    await go('second', 'takeover');
    assert.ok(reads.length && reads.every((id) => id === 'takeover'));
    assert.equal(await js("!!el('#turn-queue-list li')"), false);
    gate.resolve();
    await focus('#turn-queue-list li[data-turn-id="second"]');
    await activate('.queue-summary');
    await until("el('#turn-queue-list').hidden");
    await open();
    await go('first', 'takeover');
    await focus('#turn-queue-list li[data-turn-id="first"]');

    win.webContents.send('pet:command', { type: 'switchWorkbenchTab', tab: 'tasks', sessionId: 'draft' });
    await until("activeSession()==='draft' && el('.composer-textarea')?.value==='这里保留未发送草稿'");
    send('background-updated', []);
    await open();
    await until("!el('.task-inbox [data-task-id]') && el('.task-inbox')?.textContent.includes('当前没有')");
    await key('Escape');
    await focus('.task-inbox-trigger');
  });
  console.log(
    'PASS Task inbox returns focus, preserves drafts and targets the exact approval, checkpoint and paused rows, cancelling only on explicit confirmation'
  );
};
module.exports.runTaskWorkbench = runTaskWorkbench;
