// Runs in the disposable Electron profile from spotlight-dispatch. The preload and
// chat composer are real. Only fake image bytes and task receipts cross IPC.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { buildSync } = require('esbuild');
const { ipcMain } = require('electron');

module.exports = async function checkPetChat(win, root, scratch, copied) {
  const source = path.join(root, 'src/renderer/pet');
  const dir = path.join(scratch, 'pet');
  fs.mkdirSync(dir);
  buildSync({
    entryPoints: [path.join(source, 'petApp.ts')],
    outfile: path.join(dir, 'petApp.js'),
    bundle: true,
    platform: 'browser'
  });
  fs.copyFileSync(path.join(source, '../public/renderer.js'), path.join(scratch, 'renderer.js'));
  fs.cpSync(path.join(source, 'sprites'), path.join(scratch, 'sprites'), { recursive: true });
  fs.copyFileSync(path.join(source, 'pet.css'), path.join(dir, 'pet.css'));
  fs.writeFileSync(
    path.join(dir, 'index.html'),
    fs.readFileSync(path.join(source, 'index.html'), 'utf8').replace('petApp.ts', 'petApp.js')
  );

  const requests = [];
  const images = [];
  const selectedFiles = [];
  const lookups = [];
  const opened = [];
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  let lookup = () => ({ ok: false, notFound: true });
  const onOpen = (_, input) => opened.push(input);
  let initialize;
  let ambient = {};
  const handlers = {
    'pilot:get-init-state': () =>
      new Promise((resolve) => {
        initialize = resolve;
      }),
    'pilot:get-ambient-context': () => ambient,
    'pilot:chat-file-selected': (_, file) => {
      selectedFiles.push(file);
    },
    'pilot:save-pasted-image': () => new Promise((resolve) => images.push(resolve)),
    'pilot:send-prompt': async (_, input) => {
      const result = await new Promise((resolve, reject) => requests.push({ input, resolve, reject }));
      return result?.ok ? { requestId: input.requestId, ...result } : result;
    },
    'pilot:prompt-receipt': (_, input) => {
      lookups.push(input);
      return lookup(input);
    }
  };
  const wc = win.webContents;
  const js = (code) => wc.executeJavaScript(code);
  const until = async (condition) => {
    for (let i = 0; i < 100; i++) {
      if (await condition()) return;
      await delay(12);
    }
    assert.fail('Pet chat timed out waiting for ' + String(condition));
  };
  const image = (path) => ({
    ok: true,
    image: { path, label: '模拟截图', preview: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=' }
  });
  const open = async () => {
    wc.send('pet:command', { type: 'openChat' });
    await until(() => js("!bar.classList.contains('hidden')"));
  };
  for (const [channel, handler] of Object.entries(handlers)) ipcMain.handle(channel, handler);
  ipcMain.on('pilot:open-workbench', onOpen);
  try {
    win.setSize(280, 330);
    await win.loadFile(path.join(dir, 'index.html'));
    await js(`
      const field = document.querySelector('#chat-input');
      const send = document.querySelector('#chat-send-btn');
      const bar = document.querySelector('#chat-bar');
      const previews = document.querySelector('#chat-image-previews');
      const speech = document.querySelector('#speech-text');
      const type = (text) => {field.value=text; field.dispatchEvent(new Event('input'));};
      const enter = (extra={}) => field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',cancelable:true,...extra}));
      const paste = () => {
        const data = new DataTransfer();
        data.items.add(new File(['fixture'],'shot.png',{type:'image/png'}));
        field.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
      };
    `);
    await open();
    await js(
      "type('第一条提问'); enter({isComposing:true}); enter({keyCode:229}); enter({repeat:true}); paste()"
    );
    await until(() => images.length === 1);
    assert.equal(requests.length, 0, 'IME confirmation and repeated Enter must not send');
    images[0](image('one.png'));
    await until(() => js('previews.childElementCount === 1'));
    await js('enter(); enter(); send.click()');
    await until(() => requests.length > 0);
    assert.equal(await js('send.disabled'), true);
    assert.match(requests[0].input.requestId, uuid);
    assert.deepEqual(
      requests.map((r) => r.input),
      [
        {
          requestId: requests[0].input.requestId,
          sessionId: undefined,
          prompt: '第一条提问',
          attachments: ['one.png'],
          mode: 'auto'
        }
      ]
    );
    await js("type('新草稿'); type('第一条提问'); paste()");
    await until(() => images.length === 2);
    requests[0].resolve({ ok: true, sessionId: 'original', executionId: 'first' });
    await until(() => js('previews.childElementCount===0'));
    assert.equal(await js('field.value'), '第一条提问');
    assert.ok(await js("!bar.classList.contains('hidden')"));
    await js('enter()');
    images[1](image('two.png'));
    await until(() => js('previews.childElementCount===1 && !send.disabled'));
    assert.equal(requests.length, 1);
    console.log(
      'PASS Pet IME, repeated sends and an acknowledgement during image paste preserve the next draft'
    );

    wc.send('pilot:presence', { sessionId: 'unrelated', phase: 'coding', statusText: '其他会话' });
    for (const response of [
      undefined,
      { ok: true, sessionId: 'original' },
      { ok: true, sessionId: ' ', executionId: 'invalid' },
      { ok: true, sessionId: 'unrelated', executionId: 'invalid' },
      { ok: false, error: '请先激活' },
      new Error('test transport')
    ]) {
      const count = requests.length;
      await js('send.click()');
      await until(() => requests.length === count + 1);
      const request = requests[count];
      assert.equal(request.input.sessionId, 'original');
      assert.deepEqual(request.input.attachments, ['two.png']);
      if (response instanceof Error) request.reject(response);
      else request.resolve(response);
      await until(() => js('!send.disabled'));
      assert.equal(await js('field.value'), '第一条提问');
      assert.ok(await js("previews.childElementCount===1 && !bar.classList.contains('hidden')"));
      if (count === 1) {
        // Finish startup while a failed submission needs the user's attention.
        await until(() => !!initialize);
        initialize({ settings: { pet: { behaviorMode: 'coding' } } });
        await until(() => js("!document.querySelector('#pomo-badge').classList.contains('hidden')"));
        assert.match(await js('speech.textContent'), /核对/);
      }
      const expected = response instanceof Error ? /中断/ : response?.ok === false ? /激活/ : /核对/;
      assert.match(await js('speech.textContent'), expected);
    }
    await js("type('后续问题'); enter();");
    await until(() => requests.length === 8);
    await js("type('下一条问题'); paste()");
    await until(() => images.length === 3);
    images[2](image('three.png'));
    await until(() => js('previews.childElementCount===2'));
    requests[7].resolve({ ok: true, sessionId: 'original', executionId: 'second' });
    await until(() => js('!send.disabled && previews.childElementCount===1'));
    assert.equal(await js('field.value'), '下一条问题');
    await js('enter()');
    await until(() => requests.length === 9);
    assert.deepEqual(requests[8].input, {
      requestId: requests[8].input.requestId,
      sessionId: 'original',
      prompt: '下一条问题',
      mode: 'auto',
      attachments: ['three.png']
    });
    requests[8].resolve({ ok: true, sessionId: 'original', executionId: 'third' });
    await until(() => js("bar.classList.contains('hidden') && !send.disabled"));
    await open();
    assert.equal(await js('field.value'), '');
    assert.equal(await js('previews.childElementCount'), 0);
    assert.equal(requests.length, 9);
    const found = (input) => ({
      ok: true,
      recovered: true,
      requestId: input.requestId,
      sessionId: 'original',
      executionId: 'lost-ack',
      status: 'cancelled'
    });
    lookup = (input) => ({ ...found(input), requestId: requests[0].input.requestId });
    await js("type('查询原任务'); enter()");
    await until(() => requests.length === 10);
    requests[9].resolve(undefined);
    await until(() => js("!send.disabled && speech.textContent.includes('核对')"));
    assert.deepEqual(lookups.at(-1), requests[9].input);
    assert.equal(await js('field.value'), '查询原任务', 'a mismatched receipt cannot acknowledge the draft');
    lookup = found;
    await js('enter();send.click()');
    await until(() => js("!send.disabled && speech.textContent.includes('找回')"));
    assert.doesNotMatch(await js('speech.textContent'), /已完成|已重发/);
    assert.equal(
      requests.length,
      10,
      'the retry must look up the old request before attempting another send'
    );
    assert.deepEqual(lookups.at(-1), requests[9].input);
    await js("document.querySelector('#bubble-open-wb').click()");
    await until(() => opened.length === 1);
    assert.deepEqual(opened[0], { tab: 'tasks', sessionId: 'original' });
    await open();
    assert.equal(await js('field.value'), '');
    await js("type('查询原任务');enter()");
    await until(() => requests.length === 11);
    assert.notEqual(requests[10].input.requestId, requests[9].input.requestId);
    requests[10].resolve({ ok: true, sessionId: 'original', executionId: 'intentional-repeat' });
    await until(() => js("bar.classList.contains('hidden') && !send.disabled"));
    wc.send('pet:command', { type: 'proactiveHint', prompt: '快捷操作示例' });
    await until(() => js("!document.querySelector('#proactive-pill').classList.contains('hidden')"));
    await js("const action=document.querySelector('#proactive-run-btn');action.click();action.click()");
    await until(() => requests.length === 12);
    assert.match(requests[11].input.requestId, uuid);
    requests[11].resolve(undefined);
    await until(() => js("speech.textContent.includes('找回')"));
    assert.equal(requests.length, 12);
    console.log(
      'PASS Pet recovery links to the original task and only an intentional repeat gets a new request ID'
    );
    // Give Chromium a real file from the private fixture so webUtils.getPathForFile
    // runs through the production preload without reading the system clipboard.
    const fixture = path.join(dir, 'index.html');
    wc.debugger.attach();
    try {
      await js(`
        const chooser = document.createElement('input');
        chooser.type = 'file';
        document.body.appendChild(chooser);
      `);
      const { root: doc } = await wc.debugger.sendCommand('DOM.getDocument');
      const { nodeId } = await wc.debugger.sendCommand('DOM.querySelector', {
        nodeId: doc.nodeId,
        selector: 'input[type=file]'
      });
      await wc.debugger.sendCommand('DOM.setFileInputFiles', { nodeId, files: [fixture] });
      await js(`
        const transfer = new DataTransfer();
        transfer.items.add(chooser.files[0]);
        window.dispatchEvent(new DragEvent('drop',{dataTransfer:transfer,cancelable:true}));
        const quick = document.querySelector('#drop-quick-btns button');
        quick.click();quick.click();
      `);
    } finally {
      wc.debugger.detach();
    }
    await until(() => requests.length === 13);
    assert.match(requests[12].input.requestId, uuid);
    assert.deepEqual(selectedFiles, [fixture]);
    assert.deepEqual(requests[12].input.attachments, selectedFiles);
    lookup = () => ({ ok: false, notFound: true });
    requests[12].resolve(undefined);
    await until(() => js("!send.disabled && speech.textContent.includes('核对')"));
    assert.ok(await js("!document.querySelector('#drop-feed-card').classList.contains('hidden')"));
    lookup = found;
    await js('quick.click();quick.click()');
    await until(() => js("!send.disabled && speech.textContent.includes('找回')"));
    assert.deepEqual(lookups.at(-1), requests[12].input);
    assert.equal(requests.length, 13);
    assert.ok(await js("document.querySelector('#drop-feed-card').classList.contains('hidden')"));
    console.log(
      'PASS File-drop quick actions keep the same attachment and request identity when a receipt is lost'
    );
    ambient = { selectedFiles: [fixture] };
    lookup = () => ({ ok: false, notFound: true });
    await open();
    await until(() => js("!document.querySelector('#ambient-capsule').classList.contains('hidden')"));
    await js('enter()');
    await until(() => requests.length === 14);
    assert.deepEqual(requests[13].input.attachments, [fixture]);
    requests[13].resolve(undefined);
    await until(() => js("!send.disabled && speech.textContent.includes('核对')"));
    await js("document.querySelector('#chat-close-btn').click()");
    wc.send('pilot:presence', { sessionId: 'new-active', phase: 'coding' });
    ambient = { selectedFiles: ['other-file.txt'] };
    lookup = found;
    await open();
    assert.ok(await js("!document.querySelector('#ambient-capsule').classList.contains('hidden')"));
    await js('enter()');
    await until(() => js("!send.disabled && speech.textContent.includes('找回')"));
    assert.deepEqual(lookups.at(-1), requests[13].input);
    assert.equal(requests.length, 14);
    console.log(
      'PASS Reopening the pet retains the original pending Finder attachment despite a changed selection'
    );
    initialize = undefined;
    await win.loadFile(path.join(dir, 'index.html'));
    await until(() => !!initialize);
    initialize({ settings: { pet: { bubblesEnabled: false, behaviorMode: 'coding' } } });
    await until(() => js("!document.querySelector('#pomo-badge').classList.contains('hidden')"));
    await delay(620);
    assert.ok(
      await js("document.querySelector('#speech-bubble').classList.contains('hidden')"),
      'disabled startup bubble'
    );
    initialize = undefined;
    await win.loadFile(path.join(dir, 'index.html'));
    await until(() => !!initialize);
    initialize({ settings: { pet: { bubblesEnabled: true } } });
    await until(() => js("document.querySelector('#speech-text').textContent.includes('单击')"));
    assert.ok(await js("!document.querySelector('#speech-bubble').classList.contains('hidden')"));
    console.log('PASS Pet startup tips respect preferences and never replace a pending submission error');
    console.log(
      'PASS Pet retries stay in the original conversation and clear only acknowledged text and images'
    );
    await require('./pet-approval.cjs')(wc, until, copied, opened);
    const presence = {
      phase: 'approval_needed',
      sessionId: 'at-launch',
      pendingApproval: {
        id: 'pending',
        sessionId: 'at-launch',
        title: '确认测试操作',
        detail: '仅供测试'
      }
    };
    for (const superseded of [false, true]) {
      initialize = undefined;
      await win.loadFile(path.join(dir, 'index.html'));
      await until(() => !!initialize);
      if (superseded) {
        wc.send('pilot:presence', { phase: 'idle', isRecordingDemo: true });
        await until(() => js("!document.querySelector('#rec-badge').classList.contains('hidden')"));
      }
      initialize({ settings: { pet: { behaviorMode: 'coding' } }, presence });
      await until(() => js("!document.querySelector('#pomo-badge').classList.contains('hidden')"));
      assert.equal(await js("!!document.querySelector('#appr-allow-btn')"), !superseded);
    }
    console.log('PASS Pet reload restores pending approval and discards superseded startup state');
  } finally {
    ipcMain.removeListener('pilot:open-workbench', onOpen);
    for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel);
  }
};
