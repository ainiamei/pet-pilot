const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('node:http');
const { execFileSync } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const { app, BrowserWindow } = require('electron');
const { buildSync } = require('esbuild');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-personal-test-'));
const bundle = path.join(scratch, 'main.cjs');
buildSync({ stdin: { resolveDir: path.resolve(__dirname, '..'), loader: 'ts', contents: [
  "export { RemoteGateway } from './src/main/remote/remoteGateway'",
  "export { connectRemoteTransport } from './src/main/remote/transports'",
  "export { SemanticBrowserEngine } from './src/main/drivers/browserEngine'",
  "export { runDeepResearch } from './src/main/research/deepResearch'",
  "export { canonicalResearchUrl, isPublicResearchAddress } from './src/main/research/publicWeb'",
  "export { queryCodeSymbols } from './src/main/agent/codeSymbols'",
  "export { DurableTasks } from './src/main/agent/durableTasks'",
  "export { AppStore } from './src/main/store/appStore'",
  "export { AppUpdaterManager } from './src/main/updater/autoUpdater'",
  "export { PersonalEvents } from './src/main/connectors/personalEvents'",
  "export { recordRegression } from './src/main/agent/regressionFeedback'",
  "export { isMorningBriefDue, formatMorningBrief } from './src/main/connectors/personalAgenda'"
].join(';') }, outfile: bundle, platform: 'node', bundle: true, external: ['electron', 'typescript', '@larksuiteoapi/node-sdk', '@wecom/aibot-node-sdk'], logLevel: 'silent' });
// The compiler needs its library files next to the installation.
process.env.NODE_PATH = path.resolve(__dirname, '../node_modules');
require('node:module').Module._initPaths();
const { RemoteGateway, connectRemoteTransport, SemanticBrowserEngine, runDeepResearch, queryCodeSymbols,
  canonicalResearchUrl, isPublicResearchAddress, isMorningBriefDue, formatMorningBrief, DurableTasks, PersonalEvents, recordRegression,
  AppStore, AppUpdaterManager } = require(bundle);
app.setPath('userData', path.join(scratch, 'electron'));
app.setPath('downloads', path.join(scratch, 'downloads'));
app.on('window-all-closed', () => {});
process.once('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));

async function until(predicate, message) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await wait(20);
  }
  assert.fail(message);
}

