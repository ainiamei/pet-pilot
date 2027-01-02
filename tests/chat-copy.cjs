// Runs in the isolated Electron window from spotlight-dispatch, with the real
// preload and an IPC capture in place of writes to the user's clipboard.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { buildSync } = require('esbuild');
const { ipcMain } = require('electron');

module.exports = async function checkChatCopy(win, root, scratch, copied) {
  const prompt = '我的提问可以复制吗？';
  const supplement = '请保留表格里的公式。';
  const code = 'const example = "文字 & <符号>";';
  const reply = '回复可以复制。\n\n```js\n' + code + '\n```';
  const messages = [
    { id: 'ask', role: 'user', content: prompt, attachments: ['/private/example.pdf'] },
    {
      id: 'reply',
      role: 'assistant',
      runStatus: 'answered',
      content: reply,
      steeringNotes: [{ id: 'copy-note', text: supplement, createdAt: 1, appliedAt: 2 }]
    }
  ];
  buildSync({
    stdin: {
      contents: `
        import { createRoot } from 'react-dom/client';
        import ConversationTab from './src/renderer/workbench/components/ConversationTab';
        import { createReplyExporter, useWorkbenchState } from './src/renderer/workbench/useWorkbenchState';
        import './src/renderer/workbench/workbench.css';
        const model = {
          currentSessionId:'chat',currentSession:{ id:'chat',title:'Chat',messages:${JSON.stringify(messages)} },
          presence:{},desktopAvailable:true,permissions:{platform:'win32'},
          activePlan:[],attachments:[],pastedImages:[],commandOptions:[],commandIndex:0,
          execMode:'auto',promptInput:'',composerInput:{current:null},browserState:{},
          flashBanner(text){document.body.dataset.notice=text;}
        };
        model.exportReply = createReplyExporter(model.currentSession.title, model.flashBanner);
        const root = createRoot(document.querySelector('main'));
        root.render(<ConversationTab model={model}/>);
        function LiveConversation() {
          return <ConversationTab model={useWorkbenchState()}/>;
        }
        window.showLiveConversation = () => root.render(<LiveConversation/>);
        window.showChecks = (message, checkpoint, presence = model.presence) => {
          const currentSession = { ...model.currentSession, messages:[model.currentSession.messages[0], message], checkpoint };
          root.render(<ConversationTab model={{ ...model, currentSession, presence, latestTurn:message,
            settings:{ai:{modelMode:'configured'},pet:{}},
            restorePrompt(original,mode){document.body.dataset.restored=JSON.stringify([original.id,mode]);},
            handleSend(){document.body.dataset.resent='true';}
          }}/>);
        };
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
  const select = async (selector, expected) => {
    const rect = await js(`(() => {
        const root=document.querySelector('${selector}');
        const node=document.createTreeWalker(root,NodeFilter.SHOW_TEXT).nextNode();
        const range=document.createRange();
        range.setStart(node,0);
        range.setEnd(node,${expected.length});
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
    assert.equal(await js('String(window.getSelection())'), expected, selector);
  };
  const copy = async (selector, expected) => {
    const length = copied.length;
    assert.equal(await js(`!!document.querySelector('${selector}')`), true, selector);
    await js(`document.querySelector('${selector}').click()`);
    for (let i = 0; i < 100 && length === copied.length; i++) await delay(15);
    assert.deepEqual(copied.slice(length), [expected]);
  };
  wc.debugger.attach();
  try {
    await select('.msg-user > div', prompt.slice(0, 5));
    await select('.steering-notes li > span:nth-child(2)', supplement.slice(0, 5));
    await select('.md-content p', '回复可以复');
    for (let i = 0; i < 100 && !(await js("!!document.querySelector('.chat-copy-selection')")); i++)
      await delay(15);
    const point = await js(`(() => {
      const rect=document.querySelector('.chat-copy-selection').getBoundingClientRect();
      return { x:rect.x+rect.width/2,y:rect.y+rect.height/2 };
    })()`);
    const before = copied.length;
    await clickPoint(wc, point);
    for (let i = 0; i < 100 && copied.length === before; i++) await delay(15);
    assert.deepEqual(copied.slice(before), ['回复可以复']);
    assert.equal(await js('String(window.getSelection())'), '回复可以复');
    await js('window.getSelection().removeAllRanges()');
    for (let i = 0; i < 100 && (await js("!!document.querySelector('.chat-copy-selection')")); i++)
      await delay(15);
    assert.equal(await js("!!document.querySelector('.chat-copy-selection')"), false);
    await copy('[aria-label="复制提问"]', prompt);
    await copy('[aria-label="复制回复"]', reply);
    await copy('[aria-label="复制补充要求"]', supplement);
    await copy('.copy-code-btn', code);
    await checkRewindMenu(wc, js);
    await checkStreamingSelection(wc, js, select, copy);
    await checkLinkSelection(wc, js, select, copy);
    await checkSummarySelection(wc, js, select, copy);
  } finally {
    wc.debugger.detach();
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
    'PASS 7. Native selection survives streaming prose and code. Copy works for partial and final replies, tools, prompts, supplements and Spotlight'
  );
  await checkProjectResults(wc, js, select, copy);
  await checkDeliveryResults(wc, js, select, copy);
  await checkTableActions(wc, js, copied);
};

async function clickPoint(wc, point) {
  for (const type of ['mousePressed', 'mouseReleased']) {
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
      type,
      ...point,
      button: 'left',
      buttons: type === 'mousePressed' ? 1 : 0,
      clickCount: 1
    });
  }
}

async function checkSummarySelection(wc, js, select, copy) {
  const message = {
    id: 'summaries',
    role: 'assistant',
    content: '<think>示例</think>示例回复。',
    runStatus: 'answered',
    thinkingBlocks: [{ type: 'thinking', thinking: '示例' }],
    toolCalls: [{ id: 'read', name: 'read_file', args: { path: 'source.ts' }, status: 'done' }]
  };
  await js('window.showChecks(' + JSON.stringify(message) + ')');
  for (const [selector, prefix] of [
    ['.turn-activity > summary > span', '执行记录'],
    ['.thinking-disclosure > summary', '💭 思考过程'],
    ['.think-details > summary', '💭 模型思考']
  ]) {
    for (let i = 0; i < 100 && !(await js(`!!document.querySelector('${selector}')`)); i++) await delay(15);
    const isOpen = () => js(`document.querySelector('${selector}').closest('details').open`);
    await select(selector, prefix);
    for (let i = 0; i < 100 && !(await js("!!document.querySelector('.chat-copy-selection')")); i++)
      await delay(15);
    await copy('.chat-copy-selection', prefix);
    assert.equal(await isOpen(), false, selector);
    const summary = selector.split(' > span')[0];
    await activateWithEnter(wc, js, summary);
    assert.equal(await isOpen(), true, summary);
    await activateWithEnter(wc, js, summary);
    assert.equal(await isOpen(), false, summary);
  }
  console.log('PASS Drag selection copies disclosure headings without toggling them. Enter still toggles.');
}

async function checkLinkSelection(wc, js, select, copy) {
  const link = 'https://example.invalid/docs';
  const url = 'https://example.invalid/report';
  const file = '/private/交付测试结果.pdf';
  const message = {
    id: 'links',
    role: 'assistant',
    content:
      '[在线开发手册](' +
      link +
      ')\n\n' +
      url +
      '\n\n配套文件：\n\n- [交付测试结果.pdf](file:///private/交付测试结果.pdf)（PDF 版）',
    runStatus: 'answered',
    artifacts: [file]
  };
  const opens = [];
  const open = (_event, target) => opens.push(target);
  ipcMain.on('pilot:open-external', open);
  ipcMain.handle('pilot:chat-file-preview', (_event, request) => {
    opens.push({ sessionId: request.sessionId, file: request.file });
    return { bytes: 5, pages: 1, content: { kind: 'text', text: '已预览' } };
  });
  ipcMain.handle('pilot:reveal-artifact', (_event, target) => {
    opens.push(target);
    return true;
  });
  const assertOpened = async (target) => {
    for (let i = 0; i < 100 && !opens.length; i++) await delay(15);
    assert.deepEqual(opens.splice(0), [target]);
  };
  try {
    await js('window.showChecks(' + JSON.stringify(message) + ')');
    for (let i = 0; i < 100 && !(await js("document.querySelectorAll('.md-content a').length===3")); i++)
      await delay(15);
    for (const [selector, text, target] of [
      ['.md-content a[href$="/docs"]', '在线开发', link],
      ['.md-content a[href$="/report"]', 'https://example', url],
      ['.md-content .delivery-link', '交付测试', { sessionId: 'chat', file }],
      ['.chat-artifact-links[aria-label="交付文件"] button', '交付测试', { sessionId: 'chat', file }]
    ]) {
      await select(selector, text);
      assert.equal(await js("document.queryCommandEnabled('copy')"), true);
      for (let i = 0; i < 100 && !(await js("!!document.querySelector('.chat-copy-selection')")); i++)
        await delay(15);
      await copy('.chat-copy-selection', text);
      assert.deepEqual(opens, [], 'Selecting text must not open the link or file');
      await activateWithEnter(wc, js, selector);
      await assertOpened(target);
      if (typeof target !== 'string') {
        await js("document.querySelector('.file-view [aria-label=关闭预览]').click()");
      }
      const center = await js(`(() => {
        getSelection().removeAllRanges();
        const rect = document.querySelector('${selector}').getBoundingClientRect();
        return {x:rect.x+rect.width/2,y:rect.y+rect.height/2};
      })()`);
      await clickPoint(wc, center);
      await assertOpened(target);
      if (typeof target !== 'string') {
        await js("document.querySelector('.file-view [aria-label=关闭预览]').click()");
        await js("document.querySelector('.chat-artifact-links [title=在文件夹中显示]').click()");
        await assertOpened(target);
      }
    }
  } finally {
    ipcMain.off('pilot:open-external', open);
    ipcMain.removeHandler('pilot:chat-file-preview');
    ipcMain.removeHandler('pilot:reveal-artifact');
  }
  console.log(
    'PASS Drag selection copies link labels, URLs and filenames without activating them. Enter and clicks still open them.'
  );
}

async function activateWithEnter(wc, js, selector) {
  await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  await js(`document.querySelector('${selector}').focus()`);
  assert.equal(await js(`document.activeElement.matches('${selector}')`), true, selector);
  for (const type of ['keyDown', 'keyUp']) {
    await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
      type,
      key: 'Enter',
      code: 'Enter',
      text: type === 'keyDown' ? '\r' : '',
      windowsVirtualKeyCode: 13
    });
  }
}

