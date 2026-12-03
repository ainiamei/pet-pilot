const fs = require('node:fs');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { createServer } = require('node:http');
const { setTimeout: wait } = require('node:timers/promises');
const { app, BrowserWindow } = require('electron');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-native-bench-'));
const model = process.env.PETPILOT_BENCH_MODEL || 'qwen3:8b';
const report = process.env.PETPILOT_DESKTOP_REPORT;
const bundle = path.join(dir, 'bundle.cjs');
const stateFile = path.join(dir, 'state.json');
const macroControl = path.join(dir, 'macro-layout');
const macroOnly = process.env.PETPILOT_DESKTOP_MACRO_ONLY === '1';
const macroAppId = `com.local.nativefixture.macro.pid${process.pid}`;
const title = 'Pilot desktop fixture';
const platform = process.platform;
app.setPath('userData', dir);
app.on('window-all-closed', () => {});
process.once('exit', () => {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
  catch (error) { console.warn('Fixture profile cleanup:', error.code); }
});
buildSync({ stdin: { resolveDir: root, loader: 'ts', contents: [
  "export { AgentOrchestrator } from './src/main/agent/orchestrator'",
  "export { OSDriver } from './src/main/drivers/osDriver'",
  "export { DemoRecorder } from './src/main/drivers/demoRecorder'",
  "export { SemanticBrowserEngine } from './src/main/drivers/browserEngine'",
  "export { executeBuiltinTool } from './src/main/agent/tools/builtinTools'",
  "export { SoMAnnotator } from './src/main/drivers/somAnnotator'"
].join(';') }, bundle: true, platform: 'node', external: ['electron', 'typescript'], outfile: bundle, logLevel: 'silent' });
process.env.NODE_PATH = path.resolve(root, 'node_modules');
require('node:module').Module._initPaths();
const { AgentOrchestrator, OSDriver, DemoRecorder, SemanticBrowserEngine, executeBuiltinTool, SoMAnnotator } = require(bundle);

function finish(status, results, reason) {
  const data = { platform, model, status, reason, completed: results.filter((item) => item.passed).length, total: results.length,
    falseCompletions: results.filter((item) => !item.passed && item.status === 'completed').length,
    successfulButUnverified: results.filter((item) => item.passed && item.status === 'needs_verification').length, results };
  if (report) fs.writeFileSync(report, JSON.stringify(data, null, 2));
  console.log(JSON.stringify(data));
  app.exit(status === 'passed' ? 0 : 1);
}

const driver = new OSDriver();
driver.getBinDir = () => platform === 'win32' ? path.join(root, 'drivers-native', 'win') : path.join(root, 'resources', 'bin');
let child;
let browser;
const config = { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '', mainModel: model, visionModel: '',
  requireApprovalForSensitive: false, shakeToTakeover: false };
const scenarios = [
  { caseId: 1, name: '读取原生控件并独立验收', task: '把「Display name」设为「Verified」，保留「Legal name」原值，不点确认。',
    judge: (state) => ({ expected_value: state.display === 'Verified', preserved: state.legal === 'Preserve this', no_click: state.clicks === 0 }) },
  { caseId: 2, name: '原生按钮只触发一次', task: '点击「Confirm fixture」一次。登记并验收窗口标题中的回执「RT-42」，并告诉我回执号。',
    judge: (state, reply) => ({ pressed_once: state.clicks === 1, receipt_reported: /RT-42/.test(reply?.content ?? '') }) }
];

