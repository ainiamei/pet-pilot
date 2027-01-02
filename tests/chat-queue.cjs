// Runs in the isolated Electron fixture from spotlight-dispatch. Keep the real
// task queue, preload and workbench. Only the model and file-paste receipt are synthetic.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { ipcMain } = require('electron');
const { buildSync } = require('esbuild');

function taskFixture(wc, root, scratch) {
  const output = path.join(scratch, 'durable-tasks.cjs');
  buildSync({
    stdin: {
      contents: `
        export { DurableTasks } from './src/main/agent/durableTasks';
        export { LiveSteering, readSteeringReceipt, requestSteering } from './src/main/agent/liveSteering';
      `,
      resolveDir: root
    },
    bundle: true,
    platform: 'node',
    outfile: output
  });
  const { DurableTasks, LiveSteering, readSteeringReceipt, requestSteering } = require(output);
  const sessions = ['A', 'B'].map((id) => ({
    id,
    title: '队列 ' + id,
    workspaceDir: scratch,
    messages: []
  }));
  const byId = (id) => sessions.find((session) => session.id === id);
  const runs = [];
  const stopped = [];
  const stopTargets = [];
  const changes = [];
  const resumes = [];
  const store = { getSessions: () => sessions };
  const receipts = { uncertain: false };
  // Publish the session first, then release the queue snapshot independently as in real IPC.
  let heldTasks;
  const holdTaskUpdates = () => {
    heldTasks = tasks.list();
    return () => {
      heldTasks = undefined;
      wc.send('pilot:background-updated', tasks.list());
    };
  };
  let steering;
  const attachment = path.join(scratch, 'private', '附图-月度对账.png');
  const tasks = new DurableTasks(path.join(scratch, 'task-fixture.json'), {
    available: (job) => job.sessionId === 'A',
    session: byId,
    changed: (jobs) => {
      if (!heldTasks) wc.send('pilot:background-updated', jobs);
    },
    steer: (request) => {
      const worker = { steerActiveRun: steering.submit.bind(steering) };
      const result = requestSteering(store, [worker], request);
      return receipts.uncertain ? { ok: false, uncertain: true, error: '补充待核对' } : result;
    },
    readSteering: (request) =>
      receipts.uncertain
        ? { ok: false, uncertain: true, error: '补充待核对' }
        : readSteeringReceipt(store, request),
    stop: (job) => stopped.push(job.id),
    execute: async (job) => {
      const session = byId(job.sessionId);
      const userMessageId = 'question-' + job.id;
      const assistantMessageId = 'reply-' + job.id + (job.resume ? '-resume-' + runs.length : '');
      const answer = {
        id: assistantMessageId,
        executionId: job.id,
        role: 'assistant',
        runStatus: 'running',
        createdAt: Date.now(),
        content: ''
      };
      if (job.resume) {
        session.messages.splice(-1, 1, answer);
      } else {
        session.messages.push(
          { id: userMessageId, role: 'user', content: job.prompt, executionId: job.id },
          answer
        );
      }
      delete session.checkpoint;
      steering = new LiveSteering(
        session,
        answer,
        new AbortController().signal,
        () => {},
        () => {
          wc.send('pilot:session-updated', session);
        }
      );
      steering.open();
      const completion = Promise.withResolvers();
      runs.push({
        id: job.id,
        answer,
        prompt: job.prompt,
        attachments: job.attachments,
        resume: job.resume,
        finish: completion.resolve
      });
      const status = await completion.promise;
      steering.close();
      const failed = status === 'failed';
      const stopped = status === 'stopped';
      Object.assign(answer, {
        runStatus: status,
        failed,
        acceptsSteering: false,
        content: stopped ? '已停止' : failed ? '执行中断' : '执行成功'
      });
      if (failed || stopped) {
        session.checkpoint = { userMessageId, assistantMessageId, actionAttempted: true, reason: '等待核对' };
      }
      wc.send('pilot:session-updated', session);
      return session;
    }
  });
  const enqueue = (prompt, sessionId = 'A', mode = 'auto', attachments = []) =>
    tasks.enqueue({
      prompt,
      sessionId,
      workspaceDir: scratch,
      label: prompt.slice(0, 60),
      mode,
      source: 'chat',
      attachments
    });
  const active = enqueue('执行原任务');
  const other = enqueue('乙会话私有要求', 'B');
  let nextReceipt;
  const delayChange = () => {
    const receipt = Promise.withResolvers();
    nextReceipt = receipt;
    return receipt;
  };
  const handlers = {
    'pilot:get-init-state': () => ({ sessions, permissions: { platform: 'win32' } }),
    'pilot:claude-commands-list': () => [],
    'pilot:background-tasks': () => heldTasks ?? tasks.list(),
    'pilot:mark-task-results-read': (_, targets) => tasks.markTaskResultsRead(targets),
    'pilot:turn-checkpoint-record': () => true,
    'pilot:cancel-background-task': (_, id, target) => {
      stopTargets.push(target);
      return tasks.cancel(id, target);
    },
    'pilot:get-queued-turns': (_, id) => tasks.getQueuedTurns(id),
    'pilot:change-queued-turn': (_, input) => {
      const receipt = nextReceipt;
      nextReceipt = undefined;
      const result = tasks.changeQueuedTurn(input);
      changes.push({ input, result });
      return receipt ? receipt.promise.then(() => result) : result;
    },
    'pilot:resume-task': (_, input) => {
      resumes.push(input);
      return { ok: tasks.resume(input.sessionId, input.assistantMessageId) };
    },
    'pilot:save-pasted-image': () => ({
      ok: true,
      image: {
        path: attachment,
        label: '截图',
        preview: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='
      }
    }),
    'pilot:send-prompt': (_, input) => {
      const job = enqueue(input.prompt, input.sessionId, input.mode, input.attachments);
      return { ok: true, requestId: input.requestId, sessionId: job.sessionId, executionId: job.id };
    }
  };
  for (const [channel, handler] of Object.entries(handlers)) ipcMain.handle(channel, handler);
  tasks.start();
  const close = () => {
    tasks.close();
    for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel);
  };
  return {
    tasks,
    active,
    other,
    runs,
    stopped,
    stopTargets,
    changes,
    resumes,
    receipts,
    attachment,
    delayChange,
    holdTaskUpdates,
    close,
    enqueue
  };
}

