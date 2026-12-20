/** Runs the actual Manifest V3 extension in an isolated Chrome for Testing profile. */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createServer } = require('node:http');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { buildSync } = require('esbuild');

const receipt = 'Fixture receipt';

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
  async ready() {
    await until(() => this.sock.readyState === WebSocket.OPEN);
  }
  async call(method, params = {}, sessionId) {
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(method + ' timed out'));
      }, 12000);
      this.waiting.set(id, (result) => {
        clearTimeout(timer);
        if (result.error) reject(new Error(result.error.message));
        else resolve(result.result);
      });
      this.sock.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  async eval(session, expression) {
    const result = await this.call(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      session
    );
    if (result.exceptionDetails)
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  }
  async attach(targetId) {
    return (await this.call('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  }
}

// Count actual input and submit events in the page, including on replacement
// controls. The extension's response is deliberately not the test oracle.
const draftPage = `<!doctype html><html lang="zh"><body>
  <span data-account-id="north" aria-label="当前账号">North office</span>
  <form>
    <input id="project" aria-label="项目名称">
    <span style="display:inline-block;position:relative">
      <textarea id="note" aria-label="备注"></textarea>
      <span id="cover" hidden style="position:absolute;inset:0;background:white"></span>
    </span>
    <input id="card" aria-label="信用卡号" autocomplete="cc-number">
    <button>提交</button>
    <input id="department" aria-label="部门" value="保留部门">
  </form>
  <script>
    const owner = document.querySelector('[data-account-id]');
    const cover = document.querySelector('#cover');
    const note = () => document.querySelector('#note');
    const project = document.querySelector('#project');
    let mode;
    let writes;
    let submissions;
    window.prepare = (change) => {
      owner.dataset.accountId = 'north';
      cover.hidden = true;
      document.forms[0].reset();
      mode = change;
      writes = [];
      submissions = 0;
    };
    window.mutate = (change) => {
      if (change === 'replace') note().replaceWith(note().cloneNode(true));
      if (change === 'cover') cover.hidden = false;
      if (change === 'switch') owner.dataset.accountId = 'south';
      if (change === 'edit') note().value = 'edited by page';
      if (change === 'async') queueMicrotask(() => { note().value = 'edited by page'; });
    };
    document.addEventListener('input', (event) => {
      writes.push(event.target.id);
      if (event.target === project) window.mutate(mode);
      if (event.target === note() && mode === 'reset') project.value = '';
      if (event.target === note() && mode === 'clear') document.querySelector('#department').value = '';
    });
    document.addEventListener('submit', (event) => {
      event.preventDefault();
      submissions++;
    });
    window.observe = () => ({
      writes, submissions, values: [project.value, note().value, document.querySelector('#card').value]
    });
  </script></body></html>`;

async function checkDrafts(tab, command, devtools) {
  const page = (expression) => devtools.eval(tab.session, expression);
  const [project, note] = ['年终清单', '需要复核'];
  const fields = [
    { ref: 't1', text: project },
    { ref: 't2', text: note }
  ];
  const read = (fillId) => command(tab, { action: 'snapshot', fillId });
  const inspect = (targets = fields, fillId) =>
    command(tab, { action: 'inspect_fields', fields: targets, fillId });
  const fill = ({ proof, fillId }) => command(tab, { action: 'fill_fields', proof, fillId });
  const observe = async (writes, first = '', second = '') => {
    assert.deepEqual(await page('window.observe()'), {
      writes,
      submissions: 0,
      values: [first, second, '']
    });
  };
  const prepare = async (change = '') => {
    await page(`window.prepare(${JSON.stringify(change)})`);
    const snapshot = await read();
    assert.deepEqual(snapshot.fieldTargets.slice(0, 2), [
      { ref: 't1', label: '项目名称' },
      { ref: 't2', label: '备注' }
    ]);
    assert.match(snapshot.text, /@t1 input 项目名称/);
    assert.match(snapshot.text, /@t2 textarea 备注/);
    const approval = await inspect();
    assert.ok(approval.proof && approval.fillId, approval.text);
    assert.notEqual(approval.proof, approval.fillId);
    assert.deepEqual(approval.labels, ['项目名称', '备注']);
    assert.match(approval.text, /North office/);
    return approval;
  };

  await page('window.prepare()');
  assert.match((await read()).text, /@t3 input 信用卡号/);
  for (const field of [fields[0], { ref: 't3', text: 'dummy' }]) {
    const rejected = await inspect([fields[0], field]);
    assert.equal(rejected.proof, undefined);
    assert.equal(rejected.notExecuted, true, 'Duplicate or sensitive target');
    await observe([]);
  }
  for (const change of ['replace', 'cover', 'switch', 'edit']) {
    const approval = await prepare();
    await page(`window.mutate(${JSON.stringify(change)})`);
    assert.equal((await fill(approval)).notExecuted, true, 'Changed before dispatch: ' + change);
    await observe([], '', change === 'edit' ? 'edited by page' : '');
  }
  console.log('PASS changed accounts, covered or replaced fields and edited values block the entire draft');

  for (const change of ['replace', 'switch', 'edit', 'async']) {
    const approval = await prepare(change);
    const partial = await fill(approval);
    assert.notEqual(partial.notExecuted, true, 'The first input already fired: ' + change);
    await observe(['project'], project, ['edit', 'async'].includes(change) ? 'edited by page' : '');
  }
  console.log('PASS changes triggered by the first input prevent any write to the second field');
  const cleared = await prepare('clear');
  assert.equal((await fill(cleared)).blocked, true);
  assert.equal(await page("document.querySelector('#department').value"), '');
  await observe(['project', 'note'], project, note);
  assert.equal((await read(cleared.fillId)).fillId, undefined);
  const guard = await command(tab, { action: 'inspect', ref: 't4', receipt, fillId: cleared.fillId });
  assert.equal(guard.notExecuted, true);
  console.log('PASS a cleared unapproved field invalidates the whole batch and blocks submission');

  const normal = await prepare();
  const saved = await fill(normal);
  assert.equal(saved.blocked, false, saved.text);
  assert.equal((await fill(normal)).notExecuted, true, 'Single-use draft approval');
  assert.equal((await read(normal.proof)).fillId, undefined);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await read(normal.fillId);
    assert.equal(result.fillId, normal.fillId);
    assert.deepEqual(result.fieldChecks, [true, true]);
    assert.doesNotMatch(result.text, /年终清单|需要复核/);
  }
  await observe(['project', 'note'], project, note);
  await page("window.mutate('switch')");
  assert.equal((await read(normal.fillId)).fillId, undefined, 'A different account cannot verify the draft');
  console.log('PASS one approval fills two fields once, and readback stays bound to the original account');

  const reset = await prepare('reset');
  await fill(reset);
  await observe(['project', 'note'], '', note);
  const incomplete = await read(reset.fillId);
  assert.equal(incomplete.fillId, reset.fillId);
  assert.deepEqual(incomplete.fieldChecks, [false, true]);
  const repair = await inspect([fields[0]], reset.fillId);
  assert.ok(repair.proof && repair.fillId, repair.text);
  assert.notEqual(repair.proof, reset.proof);
  assert.equal((await fill(repair)).blocked, false);
  const repaired = await read(repair.fillId);
  assert.equal(repaired.fillId, repair.fillId);
  assert.deepEqual(repaired.fieldChecks, [true, true]);
  await observe(['project', 'note', 'project'], project, note);
  console.log('PASS a later reset is detected, and repairing just the missing field never submits');
  const submission = { ref: 't4', fillId: repair.fillId, receipt };
  const preview = await command(tab, { ...submission, action: 'inspect' });
  assert.equal(preview.fillId, repair.fillId);
  assert.equal(preview.effect, 'submit');
  await page("window.mutate('edit')");
  const changed = await command(tab, {
    ...submission,
    action: 'click_ref',
    proof: preview.proof,
    receiptId: preview.receiptId
  });
  assert.equal(changed.notExecuted, true);
  await observe(['project', 'note', 'project'], project, 'edited by page');
  assert.equal((await command(tab, { ...submission, action: 'inspect' })).notExecuted, true);
  console.log('PASS a draft changed before or during submit approval cannot be submitted');

  const beforeCorrection = await prepare();
  await fill(beforeCorrection);
  await read(beforeCorrection.fillId);
  const corrected = await inspect([{ ref: 't1', text: '已更正' }], beforeCorrection.fillId);
  assert.ok(corrected.fillId && corrected.proof, corrected.text);
  assert.notEqual(corrected.fillId, beforeCorrection.fillId);
  assert.equal((await fill(corrected)).blocked, false);
  assert.equal((await read(beforeCorrection.fillId)).fillId, undefined);
  assert.deepEqual((await read(corrected.fillId)).fieldChecks, [true, true]);
  await observe(['project', 'note', 'project'], '已更正', note);
  console.log('PASS a fresh correction invalidates the old batch without rewriting the unchanged note');
}

async function run() {
  assert.ok(process.env.PETPILOT_TEST_CHROME, 'Set PETPILOT_TEST_CHROME to a Chrome for Testing executable');
  const root = path.resolve(__dirname, '..');
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'petpilot-chrome-fixture-'));
  const file = path.join(scratch, 'bridge.cjs');
  let browser;
  let devtools;
  let handoff;
  const receiptVisits = [];
  const server = createServer((req, res) => {
    const route = new URL(req.url, 'http://fixture').pathname;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (route === '/draft') return res.end(draftPage);
    if (route === '/login') {
      return res.end(
        '<input type="password" aria-label="Login"><button onclick="location.href=\'/north\'">Sign in</button>'
      );
    }
    const navigation = /^\/(outgoing|issued)\/(same|changed)$/.exec(route);
    if (navigation) {
      const [, page, scenario] = navigation;
      const issued = page === 'issued';
      const account = issued && scenario === 'changed' ? 'south' : 'north';
      if (issued) receiptVisits.push(route);
      // Keep the account caption identical across both documents. Only the ID can disambiguate it.
      return res.end(`<!doctype html>
        <span aria-label="Current account" data-account-id="${account}">Office</span>
        ${issued ? `<p role="status">${receipt}</p>` : `<a href="/issued/${scenario}">Open confirmation</a>`}`);
    }
    const account = route === '/south' ? 'south' : 'north';
    return res.end(`<!doctype html><h1>Workspace</h1><form>
      <select aria-label="Account" name="account">
      <option value="north" ${account === 'north' ? 'selected' : ''}>Same account label</option>
      <option value="south" ${account === 'south' ? 'selected' : ''}>Same account label</option></select>
      <button id="send">Send one report</button>
      <button type="button" id="identity" aria-label="当前账号" value="private-id">North Office</button>
      <input id="draft" name="draft" aria-label="Draft">
      <span data-recipient="original" aria-label="收件人">Recipient Green</span>
      </form>
      <p id="status" role="status">Waiting</p>
      <input aria-label="Account one-time code" autocomplete="one-time-code" value="private-code" hidden>
      <input id="filter" aria-label="Filter">
      <button type="button" style="display:block" id="history">History</button>
      <script>
        window.events = { clicks: 0, writes: 0, submissions: [] };
        // Observe the page's events, even when a control is replaced in place.
        document.addEventListener('click', event => {
          if (event.target.id === 'send') window.events.clicks++;
        });
        document.addEventListener('input', event => {
          if (event.target.id === 'draft') window.events.writes++;
        });
        document.addEventListener('submit', event => {
          event.preventDefault();
          window.events.submissions.push(Object.fromEntries(new FormData(event.target)));
          // Matching text in page chrome or controls arrives before the real response.
          const message = ${JSON.stringify(receipt)};
          document.title = message;
          document.querySelector('#filter').value = message;
          document.querySelector('#history').textContent = message;
          window.finish = () => { document.querySelector('#status').textContent = message; };
        });
      </script>`);
  });
  try {
    buildSync({
      entryPoints: [path.join(root, 'src/main/drivers/tabHandoff.ts')],
      outfile: file,
      platform: 'node',
      bundle: true
    });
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
    const port = await until(
      async () => (await readFile(path.join(scratch, 'DevToolsActivePort'), 'utf8')).split('\n')[0],
      25000
    );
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
    const popupTarget = await devtools.call('Target.createTarget', {
      url: new URL('/popup.html', worker.url).href
    });
    const popup = await devtools.attach(popupTarget.targetId);
    await until(() => devtools.eval(popup, 'document.readyState === "complete"'));
    const open = async (route) => {
      const { targetId } = await devtools.call('Target.createTarget', { url: origin + route });
      const session = await devtools.attach(targetId);
      await until(() =>
        devtools.eval(
          session,
          'document.readyState === "complete" && location.href === ' + JSON.stringify(origin + route)
        )
      );
      const tab = await devtools.eval(
        popup,
        `chrome.tabs.query({url: ${JSON.stringify(origin + route)}}).then(([t])=>t.id)`
      );
      await devtools.call('Target.activateTarget', { targetId });
      const grant = await devtools.eval(
        popup,
        `chrome.runtime.sendMessage(${JSON.stringify({ action: 'grant', tab, code })})`
      );
      assert.equal(grant?.ok, true, grant?.error);
      return { targetId, session, id: sessions.at(-1) };
    };
    const activate = async ({ targetId }) => {
      await devtools.call('Target.activateTarget', { targetId });
      await wait(180);
    };
    const command = (grant, request) => handoff.run(grant.id, request, AbortSignal.timeout(10000));
    const snapshot = (grant) => command(grant, { action: 'snapshot' });
    const inspectSend = (grant) => command(grant, { action: 'inspect', ref: 't2', receipt });
    const fresh = async (grant) => {
      const result = await snapshot(grant);
      assert.match(result.text, /@t2 button Send one report/);
      const approval = await inspectSend(grant);
      assert.ok(approval.proof, approval.text);
      assert.match(approval.receiptId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
      assert.notEqual(approval.proof, approval.receiptId);
      return approval;
    };
    const click = (grant, { proof, receiptId }, expected = receipt) =>
      command(grant, { action: 'click_ref', ref: 't2', proof, receipt: expected, receiptId });
    const review = (grant, { receiptId }) => command(grant, { action: 'snapshot', receipt, receiptId });
    const north = await open('/north');
    const south = await open('/south');
    const onNorth = (expression) => devtools.eval(north.session, expression);
    const editPage = (edit, value) => onNorth(`(${edit})(${JSON.stringify(value)})`);
    const none = { clicks: 0, writes: 0, submissions: [] };
    await activate(north);
    const northProof = await fresh(north);
    assert.match(northProof.text, /north/);
    await activate(south);
    assert.equal((await click(north, northProof)).notExecuted, true);
    const southProof = await fresh(south);
    assert.match(southProof.text, /south/);
    assert.notEqual(northProof.receiptId, southProof.receiptId);
    assert.deepEqual(await devtools.eval(south.session, 'window.events'), none);
    await activate(north);
    assert.equal((await click(north, northProof)).notExecuted, true);
    const proof = await fresh(north);
    await onNorth('document.querySelector("select").value="south"');
    assert.equal((await click(north, proof)).notExecuted, true);
    await onNorth('document.querySelector("select").value="north"');
    const beforeSwitch = await fresh(north);
    await onNorth('document.querySelector("#identity").textContent="South Office"');
    const switched = await click(north, beforeSwitch);
    assert.equal(switched.notExecuted, true, 'A fixed aria-label must not mask an account change');
    await snapshot(north);
    await onNorth('document.querySelector("#identity").textContent="West Office"');
    const stale = await inspectSend(north);
    assert.equal(stale.notExecuted, true, 'A changed account requires a new observation before approval');
    assert.equal(stale.proof, undefined);
    await snapshot(north);
    const inspectDraft = () =>
      command(north, { action: 'inspect_fields', fields: [{ ref: 't4', text: 'private draft' }] });
    const fill = ({ proof, fillId }) => command(north, { action: 'fill_fields', proof, fillId });
    const draft = await inspectDraft();
    assert.match(draft.text, /West Office/);
    assert.match(draft.text, /Recipient Green/);
    assert.doesNotMatch(draft.text, /private-id|private-code/);
    assert.ok(draft.proof);
    assert.doesNotMatch(draft.proof, /West Office|Recipient Green|private-code/);
    await onNorth('document.querySelector("[data-recipient]").dataset.recipient="different"');
    assert.equal((await fill(draft)).notExecuted, true);
    assert.equal(await onNorth('document.querySelector("#draft").value'), '');
    for (const id of ['identity', 'send']) {
      const beforeReplacement = await fresh(north);
      await editPage((key) => {
        const node = document.getElementById(key);
        node.replaceWith(node.cloneNode(true));
      }, id);
      assert.equal((await click(north, beforeReplacement)).notExecuted, true, 'Replaced ' + id);
    }
    assert.deepEqual(await onNorth('window.events'), none);
    console.log('PASS identity changes before inspection and dispatch prevent both clicks and draft writes');

    await snapshot(north);
    const approvedDraft = await inspectDraft();
    assert.ok(approvedDraft.proof);
    assert.equal((await fill(approvedDraft)).blocked, false);
    assert.equal((await fill(approvedDraft)).notExecuted, true, 'A fill proof may only be used once');
    assert.equal(await onNorth('document.querySelector("#draft").value'), 'private draft');

    const changed = await fresh(north);
    await onNorth('document.querySelector("#draft").value="edited while waiting"');
    assert.equal((await click(north, changed)).notExecuted, true, 'The approved form payload changed');
    await onNorth('document.querySelector("#draft").value="private draft"');
    const obstructed = await fresh(north);
    await editPage(() => {
      const overlay = document.createElement('div');
      overlay.id = 'overlay';
      overlay.style.cssText = 'position:fixed;inset:0;background:white;z-index:100';
      document.body.append(overlay);
    });
    assert.equal((await click(north, obstructed)).notExecuted, true, 'The target is covered');
    await onNorth('document.querySelector("#overlay").remove()');

    // This line is below the snapshot excerpt. Inspect must check the whole page.
    await editPage((text) => {
      const old = document.createElement('div');
      old.id = 'old';
      old.innerText = 'x'.repeat(4400) + '\n' + text;
      document.body.append(old);
    }, receipt);
    assert.ok(await onNorth('document.body.innerText.indexOf("Fixture receipt") > 4200'));
    assert.doesNotMatch((await snapshot(north)).text, /Fixture receipt/);
    const old = await inspectSend(north);
    assert.equal(old.notExecuted, true, 'An earlier receipt beyond the excerpt must prevent approval');
    assert.equal(old.proof, undefined);
    await onNorth('document.querySelector("#old").remove()');

    const early = await fresh(north);
    await editPage((text) => {
      const early = document.createElement('p');
      early.id = 'early';
      early.textContent = text;
      document.body.append(early);
    }, receipt);
    assert.equal((await click(north, early)).notExecuted, true, 'The receipt appeared before dispatch');
    assert.equal((await review(north, early)).receiptId, undefined, 'Page text alone cannot prove a click');
    await onNorth('document.querySelector("#early").remove()');
    const mixed = await fresh(north);
    assert.equal((await click(north, { ...mixed, receiptId: southProof.receiptId })).notExecuted, true);
    const redirected = await fresh(north);
    assert.equal((await click(north, redirected, 'Different receipt')).notExecuted, true);
    assert.deepEqual(await onNorth('window.events'), { ...none, writes: 1 });
    console.log('PASS changed drafts, covered targets and pre-existing receipts block dispatch');

    const correct = await fresh(north);
    assert.equal((await click(north, correct)).blocked, false);
    assert.equal((await click(north, correct)).notExecuted, true, 'An approval may only be used once');
    const waiting = await review(north, correct);
    assert.match(waiting.text, /Fixture receipt/);
    assert.equal(waiting.receiptId, undefined, 'A title, input value or button is not a receipt');
    await onNorth('window.finish()');
    assert.equal(
      (await review(north, southProof)).receiptId,
      undefined,
      'A different action cannot claim this receipt'
    );
    for (let read = 1; read <= 2; read++) {
      const result = await review(north, correct);
      assert.equal(result.blocked, false, result.text);
      assert.equal(result.receiptId, correct.receiptId, 'Original receipt read ' + read);
    }
    await onNorth('document.querySelector("select").value="south"');
    assert.equal(
      (await review(north, correct)).receiptId,
      undefined,
      'An account switch must invalidate the receipt'
    );
    assert.deepEqual(await onNorth('window.events'), {
      clicks: 1,
      writes: 1,
      submissions: [{ account: 'north', draft: 'private draft' }]
    });
    console.log(
      'PASS actual Chrome extension isolates same-site accounts, rejects tab switching and binds dispatch to fresh proof'
    );
    console.log(
      'PASS the original action recovers its receipt twice with one write, one click and one submission'
    );

    const login = await open('/login');
    assert.equal((await snapshot(login)).login, true);
    await devtools.eval(login.session, 'document.querySelector("button").click()');
    await until(() =>
      devtools.eval(login.session, 'document.readyState==="complete" && location.pathname==="/north"')
    );
    assert.match((await snapshot(login)).text, /Send one report/);
    console.log('PASS login handoff resumes with the original authorized tab');

    for (const scenario of ['same', 'changed']) {
      const tab = await open('/outgoing/' + scenario);
      const destination = origin + '/issued/' + scenario;
      const identity = () =>
        devtools.eval(tab.session, 'document.querySelector("[data-account-id]").dataset.accountId');
      assert.equal(await identity(), 'north');
      assert.equal(await devtools.eval(tab.session, 'document.querySelector("a").href'), destination);
      assert.match((await snapshot(tab)).text, /@t1 a Open confirmation/);
      const approval = await command(tab, { action: 'inspect', ref: 't1', receipt });
      assert.ok(approval.proof && approval.receiptId, approval.text);
      const sent = await command(tab, {
        action: 'click_ref',
        ref: 't1',
        receipt,
        receiptId: approval.receiptId,
        proof: approval.proof
      });
      assert.equal(sent.blocked, false, sent.text);
      await until(() =>
        devtools.eval(
          tab.session,
          'document.readyState === "complete" && location.href === ' + JSON.stringify(destination)
        )
      );
      assert.equal(await identity(), scenario === 'same' ? 'north' : 'south');
      const result = await review(tab, approval);
      assert.equal(result.blocked, false, result.text);
      assert.match(result.text, /Fixture receipt/);
      assert.equal(result.receiptId, scenario === 'same' ? approval.receiptId : undefined);
    }
    assert.deepEqual(receiptVisits, ['/issued/same', '/issued/changed']);
    console.log(
      'PASS same-origin navigation binds the visible receipt to the approved destination and account'
    );
    await checkDrafts(await open('/draft'), command, devtools);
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

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
