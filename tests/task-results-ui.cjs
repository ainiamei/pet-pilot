// The real workbench, preload, focus and scrolling run inside spotlight-dispatch's
// isolated Electron window. Only task publications and receipt persistence are mocked.
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { runTaskWorkbench } = require('./task-inbox-ui.cjs');

function fixture(scratch) {
  const sessions = [];
  const tasks = [];
  const receipts = [];
  const readAt = [];
  const settings = [];
  function result(id, status = 'completed') {
    const sessionId = id === 'draft' ? id : 'owner-' + id;
    const now = Date.now();
    // All sessions deliberately reuse the same title and local message IDs.
    const messages = [
      { id: 'question', role: 'user', content: '原任务', executionId: id, createdAt: now },
      {
        id: 'answer',
        role: 'assistant',
        content: '私有结果-' + id,
        runStatus: status,
        executionId: id,
        createdAt: now
      }
    ];
    sessions.push({
      id: sessionId,
      title: '同名会话',
      workspaceDir: scratch,
      messages,
      createdAt: now,
      updatedAt: now,
      fileDiffs: [],
      screenActions: []
    });
    return {
      id,
      sessionId,
      source: 'chat',
      status,
      label: '私有任务-' + id,
      createdAt: now,
      updatedAt: now,
      outcome: { id: 'outcome-' + id, messageId: 'answer', unread: true }
    };
  }
  result('draft');
  const report = result('report');
  const history = sessions.at(-1).messages;
  for (let i = 0; i < 90; i++) {
    history.push({
      id: 'more-' + i,
      role: i % 2 ? 'assistant' : 'user',
      content: '后续对话 ' + i,
      createdAt: Date.now() + i
    });
  }
  const failed = result('failed', 'failed');
  const invalid = result('invalid');
  sessions.at(-1).messages[1].executionId = 'older-attempt';
  const removed = result('removed');
  const changed = result('changed');
  const incoming = result('incoming');
  tasks.push(
    { ...report, id: 'legacy', outcome: undefined },
    { ...report, id: 'cancelled', status: 'cancelled' }
  );
  const handlers = {
    'pilot:update-settings': (_event, patch) => {
      settings.push(patch);
      return patch;
    },
    'pilot:mark-task-results-read': async (event, targets) => {
      readAt.push(performance.now());
      receipts.push(targets);
      for (const target of targets) {
        const task = tasks.find(
          (item) =>
            item.id === target.id &&
            item.sessionId === target.sessionId &&
            item.outcome?.id === target.outcomeId
        );
        if (!task) return false;
        task.outcome.unread = false;
      }
      event.sender.send('pilot:background-updated', tasks);
      return true;
    }
  };
  return {
    sessions,
    tasks,
    handlers,
    actions: [],
    settings,
    receipts,
    readAt,
    report,
    failed,
    invalid,
    removed,
    changed,
    incoming
  };
}

