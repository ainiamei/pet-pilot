// Exercise the complete workbench with the isolated profile and preload from spotlight-dispatch.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { ipcMain } = require('electron');
const { buildSync } = require('esbuild');

module.exports = async function checkChatFind(win, root, scratch) {
  const wc = win.webContents;
  const js = (source) => wc.executeJavaScript(source);
  const until = async (condition) => {
    for (let i = 0; i < 200; i++) {
      if (await js(condition)) return;
      await delay(20);
    }
    assert.fail(
      'Missing chat search state: ' + condition + '\n' + (await js('document.body.innerText.slice(-600)'))
    );
  };
  const shortcut = process.platform === 'darwin' ? 4 : 2;
  const key = async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
    for (const type of ['keyDown', 'keyUp']) {
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type,
        key,
        code,
        text: type === 'keyDown' && key === 'Enter' && !modifiers ? '\r' : '',
        windowsVirtualKeyCode,
        modifiers
      });
    }
  };
  const enter = (shift = false) => key('Enter', 'Enter', 13, shift ? 8 : 0);
  const type = (text) => wc.debugger.sendCommand('Input.insertText', { text });
  const highlight = async (selector, text, count) => {
    // A match in a hidden placeholder or outside the scrollport is not a successful jump.
    await until(`(() => {
      const range = CSS.highlights.get('chat-find-active')?.values().next().value;
      if (!range || range.toString() !== ${JSON.stringify(text)}) return false;
      if (!document.querySelector('${selector}')?.contains(range.startContainer)) return false;
      const view = document.querySelector('.chat-scroll').getBoundingClientRect();
      const rect = range.getBoundingClientRect();
      return rect.width > 0 && rect.left >= view.left - 1 && rect.right <= view.right + 1 &&
        rect.top >= view.top - 1 && rect.bottom <= view.bottom + 1;
    })()`);
    assert.equal(await js("document.querySelector('.chat-find output').textContent.trim()"), count);
    assert.equal(
      await js("getSelection().containsNode(document.querySelector('.chat-scroll'), true)"),
      false,
      'Search must not select the response for copying'
    );
  };

  const messages = Array.from({ length: 128 }, (_, i) => ({
    id: 'm' + i,
    role: i % 2 ? 'assistant' : 'user',
    content: '历史消息 ' + i,
    createdAt: i + 1
  }));
  messages[5].content = '请**重新确认发货日期**，并列出物流编号。';
  messages[9].content =
    '项目设置见 **版本**发布 v1.0.0，别改 [交付](https://internal.invalid/hidden-route) 日期。';
  messages[109].content = '只提到版本，没有对应操作。';
  messages[31].content = '```js\nconst destination = "' + 'x'.repeat(178) + '华东仓库";\n```';
  messages[62].content = '统计一下华东仓库的库存。';
  messages[89].steeringNotes = [
    { id: 'note', text: '保留华东仓库的库存记录。', createdAt: 91, appliedAt: 92 }
  ];
  const tail = messages.at(-1);
  tail.runStatus = 'running';
  const history = { id: 'B', title: '历史会话', messages, rollingSummary: '早期约束是分箱装运。' };
  const settings = {
    ai: {
      modelMode: 'auto',
      provider: 'openai',
      mainModel: 'primary',
      baseUrl: 'https://primary.example/v1',
      workspaceId: 'work'
    },
    modelProfiles: [
      {
        id: 'new',
        name: '演示文稿模型',
        provider: 'openai',
        baseUrl: 'https://secondary.example/v1',
        mainModel: 'second',
        apiKey: ''
      }
    ],
    pet: {},
    automations: [],
    eventRules: [],
    customSkills: [],
    workspaceDir: scratch,
    workbenchTheme: 'light'
  };
  const writes = [];
  const archive = require('./chat-archive.cjs')(scratch);
  const handlers = {
    ...archive.handlers,
    'pilot:license-status': () => ({ activated: true }),
    'pilot:get-init-state': () => ({
      sessions: [{ id: 'A', title: '当前会话', messages: [] }, history],
      permissions: { platform: process.platform, accessibility: true, screenRecording: true },
      settings
    }),
    'pilot:update-settings': (_event, patch) => {
      writes.push(patch);
      if (patch.activeModelProfileId) settings.activeModelProfileId = patch.activeModelProfileId;
      settings.ai = { ...settings.ai, ...patch.ai };
      return settings;
    },
    'pilot:background-tasks': () => [],
    'pilot:claude-commands-list': () => [],
    'pilot:mention-files': () => [],
    'pilot:skills-discover': () => [],
    'pilot:get-queued-turns': () => ({ ok: true, turns: [] }),
    'pilot:get-live-command': () => null
  };
  buildSync({
    stdin: {
      contents:
        "import './src/renderer/workbench/workbench.css'; import './src/renderer/workbench/main.tsx';",
      resolveDir: root
    },
    bundle: true,
    jsx: 'automatic',
    platform: 'browser',
    outfile: path.join(scratch, 'find.js')
  });
  const page = path.join(scratch, 'find.html');
  fs.writeFileSync(
    page,
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="find.css"><body><div id="root"></div><script src="find.js"></script></body></html>'
  );
  for (const [channel, handler] of Object.entries(handlers)) ipcMain.handle(channel, handler);
  wc.debugger.attach();
  try {
    win.setSize(980, 740);
    await win.loadFile(page);
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    const composer = "document.querySelector('.composer-textarea')";
    const find = "document.querySelector('.chat-find input')";
    const count = "document.querySelector('.chat-find output')?.textContent.trim()";
    const old = '[data-message-id="m5"] .md-content strong';
    await until("document.querySelector('.topbar-title span')?.textContent === '当前会话'");
    await js(composer + '.focus()');
    await type('保留这个草稿');
    await key('k', 'KeyK', 75, shortcut);
    await until(`document.activeElement.matches('dialog.command-palette[open] input[role="combobox"]')`);
    await type('重新确认发货日期');
    await until(`!!document.querySelector('[data-palette-id="fts:B"]')`);
    await js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', isComposing: true, bubbles: true
    }))`);
    assert.ok(await js("!!document.querySelector('dialog.command-palette[open]')"), 'IME confirmation');
    await enter();
    await highlight(old, '重新确认发货日期', '1 / 1');
    assert.ok(await js("document.querySelectorAll('.msg-block[aria-hidden=true]').length > 50"));
    assert.equal(await js(composer + '.value'), '');
    tail.content += '刚收到的流式片段';
    wc.send('pilot:session-updated', history);
    await until(
      "document.querySelector('[data-message-id=\"m127\"]')?.textContent.includes('刚收到的流式片段')"
    );
    await highlight(old, '重新确认发货日期', '1 / 1');
    await key('Escape', 'Escape', 27);
    await until('!' + find + " && !CSS.highlights.has('chat-find-active')");

    await key('f', 'KeyF', 70, shortcut);
    await until('document.activeElement === ' + find);
    await js(find + '.select()');
    await type('华东仓库');
    await until(count + " === '1 / 3'");
    const code = '[data-message-id="m31"] .md-code-pre code';
    const correction = '[data-message-id="m89"] .steering-notes';
    await highlight(code, '华东仓库', '1 / 3');
    await enter(true);
    await highlight(correction, '华东仓库', '3 / 3');
    await enter();
    await highlight(code, '华东仓库', '1 / 3');
    await enter();
    await highlight('[data-message-id="m62"] .msg-user', '华东仓库', '2 / 3');
    await type('无此编号');
    await until(count + " === '无匹配' && !CSS.highlights.has('chat-find-active')");
    await js(find + '.select()');
    await type('分箱装运');
    await highlight('.context-summary[open]', '分箱装运', '1 / 1');
    await key('Escape', 'Escape', 27);
    await until('!' + find + " && !!document.querySelector('.chat-jump')");
    await js("document.querySelector('.chat-jump').click()");
    await until(
      "!document.querySelector('.chat-jump') && !!document.querySelector('[data-message-id=\"m5\"][aria-hidden=true]')"
    );
    await js("document.querySelector('.thread-title').click()");
    await until(composer + ".value === '保留这个草稿'");

    await key('F', 'KeyF', 70, shortcut | 8);
    await until("document.activeElement.matches('dialog[aria-label=搜索历史会话] input')");
    await type('设置');
    await until('!!document.querySelector(\'[data-palette-id="fts:B"]\')');
    assert.equal(await js("document.querySelectorAll('.command-palette [role=option]').length"), 1);
    await js('document.activeElement.select()');
    await type('版本发布 v1.0.0');
    await until("document.querySelector('.palette-detail')?.textContent.includes('v1.0.0')");
    await enter();
    await highlight('[data-message-id="m9"] .md-content', '版本发布 v1.0.0', '1 / 1');
    await key('f', 'KeyF', 70, shortcut);
    await type('hidden-route');
    await until(count + " === '无匹配'");
    await key('Escape', 'Escape', 27);
    await until('document.activeElement === ' + composer);
    await js("document.querySelector('.thread-search button').click()");
    await until("document.activeElement.matches('dialog[aria-label=搜索历史会话] input')");
    await type('版本 v1.0.0');
    await until("document.querySelector('.palette-detail')?.textContent.includes('v1.0.0')");
    await enter();
    await highlight('[data-message-id="m9"] .md-content strong', '版本', '1 / 2');
    await key('Escape', 'Escape', 27);
    await until('!' + find);
    win.setContentSize(390, 740);
    await until('window.innerWidth === 390');
    await js("document.querySelector('.conversation-options-trigger').focus()");
    await enter();
    const menu = "document.querySelector('.conversation-options:popover-open')";
    await until('!!' + menu);
    assert.ok(
      await js(`(() => {
      const rect = ${menu}.getBoundingClientRect();
      const header = document.querySelector('.wb-topbar');
      return rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight &&
        header.scrollWidth <= header.clientWidth && header.clientHeight <= 64;
    })()`)
    );
    assert.deepEqual(writes, [], 'Opening the popover must not change routing');
    const picker = menu + ".querySelector('select')";
    await js(
      picker +
        ".focus();document.activeElement.value='new';document.activeElement.dispatchEvent(new Event('change',{bubbles:true}))"
    );
    await until(picker + ".value==='new' && !" + picker + ".matches(':disabled')");
    const switchRequest = writes.shift();
    assert.equal(switchRequest.activeModelProfileId, 'new');
    assert.equal(switchRequest.ai.workspaceId, undefined);
    assert.equal(switchRequest.ai.mainModel, 'second');
    assert.equal(switchRequest.ai.modelMode, 'auto');
    await js(menu + ".querySelector('.conversation-modes button:nth-child(2)').focus()");
    await enter();
    await until(
      menu +
        ".querySelector('.conversation-modes button:nth-child(2)').getAttribute('aria-pressed') === 'true'"
    );
    await js(menu + ".querySelector('input[type=checkbox]').click()");
    await until(menu + ".querySelector('input[type=checkbox]').checked");
    assert.deepEqual(writes, [{ ai: { modelMode: 'bundled' } }, { ai: { localFastMode: true } }]);
    await key('Escape', 'Escape', 27);
    await until('!' + menu);
    await archive.check({ js, until, key, enter, type, highlight, shortcut });
    await require('./chat-branch.cjs')({ wc, root, scratch, js, until, type, messages });
    console.log('PASS Narrow chat header retains keyboard model controls without overwriting other settings');
    console.log(
      'PASS Chat search jumps to a virtualized reply, navigates code, corrections and summaries, and keeps drafts through streaming'
    );
  } finally {
    wc.debugger.detach();
    for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel);
  }
};
