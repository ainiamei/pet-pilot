// Reuse the real workbench bundle from chat-copy and the isolated preload from
// spotlight-dispatch. Document reloads reset both React and the preload sender.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { ipcMain } = require('electron');

module.exports = async function checkDraftRecovery(win, scratch) {
  const wc = win.webContents;
  const js = (source) => wc.executeJavaScript(source);
  const until = async (condition) => {
    for (let i = 0; i < 150; i++) {
      if (await condition()) return;
      await delay(10);
    }
    assert.fail('Draft recovery timed out waiting for ' + String(condition));
  };
  let messages = [];
  const session = (id) => ({
    id,
    title: '会话 ' + id,
    workspaceDir: scratch,
    messages: id === 'a' ? messages : []
  });
  const postedNotes = [];
  const lookedUpNotes = [];
  const lostNote = Promise.withResolvers();
  const lateNote = Promise.withResolvers();
  let lookupNote;
  let steer;
  const sent = [];
  const queried = [];
  const checkpoints = [];
  const flushed = [];
  let archive;
  let loads = 0;
  let rejectSave = false;
  let workspaceDir;
  const initialFlush = Promise.withResolvers();
  const lostResponse = Promise.withResolvers();
  const recovered = Promise.withResolvers();
  const success = { ok: true, persistent: true };
  const missing = { ok: false, notFound: true };
  // Disk JSON omits undefined optional fields that IPC otherwise preserves.
  const serialized = (value) => JSON.parse(JSON.stringify(value));
  const handlers = {
    'pilot:get-init-state': () => ({
      sessions: [session('b'), session('a')],
      ...(workspaceDir && { settings: { workspaceDir, ai: {}, pet: {} } }),
      permissions: { platform: 'win32' }
    }),
    'pilot:claude-commands-list': () => [],
    'pilot:background-tasks': () => [],
    'pilot:load-workbench-drafts': () => {
      loads++;
      return { ...success, archive };
    },
    'pilot:save-workbench-drafts': async (_, value, flush) => {
      const saved = serialized(value);
      if (flush) {
        if (rejectSave) return { ok: false };
        flushed.push(saved);
        if (flushed.length === 1) await initialFlush.promise;
      }
      archive = saved;
      return success;
    },
    'pilot:save-pasted-image': () => ({
      ok: true,
      image: {
        label: '测试截图',
        path: 'first.png',
        preview: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='
      }
    }),
    'pilot:turn-checkpoint-record': (_, input) => checkpoints.push(input),
    'pilot:steer-run': (_, input) => {
      postedNotes.push(serialized(input));
      return steer(input);
    },
    'pilot:steer-receipt': (_, input) => {
      lookedUpNotes.push(serialized(input));
      return lookupNote(input);
    },
    'pilot:send-prompt': (_, input) => {
      sent.push({ input: serialized(input), saved: archive?.drafts.a?.unconfirmed });
      if (sent.length === 1) return lostResponse.promise;
      if (sent.length === 2) return undefined;
      return {
        ok: true,
        sessionId: input.sessionId,
        requestId: input.requestId,
        executionId: 'job-' + sent.length
      };
    },
    'pilot:prompt-receipt': (_, input) => {
      queried.push(serialized(input));
      return queried.length === 1 ? recovered.promise : missing;
    }
  };
  const field = "document.querySelector('.composer-textarea')";
  const primary = "document.querySelector('.composer-actions .btn-primary')";
  const check = "document.querySelector('.check-submission')";
  const title = (id) =>
    until(() => js("document.querySelector('.topbar-title span')?.textContent === '会话 " + id + "'"));
  const show = async (reload = false, expected = reload ? 'a' : 'b') => {
    const before = loads;
    if (reload) {
      const ready = once(wc, 'did-finish-load');
      wc.reload();
      await ready;
    } else await win.loadFile(path.join(scratch, 'chat.html'));
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await js('window.showLiveConversation()');
    await until(() => loads === before + 1);
    if (expected) await title(expected);
  };
  const type = async (text) => {
    await js(field + '.focus();' + field + '.select()');
    await wc.debugger.sendCommand('Input.insertText', { text });
    await until(() => js(field + '.value === ' + JSON.stringify(text)));
  };
  const enter = async () => {
    await js(field + '.focus()');
    for (const type of ['keyDown', 'keyUp']) {
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type,
        key: 'Enter',
        code: 'Enter',
        text: type === 'keyDown' ? '\r' : '',
        windowsVirtualKeyCode: 13
      });
    }
  };
  for (const [channel, handler] of Object.entries(handlers)) ipcMain.handle(channel, handler);
  wc.debugger.attach();
  try {
    win.setSize(850, 720);
    await show();
    await type('保留另一条草稿');
    await until(() => archive?.drafts.b?.prompt === '保留另一条草稿');
    wc.send('pet:command', { type: 'switchWorkbenchTab', tab: 'tasks', sessionId: 'a' });
    await title('a');
    await type('查询报告进度');
    await js(`(() => {
      const data = new DataTransfer();
      data.items.add(new File(['fixture'],'first.png',{type:'image/png'}));
      ${field}.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
    })()`);
    await until(() => js("!!document.querySelector('.attachment-preview')"));
    await enter();
    await until(() => flushed.length > 0 || sent.length > 0);
    assert.equal(sent.length, 0, 'the transport must wait for the confirmed disk write');
    const original = flushed[0].drafts.a.unconfirmed;
    assert.match(original.requestId, /^[a-f0-9-]{36}$/);
    assert.equal(flushed[0].activeId, 'a');
    assert.equal(original.input.sessionId, 'a');
    assert.deepEqual(original.input.attachments, ['first.png']);
    initialFlush.resolve();
    await until(() => sent.length === 1);
    assert.equal(sent[0].input.requestId, original.requestId);
    assert.deepEqual(sent[0].saved, original);
    assert.equal(queried.length, 0);

    // Discard the old renderer while the initial task may already be running.
    await show(true);
    lostResponse.resolve();
    await until(() => queried.length === 1);
    assert.deepEqual(queried[0], { ...original.input, requestId: original.requestId });
    assert.equal(await js(field + '.value'), '查询报告进度');
    assert.ok(await js("!!document.querySelector('.attachment-preview')"));
    const followup = '更新下一份报告';
    await type(followup);
    recovered.resolve({
      ok: true,
      recovered: true,
      requestId: original.requestId,
      sessionId: 'a',
      executionId: 'original',
      status: 'completed',
      session: session('a')
    });
    await until(() => archive?.drafts.a?.prompt === followup && !archive.drafts.a.unconfirmed);
    await until(() => js("!document.querySelector('.attachment-preview, .check-submission')"));
    assert.equal(await js(field + '.value'), followup);
    assert.equal(archive.drafts.b.prompt, '保留另一条草稿');
    assert.equal(sent.length, 1);
    assert.equal(checkpoints.length, 1);
    console.log(
      'PASS Reload checks the flushed request without sending and consumes only the acknowledged revision and image'
    );

    await enter();
    await until(() => sent.length === 2 && queried.length === 2);
    await until(() => js(check + '?.disabled === false'));
    const oldId = sent[1].input.requestId;
    assert.equal(sent[1].saved.requestId, oldId);
    assert.notEqual(oldId, original.requestId);
    await show(true);
    await until(() => queried.length === 3);
    await until(() => js(check + '?.disabled === false && ' + primary + '.disabled === false'));
    assert.match(await js(check + '.innerText'), /只查结果/);
    await js(check + '.click()');
    await until(() => queried.length === 4);
    await until(() => js(check + '?.disabled === false && ' + primary + '.disabled === false'));
    assert.equal(sent.length, 2);
    assert.equal(checkpoints.length, 2);
    assert.equal(await js(field + '.value'), followup);
    assert.equal(archive.drafts.a.unconfirmed.requestId, oldId);
    await js(primary + '.click()');
    await until(() => sent.length === 3 && !archive.drafts.a);
    assert.deepEqual(sent[2].input, sent[1].input);
    assert.deepEqual(
      queried.slice(1).map((item) => item.requestId),
      [oldId, oldId, oldId, oldId]
    );
    assert.equal(checkpoints.length, 2);
    await until(() => js(field + ".value === ''"));
    await type(followup);
    await enter();
    await until(() => sent.length === 4 && !archive.drafts.a);
    const repeat = sent[3].input;
    assert.notEqual(repeat.requestId, oldId);
    assert.deepEqual({ ...repeat, requestId: oldId }, sent[1].input);
    assert.equal(repeat.requestId, sent[3].saved.requestId);
    assert.equal(checkpoints.length, 3);
    assert.equal(queried.length, 5);
    await until(() => js(field + ".value === ''"));
    assert.equal(archive.drafts.b.prompt, '保留另一条草稿');
    console.log(
      'PASS Missing receipts require an explicit retry using the saved ID, then identical new messages get fresh IDs'
    );

    rejectSave = true;
    await type('保存失败时不要发送');
    await enter();
    await until(() => js("document.querySelector('.composer-feedback')?.innerText.includes('保存失败')"));
    assert.equal(await js(field + '.value'), '保存失败时不要发送');
    assert.equal(sent.length, 4);
    assert.equal(checkpoints.length, 3);
    wc.send('pet:command', { type: 'switchWorkbenchTab', tab: 'tasks', sessionId: 'b' });
    await title('b');
    assert.equal(await js(field + '.value'), '保留另一条草稿');
    console.log('PASS Failed pre-send persistence leaves both drafts intact without creating a new task');

    rejectSave = false;
    workspaceDir = path.join(scratch, 'new-project');
    archive = {
      activeId: 'draft-131',
      drafts: {
        'draft-131': {
          prompt: '只在原项目中生成报告',
          mode: 'plan',
          workspaceDir: scratch,
          images: [],
          attachments: []
        },
        b: { prompt: '会话里的内容', mode: 'chat', attachments: [], images: [] }
      }
    };
    await show(true, null);
    await until(() => js("document.querySelector('.draft-warning')?.innerText.includes('工作目录已更改')"));
    assert.equal(await js(field + '.value'), '只在原项目中生成报告');
    assert.equal(await js(primary + '.disabled'), true);
    await enter();
    assert.equal(sent.length, 4);
    await js("document.querySelector('.draft-warning button').click()");
    await until(() => archive.drafts['draft-131']?.workspaceDir === workspaceDir);
    assert.equal(await js(primary + '.disabled'), false);
    await js("document.querySelector('.draft-clear').focus()");
    assert.ok(await js("document.activeElement === document.querySelector('.draft-clear')"));
    for (const type of ['keyDown', 'keyUp']) {
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type,
        key: 'Enter',
        code: 'Enter',
        text: type === 'keyDown' ? '\r' : '',
        windowsVirtualKeyCode: 13
      });
    }
    await until(() => !archive.drafts['draft-131'] && !archive.activeId);
    assert.equal(archive.drafts.b.prompt, '会话里的内容');
    assert.equal(await js(field + '.value'), '');
    assert.ok(await js("document.activeElement === document.querySelector('.composer-textarea')"));
    wc.send('pet:command', { type: 'switchWorkbenchTab', tab: 'tasks', sessionId: 'b' });
    await title('b');
    assert.equal(await js(field + '.value'), '会话里的内容');
    assert.equal(sent.length, 4);
    console.log(
      'PASS Restoring in a different workspace requires user review, and clearing one draft preserves the other'
    );

    // Exercise the actual renderer -> preload -> archive handoff. A renderer reload
    // loses the first IPC response, while the original turn finishes in the background.
    workspaceDir = scratch;
    const turn = (id, runStatus) => [
      { id: 'user-' + id, role: 'user', content: '整理资料 ' + id },
      {
        id,
        role: 'assistant',
        executionId: 'job-' + id,
        content: runStatus === 'running' ? '' : '处理结束',
        runStatus,
        acceptsSteering: runStatus === 'running'
      }
    ];
    const receipt = ({ sessionId, assistantMessageId, requestId }) => ({
      ok: true,
      sessionId,
      assistantMessageId,
      requestId,
      active: false,
      queued: 0,
      recovered: true,
      applied: true
    });
    const panel = "document.querySelector('.steering-receipts')";
    const retry =
      "Array.from(document.querySelectorAll('.steering-receipts button')).find(b=>b.textContent==='重试原补充')";
    const missingNote = { ok: false, notFound: true, error: '原任务未查到这条补充' };
    const promptCounts = () => [sent.length, queried.length, checkpoints.length];
    const originalCounts = promptCounts();
    const noNextTurn = () => {
      assert.deepEqual(
        promptCounts(),
        originalCounts,
        'a pending correction cannot submit, look up or checkpoint a new prompt'
      );
    };
    messages = turn('original', 'running');
    wc.send('pilot:session-updated', session('a'));
    wc.send('pet:command', { type: 'switchWorkbenchTab', tab: 'tasks', sessionId: 'a' });
    await title('a');
    await until(() => js(primary + ".innerText.includes('补充当前任务')"));
    await type('请保留原始数据');
    steer = () => lostNote.promise;
    await enter();
    await until(() => postedNotes.length === 1);
    const firstNote = postedNotes[0];
    const draft = flushed.at(-1).drafts.a;
    assert.deepEqual(draft.pendingSteering, [{ request: firstNote, promptRevision: draft.promptRevision }]);
    assert.equal(firstNote.assistantMessageId, 'original');
    assert.equal(firstNote.instruction, draft.prompt);
    assert.deepEqual(archive.drafts.a, draft);
    messages = turn('original', 'completed');
    lookupNote = receipt;
    await show(true);
    lostNote.resolve({ ok: false, error: '旧窗口已关闭' });
    await until(() => lookedUpNotes.length === 1 && !archive.drafts.a);
    await until(() => js(field + ".value==='' && !" + panel));
    assert.deepEqual(lookedUpNotes, [firstNote]);
    assert.equal(postedNotes.length, 1);
    assert.equal(archive.drafts.b.prompt, '会话里的内容');
    noNextTurn();
    console.log(
      'PASS Reload recovers a completed turn by its original steering ID and consumes only its saved prompt'
    );

    const reloadPending = async (instruction, lookup, revision = draft.promptRevision) => {
      const request = { ...firstNote, requestId: randomUUID(), instruction };
      const { promptRevision } = draft;
      archive.drafts.a = {
        ...draft,
        prompt: instruction,
        promptRevision: revision,
        pendingSteering: [{ request, promptRevision }]
      };
      archive.activeId = 'a';
      const before = lookedUpNotes.length;
      lookupNote = lookup;
      await show(true);
      await until(() => lookedUpNotes.length === before + 1);
      assert.deepEqual(lookedUpNotes.at(-1), request);
      return request;
    };
    const slow = await reloadPending('恢复上一项要求', () => lateNote.promise);
    await until(() => js(panel + "?.innerText.includes('正在核对')"));
    await type('核对过程中输入的新内容');
    lateNote.resolve(receipt(slow));
    await until(
      () => archive.drafts.a?.prompt === '核对过程中输入的新内容' && !archive.drafts.a.pendingSteering
    );
    assert.equal(await js(field + '.value'), '核对过程中输入的新内容');
    assert.equal(postedNotes.length, 1);
    noNextTurn();
    const repeated = await reloadPending('相同文字的新草稿', receipt, draft.promptRevision + 1);
    await until(() => archive.drafts.a?.prompt === repeated.instruction && !archive.drafts.a.pendingSteering);
    assert.equal(await js(field + '.value'), repeated.instruction);
    assert.equal(postedNotes.length, 1);
    noNextTurn();
    console.log(
      'PASS A late steering receipt preserves new edits, even when the new revision has identical text'
    );

    messages = [...turn('original', 'failed'), ...turn('other', 'running')];
    const notApplied = await reloadPending('旧任务中未生效的补充', (request) => ({
      ...receipt(request),
      applied: false
    }));
    await until(() => js(panel + ' && !' + primary + '.disabled'));
    const beforeCheck = lookedUpNotes.length;
    await enter();
    await until(() => lookedUpNotes.length === beforeCheck + 1);
    await until(() => js(panel + ' && !' + primary + '.disabled'));
    assert.deepEqual(lookedUpNotes.at(-1), notApplied);
    assert.equal(postedNotes.length, 1);
    assert.equal(await js(field + '.value'), notApplied.instruction);
    noNextTurn();
    const restoreMissing = async (instruction) => {
      messages = turn('original', 'running');
      const note = await reloadPending(instruction, () => missingNote);
      await until(() => js(retry + '?.disabled===false'));
      assert.match(await js(panel + '.innerText'), /未查到/);
      assert.equal(await js(field + '.value'), instruction);
      assert.deepEqual(archive.drafts.a.pendingSteering[0].request, note);
      return note;
    };
    const verifyEnterChecksOnly = async (note) => {
      const before = lookedUpNotes.length;
      const writes = postedNotes.length;
      await enter();
      await until(() => lookedUpNotes.length === before + 1);
      await until(() => js(panel + "?.innerText.includes('未查到') && !" + primary + '.disabled'));
      assert.deepEqual(lookedUpNotes.at(-1), note);
      assert.equal(postedNotes.length, writes);
      assert.deepEqual(archive.drafts.a.pendingSteering[0].request, note);
      noNextTurn();
    };
    const missingRequest = await restoreMissing('请按编号整理');
    await verifyEnterChecksOnly(missingRequest);
    assert.equal(postedNotes.length, 1);
    steer = ({ sessionId, assistantMessageId, requestId }) => ({
      ok: true,
      sessionId,
      assistantMessageId,
      requestId,
      active: true,
      queued: 1
    });
    await js(retry + '.click()');
    await until(() => postedNotes.length === 2 && !archive.drafts.a);
    await until(() => js(field + ".value==='' && !" + panel));
    assert.deepEqual(postedNotes.at(-1), missingRequest);
    noNextTurn();
    console.log(
      'PASS Enter only checks a missing steering receipt, while explicit retry reuses the exact ID on the live turn'
    );

    const refused = await restoreMissing('只在本轮有效');
    steer = () => ({ ok: false, error: '原任务已结束' });
    await js(retry + '.click()');
    await until(() => js("document.querySelector('.composer-feedback')?.innerText.includes('原任务已结束')"));
    assert.equal(postedNotes.length, 3);
    assert.deepEqual(postedNotes.at(-1), refused);
    for (const history of [
      turn('original', 'failed'),
      [...turn('original', 'completed'), ...turn('different', 'running')]
    ]) {
      messages = history;
      wc.send('pilot:session-updated', session('a'));
      const expected = history.at(-1).id === 'different' ? '整理资料 different' : '处理结束';
      await until(() => js('document.body.innerText.includes(' + JSON.stringify(expected) + ')'));
      await verifyEnterChecksOnly(refused);
      assert.equal(await js('Boolean(' + retry + ')'), false);
      assert.equal(await js(field + '.value'), refused.instruction);
    }
    assert.equal(postedNotes.length, 3);
    noNextTurn();
    console.log(
      'PASS Failed retries remain attached to the original reply after termination and cannot steer a different task'
    );
  } finally {
    lostNote.resolve();
    lateNote.resolve();
    initialFlush.resolve();
    lostResponse.resolve();
    recovered.resolve(missing);
    wc.debugger.detach();
    for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel);
  }
};