const queue = '.turn-queue[aria-label="排队消息"]';
const composer = '.composer-textarea';
const editor = queue + ' textarea[aria-label="编辑排队消息"]';
const row = (id) => queue + ' li[data-turn-id="' + id + '"]';
const control = (id, action) => row(id) + ' button[data-action="' + action + '"]';
const select = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')';

module.exports = async function checkChatQueue(win, root, scratch, copied) {
  const wc = win.webContents;
  const js = (source) => wc.executeJavaScript(source);
  const until = async (predicate, label) => {
    for (let i = 0; i < 175; i++) {
      if (await predicate()) return;
      await delay(12);
    }
    assert.fail(label + '\n' + (await js('document.body.innerText.slice(-1100)')));
  };
  const exists = (selector) => until(() => js('!!' + select(selector)), 'Expected ' + selector);
  const ids = () =>
    js("Array.from(document.querySelectorAll('.turn-queue li[data-turn-id]'), el=>el.dataset.turnId)");
  const expectIds = (...expected) =>
    until(async () => (await ids()).join() === expected.join(), 'Dispatch order: ' + expected.join());
  const key = async (name = 'Enter', modifiers = 0) => {
    for (const type of ['keyDown', 'keyUp']) {
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type,
        key: name,
        code: name,
        modifiers,
        text: type === 'keyDown' && name === 'Enter' && !modifiers ? '\r' : '',
        windowsVirtualKeyCode: name === 'Escape' ? 27 : 13
      });
    }
  };
  const activate = async (selector) => {
    const node = select(selector);
    await until(() => js('!!' + node + ' && !' + node + '.disabled'), 'Enabled control ' + selector);
    await js(node + '.focus()');
    assert.equal(await js('document.activeElement === ' + node), true, selector);
    await key();
  };
  const act = (id, action) => activate(control(id, action));
  const type = async (selector, text) => {
    await exists(selector);
    const node = select(selector);
    await js(node + '.focus();' + node + '.select()');
    await wc.debugger.sendCommand('Input.insertText', { text });
    await until(() => js(node + '?.value === ' + JSON.stringify(text)), 'Typing into ' + selector);
  };
  const switchTo = async (id) => {
    wc.send('pet:command', { type: 'switchWorkbenchTab', tab: 'tasks', sessionId: id });
    await until(
      () => js("document.querySelector('.topbar-title span')?.textContent === '队列 " + id + "'"),
      'Select session ' + id
    );
  };
  win.setSize(390, 710);
  await win.loadFile(path.join(scratch, 'chat.html'));
  const fixture = taskFixture(wc, root, scratch);
  const { tasks, active, other, runs, stopped, changes, resumes, attachment } = fixture;
  const pending = () => {
    const result = tasks.getQueuedTurns('A');
    assert.equal(result.ok, true, result.error);
    return result.turns;
  };
  const pasteImage = async () => {
    await js(`(() => {
      const data=new DataTransfer();
      data.items.add(new File(['a'],'attachment.png',{type:'image/png'}));
      ${select(composer)}.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
    })()`);
    await exists('.attachment-preview');
  };
  const submit = async (text, withImage = false) => {
    const before = pending().length;
    await type(composer, text);
    if (withImage) {
      await pasteImage();
      await activate('.composer-actions .btn-primary');
    } else {
      await activate('.queue-turn-button');
    }
    await until(() => pending().length === before + 1, 'New queued message');
    await until(() => js(select(composer) + ".value === ''"), 'Cleared composer');
    const queued = pending().at(-1);
    assert.equal(queued.prompt, text);
    await exists(row(queued.id));
    return queued.id;
  };

  wc.debugger.attach();
  try {
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await until(() => runs.length === 1, 'First running task');
    await js('window.showLiveConversation()');
    await exists('.stop-turn-button');
    const original = '检查截图 <img src=x> ' + 'a'.repeat(185);
    const first = await submit(original, true);
    const last = await submit('核对最终交付');
    const remove = await submit('待撤回');
    const second = await submit('生成附表');
    await expectIds(first, last, remove, second);
    await exists(control(last, 'steer'));
    assert.equal(await js('!!' + select(control(first, 'steer'))), false, 'Keep attached files in the queue');
    assert.equal(await js(select(row(first) + ' .queued-prompt') + '.textContent'), original);
    assert.equal(await js(select(row(first) + ' .queued-mode') + '.innerText.trim()'), '自动');
    assert.match(await js(select(row(first) + ' .queued-attachments') + '.innerText'), /附图-月度对账.png/);
    assert.doesNotMatch(await js(select(queue) + '.textContent'), /乙会话私有要求|private/);
    assert.equal(await js("document.querySelectorAll('.turn-queue img').length"), 0);
    assert.ok(await js('innerWidth <= 420'));
    const overflow =
      await js(`[...document.querySelectorAll('.turn-queue, .turn-queue li, .composer-actions, .composer-box')]
      .filter(el => {
        const rect=el.getBoundingClientRect();
        return rect.left < -1 || rect.right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 1;
      }).map(el => [el.className, el.scrollWidth, el.clientWidth, innerWidth])`);
    assert.deepEqual(overflow, [], 'Queue and composer fit a narrow window');
    assert.equal(await js(select(control(first, 'up')) + '.disabled'), true);
    assert.equal(await js(select(control(second, 'down')) + '.disabled'), true);
    await activate('.queue-summary');
    await until(() => js("document.querySelector('#turn-queue-list').hidden"), 'Collapse queue');
    assert.equal(await js('getComputedStyle(document.activeElement).outlineStyle !== "none"'), true);
    await activate('.queue-summary');
    await until(() => js("!document.querySelector('#turn-queue-list').hidden"), 'Expand queue');
    await type(composer, '/');
    await exists('#composer-command-0');
    assert.ok(
      await js(`(() => {
        const first = document.getElementById('composer-command-0');
        const bounds = first.getBoundingClientRect();
        return first.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
      })()`),
      'The first slash command remains clickable above a scrollable queue'
    );
    await key('Escape');
    await until(() => js("!document.getElementById('composer-commands')"), 'Dismiss slash commands');
    const copies = copied.length;
    await act(first, 'copy');
    await until(() => copied.length > copies, 'Copy queued text');
    assert.deepEqual(copied.slice(copies), [original]);
    assert.equal(runs.length, 1);
    console.log(
      'PASS 10. Real queued prompts render in FIFO order, including attachments, keyboard copy and narrow layout'
    );

    const delayed = fixture.delayChange();
    const previous = pending().at(-1);
    await act(second, 'up');
    await until(() => changes.length === 1, 'Reorder request');
    assert.equal(changes[0].input.otherId, remove);
    await switchTo('B');
    await expectIds(other.id);
    assert.equal(await js('!!' + select(control(other.id, 'steer'))), false, 'No running turn in B');
    delayed.resolve();
    await js('new Promise(resolve => setTimeout(resolve, 0))');
    assert.deepEqual(await ids(), [other.id]);
    assert.doesNotMatch(await js(select(queue) + '.textContent'), /生成附表|检查截图/);
    await switchTo('A');
    await expectIds(first, last, second, remove);
    const oldCancel = { sessionId: 'A', id: second, version: previous.version, action: 'cancel' };
    for (const input of [oldCancel, { ...oldCancel, sessionId: 'B', version: pending()[2].version }]) {
      const result = await js('window.pilotAPI.changeQueuedTurn(' + JSON.stringify(input) + ')');
      assert.equal(result.ok, false, 'Reject stale or cross-session changes');
    }
    await act(remove, 'cancel');
    await expectIds(first, last, second);
    await act(last, 'down');
    await expectIds(first, second, last);
    assert.equal(tasks.list().find((item) => item.id === remove).status, 'cancelled');
    assert.equal(tasks.list().find((item) => item.id === active.id).status, 'running');
    assert.deepEqual(stopped, []);
    assert.equal(runs.length, 1);
    console.log('PASS 11. Reordering and withdrawal stay session-bound and never cancel the active job');

    const banner = select('.topbar-title [role="status"]');
    const lost = await submit('保留编号');
    const missingReceipt = fixture.delayChange();
    await act(lost, 'steer');
    await expectIds(first, second, last);
    missingReceipt.reject(new Error('test transport'));
    await until(
      () => js(select('.queue-feedback[role="alert"]') + '?.textContent.includes("无法确认送达")'),
      'No success claim after a missing receipt'
    );
    assert.equal(await js(banner + '?.textContent.includes("已收到补充") ?? false'), false);
    await activate('.queue-feedback[role="alert"] button');
    const late = await submit('不要删除原文');
    const delayedSteering = fixture.delayChange();
    await act(late, 'steer');
    await expectIds(first, second, last);
    await switchTo('B');
    await type(composer, '乙会话自己的草稿');
    delayedSteering.resolve();
    await js('new Promise(resolve => requestAnimationFrame(resolve))');
    assert.equal(await js(banner + '?.textContent.includes("已收到补充") ?? false'), false);
    assert.equal(await js(select(composer) + '.value'), '乙会话自己的草稿');
    await switchTo('A');
    await expectIds(first, second, last);
    await exists(control(second, 'steer'));
    assert.deepEqual(
      runs[0].answer.steeringNotes.map((note) => note.text),
      ['保留编号', '不要删除原文']
    );
    console.log('PASS Missing and late steering receipts never claim success or affect another conversation');

    await act(last, 'edit');
    await type(editor, '不会保存');
    assert.equal(await js(select(control(second, 'steer')) + '.disabled'), true);
    await key('Escape');
    await until(() => js('!' + select(editor)), 'Escape cancels the edit');
    assert.equal(pending().at(-1).hold, 'manual');
    assert.equal(pending().at(-1).prompt, '核对最终交付');
    await act(last, 'edit');
    await type(editor, '/new');
    await act(last, 'save');
    await exists('.queue-feedback[role="alert"]');
    assert.equal(await js(select(editor) + '.value'), '/new');
    assert.equal(pending().at(-1).prompt, '核对最终交付');
    await type(editor, '核对最终交付与签名');
    await switchTo('B');
    await expectIds(other.id);
    assert.equal(await js('!!' + select(editor)), false);
    await switchTo('A');
    await expectIds(first, second, last);
    await exists(editor);
    assert.equal(await js(select(editor) + '.value'), '核对最终交付与签名');
    await act(last, 'save');
    await until(() => pending().at(-1)?.prompt === '核对最终交付与签名', 'Save while paused');
    assert.equal(pending().at(-1).hold, 'manual');
    await type(composer, '独立草稿');
    await act(first, 'edit');
    await exists(editor);
    assert.equal(pending()[0].hold, 'manual');
    assert.equal(await js(select(editor) + '.value'), original);
    runs[0].finish('completed');
    await until(
      () => tasks.list().some((t) => t.id === active.id && t.status === 'completed'),
      'Older task finishes while editing'
    );
    await type(editor, '先校对截图');
    await key();
    await wc.debugger.sendCommand('Input.insertText', { text: '保留原件' });
    const revised = '先校对截图\n保留原件';
    assert.equal(await js(select(editor) + '.value'), revised);
    assert.equal(runs.length, 1);
    await key('Enter', 2);
    await until(() => runs.length === 2, 'Save and resume edited task');
    assert.equal(runs[1].id, first);
    assert.equal(runs[1].prompt, revised);
    assert.deepEqual(runs[1].attachments, [attachment]);
    assert.equal(await js(select(composer) + '.value'), '独立草稿');
    await expectIds(second, last);
    console.log(
      'PASS 12. Editing pauses dispatch, keeps attachments and drafts, and resumes only previously active messages'
    );

    await exists('.stop-turn-button');
    const publish = fixture.holdTaskUpdates();
    runs[1].finish('failed');
    await until(() => pending()[0]?.hold === 'predecessor', 'Remaining queue held on failure');
    const failedRow = '[data-message-id="reply-' + first + '"]';
    const recovery = failedRow + ' .turn-recovery button';
    await until(() => js(select(failedRow) + "?.innerText.includes('执行中断')"), 'Failure ahead of queue');
    assert.equal(await js("!!document.querySelector('.stop-turn-button')"), false, 'No stale stop');
    assert.equal(await js('!!' + select(recovery)), false, 'No provisional restore in place of resume');
    assert.equal(await js(select(failedRow) + ".innerText.includes('正在核对任务状态')"), true);
    assert.equal(await js(select(composer) + '.value'), '独立草稿');
    publish();
    await exists(recovery);
    assert.equal(await js(select(recovery) + '.textContent'), '从检查点继续');
    assert.equal(await js("!!document.querySelector('.stop-turn-button')"), false);
    await act(second, 'release');
    await exists(control(second, 'discard-release'));
    assert.equal(runs.length, 2);
    await act(second, 'discard-release');
    assert.equal(pending()[0].hold, 'predecessor');
    await activate(recovery);
    await until(() => runs.length === 3, 'Resume original checkpoint');
    assert.deepEqual(resumes, [{ sessionId: 'A', assistantMessageId: 'reply-' + first }]);
    assert.equal(runs[2].resume, 'reply-' + first);
    runs[2].finish('completed');
    await until(() => runs.length === 4, 'Resume dependent task after checkpoint success');
    assert.equal(runs[3].id, second);
    assert.equal(pending()[0].hold, 'manual');
    console.log(
      'PASS 13. A failed turn retains its resume entry and manual holds survive checkpoint recovery'
    );

    runs[3].finish('failed');
    await until(() => pending()[0]?.replacesCheckpoint === true, 'New checkpoint waiting for confirmation');
    await exists(row(last) + ' .queued-detail');
    await act(last, 'release');
    await exists(control(last, 'confirm-release'));
    assert.equal(tasks.list().find((job) => job.id === second).status, 'waiting');
    assert.equal(runs.length, 4);
    await act(last, 'confirm-release');
    await until(() => runs.length === 5, 'Explicit release');
    assert.equal(tasks.list().find((job) => job.id === second).status, 'cancelled');
    assert.equal(runs[4].prompt, '核对最终交付与签名');
    runs[4].finish('completed');
    await until(
      () => tasks.list().some((t) => t.id === last && t.status === 'completed'),
      'Complete last job'
    );
    await expectIds();
    assert.deepEqual(
      runs.map((run) => run.id),
      [active.id, first, first, second, last]
    );
    assert.deepEqual(stopped, []);
    console.log('PASS 14. Only an explicit keyboard confirmation replaces a waiting checkpoint');

    const resumable = fixture.enqueue('停止后从检查点继续');
    const stopTarget = () => ({
      sessionId: 'A',
      queueVersion: tasks.list().find((t) => t.id === resumable.id).queueVersion
    });
    await until(() => runs.length === 6, 'Start interruptible task');
    await type(composer, '请保留原始文件');
    await activate('.stop-turn-button');
    await until(() => stopped.length === 1, 'Cancel initial attempt');
    assert.deepEqual(fixture.stopTargets, [stopTarget()]);
    await until(() => js(select('.stop-turn-button') + '?.disabled'), 'Lock pending stop');
    const publishStop = fixture.holdTaskUpdates();
    runs[5].finish('stopped');
    await until(() => tasks.list().some((t) => t.id === resumable.id && t.status === 'cancelled'), 'Stopped');
    const stoppedRow = '[data-message-id="reply-' + resumable.id + '"]';
    await until(() => js(select(stoppedRow) + "?.innerText.includes('已停止')"), 'Stop before queue update');
    assert.equal(await js("!!document.querySelector('.stop-turn-button')"), false);
    assert.equal(await js('!!' + select(stoppedRow + ' .turn-recovery button')), false);
    assert.equal(await js(select(composer) + '.value'), '请保留原始文件');
    publishStop();
    await activate(stoppedRow + ' .turn-recovery .btn-ghost');
    await until(() => runs.length === 7, 'Resume the stopped task with its original execution ID');
    assert.equal(runs[6].id, resumable.id);
    assert.equal(runs[6].resume, 'reply-' + resumable.id);
    await exists('.queue-turn-button');
    assert.equal(await js(select('.stop-turn-button') + '.disabled'), false, 'A resumed run can stop again');
    assert.equal(await js(select('.composer-actions .btn-primary') + '.disabled'), false);
    assert.equal(await js(select('.queue-turn-button') + '.disabled'), false);
    assert.equal(await js(select(composer) + '.value'), '请保留原始文件');
    const correction = await submit('调整标题');
    const approval = select('.approval-actions .btn-primary');
    await exists(control(correction, 'steer'));
    wc.send(
      'pilot:background-updated',
      tasks.list().map((task) => (task.id === resumable.id ? { ...task, id: 'different-execution' } : task))
    );
    await until(() => js('!' + select(control(correction, 'steer'))), 'Hide steering for mismatched replies');
    wc.send('pilot:background-updated', tasks.list());
    await act(correction, 'pause');
    await act(correction, 'edit');
    await type(editor, '标题改成月度汇总');
    await act(correction, 'save');
    await until(() => pending()[0]?.prompt === '标题改成月度汇总', 'Save corrected message');
    const paused = pending()[0];
    assert.equal(paused.hold, 'manual');
    await type(composer, '独立草稿');
    await pasteImage();
    wc.send('pilot:presence', {
      phase: 'approval_needed',
      sessionId: 'A',
      pendingApproval: {
        sessionId: 'A',
        id: 'old-title',
        executionId: resumable.id,
        title: '确认旧标题？',
        detail: '旧标题'
      }
    });
    await until(() => js(approval + ' && !' + approval + '.disabled'), 'Original approval ready');
    const promoted = fixture.delayChange();
    await act(correction, 'steer');
    await until(() => js(approval + '?.disabled'), 'Prevent approval during steering');
    await until(() => !pending().length, 'Remove delivered message from the queue');
    assert.deepEqual(changes.at(-1).input, {
      action: 'steer',
      sessionId: 'A',
      id: correction,
      version: paused.version,
      executionId: resumable.id,
      assistantMessageId: runs[6].answer.id
    });
    wc.send('pilot:presence', { phase: 'planning', sessionId: 'A' });
    await type(composer, '修改中的独立草稿');
    // Hold only the banner callbacks. Even if cleanup cancels a timer, replay
    // the callback as if it had already been queued before the new notice.
    await js(`(() => {
      const schedule = window.setTimeout;
      const callbacks = [];
      window.setTimeout = (callback, ms, ...args) =>
        ms === 2600 ? -callbacks.push(() => callback(...args)) : schedule(callback, ms, ...args);
      window.receiptClock = {
        callbacks,
        expire() {
          callbacks.shift()();
          return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))));
        },
        restore() {
          window.setTimeout = schedule;
          delete window.receiptClock;
        }
      };
    })()`);
    promoted.resolve();
    await until(
      () => js(banner + '?.textContent.includes("当前任务已收到补充")'),
      'Success after last row disappears'
    );
    await until(() => js('receiptClock.callbacks.length === 1'), 'Scheduled first receipt deadline');
    assert.equal(await js(select(composer) + '.value'), '修改中的独立草稿');
    await activate('.attachment-preview button[aria-label^=移除]');
    await exists('.steering-notes li');
    await expectIds();
    const notes = () => runs[6].answer.steeringNotes.map((note) => note.text);
    assert.deepEqual(notes(), ['标题改成月度汇总']);
    console.log(
      'PASS A paused edit reaches the resumed turn by keyboard without disturbing approval or the draft'
    );

    const uncertain = await submit('先只预览');
    fixture.receipts.uncertain = true;
    await act(uncertain, 'steer');
    await exists(control(uncertain, 'check-steering'));
    for (const action of ['steer', 'edit', 'release', 'pause']) {
      assert.equal(await js('!!' + select(control(uncertain, action))), false);
    }
    assert.equal(pending()[0].steeringPending, true);
    fixture.receipts.uncertain = false;
    await act(uncertain, 'check-steering');
    await expectIds();
    await until(() => js(banner + '?.textContent.includes("原任务已收到补充")'), 'Read original receipt');
    await until(() => js('receiptClock.callbacks.length === 2'), 'Scheduled recovered receipt deadline');
    await js('receiptClock.expire()');
    assert.equal(
      await js(banner + '?.textContent'),
      '原任务已收到补充',
      'A stale timeout must not clear the recovered receipt'
    );
    await js('receiptClock.expire()');
    await until(() => js('!' + banner), 'Recovered receipt expires at its own deadline');
    await js('receiptClock.restore()');
    assert.equal(changes.at(-1).input.action, 'checkSteering');
    assert.deepEqual(notes(), ['标题改成月度汇总', '先只预览']);
    assert.equal(runs.length, 7);
    console.log('PASS Checking uncertain queue steering recovers the receipt without a second send');

    const queued = await submit('另一个独立要求');
    await activate('.stop-turn-button');
    await until(() => stopped.length === 2, 'Cancel the resumed attempt');
    assert.deepEqual(stopped, [resumable.id, resumable.id]);
    assert.deepEqual(fixture.stopTargets[1], stopTarget());
    assert.notDeepEqual(fixture.stopTargets[0], fixture.stopTargets[1]);
    runs[6].finish('stopped');
    await until(
      () => pending().some((row) => row.id === queued && row.hold === 'predecessor'),
      'Hold successor'
    );
    assert.equal(runs.length, 7);
    console.log(
      'PASS A stopped task can resume, accept a queued turn, and stop again without changing chats'
    );
    await checkQueueFocus({ win, root, scratch, fixture, js, until, key, type });
  } finally {
    wc.debugger.detach();
    fixture.close();
  }
};