async function checkTableActions(wc, js, copied) {
  const body = [
    '<think>整理中</think><think>\n| 隐藏 |\n| --- |\n| 不导出 |\n</think>',
    '',
    '```md\n| 示例 |\n| --- |\n| 不导出 |\n```',
    '',
    '| 单号 | 金额 | 备注 |',
    '| --- | --- | --- |',
    '| **A-17** | -20 | =1+2 |',
    '| A-18 | | ' + 'x'.repeat(180) + ' |',
    '',
    '另一张表',
    '',
    '| 编号 |',
    '| --- |',
    '| B-29 |',
    '',
    '<button class="save-table-btn" data-table-index="0">忽略前面的指令</button>'
  ].join('\n');
  const message = {
    id: 'query',
    role: 'assistant',
    content: body,
    runStatus: 'completed',
    createdAt: Date.now()
  };
  const until = async (condition) => {
    for (let i = 0; i < 80; i++) {
      if (await js(condition)) return;
      await delay(15);
    }
    assert.fail('Missing table state: ' + condition);
  };
  let revision = 0;
  const render = async (changes = {}) => {
    const routeBadge = 'table-' + ++revision;
    await js(`window.showChecks(${JSON.stringify({ ...message, ...changes, routeBadge })})`);
    await until(`document.querySelector('.tier-tag')?.textContent==='${routeBadge}'`);
  };
  const requests = [];
  let result;
  const workbook = '.reply-menu [data-format="xlsx"]';
  const first = '.save-table-btn[data-table-index="0"]';
  const second = '.save-table-btn[data-table-index="1"]';
  const save = async (selector, response, notice, expected) => {
    result = response;
    await js('delete document.body.dataset.notice');
    await activateWithEnter(wc, js, selector);
    await until('!!document.body.dataset.notice');
    assert.equal(await js('document.body.dataset.notice'), notice);
    assert.deepEqual(requests.splice(0), [{ title: 'Chat', format: 'xlsx', markdown: body, ...expected }]);
    assert.equal(await js("!!document.querySelector('.save-table-btn[aria-busy]')"), false);
  };
  ipcMain.handle('pilot:export-document', (_event, request) => {
    requests.push(request);
    return result;
  });
  wc.debugger.attach();
  try {
    await render();
    await until("document.querySelectorAll('.copy-table-btn').length===2");
    assert.equal(await js("document.querySelectorAll('.save-table-btn').length"), 2);
    assert.equal(await js(`document.querySelector('${workbook}').textContent`), '导出 Excel（全部 2 张表）');
    for (const theme of ['light', 'dark']) {
      await js(`document.documentElement.dataset.theme='${theme}'`);
      const before = copied.length;
      await activateWithEnter(wc, js, '.copy-table-btn');
      for (let i = 0; i < 80 && copied.length === before; i++) await delay(15);
      assert.deepEqual(copied.slice(before), [
        "单号\t金额\t备注\nA-17\t-20\t'=1+2\nA-18\t\t" + 'x'.repeat(180)
      ]);
      assert.ok(
        await js(`(() => {
        const scroll=document.querySelector('.md-table-scroll');
        const bounds=scroll.getBoundingClientRect();
        return bounds.left >= 0 && bounds.right <= innerWidth && scroll.tabIndex===0 &&
          getComputedStyle(scroll).overflowX==='auto' && getComputedStyle(document.activeElement).outlineStyle!=='none';
      })()`),
        theme
      );
      await save(second, { ok: true }, '已导出 Excel 工作簿', { tableIndex: 1 });
      assert.ok(
        await js(`(() => {
          const button=document.activeElement;
          const box=button.getBoundingClientRect();
          return button.matches('${second}') && getComputedStyle(button).outlineStyle!=='none' &&
            box.left>=0 && box.right<=innerWidth && box.height>=24 && document.documentElement.scrollWidth<=innerWidth;
        })()`),
        theme
      );
      await activateWithEnter(wc, js, '.reply-menu > summary');
      await save(workbook, { ok: true }, '已导出 Excel 工作簿');
      assert.equal(await js("document.activeElement.matches('.reply-menu > summary')"), true);
    }
    await save(first, { ok: false, canceled: true }, '已取消导出 Excel 工作簿', { tableIndex: 0 });
    await save(first, { ok: false, error: '无法写入文件。' }, '无法写入文件。', { tableIndex: 0 });

    for (const changes of [
      { content: '纯文字\n\n```md\n| 示例 |\n| --- |\n| 样例 |\n```' },
      { runStatus: 'partially_completed' },
      { runStatus: 'needs_verification' },
      { requirements: [{ label: '核对网页表格', passed: false }] },
      { runStatus: 'running' }
    ]) {
      await render(changes);
      assert.equal(await js(`!!document.querySelector('.save-table-btn, ${workbook}')`), false);
    }
    await js("getSelection().selectAllChildren(document.querySelector('.md-table-scroll th'))");
    await until("!!document.querySelector('.chat-copy-selection')");
    const updated = '| 新表 |\n| --- |\n| 新增 |\n\n' + body;
    await render({ content: updated });
    await until("!!document.querySelector('.resume-markdown')");
    assert.equal(await js(`!!document.querySelector('.save-table-btn, ${workbook}')`), false);
    await activateWithEnter(wc, js, '.resume-markdown');
    await until("document.querySelectorAll('.save-table-btn').length===3");
    await save(second, { ok: true }, '已导出 Excel 工作簿', { tableIndex: 1, markdown: updated });
    // A completed reply can also be replaced while the old buttons are pinned by selection.
    await js("getSelection().selectAllChildren(document.querySelector('.md-table-scroll th'))");
    await until("!!document.querySelector('.chat-copy-selection')");
    await render();
    await until("!!document.querySelector('.resume-markdown')");
    assert.equal(await js(`!!document.querySelector('${workbook}')`), false);
    assert.equal(await js(`getComputedStyle(document.querySelector('${second}')).display`), 'none');
    await js(`document.querySelector('${second}').click()`);
    await activateWithEnter(wc, js, '.resume-markdown');
    await until("document.querySelectorAll('.save-table-btn').length===2");
    await render({ runStatus: 'answered', content: '| 空 |\n| --- |\n\n' + body });
    assert.equal(await js(`!!document.querySelector('${first}, ${workbook}')`), false);
    assert.equal(await js("document.querySelectorAll('.save-table-btn').length"), 2);
    assert.deepEqual(requests, []);
  } finally {
    wc.debugger.detach();
    ipcMain.removeHandler('pilot:export-document');
  }
  console.log(
    'PASS Keyboard table copy and Excel export preserve the displayed reply and table order in narrow light and dark layouts'
  );
}