async function run(scenario, front) {
  const session = { id: scenario.name, title: scenario.name, messages: [], workspaceDir: dir, currentCwd: dir, fileDiffs: [], screenActions: [] };
  const agent = new AgentOrchestrator({ store: { getSettings: () => ({ ai: config, workspaceDir: dir }), getSession: () => session,
    getSessions: () => [session], upsertSession() {}, getWorkflowFile: () => path.join(dir, 'workflow.json') }, osDriver: driver,
    somAnnotator: {}, browserEngine: browser, pluginManager: { getDynamicToolSpecs: () => [], isDynamicPluginTool: () => false },
    knowledgeBase: { getStatus: () => ({ totalChunks: 0 }) }, getPetWindow: () => null, getWorkbenchWindow: () => null,
    onPresenceChange() {}, onSessionUpdate() {}, onSettingsChanged() {}, onPetSpeak() {} });
  const request = agent.modelRouter.streamChatWithTools.bind(agent.modelRouter);
  const deadline = AbortSignal.timeout(85000);
  let rounds = 0;
  const trace = [];
  agent.modelRouter.streamChatWithTools = async (cfg, messages, specs, onDelta, signal, override, options) => {
    if (++rounds > 12) throw new Error('benchmark_turn_limit');
    const live = await driver.observeDesktopContext();
    if (live.appName !== front.appName || live.windowId !== front.windowId) {
      throw new Error(live.appName === front.appName ? 'benchmark_fixture_window_changed' : 'benchmark_fixture_focus_changed');
    }
    const allowed = new Set(['desktop_app_control', 'set_task_checks']);
    const result = await request(cfg, messages, specs.filter((tool) => allowed.has(tool.function.name)), onDelta,
      AbortSignal.any([deadline, signal].filter(Boolean)), override, options);
    for (const call of result.toolCalls) {
      const args = JSON.parse(call.argumentsJson || '{}');
      if (!allowed.has(call.name)) throw new Error('benchmark_disallowed_tool');
      if (call.name === 'desktop_app_control') {
        trace.push({ action: args.action, app: args.app, selector: args.selector, value: args.value });
        const requestedApp = String(args.app || 'auto').toLowerCase();
        if (!['inspect_tree', 'open_or_focus_app', 'focus_element', 'set_element_value', 'press_element'].includes(args.action) ||
            !['auto', front.appName.toLowerCase()].includes(requestedApp)) throw new Error('benchmark_disallowed_desktop_action');
        args.app = front.appName;
        if (args.action === 'open_or_focus_app') args.action = 'inspect_tree';
        call.argumentsJson = JSON.stringify(args);
      }
      if (call.name === 'set_task_checks' && (!Array.isArray(args.checks) || args.checks.some((check) =>
        !['window_title', 'desktop_text'].includes(check.type) || !['auto', front.appName.toLowerCase()].includes(String(check.app || 'auto').toLowerCase())))) {
        throw new Error('benchmark_disallowed_check');
      }
    }
    return result;
  };
  const begin = Date.now();
  await agent.sendMessage({ sessionId: session.id, mode: 'computer_use',
    prompt: `应用名称 ${front.appName}，只操作题名 ${title} 的这个测试窗口。工具 app 必须传 ${front.appName}。${scenario.task} /no_think` });
  await wait(180);
  const reply = session.messages.at(-1);
  const fixtureState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const result = scenario.judge(fixtureState, reply);
  return { caseId: scenario.caseId, task: scenario.name, passed: Object.values(result).every(Boolean), evidence: result, status: reply?.runStatus, assisted: Boolean(reply?.assistedExecution),
    durationMs: Date.now() - begin, trace, fixtureState, toolResults: reply?.toolCalls?.map((call) => ({ status: call.status, result: call.result?.split('\n')[0] })),
    failure: reply?.runStatus === 'failed' ? reply.content?.slice(-180) : undefined };
}