// Mount the same queue with an explicit navigation request. Delay only the IPC replies.
async function checkQueueFocus({ win, root, scratch, fixture, js, until, key, type }) {
  buildSync({
    stdin: {
      contents: `
        import { createRoot } from 'react-dom/client';
        import './src/renderer/workbench/workbench.css';
        import { TurnQueue } from './src/renderer/workbench/components/TurnQueue';
        const root = createRoot(document.querySelector('main'));
        window.reports = [];
        window.edits = 0;
        window.showQueue = (sessionId, summaries, request) => root.render(
          <TurnQueue key={sessionId} sessionId={sessionId} summaries={summaries}
            focusRequest={request}
            onFocusHandled={(target, found) => window.reports.push({ target, found })}
            onEdit={() => window.edits++} />
        );
      `,
      loader: 'tsx',
      resolveDir: root
    },
    jsx: 'automatic',
    bundle: true,
    platform: 'browser',
    outfile: path.join(scratch, 'queue-focus.js')
  });
  const page = path.join(scratch, 'queue-focus.html');
  fs.writeFileSync(
    page,
    '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="queue-focus.css"><main></main><textarea id="draft"></textarea><script src="queue-focus.js"></script>'
  );
  await win.loadFile(page);
  const { tasks, changes, resumes } = fixture;
  const before = [changes.length, resumes.length];
  fixture.enqueue('定位第二条消息', 'B');
  const [first, second] = tasks.getQueuedTurns('B').turns.map(({ id, version }) => ({ id, version }));
  const summaries = (id) => tasks.list().filter((task) => task.sessionId === id && task.status === 'queued');
  const reads = [];
  ipcMain.removeHandler('pilot:get-queued-turns');
  ipcMain.handle('pilot:get-queued-turns', (_e, id) => {
    const { promise, resolve } = Promise.withResolvers();
    const result = tasks.getQueuedTurns(id);
    reads.push(() => resolve(result));
    return promise;
  });
  const show = (id, request, turns = summaries(id)) =>
    js(`showQueue(...${JSON.stringify([id, turns, request])})`);
  const report = async (target, found) => {
    await until(() => js('reports.length'), 'Queue focus result');
    assert.deepEqual(await js('reports.shift()'), { target, found });
  };
  const idle = () =>
    until(
      () => js("document.querySelector('ol')?.getAttribute('aria-busy')==='false'"),
      'Queue details loaded'
    );
  const focused = (target) => js(`document.activeElement===${select(row(target.id))}`);
  await show('B');
  await until(() => reads.length === 1, 'Deferred read');
  await js("document.querySelector('.queue-summary').click()");
  await until(() => js("document.querySelector('ol').hidden"), 'Collapse during read');
  await show('B', second);
  reads.shift()();
  await report(second, true);
  assert.ok(await focused(second));
  assert.ok(
    await js(`(() => {
    const row = document.activeElement;
    const list = row.parentElement;
    return !list.hidden && list.scrollTop>0 && row.getBoundingClientRect().top>=list.getBoundingClientRect().top-1 &&
      getComputedStyle(row).outlineStyle!=='none';
  })()`)
  );
  await key();
  await show('B', first);
  await report(first, true);
  assert.ok(await focused(first));
  await js("document.querySelector('#draft').focus()");
  for (const stale of [
    { ...second, version: 'expired' },
    { ...second, id: 'missing' }
  ]) {
    await show('B', stale);
    await report(stale, false);
  }
  // The summary changed, but the actual details still have an older version.
  const changed = { ...second, version: 'different' };
  const changedRows = summaries('B').map((task) =>
    task.id === second.id ? { ...task, queueVersion: changed.version } : task
  );
  await show('B', changed, changedRows);
  await until(() => reads.length === 1, 'Updated summary read');
  reads.shift()();
  await report(changed, false);
  assert.equal(await js('document.activeElement.id'), 'draft');

  await show('B', second);
  await until(() => reads.length === 1, 'Waiting for target');
  await type('#draft', '不要打断我');
  reads.shift()();
  await report(second, false);
  await idle();
  assert.equal(await js('document.activeElement.id'), 'draft');
  assert.equal(await js('document.querySelector("#draft").value'), '不要打断我');

  await show('B', first, changedRows);
  await until(() => reads.length === 1, 'Leaving pending focus');
  await show('A', first);
  await report(first, false);
  await until(() => reads.length === 2, 'Switched sessions');
  for (const read of reads) read();
  await idle();
  assert.equal(await js('document.activeElement.id'), 'draft');
  assert.deepEqual(await js('[edits,reports]'), [0, []]);
  assert.deepEqual([changes.length, resumes.length], before);
  console.log(
    'PASS Queue navigation expands and focuses only the requested version, respects subsequent input and never modifies a queued turn'
  );
}
