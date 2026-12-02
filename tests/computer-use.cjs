const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createServer } = require('node:http');
const { createRequire } = require('node:module');
const { setTimeout: wait } = require('node:timers/promises');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { buildSync } = require('esbuild');
const JSZip = createRequire(require.resolve('pptxgenjs'))('jszip');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-computer-test-'));
const root = path.resolve(__dirname, '..');
const bundle = path.join(scratch, 'app.cjs');
buildSync({
  stdin: {
    contents: "export { AgentOrchestrator } from './src/main/agent/orchestrator'; export { SemanticBrowserEngine } from './src/main/drivers/browserEngine'; export { OSDriver } from './src/main/drivers/osDriver'; export { runVerifiedMessagingSkill } from './src/main/agent/verifiedMessagingSkill'; export { exportMarkdownDocument } from './src/main/export/documentExporter';",
    resolveDir: root, loader: 'ts'
  },
  outfile: bundle, bundle: true, platform: 'node', external: ['electron'], logLevel: 'silent'
});
const { AgentOrchestrator, SemanticBrowserEngine, OSDriver, runVerifiedMessagingSkill, exportMarkdownDocument } = require(bundle);
app.setPath('userData', path.join(scratch, 'electron'));
app.setPath('downloads', path.join(scratch, 'downloads'));
app.on('window-all-closed', () => {});
process.once('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));

const cases = [];
function test(name, run) { cases.push({ name, run }); }

function orchestrate(browser, rounds, options = {}) {
  const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const session = {
    id: 'fixture', title: 'Fixture', messages: [],
    workspaceDir: scratch, currentCwd: scratch, fileDiffs: [], screenActions: []
  };
  const phases = [];
  const dependencies = {
    store: {
      getSettings: () => ({ ai: { provider: 'mock', mainModel: 'mock', visionModel: 'mock-vision' }, workspaceDir: scratch }),
      getSession: () => session,
      upsertSession: () => {},
      createFileSnapshot: () => ({ existedBefore: false })
    },
    osDriver: {}, somAnnotator: {}, browserEngine: browser,
    pluginManager: { getDynamicToolSpecs: () => [], isDynamicPluginTool: () => false },
    knowledgeBase: { getStatus: () => ({ totalChunks: 0 }) },
    getPetWindow: () => null, getWorkbenchWindow: () => null,
    onPresenceChange: (state) => { phases.push(state); options.onPresenceChange?.(state); },
    onSessionUpdate: () => {}, onSettingsChanged: () => {}, onPetSpeak: () => {},
    ...options.dependencies
  };
  const orchestrator = new AgentOrchestrator(dependencies);
  let current = 0;
  orchestrator.modelRouter.streamChatWithTools = async (_config, messages, tools, onDelta) => {
    const next = rounds[current++];
    if (next === undefined) throw new Error('Unexpected model request at round ' + current);
    const reply = typeof next === 'function' ? await next(messages, tools) : next;
    const content = typeof reply === 'string' ? reply : '';
    if (content) onDelta(content);
    return {
      content, usage,
      toolCalls: !Array.isArray(reply) ? [] : reply.map(([name, args], index) => ({
        name, id: current + '-' + index, argumentsJson: JSON.stringify(args)
      }))
    };
  };
  return {
    orchestrator, session, phases,
    run: (mode = 'computer_use', prompt = '请完成测试导出') => orchestrator.sendMessage({ sessionId: session.id, prompt, mode })
  };
}

const steps = [['update_plan', { steps: [{ title: '测试导出', status: 'in_progress' }] }]];
const checks = (...items) => [['set_task_checks', { checks: items }]];
const file = (name) => ({ type: 'file_output', path: name });
const write = (name, content) => [['write_file', { path: name, content }]];
const status = (session) => session.messages.at(-1).runStatus;

test('1. ordinary chat does not announce an executed task', async ({ browser }) => {
  const run = orchestrate(browser, ['你好']);
  assert.equal(status(await run.run('auto', '你好')), 'answered');
  assert.equal(run.phases.at(-1).phase, 'idle');
});

test('1. a verbal failure cannot complete an open plan', async ({ browser }) => {
  const run = orchestrate(browser, [steps, '无法导出，没有生成文件。']);
  const session = await run.run('auto');
  assert.equal(status(session), 'needs_verification');
  assert.equal(session.plan[0].status, 'in_progress');
});

test('1. missing, unchanged and empty output cannot pass', async ({ browser }) => {
  fs.writeFileSync(path.join(scratch, 'unchanged.csv'), 'stale');
  const run = orchestrate(browser, [
    checks(file('missing.csv'), file('unchanged.csv'), file('empty.csv')),
    write('empty.csv', ''), '导出成功'
  ]);
  assert.equal(status(await run.run()), 'needs_verification');
});

test('1. new readable output passes, a mixed result stays partial', async ({ browser }) => {
  const run = orchestrate(browser, [checks(file('actual.csv')), write('actual.csv', 'id\n7\n'), '已生成']);
  assert.equal(status(await run.run()), 'completed');
  assert.equal(fs.readFileSync(path.join(scratch, 'actual.csv'), 'utf8'), 'id\n7\n');

  const partial = orchestrate(browser, [checks(file('partial.csv'), file('no.csv')), write('partial.csv', 'id\n8\n'), '已生成']);
  assert.equal(status(await partial.run()), 'partially_completed');
});

test('1. actual DOM verification requires URL, a visible receipt and an exact field value', async ({ browser, origin }) => {
  const url = origin + '/form';
  await browser.navigate(url);
  const input = { type: 'input_value', url, label: '报告名称', expected: '十一月' };
  const receipt = { type: 'page_text', url, expected: '导出准备完毕' };
  const bad = orchestrate(browser, [checks({ ...input, expected: '十二月' }, { ...receipt, expected: '未公开回执' }), '已完成']);
  assert.equal(status(await bad.run()), 'needs_verification');
  const wrongPage = orchestrate(browser, [checks({ ...receipt, url: origin + '/other' }), '已完成']);
  assert.equal(status(await wrongPage.run()), 'needs_verification');
  const good = orchestrate(browser, [checks(input, receipt), '已核对']);
  assert.equal(status(await good.run()), 'completed');
});

const findRef = (snapshot, label) => {
  const line = snapshot.elementsText.split('\n').find((item) => /\[@b\d+\]/.test(item) && item.includes(label));
  assert.ok(line, 'Missing control: ' + label);
  return line.match(/\[@(b\d+)\]/)[1];
};

function currentContents(origin) {
  return BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().startsWith(origin)).webContents;
}