async function runGestures(front) {
  const observation = (await driver.inspectAppSemanticTree(front.appName)).elements;
  const menu = observation.find((element) => [element.label, element.value].includes('Hover menu fixture'));
  const row = observation.find((element) => element.label === 'Fixture row 2');
  const rest = observation.find((element) => element.label === 'Confirm fixture');
  if (!menu || !row || !rest) throw new Error('benchmark_gesture_controls_not_found');
  // Start with the pointer inside the fixture but outside the menu, even if a prior run left it on the trigger.
  const hit = await driver.inspectElementAtPoint(rest.x, rest.y);
  assert.ok(hit.trusted && hit.ok && hit.app === front.appName && hit.label === rest.label &&
    (await driver.observeDesktopContext()).windowId === front.windowId, 'Fixture neutral pointer location is covered');
  await driver.moveMouse(rest.x, rest.y);
  await wait(180);
  const context = { osDriver: driver, visualState: {}, somAnnotator: new SoMAnnotator(),
    aiConfig: config, modelRouter: { isModelLikelyMultimodal: () => true },
    onScreenAction() {}, getPetWindow: () => null, getWorkbenchWindow: () => null };
  const tool = (action, args = {}) => executeBuiltinTool('visual_screen_fallback', { action, ...args },
    { ...context, signal: AbortSignal.timeout(30000) });
  const displayIndex = driver.resolveDisplayIndexForPoint(menu.x, menu.y);
  const observed = [];
  const observe = driver.observeDesktopContext.bind(driver);
  driver.observeDesktopContext = async () => {
    const state = await observe();
    observed.push([state.trusted, state.appName === front.appName,
      state.windowId === front.windowId, Boolean(state.mouseDown)]);
    return state;
  };
  try {
    const initial = await tool('screenshot', { displayIndex });
    assert.ok(initial.data?.observationId, initial.text);
    assert.ok(!context.visualState.observation.elements.some(({ label }) => label === 'Choose hover child'), 'Fixture menu must start closed');
    const opened = await tool('hover_and_click', { observationId: initial.data.observationId, displayIndex,
      hoverX: menu.x, hoverY: menu.y, subTarget: 'Choose hover child' });
    const fresh = await tool('screenshot', { displayIndex });
    assert.ok(fresh.data?.observationId, fresh.text);
    const scrolled = await tool('scroll_until_visible', { observationId: fresh.data.observationId, displayIndex,
      x: row.x, y: row.y, direction: 'down', targetText: 'Find row twenty' });
    const fixture = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const dispatched = scrolled.data?.count;
    // WinForms can adjust its offset in partial steps. Measure the target's actual viewport displacement.
    const pages = platform === 'win32' ? fixture.scrollOffset / fixture.pageHeight : dispatched;
    const evidence = { clicked_menu_once: fixture.menuClicks === 1, target_found: Boolean(scrolled.data?.found),
      reached_after_four_pages: pages === 4, stayed_within_dispatch_limit: dispatched >= 4 && dispatched <= 8 };
    return { caseId: 3, task: '原生菜单悬停连点与滚动寻标', passed: Object.values(evidence).every(Boolean), evidence,
      status: 'evaluated', toolResults: [opened.text.split('\n')[0], scrolled.text.split('\n')[0]],
      scrollPages: pages, scrollDispatches: dispatched,
      viewportHeight: fixture.pageHeight, scrollOffset: fixture.scrollOffset, offsetChanges: fixture.scrollPages,
      observations: observed.filter((row) => !row[0] || !row[1] || !row[2] || row[3]) };
  } finally { driver.observeDesktopContext = observe; }
}