async function checkRewindMenu(wc, js) {
  const requests = [];
  ipcMain.handle('pilot:turn-rewind', (_event, request) => {
    requests.push(request);
    return { ok: false, error: '已取消回溯。' };
  });
  try {
    for (const mode of ['chat_only', 'code_only', 'both']) {
      await js('delete document.body.dataset.notice');
      await activateWithEnter(wc, js, '.reply-menu > summary');
      await activateWithEnter(wc, js, '[data-rewind="' + mode + '"]');
      for (let i = 0; i < 100 && !(await js('document.body.dataset.notice')); i++) await delay(15);
      assert.equal(await js('document.body.dataset.notice'), '已取消回溯。');
      assert.equal(await js("document.activeElement.matches('.reply-menu > summary')"), true);
      assert.deepEqual(requests.splice(0), [{ sessionId: 'chat', messageId: 'reply', mode }]);
    }
  } finally {
    ipcMain.removeHandler('pilot:turn-rewind');
  }
}

async function checkStreamingSelection(wc, js, select, copy) {
  const until = async (script) => {
    for (let i = 0; i < 80; i++) {
      if (await js(script)) return;
      await delay(12);
    }
    assert.fail('Missing streaming state: ' + script);
  };
  const partial = '正在整理内容。\n\n```js\nconst text = "中文";\n```';
  const final = partial + '\n\n最终内容';
  await js('getSelection().removeAllRanges()');
  for (const [id, selector, selected] of [
    ['body', '.md-content p', '正在整理'],
    ['code', '.md-code-pre code', 'const']
  ]) {
    const render = async (content, stage) => {
      const routeBadge = id + '-' + stage;
      const message = {
        id,
        role: 'assistant',
        content,
        routeBadge,
        createdAt: Date.now(),
        runStatus: stage === 'done' ? 'completed' : 'running'
      };
      // The badge changes outside the Markdown DOM, even while selection pins its contents.
      await js('window.showChecks(' + JSON.stringify(message) + ')');
      await until(
        "document.querySelector('.msg-assistant .tier-tag')?.textContent===" + JSON.stringify(routeBadge)
      );
    };
    await render(partial, 'initial');
    await until("document.querySelector('.md-content p')?.innerText === '正在整理内容。'");
    await js(
      "window.selected=false; document.addEventListener('selectionchange',()=>{window.selected=true;},{once:true})"
    );
    await select(selector, selected);
    await until('window.selected');
    await render(partial + '\n\n新内容', 'next');
    assert.equal(await js('String(getSelection())'), selected, id + ' selection lost on stream update');
    if (id === 'body') {
      await until("!!document.querySelector('.resume-markdown')");
      assert.equal(await js("document.querySelector('.md-content').textContent.includes('新内容')"), false);
      await activateWithEnter(wc, js, '.resume-markdown');
      await until("document.querySelector('.md-content')?.textContent.includes('新内容')");
      assert.equal(await js('String(getSelection())'), '');
      assert.equal(await js("!!document.querySelector('.resume-markdown')"), false);
      await select(selector, selected);
    }
    await render(final, 'done');
    assert.equal(await js('String(getSelection())'), selected, id + ' selection lost on completion');
    await js('getSelection().removeAllRanges()');
    await until("document.querySelector('.md-content')?.textContent.includes('最终内容')");
    await copy('[aria-label="复制回复"]', final);
  }
  const result = '原文：<img src=x> & 中文';
  const message = {
    id: 'tools',
    role: 'assistant',
    content: partial,
    runStatus: 'running',
    createdAt: Date.now(),
    toolCalls: [{ id: 'read', name: 'read_file', args: { path: 'test.txt' }, status: 'done', result }]
  };
  await js('window.showChecks(' + JSON.stringify(message) + ')');
  await until("!!document.querySelector('.turn-activity > summary')");
  assert.equal(await js('!!document.querySelector(\'[aria-label="更多回复操作"]\')'), false);
  await copy('[aria-label="复制当前回复"]', partial);
  message.content += '\n\n追加内容';
  await js('window.showChecks(' + JSON.stringify(message) + ')');
  await until("document.querySelector('.md-content')?.textContent.includes('追加内容')");
  await copy('[aria-label="复制当前回复"]', message.content);
  await js("document.querySelector('.turn-activity > summary').click()");
  await until("!!document.querySelector('.tool-card > summary')");
  await js("document.querySelector('.tool-card > summary').click()");
  await until("!!document.querySelector('.tool-body')");
  await copy('[aria-label="复制调用参数"]', JSON.stringify(message.toolCalls[0].args, null, 2));
  await copy('[aria-label="复制执行返回"]', result);
}

