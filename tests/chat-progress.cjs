// Isolated Electron window from spotlight-dispatch. Use the actual workbench, preload and
// command stream. Only the session transport and clipboard destination are test fixtures.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { ipcMain } = require('electron');
const { buildSync } = require('esbuild');

const target = { sessionId: 'live-A', messageId: 'shared-reply', toolId: 'shared-call', toolIndex: 1 };
const command = 'node progress-task.cjs';
const commandTool = { id: target.toolId, name: 'run_shell', status: 'running', args: { command } };
const read = { id: 'read', name: 'read_file', status: 'done', args: { path: 'notes.md' } };
const session = (id, tool, patch = {}) => ({
  id,
  title: '工作区 ' + id,
  plan: [
    { title: '准备资料', status: 'done' },
    { title: '检查内容', status: 'in_progress' },
    { title: '交付', status: 'pending' }
  ],
  messages: [
    { id: 'question', role: 'user', content: '核对当前任务', createdAt: Date.now() },
    {
      id: target.messageId,
      role: 'assistant',
      executionId: 'task-' + id,
      runStatus: 'running',
      content: '',
      createdAt: Date.now(),
      toolCalls: [read, tool],
      ...patch
    }
  ]
});

function processFixture(scratch, stream) {
  // Each input advances one stage. Assertions never depend on the relative timing of two OS pipes.
  const file = path.join(scratch, 'progress-task.cjs');
  fs.writeFileSync(
    file,
    [
      "process.stdout.write('第一行\\n第二行\\n第三行\\n' + 'x'.repeat(190) + '\\nSTDOUT-就绪\\n');",
      "process.stdin.once('data', () => {",
      "  process.stderr.write('STDERR-诊断 <img data-fixture=unsafe>\\n');",
      "  process.stdin.once('data', () => process.exit(0));",
      '});'
    ].join('\n')
  );
  const child = spawn(process.execPath, [file], {
    cwd: scratch,
    windowsHide: true,
    stdio: 'pipe',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '' }
  });
  const result = { child, output: '', code: undefined };
  for (const name of ['stdout', 'stderr']) {
    child[name].setEncoding('utf8');
    child[name].on('data', (chunk) => {
      result.output += chunk;
      stream.write(chunk, name);
    });
  }
  child.once('close', (code) => {
    result.code = code;
  });
  return result;
}

