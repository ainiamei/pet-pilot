const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { ipcMain } = require('electron');
const { buildSync } = require('esbuild');

module.exports = async function verify(win, root, scratch) {
  const wc = win.webContents;
  const js = (code) => wc.executeJavaScript(code);
  const until = async (test) => {
    for (let i = 0; i < 100; i++) {
      if (await js(test)) return;
      await delay(15);
    }
    assert.fail(
      test + ' ' + (await js('JSON.stringify([field.value,field.selectionStart,document.body.innerText])'))
    );
  };
  buildSync({
    stdin: {
      contents: `
        import {useRef,useState} from 'react';
        import {createRoot} from 'react-dom/client';
        import './src/renderer/workbench/workbench.css';
        import {useComposerMentions} from './src/renderer/workbench/components/ComposerMentions';
        window.sent = [];
        function Composer(){
          const editor = useRef(null);
          const [text,setText] = useState('');
          const [id,setId] = useState('a');
          window.switchWorkspace = () => setId('b');
          const m = useComposerMentions({editor, text, enabled:true, sessionId:id, directory:'/demo/'+id, replace:setText});
          return <div className="chat-composer composer-wrap">
            <div className="composer-box">{m.menu}
              <textarea className="composer-textarea" ref={editor} value={text} aria-label="任务输入"
                aria-autocomplete="list" aria-controls={m.listId} aria-activedescendant={m.activeId}
                onSelect={e=>m.sync(e.currentTarget)} onBlur={m.dismiss}
                onChange={e=>{m.sync(e.currentTarget);setText(e.target.value)}}
                onKeyDown={e=>{
                  if(e.nativeEvent.isComposing || e.keyCode===229 || m.onKeyDown(e))return;
                  if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();window.sent.push(text);}
                }} />
            </div>
          </div>
        }
        createRoot(document.querySelector('main')).render(<Composer/>);
      `,
      resolveDir: root,
      loader: 'tsx'
    },
    bundle: true,
    platform: 'browser',
    jsx: 'automatic',
    outfile: path.join(scratch, 'mentions.js')
  });
  const page = path.join(scratch, 'mentions.html');
  fs.writeFileSync(
    page,
    '<!doctype html><html lang="zh-CN" data-theme="light"><meta charset="utf-8"><link rel="stylesheet" href="mentions.css"><body><main style="position:fixed;bottom:0;inset-inline:0"></main><script src="mentions.js"></script></body></html>'
  );
  const pending = Promise.withResolvers();
  const repeated = Promise.withResolvers();
  const requested = Promise.withResolvers();
  const files = [],
    skills = [];
  const chosen = '前端 目录/方案 A，修订版.md';
  ipcMain.handle('pilot:mention-files', (_, request) => {
    files.push(request);
    if (request.query === '方') return ['方案', chosen, '很长的路径/'.repeat(6) + '文件'.repeat(30) + '.ts'];
    if (request.query === '入口' && request.sessionId === 'a') {
      requested.resolve();
      return pending.promise;
    }
    if (request.query === '入口' && request.sessionId === 'b') {
      const n = files.filter((entry) => entry.sessionId === 'b' && entry.query === '入口').length;
      return n === 1 ? ['src/入口.ts'] : repeated.promise;
    }
    return [];
  });
  ipcMain.handle('pilot:skills-discover', (_, scope) => {
    skills.push(scope);
    return [{ name: '检查 排版', description: '检查页面' }];
  });
  const send = (name, data) => wc.debugger.sendCommand('Input.' + name, data);
  const insert = (text) => send('insertText', { text });
  const replace = async (text) => {
    await js('field.focus();field.select()');
    await insert(text);
    await until('field.value===' + JSON.stringify(text));
  };
  const press = async (key, windowsVirtualKeyCode) => {
    for (const type of ['rawKeyDown', 'keyUp'])
      await send('dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode });
  };
  const active = "document.getElementById(field.getAttribute('aria-activedescendant'))";
  const hidden =
    "!document.querySelector('[role=listbox]') && !field.hasAttribute('aria-controls') && !field.hasAttribute('aria-activedescendant')";
  wc.debugger.attach();
  try {
    win.setSize(340, 550);
    await win.loadFile(page);
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await until('!!(window.field=document.querySelector("textarea"))');
    // A normal email address should never request a workspace listing.
    await replace('发给 dev@example.org');
    await delay(150);
    assert.ok(await js(hidden));
    assert.deepEqual([files, skills], [[], []]);

    await replace('请解释，保留后文');
    await js('field.setSelectionRange(3,3)');
    await insert('@方');
    await until(active + "?.title==='@file:方案'");
    assert.deepEqual(files, [{ sessionId: 'a', cwd: '/demo/a', query: '方' }]);
    assert.deepEqual(skills, [{ sessionId: 'a', cwd: '/demo/a' }]);
    assert.ok(
      await js(`(()=>{
      const list=document.getElementById(field.getAttribute('aria-controls'));
      const menu=list?.parentElement;
      const rect=menu?.getBoundingClientRect();
      return list?.getAttribute('role')==='listbox'&&list.children.length===3&&rect.left>=0&&rect.right<=innerWidth&&
        rect.top>=0&&rect.bottom<=field.getBoundingClientRect().top&&menu.scrollWidth<=menu.clientWidth+1;
    })()`)
    );
    await press('ArrowDown', 40);
    await until(active + '?.title===' + JSON.stringify('@file:"' + chosen + '"'));
    assert.equal(await js(active + ".getAttribute('aria-selected')"), 'true');
    await js(
      "field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,cancelable:true}))"
    );
    assert.equal(await js('field.value'), '请解释@方，保留后文');
    await press('Enter', 13);
    const prefix = '请解释 @file:"' + chosen + '"';
    await until(hidden);
    assert.deepEqual(
      await js('[field.value,field.selectionStart,field.selectionEnd,field===document.activeElement,sent]'),
      [prefix + '，保留后文', prefix.length, prefix.length, true, []]
    );

    // Resolve the first lookup last. Neither stale clicks nor Enter while loading can send a message.
    await replace('@入口');
    await until("document.querySelector('[role=listbox]')?.getAttribute('aria-busy')==='true'");
    await press('Enter', 13);
    assert.ok(
      await Promise.race([requested.promise.then(() => true), delay(1600, false)]),
      'Missing first workspace lookup'
    );
    await js('window.switchWorkspace()');
    await until(hidden);
    await replace('请读 @入口');
    await until(active + "?.title==='@file:src/入口.ts'");
    pending.resolve(['错误工作区/入口.ts']);
    await delay(45);
    assert.deepEqual(files.at(-1), { sessionId: 'b', cwd: '/demo/b', query: '入口' });
    assert.deepEqual(skills.at(-1), { sessionId: 'b', cwd: '/demo/b' });
    assert.equal(await js(active + '.title'), '@file:src/入口.ts');
    const point = await js(
      `(()=>{const r=${active}.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()`
    );
    for (const type of ['mousePressed', 'mouseReleased'])
      await send('dispatchMouseEvent', {
        ...point,
        type,
        button: 'left',
        buttons: type === 'mousePressed' ? 1 : 0,
        clickCount: 1
      });
    await until(hidden);
    assert.deepEqual(await js('[field.value,field===document.activeElement,sent]'), [
      '请读 @file:src/入口.ts ',
      true,
      []
    ]);

    // The same query after a completed selection must wait for a new answer.
    // Inserting an unquoted filename next to punctuation must not reopen the menu.
    await replace('再次，保留后文');
    await js('field.setSelectionRange(2,2)');
    await insert('@入口');
    await until("document.querySelector('[role=listbox]')?.getAttribute('aria-busy')==='true'");
    assert.ok(await js('!' + active));
    await press('Enter', 13);
    assert.equal(await js('field.value'), '再次@入口，保留后文');
    repeated.resolve(['src/新入口.ts']);
    await until(active + "?.title==='@file:src/新入口.ts'");
    await press('Enter', 13);
    await delay(130);
    assert.ok(await js(hidden));
    assert.deepEqual(await js('[field.value,field.selectionStart,field===document.activeElement,sent]'), [
      '再次 @file:src/新入口.ts，保留后文',
      '再次 @file:src/新入口.ts'.length,
      true,
      []
    ]);

    await replace('@skill:检查');
    await until(active + "?.title.startsWith('@skill:')");
    await press('Tab', 9);
    await until(hidden);
    assert.equal(await js('field.value'), '@skill:"检查 排版" ');
    await replace('@di');
    await until(active + "?.title==='@diff'");
    await press('Escape', 27);
    await until(hidden);
    assert.deepEqual(await js('[field.value,field===document.activeElement,sent]'), ['@di', true, []]);
    await press('Enter', 13);
    assert.deepEqual(await js('sent'), ['@di']);
    console.log(
      'PASS Composer @ mentions preserve text, focus and IME input, isolate delayed workspace searches and support keyboard and pointer selection'
    );
  } finally {
    pending.resolve([]);
    repeated.resolve([]);
    wc.debugger.detach();
    ipcMain.removeHandler('pilot:mention-files');
    ipcMain.removeHandler('pilot:skills-discover');
  }
};
