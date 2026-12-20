// The chat-copy fixture builds the actual workbench bundle. Exercise its native
// selection, draft archive, and preload without touching the system clipboard.
const assert = require('node:assert/strict');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { ipcMain } = require('electron');
const { buildSync } = require('esbuild');

module.exports = async function checkMessageQuotes(win, scratch, copied) {
  // Validate the exact offsets captured by Chromium with the production main-process parser.
  const bundle = path.join(scratch, 'message-quotes.cjs');
  buildSync({
    entryPoints: [path.resolve(__dirname, '../src/main/agent/sourceReferences.ts')],
    bundle: true,
    platform: 'node',
    outfile: bundle
  });
  const { sourceQuoteContext } = require(bundle);
  const wc = win.webContents;
  const js = (script) => wc.executeJavaScript(script);
  const until = async (condition) => {
    for (let i = 0; i < 150; i++) {
      if (await (typeof condition === 'string' ? js(condition) : condition())) return;
      await delay(15);
    }
    assert.fail(
      'Missing quote state ' + String(condition) + '\n' + (await js('document.body.innerText.slice(-450)'))
    );
  };
  const field = "document.querySelector('.composer-textarea')";
  const action = 'button[aria-label="引用选中内容"]';
  const chip = '.composer-source-quote[data-quote-kind="message"]';
  const sentChip = '.sent-source-quote[data-quote-kind="message"]';
  const get = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const count = (n) => until('document.querySelectorAll(' + JSON.stringify(chip) + ').length===' + n);
  const click = (selector) => js(get(selector) + '.click()');
  const preview = async (selector, expected) => {
    await click(selector + ' .quote-label');
    await until(get(selector + ' .quote-preview pre') + '?.textContent===' + JSON.stringify(expected));
  };
  const enter = async (selector) => {
    await until('!!' + get(selector));
    await js(get(selector) + '.focus()');
    assert.ok(await js('document.activeElement===' + get(selector)));
    for (const type of ['keyDown', 'keyUp']) {
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type,
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        text: type === 'keyDown' ? '\r' : ''
      });
    }
  };
  const select = async (start, end = start) => {
    // Select backwards across inline formatting, including selections spanning two messages.
    await js(
      'document.activeElement.blur();getSelection().setBaseAndExtent(' +
        get(end) +
        '.firstChild,' +
        get(end) +
        '.firstChild.length,' +
        get(start) +
        '.firstChild,0)'
    );
    await until('!!' + get('.chat-copy-selection'));
  };
  const show = async () => {
    await win.loadFile(path.join(scratch, 'chat.html'));
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await js('window.showLiveConversation()');
    await until('!!' + get('[data-message-id="reply"] .md-code-pre code'));
  };
  const session = {
    id: 'first',
    title: '原会话',
    workspaceDir: scratch,
    messages: [
      { id: 'ask', role: 'user', content: 'expanded internal prompt', originalPrompt: '请核对含税金额' },
      {
        id: 'reply',
        role: 'assistant',
        runStatus: 'running',
        content:
          '<think>内部内容</think>核对🌙 税额。\n\n仅 **核对🌙** [税额](https://example.invalid/hidden) 和小计。\n\n' +
          '```js\nconst n = "<tag>";\n\n  return n;\n```'
      }
    ]
  };
  const requests = [];
  const receipt = Promise.withResolvers();
  const success = { ok: true, persistent: true };
  let archive;
  const handlers = {
    'pilot:get-init-state': () => ({
      sessions: [session, { id: 'second', title: '空会话', messages: [] }],
      permissions: { platform: process.platform }
    }),
    'pilot:claude-commands-list': () => [],
    'pilot:background-tasks': () => [],
    'pilot:load-workbench-drafts': () => ({ ...success, archive }),
    'pilot:save-workbench-drafts': (_, value) => {
      archive = JSON.parse(JSON.stringify(value));
      return success;
    },
    'pilot:turn-checkpoint-record': () => true,
    'pilot:save-pasted-image': () => ({
      ok: true,
      image: {
        label: '截图',
        path: 'screenshot.png',
        preview: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='
      }
    }),
    'pilot:send-prompt': (_, input) => {
      requests.push(input);
      return receipt.promise;
    }
  };
  const original = '.msg-user > div:first-child';
  const argument = '.md-content strong';
  const link = '.md-content a';
  const question = '请解释这两段。';
  const code = 'const n = "<tag>";\n\n  return n;';
  for (const [name, handler] of Object.entries(handlers)) ipcMain.handle(name, handler);
  wc.debugger.attach();
  try {
    win.setSize(850, 740);
    await show();
    await js(field + '.focus()');
    await wc.debugger.sendCommand('Input.insertText', { text: question });
    await until(() => archive?.drafts.first?.prompt === question);

    await js(`(() => {
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File(['image'], 'screenshot.png', {type:'image/png'}));
      ${field}.dispatchEvent(new ClipboardEvent('paste', {clipboardData, bubbles:true, cancelable:true}));
    })()`);
    await until("!!document.querySelector('.attachment-preview')");

    await select(original, argument);
    assert.equal(await js('!!' + get(action)), false, 'Keep cross-message drag available only for copying');
    await select(original);
    await until('!!' + get(action));
    await enter(action);
    await count(1);
    await until('document.activeElement===' + field);
    await preview(chip, session.messages[0].originalPrompt);
    await until(() => archive.drafts.first.sourceQuotes?.length === 1);
    const userContext = sourceQuoteContext(session, archive.drafts.first.sourceQuotes);
    assert.ok(userContext.includes(session.messages[0].originalPrompt));
    assert.doesNotMatch(userContext, /expanded internal prompt/);
    await click(chip + ' .source-remove');
    await count(0);
    assert.equal(await js(field + '.value'), question);
    assert.equal(requests.length, 0);

    await select(argument, link);
    await until('!!' + get(action));
    const before = copied.length;
    await click('.chat-copy-selection');
    await until(() => copied.length > before);
    assert.deepEqual(copied.slice(before), ['核对🌙 税额']);
    assert.equal(await js('String(getSelection())'), '核对🌙 税额');
    const response = session.messages[1];
    response.content += '\n\n新增尾段';
    response.runStatus = 'completed';
    wc.send('pilot:session-updated', session);
    await until('!!' + get('.resume-markdown'));
    assert.equal(await js('String(getSelection())'), '核对🌙 税额');
    const point = await js(`(() => {
      const rect = ${get(action)}.getBoundingClientRect();
      return { x:rect.left + rect.width/2, y:rect.top + rect.height/2 };
    })()`);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
        type,
        ...point,
        button: 'left',
        buttons: type === 'mousePressed' ? 1 : 0,
        clickCount: 1
      });
    }
    await count(1);
    await preview(chip, '核对🌙 税额');
    await click(chip + ' .quote-label');
    await until(get('.md-content') + '.textContent.includes("新增尾段")');

    // An equal-length replacement must not silently substitute the new snippet
    // for the one still visible in the pinned selection.
    await select('.md-code-pre code');
    await until('!!' + get(action));
    const changed = structuredClone(session);
    changed.messages[1].content = response.content.replace('<tag>', '<new>');
    wc.send('pilot:session-updated', changed);
    await until('!!' + get('.resume-markdown'));
    await click(action);
    await until("document.querySelector('.topbar-title .phase-badge')?.textContent.includes('重新选择')");
    await count(1);
    await js('getSelection().removeAllRanges()');
    await until(get('.md-code-pre code') + '.textContent.includes("<new>")');
    wc.send('pilot:session-updated', session);
    await until(get('.md-code-pre code') + '.textContent.includes("<tag>")');
    await select('.md-code-pre code');
    await until('!!' + get(action));
    await click(action);
    await count(2);
    await until(() => archive.drafts.first.sourceQuotes?.length === 2);
    const saved = archive.drafts.first.sourceQuotes;
    for (const quote of saved) {
      assert.equal(quote.kind, 'message');
      assert.equal(quote.sessionId, 'first');
      assert.equal(quote.messageId, 'reply');
      assert.equal(quote.role, 'assistant');
      assert.match(quote.digest, /^[a-f0-9]{64}$/);
    }
    assert.doesNotMatch(JSON.stringify(archive), /核对|税额|内部内容|hidden|const n/);
    assert.equal(requests.length, 0, 'Quoting must not send');
    wc.send('pet:command', { type: 'switchWorkbenchTab', tab: 'tasks', sessionId: 'second' });
    await until(get('.topbar-title span') + '?.textContent==="空会话"');
    await count(0);
    assert.equal(await js(field + '.value'), '');
    wc.send('pet:command', { type: 'switchWorkbenchTab', tab: 'tasks', sessionId: 'first' });
    await count(2);
    await until(() => archive.activeId === 'first');

    win.setSize(390, 710);
    await show();
    await js("document.documentElement.dataset.theme='dark'");
    await count(2);
    await select(argument, link);
    await until('!!' + get(action));
    assert.ok(
      await js(`(() => {
      const buttons=Array.from(document.querySelectorAll('.chat-selection-actions button'));
      return buttons.length===2 && buttons.every(button => {
        const rect=button.getBoundingClientRect();
        return rect.width>=24 && rect.height>=24 && rect.left>=0 && rect.right<=innerWidth &&
          document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)?.closest('button')===button;
      });
    })()`),
      'Both actions are visible and reachable in a narrow dark window'
    );
    await js('getSelection().removeAllRanges()');
    await preview(chip + ':nth-child(2)', code);
    assert.equal(await js(field + '.value'), question);
    assert.ok(
      await js(
        "Array.from(document.querySelectorAll('.draft-quotes button')).every(button=>{const box=button.getBoundingClientRect();return box.width>=24 && box.left>=0 && box.right<=innerWidth;})"
      )
    );
    const locateCode = chip + ':nth-child(2) .quote-locate';
    await enter(locateCode);
    await until(`(() => {
      const range = CSS.highlights.get('chat-find-active')?.values().next().value;
      if (!range || range.toString()!==${JSON.stringify(code)} ||
        !document.querySelector('.md-code-pre code')?.contains(range.startContainer)) return false;
      const rect = range.getClientRects()[0];
      const viewport = document.querySelector('.chat-scroll').getBoundingClientRect();
      return rect.width>0 && rect.top>=viewport.top-1 && rect.bottom<=viewport.bottom+1;
    })()`);
    await until('document.activeElement===' + get('.chat-find-return'));
    for (const type of ['keyDown', 'keyUp']) {
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type,
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27
      });
    }
    await until(
      'document.activeElement===' + get(locateCode) + ' && !CSS.highlights.has("chat-find-active")'
    );
    assert.equal(await js(field + '.value'), question);
    await enter('.composer-textarea');
    await until(() => requests.length > 0);
    const [submission] = requests;
    assert.equal(submission.prompt, question);
    assert.equal(submission.sessionId, 'first');
    assert.deepEqual(submission.attachments, ['screenshot.png']);
    assert.deepEqual(submission.sourceQuotes, saved);
    const context = sourceQuoteContext(session, submission.sourceQuotes);
    assert.deepEqual(JSON.parse(context.slice(context.indexOf('\n') + 1)), [
      { role: 'assistant', text: '核对🌙 税额' },
      { role: 'assistant', text: code }
    ]);
    assert.throws(() => sourceQuoteContext(changed, submission.sourceQuotes), /原文/);
    assert.deepEqual(archive.drafts.first.unconfirmed.input.sourceQuotes, saved);
    await count(2);
    receipt.resolve({ ok: true, sessionId: 'first', executionId: 'job', requestId: submission.requestId });
    await count(0);
    await until(field + '.value===""');
    assert.equal(await js("!!document.querySelector('.attachment-preview')"), false);
    // Duplicate the exact phrase in other turns and earlier in the same answer.
    // The original will be a virtual placeholder when its quote is opened.
    for (let i = 0; i < 104; i++) {
      session.messages.push({
        id: 'middle-' + i,
        role: i % 2 ? 'assistant' : 'user',
        content: '核对🌙 税额 ' + i
      });
    }
    session.messages.push({
      id: 'followup',
      role: 'user',
      executionId: 'job',
      content: question,
      sourceQuotes: saved
    });
    for (let i = 0; i < 32; i++) {
      session.messages.push({
        id: 'tail-' + i,
        role: i % 2 ? 'user' : 'assistant',
        content: '后续内容 ' + i
      });
    }
    wc.send('pilot:session-updated', session);
    const tail = get('[data-message-id="tail-31"]');
    const followup = get('[data-message-id="followup"]');
    await until('!!' + tail);
    await js(tail + '.scrollIntoView({block:"end",behavior:"instant"})');
    await until(followup + '.getAttribute("aria-hidden")==="true"');
    await js(followup + '.scrollIntoView({block:"center",behavior:"instant"})');
    await until('!!' + get(sentChip));
    await preview(sentChip, '核对🌙 税额');
    assert.equal(await js('!!' + get(sentChip + ' .source-remove')), false);
    const locate = sentChip + ' .quote-locate';
    await until('!!' + get('[data-message-id="reply"][aria-hidden="true"]'));
    const neighbor = get('[data-message-id="tail-0"]');
    await until(neighbor + '.getAttribute("aria-hidden")!=="true"');
    await enter(locate);
    await until(neighbor + '.getAttribute("aria-hidden")==="true"');
    await until(`(() => {
      const range = CSS.highlights.get('chat-find-active')?.values().next().value;
      if (!range || range.toString()!=='核对🌙 税额') return false;
      if (!document.querySelector('[data-message-id="reply"] strong')?.contains(range.startContainer)) return false;
      const rect=range.getBoundingClientRect();
      const viewport=document.querySelector('.chat-scroll').getBoundingClientRect();
      return rect.width>0 && rect.top>=viewport.top-1 && rect.bottom<=viewport.bottom+1;
    })()`);
    assert.equal(await js('String(getSelection())'), '');
    await until(get('.chat-find-return') + '?.textContent.trim()==="返回引用"');
    await until('document.activeElement===' + get('.chat-find-return'));
    await enter('.chat-find-return');
    await until(`(()=>{
      const button=${get(locate)};
      if(!button || document.activeElement!==button || CSS.highlights.has('chat-find-active')) return false;
      const rect=button.getBoundingClientRect();
      return document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)?.closest('button')===button;
    })()`);
    // Keep the history preview mounted after the highlight unpins the row.
    await js('new Promise(resolve => requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
    assert.equal(await js('document.activeElement===' + get(locate)), true);
    console.log(
      'PASS Locating a quoted duplicate highlights the exact virtualized source and returns to the original preview'
    );
    response.content = response.content.replace('[税额]', '[折扣]');
    wc.send('pilot:session-updated', session);
    await until('!!' + get(sentChip + ' .quote-preview [role="alert"]'));
    assert.equal(await js('!!' + get(sentChip + ' .quote-preview pre')), false);
    assert.equal(requests.length, 1);
    console.log(
      'PASS Selected chat text survives streaming, copy, draft reload and one acknowledged follow-up without duplicating content'
    );
  } finally {
    receipt.resolve();
    wc.debugger.detach();
    for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel);
  }
};
