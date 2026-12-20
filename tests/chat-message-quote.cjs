// The chat-copy fixture builds the actual workbench bundle. Exercise its native
// selection, draft archive, and preload without touching the system clipboard.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { ipcMain } = require('electron');
const { buildSync } = require('esbuild');

module.exports = async function checkMessageQuotes(win, scratch, copied) {
  // Validate the exact offsets captured by Chromium with the production main-process parser.
  const bundle = path.join(scratch, 'message-quotes.cjs');
  buildSync({
    stdin: {
      contents: [
        "export { sourceQuoteContext } from './sourceReferences';",
        "export { checkDiagnoses } from './checkDiagnosis';",
        "export { checkStamp } from './quotedChecks';",
        "export { captureCheckInputs, projectPath } from './projectEvidence';",
        "export { checkRequestProblem } from './checkFollowUpGuard';"
      ].join('\n'),
      resolveDir: path.resolve(__dirname, '../src/main/agent'),
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    outfile: bundle
  });
  const {
    sourceQuoteContext,
    checkDiagnoses,
    checkStamp,
    captureCheckInputs,
    projectPath,
    checkRequestProblem
  } = require(bundle);
  const wc = win.webContents;
  const js = (script) => wc.executeJavaScript(script);
  const until = async (condition) => {
    for (let i = 0; i < 150; i++) {
      if (await (typeof condition === 'string' ? js(condition) : condition())) return;
      await delay(15);
    }
    assert.fail(
      'Missing quote state ' + String(condition) + '\n' + (await js('document.body.innerText.slice(-450)'))
    );
  };
  const field = "document.querySelector('.composer-textarea')";
  const action = 'button[aria-label="引用选中内容"]';
  const chip = '.composer-source-quote[data-quote-kind="message"]';
  const sentChip = '.sent-source-quote[data-quote-kind="message"]';
  const get = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const count = (n) => until('document.querySelectorAll(' + JSON.stringify(chip) + ').length===' + n);
  const click = (selector) => js(get(selector) + '.click()');
  // A real mousedown normally collapses a native text selection before click.
  const clickSelected = async (selector) => {
    const point = await js(`(() => {
      const button=${get(selector)};
      button.scrollIntoView({block:'center',behavior:'instant'});
      const rect=button.getBoundingClientRect();
      const x=rect.left + rect.width/2, y=rect.top + rect.height/2;
      return document.elementFromPoint(x,y)?.closest('button')===button ? {x,y} : null;
    })()`);
    assert.ok(point, selector);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
        type,
        ...point,
        button: 'left',
        buttons: type === 'mousePressed' ? 1 : 0,
        clickCount: 1
      });
    }
  };
  const preview = async (selector, expected) => {
    await click(selector + ' .quote-label');
    await until(get(selector + ' .quote-preview pre') + '?.textContent===' + JSON.stringify(expected));
  };
  const enter = async (selector) => {
    await until('!!' + get(selector));
    await js(get(selector) + '.focus()');
    assert.ok(await js('document.activeElement===' + get(selector)));
    for (const type of ['keyDown', 'keyUp']) {
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type,
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        text: type === 'keyDown' ? '\r' : ''
      });
    }
  };
  const copyExcerpt = async (selector, expected) => {
    const before = copied.length;
    const button = selector + ' .quote-copy';
    await enter(button);
    await until(() => copied.length > before);
    assert.deepEqual(copied.slice(before), [expected]);
    await until(get(selector + ' .quote-actions [role="status"]') + '?.textContent==="已复制"');
    assert.ok(await js('document.activeElement===' + get(button)));
  };
  const select = async (start, end = start) => {
    // Select backwards across inline formatting, including selections spanning two messages.
    await js(
      'document.activeElement.blur();getSelection().setBaseAndExtent(' +
        get(end) +
        '.firstChild,' +
        get(end) +
        '.firstChild.length,' +
        get(start) +
        '.firstChild,0)'
    );
    await until('!!' + get('.chat-copy-selection'));
  };
  const show = async (selector = '[data-message-id="reply"] .md-code-pre code') => {
    await win.loadFile(path.join(scratch, 'chat.html'));
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await js('window.showLiveConversation()');
    await until('!!' + get(selector));
  };
  const session = {
    id: 'first',
    title: '原会话',
    workspaceDir: scratch,
    messages: [
      { id: 'ask', role: 'user', content: 'expanded internal prompt', originalPrompt: '请核对含税金额' },
      {
        id: 'reply',
        role: 'assistant',
        runStatus: 'running',
        content:
          '<think>内部内容</think>核对🌙 税额。\n\n仅 **核对🌙** [税额](https://example.invalid/hidden) 和小计。\n\n' +
          '```js\nconst n = "<tag>";\n\n  return n;\n```'
      }
    ]
  };
  const requests = [];
  const receipt = Promise.withResolvers();
  const success = { ok: true, persistent: true };
  let archive;
  let secondary = { id: 'second', title: '空会话', messages: [] };
  const handlers = {
    'pilot:get-init-state': () => ({
      sessions: [session, secondary],
      permissions: { platform: process.platform }
    }),
    'pilot:claude-commands-list': () => [],
    'pilot:background-tasks': () => [],
    'pilot:load-workbench-drafts': () => ({ ...success, archive }),
    'pilot:save-workbench-drafts': (_, value) => {
      archive = JSON.parse(JSON.stringify(value));
      return success;
    },
    'pilot:turn-checkpoint-record': () => true,
    'pilot:save-pasted-image': () => ({
      ok: true,
      image: {
        label: '截图',
        path: 'screenshot.png',
        preview: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='
      }
    }),
    'pilot:send-prompt': (_, input) => {
      requests.push(input);
      if (input.sessionId === 'second')
        return { ok: true, sessionId: 'second', requestId: input.requestId, executionId: 'terminal-job' };
      return receipt.promise;
    }
  };
  const original = '.msg-user > div:first-child';
  const argument = '.md-content strong';
  const link = '.md-content a';
  const question = '请解释这两段。';
  const code = 'const n = "<tag>";\n\n  return n;';
  async function checkTerminalQuotes() {
    const passage = '🌙 错误\n第二行';
    const logs = [
      '前文不要发送\n'.repeat(24) + '重复 🌙 错误\r\n第二行\n重复 🌙 错误\r\n第二行\r结束\r\n',
      '完整输出首行\r\n行二\n行三\n行四',
      '超长文本\n' + 'x'.repeat(8001),
      '无归属记录'
    ].map((output, toolIndex) => ({
      id: 'attempt-' + toolIndex,
      messageId: 'result',
      toolIndex,
      toolId: 'call-' + toolIndex,
      output,
      command: 'npm test',
      timestamp: Date.now(),
      exitCode: 1,
      durationMs: 20,
      cwd: scratch
    }));
    const report = {
      id: 'second',
      title: '命令记录',
      workspaceDir: scratch,
      messages: [
        { id: 'request', role: 'user', content: '请执行检查。' },
        {
          id: 'result',
          role: 'assistant',
          content: '检查未通过。',
          runStatus: 'failed',
          toolCalls: logs.map(({ toolId }, i) => ({
            id: toolId,
            name: ['run_shell', 'verify_project', 'run_shell', 'read_file'][i],
            status: 'error'
          }))
        }
      ],
      terminalLogs: logs
    };
    const publish = (next) => wc.send('pilot:session-updated', next);
    publish(report);
    wc.send('pet:command', { type: 'switchWorkbenchTab', tab: 'tasks', sessionId: report.id });
    const activity = '[data-message-id="result"] .turn-activity > summary';
    await enter(activity);
    const output = (i) => '.terminal-result[data-command-id="attempt-' + i + '"] .command-output';
    const quick = (i) => '.terminal-result[data-command-id="attempt-' + i + '"] [data-action="quote-output"]';
    const quoted = '.composer-source-quote[data-quote-kind="terminal"]';
    const draft = '这两处报错的原因是什么？';
    const selected = () => archive.drafts.second?.sourceQuotes;
    await until('!!' + get(output(0)));
    await js(field + '.focus()');
    await wc.debugger.sendCommand('Input.insertText', { text: draft });
    await until(() => archive.drafts.second?.prompt === draft);
    await select(output(0), output(1));
    assert.equal(await js('!!' + get(action)), false, 'Cross-command text remains copy-only');
    await js('getSelection().removeAllRanges()');
    await until('!' + get('.chat-copy-selection'));
    // A planted log bound to a non-shell call must never be quotable, even when visible.
    if (await js('!!' + get(output(3)))) {
      await select(output(3));
      assert.equal(await js('!!' + get(action)), false);
      assert.ok(await js('!' + get(quick(3)) + ' || ' + get(quick(3)) + '.disabled'));
      await js('getSelection().removeAllRanges()');
    }
    const drag = async () => {
      const collapsed = '重复 ' + passage + '\n结束';
      assert.equal(await js(get(output(0)) + '.textContent'), collapsed);
      const start = collapsed.indexOf(passage);
      await js(`(() => {
        const node=${get(output(0))}.firstChild;
        getSelection().setBaseAndExtent(node,${start + passage.length},node,${start});
      })()`);
      await until('!!' + get(action));
      assert.equal(await js('String(getSelection())'), passage);
    };
    await drag();
    const before = copied.length;
    await click('.chat-copy-selection');
    await until(() => copied.length > before);
    assert.deepEqual(copied.slice(before), [passage]);
    await enter(action);
    await until(() => selected()?.length === 1);
    await preview(quoted, passage);
    assert.match(await js(get(quoted + ' .quote-caption') + '.textContent'), /失败.*退出码 1/);
    const [part] = selected();
    const original = logs[0].output.replace(/\r\n?/g, '\n');
    const start = original.lastIndexOf(passage);
    assert.match(part.digest, /^[a-f0-9]{64}$/);
    assert.deepEqual(part, {
      kind: 'terminal',
      id: part.id,
      sessionId: report.id,
      messageId: 'result',
      logId: logs[0].id,
      start,
      end: start + passage.length,
      digest: part.digest
    });
    // The row is unmounted and the duplicate text lies beyond the pre's viewport.
    // Locate by receipt and exact offset, then restore focus without changing the draft.
    const locate = quoted + ' .quote-locate';
    await enter(activity);
    await until('!' + get(output(0)));
    await enter(locate);
    await until(`(() => {
      const pre = ${get(output(0))};
      const range = CSS.highlights.get('chat-find-active')?.values().next().value;
      if (!range || pre?.dataset.expanded!=='true' || pre.textContent!==${JSON.stringify(original)} ||
        range.toString()!==${JSON.stringify(passage)} || range.startContainer!==pre.firstChild ||
        range.endContainer!==pre.firstChild || range.startOffset!==${start} || range.endOffset!==${part.end}) return false;
      const rect = range.getClientRects()[0];
      const inner = pre.getBoundingClientRect();
      const outer = document.querySelector('.chat-scroll').getBoundingClientRect();
      return rect?.width>0 && rect.top>=Math.max(inner.top,outer.top)-1 &&
        rect.bottom<=Math.min(inner.bottom,outer.bottom)+1;
    })()`);
    assert.equal(await js('String(getSelection())'), '');
    await until('document.activeElement===' + get('.chat-find-return'));
    await enter('.chat-find-return');
    await until('document.activeElement===' + get(locate) + ' && !CSS.highlights.has("chat-find-active")');
    assert.equal(await js(field + '.value'), draft);
    if (!(await js(get(activity) + '.parentElement.open'))) await enter(activity);
    await until('!!' + get(output(0)));
    if (await js(get(output(0)) + '.dataset.expanded==="true"')) {
      await enter('.terminal-result[data-command-id="attempt-0"] [data-action="toggle-output"]');
      await until(get(output(0)) + '.dataset.expanded==="false"');
    }
    console.log(
      'PASS Locating a terminal quote opens the exact duplicate in a collapsed command and returns keyboard focus'
    );
    const changed = structuredClone(report);
    changed.terminalLogs[0].exitCode = 0;
    publish(changed);
    await until('!!' + get(quoted + ' .quote-preview [role="alert"]'));
    assert.equal(await js('!!' + get(quoted + ' .quote-preview pre')), false);
    await click(quoted + ' .source-remove');
    await until('!' + get(quoted));
    await until(() => !selected()?.length);
    publish(report);
    await until(get(output(0)) + '.closest(".terminal-result").innerText.includes("退出码 1")');
    await drag();
    await clickSelected(quick(0));
    await until(() => selected()?.length === 1);
    assert.equal(selected()[0].digest, part.digest);
    assert.notEqual(selected()[0].id, part.id);
    await js('getSelection().removeAllRanges()');
    await enter(quick(2));
    await until('document.body.innerText.includes("8,000")');
    assert.equal(selected().length, 1, 'A long output cannot be silently shortened');
    await enter(quick(1));
    await until(() => selected()?.length === 2);
    const full = logs[1].output.replace(/\r\n?/g, '\n');
    await preview(quoted + ':nth-child(2)', full);
    assert.ok(
      await js(`innerWidth <= 390 && Array.from(document.querySelectorAll('[data-action="quote-output"]')).every(button=>{
      const box=button.getBoundingClientRect();
      return box.width>=24 && box.height>=24 && box.left>=0 && box.right<=innerWidth;
    })`)
    );
    assert.equal(await js(field + '.value'), draft);
    assert.equal(requests.length, 1, 'Attaching terminal output never dispatches a request');
    const quotes = selected();
    assert.doesNotMatch(JSON.stringify(archive), /错误|完整输出|前文不要发送|npm test/);
    await enter('.composer-textarea');
    await until(() => requests.length === 2);
    assert.deepEqual(requests[1].sourceQuotes, quotes);
    assert.equal(requests[1].prompt, draft);
    const context = sourceQuoteContext(report, requests[1].sourceQuotes);
    assert.deepEqual(
      JSON.parse(context.slice(context.indexOf('\n') + 1)).map((entry) => entry.text),
      [passage, full]
    );
    assert.doesNotMatch(context, /前文不要发送|npm test/);
    await until('!' + get(quoted) + ' && ' + field + '.value===""');
    console.log(
      'PASS Terminal quotes preserve repeated multiline selections, reject changed receipts and send only explicit excerpts'
    );
  }
  async function checkDetailedOutput() {
    const match = '🧭 [E.7] 失败';
    const rows = '处理模块 🧪\n'.repeat(840);
    const detail = {
      text: [
        '开始',
        '<img data-leak=danger>',
        rows,
        match,
        rows,
        '…（已省略中间输出）…',
        rows,
        match,
        rows,
        '结束'
      ].join('\n'),
      truncated: true
    };
    const summary = '开始\n…（已省略中间输出）…\n结束';
    const log = {
      id: 'detail-attempt',
      messageId: 'details',
      toolIndex: 0,
      toolId: 'build-call',
      output: summary,
      command: 'npm run build',
      timestamp: Date.now(),
      exitCode: 1,
      durationMs: 610,
      cwd: scratch,
      detail: {
        length: detail.text.length,
        digest: createHash('sha256').update(detail.text).digest('hex'),
        truncated: detail.truncated
      }
    };
    secondary = {
      id: 'second',
      title: '详细记录',
      workspaceDir: scratch,
      terminalLogs: [log],
      messages: [
        { id: 'detail-request', role: 'user', content: '运行构建' },
        {
          id: log.messageId,
          role: 'assistant',
          content: '构建未通过。',
          runStatus: 'failed',
          toolCalls: [{ id: log.toolId, name: 'run_shell', args: { command: log.command }, status: 'error' }]
        }
      ]
    };
    const initial = requests.length;
    const reads = [];
    const expectedTarget = { sessionId: secondary.id, messageId: log.messageId, logId: log.id };
    const valid = { ok: true, ...detail };
    let response = valid;
    ipcMain.handle('pilot:read-terminal-detail', (_event, target) => {
      reads.push(target);
      return response;
    });
    const activity = '[data-message-id="details"] .turn-activity > summary';
    const panel = '.terminal-result[data-command-id="detail-attempt"]';
    const toggle = panel + ' [data-action="toggle-detail"]';
    const output = panel + ' .command-output';
    const pre = get(output);
    const search = panel + ' .terminal-detail-search';
    const input = search + ' input';
    const quoted = '.composer-source-quote[data-quote-kind="terminal"]';
    const openDetails = async () => {
      await enter(toggle);
      await until(pre + '?.dataset.detailState==="ready"');
      assert.ok((await js(pre + '.textContent')) === detail.text);
      assert.equal(await js('!!' + get(panel + ' img')), false);
    };
    const start = detail.text.lastIndexOf(match);
    const end = start + match.length;
    const visibleMatch = async (offset, highlight = 'terminal-find-active') => {
      await until(`(() => {
        const pre=${pre};
        const range=CSS.highlights.get('${highlight}')?.values().next().value;
        if(pre?.dataset.detail!=='true'||!range||range.toString()!==${JSON.stringify(match)}||
          range.startContainer!==pre.firstChild||range.startOffset!==${offset})return false;
        const rect=range.getClientRects()[0];
        const inner=pre.getBoundingClientRect();
        const outer=document.querySelector('.chat-scroll').getBoundingClientRect();
        return rect?.width>0&&rect.top>=Math.max(inner.top,outer.top)-1&&
          rect.bottom<=Math.min(inner.bottom,outer.bottom)+1;
      })()`);
      assert.equal(await js('String(getSelection())'), '');
    };

    wc.send('pilot:session-updated', secondary);
    await enter(activity);
    await until('!!' + get(toggle));
    assert.equal(await js(pre + '.textContent'), summary);
    assert.deepEqual(reads, [], 'Opening the activity must not read the full log');
    await openDetails();
    assert.deepEqual(reads, [expectedTarget]);
    await until('document.activeElement===' + get(input));
    assert.ok(await js('!!' + get(panel + ' .command-truncated')));
    assert.ok(
      await js(`innerWidth<=390&&[${get(panel)},${get(search)}].every(node=>{
      const rect=node.getBoundingClientRect();
      return rect.left>=0&&rect.right<=innerWidth+1&&node.scrollWidth<=node.clientWidth+1;
    })`)
    );
    await wc.debugger.sendCommand('Input.insertText', { text: match });
    await visibleMatch(detail.text.indexOf(match));
    await enter(input);
    await visibleMatch(start);
    assert.match(await js(get(search + ' output') + '.textContent'), /2\s*\/\s*2/);
    await enter(search + ' [data-action="previous-match"]');
    await visibleMatch(detail.text.indexOf(match));
    await enter(search + ' [data-action="next-match"]');
    await visibleMatch(start);
    const before = copied.length;
    await enter(panel + ' [data-action="copy-output"]');
    await until(() => copied.length > before);
    assert.ok(
      copied.length === before + 1 && copied[before] === detail.text,
      'Copy the log without search decorations'
    );
    await js(get(input) + '.focus()');
    for (const type of ['keyDown', 'keyUp']) {
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type,
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27
      });
    }
    await until('document.activeElement===' + get(toggle) + '&&!CSS.highlights.has("terminal-find-active")');
    assert.equal(await js(pre + '.textContent'), summary);

    // A reversed native selection of the second occurrence must survive a
    // reload as offsets into the original output, never the short receipt.
    await openDetails();
    await js(`(() => {
      document.activeElement.blur();
      const node=${pre}.firstChild;
      getSelection().setBaseAndExtent(node,${end},node,${start});
    })()`);
    await until('!!' + get(action));
    await clickSelected(panel + ' [data-action="quote-output"]');
    await until(() => archive.drafts.second?.sourceQuotes?.[0]?.detail === true);
    const [quote] = archive.drafts.second.sourceQuotes;
    assert.deepEqual(quote, {
      ...expectedTarget,
      kind: 'terminal',
      detail: true,
      id: quote.id,
      start,
      end,
      digest: quote.digest
    });
    assert.match(quote.digest, /^[a-f0-9]{64}$/);
    const prompt = '请解释选中的诊断。';
    await js(field + '.focus()');
    await wc.debugger.sendCommand('Input.insertText', { text: prompt });
    await until(() => archive.activeId === 'second' && archive.drafts.second?.prompt === prompt);
    assert.doesNotMatch(JSON.stringify(archive), /处理模块|E\.7|npm run build/);
    await show(activity);
    await until('!!' + get(quoted));
    await preview(quoted, match);
    await copyExcerpt(quoted, match);
    await enter(quoted + ' .quote-locate');
    await visibleMatch(start, 'chat-find-active');
    await enter('.chat-find-return');
    await until('document.activeElement===' + get(quoted + ' .quote-locate'));
    assert.equal(await js(field + '.value'), prompt);
    assert.equal(requests.length, initial, 'Search and copy never send a prompt');
    await enter('.composer-textarea');
    await until(() => requests.length === initial + 1);
    assert.deepEqual(requests.at(-1).sourceQuotes, [quote]);
    const context = sourceQuoteContext(secondary, [quote], undefined, { read: () => detail });
    assert.deepEqual(JSON.parse(context.slice(context.indexOf('\n') + 1)), [
      { kind: 'terminal', text: match, exitCode: 1, outcome: '失败' }
    ]);
    assert.doesNotMatch(context, /处理模块|npm run build/);
    await until('!' + get(quoted) + '&&' + field + '.value===""');
    console.log(
      'PASS Long command output is lazy, searchable and copyable. A duplicate quote reopens at the precise offset after reload'
    );

    // The same length is insufficient. Alter unselected text while keeping
    // the command ID, summary, offsets, and both matches intact.
    response = { ...valid, text: detail.text.replace('处理模块', '替换内容') };
    assert.throws(
      () => sourceQuoteContext(secondary, [quote], undefined, { read: () => response }),
      /已变化/
    );
    if (await js(get(activity) + '.parentElement.open')) {
      await enter(activity);
      await until('!' + pre);
    }
    await enter(activity);
    await enter(toggle);
    await until('!!' + get(panel + ' [role="alert"]'));
    assert.ok(
      await js(
        '!' +
          get(panel + ' [data-action="copy-output"]') +
          '&&!' +
          get(panel + ' [data-action="quote-output"]')
      )
    );
    await enter(toggle);
    await until(pre + '?.textContent===' + JSON.stringify(summary));
    assert.ok(
      reads.every(
        (target) =>
          target.sessionId === 'second' && target.logId === log.id && target.messageId === log.messageId
      )
    );
    assert.equal(requests.length, initial + 1);
    console.log(
      'PASS An equal-length replacement cannot surface through the summary or authorize a follow-up'
    );
  }
  function followUpFixture() {
    const irrelevant = '换个话题，讲一个笑话。';
    const marker = 'AssertionError: expected 42, received 1';
    const command = 'npm test';
    const report = (...kinds) => {
      const terminalLogs = kinds.map((kind, toolIndex) => ({
        id: 'log' + toolIndex,
        messageId: 'failed',
        toolId: 'check' + toolIndex,
        toolIndex,
        command: kind === 'build' ? 'npm run build' : toolIndex ? 'npm run test:other' : command,
        checkStamp: 'check:' + 'a'.repeat(64),
        cwd: scratch,
        exitCode: 1,
        timestamp: Date.now(),
        durationMs: 10,
        output:
          'omitted-before\r\n' +
          'building 🌙\r\n'.repeat(400) +
          marker +
          '\r\n' +
          'stack frame\r\n'.repeat(400) +
          'omitted-after'
      }));
      return {
        id: 'second',
        title: '复验原命令',
        workspaceDir: scratch,
        terminalLogs,
        messages: [
          {
            id: 'checks',
            role: 'user',
            content: '运行项目测试。',
            executionMode: 'safe_code',
            executionId: 'terminal-job'
          },
          {
            id: 'failed',
            role: 'assistant',
            runStatus: 'needs_verification',
            content: '项目测试失败。',
            executionId: 'terminal-job',
            toolCalls: terminalLogs.map(({ toolId, command }) => ({
              id: toolId,
              name: 'run_shell',
              args: { command },
              status: 'error'
            })),
            projectChecks: terminalLogs.map(({ id, toolIndex }) => ({
              kind: kinds[toolIndex],
              label: kinds[toolIndex] === 'build' ? '项目构建' : '自动化测试',
              status: 'failed',
              exitCode: 1,
              logId: id
            }))
          }
        ]
      };
    };
    const input = async (text) => {
      await js(field + '.focus();' + field + '.select()');
      await wc.debugger.sendCommand('Input.insertText', { text });
      await until(field + '.value===' + JSON.stringify(text));
    };
    const linked = '.composer-source-quote[data-follow-up="true"]';
    const issue = '.check-follow-up-issue';
    const selected = () => archive.drafts.second?.sourceQuotes;
    const caption = get('.draft-quotes > .quote-caption');
    return { report, marker, irrelevant, input, linked, issue, selected, caption };
  }
  async function checkLinkedFollowUp() {
    const { report, marker, irrelevant, input, linked, issue, selected, caption } = followUpFixture();
    const prompt = '修复刚才的报错并重新验证';
    const initial = requests.length;
    secondary = report('test');
    wc.send('pilot:session-updated', secondary);
    await until('!!' + get('[data-message-id="failed"]'));
    await input(prompt);
    await until('!!' + get(linked));
    await until(() => selected()?.[0]?.followUp === true);
    await until(caption + '?.textContent.includes("发送报错片段")');
    assert.match(await js(get(linked + ' .quote-label') + '.textContent'), /npm test/);
    const [pin] = selected();
    assert.equal(pin.kind, 'terminal');
    assert.equal(pin.logId, 'log0');
    assert.equal(pin.messageId, 'failed');
    assert.doesNotMatch(JSON.stringify(archive), /AssertionError|stack frame|npm test/);
    const expected = secondary.terminalLogs[0].output.replace(/\r\n/g, '\n').slice(pin.start, pin.end);
    assert.ok(expected.includes(marker) && expected.length <= 3200);
    await preview(linked, expected);
    await copyExcerpt(linked, expected);
    await enter(linked + ' .source-remove');
    await until('!!' + get(issue) + ' && !' + get(linked));
    await until(() => !selected()?.length);
    await enter('.composer-textarea');
    await until('!!' + get('.check-follow-up-restore'));
    assert.equal(await js(field + '.value'), prompt);
    await enter('.check-follow-up-restore');
    await until('!!' + get(linked));
    await input(irrelevant);
    await until('!' + get(linked) + ' && !' + get(issue));
    await until(() => archive.drafts.second?.prompt === irrelevant && !selected()?.length);
    await input('修复失败的测试');
    await until(() => selected()?.[0]?.followUp === true);
    // Expanding a short follow-up to two independent checks must discard
    // the inferred quote instead of retaining a single stale command.
    const combined = '修复失败的测试并重跑构建';
    await input(combined);
    await until('!' + get(linked) + ' && !' + get(issue));
    await until(() => archive.drafts.second?.prompt === combined && !selected()?.length);
    assert.equal(requests.length, initial, 'Typing, previewing or removing a reference must not dispatch');
    await enter('.composer-textarea');
    await until(() => requests.length === initial + 1);
    assert.equal(requests.at(-1).prompt, combined);
    assert.equal(requests.at(-1).sourceQuotes, undefined);
    await until(field + '.value===""');

    secondary = report('test', 'test');
    wc.send('pilot:session-updated', secondary);
    await until(get('.project-checks summary') + '?.textContent.includes("0/2")');
    await input(prompt);
    await until('!!' + get(issue));
    await enter('.composer-textarea');
    await until(() => archive.drafts.second?.prompt === prompt && !selected()?.length);
    assert.equal(await js(field + '.value'), prompt);
    assert.equal(requests.length, initial + 1, 'Do not choose between two failed tests');

    // A specific check kind can disambiguate. Even a same-size replacement
    // of the selected diagnostic must never retarget a previously typed rerun.
    secondary = report('build', 'test');
    wc.send('pilot:session-updated', secondary);
    await until(get('.project-checks') + '?.textContent.includes("项目构建")');
    const rerun = '重跑刚才的测试';
    await input(rerun);
    await until(caption + '?.textContent.includes("仅在本机")');
    await until(() => selected()?.[0]?.followUp === true);
    const original = selected();
    assert.equal(original[0].logId, 'log1');
    assert.match(await js(get(linked + ' .quote-label') + '.textContent'), /npm run test:other/);
    const changed = structuredClone(secondary);
    changed.terminalLogs[1].output = changed.terminalLogs[1].output.replace('received 1', 'received 2');
    wc.send('pilot:session-updated', changed);
    await until('!!' + get(issue));
    await enter('.composer-textarea');
    assert.deepEqual(selected(), original);
    assert.equal(await js(field + '.value'), rerun);
    assert.equal(requests.length, initial + 1, 'Changed evidence must block the rerun');

    await input(irrelevant);
    secondary = report('test');
    wc.send('pilot:session-updated', secondary);
    await until(get('.project-checks summary') + '?.textContent.includes("0/1")');
    await input(prompt);
    await until(
      () =>
        selected()?.[0]?.followUp === true &&
        selected()[0].logId === 'log0' &&
        archive.drafts.second.prompt === prompt &&
        archive.activeId === 'second'
    );
    const saved = selected();
    await show('[data-message-id="failed"]');
    await until('!!' + get(linked));
    await preview(linked, expected);
    assert.equal(requests.length, initial + 1, 'Reloading the draft cannot execute a repair');
    await enter('.composer-textarea');
    await until(() => requests.length === initial + 2);
    const submission = requests.at(-1);
    assert.equal(submission.prompt, prompt);
    assert.equal(submission.sessionId, secondary.id);
    assert.deepEqual(submission.sourceQuotes, saved);
    const context = sourceQuoteContext(secondary, submission.sourceQuotes);
    assert.deepEqual(JSON.parse(context.slice(context.indexOf('\n') + 1)), [
      { kind: 'terminal', text: expected, exitCode: 1, outcome: '失败' }
    ]);
    assert.doesNotMatch(context, /omitted-before|omitted-after|npm test/);
    await until('!' + get(linked) + ' && ' + field + '.value===""');
    console.log(
      'PASS A typed repair follows the exact quoted diagnostic through preview, removal, topic change, ambiguity and draft reload'
    );
  }
  async function checkGroupFollowUp() {
    const { report, input, linked, issue, selected, caption } = followUpFixture();
    const question = '刚才哪项失败了？';
    const repair = '接着修';
    const initial = requests.length;
    const cwd = fs.mkdtempSync(path.join(scratch, 'check-group-'));
    const scripts = { test: 'node test.cjs', build: 'node bundle.cjs' };
    fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts }));
    fs.writeFileSync(path.join(cwd, 'test.cjs'), 'process.exitCode = 1;');
    fs.writeFileSync(path.join(cwd, 'bundle.cjs'), "console.log('compiled ok');");

    secondary = report('test', 'build');
    secondary.workspaceDir = cwd;
    const [request, reply] = secondary.messages;
    request.content = '请运行测试和构建。';
    reply.runStatus = 'partially_completed';
    reply.content = '测试失败，构建成功。';
    reply.toolCalls[1].status = 'done';
    Object.assign(reply.projectChecks[1], { status: 'passed', exitCode: 0 });
    Object.assign(secondary.terminalLogs[1], { exitCode: 0, output: 'compiled ok' });
    for (const log of secondary.terminalLogs) {
      log.cwd = cwd;
      log.checkStamp = checkStamp(log, captureCheckInputs(projectPath(cwd), log.command), false);
      assert.ok(log.checkStamp);
    }
    wc.send('pilot:session-updated', secondary);
    await until(get('.project-checks summary') + '?.textContent.includes("1/2")');

    const labels = `Array.from(document.querySelectorAll(${JSON.stringify(linked + ' .quote-label')}), el => el.textContent)`;
    const group = async (prompt) => {
      const hint = prompt === repair ? '先按原参数' : '仅在本机';
      await until(caption + '?.textContent.includes(' + JSON.stringify(hint) + ')');
      await until(() => archive.drafts.second?.prompt === prompt && selected()?.length === 2);
      assert.deepEqual(await js(labels), ['关联检查 · npm test', '关联检查 · npm run build']);
      const quotes = selected();
      for (const [index, quote] of quotes.entries()) {
        assert.equal(quote.kind, 'terminal');
        assert.equal(quote.followUp, true);
        assert.equal(quote.messageId, reply.id);
        assert.equal(quote.logId, secondary.terminalLogs[index].id);
        assert.equal(quote.detail, undefined);
        assert.equal(quote.diagnosis, undefined);
      }
      return quotes;
    };
    const send = async (prompt, quotes) => {
      const count = requests.length;
      await enter('.composer-textarea');
      await until(() => requests.length === count + 1);
      const submission = requests.at(-1);
      assert.equal(submission.sessionId, secondary.id);
      assert.equal(submission.prompt, prompt);
      assert.deepEqual(submission.sourceQuotes, quotes);
      assert.doesNotMatch(JSON.stringify(submission), /AssertionError|compiled ok|npm test|npm run build/);
      assert.equal(checkRequestProblem(secondary, submission), undefined);
      await until('!' + get(linked) + ' && ' + field + '.value===""');
    };
    await input('分别为什么失败？');
    await until(caption + '?.textContent.includes("1 项失败检查")');
    await until(() => selected()?.length === 1 && selected()[0].diagnosis === true);
    assert.deepEqual(await js(labels), ['关联检查 · npm test']);
    await input(question);
    await group(question);
    const second = linked + ' + ' + linked;
    await preview(second, 'compiled ok');
    await enter(second + ' .source-remove');
    await until('!!' + get(issue) + ' && !' + get(linked));
    await until(() => !selected()?.length);
    await enter('.composer-textarea');
    await until('!!' + get('.check-follow-up-restore'));
    assert.equal(requests.length, initial, 'Removing one member must not submit a partial group');
    await enter('.check-follow-up-restore');
    const pins = await group(question);
    await show('[data-message-id="failed"]');
    assert.deepEqual(await group(question), pins, 'Restoring a draft retains both original receipts');
    await send(question, pins);

    secondary.messages.push(
      { id: 'which', role: 'user', content: question, executionMode: 'chat', sourceQuotes: pins },
      { id: 'status', role: 'assistant', content: '只有测试失败。', runStatus: 'answered' }
    );
    wc.send('pilot:session-updated', secondary);
    await until('!!' + get('[data-message-id="status"]'));
    await input(repair);
    await group(repair);
    await input('刚才构建通过了吗？');
    await until(caption + '?.textContent.includes("仅在本机")');
    await until(() => selected()?.length === 1 && selected()[0].logId === 'log1');
    assert.deepEqual(await js(labels), ['关联检查 · npm run build']);
    await input(repair);
    const continued = await group(repair);
    // A previously successful member is still part of the repair contract.
    // Replacing only its output, without changing the length, must block both.
    const changed = structuredClone(secondary);
    changed.terminalLogs[1].output = 'compiled no';
    wc.send('pilot:session-updated', changed);
    await until('!!' + get(issue));
    await enter('.composer-textarea');
    assert.equal(requests.length, initial + 1);
    assert.deepEqual(selected(), continued);
    wc.send('pilot:session-updated', secondary);
    assert.deepEqual(await group(repair), continued);
    await send(repair, continued);
    assert.equal(requests.length, initial + 2);
    console.log(
      'PASS A mixed check group can be removed, restored, narrowed and used for repair after a local answer'
    );
  }
  async function checkGroupDiagnostics() {
    const { report, marker, irrelevant, input, linked, selected, caption } = followUpFixture();
    const prompt = '分别为什么失败？';
    const initial = requests.length;
    const cwd = fs.mkdtempSync(path.join(scratch, 'check-diagnostics-'));
    const scripts = { test: 'node --test', build: 'tsc', lint: 'eslint .' };
    fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts }));
    secondary = report('test', 'build', 'lint');
    secondary.workspaceDir = cwd;
    const [request, reply] = secondary.messages;
    request.content = '运行测试、构建和静态检查。';
    reply.content = '两项检查失败。';
    reply.runStatus = 'partially_completed';
    const [test, build, lint] = secondary.terminalLogs;
    test.output = marker;
    build.output = '开始构建\n…（已省略中间输出）…\n构建失败';
    const location = 'src/price.ts(4,7): error TS2322: Type string is not assignable to type number.';
    const prefix = 'building 🌙\n'.repeat(800);
    const detail = { text: prefix + location + '\nstack frame'.repeat(800), truncated: false };
    const diagnostic = { start: prefix.length, end: prefix.length + location.length };
    build.detail = {
      length: detail.text.length,
      truncated: false,
      diagnostic,
      digest: createHash('sha256').update(detail.text).digest('hex')
    };
    Object.assign(lint, { command: 'npm run lint', output: 'lint succeeded', exitCode: 0 });
    Object.assign(reply.toolCalls[2], { args: { command: lint.command }, status: 'done' });
    Object.assign(reply.projectChecks[2], { label: '静态检查', status: 'passed', exitCode: 0 });
    const askWhy = async (state, progress) => {
      for (const log of state.terminalLogs) {
        log.cwd = cwd;
        log.checkStamp = checkStamp(log, captureCheckInputs(projectPath(cwd), log.command), false);
        assert.ok(log.checkStamp);
      }
      wc.send('pilot:session-updated', state);
      await until(
        get('.project-checks summary') + '?.textContent.includes(' + JSON.stringify(progress) + ')'
      );
      await input(prompt);
    };
    const clear = async () => {
      await input(irrelevant);
      await until(() => archive.drafts.second?.prompt === irrelevant && !selected()?.length);
    };
    const target = { sessionId: secondary.id, messageId: reply.id, logId: build.id };
    const reads = [];
    let stored = detail;
    ipcMain.handle('pilot:read-terminal-detail', (_event, pick) => {
      reads.push(pick);
      return { ok: true, ...stored };
    });
    const mixed = structuredClone(secondary);
    mixed.terminalLogs[1].output = '';
    delete mixed.terminalLogs[1].detail;
    await askWhy(mixed, '1/3');
    await until(caption + '?.textContent.includes("另有 1 项没有输出")');
    assert.match(
      await js(caption + '.textContent'),
      /向模型发送 1 项失败检查.*另有 1 项没有输出，仅在本机核对/
    );
    await clear();

    const silent = structuredClone(mixed);
    silent.messages[1].content = '测试失败，构建和静态检查通过。';
    silent.terminalLogs[0].output = '';
    Object.assign(silent.terminalLogs[1], { exitCode: 0, output: 'compiled ok' });
    silent.messages[1].toolCalls[1].status = 'done';
    Object.assign(silent.messages[1].projectChecks[1], { status: 'passed', exitCode: 0 });
    await askWhy(silent, '2/3');
    await until(caption + '?.textContent.includes("证据不足")');
    await until(() => selected()?.length === 1 && selected()[0].diagnosis === true);
    assert.match(await js(caption + '.textContent'), /仅在本机核对.*不调用模型或执行命令/);
    assert.equal(await js(get(linked + ' .quote-label') + '.textContent'), '关联检查 · npm test');
    await preview(linked, '无终端输出');
    assert.equal(reads.length, 0);
    await clear();
    await askWhy(secondary, '1/3');
    await until(() => archive.drafts.second?.prompt === prompt && selected()?.length === 2);
    await until(caption + '?.textContent.includes("2 项失败检查")');
    assert.match(
      await js(caption + '.textContent'),
      /最多分 2 次向模型发送 2 项失败检查的类别、报错片段和退出状态.*用例统计.*仅解释.*不执行命令.*预览.*移除/
    );
    const pins = selected();
    assert.deepEqual(
      pins.map((q) => q.logId),
      [test.id, build.id]
    );
    assert.ok(pins.every((quote) => quote.diagnosis && quote.followUp));
    assert.equal(pins[0].detail, undefined);
    assert.equal(pins[1].detail, true);
    assert.equal(pins[1].start, diagnostic.start);
    assert.equal(pins[1].end, diagnostic.end);
    const second = linked + ' + ' + linked;
    await preview(linked, marker);
    await preview(second, location);
    await copyExcerpt(second, location);
    // An earlier successful preview must not allow a same-size replacement
    // of just one retained diagnostic to send the rest of the group.
    const verified = reads.length;
    stored = { ...detail, text: detail.text.replace('TS2322', 'TS2323') };
    await enter('.composer-textarea');
    await until(get('.composer-feedback[role="alert"]') + '?.textContent.includes("详细输出")');
    assert.ok(reads.length > verified);
    assert.deepEqual(selected(), pins);
    assert.equal(requests.length, initial);
    stored = detail;
    await enter('.composer-textarea');
    await until(() => requests.length === initial + 1);
    const submission = requests.at(-1);
    assert.equal(submission.prompt, prompt);
    assert.deepEqual(submission.sourceQuotes, pins);
    assert.doesNotMatch(
      JSON.stringify(submission),
      /AssertionError|price\.ts|lint succeeded|building 🌙|stack frame/
    );
    for (const pick of reads) assert.deepEqual(pick, target);
    const details = { read: () => detail };
    assert.equal(checkRequestProblem(secondary, submission, details), undefined);
    const checks = checkDiagnoses(secondary, submission.sourceQuotes, details);
    assert.deepEqual(
      checks.map((item) => JSON.parse(item.evidence)),
      [
        { check: '测试', exitCode: 1, outcome: '失败', output: marker },
        { check: '构建', exitCode: 1, outcome: '失败', output: location }
      ]
    );
    await until('!' + get(linked) + ' && ' + field + '.value===""');
    const beforeLabels = reads.length;
    secondary.messages.push(
      {
        id: 'diagnose',
        role: 'user',
        content: prompt,
        executionMode: 'chat',
        sourceQuotes: submission.sourceQuotes
      },
      {
        id: 'diagnosis',
        role: 'assistant',
        content: checks.map((check) => check.heading).join('\n\n'),
        runStatus: 'answered'
      }
    );
    const sent = '[data-message-id="diagnose"] .sent-source-quote[data-follow-up="true"]';
    const sentSecond = sent + ' + .sent-source-quote';
    const label = (selector) => get(selector + ' .quote-label') + '?.textContent';
    wc.send('pilot:session-updated', secondary);
    await until(label(sent) + '==="1. npm test" && ' + label(sentSecond) + '==="2. npm run build"');
    assert.equal(reads.length, beforeLabels, 'Command labels must not fetch retained output');
    await preview(sentSecond, location);
    await copyExcerpt(sentSecond, location);
    const locate = sentSecond + ' .quote-locate';
    await enter(locate);
    await until(`(()=>{
      const pre=${get('[data-command-id="log1"] .command-output[data-detail="true"]')};
      const range=CSS.highlights.get('chat-find-active')?.values().next().value;
      return !!pre && range?.startContainer===pre.firstChild && range.startOffset===${diagnostic.start} &&
        range.endOffset===${diagnostic.end} && range.toString()===${JSON.stringify(location)};
    })()`);
    await enter('.chat-find-return');
    await until('document.activeElement===' + get(locate));
    const replaced = structuredClone(secondary);
    replaced.terminalLogs[1].command = 'npm run audit';
    replaced.messages[1].toolCalls[1].args.command = 'npm run audit';
    wc.send('pilot:session-updated', replaced);
    await until(label(sentSecond) + '==="2. 原检查无法核对"');
    await until('!!' + get(sentSecond + ' .quote-preview [role="alert"]'));
    assert.equal(await js(label(sent)), '1. npm test');
    assert.equal(await js('!!' + get(locate)), false);
    assert.equal(await js('!!' + get(sentSecond + ' .quote-copy')), false);
    await click(sentSecond + ' .quote-label');
    const beforeRestore = reads.length;
    const missing = structuredClone(secondary);
    missing.terminalLogs = missing.terminalLogs.filter((log) => log.id !== test.id);
    wc.send('pilot:session-updated', missing);
    await until(label(sent) + '==="1. 原检查无法核对" && ' + label(sentSecond) + '==="2. npm run build"');
    wc.send('pilot:session-updated', secondary);
    await until(label(sent) + '==="1. npm test" && ' + label(sentSecond) + '==="2. npm run build"');
    assert.equal(reads.length, beforeRestore);
    assert.equal(requests.length, initial + 1);
    console.log(
      'PASS Sent diagnosis labels verify command order without loading details and locate only the original attempt'
    );
    ipcMain.removeHandler('pilot:read-terminal-detail');
    console.log(
      'PASS Group diagnosis previews only failed checks and rejects a replaced detail before sending'
    );
  }
  async function checkDetailedFollowUp() {
    const { report, marker, irrelevant, input, linked, issue, selected, caption } = followUpFixture();
    // The real failure is missing from both ends of the short receipt.
    // Only the saved UTF-16 range may enter a follow-up, even after a reload.
    secondary = report('test');
    const [log] = secondary.terminalLogs;
    const summary = '开始检查\n…（已省略中间输出）…\n检查结束';
    const prefix = '开始检查\n' + 'building 🌙\n'.repeat(900);
    const detail = {
      text: prefix + marker + '\n' + 'stack frame\n'.repeat(900) + '检查结束',
      truncated: false
    };
    const diagnostic = { start: prefix.length, end: prefix.length + marker.length };
    log.output = summary;
    log.detail = {
      length: detail.text.length,
      digest: createHash('sha256').update(detail.text).digest('hex'),
      truncated: false,
      diagnostic
    };
    const target = { sessionId: secondary.id, messageId: log.messageId, logId: log.id };
    const reads = [];
    let available = true;
    ipcMain.handle('pilot:read-terminal-detail', (_event, location) => {
      reads.push(location);
      return available ? { ok: true, ...detail } : { ok: false, message: '详细输出已过期' };
    });
    const linkedDetail = async (text) => {
      await input(text);
      await until(caption + '?.textContent.includes("发送报错片段")');
      await until(() => archive.drafts.second?.prompt === text && selected()?.[0]?.followUp);
      const [quote] = selected();
      assert.deepEqual(selected(), [
        {
          ...target,
          ...diagnostic,
          id: quote.id,
          kind: 'terminal',
          followUp: true,
          detail: true,
          digest: quote.digest
        }
      ]);
      assert.match(quote.digest, /^[a-f0-9]{64}$/);
      assert.doesNotMatch(JSON.stringify(archive), /AssertionError|stack frame|npm test|building 🌙/);
      return quote;
    };
    const linkedSummary = async (text) => {
      await input(text);
      await until(caption + '?.textContent.includes("仅在本机")');
      await until(() => archive.drafts.second?.prompt === text && selected()?.[0]?.followUp);
      const [quote] = selected();
      assert.equal(quote.detail, undefined);
      assert.equal(quote.start, 0);
      assert.equal(quote.end, summary.length);
      return quote;
    };
    const send = async (text, quote) => {
      const count = requests.length;
      await enter('.composer-textarea');
      await until(() => requests.length === count + 1);
      const request = requests.at(-1);
      assert.equal(request.sessionId, secondary.id);
      assert.equal(request.prompt, text);
      assert.deepEqual(request.sourceQuotes, [quote]);
      assert.doesNotMatch(JSON.stringify(request), /AssertionError|stack frame|npm test|building 🌙/);
      await until('!' + get(linked) + ' && ' + field + '.value===""');
    };
    secondary.messages[1].content = '项目测试失败，详见输出。';
    const receiptOnly = structuredClone(secondary);
    delete receiptOnly.terminalLogs[0].detail;
    wc.send('pilot:session-updated', receiptOnly);
    await until(get('[data-message-id="failed"]') + '?.textContent.includes("详见输出")');
    const why = '为什么失败了？';
    const fix = '帮我修好';
    // A delayed log must not silently expand an existing quote on a punctuation edit.
    const originalQuestion = '为什么失败了';
    await input(originalQuestion);
    await until(() => selected()?.[0]?.followUp && archive.drafts.second.prompt === originalQuestion);
    const short = selected();
    assert.equal(short[0].detail, undefined);
    wc.send('pilot:session-updated', secondary);
    await until('!!' + get(issue));
    await input(why);
    await until(() => archive.drafts.second?.prompt === why);
    assert.deepEqual(selected(), short);
    assert.ok(await js('!!' + get(issue)));
    assert.deepEqual(reads, []);
    await input(irrelevant);
    await until(() => archive.drafts.second?.prompt === irrelevant && !selected()?.length);
    const explanation = await linkedDetail(why);
    await preview(linked, marker);
    await enter(linked + ' .quote-locate');
    await until(`(() => {
      const pre=${get('[data-command-id="log0"] .command-output[data-detail="true"]')};
      const range=CSS.highlights.get('chat-find-active')?.values().next().value;
      return !!pre && range?.startContainer===pre.firstChild && range.startOffset===${diagnostic.start} &&
        range.endOffset===${diagnostic.end} && range.toString()===${JSON.stringify(marker)};
    })()`);
    await enter('.chat-find-return');
    await until('document.activeElement===' + get(linked + ' .quote-locate'));
    await send(why, explanation);
    const excerpt = sourceQuoteContext(secondary, [explanation], undefined, { read: () => detail });
    assert.deepEqual(JSON.parse(excerpt.slice(excerpt.indexOf('\n') + 1)), [
      { kind: 'terminal', text: marker, exitCode: 1, outcome: '失败' }
    ]);
    secondary.messages.push(
      { id: 'why', role: 'user', content: why, executionMode: 'chat', sourceQuotes: [explanation] },
      { id: 'explained', role: 'assistant', content: '断言未达到预期。', runStatus: 'answered' }
    );
    wc.send('pilot:session-updated', secondary);
    await until('!!' + get('[data-message-id="explained"]'));
    const repair = await linkedDetail(fix);
    assert.equal(repair.digest, explanation.digest);
    await show('[data-message-id="failed"]');
    await preview(linked, marker);
    await send(fix, repair);
    console.log(
      'PASS Short explanations and repairs pinpoint a hidden failure and send only the saved coordinates'
    );

    const sent = requests.length;
    // Editing in place must switch evidence, even though the check ID stays the same.
    await linkedSummary('通过了吗');
    await linkedDetail(why);
    await linkedSummary('重新运行');
    const linkedAgain = await linkedDetail(why);
    wc.send('pet:command', { type: 'switchWorkbenchTab', tab: 'tasks', sessionId: 'first' });
    await until('!!' + get('[data-message-id="tail-31"]') + ' && !' + get(linked));
    assert.doesNotMatch(await js('document.body.innerText'), /AssertionError|stack frame/);
    wc.send('pet:command', { type: 'switchWorkbenchTab', tab: 'tasks', sessionId: secondary.id });
    await until(caption + '?.textContent.includes("发送报错片段")');
    assert.deepEqual(selected(), [linkedAgain]);
    await enter(linked + ' .source-remove');
    await until('!!' + get('.check-follow-up-restore') + ' && !' + get(linked));
    await enter('.composer-textarea');
    await until(() => !selected()?.length);
    await enter('.check-follow-up-restore');
    await until(caption + '?.textContent.includes("发送报错片段")');
    await input(irrelevant);
    await until('!' + get(linked) + ' && !' + get(issue));
    await until(() => archive.drafts.second?.prompt === irrelevant && !selected()?.length);
    const pending = await linkedDetail(fix);
    // Expire the stored bytes after a successful preview, without changing
    // the session. A cached preview must never authorize a repair.
    await preview(linked, marker);
    const verified = reads.length;
    available = false;
    await enter('.composer-textarea');
    await until('!!' + get('.composer-feedback[role="alert"], .check-follow-up-issue'));
    assert.equal(await js(field + '.value'), fix);
    assert.deepEqual(selected(), [pending]);
    assert.equal(requests.length, sent);
    assert.ok(reads.length > verified, 'Recheck the stored detail on submit');
    for (const read of reads) assert.deepEqual(read, target);
    await input(irrelevant);
    await until(() => archive.drafts.second?.prompt === irrelevant && !selected()?.length);
    const before = reads.length;
    for (const local of ['通过了吗', '重新运行']) {
      const quote = await linkedSummary(local);
      await preview(linked, summary);
      await send(local, quote);
    }
    assert.equal(reads.length, before, 'Local status and rerun need only the command receipt');
    ipcMain.removeHandler('pilot:read-terminal-detail');
    console.log(
      'PASS Removed or expired diagnostics cannot dispatch. Local status and rerun never load the full output'
    );
  }
  for (const [name, handler] of Object.entries(handlers)) ipcMain.handle(name, handler);
  wc.debugger.attach();
  try {
    win.setSize(850, 740);
    await show();
    await js(field + '.focus()');
    await wc.debugger.sendCommand('Input.insertText', { text: question });
    await until(() => archive?.drafts.first?.prompt === question);

    await js(`(() => {
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File(['image'], 'screenshot.png', {type:'image/png'}));
      ${field}.dispatchEvent(new ClipboardEvent('paste', {clipboardData, bubbles:true, cancelable:true}));
    })()`);
    await until("!!document.querySelector('.attachment-preview')");

    await select(original, argument);
    assert.equal(await js('!!' + get(action)), false, 'Keep cross-message drag available only for copying');
    await select(original);
    await until('!!' + get(action));
    await enter(action);
    await count(1);
    await until('document.activeElement===' + field);
    await preview(chip, session.messages[0].originalPrompt);
    await until(() => archive.drafts.first.sourceQuotes?.length === 1);
    const userContext = sourceQuoteContext(session, archive.drafts.first.sourceQuotes);
    assert.ok(userContext.includes(session.messages[0].originalPrompt));
    assert.doesNotMatch(userContext, /expanded internal prompt/);
    await click(chip + ' .source-remove');
    await count(0);
    assert.equal(await js(field + '.value'), question);
    assert.equal(requests.length, 0);

    await select(argument, link);
    await until('!!' + get(action));
    const before = copied.length;
    await click('.chat-copy-selection');
    await until(() => copied.length > before);
    assert.deepEqual(copied.slice(before), ['核对🌙 税额']);
    assert.equal(await js('String(getSelection())'), '核对🌙 税额');
    const response = session.messages[1];
    response.content += '\n\n新增尾段';
    response.runStatus = 'completed';
    wc.send('pilot:session-updated', session);
    await until('!!' + get('.resume-markdown'));
    assert.equal(await js('String(getSelection())'), '核对🌙 税额');
    await clickSelected(action);
    await count(1);
    await preview(chip, '核对🌙 税额');
    await click(chip + ' .quote-label');
    await until(get('.md-content') + '.textContent.includes("新增尾段")');

    // An equal-length replacement must not silently substitute the new snippet
    // for the one still visible in the pinned selection.
    await select('.md-code-pre code');
    await until('!!' + get(action));
    const changed = structuredClone(session);
    changed.messages[1].content = response.content.replace('<tag>', '<new>');
    wc.send('pilot:session-updated', changed);
    await until('!!' + get('.resume-markdown'));
    await click(action);
    await until("document.querySelector('.topbar-title .phase-badge')?.textContent.includes('重新选择')");
    await count(1);
    await js('getSelection().removeAllRanges()');
    await until(get('.md-code-pre code') + '.textContent.includes("<new>")');
    wc.send('pilot:session-updated', session);
    await until(get('.md-code-pre code') + '.textContent.includes("<tag>")');
    await select('.md-code-pre code');
    await until('!!' + get(action));
    await click(action);
    await count(2);
    await until(() => archive.drafts.first.sourceQuotes?.length === 2);
    const saved = archive.drafts.first.sourceQuotes;
    for (const quote of saved) {
      assert.equal(quote.kind, 'message');
      assert.equal(quote.sessionId, 'first');
      assert.equal(quote.messageId, 'reply');
      assert.equal(quote.role, 'assistant');
      assert.match(quote.digest, /^[a-f0-9]{64}$/);
    }
    assert.doesNotMatch(JSON.stringify(archive), /核对|税额|内部内容|hidden|const n/);
    assert.equal(requests.length, 0, 'Quoting must not send');
    wc.send('pet:command', { type: 'switchWorkbenchTab', tab: 'tasks', sessionId: 'second' });
    await until(get('.topbar-title span') + '?.textContent==="空会话"');
    await count(0);
    assert.equal(await js(field + '.value'), '');
    wc.send('pet:command', { type: 'switchWorkbenchTab', tab: 'tasks', sessionId: 'first' });
    await count(2);
    await until(() => archive.activeId === 'first');

    win.setSize(390, 710);
    await show();
    await js("document.documentElement.dataset.theme='dark'");
    await count(2);
    await select(argument, link);
    await until('!!' + get(action));
    assert.ok(
      await js(`(() => {
      const buttons=Array.from(document.querySelectorAll('.chat-selection-actions button'));
      return buttons.length===2 && buttons.every(button => {
        const rect=button.getBoundingClientRect();
        return rect.width>=24 && rect.height>=24 && rect.left>=0 && rect.right<=innerWidth &&
          document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)?.closest('button')===button;
      });
    })()`),
      'Both actions are visible and reachable in a narrow dark window'
    );
    await js('getSelection().removeAllRanges()');
    await preview(chip + ':nth-child(2)', code);
    await copyExcerpt(chip + ':nth-child(2)', code);
    assert.equal(await js(field + '.value'), question);
    assert.ok(
      await js(
        "Array.from(document.querySelectorAll('.draft-quotes button')).every(button=>{const box=button.getBoundingClientRect();return box.width>=24 && box.left>=0 && box.right<=innerWidth;})"
      )
    );
    const locateCode = chip + ':nth-child(2) .quote-locate';
    await enter(locateCode);
    await until(`(() => {
      const range = CSS.highlights.get('chat-find-active')?.values().next().value;
      if (!range || range.toString()!==${JSON.stringify(code)} ||
        !document.querySelector('.md-code-pre code')?.contains(range.startContainer)) return false;
      const rect = range.getClientRects()[0];
      const viewport = document.querySelector('.chat-scroll').getBoundingClientRect();
      return rect.width>0 && rect.top>=viewport.top-1 && rect.bottom<=viewport.bottom+1;
    })()`);
    await until('document.activeElement===' + get('.chat-find-return'));
    for (const type of ['keyDown', 'keyUp']) {
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type,
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27
      });
    }
    await until(
      'document.activeElement===' + get(locateCode) + ' && !CSS.highlights.has("chat-find-active")'
    );
    assert.equal(await js(field + '.value'), question);
    await enter('.composer-textarea');
    await until(() => requests.length > 0);
    const [submission] = requests;
    assert.equal(submission.prompt, question);
    assert.equal(submission.sessionId, 'first');
    assert.deepEqual(submission.attachments, ['screenshot.png']);
    assert.deepEqual(submission.sourceQuotes, saved);
    const context = sourceQuoteContext(session, submission.sourceQuotes);
    assert.deepEqual(JSON.parse(context.slice(context.indexOf('\n') + 1)), [
      { role: 'assistant', text: '核对🌙 税额' },
      { role: 'assistant', text: code }
    ]);
    assert.throws(() => sourceQuoteContext(changed, submission.sourceQuotes), /原文/);
    assert.deepEqual(archive.drafts.first.unconfirmed.input.sourceQuotes, saved);
    await count(2);
    receipt.resolve({ ok: true, sessionId: 'first', executionId: 'job', requestId: submission.requestId });
    await count(0);
    await until(field + '.value===""');
    assert.equal(await js("!!document.querySelector('.attachment-preview')"), false);
    // Duplicate the exact phrase in other turns and earlier in the same answer.
    // The original will be a virtual placeholder when its quote is opened.
    for (let i = 0; i < 104; i++) {
      session.messages.push({
        id: 'middle-' + i,
        role: i % 2 ? 'assistant' : 'user',
        content: '核对🌙 税额 ' + i
      });
    }
    session.messages.push({
      id: 'followup',
      role: 'user',
      executionId: 'job',
      content: question,
      sourceQuotes: saved
    });
    for (let i = 0; i < 32; i++) {
      session.messages.push({
        id: 'tail-' + i,
        role: i % 2 ? 'user' : 'assistant',
        content: '后续内容 ' + i
      });
    }
    wc.send('pilot:session-updated', session);
    const tail = get('[data-message-id="tail-31"]');
    const followup = get('[data-message-id="followup"]');
    await until('!!' + tail);
    await js(tail + '.scrollIntoView({block:"end",behavior:"instant"})');
    await until(followup + '.getAttribute("aria-hidden")==="true"');
    await js(followup + '.scrollIntoView({block:"center",behavior:"instant"})');
    await until('!!' + get(sentChip));
    await preview(sentChip, '核对🌙 税额');
    await copyExcerpt(sentChip, '核对🌙 税额');
    assert.equal(await js('!!' + get(sentChip + ' .source-remove')), false);
    const locate = sentChip + ' .quote-locate';
    await until('!!' + get('[data-message-id="reply"][aria-hidden="true"]'));
    const neighbor = get('[data-message-id="tail-0"]');
    await until(neighbor + '.getAttribute("aria-hidden")!=="true"');
    await enter(locate);
    await until(neighbor + '.getAttribute("aria-hidden")==="true"');
    await until(`(() => {
      const range = CSS.highlights.get('chat-find-active')?.values().next().value;
      if (!range || range.toString()!=='核对🌙 税额') return false;
      if (!document.querySelector('[data-message-id="reply"] strong')?.contains(range.startContainer)) return false;
      const rect=range.getBoundingClientRect();
      const viewport=document.querySelector('.chat-scroll').getBoundingClientRect();
      return rect.width>0 && rect.top>=viewport.top-1 && rect.bottom<=viewport.bottom+1;
    })()`);
    assert.equal(await js('String(getSelection())'), '');
    await until(get('.chat-find-return') + '?.textContent.trim()==="返回引用"');
    await until('document.activeElement===' + get('.chat-find-return'));
    await enter('.chat-find-return');
    await until(`(()=>{
      const button=${get(locate)};
      if(!button || document.activeElement!==button || CSS.highlights.has('chat-find-active')) return false;
      const rect=button.getBoundingClientRect();
      return document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)?.closest('button')===button;
    })()`);
    // Keep the history preview mounted after the highlight unpins the row.
    await js('new Promise(resolve => requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
    assert.equal(await js('document.activeElement===' + get(locate)), true);
    console.log(
      'PASS Locating a quoted duplicate highlights the exact virtualized source and returns to the original preview'
    );
    response.content = response.content.replace('[税额]', '[折扣]');
    wc.send('pilot:session-updated', session);
    await until('!!' + get(sentChip + ' .quote-preview [role="alert"]'));
    assert.equal(await js('!!' + get(sentChip + ' .quote-preview pre')), false);
    assert.equal(await js('!!' + get(sentChip + ' .quote-copy')), false);
    assert.equal(requests.length, 1);
    console.log(
      'PASS Selected chat text survives streaming, copy, draft reload and one acknowledged follow-up without duplicating content'
    );
    await checkTerminalQuotes();
    await checkLinkedFollowUp();
    await checkGroupFollowUp();
    await checkGroupDiagnostics();
    await checkDetailedFollowUp();
    await checkDetailedOutput();
  } finally {
    receipt.resolve();
    ipcMain.removeHandler('pilot:read-terminal-detail');
    wc.debugger.detach();
    for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel);
  }
};
