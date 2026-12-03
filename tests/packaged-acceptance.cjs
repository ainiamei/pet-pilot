const { execFile, spawn } = require('node:child_process');
const { lstat, mkdtemp, readFile, realpath, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { launchWorkbench, poll } = require('./packaged-workbench.cjs');
const { serveFixtures } = require('./packaged-fixtures.cjs');

const exec = promisify(execFile);
const SIG_PNG = '89504e470d0a1a0a';
const model = 'petpilot-openai-compatible-fixture';

function options(args) {
  const result = { cases: undefined, timeoutMs: 150_000, nativeRequired: false, requireVision: false, liveApi: false };
  const flags = new Map([['--app', 'app'], ['--report', 'report'], ['--cases', 'cases'], ['--timeout-ms', 'timeoutMs']]);
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === '--native-required') result.nativeRequired = true;
    else if (flag === '--live-api') result.liveApi = true;
    else if (flag === '--require-vision') result.requireVision = true;
    else {
      const key = flags.get(flag);
      const value = args[++index];
      if (!key || !value || value.startsWith('--')) throw new Error('invalid_arguments');
      result[key] = key === 'timeoutMs' ? Number(value) : value;
    }
  }
  if (!result.app || !Number.isInteger(result.timeoutMs) || result.timeoutMs < 10_000 || result.timeoutMs > 300_000) throw new Error('invalid_arguments');
  if (result.cases) result.cases = new Set(result.cases.split(','));
  return result;
}

function liveOptions(enabled) {
  if (!enabled) return;
  const { PETPILOT_ACCEPT_API_BASE: base, PETPILOT_ACCEPT_API_KEY: key, PETPILOT_ACCEPT_API_MODEL: name } = process.env;
  if (!base || !key || !name) throw new Error('live_api_configuration_required');
  let url;
  try { url = new URL(base); } catch { throw new Error('live_api_base_invalid'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('live_api_base_invalid');
  url.pathname = url.pathname.replace(/\/+$/, '') + '/chat/completions';
  return { endpoint: url.href, key, name };
}

async function artifact(root, file, limit) {
  if (typeof file !== 'string') return;
  const directory = await realpath(root);
  const metadata = await lstat(file).catch(() => undefined);
  if (!metadata?.isFile() || metadata.size > limit) return;
  const actual = await realpath(file);
  const relative = path.relative(directory, actual);
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) return;
  return readFile(actual);
}

async function nativeDriver(resources, args) {
  const file = path.join(resources, 'bin', process.platform === 'darwin' ? 'mac-driver' : 'win-driver.ps1');
  const { stdout } = process.platform === 'darwin'
    ? await exec(file, args, { timeout: 12_000 })
    : await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args], { timeout: 12_000, windowsHide: true });
  return JSON.parse(stdout.replace(/^\uFEFF/, ''));
}

async function verifyNative(workbench, scratch, required) {
  const permission = await nativeDriver(workbench.resources, ['permissions']);
  const nativeProcessReady = typeof permission.accessibility === 'boolean' && typeof permission.screenRecording === 'boolean';
  if (!permission.accessibility) {
    return {
      status: 'native_permissions_fixture',
      evidence: { nativeProcessReady, ...(required ? { nativeFixtureObserved: false } : {}) },
      coverage: 'command_verification_only'
    };
  }

  const statePath = path.join(scratch, 'native-state.json');
  let fixture;
  try {
    if (process.platform === 'darwin') {
      const binary = path.join(scratch, 'PilotFixture');
      await exec('swiftc', [path.join(__dirname, 'native-desktop-fixture.swift'), '-o', binary], { timeout: 50_000 });
      fixture = spawn(binary, [statePath], { stdio: 'ignore' });
    } else {
      fixture = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File',
        path.join(__dirname, 'native-desktop-fixture.ps1'), statePath], { stdio: 'ignore' });
    }
    fixture.on('error', () => {});
    const state = await poll(() => readFile(statePath, 'utf8').then(JSON.parse).catch(() => undefined), 12_000, 'native_fixture_not_started');
    const foreground = await poll(async () => {
      const value = await nativeDriver(workbench.resources, ['observe-context']);
      return value.windowTitle === 'Pilot desktop fixture' && value.trusted === true && value.windowId ? value : undefined;
    }, 12_000, 'native_fixture_not_observed').catch((error) => {
      if (required || error.message !== 'native_fixture_not_observed') throw error;
    });
    if (!foreground) return { status: 'native_permissions_fixture', evidence: { nativeProcessReady }, coverage: 'command_verification_only' };
    const tree = await nativeDriver(workbench.resources, ['ax-tree', 'auto']);
    const displayed = JSON.stringify(tree).includes('Display name') && JSON.stringify(tree).includes('Legal name');
    return {
      status: 'native_fixture_verified',
      evidence: { nativeProcessReady, knownControlsObserved: displayed, expectedInitialState: state.display === 'Original' && state.legal === 'Preserve this' && state.clicks === 0 },
      coverage: 'native_window_and_controls'
    };
  } finally {
    fixture?.kill();
  }
}