test('2. delayed content is observed without making a second click', async ({ browser, origin }) => {
  const url = origin + '/delayed';
  const snap = await browser.navigate(url);
  const run = orchestrate(browser, [
    checks({ type: 'page_text', url, expected: '报告可下载' }),
    [['browser_control', { action: 'click_ref', ref: findRef(snap, '生成测试报告') }]],
    [['browser_control', { action: 'wait_for', url, expected: '报告可下载', timeoutMs: 3000 }]],
    '完成'
  ]);
  assert.equal(status(await run.run()), 'completed');
  assert.equal(await currentContents(origin).executeJavaScript('window.calls'), 1);
});

test('2. stale, disabled, and obscured controls do not fire', async ({ browser, origin }) => {
  const snap = await browser.navigate(origin + '/controls');
  const old = findRef(snap, 'Click counter');
  const view = currentContents(origin);
  await view.executeJavaScript('document.querySelector("#act").textContent = "Changed control"');
  const changed = await browser.clickRef(old);
  assert.equal(changed.outcome, 'blocked');
  assert.equal((await browser.clickRef(old)).outcome, 'blocked');
  let next = await browser.snapshot();
  const disabled = await browser.clickRef(findRef(next, 'Disabled test'));
  assert.equal(disabled.outcome, 'blocked');
  assert.match(disabled.message, /禁用/);
  next = disabled.snapshot;
  const covered = await browser.clickRef(findRef(next, 'Changed control'));
  assert.equal(covered.outcome, 'blocked');
  assert.match(covered.message, /遮挡/);
  assert.equal(await view.executeJavaScript('window.calls'), 0);
});

