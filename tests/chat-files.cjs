const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setTimeout: pause } = require('node:timers/promises');
const { app, BrowserWindow, ipcMain } = require('electron');
const { buildSync } = require('esbuild');
const root = path.resolve(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'intovo-composer-'));
app.setPath('userData', scratch);
const exportDir = process.env.INTOVO_TEST_SHOTS;

async function test() {
  const outfile = path.join(scratch, 'files.cjs');
  buildSync({
    entryPoints: [path.join(root, 'src/main/store/chatPreview.ts')],
    outfile,
    bundle: true,
    external: ['electron'],
    platform: 'node',
    logLevel: 'silent'
  });
  const { chatPreview, locateDelivery } = require(outfile);
  const { createOfficeFixtures } = require('./office-fixtures.cjs');
  const docs = await createOfficeFixtures(path.join(scratch, 'documents'));
  const text = await chatPreview({ file: docs.docx });
  assert.match(text.content.text, /Team A/);
  const book = await chatPreview({ file: docs.xlsx });
  assert.equal(book.content.kind, 'table');
  const deck = await chatPreview({ file: docs.pptx, page: 1 });
  assert.equal(deck.pages, 2);
  assert.match(deck.content.text, /Appendix/);
  const file = '大模型前沿技术与试点建议-Intovo.pdf';
  const pathToReport = path.join(scratch, file);
  const reply = {
    id: 'source',
    role: 'assistant',
    content: '配套文件：\n\n- **' + file + '**（167KB，PDF 版，可直接转发）'
  };
  const session = { workspaceDir: scratch, messages: [reply] };
  assert.equal(await locateDelivery(session, reply.id, file), undefined);
  assert.equal(await locateDelivery(session, reply.id, docs.pptx), undefined);
  const selected = new Set();
  let posted;
  let ai = {};
  const settings = () => ({ workspaceDir: scratch, ai, pet: {} });
  const methods = {
    'get-init-state': () => ({
      permissions: { platform: 'win32', accessibility: true, screenRecording: true },
      settings: settings(),
      sessions: []
    }),
    'permission-mode-map': (_, input) => ({
      ok: true,
      profile: { mode: input.mode, sandboxMode: 'danger-full-access', approvalPolicy: 'never' }
    }),
    'update-settings': (_, patch) => {
      ai = patch.ai;
      return settings();
    },
    'license-status': () => ({ activated: true }),
    'load-workbench-drafts': () => ({ ok: true, persistent: true }),
    'save-workbench-drafts': () => ({ ok: true, persistent: true }),
    'claude-commands-list': () => [],
    'background-tasks': () => [],
    'prepare-local-chat': () => {},
    'mobile-bridge-status': () => ({}),
    'select-session': () => {},
    'chat-file-selected': (_, file) => {
      selected.add(file);
    },
    'chat-file-preview': (_, request) =>
      selected.has(request.file) ? chatPreview(request) : { kind: 'error', message: 'not selected' },
    'send-prompt': (_, payload) => {
      posted = payload;
      return { ok: true, sessionId: 'files', executionId: 'file-test', requestId: payload.requestId };
    }
  };
  for (const [name, handle] of Object.entries(methods)) ipcMain.handle('pilot:' + name, handle);
  const win = new BrowserWindow({
    show: false,
    width: 1200,
    height: 820,
    webPreferences: { preload: path.join(root, 'out/preload/index.js'), backgroundThrottling: false }
  });
  const wc = win.webContents;
  const js = (expr) => wc.executeJavaScript(expr);
  const until = async (test) => {
    for (let n = 0; n < 130; n++) {
      if (await js(test)) return;
      await pause(40);
    }
    throw Error('Timed out waiting for ' + test + ' ' + (await js('document.body.innerText.slice(-220)')));
  };
  const shot = async (name) => {
    if (!exportDir) return;
    await pause(200);
    fs.writeFileSync(
      path.join(exportDir, name + '.png'),
      (await wc.capturePage()).resize({ width: name.startsWith('compact') ? 440 : 920 }).toPNG()
    );
  };
  const click = (sel) => js('document.querySelector(' + JSON.stringify(sel) + ').click()');
  const debug = wc.debugger;
  debug.attach('1.3');
  const cdp = (name, data) => debug.sendCommand(name, data);
  const key = async (key, code) => {
    for (const type of ['keyDown', 'keyUp'])
      await cdp('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code });
  };
  try {
    await win.loadFile(path.join(root, 'out/renderer/workbench/index.html'));
    await until("!!document.querySelector('.composer-textarea') && !document.querySelector('dialog[open]')");
    await pause(300);
    await shot('new');
    fs.writeFileSync(pathToReport, await wc.printToPDF({}));
    const pdf = await chatPreview({ file: pathToReport });
    assert.equal(pdf.content?.kind, 'pdf', pdf.message);
    assert.match(pdf.content.url, /^data:image\/png;base64,/);
    assert.equal(await locateDelivery(session, reply.id, file), pathToReport);
    assert.equal(await locateDelivery(session, reply.id, '../' + file), undefined);
    assert.equal((await chatPreview({ file: pathToReport, page: 9999 })).kind, 'error');
    const editor = "document.querySelector('.composer-textarea')";
    const mode = "document.querySelector('select[aria-label=默认权限]')";
    const choose = (confirm) =>
      js(
        '(()=>{window.confirm=()=>' +
          confirm +
          ';const s=' +
          mode +
          ";s.value='bypassPermissions';s.dispatchEvent(new Event('change',{bubbles:true}));})()"
      );
    await choose(false);
    assert.deepEqual(ai, {});
    await choose(true);
    await until(mode + ".value==='bypassPermissions'&&!" + mode + '.disabled');
    assert.deepEqual(ai, {
      sandboxMode: 'danger-full-access',
      approvalPolicy: 'never',
      requireApprovalForSensitive: false
    });
    await win.loadFile(path.join(root, 'out/renderer/workbench/index.html'));
    await until(mode + "?.value==='bypassPermissions'");
    await js(editor + '.focus()');
    await cdp('Input.imeSetComposition', { text: '中文', selectionStart: 2, selectionEnd: 2 });
    await key('Enter', 229);
    assert.equal(posted, undefined);
    await cdp('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
    await cdp('Input.insertText', { text: '核对这份表格' });
    await until(editor + ".value==='核对这份表格'");
    await click('.compose-plus');
    await until("!!document.querySelector('.compose-menu')");
    await shot('plus');
    await key('ArrowDown', 40);
    assert.match(await js('document.activeElement.innerText'), /引用/);
    await key('Escape', 27);
    await until("!document.querySelector('.compose-menu')");
    const first = path.join(scratch, '采购明细.csv');
    const second = path.join(scratch, '项目备注.md');
    fs.writeFileSync(first, '物料编号,零件名称,数量\nA-021,轴承,24\nA-084,连接板,12\nA-156,"螺母, M8",16');
    fs.writeFileSync(second, '# 到货验收\n\n检查批次和物料编码。');
    const doc = await cdp('DOM.getDocument');
    const node = await cdp('DOM.querySelector', {
      nodeId: doc.root.nodeId,
      selector: 'input[type=file][multiple]'
    });
    await cdp('DOM.setFileInputFiles', { nodeId: node.nodeId, files: [first] });
    await until("document.querySelectorAll('.composer-attachments .chat-file').length===1");
    const xy = await js(
      '(()=>{const r=' + editor + '.getBoundingClientRect();return {x:r.x+16,y:r.y+10};})()'
    );
    for (const type of ['dragEnter', 'dragOver', 'drop'])
      await cdp('Input.dispatchDragEvent', {
        type,
        ...xy,
        data: { items: [], files: [first, second], dragOperationsMask: 1 }
      });
    await until("document.querySelectorAll('.composer-attachments .chat-file').length===2");
    assert.equal(await js(editor + '.value'), '核对这份表格');
    await click('.composer-attachments .chat-file');
    await until("!!document.querySelector('dialog.file-side td')");
    assert.match(await js("document.querySelector('dialog table').innerText"), /螺母, M8/);
    await shot('preview');
    await key('Escape', 27);
    await until("!document.querySelector('.file-view') && document.activeElement===" + editor);
    await cdp('Emulation.setDeviceMetricsOverride', {
      width: 480,
      height: 640,
      deviceScaleFactor: 1,
      mobile: false
    });
    await pause(150);
    await shot('compact');
    await click('.composer-attachments span:last-child .chat-file');
    await until("document.querySelector('dialog:modal pre')?.innerText.includes('到货验收')");
    await shot('compact-preview');
    await click('button[aria-label="关闭预览"]');
    await until('document.activeElement===' + editor);
    assert.ok(
      await js(
        "document.querySelector('.composer-box').scrollWidth<=document.querySelector('.composer-box').clientWidth+1"
      )
    );
    await key('Enter', 13);
    for (let i = 0; i < 100 && !posted; i++) await pause(40);
    assert.deepEqual(posted?.attachments, [first, second]);
    assert.equal(posted.prompt, '核对这份表格');
    console.log(
      'PASS workbench editing, native selection, real drag/drop, deduplication, keyboard navigation, side and modal previews, submission'
    );
  } finally {
    win.destroy();
  }
}
app
  .whenReady()
  .then(test)
  .then(
    () => app.exit(0),
    (err) => {
      console.error(err.stack);
      app.exit(1);
    }
  );
app.on('quit', () => fs.rmSync(scratch, { force: true, recursive: true, maxRetries: 3 }));
