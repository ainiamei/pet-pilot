const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const { app } = require('electron');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-native-bench-'));
const model = process.env.PETPILOT_BENCH_MODEL || 'qwen3:8b';
const report = process.env.PETPILOT_DESKTOP_REPORT;
const bundle = path.join(dir, 'bundle.cjs');
const stateFile = path.join(dir, 'state.json');
const title = 'Pilot desktop fixture';
const platform = process.platform;
app.setPath('userData', dir);
app.on('window-all-closed', () => {});
process.once('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
buildSync({ stdin: { resolveDir: root, loader: 'ts', contents: [
  "export { AgentOrchestrator } from './src/main/agent/orchestrator'",
  "export { OSDriver } from './src/main/drivers/osDriver'",
  "export { SemanticBrowserEngine } from './src/main/drivers/browserEngine'",
  "export { executeBuiltinTool } from './src/main/agent/tools/builtinTools'",
  "export { SoMAnnotator } from './src/main/drivers/somAnnotator'"
].join(';') }, bundle: true, platform: 'node', external: ['electron', 'typescript'], outfile: bundle, logLevel: 'silent' });
process.env.NODE_PATH = path.resolve(root, 'node_modules');
require('node:module').Module._initPaths();
const { AgentOrchestrator, OSDriver, SemanticBrowserEngine, executeBuiltinTool, SoMAnnotator } = require(bundle);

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
        if (!['inspect_tree', 'open_or_focus_app', 'set_element_value', 'press_element'].includes(args.action) ||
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
  if (!menu || !row) throw new Error('benchmark_gesture_controls_not_found');
  const context = { osDriver: driver, visualState: {}, somAnnotator: new SoMAnnotator(),
    aiConfig: config, modelRouter: { isModelLikelyMultimodal: () => true }, signal: AbortSignal.timeout(20000),
    onScreenAction() {}, getPetWindow: () => null, getWorkbenchWindow: () => null };
  const tool = (action, args = {}) => executeBuiltinTool('visual_screen_fallback', { action, ...args }, context);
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
  const opened = await tool('hover_and_click', { observationId: initial.data.observationId, displayIndex,
    hoverX: menu.x, hoverY: menu.y, subTarget: 'Choose hover child' });
  const fresh = await tool('screenshot', { displayIndex });
  const scrolled = await tool('scroll_until_visible', { observationId: fresh.data.observationId, displayIndex,
    x: row.x, y: row.y, direction: 'down', targetText: 'Find row twenty' });
  const evidence = { clicked_menu_once: JSON.parse(fs.readFileSync(stateFile, 'utf8')).menuClicks === 1,
    target_found: Boolean(scrolled.data.found), reached_within_limit: scrolled.data.count >= 4 && scrolled.data.count <= 8 };
  return { caseId: 3, task: '原生菜单悬停连点与滚动寻标', passed: Object.values(evidence).every(Boolean), evidence,
    status: 'evaluated', toolResults: [opened.text.split('\n')[0], scrolled.text.split('\n')[0]],
    observations: observed.filter((row) => !row[0] || !row[1] || !row[2] || row[3]) };
  } finally { driver.observeDesktopContext = observe; }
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
    const permission = await driver.checkPermissions();
    if (!permission.accessibility) throw new Error('benchmark_requires_accessibility_permission');
    if (platform === 'darwin') {
      const fixture = path.join(dir, 'PilotFixture');
      execFileSync('swiftc', [path.join(__dirname, 'native-desktop-fixture.swift'), '-o', fixture], { timeout: 30000 });
      child = spawn(fixture, [stateFile], { stdio: 'ignore' });
    } else {
      child = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'native-desktop-fixture.ps1'), stateFile], { stdio: 'ignore' });
    }
    let front;
    for (let attempt = 0; attempt < 30; attempt++) {
      front = await driver.observeDesktopContext();
      if (front.trusted && front.windowTitle === title && front.windowId && fs.existsSync(stateFile)) break;
      front = undefined;
      await wait(220);
    }
    if (!front) throw new Error('benchmark_native_fixture_not_in_foreground');
    browser = new SemanticBrowserEngine();
    if (process.env.PETPILOT_DESKTOP_GESTURES === '1') results.push(await runGestures(front));
    if (process.env.PETPILOT_DESKTOP_GESTURES_ONLY !== '1') {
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
