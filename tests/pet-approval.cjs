const assert = require('node:assert/strict');
const { ipcMain } = require('electron');

module.exports = async function checkPetApproval(wc, until, copied, opened) {
  const js = (code) => wc.executeJavaScript(code);
  const wait = (expression) => until(() => js(expression));
  const decisions = [];
  const gestures = [];
  const menus = [];
  const seen = {
    'pet:drag-start': () => gestures.push('drag'),
    'pet:set-focusable': (_event, value) => gestures.push(value),
    'pet:context-menu': () => gestures.push('canvas')
  };
  const context = (event, params) => {
    event.preventDefault();
    menus.push(params.selectionText);
  };
  for (const [topic, listener] of Object.entries(seen)) ipcMain.on(topic, listener);
  ipcMain.handle('pilot:resolve-approval', (_event, input) => {
    const receipt = Promise.withResolvers();
    decisions.push({ input, ...receipt });
    return receipt.promise;
  });
  wc.on('context-menu', context);
  wc.debugger.attach();
  const cdp = (method, args) => wc.debugger.sendCommand(method, args);
  const mouse = (type, point, button = 'left') =>
    cdp('Input.dispatchMouseEvent', {
      type,
      button,
      ...point,
      clickCount: 1,
      buttons: type === 'mouseReleased' ? 0 : button === 'left' ? 1 : 2
    });
  const enter = async (id) => {
    await js(`document.getElementById('${id}').focus()`);
    for (const type of ['keyDown', 'keyUp']) {
      await cdp('Input.dispatchKeyEvent', {
        type,
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        text: type === 'keyDown' ? '\r' : ''
      });
    }
  };
  const select = async (selector, expected, presence) => {
    const rect = await js(`(() => {
      const node = document.querySelector('${selector}').firstChild;
      const range = document.createRange();
      range.setStart(node,0);
      range.setEnd(node,${expected.length});
      const {left,right,top,bottom}=range.getBoundingClientRect();
      return {left:left+1,right:right-1,y:(top+bottom)/2};
    })()`);
    const { left, right, y } = rect;
    await mouse('mousePressed', { x: left, y });
    await mouse('mouseMoved', { x: right, y });
    await mouse('mouseReleased', { x: right, y });
    assert.equal(await js('String(getSelection())'), expected, selector);
    // Use recording badge visibility as an independent acknowledgement of the update.
    wc.send('pilot:presence', { ...presence, isRecordingDemo: true });
    await wait("!document.querySelector('#rec-badge').classList.contains('hidden')");
    assert.equal(await js('String(getSelection())'), expected, 'Selection lost on repeated presence');
    assert.equal(await js("document.queryCommandEnabled('copy')"), true);
    wc.send('pilot:presence', presence);
    await wait("document.querySelector('#rec-badge').classList.contains('hidden')");
    return { x: (left + right) / 2, y };
  };
  const approval = (id) => ({
    sessionId: 'session-' + id,
    phase: 'approval_needed',
    statusText: '等待核对',
    pendingApproval: {
      id,
      title: '确认更新 ' + id,
      detail: '请确认这项操作\n输入 <原文> & 公式',
      sessionId: 'session-' + id
    }
  });
  const show = async (id) => {
    const data = approval(id);
    wc.send('pilot:presence', data);
    await wait(
      `!card.classList.contains('hidden') && title.textContent === ${JSON.stringify(data.pendingApproval.title)}`
    );
    return data;
  };
  const checkSpeech = async () => {
    // Control only timers inside this disposable renderer. The mouse, DOM
    // selection, keyboard, preload and copy requests are real.
    await js(`
      const bubble = document.querySelector('#speech-bubble');
      const speech = document.querySelector('#speech-text');
      const speechClock = (() => {
        const set = window.setTimeout, clear = window.clearTimeout;
        const timers = new Map();
        let now = 0, id = 0;
        window.setTimeout = (callback, delay, ...args) => {
          timers.set(--id, { end: now + delay, run: () => callback(...args) });
          return id;
        };
        window.clearTimeout = token => {
          if (!timers.delete(token)) clear(token);
        };
        return {
          advance(ms) {
            now += ms;
            for (const [token, timer] of [...timers]) {
              if (timer.end <= now && timers.delete(token)) timer.run();
            }
            return !bubble.classList.contains('hidden');
          },
          restore() {
            window.setTimeout = set;
            window.clearTimeout = clear;
          }
        };
      })();
    `);
    const advance = (ms) => js(`speechClock.advance(${ms})`);
    const speak = async (text) => {
      wc.send('pet:command', { type: 'speak', text });
      await wait(`speech.textContent === ${JSON.stringify(text)} && !bubble.classList.contains('hidden')`);
    };
    const move = (point) => cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    const outside = { x: 1, y: 1 };
    const message = '气泡选区可以直接复制。';
    try {
      await speak(message);
      const point = await js(`(() => {
        const { x, y, height } = speech.getBoundingClientRect();
        return { x:x+1, y:y+height/2 };
      })()`);
      await move(point);
      assert.ok(await advance(8600), 'Closing timer interrupted hover');
      await mouse('mousePressed', point);
      await mouse('mouseMoved', outside);
      assert.ok(await advance(8600), 'Closing timer interrupted a drag outside the bubble');
      await mouse('mouseReleased', outside);
      await js('getSelection().removeAllRanges()');
      await select('#speech-text', '气泡选区', { phase: 'idle' });
      const button = await js(`(() => {
        const { x, y, width, height } = document.querySelector('#speech-copy-btn').getBoundingClientRect();
        return { x:x+width/2, y:y+height/2 };
      })()`);
      const before = copied.length;
      await mouse('mousePressed', button);
      await mouse('mouseReleased', button);
      await until(() => copied.length === before + 1);
      assert.equal(copied[before], '气泡选区');
      assert.equal(await js('String(getSelection())'), '气泡选区');
      await move(outside);
      assert.ok(await advance(8400));
      await js('document.dispatchEvent(new ClipboardEvent("copy"))');
      assert.ok(await advance(1000), 'Native copy must get a fresh reading interval');
      assert.equal(await advance(7600), false, 'A stale selection must not pin the bubble');

      await speak('键盘可以复制完整气泡。');
      await enter('speech-copy-btn');
      await until(() => copied.length === before + 2);
      assert.equal(copied[before + 1], '键盘可以复制完整气泡。');
      assert.ok(await advance(8600), 'Keyboard focus should keep the bubble open');
      await js("document.querySelector('#speech-copy-btn').blur()");
      assert.equal(await advance(8600), false);

      const longText = '长文本复制需要滚动阅读。'.repeat(24);
      await speak('先读上一条回复。'.repeat(40));
      assert.ok(await js('(speech.scrollTop = 100, speech.scrollTop > 0)'));
      await speak(longText);
      assert.equal(await js('speech.scrollTop'), 0, 'A new message must start at its first line');
      const rows = await js('speech.clientHeight / parseFloat(getComputedStyle(speech).lineHeight)');
      assert.ok(Math.abs(rows - Math.round(rows)) < 0.05, 'Show whole lines before scrolling');
      await select('#speech-text', '长文本复制', { phase: 'idle' });
      await move(outside);
      assert.equal(await advance(8600), false, 'Mouse focus on scrollable text must not pin it');
      await speak(longText);
      await enter('speech-copy-btn');
      await until(() => copied.length === before + 3);
      assert.equal(copied[before + 2], longText, 'A second reply must not inherit the first selection');
      await js("window.dispatchEvent(new Event('blur'))");
      assert.equal(await advance(8600), false, 'Losing the window must release focus');

      await speak('上一条');
      assert.ok(await advance(8000));
      await speak('下一条');
      assert.ok(await advance(1000), 'An older timer must not dismiss a newer reply');
      await move(
        await js('(() => { const { x, y } = speech.getBoundingClientRect(); return { x:x+1,y:y+1 }; })()')
      );
      assert.equal(await advance(61000), false, 'Abandoned hover must expire');
      await move(outside);
      wc.send('pilot:presence', {
        phase: 'awaiting_user',
        sessionId: 'takeover',
        takeoverMessageId: 'login'
      });
      await wait("!document.querySelector('#bubble-takeover-resume').classList.contains('hidden')");
      assert.ok(await advance(61000), 'The active login request has no dismissal timer');
      wc.send('pilot:presence', { phase: 'idle' });
      await wait("bubble.classList.contains('hidden')");
      console.log('PASS Pet speech survives hover, drag, selection copy and keyboard focus, then expires');
    } finally {
      await js('speechClock.restore()');
    }
  };
  try {
    await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
    await js(`
      const card = document.querySelector('#approval-card');
      const title = document.querySelector('#appr-title');
      const notice = document.querySelector('#appr-notice');
      const allow = () => card.querySelector('#appr-allow-btn');
      const deny = () => card.querySelector('#appr-deny-btn');
    `);
    await checkSpeech();
    const running = { sessionId: 'live', phase: 'coding', statusText: '当前正在核对文件内容。' };
    wc.send('pilot:presence', running);
    await wait("document.querySelector('#agent-status-text').textContent.includes('正在核对')");
    await select('#agent-status-text', '当前正在', running);
    const before = copied.length;
    await enter('agent-copy-btn');
    await until(() => copied.length === before + 1);
    assert.equal(copied[before], running.statusText);

    const first = await show('first');
    await select('#appr-title', '确认更新', first);
    const point = await select('#appr-detail', '请确认这项', first);
    await mouse('mousePressed', point, 'right');
    await mouse('mouseReleased', point, 'right');
    await until(() => menus.length > 0);
    assert.deepEqual(menus, ['请确认这项']);
    assert.ok(gestures.includes(true));
    assert.ok(!gestures.includes('drag') && !gestures.includes('canvas'));
    await enter('appr-copy-btn');
    await until(() => copied.length === before + 2);
    assert.equal(copied[before + 1], first.pendingApproval.title + '\n' + first.pendingApproval.detail);
    assert.equal(decisions.length, 0);

    // Start a real pointer gesture on one card, then release over the new card.
    const position = await js(
      '(() => {const {x,y,width,height}=allow().getBoundingClientRect();return {x:x+width/2,y:y+height/2}})()'
    );
    await mouse('mousePressed', position);
    await show('second');
    await mouse('mouseReleased', position);
    assert.equal(await js('allow().disabled'), false);
    assert.equal(decisions.length, 0);

    await enter('appr-allow-btn');
    await until(() => decisions.length === 1);
    wc.send('pilot:presence', approval('second'));
    await js('allow().click();deny().click()');
    assert.equal(await js('allow().disabled && deny().disabled'), true);
    const third = await show('third');
    decisions[0].resolve(true);
    await enter('appr-deny-btn');
    await until(() => decisions.length === 2);
    decisions[1].resolve(false);
    await wait("notice.textContent.includes('失效') && !allow() && !deny()");
    const oldOpened = opened.length;
    wc.send('pilot:presence', { ...third, isRecordingDemo: true });
    await wait("!document.getElementById('rec-badge').classList.contains('hidden')");
    await js("card.querySelector('.appr-btns button:last-child').click()");
    await until(() => opened.length === oldOpened + 1);
    assert.deepEqual(opened.at(-1), { tab: 'tasks', sessionId: 'session-third' });

    await show('fourth');
    await js('allow().click()');
    await until(() => decisions.length === 3);
    decisions[2].reject(new Error('private transport detail'));
    await wait("notice.textContent.includes('未能确认') && !allow() && !deny()");
    assert.doesNotMatch(await js('notice.textContent'), /private transport detail/);
    const fifth = await show('fifth');
    await js('deny().click()');
    await until(() => decisions.length === 4);
    decisions[3].resolve(true);
    await wait("card.classList.contains('hidden')");
    wc.send('pilot:presence', { ...fifth, isRecordingDemo: true });
    await wait("!document.getElementById('rec-badge').classList.contains('hidden')");
    assert.equal(await js("card.classList.contains('hidden')"), true);
    wc.send('pilot:presence', { ...approval('orphan'), sessionId: 'different' });
    await wait("document.getElementById('rec-badge').classList.contains('hidden')");
    assert.equal(await js("card.classList.contains('hidden')"), true);
    const changed = await show('changed');
    await js('const oldAction = allow()');
    wc.send('pilot:presence', {
      ...changed,
      pendingApproval: { ...changed.pendingApproval, detail: '同一编号的目标已经变化' }
    });
    await wait("notice.textContent.includes('已变化') && !allow() && !deny()");
    await js('oldAction.click()');
    assert.deepEqual(
      decisions.map(({ input }) => [input.id, input.approved]),
      [
        ['second', true],
        ['third', false],
        ['fourth', true],
        ['fifth', false]
      ]
    );
    console.log(
      'PASS Pet native text selection, context menu and keyboard copy survive repeated presence. Approval receipts and gestures stay on the original card'
    );
  } finally {
    for (const decision of decisions) decision.resolve(false);
    await cdp('Emulation.setFocusEmulationEnabled', { enabled: false });
    wc.debugger.detach();
    wc.removeListener('context-menu', context);
    for (const [topic, listener] of Object.entries(seen)) ipcMain.removeListener(topic, listener);
    ipcMain.removeHandler('pilot:resolve-approval');
  }
};
