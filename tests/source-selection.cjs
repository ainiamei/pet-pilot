// Reuse spotlight-dispatch's isolated Electron window, preload and clipboard recorder.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { ipcMain } = require('electron');
const { buildSync } = require('esbuild');

module.exports = async function verifySourceSelection(win, root, scratch, copied) {
  const wc = win.webContents;
  const js = (script) => wc.executeJavaScript(script);
  const until = async (condition) => {
    for (let i = 0; i < 120; i++) {
      if (await js(condition)) return;
      await delay(15);
    }
    assert.fail(
      condition +
        ' ' +
        (await js(
          "JSON.stringify(document.querySelector('.source-attach')?.dataset)+' '+document.querySelector('footer')?.innerText"
        ))
    );
  };
  buildSync({
    stdin: {
      contents: `
      import { createRoot } from 'react-dom/client';
      import { SourcePreview } from './src/renderer/workbench/components/SourcePreview';
      import './src/renderer/workbench/workbench.css';
      const root=createRoot(document.querySelector('main'));
      const reference={id:'ref',path:'src/入口.ts',line:20,endLine:22};
      window.openFile=()=>root.render(<SourcePreview sessionId="chat" messageId="reply"
        reference={reference} onQuote={text=>window.position=text}
        onClose={()=>root.render(null)} onAttach={quote=>window.attached=quote}/>);
      window.openFile();
      `,
      resolveDir: root,
      loader: 'tsx'
    },
    bundle: true,
    platform: 'browser',
    jsx: 'automatic',
    outfile: path.join(scratch, 'source.js')
  });
  const page = path.join(scratch, 'source.html');
  fs.writeFileSync(
    page,
    '<!doctype html><html lang="zh-CN" data-theme="light"><meta charset="utf-8"><link rel="stylesheet" href="source.css"><body><main></main><script src="source.js"></script></body></html>'
  );
  const lines = ['prefix alpha🙂', '', '\tbeta suffix', '   '];
  ipcMain.handle('pilot:preview-source', (_, { line }) => ({
    ok: true,
    path: 'src/入口.ts',
    totalLines: 25,
    firstLine: line >= 24 ? 24 : 20,
    lines: line >= 24 ? ['other page', 'x'.repeat(8001)] : lines
  }));
  const pane = "document.querySelector('.source-lines')";
  const attach = "document.querySelector('.source-attach')";
  const ready = `${attach}?.dataset.line === '20' && ${attach}.dataset.endLine === '22'`;
  const send = (method, params) => wc.debugger.sendCommand('Input.' + method, params);
  const mouse = (type, point) =>
    send('dispatchMouseEvent', {
      ...point,
      type,
      button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1,
      clickCount: 1
    });
  const click = async (selector) => {
    const point = await js(`(() => {
      const rect=document.querySelector('${selector}').getBoundingClientRect();
      return {x:rect.left+rect.width/2,y:rect.top+rect.height/2};
    })()`);
    await mouse('mousePressed', point);
    await mouse('mouseReleased', point);
  };
  wc.debugger.attach();
  try {
    win.setSize(920, 620);
    await win.loadFile(page);
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await until(ready);
    // Drag from right to left, across an empty line, a surrogate pair and a tab.
    const caret = (line, offset) =>
      js(`(() => {
      const node=document.querySelector('.source-line[data-line="${line}"] code').firstChild;
      const range=document.createRange();
      range.setStart(node,${offset});
      range.collapse(true);
      const rect=range.getBoundingClientRect();
      return {x:rect.left+0.1,y:rect.top+rect.height/2};
    })()`);
    const end = await caret(22, 5),
      start = await caret(20, 7);
    await mouse('mousePressed', end);
    await mouse('mouseMoved', start);
    await mouse('mouseReleased', start);
    await until(ready + ` && ${attach}.dataset.startColumn==='8' && ${attach}.dataset.endColumn==='6'`);
    const excerpt = 'alpha🙂\n\n\tbeta';
    assert.equal(await js('String(getSelection())'), excerpt);
    const before = copied.length;
    await click('.source-copy');
    await until("document.querySelector('footer').innerText.includes('已复制选区')");
    assert.deepEqual(copied.slice(before), [excerpt]);
    assert.equal(await js('String(getSelection())'), excerpt);
    await click('.source-attach');
    await until('!document.querySelector("dialog") && window.attached');
    const { id, ...metadata } = await js('window.attached');
    assert.ok(id);
    assert.deepEqual(metadata, {
      sessionId: 'chat',
      messageId: 'reply',
      referenceId: 'ref',
      path: 'src/入口.ts',
      line: 20,
      endLine: 22,
      startColumn: 8,
      endColumn: 6
    });
    win.setSize(320, 580);
    await js("document.documentElement.dataset.theme='dark'; window.openFile()");
    await until(ready);
    assert.equal(await js(`${attach}.dataset.startColumn`), '1');
    assert.equal(await js(`${attach}.dataset.endColumn`), String(lines[2].length + 1));
    assert.ok(
      await js(
        "Array.from(document.querySelectorAll('footer button')).every(b=>b.getBoundingClientRect().right<=innerWidth)"
      )
    );
    await js(`${pane}.focus();getSelection().selectAllChildren(${pane}.querySelector('[data-line="23"]'))`);
    await until(`${attach}.dataset.line==='23' && ${attach}.disabled`);
    await js("document.querySelector('.source-next').click()");
    await until(`${attach}?.dataset.line==='24' && !${attach}.disabled`);
    await js(
      `${pane}.focus();${pane}.dispatchEvent(new KeyboardEvent('keydown',{key:'a',ctrlKey:true,bubbles:true}))`
    );
    await until(`${attach}.dataset.endLine==='25' && ${attach}.disabled`);
    assert.ok(await js("!document.querySelector('.source-copy').disabled"));
    await js("document.querySelector('.source-origin').click()");
    await until(ready);
    await js(`${attach}.focus()`);
    for (const type of ['keyDown', 'keyUp'])
      await send('dispatchKeyEvent', {
        type,
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        text: type === 'keyDown' ? '\r' : ''
      });
    await until("!document.querySelector('dialog') && window.attached.startColumn===1");
    assert.equal(await js('window.attached.endColumn'), lines[2].length + 1);
    console.log(
      'PASS Code preview copies exact dragged text, attaches only positions, and resets selections on page changes'
    );
  } finally {
    wc.debugger.detach();
    ipcMain.removeHandler('pilot:preview-source');
  }
};
