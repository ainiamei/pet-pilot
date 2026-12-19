// Runs in the disposable Electron profile from spotlight-dispatch. The preload and
// chat composer are real. Only fake image bytes and task receipts cross IPC.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { buildSync } = require('esbuild');
const { ipcMain } = require('electron');

module.exports = async function checkPetChat(win, root, scratch) {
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
  let initialize;
  const handlers = {
    'pilot:get-init-state': () =>
      new Promise((resolve) => {
        initialize = resolve;
      }),
    'pilot:get-ambient-context': () => ({}),
    'pilot:save-pasted-image': () => new Promise((resolve) => images.push(resolve)),
    'pilot:send-prompt': (_, input) =>
      new Promise((resolve, reject) => requests.push({ input, resolve, reject }))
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
    assert.deepEqual(
      requests.map((r) => r.input),
      [{ sessionId: undefined, prompt: '第一条提问', attachments: ['one.png'], mode: 'auto' }]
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
  } finally {
    for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel);
  }
};