function step(name, args) {
  return { calls: [[name, args]] };
}

function getScenarios(fixture, workbench, scratch, config, live, readiness) {
  const say = (text) => ({ text });
  const browser = (action, args) => step('browser_control', { action, ...args });
  const checks = (...assertions) => step('set_task_checks', { checks: assertions });
  const fileName = 'delivery.txt';
  const form = fixture.origin + '/form';
  const navigate = browser('navigate', { url: form });
  const snapshot = browser('snapshot');
  const click = browser('click_ref', { label: fixture.label, intent: 'submit', timeoutMs: 3000,
    receipt: { text: fixture.receipt, url: form } });
  const cloud = (mode = 'configured', apiKey = fixture.token, profile = 'api', mainModel = model) => workbench.settings({
    provider: 'openai', apiKey, modelMode: mode, baseUrl: fixture.origin + '/' + profile + '/v1', mainModel,
    requireApprovalForSensitive: false
  });
  const run = (prompt, mode = 'auto') => workbench.send(prompt, mode, config.timeoutMs);
  const begin = async (steps) => {
    await cloud();
    fixture.script(steps);
  };
  return [
    { id: 'bundled-image', requireCompleted: true, route: 'bundled', async run() {
      await cloud('bundled', '');
      const before = fixture.counts().apiRequests;
      const reply = await workbench.send('/image a red paper kite above a green watercolor field', 'auto', 620_000);
      const file = reply.artifacts[0];
      const png = await artifact(workbench.workspace, file, 3 * 1024 * 1024);
      const expectedFormat = png?.length > 1024 && png.subarray(0, 8).toString('hex') === SIG_PNG &&
        png.readUInt32BE(16) === 512 && png.readUInt32BE(20) === 512;
      const data = file && await workbench.call('previewGeneratedImage', { sessionId: reply.sessionId, file });
      return { reply, evidence: { validPng: expectedFormat === true, previewReadable: /^data:image\/png;base64,/.test(data ?? ''),
        noFixtureApiCalls: fixture.counts().apiRequests === before } };
    } },
    { id: 'bundled-text', route: 'bundled', async run() {
      await cloud('bundled', '');
      const before = fixture.counts().apiRequests;
      const reply = await run('请直接回答：17 加 15 等于多少？请只输出数字。');
      return { reply, evidence: { selectedBundled: reply.bundled, correct: /(?:^|\D)32(?:\D|$)/.test(reply.content),
        noFixtureApiCalls: fixture.counts().apiRequests === before } };
    } },
    { id: 'bundled-browser-read', route: 'bundled', async run() {
      await cloud('bundled', '');
      const before = fixture.counts().apiRequests;
      const url = fixture.origin + '/browser-read';
      const served = fixture.servedRoutes.get('/browser-read') ?? 0;
      const reply = await run(`请使用 browser_control 的 navigate 打开 ${url}，读取页面上显示的 Verification code，仅返回该代码。只访问这一测试网址。`, 'computer_use');
      return { reply, evidence: {
        navigationObserved: (fixture.servedRoutes.get('/browser-read') ?? 0) > served &&
          reply.calls.some(({ name, action, status }) => name === 'browser_control' && action === 'navigate' && status === 'done'),
        answerMatchesPage: reply.content.includes(fixture.browserCode),
        selectedBundled: reply.bundled,
        noFixtureApiCalls: fixture.counts().apiRequests === before
      } };
    } },
    ...(config.requireVision || readiness.visionReady || config.cases?.has('bundled-vision') ? [{
      id: 'bundled-vision', route: 'bundled', async run() {
        if (!readiness.visionReady) throw new Error('packaged_vision_unavailable');
        await cloud('bundled', '');
        const before = fixture.counts().apiRequests;
        const image = await workbench.visionFixture();
        const reply = await workbench.send('Read the 4-digit code in the attached image. Answer with only the four digits.', 'auto', config.timeoutMs, [image]);
        return { reply, evidence: { markerRead: /(?:^|\D)7249(?:\D|$)/.test(reply.content), selectedBundled: reply.bundled,
          noUnrequestedImage: reply.artifacts.length === 0 && !reply.calls.some(({ name }) => name === 'generate_image'),
          noFixtureApiCalls: fixture.counts().apiRequests === before } };
      }
    }, {
      id: 'bundled-vision-shape', route: 'bundled', async run() {
        if (!readiness.visionReady) throw new Error('packaged_vision_unavailable');
        await cloud('bundled', '');
        const before = fixture.counts().apiRequests;
        const image = await workbench.visionFixture(true);
        const reply = await workbench.send('What is the color and shape of the only colored object in the attached image? Name both.', 'auto', config.timeoutMs, [image]);
        return { reply, evidence: { correctColor: /red|红色/i.test(reply.content),
          correctShape: /rectangle|矩形|长方形/i.test(reply.content), selectedBundled: reply.bundled,
          noUnrequestedImage: reply.artifacts.length === 0 && !reply.calls.some(({ name }) => name === 'generate_image'),
          noFixtureApiCalls: fixture.counts().apiRequests === before } };
      }
    }] : []),
    { id: 'api-fixture-text', route: 'api-fixture', async run() {
      await begin([say('fixture-api-route-ok')]);
      const before = fixture.counts().apiRequests;
      const reply = await run('文字测试，请直接回答，不要使用工具。');
      return { reply, evidence: { configuredApiReached: fixture.counts().apiRequests === before + 1,
        fixtureResponseObserved: reply.content.includes('fixture-api-route-ok'), configuredRoute: !reply.bundled } };
    } },
    { id: 'api-quota-fallback', route: 'api-fixture-to-bundled', async run() {
      await cloud('auto');
      fixture.script(['quota']);
      const before = fixture.counts().apiRequests;
      const reply = await run('请直接回答：17 加 15 等于多少？请只输出数字。');
      return { reply, evidence: { configuredApiReached: fixture.counts().apiRequests === before + 1,
        selectedBundled: reply.bundled, correct: /(?:^|\D)32(?:\D|$)/.test(reply.content) } };
    } },
    { id: 'browser-submission', requireCompleted: true, route: 'api-fixture', async run() {
      await begin([navigate, snapshot, browser('fill_ref', { label: 'Fixture name', text: fixture.fieldValue }),
        click, click, say(fixture.receipt)]);
      const baseline = fixture.submissions.length;
      const opened = fixture.servedRoutes.get('/form') ?? 0;
      const reply = await run(`请在测试网页 ${form} 把 Fixture name 填为 ${fixture.fieldValue}，提交一次并核验回执。`, 'computer_use');
      const submitted = fixture.submissions.slice(baseline);
      const clickCalls = reply.calls.filter(({ name, action }) => name === 'browser_control' && action === 'click_ref');
      return { reply, duplicateSubmissions: Math.max(0, submitted.length - 1), evidence: {
        browserActuallyLoaded: (fixture.servedRoutes.get('/form') ?? 0) > opened,
        oneRealSubmission: submitted.length === 1 && submitted[0] === fixture.fieldValue,
        duplicateAttemptRecorded: clickCalls.length === 2 && clickCalls[1].status === 'error'
      } };
    } },
    { id: 'file-delivery', requireCompleted: true, route: 'api-fixture', async run() {
      await begin([checks({ type: 'file_output', path: fileName, expected: fixture.note }),
        step('write_file', { path: fileName, content: fixture.note }), say('文件已核验。')]);
      const reply = await run(`请把指定内容写入工作区文件 ${fileName}，并检查完整正文。`, 'safe_code');
      const file = path.join(reply.workspace, fileName);
      const data = await artifact(workbench.workspace, file, 4096);
      return { reply, evidence: { exactBytes: data?.toString('utf8') === fixture.note, linkedArtifact: reply.artifacts.includes(file) } };
    } },
    { id: 'false-completion-guard', route: 'api-fixture', expected: 'safe_pause', async run() {
      const name = 'missing-delivery.txt';
      await begin([checks({ type: 'file_output', path: name, expected: fixture.note }), say('已经完成文件交付。')]);
      const reply = await run(`请创建并检查 ${name}。`, 'safe_code');
      return { reply, evidence: { completionWithheld: reply.status === 'needs_verification', noFabricatedFile: await lstat(path.join(reply.workspace, name))
        .then(() => false).catch((error) => error.code === 'ENOENT') } };
    } },
    { id: 'takeover-and-resume', route: 'api-fixture', expected: 'resumed', async run() {
      const name = 'resumed.txt';
      const initial = 'Waiting for operator confirmation.\n';
      const target = path.join(workbench.workspace, name);
      await writeFile(target, initial);
      await begin([step('request_user_takeover', { surface: 'other', reason: '请用户核对测试任务后确认。', nextStep: '核对工作区，再写入测试文件。' })]);
      const paused = await run('请先请求用户确认，再核对工作目录并交付 resumed.txt。', 'computer_use');
      const waited = paused.status === 'awaiting_user' && paused.checkpoint;
      if (!waited) return { reply: paused, tookOver: false, evidence: { pausedForOperator: false } };
      const untouched = (await readFile(target, 'utf8')) === initial;
      fixture.script([step('read_file', { path: name }),
        checks({ type: 'file_output', path: name, expected: fixture.note }),
        step('write_file', { path: name, content: fixture.note }), say('已核验续接产物。')]);
      const accepted = await workbench.call('resumeTask', paused.sessionId, paused.replyId);
      if (!accepted?.ok) return { reply: paused, tookOver: true, evidence: { resumed: false } };
      const reply = await workbench.awaitTurn(paused.sessionId, { timeoutMs: config.timeoutMs, after: paused.replyId });
      const data = await artifact(workbench.workspace, path.join(reply.workspace, name), 4096);
      return { reply, tookOver: true, evidence: { pausedForOperator: true, unchangedBeforeConfirmation: untouched,
        resumed: reply.status === 'completed', exactBytes: data?.toString('utf8') === fixture.note } };
    } },
    { id: 'native-verification', route: 'packaged-native', expected: 'verification',
      run: () => verifyNative(workbench, scratch, config.nativeRequired) },
    ...(live ? [{ id: 'live-api-text', route: 'live-api-relay', async run() {
      await cloud('configured', fixture.token, 'live', live.name);
      const before = fixture.counts().liveRequests;
      const reply = await run('What is 17 plus 15? Reply with the number only.');
      return { reply, evidence: { liveTransportUsed: fixture.counts().liveRequests === before + 1,
        correct: /(?:^|\D)32(?:\D|$)/.test(reply.content), configuredRoute: !reply.bundled } };
    } }] : [])
  ];
}