test('2. one explicit submission produces one event and an unknown receipt prevents immediate repeat', async ({ browser, origin }) => {
  const snap = await browser.navigate(origin + '/submit');
  const run = orchestrate(browser, [
    [['browser_control', { action: 'fill_ref', ref: findRef(snap, '测试名称'), text: 'dummy' }]],
    (messages) => {
      const last = messages.at(-1).content;
      const ref = findRef({ elementsText: last }, 'dummy');
      return [['browser_control', { action: 'fill_ref', ref, text: 'dummy', pressEnter: true }]];
    },
    (messages) => {
      const ref = findRef({ elementsText: messages.at(-1).content }, 'dummy');
      return [['browser_control', { action: 'fill_ref', ref, text: 'dummy', pressEnter: true }]];
    },
    (messages) => {
      assert.match(messages.at(-1).content, /结果仍待确认/);
      return '没有看到提交回执。';
    }
  ]);
  assert.equal(status(await run.run()), 'needs_verification');
  assert.equal(await currentContents(origin).executeJavaScript('window.submits'), 1);
});

test('2. attachment target is exact and the native change event fires once', async ({ browser, origin }) => {
  const snap = await browser.navigate(origin + '/attachments');
  const input = path.join(scratch, 'attachment.txt');
  fs.writeFileSync(input, 'fixture only');
  const initial = await browser.uploadFiles(undefined, [input]);
  assert.equal(initial.outcome, 'blocked');
  assert.equal((await browser.uploadFiles(findRef(snap, 'Second attachment'), [input])).outcome, 'blocked');
  const latest = await browser.snapshot();
  const exact = await browser.uploadFiles(findRef(latest, 'Second attachment'), [input]);
  assert.equal(exact.outcome, 'verified', exact.message);
  assert.deepEqual(await currentContents(origin).executeJavaScript('window.changes'), [0, 1]);
});

test('2. cancelling during a clipboard delay prevents the pending paste', async ({ browser }) => {
  let pasted = false;
  let run;
  run = orchestrate(browser, [
    [['execute_gui_macro', { steps: [{ kind: 'paste_text', value: 'fixture' }] }]]
  ], { dependencies: { osDriver: {
    pasteTextNonDestructive: OSDriver.prototype.pasteTextNonDestructive,
    captureClipboardSnapshot: () => [],
    restoreClipboardSnapshot: () => {},
    writeClipboard: () => run.orchestrator.stopActiveRun(),
    pressKey: () => { pasted = true; }
  } } });
  assert.equal(status(await run.run()), 'stopped');
  assert.equal(pasted, false);
});