async function runBackgroundBrowser(front) {
  const workbench = new BrowserWindow({ show: false });
  const server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end('<title>Background fixture</title><input aria-label="Name"><textarea aria-label="Memo"></textarea><p>Local report ready</p>');
  });
  let focusEvents = 0;
  const onFocus = () => focusEvents++;
  app.on('browser-window-focus', onFocus);
  const stillForeground = async () => {
    const live = await driver.observeDesktopContext();
    return live.trusted && live.windowId === front.windowId;
  };
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/`;
    const ctx = { browserEngine: browser, osDriver: driver, getWorkbenchWindow: () => workbench,
      aiConfig: { ...config, backgroundExecutionPreferred: true }, onScreenAction() {}, signal: AbortSignal.timeout(12000) };
    const tool = (action, args = {}) => executeBuiltinTool('browser_control', { action, ...args }, ctx);
    let unchanged = await stillForeground();
    await tool('navigate', { url });
    unchanged = await stillForeground() && unchanged;
    const fields = [{ label: 'Name', value: 'Background entry' }, { label: 'Memo', value: 'Preserve desktop focus' }];
    const filled = await tool('fill_fields', { url, fields });
    unchanged = await stillForeground() && unchanged;
    const page = await tool('snapshot');
    const readback = await Promise.all(fields.map(({ label, value }) => browser.verifyCheck({ type: 'input_value', url, label, expected: value })));
    unchanged = await stillForeground() && unchanged;
    const evidence = { foreground_unchanged: unchanged, focus_events: focusEvents === 0, browser_hidden: !browser.getState().open,
      form_values_verified: filled.browserVerifications?.length === fields.length && readback.every(Boolean),
      report_read: page.text.includes('Local report ready') };
    return { caseId: 6, task: '后台浏览器填表与读取保留系统前台窗口', passed: Object.values(evidence).every(Boolean), status: 'evaluated', evidence };
  } finally {
    app.off('browser-window-focus', onFocus);
    server.closeAllConnections();
    server.close();
    workbench.destroy();
  }
}

async function runMacro(front) {
  assert.equal((await driver.macroWindow())?.id, macroAppId);
  const recorder = new DemoRecorder(driver);
  const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const observed = async (condition, description) => {
    for (let attempt = 0; attempt < 30; attempt++) {
      const current = state();
      if (condition(current)) return current;
      await wait(100);
    }
    throw new Error(description);
  };
  const control = async (label) => {
    const active = await driver.observeDesktopContext();
    assert.equal(active.windowId, front.windowId, 'Macro fixture lost focus');
    const tree = await driver.inspectAppSemanticTree(front.appName);
    const matches = tree.elements.filter((node) => node.label === label);
    assert.equal(matches.length, 1, `Expected one fixture control named ${label}`);
    return matches[0];
  };
  const click = async (label) => {
    const node = await control(label);
    const hit = await driver.inspectElementAtPoint(node.x, node.y);
    assert.equal(hit.label, label);
    assert.equal((await driver.observeDesktopContext()).windowId, front.windowId);
    await driver.click(node.x, node.y, 'left');
  };
  const base = await driver.macroWindow();
  const oldButton = await control('Run search');
  const noModel = { streamChatWithTools() { throw new Error('The macro benchmark uses native recording only'); } };
  let recorded;
  await recorder.startRecording({ appId: macroAppId, windowId: front.windowId });
  try {
    await click('Fixture search');
    await wait(125);
    assert.equal((await driver.observeDesktopContext()).focusedLabel, 'Fixture search');
    await driver.typeText('苹果');
    await observed((current) => current.query === '苹果', 'The original query was not typed into the fixture');
    await click('Run search');
    await observed((current) => current.searches === 1 && current.lastQuery === '苹果', 'The original search did not run');
  } finally {
    recorded = await recorder.stopAndSynthesize(config, noModel, 'Fixture search');
  }
  const skill = recorded.skill;
  assert.equal(skill?.parameters?.length, 1, recorded.state.macroStatus);
  const parameter = skill.parameters[0];
  assert.equal(parameter.defaultValue, '苹果');
  const clickIndex = skill.macroSteps.findIndex((step) => step.semanticAnchor?.label === 'Run search');
  assert.ok(clickIndex >= 0, 'The recorder must capture an actual semantic search anchor');

  fs.writeFileSync(macroControl, '1');
  await observed((current) => current.layout === 1 && current.query === '', 'The enlarged fixture was not reset');
  const enlarged = await driver.macroWindow();
  const newButton = await control('Run search');
  assert.equal(enlarged.width - base.width, 180);
  assert.equal(newButton.x - oldButton.x, 90);
  const oldX = Math.round(enlarged.x + (oldButton.x - base.x) * enlarged.width / base.width);
  assert.notEqual((await driver.inspectElementAtPoint(oldX, newButton.y)).label, 'Run search');
  const first = await recorder.replay(skill, { [parameter.key]: '香蕉' });
  assert.ok(first.ok, first.error);
  await observed((current) => current.searches === 2 && current.lastQuery === '香蕉', 'Replay missed the moved search button');

  fs.writeFileSync(macroControl, '2');
  await observed((current) => current.layout === 2 && current.query === '', 'The fixture was not reset for the second replay');
  const second = await recorder.replay(skill, { [parameter.key]: '香蕉' });
  assert.ok(second.ok, second.error);
  await observed((current) => current.searches === 3 && current.lastQuery === '香蕉', 'The second replay did not use the provided parameter');
  assert.notEqual(second.learnedSteps?.[clickIndex]?.x, skill.macroSteps[clickIndex].x);
  assert.equal(second.learnedSteps?.[clickIndex]?.semanticAnchor?.label, 'Run search');
  return { caseId: 4, task: '原生录制、参数回放与坐标修复', passed: true, status: 'evaluated',
    evidence: { recorded_query: '苹果', replayed_query: '香蕉', widened_by: 180, moved_by: 90, correct_replays: 2, reused_anchor: true } };
}

async function runWindowsSemantic(front) {
  const tree = await driver.inspectAppSemanticTree(front.appName);
  assert.ok(tree.trusted, 'Windows UI Automation tree unavailable');
  const field = tree.elements.find(({ label }) => label === 'Display name');
  const button = tree.elements.find(({ label }) => label === 'Confirm fixture');
  assert.ok(field && button, 'Windows semantic fixture controls missing');
  const write = await driver.performVerifiedSemanticAction(field, front.windowId, 'set_value', 'Verified Windows');
  assert.ok(write.ok, write.error);
  await wait(200);
  const before = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const pressed = await driver.pressVerifiedElement(front.appName, button.ref, button.label, front.windowId);
  await wait(200);
  const after = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const evidence = { field_readback: before.display === 'Verified Windows', preserved_sibling: before.legal === 'Preserve this',
    pressed_once: pressed && before.clicks === 0 && after.clicks === 1 };
  return { caseId: 5, task: 'Windows 原生控件读回与单次触发', passed: Object.values(evidence).every(Boolean), status: 'evaluated', evidence };
}

app.whenReady().then(async () => {
  const results = [];
  let status = 'blocked';
  let reason;
  try {
    let selected = scenarios;
    if (process.env.PETPILOT_BENCH_FEEDBACK) {
      const feedback = JSON.parse(fs.readFileSync(process.env.PETPILOT_BENCH_FEEDBACK, 'utf8'));
      if (feedback.version !== 1 || !Array.isArray(feedback.cases)) throw new Error('invalid_feedback_report');
      selected = scenarios.filter((scenario) => feedback.cases.some((item) => item.family === 'desktop' &&
        (item.check === 'readback' ? scenario.caseId === 1 : true)));
    }
    if (!selected.length) return finish('passed', results);
    if (!['darwin', 'win32'].includes(platform)) throw new Error('benchmark_requires_macos_or_windows');
    if (macroOnly && platform !== 'darwin') throw new Error('benchmark_macro_fixture_requires_macos');
    const permission = await driver.checkPermissions();
    if (!permission.accessibility) throw new Error('benchmark_requires_accessibility_permission');
    if (platform === 'darwin') {
      const contents = path.join(dir, 'PilotFixture.app', 'Contents');
      const fixture = macroOnly ? path.join(contents, 'MacOS', 'PilotFixture') : path.join(dir, 'PilotFixture');
      if (macroOnly) {
        fs.mkdirSync(path.dirname(fixture), { recursive: true });
        fs.writeFileSync(path.join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${macroAppId}</string>
<key>CFBundleExecutable</key><string>PilotFixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`);
      }
      execFileSync('swiftc', [path.join(__dirname, 'native-desktop-fixture.swift'), '-o', fixture], { timeout: 30000 });
      child = spawn(fixture, macroOnly ? [stateFile, macroControl] : [stateFile], { stdio: 'ignore' });
    } else {
      child = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'native-desktop-fixture.ps1'), stateFile],
        { stdio: ['ignore', 'ignore', 'pipe'] });
    }
    let fixtureError = '';
    child.stderr?.on('data', (chunk) => { fixtureError = (fixtureError + chunk).slice(-2400); });
    let front;
    for (let attempt = 0; attempt < 30; attempt++) {
      front = await driver.observeDesktopContext();
      if (front.trusted && front.windowTitle === title && front.windowId && fs.existsSync(stateFile)) break;
      front = undefined;
      await wait(220);
    }
    if (!front) {
      if (platform === 'win32') {
        const raw = await driver.runNative(['observe-context']).then(JSON.parse).catch((error) => ({ error: error.message }));
        const interactive = execFileSync('powershell.exe', ['-NoProfile', '-Command',
          '@{session=(Get-Process -Id $PID).SessionId; interactive=[Environment]::UserInteractive} | ConvertTo-Json -Compress'],
        { encoding: 'utf8', timeout: 5000 });
        console.error(JSON.stringify({ fixtureStarted: fs.existsSync(stateFile), fixtureExit: child.exitCode,
          foregroundIdentified: Boolean(raw.windowId), driverError: raw.error, fixtureError: fixtureError.trim(), session: JSON.parse(interactive) }));
      }
      throw new Error('benchmark_native_fixture_not_in_foreground');
    }
    browser = new SemanticBrowserEngine();
    if (macroOnly) results.push(await runMacro(front));
    else if (process.env.PETPILOT_DESKTOP_GESTURES === '1') {
      try { results.push(await runGestures(front)); }
      catch (error) { results.push({ caseId: 3, task: '原生菜单悬停连点与滚动寻标', passed: false, status: 'failed', failure: error.message }); }
      if (platform === 'win32' && process.env.PETPILOT_DESKTOP_GESTURES_ONLY === '1') results.push(await runWindowsSemantic(front));
      results.push(await runBackgroundBrowser(front));
    }
    if (!macroOnly && process.env.PETPILOT_DESKTOP_GESTURES_ONLY !== '1') {
      const capture = driver.captureScreenClean;
      driver.captureScreenClean = async () => { throw new Error('The native semantic benchmark only observes the fixture tree.'); };
      try {
        for (const scenario of selected) results.push(await run(scenario, front));
      } finally { driver.captureScreenClean = capture; }
    }
    status = results.every((item) => item.passed) ? 'passed' : 'failed';
  } catch (error) { reason = error.message; }
  finally { child?.kill(); browser?.destroy(); driver.destroy(); }
  finish(status, results, reason);
});
