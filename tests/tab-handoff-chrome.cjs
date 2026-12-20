/** Runs the actual Manifest V3 extension in an isolated Chrome for Testing profile. */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createServer } = require('node:http');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { buildSync } = require('esbuild');

async function until(read, timeout = 10000, stage = 'Chrome fixture') {
  const stop = Date.now() + timeout;
  let lastError;
  do {
    try {
      const value = await read();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await wait(150);
  } while (Date.now() < stop);
  throw new Error(`${stage} did not become ready within ${timeout}ms`, { cause: lastError });
}

class DevTools {
  constructor(url) {
    this.sock = new WebSocket(url);
    this.waiting = new Map();
    this.serial = 0;
    this.sock.addEventListener('message', ({ data }) => {
      const response = JSON.parse(data);
      const callback = this.waiting.get(response.id);
      if (callback) {
        this.waiting.delete(response.id);
        callback(response);
      }
    });
  }
  async ready() { await until(() => this.sock.readyState === WebSocket.OPEN); }
  async call(method, params = {}, sessionId) {
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error(method + ' timed out')); }, 12000);
      this.waiting.set(id, (result) => {
        clearTimeout(timer);
        if (result.error) reject(new Error(result.error.message));
        else resolve(result.result);
      });
      this.sock.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  async eval(session, expression) {
    const result = await this.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, session);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  }
  async attach(targetId) {
    return (await this.call('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  }
}

async function run() {
  assert.ok(process.env.PETPILOT_TEST_CHROME, 'Set PETPILOT_TEST_CHROME to a Chrome for Testing executable');
  const root = path.resolve(__dirname, '..');
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'petpilot-chrome-fixture-'));
  const file = path.join(scratch, 'bridge.cjs');
  let browser;
  let devtools;
  let handoff;
  const server = createServer((req, res) => {
    const route = new URL(req.url, 'http://fixture').pathname;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (route === '/login') {
      return res.end('<input type="password" aria-label="Login"><button onclick="location.href=\'/north\'">Sign in</button>');
    }
    const account = route === '/south' ? 'south' : 'north';
    return res.end(`<h1>Workspace</h1><select aria-label="Account">
      <option value="north" ${account === 'north' ? 'selected' : ''}>Same account label</option>
      <option value="south" ${account === 'south' ? 'selected' : ''}>Same account label</option></select>
      <button id="send">Send one report</button><p id="status">Waiting</p>
      <button id="identity" aria-label="当前账号" value="private-id">North Office</button>
      <input id="draft" aria-label="Draft">
      <span data-recipient="original" aria-label="收件人">Recipient Green</span>
      <input aria-label="Account one-time code" autocomplete="one-time-code" value="private-code" hidden>
      <script>window.sends=0; document.querySelector('#send').onclick=()=>{window.sends++; document.querySelector('#status').textContent='Fixture receipt';};</script>`);
  });
  try {
    buildSync({ entryPoints: [path.join(root, 'src/main/drivers/tabHandoff.ts')],
      outfile: file, platform: 'node', bundle: true });
    const { TabHandoff } = require(file);
    const sessions = [];
    handoff = new TabHandoff(() => {
      const id = 'session-' + sessions.length;
      sessions.push(id);
      return id;
    });
    const code = await handoff.pair();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const extension = path.join(root, 'resources/tab-extension');
    browser = spawn(
      process.env.PETPILOT_TEST_CHROME,
      [
        '--headless=new',
        '--remote-debugging-port=0',
        '--no-first-run',
        '--no-default-browser-check',
        ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
        '--user-data-dir=' + scratch,
        '--disable-extensions-except=' + extension,
        '--load-extension=' + extension
      ],
      { stdio: 'ignore' }
    );
    const port = await until(async () => (await readFile(path.join(scratch, 'DevToolsActivePort'), 'utf8')).split('\n')[0], 25000);
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    devtools = new DevTools(version.webSocketDebuggerUrl);
    await devtools.ready();
    const targets = async () => (await devtools.call('Target.getTargets')).targetInfos;
    // On a cold Windows runner DevTools can open before the unpacked
    // extension registers. Only startup gets extra time, never a user action.
    const started = Date.now();
    const worker = await until(
      async () =>
        (await targets()).find(
          ({ url, type }) =>
            type === 'service_worker' && url.startsWith('chrome-extension://') && url.endsWith('/worker.js')
        ),
      45000,
      'PetPilot extension worker'
    );
    console.log(`PetPilot extension worker ready after ${Date.now() - started}ms`);
    const popupTarget = await devtools.call('Target.createTarget', { url: new URL('/popup.html', worker.url).href });
    const popup = await devtools.attach(popupTarget.targetId);
    await until(() => devtools.eval(popup, 'document.readyState === "complete"'));
    const open = async (route) => {
      const { targetId } = await devtools.call('Target.createTarget', { url: origin + route });
      const session = await devtools.attach(targetId);
      await until(() => devtools.eval(session, 'document.readyState === "complete" && location.href === ' + JSON.stringify(origin + route)));
      const tab = await devtools.eval(popup, `chrome.tabs.query({url: ${JSON.stringify(origin + route)}}).then(([t])=>t.id)`);
      await devtools.call('Target.activateTarget', { targetId });
      const grant = await devtools.eval(popup, `chrome.runtime.sendMessage(${JSON.stringify({ action: 'grant', tab, code })})`);
      assert.equal(grant?.ok, true, grant?.error);
      return { targetId, session, id: sessions.at(-1) };
    };
    const activate = async ({ targetId }) => { await devtools.call('Target.activateTarget', { targetId }); await wait(180); };
    const command = (grant, action, ref, proof) =>
      handoff.run(grant.id, { action, ref, proof }, AbortSignal.timeout(10000));
    const north = await open('/north');
    const south = await open('/south');
    await activate(north);
    const fresh = async (grant) => {
      const result = await command(grant, 'snapshot');
      assert.match(result.text, /@t2 button Send one report/);
      return (await command(grant, 'inspect', 't2')).proof;
    };
    const northProof = await fresh(north);
    assert.ok(northProof);
    assert.match((await command(north, 'inspect', 't2')).text, /north/);
    await activate(south);
    assert.equal((await command(north, 'click_ref', 't2', northProof)).blocked, true);
    await fresh(south);
    assert.match((await command(south, 'inspect', 't2')).text, /south/);
    assert.equal(await devtools.eval(south.session, 'window.sends'), 0);
    await activate(north);
    assert.equal((await command(north, 'click_ref', 't2', northProof)).blocked, true);
    const proof = await fresh(north);
    await devtools.eval(north.session, 'document.querySelector("select").value="south"');
    assert.equal((await command(north, 'click_ref', 't2', proof)).blocked, true);
    assert.equal(await devtools.eval(north.session, 'window.sends'), 0);
    const beforeSwitch = await fresh(north);
    await devtools.eval(north.session, 'document.querySelector("#identity").textContent="South Office"');
    const switched = await command(north, 'click_ref', 't2', beforeSwitch);
    assert.equal(switched.notExecuted, true, 'A fixed aria-label must not mask an account change');
    assert.equal(await devtools.eval(north.session, 'window.sends'), 0);
    await command(north, 'snapshot');
    await devtools.eval(north.session, 'document.querySelector("#identity").textContent="West Office"');
    const stale = await command(north, 'inspect', 't2');
    assert.equal(stale.notExecuted, true, 'A changed account requires a new observation before approval');
    assert.equal(stale.proof, undefined);
    await command(north, 'snapshot');
    const draft = await command(north, 'inspect', 't4');
    assert.match(draft.text, /West Office/);
    assert.match(draft.text, /Recipient Green/);
    assert.doesNotMatch(draft.text, /private-id|private-code/);
    assert.ok(draft.proof);
    assert.doesNotMatch(draft.proof, /West Office|Recipient Green|private-code/);
    await devtools.eval(
      north.session,
      'document.querySelector("[data-recipient]").dataset.recipient="different"'
    );
    const rejected = await handoff.run(
      north.id,
      { action: 'fill_ref', ref: 't4', proof: draft.proof, text: 'private draft' },
      AbortSignal.timeout(10000)
    );
    assert.equal(rejected.notExecuted, true);
    assert.equal(await devtools.eval(north.session, 'document.querySelector("#draft").value'), '');
    const beforeReplacement = await fresh(north);
    await devtools.eval(
      north.session,
      'const id = document.querySelector("#identity"); id.replaceWith(id.cloneNode(true))'
    );
    assert.equal((await command(north, 'click_ref', 't2', beforeReplacement)).notExecuted, true);
    assert.equal(await devtools.eval(north.session, 'window.sends'), 0);
    console.log('PASS identity changes before inspection and dispatch prevent both clicks and draft writes');
    const correct = await fresh(north);
    assert.equal((await command(north, 'click_ref', 't2', correct)).blocked, false);
    assert.equal(
      (await command(north, 'click_ref', 't2', correct)).notExecuted,
      true,
      'An approval may only be used once'
    );
    assert.match((await command(north, 'snapshot')).text, /Fixture receipt/);
    assert.equal(await devtools.eval(north.session, 'window.sends'), 1);
    console.log('PASS actual Chrome extension isolates same-site accounts, rejects tab switching and binds dispatch to fresh proof');

    const login = await open('/login');
    assert.equal((await command(login, 'snapshot')).login, true);
    await devtools.eval(login.session, 'document.querySelector("button").click()');
    await until(() => devtools.eval(login.session, 'document.readyState==="complete" && location.pathname==="/north"'));
    assert.match((await command(login, 'snapshot')).text, /Send one report/);
    console.log('PASS login handoff resumes with the original authorized tab');
  } finally {
    handoff?.close();
    server.close();
    devtools?.sock.close();
    if (browser?.exitCode === null) {
      const exited = new Promise((resolve) => browser.once('exit', resolve));
      browser.kill();
      await Promise.race([exited, wait(3000)]);
    }
    await rm(scratch, { recursive: true, force: true, maxRetries: 4 });
  }
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