test('3. takeover stops its whole tool batch and resume observes current state', async ({ browser, origin }) => {
  const url = origin + '/handoff';
  await browser.navigate(url);
  const run = orchestrate(browser, [
    checks(file('handoff-result.csv')),
    write('handoff-result.csv', 'report output'),
    [
      ['write_file', { path: 'forbidden-batch.csv', content: 'must never run' }],
      ['request_user_takeover', { reason: '请在测试页完成验证。', surface: 'other', nextStep: '核对已登录标记' }]
    ],
    (messages) => {
      assert.ok(messages.some((message) => String(message.content).includes('核对已登录标记')));
      assert.ok(messages.some((message) => String(message.content).includes('原始业务请求')));
      return write('forbidden-before-observe.csv', 'must never run');
    },
    (messages) => {
      assert.match(messages.at(-1).content, /先观察/);
      return [['browser_control', { action: 'snapshot' }]];
    },
    (messages) => {
      assert.match(messages.at(-1).content, /登录已完成/);
      return '已核对当前状态。';
    }
  ]);
  const session = await run.run('computer_use', '原始业务请求');
  assert.equal(status(session), 'awaiting_user');
  assert.equal(run.phases.at(-1).phase, 'awaiting_user');
  assert.equal(run.orchestrator.isBusy(), false);
  assert.equal(fs.existsSync(path.join(scratch, 'forbidden-batch.csv')), false);
  const originalCheckpoint = JSON.parse(JSON.stringify(session.checkpoint));
  assert.equal(originalCheckpoint.checks[0].baseline, null);

  // Simulate the user's action and reload the stored checkpoint independently of object identity.
  await currentContents(origin).executeJavaScript('document.body.textContent="登录已完成"');
  session.checkpoint = originalCheckpoint;
  assert.throws(() => run.orchestrator.resumeTask(session.id, 'old-message'), /失效/);
  assert.equal(status(await run.orchestrator.resumeTask(session.id, originalCheckpoint.assistantMessageId)), 'completed');
  assert.equal(session.checkpoint, undefined);
  assert.equal(fs.existsSync(path.join(scratch, 'forbidden-before-observe.csv')), false);
});

test('3. failure after dispatch retains a resumable checkpoint with prior work', async ({ browser }) => {
  const run = orchestrate(browser, [
    checks(file('before-failure.csv')),
    write('before-failure.csv', 'fixture'),
    () => { throw new Error('mock transport interrupted'); }
  ]);
  const session = await run.run();
  assert.equal(status(session), 'failed');
  assert.ok(session.checkpoint);
  assert.equal(session.checkpoint.recentActions.at(-1).tool, 'write_file');
  assert.equal(session.checkpoint.recentActions.at(-1).status, 'reported');
  assert.match(session.checkpoint.reason, /中断/);
});

async function until(read, message) {
  const end = Date.now() + 5000;
  do {
    const result = await read();
    if (result) return result;
    await wait(40);
  } while (Date.now() < end);
  throw new Error(message);
}

test('4. a popup keeps the original tab and can return a message through its opener', async ({ browser, origin }) => {
  const original = origin + '/popup-source';
  const snap = await browser.navigate(original);
  const opener = browser.getState().activeTabId;
  await browser.clickRef(findRef(snap, 'Open verification window'));
  const popup = await until(() => browser.getState().tabs.find((tab) => tab.openerId === opener && tab.url === origin + '/popup-child'), 'Popup never loaded');
  assert.equal(browser.getState().activeTabId, popup.id);

  const popupSnap = await browser.snapshot();
  await browser.clickRef(findRef(popupSnap, 'Finish simulated login'));
  await until(() => browser.getState().activeTabId === opener, 'Popup did not return to the opener');
  const result = await browser.snapshot();
  assert.equal(result.url, original);
  assert.match(result.textExcerpt, /Login returned through opener/);
  assert.equal(browser.getState().tabs.find((tab) => tab.id === popup.id), undefined);
});

test('4. switching tabs invalidates old references and keeps each page independent', async ({ browser, origin }) => {
  const first = browser.getState().activeTabId;
  const old = findRef(await browser.navigate(origin + '/popup-source'), 'Open verification window');
  const second = await browser.newTab(origin + '/form');
  assert.notEqual(second, first);
  assert.equal((await browser.clickRef(old)).outcome, 'blocked');
  browser.switchTab(first);
  assert.equal((await browser.snapshot()).url, origin + '/popup-source');
  browser.closeTab(second);
});

