// Run with spotlight-dispatch's isolated Electron profile. Use Chromium's real layout,
// focus and visibility events plus the production virtual row and Markdown renderer.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { buildSync } = require('esbuild');
const { BrowserWindow } = require('electron');

module.exports = async function checkVisibleResults(sharedWindow, root, scratch) {
  // Stop the previous workbench's refresh timers after its IPC fixtures are gone.
  await sharedWindow.loadURL('about:blank');
  buildSync({
    stdin: {
      contents: `
        import { StrictMode, useRef } from 'react';
        import { createRoot } from 'react-dom/client';
        import { flushSync } from 'react-dom';
        import { WindowedMessage } from './src/renderer/workbench/components/WindowedMessage';
        import { RichMarkdownView } from './src/renderer/workbench/components/RichMarkdownView';
        import { useVisibleResults } from './src/renderer/workbench/components/useVisibleResults';
        import './src/renderer/workbench/workbench.css';
        const root = createRoot(document.querySelector('main'));
        window.calls = [];
        function View({sessionId, rows, revision}) {
          const scroller = useRef(null);
          const markers = rows.map(({id, outcome, other})=>({messageId:other || id, outcomeId:outcome}));
          useVisibleResults(scroller, sessionId, markers, ids=>calls.push({ ids, sessionId, revision }));
          return <div ref={scroller} className="chat-scroll">
            {rows.map(({id, outcome, text, running, virtual, title, file, frozen}) =>
              <WindowedMessage key={id} messageId={id} estimate={80} defer={!!virtual} pinned={false}>
                {() => <div className="msg-assistant" data-outcome-id={running ? undefined : outcome}>
                  {title && <div style={{height:title}}>仅进度标题</div>}
                  {text && <RichMarkdownView text={text}/>}
                  {frozen && <button className="resume-markdown">显示最新内容</button>}
                  {file && <div className="chat-artifact-links" aria-label="交付文件"><button>报告.xlsx</button></div>}
                </div>}
              </WindowedMessage>
            )}
          </div>;
        }
        window.show = (sessionId, rows, revision=0) => flushSync(() =>
          root.render(<StrictMode><View {...{sessionId,rows,revision}}/></StrictMode>));
        window.scrollChat = y => { document.querySelector('.chat-scroll').scrollTop = y; };
      `,
      resolveDir: root,
      loader: 'tsx'
    },
    jsx: 'automatic',
    bundle: true,
    platform: 'browser',
    outfile: path.join(scratch, 'visible.js')
  });
  const page = path.join(scratch, 'visible.html');
  fs.writeFileSync(
    page,
    '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="visible.css"><style>.chat-scroll{height:320px;padding:8px;gap:10px;overflow-anchor:none}</style><main></main><dialog>待审批</dialog><script src="visible.js"></script>'
  );
  // Disabling CDP focus emulation restores native focus. Earlier keyboard and pointer
  // tests can leave the shared WebContents focused even though its window is hidden.
  const win = new BrowserWindow({
    show: false,
    width: 900,
    height: 600,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });
  const wc = win.webContents;
  const js = (expression) => wc.executeJavaScript(expression);
  const focus = (enabled) => wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled });
  const wait = async (expression) => {
    for (let i = 0; i < 120; i++) {
      if (await js(expression)) return;
      await delay(15);
    }
    assert.fail(
      expression +
        ' / ' +
        (await js('JSON.stringify({calls, focus:document.hasFocus(),hidden:document.hidden})'))
    );
  };
  const unseen = async () => assert.deepEqual(await js('calls'), []);
  const show = (session, rows, revision = 0) =>
    js(`show(${JSON.stringify(session)},${JSON.stringify(rows)},${revision})`);
  const expect = async (sessionId, ids, revision = 0) => {
    await wait('calls.length');
    assert.deepEqual(await js('calls.splice(0)'), [{ sessionId, ids, revision }]);
  };
  try {
    await win.loadFile(page);
    wc.debugger.attach();
    await focus(true);
    await wait('document.hasFocus() && !document.hidden');
    const rows = [
      { id: 'same', outcome: 'one', text: '已交付' },
      { id: 'two', outcome: 'two', text: '已验收' },
      { id: 'file', outcome: 'report', file: true },
      { id: 'run', outcome: 'run', text: '还在生成', running: true },
      { id: 'empty', outcome: 'empty', text: '  ' },
      { id: 'old', outcome: 'old', text: '保留的旧内容', frozen: true },
      { id: 'wrong', outcome: 'wrong', text: '其他消息', other: 'different' }
    ];
    await show('batch', rows);
    await delay(380);
    await js("document.querySelector('dialog').showModal()");
    await delay(910);
    await unseen();
    await js("document.querySelector('dialog').close()");
    await delay(390);
    await focus(false);
    win.blurWebView();
    await wait('!document.hasFocus() && !document.hidden');
    await delay(900);
    await unseen();
    // A real hidden page is a separate condition from a visible, unfocused page.
    wc.setBackgroundThrottling(true);
    await wc.debugger.sendCommand('Page.setWebLifecycleState', { state: 'frozen' });
    await wc.debugger.sendCommand('Page.setWebLifecycleState', { state: 'active' });
    await wait('document.hidden');
    await unseen();
    wc.setBackgroundThrottling(false);
    await focus(true);
    await wait('document.hasFocus() && !document.hidden');
    // New marker arrays and closures must not restart the dwell time or capture an old callback.
    const timer = await js(
      `window.revision=0; setInterval(()=>show("batch",${JSON.stringify(rows)},++revision),80)`
    );
    try {
      await delay(425);
      await unseen();
      await wait('calls.length');
    } finally {
      await js('clearInterval(' + timer + ')');
    }
    const revision = await js('calls[0].revision');
    assert.ok(revision >= 3);
    await expect('batch', ['one', 'two', 'report'], revision);

    // Same DOM node and local message ID in another conversation.
    const row = { id: 'same', outcome: 'shared', text: '同名消息' };
    await show('previous', [row]);
    await delay(470);
    await show('next', [row]);
    await delay(470);
    await unseen();
    await expect('next', ['shared']);

    const virtual = [
      { id: 'spacer', outcome: 'empty', title: 2100 },
      {
        id: 'answer',
        outcome: 'result',
        title: 600,
        virtual: true,
        text: ('正文内容。'.repeat(50) + '\n\n').repeat(80)
      }
    ];
    await show('long', virtual);
    await wait('!!document.querySelector("[data-message-id=answer][aria-hidden=true]")');
    await js('scrollChat(2140)');
    await wait('!!document.querySelector("[data-message-id=answer] .md-content")');
    assert.ok(await js("document.querySelector('.md-content').getBoundingClientRect().top>320"));
    await delay(910);
    await unseen();
    await js('scrollChat(4000)');
    await delay(470);
    await js('scrollChat(0)');
    await wait('!!document.querySelector("[data-message-id=answer][aria-hidden=true]")');
    await delay(480);
    await unseen();
    await js('scrollChat(2140)');
    await wait('!!document.querySelector(".md-content")');
    await js('scrollChat(4000)');
    await delay(470);
    await unseen();
    await expect('long', ['result']);
    await show('long', virtual, 1);
    await delay(910);
    await unseen();
    console.log(
      'PASS Results require continuous focused body visibility, survive rerenders, batch visible replies and isolate virtual rows, overlays and sessions'
    );
  } finally {
    win.destroy();
  }
};