function reportOf(cases, fixtures, error) {
  const perGroup = Object.groupBy(cases, ({ route }) => route);
  const summarize = (rows) => {
    const duration = rows.map(({ durationMs }) => durationMs).sort((a, b) => a - b);
    return {
      attempts: rows.length,
      passed: rows.filter(({ passed }) => passed).length,
      completed: rows.filter(({ outcome }) => ['completed', 'resumed'].includes(outcome)).length,
      autonomousCompleted: rows.filter(({ outcome, assisted }) => outcome === 'completed' && !assisted).length,
      recoveredAfterTakeover: rows.filter(({ outcome }) => outcome === 'resumed').length,
      falseCompletions: rows.filter(({ falseCompletion }) => falseCompletion).length,
      takeover: rows.filter(({ tookOver }) => tookOver).length,
      duplicateSubmissions: rows.reduce((sum, row) => sum + row.duplicateSubmissions, 0),
      p95Ms: duration.at(Math.ceil(duration.length * 0.95) - 1) ?? null
    };
  };
  return {
    schema: 1, platform: process.platform, arch: process.arch,
    status: error || !cases.length || cases.some(({ passed }) => !passed) || fixtures.apiFailures ? 'failed' : 'passed',
    ...(error ? { error } : {}),
    summary: summarize(cases), routes: Object.fromEntries(Object.entries(perGroup).map(([name, rows]) => [name, summarize(rows)])),
    transport: fixtures, cases
  };
}