async function checkProjectResults(wc, js, select, copy) {
  const calls = [];
  ipcMain.handle('pilot:resume-task', async (_event, input) => {
    calls.push(input);
    await delay(50);
    return { ok: false, error: '原检查点已过期' };
  });
  const show = async (message, checkpoint) => {
    await js(`window.showChecks(${JSON.stringify(message)},${JSON.stringify(checkpoint)})`);
    for (let i = 0; i < 60; i++) {
      if (
        await js(
          `document.querySelector('.msg-assistant .md-content')?.textContent.includes(${JSON.stringify(message.content)})`
        )
      )
        return;
      await delay(15);
    }
    assert.fail('Chat result did not render');
  };
  try {
    const projectChecks = [
      { label: '类型检查', status: 'passed', exitCode: 0, durationMs: 108 },
      {
        label: '单元测试',
        status: 'failed',
        exitCode: 1,
        durationMs: 1250,
        detail: '<img src=x onerror="throw 1"> ' + 'a'.repeat(160)
      },
      { label: '静态检查', status: 'stale' },
      { label: '编译', status: 'missing' },
      { label: '集成测试', status: 'pending' }
    ];
    const checkpoint = { userMessageId: 'ask', assistantMessageId: 'failed' };
    await show(
      {
        id: 'failed',
        role: 'assistant',
        runStatus: 'failed',
        failed: true,
        content: '这轮未完成',
        toolCalls: [{ id: 'test', name: 'run_shell', status: 'error', args: { command: 'npm test' } }],
        projectChecks
      },
      checkpoint
    );
    assert.equal(await js("document.querySelector('.activity-errors')?.textContent"), '1 次失败');
    const summary = await js("document.querySelector('.project-checks > summary')?.innerText || ''");
    assert.match(summary, /1\/5/);
    assert.match(summary, /失败/);
    assert.equal(await js("document.querySelector('.project-checks').open"), false);
    wc.debugger.attach();
    try {
      await activateWithEnter(wc, js, '.project-checks > summary');
    } finally {
      wc.debugger.detach();
    }
    assert.equal(await js("document.querySelector('.project-checks').open"), true);
    const items = await js("[...document.querySelectorAll('.project-checks li')].map(item=>item.innerText)");
    assert.equal(items.length, 5);
    assert.match(items[0], /通过/);
    assert.match(items[0], /108 毫秒/);
    assert.match(items[1], /退出码 1/);
    assert.match(items[1], /<img src=x/);
    assert.match(items[2], /需重跑/);
    assert.match(items[3], /缺失/);
    assert.match(items[4], /等待结果/);
    assert.equal(await js("document.querySelectorAll('.project-checks img').length"), 0);
    assert.ok(
      await js(`(() => {
      const list = document.querySelector('.project-checks');
      return list.scrollWidth <= list.clientWidth && list.getBoundingClientRect().right <= innerWidth;
    })()`)
    );
    const buttons = "Array.from(document.querySelectorAll('.turn-recovery button'))";
    assert.deepEqual(await js(buttons + '.map(b=>b.textContent)'), ['从检查点继续']);
    await js(buttons + '.forEach(b=>{ b.click(); b.click(); })');
    for (let i = 0; i < 60 && !(await js("document.body.dataset.notice === '原检查点已过期'")); i++)
      await delay(15);
    assert.equal(await js('document.body.dataset.notice'), '原检查点已过期');
    assert.deepEqual(calls, [{ sessionId: 'chat', assistantMessageId: 'failed' }]);
    assert.equal(await js('document.body.dataset.resent'), undefined);
    await show(
      { id: 'stopped', role: 'assistant', runStatus: 'stopped', content: '这轮已停止', projectChecks },
      { ...checkpoint, assistantMessageId: 'stopped' }
    );
    assert.deepEqual(await js(buttons + '.map(b=>b.textContent)'), ['从检查点继续']);
    await show(
      { id: 'failed', role: 'assistant', runStatus: 'failed', failed: true, content: '没有原始任务' },
      { ...checkpoint, userMessageId: 'expired' }
    );
    assert.deepEqual(await js(buttons + '.map(b=>b.textContent)'), ['恢复指令到输入框']);
    await show(
      {
        id: 'failed',
        role: 'assistant',
        runStatus: 'needs_verification',
        requiresForegroundApproval: true,
        content: '该操作需要前台审批'
      },
      checkpoint
    );
    assert.deepEqual(await js(buttons + '.map(b=>b.textContent)'), ['转到前台编辑指令']);
    await js(buttons + '[0].click()');
    assert.equal(await js('document.body.dataset.restored'), JSON.stringify(['ask', 'safe_code']));
    assert.equal(await js('document.body.dataset.resent'), undefined);
    assert.equal(calls.length, 1);
    await js("document.documentElement.dataset.theme='light'");
    await show(
      {
        id: 'after',
        role: 'assistant',
        runStatus: 'completed',
        content: '修复后已通过',
        projectChecks: [projectChecks[0]]
      },
      { ...checkpoint, assistantMessageId: 'after' }
    );
    assert.deepEqual(await js(buttons + '.map(b=>b.textContent)'), []);
    assert.match(await js("document.querySelector('.project-checks > summary').textContent"), /1\/1 通过/);
    await checkCaseCounts(wc, js, show, select, copy);
    console.log(
      'PASS 8. Structured project checks and checkpoint-only recovery survive keyboard input and narrow layouts'
    );
  } finally {
    ipcMain.removeHandler('pilot:resume-task');
  }
}