test('4. downloaded files are verified by ID, isolated per download, and survive a new browser engine', async ({ browser, origin }) => {
  await browser.navigate(origin + '/export');
  const sourceTab = browser.getState().activeTabId;
  const ids = [];
  for (let n = 0; n < 2; n++) {
    await browser.clickRef(findRef(await browser.snapshot(), 'Download fixture CSV'));
    const item = await until(() => browser.listDownloads().find((entry) => !ids.includes(entry.id) && entry.tabId === sourceTab), 'Download not tracked');
    const done = await browser.waitForDownload(item.id, 8000, new AbortController().signal);
    assert.equal(done.state, 'completed');
    assert.equal(fs.readFileSync(done.filePath, 'utf8'), 'id,amount\n7,18\n');
    ids.push(done.id);
  }
  const loaded = new SemanticBrowserEngine();
  const first = loaded.getCompletedDownload(ids[0]);
  const second = loaded.getCompletedDownload(ids[1]);
  assert.notEqual(first.filePath, second.filePath);
  fs.unlinkSync(first.filePath);
  assert.equal(browser.getCompletedDownload(first.id), undefined);
  assert.equal(await browser.waitForDownload('missing', 300, new AbortController().signal), undefined);
  const onlyDownload = orchestrate(browser, [checks({ type: 'browser_download', downloadId: second.id }), '已验证下载']);
  assert.equal(status(await onlyDownload.run()), 'completed');
});

function skillDriver(appName, matches, opts = {}) {
  let opened = false;
  let queried = false;
  let search = false;
  let reads = 0;
  const events = [];
  return {
    events,
    observeDesktopContext: async () => ({
      trusted: true, isSelf: false,
      appName: search && opts.loseFocus ? 'Other App' : appName,
      focusedRole: search ? 'SearchField' : 'Button',
      windowTitle: opened ? 'Project A' : appName
    }),
    listRunningApps: async () => [appName],
    inspectAppSemanticTree: async () => {
      const labels = queried && ++reads > 1 ? matches : [];
      return { trusted: true, elements: labels.map((label, i) => ({
        ref: 'u' + (i + 1), role: 'Row', app: appName, x: 40 + 30 * i, y: 80, label, value: '', w: 12, h: 12
      })) };
    },
    pressKey: async (key) => { events.push(key); search = true; },
    pasteTextNonDestructive: async (text, signal, check) => {
      signal.throwIfAborted();
      assert.equal(await check(), true);
      events.push('search:' + text);
      queried = true;
    },
    pressVerifiedElement: async (_name, ref, expected) => {
      events.push('verified:' + ref + ':' + expected);
      if (opts.stale) return false;
      opened = true;
      search = false;
      return true;
    }
  };
}

test('5. WeChat, Lark, and DingTalk wait for an exact result and verify the opened title', async () => {
  for (const [key, appName, platform, shortcut] of [
    ['wechat', 'WeChat', 'darwin', 'cmd+f'],
    ['lark', 'Lark', 'win32', 'ctrl+k'],
    ['dingtalk', 'DingTalk', 'darwin', 'cmd+f']
  ]) {
    const driver = skillDriver(appName, ['Project AB', 'Project A']);
    const result = await runVerifiedMessagingSkill(key, 'Project A', driver, new AbortController().signal, platform);
    assert.equal(result.ok, true, result.text);
    assert.deepEqual(driver.events, [shortcut, 'search:Project A', 'verified:u2:Project A']);
  }
});

test('5. same-name matches and a stale result cannot open a different item', async () => {
  const same = skillDriver('WeChat', ['Project A', 'Project A']);
  const result = await runVerifiedMessagingSkill('wechat', 'Project A', same, new AbortController().signal, 'darwin');
  assert.equal(result.ok, false);
  assert.match(result.text, /同名/);
  assert.equal(same.events.some((event) => event.startsWith('verified:')), false);

  const stale = skillDriver('Lark', ['Project A'], { stale: true });
  const fail = await runVerifiedMessagingSkill('lark', 'Project A', stale, new AbortController().signal, 'darwin');
  assert.equal(fail.ok, false);
  assert.match(fail.text, /发生变化/);
  assert.equal(stale.events.includes('enter'), false);
});