async function testRemote() {
  const workspace = fs.mkdtempSync(path.join(scratch, 'remote-'));
  const good = path.join(workspace, 'slides.pptx');
  const old = path.join(workspace, 'old.pdf');
  const outside = path.join(scratch, 'not-for-mobile.pdf');
  const link = path.join(workspace, 'linked.pdf');
  fs.writeFileSync(old, 'stale');
  fs.utimesSync(old, new Date(2000, 0, 1), new Date(2000, 0, 1));
  fs.writeFileSync(outside, 'private');
  fs.symlinkSync(outside, link);
  const resolutions = [];
  const notices = [];
  const attachments = [];
  let pending;
  let unblock;
  let approval;
  let runs = 0;
  let gateway;
  const transport = {
    async sendText(recipient, text) { notices.push([recipient, text]); },
    async sendFile(recipient, title, data) { attachments.push([recipient, title, data.toString()]); },
    async sendApproval(recipient, item, yes, no) { approval = { recipient, item, yes, no }; },
    stop() {}
  };
  gateway = new RemoteGateway({
    available: () => true,
    stillPending: (id) => pending === id,
    resolve: (id, approved) => {
      pending = undefined;
      resolutions.push([id, approved]);
      unblock();
    },
    run: async (job, attach) => {
      runs++;
      assert.equal(job.research, true);
      assert.equal(job.text, 'fixture data');
      attach('origin-session');
      pending = 'approve-origin';
      const decision = new Promise((resolve) => { unblock = resolve; });
      gateway.approval({ id: 'unrelated', sessionId: 'other-session', title: 'other' });
      assert.equal(approval, undefined);
      gateway.approval({ id: pending, sessionId: 'origin-session', title: 'fixture action', detail: 'same owner' });
      await decision;
      fs.writeFileSync(good, 'office fixture');
      return { id: 'origin-session', workspaceDir: workspace,
        messages: [{ role: 'assistant', runStatus: 'completed', content: 'Fixture complete.', artifacts: [good, old, outside, link] }] };
    }
  });
  const telegram = { settings: { provider: 'telegram', operator: '123', recipient: '123', brief: true }, transport };
  const feishu = { settings: { provider: 'feishu', operator: '456', recipient: '789', brief: false }, transport };
  gateway.attach(telegram);
  gateway.attach(feishu);
  const input = { id: 'one', operator: '123', recipient: '123', direct: true, at: Date.now(), text: '/research fixture data' };
  assert.equal(gateway.receive(telegram, { ...input, operator: 'hijack' }), '无权处理。');
  assert.equal(gateway.receive(telegram, { ...input, direct: false }), '无权处理。');
  assert.equal(gateway.receive(telegram, { ...input, at: Date.now() - 360000 }), '消息已过期。');
  assert.equal(gateway.receive(telegram, input), '已接收。');
  assert.equal(gateway.receive(telegram, input), '已接收。');
  await until(() => approval, 'Approval card was not emitted');
  const owner = { provider: 'telegram', operator: '123', recipient: '123' };
  await gateway.runPersisted(owner, 'research-session', Date.now(), async () => ({
    id: 'research-session', workspaceDir: workspace,
    messages: [{ role: 'assistant', runStatus: 'completed', content: 'Independent research complete.' }]
  }), true);
  assert.ok(notices.some(([recipient, text]) => recipient === '123' && text.includes('Independent research complete.')));
  assert.equal(pending, 'approve-origin');
  assert.equal(gateway.receive(feishu, { ...input, operator: '456', recipient: '789', decision: approval.yes }), '审批已处理或过期。');
  assert.equal(gateway.receive(telegram, { ...input, decision: approval.yes }), '已批准。');
  assert.equal(gateway.receive(telegram, { ...input, decision: approval.no }), '审批已处理或过期。');
  await until(() => attachments.length === 1, 'Verified artifact was not sent');
  await gateway.sendMorningBrief('private daily brief');
  await wait(30);
  assert.equal(runs, 1);
  assert.deepEqual(resolutions, [['approve-origin', true]]);
  assert.deepEqual(attachments, [['123', 'slides.pptx', 'office fixture']]);
  assert.deepEqual(notices.filter((entry) => entry[1] === 'private daily brief'), [['123', 'private daily brief']]);
  gateway.stop();
}

async function testTelegramTransport() {
  const realFetch = global.fetch;
  const captured = [];
  let poll = false;
  const received = [];
  global.fetch = async (url, init) => {
    const method = new URL(url).pathname.split('/').at(-1);
    if (method === 'getUpdates' && poll) return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    });
    captured.push([method, typeof init.body === 'string' ? JSON.parse(init.body) : init.body]);
    const message = { from: { id: 100 }, chat: { id: 100, type: 'private' },
      date: Math.floor(Date.now() / 1000), text: 'fixture task' };
    const result = method === 'getUpdates' ? [{ update_id: 100, message },
      { update_id: 101, callback_query: { id: 'callback', from: { id: 100 }, message, data: 'yes:fixture' } }] : true;
    if (method === 'getUpdates') poll = true;
    return new Response(JSON.stringify({ ok: true, result }));
  };
  const transport = connectRemoteTransport({ provider: 'telegram' }, '123:local-fixture', (event) => {
    received.push(event);
    return 'fixture received';
  }, () => {});
  try {
    await until(() => received.length === 2, 'Telegram envelope was not decoded');
    await transport.sendApproval('100', { title: 'fixture action', detail: 'fixture context' }, 'yes:one', 'no:one');
    await transport.sendFile('100', 'fixture.pdf', Buffer.from('test'));
    assert.equal(received[0].text, 'fixture task');
    assert.equal(received[1].decision, 'yes:fixture');
    assert.equal(captured.find(([name]) => name === 'answerCallbackQuery')[1].callback_query_id, 'callback');
    assert.equal(captured.find(([name]) => name === 'sendMessage')[1].reply_markup.inline_keyboard[0][0].callback_data, 'yes:one');
    assert.equal(captured.find(([name]) => name === 'sendDocument')[1].get('document').name, 'fixture.pdf');
  } finally { transport.stop(); global.fetch = realFetch; }
}