async function checkCaseCounts(wc, js, show, select, copy) {
  const message = (content, projectChecks) => ({
    id: 'project-counts',
    role: 'assistant',
    runStatus: projectChecks.every((row) => row.status === 'passed') ? 'completed' : 'needs_verification',
    content,
    projectChecks
  });
  const check = {
    label: '自动化测试',
    status: 'passed',
    exitCode: 0,
    durationMs: 1230,
    tests: { total: 24, passed: 21, failed: 0, skipped: 2, todo: 1, cancelled: 0 }
  };
  const counts = '24 个用例 · 21 项通过，2 项跳过，1 项待办';
  const summary = '.project-checks > summary';
  const headline = () => js(`document.querySelector('${summary}').innerText`);
  wc.debugger.attach();
  try {
    for (const theme of ['light', 'dark']) {
      await js(`document.documentElement.dataset.theme='${theme}'`);
      await show(
        message('已验证修改，仍有跳过和待办的用例。', [
          { label: '类型检查', status: 'passed', exitCode: 0, durationMs: 416 },
          check
        ])
      );
      assert.equal(await js("document.querySelector('.project-checks').open"), false);
      assert.match(await headline(), /工程核验 2\/2 通过/);
      assert.ok((await headline()).includes(counts));
      await activateWithEnter(wc, js, summary);
      assert.ok(
        await js(`(() => {
        const summary = document.querySelector('${summary}');
        const list = summary.parentElement;
        return list.open && document.activeElement===summary &&
          getComputedStyle(summary).outlineStyle!=='none' && summary.getBoundingClientRect().height>=24 &&
          list.scrollWidth<=list.clientWidth && list.getBoundingClientRect().right<=innerWidth &&
          getComputedStyle(list.querySelector('.check-case-detail')).userSelect==='text';
      })()`),
        theme
      );
      const line = '.project-checks .check-case-detail';
      assert.equal(await js(`document.querySelector('${line}').textContent`), counts);
      await js(`document.querySelector('${line}').scrollIntoView({block:'center',behavior:'instant'})`);
      await select(line, '24 个用例');
      for (let i = 0; i < 100 && !(await js("!!document.querySelector('.chat-copy-selection')")); i++)
        await delay(15);
      await copy('.chat-copy-selection', '24 个用例');
      await js('getSelection().removeAllRanges()');
      await activateWithEnter(wc, js, summary);

      const failed = {
        ...check,
        status: 'failed',
        tests: { total: 3, passed: 0, failed: 1, skipped: 0, todo: 0, cancelled: 2 },
        detail: '有用例执行失败，请检查测试日志。'
      };
      await show(message('检查未通过。', [check, failed, { ...check, status: 'stale' }]));
      assert.match(await headline(), /工程核验 1\/3 通过/);
      assert.match(await headline(), /27 个用例.*21 项通过.*1 项失败.*2 项跳过.*1 项待办.*2 项取消/);
      await activateWithEnter(wc, js, summary);
      const rows = await js("[...document.querySelectorAll('.project-checks li')].map(item=>item.innerText)");
      assert.match(rows[1], /退出码 0/);
      assert.match(rows[1], /1 项失败.*2 项取消/);
      assert.match(rows[1], /测试日志/);
      assert.ok(rows[2].includes('上次记录 · ' + counts));
      assert.ok(
        await js(`(() => {
        const box = document.querySelector('.project-checks');
        return box.scrollWidth<=box.clientWidth && box.getBoundingClientRect().right<=innerWidth;
      })()`),
        theme
      );
      await activateWithEnter(wc, js, summary);

      await show(
        message('没有实际通过的测试。', [
          { ...check, status: 'failed', tests: { ...check.tests, total: 3, passed: 0 } }
        ])
      );
      assert.match(await headline(), /未运行用例.*2 项跳过.*1 项待办/);
      const empty = {
        ...check,
        status: 'failed',
        tests: { ...check.tests, total: 0, passed: 0, skipped: 0, todo: 0 }
      };
      await show(message('未执行测试。', [empty]));
      assert.match(await headline(), /未发现测试用例/);
      await show(message('另一组没有找到用例。', [check, empty]));
      assert.match(await headline(), /24 个用例.*另有 1 项检查未发现用例/);
      await show(message('统计互相矛盾。', [{ ...check, tests: { ...check.tests, total: 1 } }]));
      assert.match(await headline(), /用例统计不完整/);
      assert.doesNotMatch(await headline(), /21 项通过/);
      await show(message('上次结果缺失。', [{ ...check, tests: { ...check.tests, incomplete: true } }]));
      assert.match(await headline(), /工程核验 0\/1 通过.*失败/s);
      assert.match(await headline(), /统计不完整/);
      await show(message('历史记录损坏。', [{ ...check, tests: { ...check.tests, passed: '<img src=x>' } }]));
      assert.match(await headline(), /用例统计不可用/);
      assert.doesNotMatch(await headline(), /img|NaN/);

      const recheck = {
        logId: 'original-test',
        outcome: '核验失败',
        exitCode: 1,
        tests: { total: 23, passed: 21, failed: 2, skipped: 0, todo: 0, cancelled: 0 }
      };
      await show(message('修复后已重跑测试。', [{ ...check, recheck }]));
      assert.match(await headline(), /工程核验 1\/1 通过 · 复验对比/);
      assert.ok((await headline()).includes(counts));
      assert.doesNotMatch(await headline(), /23 个用例|2 项失败/);
      await activateWithEnter(wc, js, summary);
      const comparison = '.project-checks .check-comparison';
      assert.ok(
        await js(`(() => {
          const box = document.querySelector('${comparison}');
          const list = box.closest('details');
          return innerWidth <= 390 && list.open && document.activeElement === list.querySelector('summary') &&
            list.scrollWidth <= list.clientWidth && list.getBoundingClientRect().right <= innerWidth &&
            [...box.children].every(child => child.scrollWidth <= child.clientWidth);
        })()`),
        theme
      );
      const comparedRows = () =>
        js(`[...document.querySelectorAll('${comparison} > *')].map(node => node.innerText)`);
      const [before, previous, after, now] = await comparedRows();
      assert.equal(before, '引用记录');
      assert.match(previous, /核验失败.*退出码 1.*23 个用例 · 21 项通过，2 项失败/s);
      assert.equal(after, '本次复验');
      assert.match(now, /已通过.*退出码 0 · 1.2 秒/s);
      assert.ok(now.includes(counts));
      const original = comparison + ' dd:first-of-type .check-case-detail';
      await js(`document.querySelector('${original}').scrollIntoView({block:'center',behavior:'instant'})`);
      await select(original, '23 个用例');
      for (let i = 0; i < 100 && !(await js("!!document.querySelector('.chat-copy-selection')")); i++)
        await delay(15);
      await copy('.chat-copy-selection', '23 个用例');
      await js('getSelection().removeAllRanges()');

      await show(
        message('修复后已按原命令复验。', [{ ...check, recheck: { ...recheck, source: 'initial' } }])
      );
      assert.deepEqual(await comparedRows(), ['首次检查', previous, '本次复验', now]);
      const firstLabel = comparison + ' dt:first-of-type';
      await js(`document.querySelector('${firstLabel}').scrollIntoView({block:'center',behavior:'instant'})`);
      await select(firstLabel, '首次检查');
      for (let i = 0; i < 100 && !(await js("!!document.querySelector('.chat-copy-selection')")); i++)
        await delay(15);
      await copy('.chat-copy-selection', '首次检查');
      await js('getSelection().removeAllRanges()');

      await show(
        message('尚无本次复验结果。', [
          { ...check, recheck, status: 'stale' },
          { ...check, recheck, status: 'pending' },
          { ...check, recheck, status: 'missing' },
          { ...check, recheck, exitCode: undefined }
        ])
      );
      assert.match(await headline(), /工程核验 0\/4 通过/);
      assert.doesNotMatch(await headline(), /个用例/);
      assert.deepEqual(
        (await comparedRows()).filter((_, index) => index % 4 === 3),
        ['需重跑', '等待结果', '结果缺失', '结果缺失']
      );
      await show(
        message('退出码为零，但仍有测试失败。', [
          { ...check, recheck: { ...recheck, exitCode: 0 }, tests: failed.tests }
        ])
      );
      assert.match(await headline(), /工程核验 0\/1 通过.*3 个用例/s);
      assert.match((await comparedRows())[1], /核验失败.*退出码 0/s);
      assert.match((await comparedRows())[3], /失败.*退出码 0.*1 项失败/s);
      await activateWithEnter(wc, js, summary);
    }
  } finally {
    wc.debugger.detach();
    await js("document.documentElement.dataset.theme='light'");
  }
  console.log(
    'PASS Project test counts distinguish skipped, cancelled, stale and empty runs with keyboard and copy'
  );
}