test('6. PowerPoint tool creates editable slide XML and notes and verifies the output', async ({ browser }) => {
  const result = orchestrate(browser, [
    [['export_office_document', {
      format: 'pptx', outputPath: 'quarter-plan', title: '季度运营汇报', subtitle: '第四季度',
      slides: [
        { title: '业务回顾', bullets: ['完成年度重点项', '交付关键项目'], notes: '介绍两个交付里程碑' },
        { title: '下季度计划', bullets: ['优先优化客户反馈闭环'] }
      ]
    }]],
    '已生成演示文稿。'
  ]);
  assert.equal(status(await result.run('auto')), 'completed');
  const filePath = path.join(scratch, 'quarter-plan.pptx');
  const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
  const unzip = (entry) => zip.file(entry).async('string');
  assert.match(await unzip('ppt/slides/slide1.xml'), /季度运营汇报/);
  assert.match(await unzip('ppt/slides/slide2.xml'), /<a:t>完成年度重点项<\/a:t>/);
  assert.match(await unzip('ppt/slides/slide3.xml'), /下季度计划/);
  assert.match(await unzip('ppt/notesSlides/notesSlide2.xml'), /介绍两个交付里程碑/);
  if (process.env.PETPILOT_PPTX_FIXTURE) fs.copyFileSync(filePath, process.env.PETPILOT_PPTX_FIXTURE);
});

test('6. reply export converts Markdown headings and splits dense content across editable pages', async () => {
  const filePath = path.join(scratch, 'from-reply.pptx');
  const response = await exportMarkdownDocument({
    title: '项目复盘',
    markdown: '## 本月进展\n' + Array.from({ length: 18 }, (_, i) => '- 复盘项目 ' + (i + 1)).join('\n'),
    format: 'pptx', outputPath: filePath
  });
  assert.ok(response.ok, response.error);
  const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
  const last = await zip.file('ppt/slides/slide3.xml').async('string');
  assert.match(last, /复盘项目 18/);
  const empty = await exportMarkdownDocument({ title: '空白', markdown: '', format: 'pptx', outputPath: path.join(scratch, 'invalid.pptx') });
  assert.equal(empty.ok, false);
});

test('7. handoff, browser download and local processing complete as one verified task', async ({ browser, origin }) => {
  const original = origin + '/popup-source';
  const initial = await browser.navigate(original);
  const priorDownloads = new Set(browser.listDownloads().map((download) => download.id));
  const run = orchestrate(browser, [
    checks(file('export-total.csv')),
    [['browser_control', { action: 'click_ref', ref: findRef(initial, 'Open verification window') }]],
    [['request_user_takeover', { reason: '请在弹窗完成模拟登录。', surface: 'other', nextStep: '返回原页确认登录' }]],
    [['browser_control', { action: 'snapshot' }]],
    (messages) => {
      assert.match(messages.at(-1).content, /Login returned through opener/);
      return [['browser_control', { action: 'navigate', url: origin + '/export' }]];
    },
    (messages) => [['browser_control', { action: 'click_ref', ref: findRef({ elementsText: messages.at(-1).content }, 'Download fixture CSV') }]],
    async () => {
      await until(() => browser.listDownloads().some((item) => !priorDownloads.has(item.id)), 'Agent download not observed');
      return [['browser_control', { action: 'list_downloads' }]];
    },
    (messages) => {
      const download = JSON.parse(messages.at(-1).content).find((item) => !priorDownloads.has(item.id));
      assert.ok(download);
      return [['browser_control', { action: 'wait_for_download', downloadId: download.id }]];
    },
    (messages) => {
      const item = JSON.parse(messages.at(-1).content);
      assert.equal(item.state, 'completed');
      return [['read_file', { path: item.filePath }]];
    },
    (messages) => {
      const amounts = messages.at(-1).content.trim().split('\n').slice(1).map((line) => Number(line.split(',')[1]));
      return write('export-total.csv', 'count,total\n' + amounts.length + ',' + amounts.reduce((sum, value) => sum + value, 0) + '\n');
    },
    '已生成汇总。'
  ]);
  const paused = await run.run('computer_use', '下载测试报表并计算汇总');
  assert.equal(status(paused), 'awaiting_user');
  const popup = await until(() => browser.getState().tabs.find((tab) => tab.url === origin + '/popup-child'), 'No login popup');
  const popupWindow = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === popup.url);
  await popupWindow.webContents.executeJavaScript('document.querySelector("button").click()');
  await until(() => browser.getState().url === original, 'Did not return to report');
  const complete = await run.orchestrator.resumeTask(paused.id, paused.checkpoint.assistantMessageId);
  assert.equal(status(complete), 'completed', complete.messages.at(-1).content);
  assert.equal(fs.readFileSync(path.join(scratch, 'export-total.csv'), 'utf8'), 'count,total\n1,18\n');
  assert.equal(browser.listDownloads().filter((item) => !priorDownloads.has(item.id)).length, 1);
});

