const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { setTimeout: pause } = require('node:timers/promises');
const PptxGenJS = require('pptxgenjs');
const JSZip = require('jszip');
const { app, BrowserWindow, ipcMain, nativeImage } = require('electron');
const { buildSync } = require('esbuild');
const root = path.resolve(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'intovo-composer-'));
app.setPath('userData', scratch);
const exportDir = process.env.INTOVO_TEST_SHOTS;

async function buildDeck(chatPreview, writePresentation) {
  const sample = path.join(scratch, '产线试点简报.pptx');
  const raster = Buffer.alloc(120 * 80 * 4);
  for (let y = 0; y < 80; y++)
    for (let x = 0; x < 120; x++) {
      raster.writeUInt32LE(
        x < 60 ? 0xffcf3e40 : (x - 90) ** 2 + (y - 40) ** 2 < 400 ? 0xffe9bc67 : 0xff146962,
        (y * 120 + x) * 4
      );
    }
  const deck = new PptxGenJS();
  deck.layout = 'LAYOUT_WIDE';
  deck.defineSlideMaster({
    title: 'TEAM',
    background: { color: 'F0F4F9' },
    objects: [
      {
        text: {
          text: 'INTOVO   /   PRODUCTION',
          options: { fontSize: 14, x: 0.8, y: 0.65, w: 6, h: 0.4, bold: true, color: '146962' }
        }
      }
    ]
  });
  const first = deck.addSlide({ masterName: 'TEAM' });
  first.addText('装配线试点进展', {
    x: 0.8,
    y: 2.5,
    w: 7,
    h: 1.2,
    bold: true,
    fontSize: 40,
    color: '162839'
  });
  first.addText('二号线已完成首批样件验收。', {
    x: 0.8,
    y: 3.9,
    w: 7,
    h: 0.7,
    fontSize: 21,
    color: '385669'
  });
  first.addImage({
    data: nativeImage.createFromBitmap(raster, { width: 120, height: 80 }).toDataURL(),
    x: 8.4,
    y: 1.1,
    w: 3.9,
    h: 5.2,
    altText: '装配单元示意图'
  });
  first.addNotes('仅限讲者');
  deck.addSlide({ masterName: 'TEAM' }).addText('验收清单', { x: 0.8, y: 2.5, w: 7, h: 1.2, fontSize: 36 });
  deck.addSlide({ masterName: 'TEAM' }).addTable(
    [
      ['型号', '数量'],
      ['A-081', '23'],
      ['B-357', '77']
    ],
    {
      x: 1,
      y: 2,
      w: 10,
      h: 3,
      colW: [6, 4],
      rowH: 1,
      fontSize: 22,
      align: 'center'
    }
  );
  const zip = await JSZip.loadAsync(await deck.write({ outputType: 'nodebuffer' }));
  const entry = 'ppt/slides/slide1.xml';
  const original = await zip.file(entry).async('string');
  const pic = original.match(/<p:pic>.*?<\/p:pic>/s)[0];
  const cropped = pic
    .replace(/<a:srcRect[^>]*\/>/, '')
    .replace('<a:stretch>', '<a:srcRect l="50000"/><a:stretch>');
  const group =
    '<p:grpSp><p:nvGrpSpPr><p:cNvPr id="45" name="组"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="12192000" cy="6858000"/><a:chOff x="0" y="0"/><a:chExt cx="12192000" cy="6858000"/></a:xfrm></p:grpSpPr>';
  zip.file(entry, original.replace(pic, group + cropped + '</p:grpSp>'));
  const save = async (file) => fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
  await save(sample);
  const table = await chatPreview({ file: sample, page: 2 });
  assert.ok(table.content.layout.blocks.some((block) => block.text === 'A-081' && block.width > 0.4));
  const view = await chatPreview({ file: sample });
  assert.equal(view.content?.kind, 'slide', view.message);
  const { blocks } = view.content.layout;
  assert.ok(blocks.some((block) => block.text.includes('INTOVO')));
  assert.doesNotMatch(JSON.stringify(view), /仅限讲者/);
  const photo = blocks.find((block) => block.picture);
  assert.ok(photo);
  assert.equal(photo.picture.crop.width, 2);
  assert.ok(Math.abs(photo.x - 0.63) < 0.001);
  const rel = 'ppt/slides/_rels/slide1.xml.rels';
  const refs = await zip.file(rel).async('string');
  zip.file(
    rel,
    refs.replace(/Target="[^"]+\.png"/, 'TargetMode="External" Target="https://example.invalid/image.png"')
  );
  const untrusted = path.join(scratch, '链接图片.pptx');
  await save(untrusted);
  const safe = await chatPreview({ file: untrusted });
  assert.equal(safe.content.incomplete, true);
  assert.equal(
    safe.content.layout.blocks.some((block) => block.picture),
    false
  );
  assert.doesNotMatch(JSON.stringify(safe), /example\.invalid/);
  const chart = path.join(scratch, '运营月报.pptx');
  await writePresentation({
    title: '运营月报',
    markdown: '',
    outputPath: chart,
    exclusive: true,
    series: [
      { kind: 'column', name: '月度结余', labels: ['一月', '二月', '三月'], values: [0, 32, -8], format: '0' }
    ],
    slides: [
      { title: '月度结余', bullets: ['最高 · 二月', '32', '最低 · 三月', '-8'], source: '来源：测试.xlsx' }
    ]
  });
  const page = await chatPreview({ file: chart, page: 1 });
  assert.deepEqual(page.content?.layout?.chart?.values, [0, 32, -8]);
  assert.equal(page.content.layout.chart.primary, '#1847C9');
  return { sample, chart };
}