module.exports = async function checkChatProgress(win, root, scratch, copied) {
  const wc = win.webContents;
  const js = (source) => wc.executeJavaScript(source);
  const select = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const text = (selector) => js(select(selector) + '?.textContent || ""');
  const until = async (predicate, label) => {
    for (let i = 0; i < 150; i++) {
      if (await predicate()) return;
      await delay(15);
    }
    assert.fail(label + '\n' + (await js('document.body.innerText.slice(-1200)')));
  };
  const keyboard = async (selector) => {
    const node = select(selector);
    await until(() => js('!!' + node), 'Missing button ' + selector);
    await js(node + '.focus()');
    assert.equal(await js('document.activeElement === ' + node), true, selector);
    for (const type of ['keyDown', 'keyUp']) {
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type,
        key: 'Enter',
        code: 'Enter',
        text: type === 'keyDown' ? '\r' : '',
        windowsVirtualKeyCode: 13
      });
    }
  };
  const copy = async (selector, expected) => {
    const count = copied.length;
    await keyboard(selector);
    await until(() => copied.length > count, 'No copy receipt for ' + selector);
    assert.deepEqual(copied.slice(count), [expected]);
  };
  let sent = 0;
  const sendFrame = (frame) => {
    sent++;
    wc.send('pilot:live-command', frame);
  };
  // On Windows, hidden windows can paint at 1 Hz. Confirm IPC delivery before negative
  // assertions, then yield two renderer tasks to React without waiting for a paint.
  const settle = async () => {
    await until(() => js('window.receivedFrames >= ' + sent), 'Preload did not receive command frames');
    await js(`new Promise(resolve => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = ({ data }) => {
        if (data === 1) return port2.postMessage(2);
        port1.close();
        port2.close();
        resolve(true);
      };
      port2.postMessage(1);
    })`);
  };
  const switchTo = async (id) => {
    wc.send('pet:command', { type: 'switchWorkbenchTab', tab: 'tasks', sessionId: id });
    await until(async () => (await text('.topbar-title span')) === '工作区 ' + id, 'Switch to ' + id);
  };
  const fits = async (selector) => {
    assert.ok(
      await js(
        '(() => { const node=' +
          select(selector) +
          '; const box=node.getBoundingClientRect();' +
          'return innerWidth <= 390 && box.left >= 0 && box.right <= innerWidth && node.scrollWidth <= node.clientWidth; })()'
      ),
      selector
    );
  };
  buildSync({
    entryPoints: ['liveCommands.ts', 'localModelProgress.ts'].map((file) =>
      path.join(root, 'src/main/agent', file)
    ),
    bundle: true,
    platform: 'node',
    outdir: scratch,
    outExtension: { '.js': '.cjs' }
  });
  const { LiveCommands } = require(path.join(scratch, 'liveCommands.cjs'));
  const { localModelProgress } = require(path.join(scratch, 'localModelProgress.cjs'));
  const live = new LiveCommands(sendFrame);
  const current = () => live.read(target.sessionId, target.messageId);
  const initial = Promise.withResolvers();
  const requests = [];
  const dispatched = [];
  const primary = session(target.sessionId, commandTool);
  const earlier = '查看之前的记录';
  primary.messages.unshift(
    { id: 'previous', role: 'user', content: earlier, createdAt: 1 },
    { id: 'history', role: 'assistant', content: '这里是之前的记录。'.repeat(140), createdAt: 2 }
  );
  const other = session('live-B', {
    id: target.toolId,
    name: 'read_file',
    status: 'running',
    args: { path: '任务说明.md' }
  });
  const handlers = {
    'pilot:get-init-state': () => ({
      sessions: [primary, other],
      permissions: { platform: 'win32' }
    }),
    'pilot:claude-commands-list': () => [],
    'pilot:background-tasks': () => [],
    'pilot:turn-checkpoint-record': () => true,
    'pilot:send-prompt': (_, input) => {
      dispatched.push(input);
      return { ok: true, sessionId: input.sessionId, requestId: input.requestId, executionId: 'unexpected' };
    },
    'pilot:get-queued-turns': () => ({ ok: true, turns: [] }),
    'pilot:get-live-command': (_event, sessionId, messageId) => {
      requests.push([sessionId, messageId]);
      if (requests.length === 1) return initial.promise;
      return live.read(sessionId, messageId);
    }
  };
  win.setSize(390, 710);
  await win.loadFile(path.join(scratch, 'chat.html'));
  for (const [channel, handler] of Object.entries(handlers)) ipcMain.handle(channel, handler);
  wc.debugger.attach();
  let stream, worker;
  const panel = '.live-command';
  const output = panel + ' .command-output';
  const resume = panel + ' [data-action="resume-output"]';
  const liveCopy = panel + ' [data-action="copy-output"]';
  try {
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await js(`
      document.documentElement.dataset.theme='dark';
      window.receivedFrames = 0;
      window.unsubscribeFrames = window.pilotAPI.onLiveCommand(() => { window.receivedFrames++; });
      window.showLiveConversation();
    `);
    await until(() => requests.length, 'Subscribe to live commands');
    assert.deepEqual(requests[0], [target.sessionId, target.messageId]);
    // A different message, session, reused tool ID or tool index is never a match.
    for (const mismatch of [
      { sessionId: 'live-B' },
      { messageId: 'old' },
      { toolId: 'other' },
      { toolIndex: 0 }
    ]) {
      sendFrame({
        ...target,
        ...mismatch,
        commandId: 'wrong',
        command: 'wrong command',
        sequence: 0,
        startedAt: Date.now(),
        output: 'FOREIGN-OUTPUT',
        truncated: false,
        escalated: false,
        closed: false
      });
      await settle();
      assert.equal(await js('!!' + select(panel)), false, JSON.stringify(mismatch));
    }
    stream = live.begin(target, command, false);
    const start = current();
    await until(() => js('!!' + select(panel)), 'Show command before its first output');
    const chat = select('.chat-scroll');
    await js(chat + '.scrollTop = 0');
    await until(() => js('!!' + select('.chat-jump')), 'Jump action while viewing earlier messages');
    await copy('[aria-label="复制提问"]', earlier);
    worker = processFixture(scratch, stream);
    await until(async () => (await text(output)).includes('STDOUT-就绪'), 'stdout before process exit');
    assert.equal(worker.code, undefined);
    initial.resolve(start);
    await settle();
    assert.match(await text(output), /STDOUT-就绪/);
    assert.equal(await js(select(panel) + '.dataset.commandId'), stream.id);
    assert.equal(await text(panel + ' .command-text'), command);
    assert.doesNotMatch(await text(output), /第一行/);
    assert.equal(await js(chat + '.scrollTop'), 0, 'Copying and new output must not interrupt reading');
    await keyboard('.chat-jump');
    await until(() => js('!' + select('.chat-jump')), 'Resume following the active turn with Enter');
    const toggle = panel + ' [data-action="toggle-output"]';
    await keyboard(toggle);
    await until(async () => (await text(output)).includes('第一行'), 'Expand retained output with Enter');
    assert.equal(await js(select(toggle) + ".getAttribute('aria-expanded')"), 'true');
    await fits(panel);
    await copy(panel + ' [data-action="copy-command"]', command);
    const selectedVersion = await text(output);
    await js(`(() => {
      const text=${select(output)}.firstChild;
      document.addEventListener('selectionchange', () => { window.selectionReady = true; }, { once: true });
      getSelection().setBaseAndExtent(text,0,text,3);
    })()`);
    await until(() => js('window.selectionReady'), 'Selection event before the next update');
    await settle();
    worker.child.stdin.write('next\n');
    await until(() => current()?.output.includes('STDERR-诊断'), 'Receive stderr while selecting text');
    await settle();
    await until(() => js('!!' + select(resume)), 'Signal new output while selecting');
    assert.equal(await js('String(getSelection())'), '第一行');
    await copy('.chat-copy-selection', '第一行');
    await copy(liveCopy, selectedVersion);
    assert.equal(
      await js('String(getSelection())'),
      '第一行',
      'Copying the displayed frame keeps its selection'
    );
    await js('getSelection().removeAllRanges()');
    await until(async () => (await text(output)).includes('STDERR-诊断'), 'stderr before process exit');
    assert.equal(worker.code, undefined);
    assert.equal(await js('!!document.querySelector(".live-command img")'), false);
    await copy(liveCopy, current().output);
    console.log(
      'PASS 15. A real child streams stdout and stderr through preload, with keyboard expansion and copy'
    );

    await switchTo('live-B');
    await until(
      async () => /读取文件.*任务说明/.test(await text('.turn-progress .response-status')),
      'Ordinary tool progress'
    );
    assert.match(await text('.turn-plan-progress'), /1\s*\/\s*3.*检查内容/);
    const retained = current();
    sendFrame(retained);
    await settle();
    assert.doesNotMatch(await text('body'), /STDOUT|STDERR|FOREIGN-OUTPUT/);
    await fits('.turn-progress');
    const status = () => text('.turn-progress .response-status');
    const usage = () => text('.usage-numbers');
    const local = session(other.id, read, {
      toolCalls: [],
      bundledInference: true,
      latency: { queueMs: 1500 }
    });
    const answer = local.messages.at(-1);
    const publish = () => wc.send('pilot:session-updated', local);
    let now = 0;
    const phase = localModelProgress(answer, publish, () => now);
    for (const [at, localStage, expected] of [
      [0, 'loading', '正在加载本地模型…'],
      [2300, 'queued', '正在等待本地模型空闲…'],
      [2313, 'inference', '本地模型正在推理…']
    ]) {
      now = at;
      phase(localStage);
      await until(async () => (await status()) === expected, 'Render local phase ' + localStage);
      assert.doesNotMatch(await usage(), /累计加载模型|累计等待模型/);
      await fits('.turn-progress');
    }
    now = 3500;
    answer.firstTokenMs = now;
    answer.content = '回复中';
    phase(undefined);
    await until(async () => (await status()) === '正在回复…', 'First text clears local model phase');
    // A second call waits 24 ms after the first text. This adds to the initial 13 ms.
    now = 3550;
    phase('queued');
    now += 24;
    phase('inference');
    now = 4700;
    phase(undefined);
    Object.assign(answer, { runStatus: 'answered', content: '已回复', durationMs: now });
    publish();
    await until(async () => (await usage()).includes('累计等待模型'), 'Final local timing breakdown');
    assert.equal(await status(), '');
    assert.match(
      await usage(),
      /首字 3.5 秒.*任务排队 1.5 秒.*累计加载模型 2.3 秒.*累计等待模型 37 毫秒.*用时 4.7 秒/
    );
    await fits('.usage-numbers');
    answer.latency = { queueMs: 0, modelLoadMs: 0, modelQueueMs: 0 };
    answer.content = '热启动回复';
    publish();
    await until(async () => (await text('.msg-assistant')).includes('热启动回复'), 'Warm reply');
    assert.doesNotMatch(await usage(), /任务排队|累计加载模型|累计等待模型/);
    const browser = (action, label, status = 'running', extra = {}) => {
      wc.send(
        'pilot:session-updated',
        session(
          other.id,
          {
            id: target.toolId,
            name: 'browser_control',
            status,
            args: { action, label, text: 'PRIVATE-TEXT', value: 'PRIVATE-VALUE', ...extra }
          },
          { latency: { queueMs: 1500, localStage: 'inference' } }
        )
      );
    };
    browser('click_ref', '查看订单');
    await until(async () => /点击.*查看订单/.test(await status()), 'Browser click progress');
    assert.doesNotMatch(await status(), /本地模型/);
    browser('fill_ref', '收货地址');
    await until(async () => /填写.*收货地址/.test(await status()), 'Browser input progress');
    assert.doesNotMatch(await text('.turn-progress'), /PRIVATE-TEXT|PRIVATE-VALUE/);
    for (const [action, extra, expected] of [
      ['snapshot', { pageNumber: 1 }, '正在读取第 1 页'],
      ['next_page', { pageNumber: 2, pageCount: 3 }, '正在翻到第 2/3 页'],
      ['snapshot', { pageNumber: 2, pageCount: 3, checking: true }, '正在复核第 2/3 页'],
      ['scroll_rows', { lastRow: 5, rowCount: 12 }, '正在读取滚动表格，已核对 5/12 行'],
      ['snapshot', { lastRow: 9, rowCount: 12, checking: true }, '正在复核滚动表格，已核对 9/12 行']
    ]) {
      browser(action, 'PRIVATE-LABEL', 'running', extra);
      await until(async () => (await status()) === expected, expected);
      await fits('.turn-progress');
    }
    console.log(
      'PASS Narrow chat shows verified pages and row counts during paginated and scrolling exports'
    );
    browser('click_ref', '提交订单', 'awaiting_approval');
    wc.send('pilot:presence', {
      sessionId: other.id,
      phase: 'approval_needed',
      pendingApproval: { id: 'review', sessionId: other.id, title: '核对订单金额', detail: '确认后再继续' }
    });
    await until(
      async () => /等待审批.*提交订单.*核对订单金额/.test(await status()),
      'Approval target and reason'
    );
    assert.doesNotMatch(await status(), /本地模型/);
    sendFrame({ ...retained, sessionId: other.id });
    await settle();
    assert.equal(await js('!!' + select(panel)), false, 'An unapproved tool must not display output');
    await fits('.turn-progress');
    await fits('.inline-approval');
    await copy('[aria-label="复制审批详情"]', '核对订单金额\n确认后再继续');
    await switchTo(target.sessionId);
    await until(async () => (await text(output)).includes('STDERR-诊断'), 'Restore current command snapshot');
    assert.doesNotMatch(await text('body'), /提交订单|核对订单金额|等待审批|本地模型正在推理|任务排队/);
    assert.match(await text('body'), /另一会话正在等待你的审批/);
    await keyboard('.workbench-context-note .link-btn');
    await until(
      () => js("document.activeElement.matches('.inline-approval')"),
      'Focus the card, not approval'
    );
    const submissions = [];
    const decision = Promise.withResolvers();
    ipcMain.handle('pilot:resolve-approval', (_, data) => {
      submissions.push(data);
      return decision.promise;
    });
    try {
      await js(`(() => {
        const button = document.querySelector('.approval-actions .btn-danger');
        button.click();
        button.click();
      })()`);
      await until(() => submissions.length > 0, 'Missing approval decision');
      assert.equal(await js("!!document.querySelector('.approval-actions .btn-primary:disabled')"), true);
      decision.resolve(false);
      await until(async () => (await text('body')).includes('审批已处理'), 'Stale approval not reported');
      assert.deepEqual(
        submissions.map(({ id, approved }) => [id, approved]),
        [['review', false]]
      );
    } finally {
      ipcMain.removeHandler('pilot:resolve-approval');
    }
    wc.send('pilot:presence', { phase: 'idle', statusText: '' });
    await switchTo(target.sessionId);
    await until(async () => (await text(output)).includes('STDERR-诊断'), 'Resume after approval navigation');
    console.log('PASS. Copy approval text, return to the correct card and reject stale receipts');
    console.log('PASS. Local model stages and cumulative timings stay scoped to one turn at 390px');
    // The process is waiting for stdin. Its live frame is not a durable receipt.
    const chip = '.composer-source-quote[data-quote-kind="terminal"]';
    const pending = '.composer-box .terminal-quote-pending';
    const field = '.composer-textarea';
    const submit = select('.composer-actions .btn-primary');
    const draft = '如何处理这个报错？';
    await js(select(field) + '.focus()');
    await wc.debugger.sendCommand('Input.insertText', { text: draft });
    await until(() => js(select(field) + '.value===' + JSON.stringify(draft)), 'Preserve a live draft');
    await until(() => js('!' + submit + '.disabled'), 'Draft can be queued before selecting a live excerpt');
    const quoteLive = async (excerpt) => {
      await js(`(() => {
        document.activeElement.blur();
        const node=${select(output)}.firstChild;
        const start=node.data.indexOf(${JSON.stringify(excerpt)});
        getSelection().setBaseAndExtent(node,start,node,start+${excerpt.length});
      })()`);
      await keyboard('.chat-quote-selection');
      await until(() => js('!!' + select(pending)), 'Wait for the exact completed command');
    };
    await quoteLive('STDERR-诊断');
    assert.equal(worker.code, undefined);
    assert.equal(await js('!!' + select(chip)), false);
    assert.ok(await js(submit + '.disabled'));
    await keyboard(field);
    await settle();
    assert.deepEqual(dispatched, []);
    assert.equal(await js(select(field) + '.value'), draft);
    worker.child.stdin.end('finish\n');
    await until(() => worker.code !== undefined, 'Close child process');
    assert.equal(worker.code, 0);
    const log = {
      id: stream.id,
      messageId: target.messageId,
      toolId: target.toolId,
      toolIndex: target.toolIndex,
      command,
      output: worker.output.trim(),
      cwd: scratch,
      timestamp: start.startedAt,
      exitCode: 0,
      durationMs: 350
    };
    wc.send('pilot:session-updated', { ...primary, terminalLogs: [log] });
    stream.close();
    await until(() => js('!' + select(panel)), 'Closed stream must be removed immediately');
    sendFrame(retained);
    await settle();
    assert.equal(await js('!!' + select(panel)), false, 'Late output resurrected a closed command');
    await keyboard(chip + ' .quote-label');
    await until(
      async () => (await text(chip + ' .quote-preview pre')) === 'STDERR-诊断',
      'Quote only the selected stderr text'
    );
    assert.equal(await js('!!' + select(pending)), false);
    assert.equal(await js(submit + '.disabled'), false);
    assert.deepEqual(dispatched, []);
    assert.equal(await js(select(field) + '.value'), draft);
    await keyboard(chip + ' .source-remove');
    await until(() => js('!' + select(chip)), 'Remove a verified terminal excerpt');
    console.log(
      'PASS A live stderr selection waits for its terminal record and blocks early Enter without sending or changing the draft'
    );
    const background = live.begin(target, 'node pending.cjs ' + 'x'.repeat(2400), false);
    background.write('BACKGROUND-STREAM', 'stdout');
    await until(async () => (await text(output)).includes('BACKGROUND-STREAM'), 'Second command is visible');
    assert.match(await text(panel), /命令已截短/);
    assert.equal(await js('!!' + select(panel + ' [data-action="copy-command"]')), false);
    await copy(liveCopy, 'BACKGROUND-STREAM');
    await fits(panel);
    await quoteLive('BACKGROUND-STREAM');
    const repeated = {
      ...log,
      id: background.id,
      command: current().command,
      output: 'BACKGROUND-STREAM\nBACKGROUND-STREAM'
    };
    wc.send('pilot:session-updated', { ...primary, terminalLogs: [repeated, log] });
    await until(
      async () => (await text(pending + ' [role="alert"]')).includes('重新选择'),
      'A duplicate excerpt in the final output needs a fresh selection'
    );
    assert.equal(await js('!!' + select(chip)), false);
    assert.equal(await js(select(field) + '.value'), draft);
    assert.deepEqual(dispatched, []);
    await switchTo('live-B');
    assert.equal(await js('!!' + select(pending)), false, 'A different chat cannot inherit a pending quote');
    background.close();
    const reads = requests.length;
    await switchTo(target.sessionId);
    await until(() => requests.length > reads, 'Read a fresh snapshot after switching back');
    await settle();
    assert.equal(await js('!!' + select(panel)), false, 'Switching back resurrected an inactive command');
    assert.equal(
      await js('!!' + select(pending)),
      false,
      'Switching back cannot restore an unverified excerpt'
    );
    console.log('PASS 16. Cross-session, unrelated calls, late snapshots and closed streams stay isolated');

    // A live selection can fall outside the final summary. Resolve it only
    // once the longer, verified record for this exact attempt is available.
    const heldReads = [];
    let detailedResult;
    ipcMain.handle('pilot:read-terminal-detail', (_event, request) => {
      heldReads.push(request);
      return detailedResult;
    });
    const selectLiveDetail = async (excerpt, { gate, duplicate, truncated = false } = {}) => {
      const liveAttempt = live.begin(target, 'node long.cjs', false);
      liveAttempt.write(excerpt, 'stdout');
      await until(async () => (await text(output)) === excerpt, 'Show middle of long output');
      await quoteLive(excerpt);
      const end = duplicate ? excerpt + '\nend' : 'end';
      const full = {
        ok: true,
        truncated,
        text: 'start\n' + 'step\n'.repeat(1800) + excerpt + '\n' + 'more\n'.repeat(1800) + end
      };
      const saved = {
        ...log,
        id: liveAttempt.id,
        command: 'node long.cjs',
        output: 'start\n…\n' + end,
        detail: {
          digest: createHash('sha256').update(full.text).digest('hex'),
          length: full.text.length,
          truncated
        }
      };
      detailedResult = gate?.promise ?? full;
      const initialReads = heldReads.length;
      wc.send('pilot:session-updated', { ...primary, terminalLogs: [saved, log] });
      liveAttempt.close();
      if (truncated) return;
      await until(() => heldReads.length > initialReads, 'Resolve pending selection with the longer record');
      assert.deepEqual(heldReads.at(-1), {
        sessionId: target.sessionId,
        messageId: target.messageId,
        logId: saved.id
      });
      return full;
    };
    const gate = Promise.withResolvers();
    let delayed;
    try {
      const snippet = '唯一的日志行 🧪';
      await selectLiveDetail(snippet);
      await keyboard(chip + ' .quote-label');
      await until(
        async () => (await text(chip + ' .quote-preview pre')) === snippet,
        'Preview omitted live text'
      );
      await keyboard(chip + ' .source-remove');
      await until(() => js('!' + select(chip)), 'Remove live detail');
      await selectLiveDetail('重复的诊断', { duplicate: true });
      await until(
        async () => (await text(pending + ' [role="alert"]')).includes('重新选择'),
        'Two matches in the detailed output outweigh a single summary match'
      );
      assert.equal(await js('!!' + select(chip)), false);
      await keyboard(pending + ' button');
      await until(() => js('!' + select(pending)), 'Discard the ambiguous live selection');
      await selectLiveDetail('可能在省略段重复的诊断', { truncated: true });
      await until(
        async () => (await text(pending + ' [role="alert"]')).includes('部分输出已省略'),
        'Omitted output cannot establish uniqueness'
      );
      assert.equal(await js('!!' + select(chip)), false);
      await keyboard(pending + ' button');
      await until(() => js('!' + select(pending)), 'Clear a truncated selection');
      delayed = await selectLiveDetail('尚未验证的日志行', { gate });
      assert.ok(await js(submit + '.disabled'));
      await switchTo('live-B');
      gate.resolve(delayed);
      await settle();
      assert.equal(await js('!!' + select(chip)), false, 'No live quote can cross into another conversation');
      const before = requests.length;
      await switchTo(target.sessionId);
      await until(() => requests.length > before, 'Resubscribe to the original command');
      await settle();
      assert.equal(
        await js('!!' + select(chip) + '||!!' + select(pending)),
        false,
        'A late detail response cannot restore a cancelled quote'
      );
      assert.equal(await js(select(field) + '.value'), draft);
      assert.deepEqual(dispatched, []);
      console.log(
        'PASS A live quote resolves only a unique detail match, while switching chats discards a delayed read'
      );
    } finally {
      gate.resolve(delayed);
      ipcMain.removeHandler('pilot:read-terminal-detail');
    }
    const stopped = session(target.sessionId, commandTool, {
      runStatus: 'stopped',
      content: '已停止执行',
      toolCalls: [
        read,
        { ...commandTool, status: 'done', result: '已执行' },
        { ...commandTool, id: 'timeout', status: 'error', result: '达到时限' },
        { ...commandTool, id: 'cancel', status: 'error', result: '执行中断' }
      ]
    });
    const wrongLog = { ...log, output: 'UNRELATED-LOG', command: 'unrelated task' };
    stopped.terminalLogs = [
      { ...wrongLog, id: 'unbound', messageId: undefined, toolId: undefined, toolIndex: undefined },
      { ...wrongLog, id: 'old', messageId: 'other-reply' },
      { ...wrongLog, id: 'wrong-call', toolId: 'other-tool' },
      { ...wrongLog, id: 'reused', toolIndex: 0 },
      log,
      {
        ...log,
        id: 'timed-out',
        toolId: 'timeout',
        toolIndex: 2,
        output: '等待超时',
        timedOut: true,
        exitCode: 124
      },
      {
        ...log,
        id: 'interrupted',
        toolId: 'cancel',
        toolIndex: 3,
        output: '用户停止',
        firstOutputMs: 0,
        aborted: true,
        exitCode: 130
      }
    ];
    await js("document.documentElement.dataset.theme='light'");
    wc.send('pilot:session-updated', stopped);
    await until(async () => (await text('.msg-assistant')).includes('已停止执行'), 'Show stopped turn');
    sendFrame({
      ...retained,
      sequence: retained.sequence + 5,
      output: 'STALE-AFTER-STOP'
    });
    await settle();
    assert.equal(await js('!!' + select(panel)), false);
    await keyboard('.turn-activity > summary');
    await until(
      () => js('document.querySelectorAll(".terminal-result").length === 3'),
      'Render only matching historical logs'
    );
    const result = (id) => '.terminal-result[data-command-id="' + id + '"]';
    assert.match(await text(result(stream.id) + ' .command-state'), /完成|成功|退出码 0/);
    assert.doesNotMatch(await text(result(stream.id) + ' .command-duration'), /首次输出/);
    assert.match(await text(result('interrupted') + ' .command-duration'), /首次输出 0 毫秒/);
    assert.match(await text(result('timed-out') + ' .command-state'), /超时/);
    assert.match(await text(result('interrupted') + ' .command-state'), /已取消|中断|已停止/);
    assert.doesNotMatch(await text('body'), /UNRELATED-LOG|STALE-AFTER-STOP/);
    assert.equal(await js('!!document.querySelector(".terminal-result img")'), false);
    await fits(result(stream.id));
    await copy(result(stream.id) + ' [data-action="copy-output"]', log.output);
    await copy(result('interrupted') + ' [data-action="copy-output"]', '用户停止');
    console.log(
      'PASS 17. Completed, timed-out and interrupted commands retain only the correct copyable results'
    );

    const empty = { total: 0, passed: 0, failed: 0, todo: 0, skipped: 0, cancelled: 0 };
    const mixed = { ...empty, total: 5, passed: 2, skipped: 2, todo: 1 };
    const strictIssue = '仍有跳过或待办用例，未满足逐项执行要求。';
    const runs = [
      ['failed', { tests: { ...empty, total: 2, failed: 1, passed: 1 } }, /失败/, /1 项通过.*1 项失败/],
      ['empty', { tests: empty }, /失败/, /没有找到可执行的测试/],
      ['skipped', { tests: { ...empty, total: 1, skipped: 1 } }, /失败/, /1 项跳过.*没有实际通过/],
      ['cancelled-case', { tests: { ...empty, total: 1, cancelled: 1 } }, /失败/, /1 项测试被取消/],
      ['todo', { tests: { ...empty, total: 1, todo: 1 } }, /失败/, /1 项待办.*没有实际通过/],
      ['invalid', { tests: { ...empty, passed: 2 } }, /失败/, /统计不完整/],
      ['partial', { tests: mixed }, /完成/, /2 项通过.*2 项跳过.*1 项待办/],
      ['strict', { tests: mixed, verificationIssue: strictIssue }, /失败/, /未满足逐项执行/],
      ['missing', { verificationIssue: '缺少可复核的统计' }, /失败/, /缺少可复核的统计/],
      ['withdrawn', { withdrawn: true, aborted: true, exitCode: 130 }, /已撤回/],
      [
        'awaiting-exit',
        { aborted: true, stopConfirmed: false, exitCode: 130, verificationIssue: '仍有子进程在运行。' },
        /停止待确认/,
        /仍有子进程在运行/
      ],
      [
        'unconfirmed-timeout',
        { timedOut: true, stopConfirmed: false, exitCode: 124 },
        /超时.*停止待确认/,
        /未确认原命令已退出/
      ],
      ['timeout', { withdrawn: true, timedOut: true, aborted: true, exitCode: 124 }, /超时/]
    ];
    const checks = session(target.sessionId, commandTool, {
      runStatus: 'completed',
      toolCalls: runs.map(([id]) => ({ ...commandTool, id, status: 'done', args: { command: 'npm test' } }))
    });
    checks.terminalLogs = runs.map(([id, evidence], toolIndex) => ({
      ...log,
      ...evidence,
      id,
      toolId: id,
      toolIndex,
      command: 'npm test',
      output: id + ' 原始输出\n'
    }));
    wc.send('pilot:session-updated', checks);
    await until(() => js('!!' + select(result('strict'))), 'Display test outcomes');
    for (const theme of ['light', 'dark']) {
      await js('document.documentElement.dataset.theme=' + JSON.stringify(theme));
      for (const [id, evidence, outcome, explanation] of runs) {
        const status = await text(result(id) + ' .command-state');
        assert.match(status, outcome, id);
        if (evidence.stopConfirmed === false) assert.doesNotMatch(status, /已取消|已撤回/, id);
        assert.ok(status.includes('退出码 ' + (evidence.exitCode ?? 0)), id);
        if (explanation) assert.match(await text(result(id)), explanation, id);
        await fits(result(id));
      }
    }
    await keyboard(result('strict') + ' [data-action="toggle-output"]');
    await copy(result('strict') + ' [data-action="copy-output"]', 'strict 原始输出\n');
    await copy(result('withdrawn') + ' [data-action="copy-command"]', 'npm test');
    console.log(
      'PASS Terminal verification shows failed tests, strict checks and withdrawal without changing copied logs'
    );

    // Scroll back while the real bounded output buffer advances by more than a
    // whole window. Keeping the same numeric scrollTop is insufficient when the
    // text has been evicted. Copy and resume must use different snapshots.
    const rolling = { ...target, messageId: 'rolling-run' };
    wc.send('pilot:session-updated', session(target.sessionId, commandTool, { id: rolling.messageId }));
    await until(() => requests.some(([, id]) => id === rolling.messageId), 'Subscribe to the rolling log');
    stream = live.begin(rolling, command, false);
    const node = select(output);
    const bottom = () => js(`((pre) => pre.scrollHeight - pre.scrollTop - pre.clientHeight < 2)(${node})`);
    const scroll = (top) =>
      js(`(() => {
      const pre = ${node};
      pre.focus({preventScroll:true});
      pre.scrollTop = ${top ?? 'pre.scrollHeight'};
      pre.dispatchEvent(new Event('scroll'));
      return pre.scrollTop;
    })()`);
    // One long line can also be scrolled in the collapsed view. A progress
    // rewrite must not move the reader or replace their copy target.
    const compact = '等待下载进度 '.repeat(90) + '1%';
    stream.write(compact, 'stdout');
    await until(async () => (await text(output)) === compact && (await bottom()), 'Compact tail');
    const compactTop = await scroll(32);
    assert.ok(compactTop > 0 && !(await bottom()));
    const initialLines = Array.from({ length: 75 }, (_, i) => '原始行 🧭 ' + i + '\n').join('');
    stream.write('\r' + initialLines, 'stdout');
    const latest = () => live.read(rolling.sessionId, rolling.messageId);
    await until(() => latest()?.output === initialLines, 'Overwrite progress with the new log');
    await until(() => js('!!' + select(resume)), 'Compact progress pauses during scrollback');
    assert.equal(await text(output), compact);
    assert.equal(await js(node + '.scrollTop'), compactTop);
    await copy(liveCopy, compact);
    await scroll();
    await until(async () => (await text(output)).includes('🧭 74'), 'Show the initial rolling log');
    await keyboard(toggle);
    await until(async () => (await text(output)) === initialLines, 'Expand rolling log');
    const end = await scroll();
    const position = await scroll(76);
    assert.ok(position > 0 && position < end);
    const incoming = Array.from({ length: 900 }, (_, i) => '后续输出 ' + i + '\n').join('');
    stream.write(incoming, 'stdout');
    await until(
      () => latest()?.truncated && latest().output.endsWith('输出 899\n'),
      'Evict earlier live lines'
    );
    await settle();
    assert.ok(!latest().output.includes('原始行'));
    assert.ok((await text(output)) === initialLines, 'Reading text must survive eviction from live output');
    assert.equal(await js(node + '.scrollTop'), position);
    await until(() => js('!!' + select(resume)), 'Offer to return to the latest frame');
    assert.equal(await js(select(resume) + '.getAttribute("aria-controls")'), await js(node + '.id'));
    assert.doesNotMatch(await text(panel), /仅保留最近的输出/);
    await copy(liveCopy, initialLines);
    await fits(panel);
    stream.write('末尾新诊断 🚀\n', 'stderr');
    await until(() => latest()?.output.includes('末尾新诊断'), 'Another frame arrives during review');
    await settle();
    assert.equal(await js(node + '.scrollTop'), position);
    await keyboard(resume);
    await until(async () => (await text(output)) === latest().output, 'Return to latest retained output');
    await until(bottom, 'Resume at bottom of the log');
    assert.equal(await js('document.activeElement === ' + node), true);
    assert.equal(await js('!!' + select(resume)), false);
    assert.match(await text(panel), /仅保留最近的输出/);
    await copy(liveCopy, latest().output);
    stream.write('报告已更新\n', 'stdout');
    await until(async () => (await text(output)).includes('报告已更新'), 'Resume following incoming lines');
    await until(bottom, 'Follow the new tail');

    // Exit while paused. The historical result can differ from both displayed
    // and pending live text because the runner independently retains both ends.
    await scroll(48);
    stream.write('运行结束\n', 'stdout');
    await until(() => js('!!' + select(resume)), 'Read an older frame before exit');
    stream.close();
    const finished = session(target.sessionId, commandTool, {
      id: rolling.messageId,
      runStatus: 'completed',
      content: '检查完成',
      toolCalls: [read, { ...commandTool, status: 'done' }]
    });
    const finalOutput = '原始行 🧭 0\n…\n报告已更新\n运行结束\n';
    finished.terminalLogs = [
      { ...log, id: stream.id, messageId: rolling.messageId, output: finalOutput, firstOutputMs: 37 }
    ];
    wc.send('pilot:session-updated', finished);
    await until(async () => (await text('.msg-assistant')).includes('检查完成'), 'Show completed log');
    assert.equal(await js('!!' + select(panel)), false);
    if (!(await js(select('.turn-activity') + '.open'))) await keyboard('.turn-activity > summary');
    await until(() => js('!!' + select(result(stream.id))), 'Show the final receipt');
    assert.equal(await js('!!' + select('[data-action="resume-output"]')), false);
    const duration = result(stream.id) + ' .command-duration';
    assert.equal(await js(select(duration) + '.title'), '首次输出 37 毫秒');
    assert.match(await text(duration), /首次输出 37 毫秒/);
    await copy(result(stream.id) + ' [data-action="copy-output"]', finalOutput);
    assert.deepEqual(dispatched, []);
    console.log(
      'PASS Scrollback and copy survive live log eviction, resume follows the latest tail and exit restores only the final record'
    );

    const next = { ...target, messageId: 'test-run' };
    const nextTool = { ...commandTool, args: { command: 'npm test' } };
    const nextSession = (acceptsSteering) =>
      wc.send(
        'pilot:session-updated',
        session(target.sessionId, nextTool, { id: next.messageId, acceptsSteering })
      );
    nextSession(true);
    await until(() => requests.some(([, id]) => id === next.messageId), 'Listen for next test run');
    stream = live.begin(next, 'npm test', false);
    await until(() => js('!!' + select(panel)), 'Show ordinary command');
    assert.doesNotMatch(await text(panel), /取消测试/);
    stream.close();
    stream = live.begin(next, 'npm test', false, 'test');
    await until(
      async () => (await text(panel)).includes('取消测试，改跑静态检查'),
      'Show supported command correction'
    );
    assert.match(await text(panel), /「停止」结束整轮/);
    await fits(panel);
    nextSession(false);
    await until(async () => !(await text(panel)).includes('取消测试'), 'No hints after steering closes');
    nextSession(true);
    await until(async () => (await text(panel)).includes('取消测试'), 'Restore correction for active turn');
    const waiting = '已收到补充，正在停止原命令…';
    wc.send('pilot:presence', { sessionId: target.sessionId, phase: 'coding', statusText: waiting });
    await until(async () => (await status()) === waiting, 'Waiting for the previous command to exit');
    assert.equal(await text(panel + ' .command-state'), '正在停止');
    assert.doesNotMatch(await text(panel), /取消测试/);
    await fits('.turn-progress');
    await copy(panel + ' [data-action="copy-command"]', 'npm test');
    console.log('PASS Only cancellable tests show a correction example and wait for confirmed exit');
  } finally {
    initial.resolve(null);
    stream?.close();
    if (worker && worker.code === undefined) worker.child.kill();
    wc.debugger.detach();
    for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel);
    await js('void window.unsubscribeFrames?.()');
  }
};
