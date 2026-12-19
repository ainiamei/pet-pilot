// Runs in the isolated Electron window from spotlight-dispatch, with the real
// preload and an IPC capture in place of writes to the user's clipboard.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { buildSync } = require('esbuild');

module.exports = async function checkChatCopy(win, root, scratch, copied) {
  const prompt = '我的提问可以复制吗？';
  const code = 'const example = "文字 & <符号>";';
  const reply = '回复可以复制。\n\n```js\n' + code + '\n```';
  const messages = [
    { id: 'ask', role: 'user', content: prompt, attachments: ['/private/example.pdf'] },
    { id: 'reply', role: 'assistant', runStatus: 'answered', content: reply }
  ];
  buildSync({
    stdin: {
      contents: `
        import { createRoot } from 'react-dom/client';
        import ConversationTab from './src/renderer/workbench/components/ConversationTab';
        import './src/renderer/workbench/workbench.css';
        const model = {
          currentSessionId:'chat',currentSession:{ id:'chat',title:'Chat',messages:${JSON.stringify(messages)} },
          presence:{},desktopAvailable:true,permissions:{platform:'win32'},
          activePlan:[],attachments:[],pastedImages:[],commandOptions:[],commandIndex:0,
          execMode:'auto',promptInput:'',composerInput:{current:null},browserState:{},
          flashBanner(text){document.body.dataset.notice=text;}
        };
        createRoot(document.querySelector('main')).render(<ConversationTab model={model}/>);
      `,
      resolveDir: root,
      loader: 'tsx'
    },
    bundle: true,
    jsx: 'automatic',
    platform: 'browser',
    outfile: path.join(scratch, 'chat.js')
  });
  fs.writeFileSync(
    path.join(scratch, 'chat.html'),
    '<!doctype html><html lang="zh-CN" data-theme="light"><meta charset="utf-8"><link rel="stylesheet" href="./chat.css"><body><main class="wb-main"></main><script src="./chat.js"></script></body></html>'
  );
  const wc = win.webContents;
  const js = (script) => wc.executeJavaScript(script);
  const errors = [];
  wc.on('console-message', (_event, level, text) => {
    if (level >= 3) errors.push(text);
  });
  win.setSize(960, 780);
  await win.loadFile(path.join(scratch, 'chat.html'));
  for (let i = 0; i < 100 && !(await js("!!document.querySelector('.md-code-pre code')")); i++)
    await delay(20);
  assert.ok(await js("!!document.querySelector('.md-code-pre code')"), errors.join('\n'));
  wc.debugger.attach();
  try {
    for (const [selector, expected] of [
      ['.msg-user > div', prompt],
      ['.md-content p', '回复可以复制。']
    ]) {
      const rect = await js(`(() => {
        const node=document.querySelector('${selector}').firstChild;
        const range=document.createRange();
        range.setStart(node,0);
        range.setEnd(node,5);
        const {left,right,top,bottom}=range.getBoundingClientRect();
        return {left:left+1,right:right-1,y:(top+bottom)/2};
      })()`);
      const mouse = (type, x, buttons) =>
        wc.debugger.sendCommand('Input.dispatchMouseEvent', {
          type,
          x,
          y: rect.y,
          button: 'left',
          buttons,
          clickCount: 1
        });
      await mouse('mousePressed', rect.left, 1);
      await mouse('mouseMoved', rect.right, 1);
      await mouse('mouseReleased', rect.right, 0);
      assert.equal(await js('String(window.getSelection())'), expected.slice(0, 5));
    }
  } finally {
    wc.debugger.detach();
  }
  for (const [selector, expected] of [
    ['[aria-label="复制提问"]', prompt],
    ['[aria-label="复制回复"]', reply],
    ['.copy-code-btn', code]
  ]) {
    const length = copied.length;
    await js(`document.querySelector('${selector}').click()`);
    for (let i = 0; i < 100 && length === copied.length; i++) await delay(15);
    assert.deepEqual(copied.slice(length), [expected]);
  }
  win.setSize(390, 710);
  await js("document.documentElement.dataset.theme='dark'");
  assert.ok(
    await js(`(() => {
    const button = document.querySelector('[aria-label="复制提问"]');
    button.focus();
    const style=getComputedStyle(button);
    const rect=button.getBoundingClientRect();
    return style.opacity==='1' && style.outlineStyle!=='none' && rect.left>=0 && rect.right<=innerWidth;
  })()`)
  );
  console.log(
    'PASS 7. Native selection and copy for prompts, replies, code and Spotlight, including narrow-screen keyboard focus'
  );
};