async function testProfiles() {
  const cookieByRoute = {};
  const server = createServer((request, response) => {
    cookieByRoute[request.url] = request.headers.cookie || '';
    if (request.url.startsWith('/set/')) {
      const profile = request.url.split('/').at(-1);
      response.setHeader('Set-Cookie', 'identity=' + profile + '; Path=/');
      response.end(`<title>${profile}</title><button onclick="window.open('/popup/${profile}')">Popup</button><script>localStorage.setItem("profile", "${profile}")</script>`);
    } else response.end('<title>identity check</title>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = new SemanticBrowserEngine();
  const profiles = ['personal', 'work', 'test'];
  try {
    const tabs = await Promise.all(profiles.map((profile) => browser.newTab(origin + '/set/' + profile, profile)));
    for (const [index, profile] of profiles.entries()) {
      const window = BrowserWindow.getAllWindows().find((entry) => entry.webContents.getURL() === origin + '/set/' + profile);
      assert.equal(await window.webContents.executeJavaScript('localStorage.getItem("profile")'), profile);
      const entries = await window.webContents.session.cookies.get({ url: origin, name: 'identity' });
      assert.deepEqual(entries.map((cookie) => cookie.value), [profile]);
      browser.switchTab(tabs[index]);
      assert.equal(browser.getState().profile, profile);
      const popup = browser.snapshot();
      await popup;
    }
    await browser.switchProfile('work');
    const release = browser.leaseProfile('work');
    try { await assert.rejects(browser.switchProfile('personal'), /尚未完成/); } finally { release(); }
    const snapshot = await browser.snapshot();
    const ref = snapshot.elementsText.match(/\[@(b\d+)\][^\n]*Popup/)?.[1];
    assert.ok(ref);
    await browser.clickRef(ref);
    await until(() => cookieByRoute['/popup/work'], 'Work popup did not load');
    assert.equal(cookieByRoute['/popup/work'], 'identity=work');
    assert.equal(browser.getState().tabs.find((tab) => tab.openerId === tabs[1]).profile, 'work');
  } finally {
    browser.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function testResearch() {
  assert.equal(canonicalResearchUrl('https://a.example/page?utm_source=x&x=1#intro'), 'https://a.example/page?x=1');
  assert.equal(canonicalResearchUrl('http://a.example:9876/x'), undefined);
  assert.equal(isPublicResearchAddress('127.0.0.1'), false);
  assert.equal(isPublicResearchAddress('::ffff:192.168.0.12'), false);
  assert.equal(isPublicResearchAddress('8.8.8.8'), true);
  const claims = ['North reported 14 cases in 2024.', 'South reported 31 cases in 2024.'];
  let active = 0;
  let parallel = 0;
  const files = [];
  const report = await runDeepResearch('Compare fixture counts', scratch, {
    signal: new AbortController().signal,
    progress: (text) => files.push(text),
    ask: async (_sys, raw) => {
      if (raw === 'Compare fixture counts') return JSON.stringify({ queries: ['first', 'second', 'third'] });
      const input = JSON.parse(raw);
      if (input.text) {
        const hit = claims.find((item) => input.text.includes(item));
        return JSON.stringify({ quotes: hit ? [hit, 'Invented excerpt that is absent from the source.'] : [] });
      }
      assert.equal(input.evidence.length, 2);
      return JSON.stringify({ title: 'Fixture research report',
        findings: [{ text: 'Counts differed by region.', evidence: [1, 2] }, { text: 'Unverified conclusion', evidence: [99] },
          { text: 'Claim with fabricated number 999', evidence: [1] }],
        charts: [{ title: 'Reported cases', unit: 'cases', points: [
          { label: 'North', value: 14, evidence: 1 }, { label: 'South', value: 31, evidence: 2 },
          { label: 'Invented', value: 250, evidence: 2 }
        ] }] });
    },
    search: async (query) => {
      active++;
      parallel = Math.max(parallel, active);
      await wait(25);
      active--;
      const id = ['first', 'second', 'third'].indexOf(query);
      return Promise.resolve([0, 1, 2, 3, 4].map((n) => `https://host${id + n * 4}.example/result?utm_source=fixture`));
    },
    read: async (url) => {
      const index = Number(new URL(url).hostname.match(/host(\d+)/)[1]);
      if (index === 2) return { url, title: 'Syndicated', text: claims[0] + ' ' + 'Long fixture report from the northern agency. '.repeat(5) };
      const text = index === 0 ? claims[0] + ' ' + 'Long fixture report from the northern agency. '.repeat(5) :
        index === 1 ? claims[1] + ' ' + 'Comparable report from a southern agency. '.repeat(5) :
          `Additional source document ${index} with distinct text.`;
      return { url, title: 'Source ' + index, text };
    }
  });
  assert.ok(parallel >= 2);
  assert.equal(report.sources, 14);
  assert.equal(report.charts, 1);
  assert.match(report.markdown, /host0\.example/);
  assert.doesNotMatch(report.markdown, /Unverified conclusion|Invented|250|999/);
  assert.match(report.markdown, /\| North \| 14 cases/);
  assert.match(files.at(-1), /复核/);
  const pdf = report.artifacts.find((file) => file.endsWith('.pdf'));
  assert.equal(fs.readFileSync(pdf).subarray(0, 5).toString(), '%PDF-');
  const result = execFileSync('pdftotext', [pdf, '-'], { encoding: 'utf8' });
  assert.match(result, /Reported cases/);
  assert.match(result, /14 cases/);
}

function testSymbols() {
  const root = fs.mkdtempSync(path.join(scratch, 'symbols-'));
  fs.writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true }, include: ['*.ts'] }));
  fs.writeFileSync(path.join(root, 'model.ts'), 'export interface Item { id: number }\nexport function build(): Item { return { id: 1 }; }\n');
  fs.writeFileSync(path.join(root, 'consumer.ts'), "import { build } from './model';\nexport function consume() { return build(); }\n");
  fs.writeFileSync(path.join(root, 'unrelated.ts'), 'export function build() { return 10; }\n');
  const at = queryCodeSymbols(root, { action: 'symbols', file: 'model.ts' }).items.find((item) => item.name === 'build');
  assert.ok(at);
  assert.ok(queryCodeSymbols(root, { ...at, action: 'references' }).references.some((item) => item.file === 'consumer.ts'));
  assert.ok(!queryCodeSymbols(root, { ...at, action: 'rename' }).locations.some((item) => item.file === 'unrelated.ts'));
  assert.ok(queryCodeSymbols(root, { ...at, action: 'calls' }).incoming.some((item) => item.from.name === 'consume'));
  const definition = queryCodeSymbols(root, { action: 'definition', file: 'consumer.ts', line: 2, column: 36 });
  assert.ok(definition.definitions.some((item) => item.file === 'model.ts'));
}

function testMorning() {
  const cfg = { enabled: true, time: '08:30', calendar: true };
  assert.equal(isMorningBriefDue(cfg, new Date(2026, 11, 2, 8, 29)), undefined);
  assert.equal(isMorningBriefDue(cfg, new Date(2026, 11, 2, 8, 30)), '2026-12-02');
  assert.equal(isMorningBriefDue({ ...cfg, lastDate: '2026-12-02' }, new Date(2026, 11, 2, 12)), undefined);
  const text = formatMorningBrief({ events: [], reminders: [{ title: 'fixture reminder', list: 'Fixture' }],
    notes: [{ title: 'fixture note', folder: 'Fixture' }], errors: ['permission fixture'] });
  assert.match(text, /今天没有日历事件/);
  assert.match(text, /fixture reminder/);
  assert.match(text, /fixture note/);
  assert.match(text, /permission fixture/);
}

function testAppearance() {
  const file = path.join(app.getPath('userData'), 'petpilot-data', 'settings.json');
  assert.equal(new AppStore().getSettings().workbenchTheme, 'light');
  for (const [settings, expected] of [[{}, 'light'], [{ workbenchTheme: 'unknown' }, 'light'], [{ workbenchTheme: 'dark' }, 'dark']]) {
    fs.writeFileSync(file, JSON.stringify(settings));
    assert.equal(new AppStore().getSettings().workbenchTheme, expected);
  }
  fs.rmSync(file);
}

async function testUpdater() {
  const manifests = {
    '/older': { version: '1.9.9' },
    '/same': { version: '1.10.0+fixture' },
    '/newer': { tag_name: 'v1.11.0', html_url: 'https://example.test/release' },
    '/beta': { version: '2.0.0-beta.2' },
    '/invalid': { version: 'latest' }
  };
  const server = createServer(async (request, response) => {
    if (request.url === '/slow') await wait(80);
    response.end(JSON.stringify(manifests[request.url] || manifests['/newer']));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const updater = new AppUpdaterManager('1.10.0');
  const input = (route) => updater.checkForUpdates(origin + route);
  try {
    assert.match((await updater.checkForUpdates()).statusMessage, /尚未配置/);
    assert.match((await input('/older')).statusMessage, /高于更新源/);
    assert.equal((await input('/same')).updateAvailable, false);
    assert.equal((await input('/newer')).downloadUrl, 'https://example.test/release');
    assert.equal((await input('/beta')).updateAvailable, false);
    const invalid = await input('/invalid');
    assert.match(invalid.statusMessage, /版本格式无效/);
    assert.equal(invalid.downloadUrl, undefined);
    const slow = input('/slow');
    await input('/same');
    assert.equal((await slow).latestVersion, '1.10.0');
  } finally { await new Promise((resolve) => server.close(resolve)); }
}

async function testTaskSessionRetention() {
  let store = new AppStore();
  const file = path.join(scratch, 'retention-queue.json');
  const workspaceDir = path.join(scratch, 'isolated-task');
  fs.mkdirSync(workspaceDir);
  const pendingSession = store.createSession('待执行任务', workspaceDir);
  let executions = 0;
  const dependencies = {
    available: () => true,
    session: (id) => store.getSession(id),
    changed() {}, stop() {},
    execute: async (job) => {
      executions++;
      const session = store.getSession(job.sessionId);
      assert.equal(session.workspaceDir, workspaceDir);
      session.messages.push({ role: 'assistant', executionId: job.id, runStatus: 'completed' });
      return session;
    }
  };
  let queue = new DurableTasks(file, dependencies);
  store.preserveTaskSessions((id) => queue.ownsSession(id));
  const enqueue = (id) => queue.enqueue({ sessionId: id, source: 'chat', prompt: 'fixture', label: 'fixture', mode: 'background', workspaceDir });
  const task = enqueue(pendingSession.id);
  for (let index = 0; index < 46; index++) store.createSession('普通会话 ' + index);
  store = new AppStore();
  queue = new DurableTasks(file, dependencies);
  store.preserveTaskSessions((id) => queue.ownsSession(id));
  assert.equal(store.getSession(pendingSession.id).workspaceDir, workspaceDir);
  const changed = enqueue(store.createSession('changed', scratch).id);
  const missing = enqueue('missing');
  const status = (job) => queue.list().find((item) => item.id === job.id);
  queue.drain();
  await until(() => status(task).status === 'completed', 'Retained task did not run after restart');
  queue.drain();
  assert.match(status(changed).detail, /任务目录已变更/);
  queue.drain();
  assert.match(status(missing).detail, /原会话已丢失/);
  assert.equal(executions, 1);
}

async function testDurableTasks() {
  const file = path.join(scratch, 'durable-queue.json');
  const sessions = new Map();
  let released;
  let calls = 0;
  const deps = { available: () => true, session: (id) => sessions.get(id), changed() {}, stop() {}, execute: async (job) => {
    calls++;
    const session = sessions.get(job.sessionId);
    if (!job.resume) await new Promise((resolve) => { released = resolve; });
    session.messages.push({ id: 'after', role: 'assistant', executionId: job.id, runStatus: 'completed' });
    return session;
  } };
  const first = new DurableTasks(file, deps);
  const job = first.enqueue({ sessionId: 'one', source: 'remote', label: 'fixture', prompt: 'fixture', mode: 'safe_code', key: 'event-one' });
  assert.equal(first.enqueue({ ...job }).id, job.id);
  const reply = { id: 'before', role: 'assistant', executionId: job.id, runStatus: 'running' };
  sessions.set('one', { messages: [reply], checkpoint: { assistantMessageId: reply.id, actionAttempted: true } });
  first.drain();
  await until(() => released, 'Queue did not dispatch');
  assert.equal(JSON.parse(fs.readFileSync(file))[0].status, 'running');
  const recovered = new DurableTasks(file, deps);
  recovered.drain();
  assert.equal(recovered.list()[0].status, 'waiting');
  assert.equal(calls, 1);
  assert.equal(recovered.resume('one', 'invalid'), false);
  assert.equal(recovered.resume('one', 'before'), true);
  recovered.drain();
  await until(() => recovered.list()[0].status === 'completed', 'Checkpoint did not resume');
  assert.equal(calls, 2);
  assert.equal(new DurableTasks(file, deps).list()[0].status, 'completed');
  released();
}

async function testTaskLanes() {
  const queueFile = path.join(scratch, 'parallel-queue.json');
  const sessions = new Map();
  const running = new Map();
  const queue = new DurableTasks(queueFile, {
    available: () => true,
    session: (id) => sessions.get(id),
    changed() {},
    execute: async (job) => {
      const session = sessions.get(job.sessionId);
      const runStatus = await new Promise((resolve) => running.set(job.id, resolve));
      session.messages.push({ id: job.id, role: 'assistant', executionId: job.id, runStatus });
      return session;
    },
    stop: (job) => running.get(job.id)('stopped')
  });
  const add = (sessionId, mode) => {
    sessions.set(sessionId, { messages: [] });
    return queue.enqueue({ sessionId, source: 'chat', label: mode, prompt: 'fixture', mode });
  };
  const desktop = add('desktop', 'computer_use');
  const waitingDesktop = add('desktop-next', 'auto');
  const background = add('office', 'background');
  const research = add('research', 'deep_research');
  const state = (job) => queue.list().find(({ id }) => id === job.id).status;
  queue.drain();
  await until(() => running.has(desktop.id) && running.has(background.id), 'Expected two distinct workers');
  assert.equal(state(waitingDesktop), 'queued');
  assert.equal(state(research), 'queued');
  queue.cancel(background.id);
  await until(() => state(background) === 'cancelled', 'Background cancel did not target its worker');
  await wait(0);
  queue.drain();
  await until(() => running.has(research.id), 'Research did not start while desktop was waiting');
  running.get(research.id)('completed');
  await until(() => state(research) === 'completed', 'Research did not finish');
  assert.equal(state(desktop), 'running');
  assert.equal(state(waitingDesktop), 'queued');
  running.get(desktop.id)('completed');
  await until(() => state(desktop) === 'completed', 'Desktop fixture did not finish');
}

async function testEventsAndFeedback() {
  const folder = fs.mkdtempSync(path.join(scratch, 'watch-'));
  const file = path.join(scratch, 'personal-versions.json');
  const rules = ['folder', 'mail', 'calendar'].map((source) => ({ id: source, source, name: source,
    target: source === 'folder' ? fs.realpathSync(folder) : 'selected-read-only-tool', enabled: true, includeDetails: false, prompt: 'summarize' }));
  let emails = [{ id: 'mail-1', subject: 'private-old' }];
  let events = [{ id: 'event-1', title: 'private-meeting', start: '2026-12-02', end: '2026-12-03', calendar: 'fixture' }];
  const dispatched = [];
  const deps = { rules: () => rules, agenda: async () => ({ events }), mail: async () => ({ messages: emails }),
    enqueue: (rule, key, context) => dispatched.push({ family: rule.source, key, context }) };
  fs.writeFileSync(path.join(folder, 'example.txt'), 'private text');
  await new PersonalEvents(file, deps).scan();
  assert.equal(dispatched.length, 0);
  fs.writeFileSync(path.join(folder, 'example.txt'), 'changed private text');
  emails = [...emails, { id: 'mail-2', subject: 'private-new' }];
  events = [{ ...events[0], end: '2026-12-04' }];
  const watcher = new PersonalEvents(file, deps);
  await watcher.scan();
  await watcher.scan();
  assert.deepEqual(dispatched.map((entry) => entry.family).sort(), ['calendar', 'folder', 'mail']);
  assert.ok(!JSON.stringify(dispatched).includes('private'));
  assert.ok(!fs.readFileSync(file, 'utf8').includes('mail-2'));
  const sample = recordRegression({ wrongAction: true, runStatus: 'failed', content: 'private prompt', toolCalls: [
    { name: 'browser_control', args: { action: 'fill_ref', label: 'private field', pressEnter: true }, result: 'private response' }
  ] });
  assert.deepEqual(sample.browserCases, [4]);
  assert.ok(!JSON.stringify(sample).includes('private'));
}

app.whenReady().then(async () => {
  try {
    for (const [name, run] of Object.entries({ remote: testRemote, telegram: testTelegramTransport, profiles: testProfiles,
      research: testResearch, symbols: testSymbols, morning: testMorning, appearance: testAppearance, updater: testUpdater,
      durableTasks: testDurableTasks, taskLanes: testTaskLanes, taskSessionRetention: testTaskSessionRetention,
      eventsAndFeedback: testEventsAndFeedback })) {
      await run();
      console.log('PASS ' + name);
    }
    app.exit(0);
  } catch (error) { console.error(error); app.exit(1); }
});