module.exports = async function checkTaskResults(win, root, scratch, copied) {
  const scenario = fixture(scratch);
  const { tasks, settings, receipts, report, failed, invalid, removed, changed, incoming } = scenario;
  await runTaskWorkbench(win, root, scratch, copied, scenario, async (ui) => {
    const { js, until, input, key, activate, open, row, go, focus, send } = ui;
    const space = (type) =>
      input('dispatchKeyEvent', {
        type,
        key: ' ',
        code: 'Space',
        windowsVirtualKeyCode: 32,
        text: type === 'keyDown' ? ' ' : ''
      });
    const publish = () => send('background-updated', tasks);
    const unread = (count) => until(`el('.task-inbox-trigger').ariaLabel.includes('${count} 项未读')`);
    const thread = '.thread-item[data-session-id="owner-report"] .thread-task';
    const message = '[data-message-id="answer"]';
    const draft = "activeSession()==='draft' && el('.composer-textarea')?.value==='这里保留未发送草稿'";
    const emulateFocus = (enabled) =>
      win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled });
    await focus('.composer-textarea');
    tasks.unshift(report, failed, invalid, removed, changed);
    publish();
    await unread(5);
    await focus('.composer-textarea');
    assert.ok(await js(draft + ` && !!el('${thread}')`));
    win.webContents.send('pet:command', { type: 'openTaskActivity' });
    await focus('.task-inbox input');
    assert.ok(await js(draft));
    assert.deepEqual(receipts, []);
    assert.ok(await js(`el('${row('invalid')}')?.disabled`));
    assert.equal(await js("/私有结果|私有任务/.test(el('.task-inbox').outerHTML)"), false);
    send('sessions-archived', [removed.sessionId]);
    await unread(4);
    await until(`!el('${row('removed')}')`);
    await go(changed.id, changed.sessionId);
    await focus(message);
    changed.status = 'cancelled';
    publish();
    await unread(3);
    await open();
    assert.deepEqual(
      await js(
        "Array.from(document.querySelectorAll('.task-inbox [data-task-id]'),node=>node.dataset.taskId).sort()"
      ),
      ['failed', 'invalid', 'report']
    );
    await go(report.id, report.sessionId);
    await focus(message);
    assert.ok(
      await js(
        `el('${message}').textContent.includes('私有结果-report') && !!el('[data-message-id="more-89"]')`
      )
    );

    // Cover the exact old message before the visibility delay expires, then
    // restore focus. Neither a modal nor an inactive window counts as reading.
    await open();
    await delay(950);
    assert.deepEqual(receipts, []);
    await key('Escape');
    await emulateFocus(false);
    // spotlight-dispatch keeps the offscreen window painting by default.
    // Freeze and immediately thaw it to exercise a real hidden, runnable page.
    const wc = win.webContents;
    let resumedAt;
    wc.setBackgroundThrottling(true);
    try {
      await wc.debugger.sendCommand('Page.setWebLifecycleState', { state: 'frozen' });
      await wc.debugger.sendCommand('Page.setWebLifecycleState', { state: 'active' });
      await until("document.hidden && !el('dialog.task-inbox[open]')");
      await delay(950);
      assert.deepEqual(receipts, []);
    } finally {
      resumedAt = performance.now();
      wc.setBackgroundThrottling(false);
      await emulateFocus(true);
    }
    await until('document.hasFocus() && !document.hidden');
    await unread(2);
    assert.deepEqual(receipts, [[{ id: 'report', sessionId: 'owner-report', outcomeId: 'outcome-report' }]]);
    assert.ok(scenario.readAt[0] - resumedAt >= 700, 'The 800 ms visibility timer must restart after hiding');
    await until(`!el('${thread}')`);

    // Press Space, publish another result, then release the key. The new
    // outcome must not enter the snapshot the user selected.
    await open();
    assert.equal(await js(`!!el('${row('report')}')`), false);
    await js(`el('.task-inbox [aria-label="全部标为已读"]').focus()`);
    await space('keyDown');
    tasks.unshift(incoming);
    publish();
    await until(`!!el('${row('incoming')}')`);
    await space('keyUp');
    await unread(1);
    assert.equal(receipts.length, 2);
    assert.deepEqual(
      receipts[1].slice().sort((a, b) => a.id.localeCompare(b.id)),
      [
        { id: 'failed', sessionId: 'owner-failed', outcomeId: 'outcome-failed' },
        { id: 'invalid', sessionId: 'owner-invalid', outcomeId: 'outcome-invalid' }
      ]
    );
    await until(`!el('${row('failed')}') && !!el('${row('incoming')}')`);
    await js(
      "Array.from(el('.task-inbox').querySelectorAll('button')).find(node=>node.textContent.includes('最近结果')).click()"
    );
    await until(`!!el('${row('report')}') && !!el('${row('incoming')}')`);
    await go(report.id, report.sessionId);
    await focus(message);
    await activate('.thread-item[data-session-id="draft"] .thread-title');
    await until(draft);
    assert.equal(receipts.length, 2);
    await activate('.settings-nav');
    const option = 'input[type="checkbox"][aria-labelledby="task-notification-label"]';
    await until(`!!el('${option}:enabled')`);
    assert.equal(await js(`el('${option}').checked`), false);
    await js(`el('${option}').focus()`);
    for (const checked of [true, false]) {
      await space('keyDown');
      await space('keyUp');
      await until(`el('${option}:enabled:not([aria-disabled="true"])')?.checked===${checked}`);
      await focus(option);
    }
    assert.deepEqual(settings, [{ taskNotifications: true }, { taskNotifications: false }]);
  });
  console.log(
    'PASS Task notifications retain drafts, acknowledge only visible replies, preserve later outcomes and reopen read history'
  );
};