async function test() {
  const outfile = path.join(scratch, 'files.cjs');
  buildSync({
    stdin: {
      contents:
        "export {chatPreview,locateDelivery} from './src/main/store/chatPreview'; export {writePresentation} from './src/main/export/presentationExporter';",
      resolveDir: root,
      loader: 'ts'
    },
    outfile,
    bundle: true,
    external: ['electron'],
    platform: 'node',
    logLevel: 'silent'
  });
  const { chatPreview, locateDelivery, writePresentation } = require(outfile);
  const { createOfficeFixtures } = require('./office-fixtures.cjs');
  const docs = await createOfficeFixtures(path.join(scratch, 'documents'));
  const text = await chatPreview({ file: docs.docx });
  assert.match(text.content.text, /Team A/);
  const book = await chatPreview({ file: docs.xlsx });
  assert.equal(book.content.kind, 'table');
  const deck = await chatPreview({ file: docs.pptx, page: 1 });
  assert.equal(deck.pages, 2);
  assert.match(deck.content.text, /Appendix/);
  assert.equal(deck.content.kind, 'slide');
  assert.equal(deck.content.layout.background, '#F5F7FA');
  assert.match(deck.revision, /^[0-9a-f]{64}$/);
  assert.equal((await chatPreview({ file: docs.pptx, revision: deck.revision })).content.kind, 'slide');
  assert.equal((await chatPreview({ file: docs.pptx }, '0'.repeat(64))).kind, 'error');
  assert.equal((await chatPreview({ file: docs.pptx, revision: '0'.repeat(64) })).kind, 'error');
  const { sample, chart } = await buildDeck(chatPreview, writePresentation);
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
    const openAttachment = async (file) => {
      await cdp('DOM.setFileInputFiles', { nodeId: node.nodeId, files: [file] });
      await until("document.querySelectorAll('.composer-attachments .chat-file').length===1");
      await click('.composer-attachments .chat-file');
    };
    const dismissAttachment = async () => {
      await key('Escape', 27);
      await until("!document.querySelector('.file-view')");
      await click('[aria-label=移除附件]');
      await until("!document.querySelector('.composer-attachments .chat-file')");
      assert.equal(await js(editor + '.value'), '核对这份表格');
    };
    await openAttachment(sample);
    const photoReady = "document.querySelector('.file-body .slide-canvas img')?.naturalWidth===120";
    await until(photoReady);
    await shot('slide');
    await key('ArrowRight', 39);
    await until("document.querySelector('.file-body .slide-canvas')?.innerText.includes('验收清单')");
    await click('.file-view .slide-mode');
    await until("document.querySelector('.file-body pre')?.textContent==='验收清单'");
    await click('.file-view .slide-mode');
    await js(
      "(()=>{const s=document.querySelector('[aria-label=跳转到指定页]');s.value='0';s.dispatchEvent(new Event('change',{bubbles:true}))})()"
    );
    await until(photoReady);
    await click('[aria-label=放大预览]');
    await until("!!document.querySelector('dialog.file-view:modal')");
    await shot('expanded');
    assert.ok(
      await js(
        "(()=>{const c=document.querySelector('.file-body'); return c.scrollHeight<=c.clientHeight+1 && c.scrollWidth<=c.clientWidth+1;})()"
      )
    );
    await key('End', 35);
    await until("document.querySelector('.file-body .slide-canvas')?.innerText.includes('A-081')");
    await shot('table');
    await key('Home', 36);
    await until(photoReady);
    fs.copyFileSync(chart, sample);
    await click('.file-view [aria-label=下一页]');
    await until("document.querySelector('.file-view')?.innerText.includes('文件在预览时发生了变化')");
    assert.ok(await js("!document.querySelector('.file-view .slide-canvas')"));
    await dismissAttachment();
    await openAttachment(chart);
    await until("!!document.querySelector('.file-view .slide-canvas')");
    await key('End', 35);
    await until("!!document.querySelector('.file-view .slide-chart')");
    await shot('chart');
    await dismissAttachment();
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