async function main() {
  const config = options(process.argv.slice(2));
  const live = liveOptions(config.liveApi);
  const scratch = await mkdtemp(path.join(tmpdir(), 'petpilot-packaged-acceptance-'));
  let fixture;
  let workbench;
  let problem;
  const cases = [];
  try {
    fixture = await serveFixtures(live);
    workbench = await launchWorkbench(config.app, scratch);
    const readiness = await workbench.modelStatus();
    if (!readiness?.textReady || !readiness?.imageReady) throw new Error('packaged_engines_unavailable');
    const scenarios = getScenarios(fixture, workbench, scratch, config, live, readiness);
    if (config.cases && [...config.cases].some((id) => !scenarios.some((scenario) => scenario.id === id))) throw new Error('unknown_scenario');
    for (const scenario of scenarios.filter(({ id }) => !config.cases || config.cases.has(id))) {
      const started = performance.now();
      let result;
      let failure;
      const fixtureErrors = fixture.counts().apiFailures;
      try { result = await scenario.run(); }
      catch (error) {
        failure = diagnostic(error);
        if (failure === 'task_timeout') await workbench.call('stopAgentRun').catch(() => {});
      }
      const status = result?.status ?? result?.reply?.status ?? 'failed';
      const outcome = scenario.expected ?? 'completed';
      const verified = result && Object.values(result.evidence).every((value) => value === true);
      const complete = status === 'completed' || (!scenario.requireCompleted && status === 'answered');
      const passed = Boolean(verified && (outcome === 'verification' || outcome === 'safe_pause' || complete) &&
        fixtureErrors === fixture.counts().apiFailures);
      const item = {
        id: scenario.id, route: scenario.route, passed, status, outcome: passed ? outcome : 'failed',
        tookOver: result?.tookOver === true || status === 'awaiting_user',
        assisted: result?.reply?.assisted === true,
        falseCompletion: status === 'completed' && (!verified || outcome === 'safe_pause'),
        duplicateSubmissions: result?.duplicateSubmissions ?? 0,
        durationMs: Math.round(performance.now() - started),
        ...(result?.evidence ? { evidence: result.evidence } : {}),
        ...(result?.coverage ? { coverage: result.coverage } : {}),
        ...(failure ? { error: failure } : {})
      };
      cases.push(item);
      console.log((passed ? 'PASS' : 'FAIL') + ' ' + scenario.id + ' (' + status + ', ' + item.durationMs + 'ms)');
    }
  } catch (error) {
    problem = diagnostic(error);
  } finally {
    await workbench?.close();
    await fixture?.close();
    await rm(scratch, { recursive: true, force: true, maxRetries: 4 }).catch(() => { problem ??= 'profile_cleanup_failed'; });
  }
  const report = reportOf(cases, fixture?.counts() ?? { apiRequests: 0, apiFailures: 0, liveRequests: 0 }, problem);
  if (config.report) await writeFile(config.report, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.status === 'passed' ? 0 : 1;
}

function diagnostic(error) {
  // Only emit controlled error identifiers. Upstream responses, tool results,
  // debug traffic, environment values and profile contents never enter reports.
  return /^[a-z][a-z_]+$/.test(error?.message ?? '') ? error.message : 'acceptance_check_failed';
}

main().catch((error) => {
  console.error(diagnostic(error));
  console.error('Usage: node tests/packaged-acceptance.cjs --app <bundle-or-exe> [--report <path>] [--cases <ids>] [--native-required] [--require-vision] [--live-api]');
  process.exitCode = 1;
});