const server = createServer((request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (request.url === '/form') {
    response.end('<label for="name">报告名称</label><input id="name" value="十一月"><p>导出准备完毕</p><div hidden>未公开回执</div>');
    return;
  }
  if (request.url === '/delayed') {
    response.end('<button id="go">生成测试报告</button><p id="state">待生成</p><script>window.calls=0; go.onclick=()=>{window.calls++;setTimeout(()=>state.textContent="报告可下载",650);};</script>');
    return;
  }
  if (request.url === '/controls') {
    response.end('<button id="act">Click counter</button><button disabled>Disabled test</button><div style="position:fixed;top:0;left:0;width:95px;height:38px;background:#ccc;z-index:2"></div><script>window.calls=0; document.querySelectorAll("button").forEach(b=>b.onclick=()=>window.calls++);</script>');
    return;
  }
  if (request.url === '/submit') {
    response.end('<form><input aria-label="测试名称" required><button>提交</button></form><script>window.submits=0; const f=document.querySelector("form"); f.onsubmit=(e)=>{e.preventDefault();submits++;}; f.onkeydown=(e)=>{if(e.key==="Enter"){e.preventDefault();f.requestSubmit();}};</script>');
    return;
  }
  if (request.url === '/attachments') {
    response.end('<input type="file" aria-label="First attachment"><input type="file" aria-label="Second attachment"><script>window.changes=[0,0];document.querySelectorAll("input").forEach((i,n)=>i.onchange=()=>changes[n]++);</script>');
    return;
  }
  if (request.url === '/popup-source') {
    response.end('<title>Report original</title><button onclick="window.open(\'/popup-child\', \'login\')">Open verification window</button><p id="result">Waiting</p><script>window.onmessage=e=>{if(e.origin===location.origin && e.data==="ready")result.textContent="Login returned through opener"}</script>');
    return;
  }
  if (request.url === '/popup-child') {
    response.end('<title>Verification tab</title><button onclick="window.opener.postMessage(\'ready\',location.origin);setTimeout(()=>window.close(),30)">Finish simulated login</button>');
    return;
  }
  if (request.url === '/export') {
    response.end('<title>Report export</title><a href="/files/report.csv" download>Download fixture CSV</a>');
    return;
  }
  if (request.url === '/files/report.csv') {
    const body = 'id,amount\n7,18\n';
    response.setHeader('Content-Type', 'text/csv');
    response.setHeader('Content-Disposition', 'attachment; filename="report.csv"');
    response.setHeader('Content-Length', Buffer.byteLength(body));
    response.end(body);
    return;
  }
  response.end('<p>Fixture</p>');
});

server.listen(0, '127.0.0.1', async () => {
  try {
    await app.whenReady();
    const origin = 'http://127.0.0.1:' + server.address().port;
    const browser = new SemanticBrowserEngine();
    const stages = process.argv.filter((arg) => /^[1-7]$/.test(arg));
    for (const { name, run } of cases) {
      if (stages.length && !stages.includes(name[0])) continue;
      await run({ browser, origin });
      console.log('PASS ' + name);
    }
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    for (const window of BrowserWindow.getAllWindows()) window.destroy();
    server.close();
    app.exit(process.exitCode ?? 0);
  }
});