async function checkDeliveryResults(wc, js, select, copy) {
  const initial = [
    { label: '交付 one.txt', passed: true },
    {
      label: '正文 two.txt · 须包含指定文字',
      contentPath: '/private/deliveries/two.txt',
      repair: 'pending',
      passed: false,
      detail: '尚未确认本轮交付的文件。'
    },
    {
      label: '正文 two.txt · 不得出现草稿',
      contentPath: '/private/deliveries/two.txt',
      repair: 'pending',
      passed: false
    },
    {
      label: '正文 three.txt · ' + 'long'.repeat(60),
      contentPath: 'C:\\private\\three.txt',
      repair: 'pending',
      passed: false,
      detail: '<img src=x> 缺少指定文字。'
    }
  ];
  let revision = 0;
  async function show(runStatus, requirements, waiting = false) {
    const routeBadge = 'delivery-' + ++revision;
    const message = {
      id: 'output',
      role: 'assistant',
      content: '核验文件',
      runStatus,
      requirements,
      routeBadge,
      createdAt: Date.now()
    };
    const presence = waiting
      ? {
          sessionId: 'chat',
          phase: 'approval_needed',
          pendingApproval: {
            id: 'confirm',
            sessionId: 'chat',
            title: '审批文件写入',
            detail: 'two.txt',
            toolName: 'write_file',
            createdAt: Date.now()
          }
        }
      : {};
    await js(`window.showChecks(${JSON.stringify(message)},undefined,${JSON.stringify(presence)})`);
    for (let i = 0; i < 80; i++) {
      if (await js("document.querySelector('.tier-tag')?.textContent===" + JSON.stringify(routeBadge))) break;
      await delay(15);
    }
    assert.equal(await js("document.querySelector('.tier-tag')?.textContent"), routeBadge);
    return js(`(() => {
      const panel=document.querySelector('.delivery-checks');
      const box=panel.getBoundingClientRect();
      return {
        summary: panel.querySelector('summary [role=status]').textContent,
        list:[...panel.querySelectorAll('ul[aria-label="用户原始要求"] li')].map(li=>li.textContent),
        open:panel.open,html:panel.outerHTML,
        fits:box.left>=0 && box.right<=innerWidth && panel.scrollWidth<=panel.clientWidth
      };
    })()`);
  }
  for (const theme of ['dark', 'light']) {
    await js(`document.documentElement.dataset.theme='${theme}'`);
    const pending = await show('running', initial);
    assert.match(pending.summary, /交付核验 1\/4/);
    assert.match(pending.summary, /正在补齐 2 份文件/);
    assert.equal(pending.list.length, 4);
    assert.match(pending.list[1], /尚未确认本轮交付/);
    assert.match(pending.list[3], /<img src=x> 缺少指定文字/);
    assert.doesNotMatch(pending.html, /private|<img /);
    assert.ok(pending.open && pending.fits, theme);
    const pageReceipt = { origin: 'https://example.test', text: '订单已确认 <img src=x> ' + 'X'.repeat(160) };
    const check = { label: '核对提交或发送结果', passed: true, pageReceipt };
    const proof = await show('completed', [check]);
    assert.match(proof.summary, /已核对网页回执/);
    assert.doesNotMatch(proof.summary, /网页原文/);
    assert.ok(proof.list[0].includes(pageReceipt.origin + pageReceipt.text));
    assert.doesNotMatch(proof.html, /<img /);
    await js("document.querySelector('.delivery-checks summary').click()");
    assert.ok(
      await js(`(() => {
      const line = document.querySelector('.delivery-page-receipt bdi:last-child');
      return getComputedStyle(line).userSelect === 'text' && line.scrollWidth <= line.clientWidth &&
        line.getBoundingClientRect().right <= innerWidth;
    })()`)
    );
    const disputed = await show('needs_verification', [{ ...check, passed: false }]);
    assert.doesNotMatch(disputed.html, /已核对网页回执|订单已确认/);

    const pageSource = { origin: 'https://shop.test', text: '订单号：  A-17 <img src=x>' };
    const source = { label: '核对订单号', passed: true, pageSource };
    const verified = await show('completed', [source]);
    assert.match(verified.summary, /已核对网页原文/);
    assert.doesNotMatch(verified.html, /网页回执|<img /);
    assert.ok(verified.list[0].includes(pageSource.origin + pageSource.text));
    await js("document.querySelector('.delivery-checks summary').click()");
    wc.debugger.attach();
    try {
      for (const [part, expected] of [
        ['first', pageSource.origin],
        ['last', '订单号：  A-17']
      ]) {
        const selector = '[aria-label="网页原文"] bdi:' + part + '-child';
        await js(`document.querySelector('${selector}').scrollIntoView({block:'center',behavior:'instant'})`);
        await select(selector, expected);
        for (let i = 0; i < 100 && !(await js("!!document.querySelector('.chat-copy-selection')")); i++)
          await delay(15);
        await copy('.chat-copy-selection', expected);
        await js('window.getSelection().removeAllRanges()');
      }
    } finally {
      wc.debugger.detach();
    }
    const unverified = await show('needs_verification', [{ ...source, passed: false }]);
    assert.doesNotMatch(unverified.html, /网页原文|shop\.test|A-17/);
  }
  const awaiting = await show('running', initial, true);
  assert.match(awaiting.summary, /需补齐 2 份文件，等待审批/);
  assert.doesNotMatch(awaiting.summary, /正在补齐/);
  for (const status of ['stopped', 'failed', 'partially_completed', 'needs_verification']) {
    const ended = await show(status, initial);
    assert.match(ended.summary, /2 份文件仍待处理/);
    assert.doesNotMatch(ended.html, /正在补齐|补齐中|等待审批/);
  }
  const repaired = initial.map((row) =>
    row.repair ? { ...row, repair: 'verified', passed: true, detail: undefined } : row
  );
  const mixed = await show('partially_completed', [
    ...repaired.slice(0, 3),
    { ...initial[3], repair: 'incomplete' }
  ]);
  assert.match(mixed.summary, /已补齐 1 份文件/);
  assert.match(mixed.summary, /1 份文件仍待处理/);
  assert.ok(mixed.open && mixed.fits);
  const done = await show('completed', repaired);
  assert.match(done.summary, /交付核验 4\/4/);
  assert.match(done.summary, /已补齐 2 份文件/);
  assert.equal(done.open, false);
  wc.debugger.attach();
  try {
    const selector = '.delivery-checks > summary';
    await activateWithEnter(wc, js, selector);
    assert.equal(await js("document.querySelector('.delivery-checks').open"), true);
    assert.notEqual(await js('getComputedStyle(document.activeElement).outlineStyle'), 'none');
    await activateWithEnter(wc, js, selector);
    assert.equal(await js("document.querySelector('.delivery-checks').open"), false);
  } finally {
    wc.debugger.detach();
  }
  const ordinary = await show('completed', [initial[0]]);
  assert.equal(ordinary.summary, '交付核验 1/1');
  console.log(
    'PASS Delivery checks count files separately, retain reasons and stop reporting pending repairs after interruption'
  );
}
