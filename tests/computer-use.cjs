const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createServer } = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-computer-test-'));
const root = path.resolve(__dirname, '..');
const bundle = path.join(scratch, 'app.cjs');
buildSync({
  stdin: {
    contents: "export { AgentOrchestrator } from './src/main/agent/orchestrator'; export { SemanticBrowserEngine } from './src/main/drivers/browserEngine'; export { OSDriver } from './src/main/drivers/osDriver';",
    resolveDir: root, loader: 'ts'
  },
  outfile: bundle, bundle: true, platform: 'node', external: ['electron'], logLevel: 'silent'
});
const { AgentOrchestrator, SemanticBrowserEngine, OSDriver } = require(bundle);
app.setPath('userData', path.join(scratch, 'electron'));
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
  const line = snapshot.elementsText.split('\n').find((item) => item.includes(label));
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
  response.end('<p>Fixture</p>');
});

server.listen(0, '127.0.0.1', async () => {
  try {
    await app.whenReady();
    const origin = 'http://127.0.0.1:' + server.address().port;
    const browser = new SemanticBrowserEngine();
    const stages = process.argv.filter((arg) => /^[1-5]$/.test(arg));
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
