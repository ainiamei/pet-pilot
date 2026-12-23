/** Runs the actual Manifest V3 extension in an isolated Chrome for Testing profile. */
const assert = require('node:assert/strict');
const checkScrollingTable = require('./scroll-table-chrome.cjs');
const { spawn } = require('node:child_process');
const { createServer } = require('node:http');
const { mkdtemp, readdir, readFile, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { buildSync } = require('esbuild');

const receipt = 'Fixture receipt';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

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

const mixedPage = `<!doctype html><html lang="zh"><body>
  <form>
    <input id="project" aria-label="项目名称">
    <label>区域<select id="region">
      <option value="private-option-west">西南</option>
      <option value="private-option-east">华东</option>
      <option hidden value="private-option-hidden">已下线区域</option>
      <optgroup disabled label="暂不可用"><option value="private-option-unavailable">停用区域</option></optgroup>
    </select></label>
    <label><input id="digest" type="checkbox">每日简报</label>
    <select id="account" aria-label="当前账号">
      <option value="private-option-north">北区工作号</option>
      <option value="private-option-south">南区工作号</option>
    </select>
    <button>提交</button>
  </form>
  <p id="mixed-receipt"></p>
  <script>
    const region = document.querySelector('#region');
    const digest = document.querySelector('#digest');
    const events = { input: [], change: [], submits: 0 };
    for (const type of ['input', 'change']) {
      document.addEventListener(type, event => events[type].push(event.target.id));
    }
    document.addEventListener('submit', event => {
      event.preventDefault();
      events.submits++;
      document.querySelector('#mixed-receipt').textContent = '已收到测试表单';
    });
    window.observe = () => ({
      ...events, project: document.querySelector('#project').value,
      region: region.value, checked: digest.checked, account: document.querySelector('#account').value
    });
  </script></body></html>`;

async function checkMixedForm(tab, command, devtools, { TabReceiptReview, handoffFieldInstruction }) {
  const page = (expression) => devtools.eval(tab.session, expression);
  const run = async (action, args = {}) => {
    const reply = await command(tab, { action, ...args });
    assert.doesNotMatch(JSON.stringify(reply), /private-option-/, 'Only visible option labels leave Chrome');
    return reply;
  };
  const read = (fillId) => run('snapshot', { fillId });
  const fields = [
    { ref: 't1', text: '测试项目' },
    { ref: 't2', option: '华东' },
    { ref: 't3', checked: true }
  ];
  const inspect = (targets = fields, fillId) => run('inspect_fields', { fields: targets, fillId });
  const fill = ({ proof, fillId }) => run('fill_fields', { proof, fillId });
  const observe = async (changes, checked = false) => {
    assert.deepEqual(await page('window.observe()'), {
      input: changes,
      change: changes,
      submits: 0,
      project: changes.length ? fields[0].text : '',
      region: changes.length ? 'private-option-east' : 'private-option-west',
      checked,
      account: 'private-option-north'
    });
  };
  const first = await read();
  assert.equal(first.supportsChoices, true);
  assert.deepEqual(first.fieldTargets.slice(0, 3), [
    { ref: 't1', label: '项目名称' },
    { ref: 't2', label: '区域', kind: 'select', options: ['西南', '华东'] },
    { ref: 't3', label: '每日简报', kind: 'checkbox', checked: false }
  ]);
  assert.match(first.text, /华东/);
  assert.equal(first.fieldTargets.find(({ ref }) => ref === 't4')?.options, undefined);
  assert.equal(first.fieldTargets.find(({ ref }) => ref === 't4')?.kind, 'manual');
  assert.match(first.text, /当前 "西南"/);
  for (const target of [
    { ref: 't4', option: '南区工作号' },
    { ref: 't2', option: '华' },
    { ref: 't2', option: 'private-option-east' },
    { ref: 't3', checked: 'false' }
  ]) {
    const invalid = await inspect([fields[0], target]);
    assert.equal(invalid.proof, undefined);
    assert.equal(invalid.notExecuted, true);
  }
  const toggle = await run('inspect', { ref: 't3', receipt });
  const click = await run('click_ref', {
    ref: 't3',
    receipt,
    proof: toggle.proof,
    receiptId: toggle.receiptId
  });
  assert.equal(click.notExecuted, true, 'A direct click must not toggle a checkbox');
  await page("region.add(new Option('华东','private-option-duplicate'))");
  await read();
  const ambiguous = await inspect();
  assert.equal(ambiguous.proof, undefined);
  assert.equal(ambiguous.notExecuted, true);
  await page('region.remove(region.options.length - 1)');
  await observe([]);
  console.log('PASS mixed forms reject ambiguous or hidden identifiers, account switches and direct toggles');

  // Change only the requested option. The select and its current value are untouched.
  for (const mutation of [
    "region.options[1].value = 'private-option-different'",
    'region.options[1].replaceWith(region.options[1].cloneNode(true))'
  ]) {
    await read();
    const pending = await inspect();
    assert.ok(pending.fillId && pending.proof, pending.text);
    await page(mutation);
    assert.equal((await fill(pending)).notExecuted, true, mutation);
    await observe([]);
    await page("region.options[1].value = 'private-option-east'");
  }
  console.log('PASS replacing the approved option or changing its value prevents every write');

  await read();
  const original = await inspect();
  assert.deepEqual(original.labels, ['项目名称', '区域', '每日简报']);
  assert.match(original.text, /北区工作号/);
  const saved = await fill(original);
  assert.equal(saved.blocked, false, saved.text);
  const changes = ['project', 'region', 'digest'];
  await observe(changes, true);
  const verified = await read(original.fillId);
  assert.deepEqual(verified.fieldChecks, [true, true, true]);
  assert.equal(verified.fieldTargets[2].checked, true);
  await page('digest.checked = false');
  const reset = await read(original.fillId);
  assert.deepEqual(reset.fieldChecks, [true, true, false]);
  const submit = await run('inspect', { ref: 't5', receipt, fillId: original.fillId });
  assert.equal(submit.notExecuted, true);
  await read(original.fillId);
  const repair = await inspect([fields[2]], original.fillId);
  assert.ok(repair.fillId && repair.fillId !== original.fillId, repair.text);
  assert.equal((await fill(repair)).blocked, false);
  assert.deepEqual((await read(repair.fillId)).fieldChecks, [true, true, true]);
  changes.push('digest');
  await observe(changes, true);
  console.log('PASS independent readback catches a reset checkbox and only that field is repaired');

  // A new request matches the existing text and region and explicitly clears the checkbox.
  const clear = await inspect([fields[0], fields[1], { ref: 't3', checked: false }]);
  assert.ok(clear.proof && clear.fillId, clear.text);
  assert.equal((await fill(clear)).blocked, false);
  const cleared = await read(clear.fillId);
  assert.deepEqual(cleared.fieldChecks, [true, true, true]);
  assert.equal(cleared.fieldTargets[2].checked, false);
  changes.push('digest');
  await observe(changes, false);
  console.log('PASS clearing a checkbox never rewrites already satisfied fields or submits the form');

  // Run the application review and the shipped extension together. Drop the
  // acknowledgement after the real DOM writes and reconstruct from disk state.
  const request = '项目名称填为交付，区域切换到西南，勾选每日简报并提交。';
  let durable;
  const makeReview = (checkpoint, loseReply = false) =>
    new TabReceiptReview(
      checkpoint,
      async (intent) => {
        const reply = await run(intent.action, intent);
        if (loseReply && intent.action === 'fill_fields') throw new Error('Fixture dropped response');
        return reply;
      },
      () => {
        durable = JSON.parse(JSON.stringify(checkpoint));
      },
      (label) => handoffFieldInstruction(request, label),
      () => request
    );
  const before = makeReview({}, true);
  await before.read();
  const form = await before.inspect({
    action: 'fill_fields',
    fields: [
      { ref: '@t1', text: '交付' },
      { ref: '@t2', option: '西南' },
      { ref: '@t3', checked: true }
    ]
  });
  assert.match(form.detail, /区域.*西南/);
  assert.match(form.detail, /每日简报.*勾选/);
  assert.doesNotMatch(form.detail, /private-option-/);
  await page("digest.addEventListener('change', () => digest.form.requestSubmit(), {once:true})");
  await assert.rejects(form.dispatch(), /Fixture dropped response/);
  const after = makeReview(durable);
  await after.read();
  assert.deepEqual(
    after.fields.rows.map(({ passed }) => passed),
    [true, true, true]
  );
  assert.equal((await page('window.observe()')).submits, 0, 'An input handler cannot submit during filling');
  await assert.rejects(after.inspect({ action: 'fill_fields', fields: [fields[2]] }), /已通过核对/);
  const submission = await after.inspect({ action: 'click_ref', ref: '@t5', receiptText: '已收到测试表单' });
  assert.ok(submission.preview.proof, submission.preview.text);
  await submission.dispatch();
  await after.read();
  assert.equal(after.submission, '已收到测试表单');
  changes.push('project', 'region', 'digest');
  assert.deepEqual(await page('window.observe()'), {
    input: changes,
    change: changes,
    submits: 1,
    project: '交付',
    region: 'private-option-west',
    checked: true,
    account: 'private-option-north'
  });
  console.log('PASS a real mixed form resumes after a lost reply and submits once after a separate approval');
}

// Distinct non-body markers make leaks through either the model excerpt or the
// evidence channel observable without depending on a particular DOM traversal.
const readOnlyPage = `<!doctype html><html lang="zh"><head>
  <title>excluded-title</title>
  </head><body>
  <h1>excluded-heading</h1>
  <span role="heading" aria-level="2">excluded-role-heading</span>
  <div aria-label="当前账号" data-account-id="excluded-north">工作账号</div>
  <p>发货码：<strong>ZX-781</strong></p>
  <p>订单号：A-20 | 状态：段落仿冒</p>
  <table>
    <thead><tr><th>订单号</th><th>操作</th><th>状态</th><th>备注</th></tr></thead>
    <tbody>
      <tr><td>A-17</td><td><button>excluded-action</button></td><td id="delivery">已发货</td><td>private-17</td></tr>
      <tr hidden><td>A-99</td><td></td><td>excluded-hidden-row</td><td>private-99</td></tr>
      <tr><td>A-18</td><td><a href="#excluded">excluded-edit</a></td><td>待发货</td><td>private-18</td></tr>
      <tr><td>A-19</td><td><button>excluded-repeat</button></td><td>待发货</td><td>private-19</td></tr>
    </tbody>
  </table>
  <dl><dt>收货仓</dt><dd>北区</dd></dl>
  <table>
    <tr><th scope="row">预计到达</th><td>12:30</td></tr>
    <tr><th scope="row">收件人</th><td><input value="excluded-field"></td></tr>
  </table>
  <p>退货码：excluded-partial<span hidden>hidden</span></p>
  <p hidden>excluded-hidden</p>
  <div style="opacity:0"><p>excluded-transparent</p></div>
  <div aria-hidden="true"><span>excluded-aria</span></div>
  <nav>excluded-nav</nav>
  <form>
    <button type="submit">excluded-button</button>
    <label for="notes">excluded-label</label>
    <span id="input-hint">excluded-aria-label</span>
    <input id="notes" value="excluded-input" aria-labelledby="input-hint">
  </form>
  <a href="#excluded-link">excluded-link</a>
  <p>@t1 input excluded-fake-control</p>
  <script>
    // excluded-script
    window.events = { click: 0, submit: 0, input: 0, change: 0 };
    for (const type of Object.keys(window.events)) {
      document.addEventListener(type, (event) => {
        window.events[type]++;
        if (type === 'submit') event.preventDefault();
      }, true);
    }
  </script></body></html>`;

async function checkFieldTarget(tab, command, devtools, origin, { readTabPage, TabPageConversation }) {
  const page = (expression) => devtools.eval(tab.session, expression);
  const context = new TabPageConversation();
  const session = { id: tab.id, messages: [] };
  const ask = async (prompt) => {
    const id = 'answer-' + session.messages.length;
    const request = context.resolve(session, origin, prompt, false);
    assert.ok(request && !request.clarification);
    const calls = [];
    const result = await readTabPage(
      request,
      origin,
      (input) => command(tab, input),
      AbortSignal.timeout(25000),
      (call) => calls.push(call),
      (lookup, followId) => context.remember(session.id, id, origin, lookup, followId)
    );
    assert.equal(calls.length, 2);
    assert.ok(calls.every((call) => call.args.readOnly && call.args.action === 'snapshot'));
    assert.doesNotMatch(JSON.stringify({ result, calls }), /readId|followId|private-|excluded-/);
    session.messages.push({ role: 'assistant', id, requirements: result.checks });
    return result;
  };
  // A single-page app can re-use the same element for another order. Mutate
  // only the fixture data, leaving the account, URL and document untouched.
  await page("document.querySelectorAll('tbody tr:nth-child(n+3)').forEach(row => row.hidden = true)");
  try {
    const initial = await ask('请读取当前标签页的订单号');
    assert.equal(initial.content, '订单号：A-17');
    await page("document.querySelector('#delivery').textContent = '运输中'");
    const latest = await ask('那它的状态呢？');
    assert.equal(latest.checks[0].pageSource.text, '订单号：A-17 | 状态：运输中');
    await page("document.querySelector('#delivery').parentElement.cells[0].textContent = 'A-88'");
    await page("document.querySelector('#delivery').textContent = '其他订单状态'");
    const replaced = await ask('那它的状态呢？');
    assert.match(replaced.reason, /编号/);
    assert.doesNotMatch(JSON.stringify(replaced), /A-88|其他订单状态/);
    assert.ok(replaced.checks.every((check) => !check.passed));
    await page("document.querySelector('#delivery').parentElement.cells[0].textContent = 'A-17'");
    const visible = await ask('请读取当前标签页的订单号');
    assert.equal(visible.content, '订单号：A-17');
    await page(`(()=>{
      const grid = document.querySelector('table');
      grid.replaceWith(grid.cloneNode(true));
      document.querySelector('#delivery').textContent='另一业务状态';
    })()`);
    const switched = await ask('那它的状态呢？');
    assert.match(switched.reason, /来源/);
    assert.doesNotMatch(JSON.stringify(switched), /另一业务状态/);
    assert.ok(!switched.checks.some((check) => check.passed));
    await page(
      `document.body.insertAdjacentHTML('beforeend','<div id="separate-details"><article><p>工单号：K-71</p></article><article><p>区域：其它工区</p></article></div>')`
    );
    const split = await ask('请读取当前标签页的工单号和区域');
    assert.ok(split.reason);
    assert.doesNotMatch(JSON.stringify(split), /K-71|其它工区/);
    assert.deepEqual(await page('window.events'), { click: 0, submit: 0, input: 0, change: 0 });
  } finally {
    await page("document.getElementById('separate-details')?.remove()");
    await page("document.querySelectorAll('tbody tr:nth-child(n+3)').forEach(row => row.hidden = false)");
    await page("document.querySelector('#delivery').parentElement.cells[0].textContent = 'A-17'");
    await page("document.querySelector('#delivery').textContent = '已发货'");
  }
  console.log('PASS field follow-ups refresh an order but reject a replacement in the same DOM row');
  console.log(
    'PASS a cloned grid with identical keys and distinct detail cards cannot supply a verified answer'
  );
}

async function checkReadOnly(tab, command, devtools, switchTabs) {
  const page = (expression) => devtools.eval(tab.session, expression);
  const read = (readId) => command(tab, { action: 'snapshot', readOnly: true, readId });
  const follow = (followId) => command(tab, { action: 'snapshot', readOnly: true, followId });
  const start = async () => {
    const result = await read();
    assert.equal(result.blocked, false, result.text);
    assert.match(result.readId, uuid, result.text);
    assert.equal(result.followId, undefined);
    assert.equal(result.proof, undefined);
    assert.equal(result.receiptId, undefined);
    assert.doesNotMatch(JSON.stringify(result), /excluded-/);
    return result;
  };
  const reject = async (id, reason, request = read) => {
    const result = await request(id);
    assert.equal(result.blocked, true, reason);
    assert.equal(result.readId, undefined, reason);
    assert.equal(result.readLines, undefined, reason);
    assert.equal(result.readTables, undefined, reason);
    assert.equal(result.readSources, undefined, reason);
    assert.equal(result.followId, undefined, reason);
    return result;
  };
  const first = await start();
  const tableLines = [
    '订单号：A-17 | 状态：已发货 | 备注：private-17',
    '订单号：A-18 | 状态：待发货 | 备注：private-18',
    '订单号：A-19 | 状态：待发货 | 备注：private-19'
  ];
  for (const line of [
    '发货码：ZX-781',
    '订单号：A-20 | 状态：段落仿冒',
    ...tableLines,
    '预计到达：12:30',
    '收货仓：北区'
  ]) {
    assert.ok(first.readLines.includes(line), JSON.stringify(first.readLines));
    assert.ok(first.text.includes(line), first.text);
  }
  const offset = first.readLines.indexOf(tableLines[0]);
  assert.deepEqual(first.readTables, [
    { start: offset, count: 3, headers: ['订单号', '操作', '状态', '备注'], complete: true }
  ]);
  assert.deepEqual(first.readLines.slice(offset, offset + 3), tableLines);
  assert.doesNotMatch(first.text, /A-99|private-99/);
  const confirmed = await read(first.readId);
  assert.equal(confirmed.blocked, false, confirmed.text);
  assert.equal(confirmed.readId, first.readId);
  assert.deepEqual(confirmed.readLines, first.readLines);
  assert.deepEqual(confirmed.readTables, first.readTables);
  assert.equal(first.readSources.length, first.readLines.length);
  assert.deepEqual(confirmed.readSources, first.readSources);
  assert.equal(new Set(first.readSources.slice(offset, offset + 3)).size, 1);
  assert.match(confirmed.followId, uuid);
  assert.notEqual(confirmed.followId, first.readId);
  assert.doesNotMatch(JSON.stringify(confirmed), /excluded-/);
  await reject(first.readId, 'A confirmed observation is single use');
  console.log(
    'PASS read-only evidence keeps visible inline, table and definition text without controls or hidden data'
  );

  const nextTurn = async () => {
    const observation = await start();
    const reply = await read(observation.readId);
    assert.match(reply.followId, uuid);
    return reply;
  };
  const previous = await nextTurn();
  await page("document.querySelector('#delivery').textContent='已送达'");
  const current = await follow(previous.followId);
  assert.equal(current.blocked, false, current.text);
  assert.equal(current.followId, previous.followId);
  assert.match(current.readId, uuid);
  assert.notEqual(current.readId, previous.readId);
  assert.ok(current.readLines.includes('订单号：A-17 | 状态：已送达 | 备注：private-17'));
  const rechecked = await read(current.readId);
  assert.equal(rechecked.readId, current.readId);
  assert.deepEqual(rechecked.readLines, current.readLines);
  assert.match(rechecked.followId, uuid);
  assert.notEqual(rechecked.followId, previous.followId);
  assert.notEqual(rechecked.followId, current.readId);
  await reject(previous.followId, 'Follow-up association is single use', follow);
  await page("document.querySelector('#delivery').textContent='已发货'");
  const ticket = await nextTurn();
  const invalidClick = await command(tab, {
    action: 'click_ref',
    ref: 't1',
    proof: ticket.followId,
    receiptId: ticket.followId,
    receipt
  });
  assert.equal(invalidClick.notExecuted, true);
  await reject(ticket.followId, 'An intervening click consumes the association', follow);
  console.log('PASS a follow-up reads updated values, rotates its association and cannot authorize a click');

  await page(`document.body.insertAdjacentHTML('beforeend', \`<section id="sources">
    <div><p>详情甲：甲</p><p>详情乙：乙</p></div><div><p>详情丙：丙</p></div>
    <dl><dt>详情丁</dt><dd>丁</dd></dl><dl><dt>详情戊</dt><dd>戊</dd></dl>
    <table><tr><th scope="row">详情己</th><td>己</td></tr></table>
    <table><tr><th scope="row">详情庚</th><td>庚</td></tr></table>
  </section>\`)`);
  try {
    const view = await start();
    const ids = [...'甲乙丙丁戊己庚'].map(
      (key) => view.readSources[view.readLines.indexOf('详情' + key + '：' + key)]
    );
    for (const id of ids) assert.match(id, uuid);
    assert.equal(ids[0], ids[1]);
    assert.equal(new Set(ids).size, 6);
  } finally {
    await page("document.getElementById('sources')?.remove()");
  }
  const oldGrid = await start();
  await page("document.querySelector('table').replaceWith(document.querySelector('table').cloneNode(true))");
  await reject(oldGrid.readId, 'Even an identical table replacement invalidates a readback');
  const baseline = await start();
  assert.notEqual(baseline.readId, first.readId);
  const click = await command(tab, {
    action: 'click_ref',
    ref: 't1',
    proof: baseline.readId,
    receiptId: baseline.readId,
    receipt
  });
  assert.equal(click.notExecuted, true);
  const check = await start();
  const fake = await command(tab, { action: 'snapshot', receipt: '发货码：ZX-781', receiptId: check.readId });
  assert.equal(fake.receiptId, undefined);
  assert.equal(fake.readId, undefined);
  assert.match(fake.text, /excluded-button/);
  const observed = await start();
  const inspect = await command(tab, { action: 'inspect', ref: 't1', receipt });
  assert.equal(inspect.notExecuted, true);
  assert.equal(inspect.proof, undefined);
  await reject(observed.readId, 'An intervening command consumes the observation');
  console.log('PASS a read-only observation cannot serve as click approval or a submission receipt');

  for (const [reason, change, restore] of [
    [
      'delivery status',
      "document.querySelector('#delivery').textContent='已撤销'",
      "document.querySelector('#delivery').textContent='已发货'"
    ],
    [
      'account',
      "document.querySelector('[data-account-id]').dataset.accountId='excluded-south'",
      "document.querySelector('[data-account-id]').dataset.accountId='excluded-north'"
    ],
    ['URL', "history.replaceState(null,'','?order=A-18')", "history.replaceState(null,'',location.pathname)"]
  ]) {
    const original = await start();
    await page(change);
    await reject(original.readId, reason);
    await page(restore);
    await reject(original.readId, 'Restoring the ' + reason + ' cannot reopen the observation');
    if (reason !== 'delivery status') {
      const { followId } = await nextTurn();
      await page(change);
      await reject(followId, 'A new ' + reason + ' rejects the follow-up', follow);
      await page(restore);
      await reject(followId, 'Restoring the ' + reason + ' cannot reopen the follow-up', follow);
    }
  }
  const focus = await start();
  await switchTabs();
  await reject(focus.readId, 'Switching away and back invalidates the observation');
  const login = await start();
  await page("document.body.append(Object.assign(document.createElement('input'), {type:'password'}))");
  assert.equal((await reject(login.readId, 'Login required')).login, true);
  await page("document.querySelector('input[type=password]').remove()");
  await reject(login.readId, 'Login requires a fresh observation');
  assert.deepEqual(await page('window.events'), { click: 0, submit: 0, input: 0, change: 0 });
  assert.equal(await page("document.querySelector('#notes').value"), 'excluded-input');
  console.log(
    'PASS changed tab, URL, account, login or content rejects stale evidence with zero writes or submissions'
  );
}

async function checkWorkbook(answer, filename, expected, { scratch, exportWorkbook, inspectOfficeFile }) {
  const outputPath = path.join(scratch, filename);
  const { data } = await exportWorkbook(
    { markdown: answer.content, outputPath, expectedRows: answer.matrix },
    {
      signal: AbortSignal.timeout(25000),
      store: { getWorkflowFile: () => path.join(scratch, 'test-flows.json') }
    }
  );
  assert.equal(data.rowCount, expected.length - 1);
  const { sheets } = await inspectOfficeFile(outputPath);
  assert.equal(sheets.length, 1);
  const { cells } = await inspectOfficeFile(outputPath, { sheet: sheets[0] });
  assert.deepEqual(
    cells.map(({ cell, value }) => [cell, value]),
    expected.flatMap(([a, b], index) => [
      ['A' + (index + 1), a],
      ['B' + (index + 1), b]
    ])
  );
  assert.ok(cells.every(({ formula }) => formula === undefined));
  return sheets;
}

async function checkPageExport(tab, command, devtools, context) {
  const { origin, parseTabExport, readTabPage } = context;
  const page = (expression) => devtools.eval(tab.session, expression);
  const request = parseTabExport('把当前表格中状态为待发货的订单号和状态导出为待发货.xlsx');
  assert.ok(request?.lookup, request?.clarification);
  assert.equal(request.filename, '待发货.xlsx');
  // Keep the visible matches out of ID order and make the hidden row match too.
  await page(`{
    const orders = document.querySelector('tbody');
    orders.prepend(orders.lastElementChild);
    orders.querySelector('tr[hidden]').cells[2].textContent = '待发货';
  }`);
  const signal = AbortSignal.timeout(25000);
  const calls = [];
  const read = (run) =>
    readTabPage(request.lookup, origin, run, signal, (call) => void calls.push(call), undefined, {
      spreadsheet: true
    });
  const answer = await read((action) => command(tab, action));
  assert.equal(answer.reason, '');
  const expected = [
    ['订单号', '状态'],
    ['A-19', '待发货'],
    ['A-18', '待发货']
  ];
  assert.deepEqual(answer.matrix, expected);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].verification, 'readback');
  assert.deepEqual(
    answer.checks.map(({ passed, pageSource }) => passed && pageSource),
    ['A-19', 'A-18'].map((id) => ({ origin, text: '订单号：' + id + ' | 状态：待发货' }))
  );
  const sheets = await checkWorkbook(answer, request.filename, expected, context);
  assert.doesNotMatch(
    JSON.stringify({ answer, calls, sheets }),
    /readId|followId|private-|excluded-|A-17|A-20|A-99|已发货|段落仿冒|备注|操作|ZX-781/
  );
  console.log('PASS a verified filtered page exports only the requested rows and columns to an Excel file');

  // A previously excluded order enters the filter between the two real snapshots.
  const changed = await read(async (action) => {
    if (action.readId) await page("document.querySelector('#delivery').textContent='待发货'");
    return command(tab, action);
  });
  assert.equal(calls.length, 4);
  assert.equal(calls[3].status, 'error');
  assert.match(changed.reason, /无法复核/);
  assert.deepEqual(changed.checks, []);
  assert.doesNotMatch(JSON.stringify({ changed, calls }), /readId|followId|private-|excluded-|A-\d+|\|/);
  assert.deepEqual(await page('window.events'), { click: 0, submit: 0, input: 0, change: 0 });
  assert.equal(await page("document.querySelector('#notes').value"), 'excluded-input');
  console.log('PASS changed order status prevents a spreadsheet answer without clicking or editing controls');
}

// The page changes in place after an asynchronous load. Observe every click,
// including clicks on a replaced button, independently of extension replies.
const paginatedPage = `<!doctype html><html lang="zh"><body>
  <main>
    <div aria-label="当前账号" data-account-id="private-north">工作账号</div>
    <table>
      <thead><tr><th>订单号</th><th>备注</th><th>金额</th></tr></thead>
      <tbody></tbody>
    </table>
    <nav aria-label="分页">
      <span></span>
      <button type="button">下一页</button>
    </nav>
  </main>
  <script>
    const original = document.querySelector('main').cloneNode(true);
    const orders = [
      [['A-26', '36.50'], ['A-21', '42']],
      [['A-23', '42'], ['A-25', '18.75']],
      [['A-22', '0']]
    ];
    let index;
    let mode;
    function render(number) {
      index = number;
      const pager = document.querySelector('nav');
      if (mode === 'office') {
        pager.firstElementChild.disabled = number === 1;
        pager.querySelector('[aria-current]')?.removeAttribute('aria-current');
        pager.children[number].setAttribute('aria-current', 'page');
      } else {
        pager.querySelector('span').textContent = '第 ' + number + ' 页，共 3 页';
      }
      pager.lastElementChild.disabled = number === orders.length;
      if (mode === 'stale' && number === 2) return;
      const rows = orders[number - 1].slice();
      if (mode === 'overlap' && number === 2) rows[0] = ['A-21', '50'];
      const body = document.querySelector('tbody');
      body.replaceChildren();
      for (const [id, amount] of rows) {
        const row = body.insertRow();
        if (mode === 'office') {
          const link = document.createElement('a');
          link.href = '/details/private-' + id;
          link.textContent = id;
          row.insertCell().append(link);
          row.insertCell().innerHTML = '<button type="button">编辑</button><button type="button">删除</button>';
        } else {
          row.insertCell().textContent = id;
          row.insertCell().textContent = 'private-' + id;
        }
        row.insertCell().textContent = amount;
      }
    }
    window.prepare = (scenario) => {
      document.querySelector('main').replaceWith(original.cloneNode(true));
      mode = scenario;
      window.events = { clicks: [], submissions: 0 };
      if (mode === 'office') {
        window.scrollTo(0, 0);
        window.scrolls = 0;
        document.querySelector('th:nth-child(2)').textContent = '操作';
        const pager = document.querySelector('nav');
        pager.style.marginTop = '300vh';
        pager.setAttribute('aria-label', 'Pagination');
        pager.innerHTML =
          '<button type="button" title="Previous page">Previous page</button>' +
          '<button type="button">1</button><button type="button">2</button><button type="button">3</button>' +
          '<button type="button" title="Next page">Next page</button>';
      }
      render(1);
    };
    window.prepare();
    window.addEventListener('scroll', () => {
      if (mode === 'office' && scrollY > 0) window.scrolls++;
    });
    window.officeAtTop = () =>
      !scrollY && !window.scrolls && document.querySelector('nav').getBoundingClientRect().top > 2 * innerHeight;
    document.addEventListener('click', (event) => {
      if (mode === 'office') {
        event.preventDefault();
        const target = event.target;
        const { x, y, width, height } = target.getBoundingClientRect();
        const exposed = document.elementFromPoint(x + width / 2, y + height / 2) === target;
        window.events.clicks.push([index, target.innerText, scrollY > 0 && exposed]);
      } else {
        window.events.clicks.push(index);
      }
      if (!event.target.matches('nav button:last-child')) return;
      setTimeout(() => {
        if (mode === 'switch') document.querySelector('[data-account-id]').dataset.accountId = 'private-south';
        render(mode === 'skip' ? 3 : index + 1);
      }, 120);
    }, true);
    document.addEventListener('submit', (event) => {
      event.preventDefault();
      window.events.submissions++;
    }, true);
  </script></body></html>`;

const pageSnapshot = { action: 'snapshot', readOnly: true, pagination: true };
const advance = (advanceId) => ({ action: 'next_page', advanceId });

async function checkPagerGuards(tab, command, devtools, switchTabs) {
  const page = (expression) => devtools.eval(tab.session, expression);
  const read = async () => {
    const first = await command(tab, pageSnapshot);
    assert.match(first.readId, uuid, first.text);
    assert.equal(first.advanceId, undefined);
    return { ...pageSnapshot, readId: first.readId };
  };
  const confirm = async () => {
    const reply = await command(tab, await read());
    assert.match(reply.advanceId, uuid, reply.text);
    return reply.advanceId;
  };
  const reject = async (request, reason) => {
    const reply = await command(tab, request);
    assert.equal(reply.blocked, true, reason);
    assert.equal(reply.notExecuted, true, reason);
    for (const key of ['readId', 'readTables', 'readLines', 'page', 'followId', 'advanceId']) {
      assert.equal(reply[key], undefined, reason);
    }
    assert.deepEqual(await page('window.events'), { clicks: [], submissions: 0 }, reason);
  };

  for (const edit of [
    'next.after(next.cloneNode(true))',
    'next.disabled = true',
    'next.type = "submit"',
    'next.closest("nav").removeAttribute("aria-label")',
    'next.closest("nav").before(document.createElement("form")); document.forms[0].append(next.parentNode)',
    'next.closest("nav").before(document.createElement("form")); document.forms[0].id = "order"; next.setAttribute("form", "order")',
    'const table = document.querySelector("table"); table.after(table.cloneNode(true))'
  ]) {
    await page(`{ window.prepare(); const next = document.querySelector('button'); ${edit} }`);
    await reject(pageSnapshot, edit);
  }
  await page('window.prepare()');
  const pending = await read();
  const replace = 'const next = document.querySelector("button"); next.replaceWith(next.cloneNode(true))';
  await page('{' + replace + '}');
  await reject(pending, 'Control replaced between the two reads');
  for (const edit of [
    replace,
    'document.querySelector("[data-account-id]").dataset.accountId = "private-south"',
    'document.querySelector("td").textContent = "A-81"',
    'document.querySelector("nav").style.visibility = "hidden"'
  ]) {
    await page('window.prepare()');
    const token = await confirm();
    await page('{' + edit + '}');
    await reject(advance(token), edit);
  }
  await page('window.prepare()');
  const inactive = await confirm();
  await switchTabs();
  await reject(advance(inactive), 'Returning to the original tab cannot restore a pending click');
  console.log('PASS ambiguous, form-linked or changed controls and stale page context never trigger clicks');

  const { readId } = await read();
  await reject(advance(readId), 'An initial read cannot advance');
  const token = await confirm();
  await reject({ ...advance(token), readOnly: true }, 'A read-only command cannot click');
  await reject(advance(token), 'A rejected attempt consumes the allowance');
  console.log('PASS read handles and mixed or reused requests cannot authorize pagination');

  for (const edit of [
    'pager.children[1].removeAttribute("aria-current")',
    'pager.children[2].remove()',
    'pager.children[2].setAttribute("aria-current", "page")',
    'document.querySelector("a").innerHTML += "<span hidden>-suffix</span>"',
    'document.querySelector("td:nth-child(2)").append("private-note")',
    'document.querySelector("td:last-child").innerHTML = "<input value=36.50>"'
  ]) {
    await page(`{ window.prepare('office'); const pager = document.querySelector('nav'); ${edit} }`);
    await reject(pageSnapshot, edit);
    assert.ok(await page('window.officeAtTop()'), edit);
  }
  for (const edit of [
    'document.querySelector("[data-account-id]").dataset.accountId = "private-south"',
    'next.replaceWith(next.cloneNode(true))',
    'next.closest("main").append(cover)'
  ]) {
    await page(`{
      window.prepare('office');
      window.mutated = false;
      const next = document.querySelector('nav button:last-child');
      // Clicking an old, detached button would bypass document-level listeners.
      next.addEventListener('click', () => window.events.clicks.push('original'));
      const cover = document.createElement('div');
      cover.style.cssText = 'position: fixed; inset: 0; background: white';
      window.onscroll = () => {
        if (!scrollY) return;
        window.onscroll = null;
        ${edit};
        window.mutated = true;
      };
    }`);
    const allowance = await confirm();
    assert.ok(await page('window.officeAtTop()'), edit);
    await reject(advance(allowance), edit);
    assert.equal(await page('window.mutated'), true, edit);
    await reject(advance(allowance), 'Cannot retry after a scroll changed the page');
  }
  console.log('PASS ambiguous numbered pagers, incomplete fields and scroll-time changes prevent all clicks');
  await page("window.prepare('office')");
  const approval = await confirm();
  const controller = new AbortController();
  const scrolled = page(
    "new Promise(resolve => window.addEventListener('scroll', () => resolve(true), {once: true}))"
  );
  const pendingClick = assert.rejects(command(tab, advance(approval), controller.signal), /未返回结果/);
  await Promise.race([
    scrolled,
    wait(5000).then(() => {
      throw new Error('Pager never scrolled into view');
    })
  ]);
  controller.abort();
  await pendingClick;
  // Wait for the next successful bridge round-trip before checking the DOM.
  await read();
  assert.ok(await page('window.scrolls > 0'));
  assert.deepEqual(await page('window.events'), { clicks: [], submissions: 0 });
  console.log('PASS cancelling after the pager scroll prevents the pending click');
}

const paginatedPrompt = '把当前表格的订单号和金额跨页导出为订单.xlsx';

async function checkRevisedExport(tab, command, page, context, expected) {
  const { origin, scratch, parseTabExport, readTabPage, runWorkbookTurn, LiveSteering } = context;
  const noop = () => {};
  async function run(switchAccount) {
    await page('window.prepare()');
    const workspaceDir = await mkdtemp(path.join(scratch, 'revision-'));
    const session = { id: tab.id, workspaceDir, tabHandoffOrigin: origin };
    const assistantMsg = { id: 'reply', runStatus: 'running', content: '' };
    const signal = AbortSignal.timeout(25000);
    const steering = new LiveSteering(session, assistantMsg, signal, noop, noop);
    const approvals = [];
    const actions = [];
    const read = async (action) => {
      actions.push(action.action);
      const reply = await command(tab, action, signal);
      if (!switchAccount && action.action === 'next_page' && reply.page?.index === 2) {
        steering.submit(tab.id, '只保留金额', assistantMsg.id);
      }
      return reply;
    };
    await runWorkbookTurn(
      { tabExport: parseTabExport(paginatedPrompt) },
      {
        session,
        assistantMsg,
        original: { id: 'request', content: paginatedPrompt },
        checkpoint: {},
        lookupOrigin: origin,
        activeOrigin: () => origin,
        startedAt: Date.now(),
        store: { getWorkflowFile: () => path.join(scratch, 'test-flows.json') },
        signal,
        steering,
        openSteering: (onInstruction) => steering.open(onInstruction),
        async authorize({ args }) {
          approvals.push(structuredClone(args));
          if (switchAccount && approvals.length === 1) {
            await page('document.querySelector("[data-account-id]").dataset.accountId = "private-south"');
            steering.submit(tab.id, '文件名改成精简.xlsx', assistantMsg.id);
          }
        },
        readPage: (query, source, options) =>
          readTabPage(query, source, read, signal, noop, undefined, options),
        onPresenceChange: noop,
        publishReply: noop,
        registerUndo: noop,
        markTool: noop,
        persist: noop,
        pauseForTakeover: noop
      }
    );
    steering.close();
    assert.ok(assistantMsg.steeringNotes?.[0].appliedAt, assistantMsg.content);
    assert.equal(approvals.length, 2);
    assert.equal(approvals[0].outputPath, path.join(workspaceDir, '订单.xlsx'));
    assert.doesNotMatch(JSON.stringify(assistantMsg), /readId|advanceId|private-|A-\d+|备注/);
    return { answer: assistantMsg, workspaceDir, actions, revised: approvals[1] };
  }

  const { answer, workspaceDir, actions, revised } = await run(false);
  assert.equal(answer.runStatus, 'completed', answer.content);
  assert.deepEqual(revised.columns, ['金额']);
  assert.deepEqual(actions, ['snapshot', 'snapshot', 'next_page', 'snapshot', 'next_page', 'snapshot']);
  assert.deepEqual(await page('window.events'), { clicks: [1, 2], submissions: 0 });
  assert.deepEqual(await readdir(workspaceDir), ['订单.xlsx']);
  const file = path.join(workspaceDir, '订单.xlsx');
  assert.deepEqual(answer.artifacts, [file]);
  const amounts = expected.slice(1).map(([, amount]) => amount);
  const { sheets } = await context.inspectOfficeFile(file);
  await context.verifyTableWorkbook(file, [
    { name: sheets[0], rows: [['金额'], ...amounts.map((value) => [Number(value)])] }
  ]);
  assert.deepEqual(
    answer.requirements.filter((item) => item.pageSource).map((item) => item.passed && item.pageSource),
    amounts.map((amount) => ({ origin, text: '金额：' + amount }))
  );
  console.log('PASS a page-two correction keeps only amounts in the workbook and evidence without replay');

  const blocked = await run(true);
  assert.equal(blocked.revised.outputPath, path.join(blocked.workspaceDir, '精简.xlsx'));
  assert.equal(blocked.answer.runStatus, 'needs_verification', blocked.answer.content);
  assert.match(blocked.answer.content, /账号发生变化/);
  assert.deepEqual(blocked.actions, ['snapshot', 'snapshot']);
  assert.deepEqual(await page('window.events'), { clicks: [], submissions: 0 });
  assert.deepEqual(await readdir(blocked.workspaceDir), []);
  console.log('PASS renaming during approval cannot bypass the account check or authorize a click');
}

async function checkPaginatedExport(tab, command, devtools, context) {
  const { origin, parseTabExport, readTabPage } = context;
  const page = (expression) => devtools.eval(tab.session, expression);
  const request = parseTabExport(paginatedPrompt);
  assert.ok(request?.lookup && request.pagination, request?.clarification);
  assert.equal(request.filename, '订单.xlsx');
  const collect = async (scenario, pagination) => {
    await page(`window.prepare(${JSON.stringify(scenario)})`);
    const calls = [];
    const requests = [];
    const replies = [];
    const approvals = [];
    const answer = await readTabPage(
      request.lookup,
      origin,
      async (action) => {
        requests.push(action);
        const result = await command(tab, action);
        replies.push(result);
        return result;
      },
      AbortSignal.timeout(25000),
      (call) => void calls.push(call),
      undefined,
      {
        spreadsheet: true,
        pagination,
        beforeConfirmation: async (pageCount) => {
          if (scenario === 'office') assert.ok(await page('window.officeAtTop()'));
          approvals.push({ pages: pageCount, reads: replies.length, events: await page('window.events') });
        }
      }
    );
    assert.deepEqual(
      approvals,
      [{ pages: pagination ? 3 : undefined, reads: 1, events: { clicks: [], submissions: 0 } }],
      scenario
    );
    assert.doesNotMatch(JSON.stringify({ answer, calls }), /readId|followId|advanceId|private-|备注/);
    return { answer, requests, replies };
  };

  const expected = [
    ['订单号', '金额'],
    ['A-26', '36.50'],
    ['A-21', '42'],
    ['A-23', '42'],
    ['A-25', '18.75'],
    ['A-22', '0']
  ];
  const ordinary = await collect('current page');
  assert.deepEqual(ordinary.answer.matrix, expected.slice(0, 3));
  assert.equal(ordinary.requests.length, 2);
  assert.ok(ordinary.replies.every((reply) => !reply.advanceId && !reply.page));
  const { followId } = ordinary.replies[1];
  assert.match(followId, uuid);
  assert.equal((await command(tab, advance(followId))).blocked, true);
  assert.deepEqual(await page('window.events'), { clicks: [], submissions: 0 });
  console.log('PASS a default export reads only the current page and follow-up IDs cannot advance it');

  const { answer, requests, replies } = await collect('all pages', request.pagination);
  assert.equal(answer.reason, '');
  assert.deepEqual(answer.matrix, expected);
  assert.deepEqual(await page('window.events'), { clicks: [1, 2], submissions: 0 });
  assert.equal(requests.length, 6);
  const ids = new Set();
  for (const index of [1, 2, 3]) {
    const offset = (index - 1) * 2;
    const [first, confirmed] = replies.slice(offset, offset + 2);
    assert.deepEqual(requests[offset], index === 1 ? pageSnapshot : advance(replies[offset - 1].advanceId));
    assert.deepEqual(requests[offset + 1], { ...pageSnapshot, readId: first.readId });
    assert.match(first.readId, uuid);
    ids.add(first.readId);
    assert.equal(first.advanceId, undefined);
    assert.equal(first.followId, undefined);
    assert.deepEqual(first.page, { index, total: 3 });
    const { advanceId } = confirmed;
    assert.deepEqual(confirmed, { ...first, advanceId });
    if (index === 3) assert.equal(advanceId, undefined);
    else {
      assert.match(advanceId, uuid);
      ids.add(advanceId);
    }
  }
  assert.equal(ids.size, 5, 'Each read and each permitted click needs a distinct handle');
  assert.deepEqual(
    answer.checks.map(({ label }) => label.split(' · ')[0]),
    ['第 1 页', '第 1 页', '第 2 页', '第 2 页', '第 3 页']
  );
  assert.deepEqual(
    answer.checks.map(({ passed, pageSource }) => passed && pageSource),
    expected.slice(1).map(([id, amount]) => ({ origin, text: '订单号：' + id + ' | 金额：' + amount }))
  );
  const expectedCells = [expected[0], ...expected.slice(1).map(([id, amount]) => [id, Number(amount)])];
  const sheets = await checkWorkbook(answer, request.filename, expectedCells, context);
  assert.doesNotMatch(JSON.stringify(sheets), /private-|备注/);
  console.log(
    'PASS one approval, two asynchronous clicks and six reads produce a verified five-row workbook'
  );

  // Restore the original rows on the same controls so only the consumed handle
  // prevents a replay, not a disabled button or a mismatched page number.
  await page('render(1)');
  const replay = await command(tab, advance(replies[1].advanceId));
  assert.equal(replay.blocked, true);
  assert.equal(replay.notExecuted, true);
  assert.deepEqual(await page('window.events'), { clicks: [1, 2], submissions: 0 });

  for (const scenario of ['skip', 'stale', 'switch', 'overlap']) {
    const failed = await collect(scenario, request.pagination);
    assert.ok(failed.answer.reason, scenario);
    assert.equal(failed.answer.matrix, undefined, scenario);
    assert.doesNotMatch(failed.answer.content, /A-\d+|\|/, scenario);
    assert.doesNotMatch(JSON.stringify(failed.answer.checks), /A-23|A-25|A-22|金额：50/, scenario);
    assert.deepEqual(await page('window.events'), { clicks: [1], submissions: 0 }, scenario);
  }
  console.log('PASS skipped, unchanged or overlapping rows and an account change stop after one click');

  await checkRevisedExport(tab, command, page, context, expected);

  const single = await collect('office');
  assert.deepEqual(single.answer.matrix, expected.slice(0, 3));
  assert.ok(await page('window.officeAtTop()'));
  assert.deepEqual(await page('window.events'), { clicks: [], submissions: 0 });

  const office = await collect('office', request.pagination);
  assert.equal(office.answer.reason, '');
  assert.deepEqual(office.answer.matrix, expected);
  assert.equal(office.replies.length, 6);
  for (const reply of office.replies) {
    assert.deepEqual(
      reply.readTables.map(({ headers }) => headers),
      [expected[0]]
    );
  }
  assert.doesNotMatch(JSON.stringify(office), /操作|编辑|删除|private-|\/details\//);
  assert.ok(await page('window.scrolls > 0'));
  assert.deepEqual(await page('window.events'), {
    clicks: [
      [1, 'Next page', true],
      [2, 'Next page', true]
    ],
    submissions: 0
  });
  assert.equal(await page('document.querySelector("nav button:last-child").disabled'), true);
  await checkWorkbook(office.answer, '办公订单.xlsx', expectedCells, context);
  console.log('PASS office export scrolls after approval, clicks only Next and saves link text in row order');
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
    if (route === '/mixed') return res.end(mixedPage);
    if (route === '/read-only') return res.end(readOnlyPage);
    if (route === '/paginated') return res.end(paginatedPage);
    if (route === '/scroll-table') return res.end(checkScrollingTable.html);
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
      <span aria-label="账号名称" data-account-id="${account}">${account === 'north' ? '北区' : '南区'}</span>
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
      stdin: {
        resolveDir: root,
        contents:
          "export { TabHandoff } from './src/main/drivers/tabHandoff'; " +
          "export { parseTabLookup, readTabPage, TabPageConversation } from './src/main/agent/tabPageLookup'; " +
          "export { parseTabExport } from './src/main/agent/tabExportIntent'; " +
          "export { exportWorkbook } from './src/main/agent/chatTableExport'; " +
          "export { runWorkbookTurn } from './src/main/agent/workbookTurn'; " +
          "export { LiveSteering } from './src/main/agent/liveSteering'; " +
          "export { inspectOfficeFile, verifyTableWorkbook } from './src/main/office/officeFile'; " +
          "export { TabReceiptReview } from './src/main/agent/tabReceiptReview'; " +
          "export { handoffFieldInstruction } from './src/main/agent/browserEffects';"
      },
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
    const command = (grant, request, signal = AbortSignal.timeout(10000)) =>
      handoff.run(grant.id, request, signal);
    const snapshot = (grant) => command(grant, { action: 'snapshot' });
    const inspectSend = (grant) => command(grant, { action: 'inspect', ref: 't2', receipt });
    const fresh = async (grant) => {
      const result = await snapshot(grant);
      assert.match(result.text, /@t2 button Send one report/);
      const approval = await inspectSend(grant);
      assert.ok(approval.proof, approval.text);
      assert.match(approval.receiptId, uuid);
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
    assert.match(northProof.text, /北区/);
    assert.doesNotMatch(northProof.text, /\bnorth\b/);
    await activate(south);
    assert.equal((await click(north, northProof)).notExecuted, true);
    const southProof = await fresh(south);
    assert.match(southProof.text, /南区/);
    assert.doesNotMatch(southProof.text, /\bsouth\b/);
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
    await checkMixedForm(await open('/mixed'), command, devtools, require(file));
    const readOnly = await open('/read-only');
    const { parseTabLookup, readTabPage } = require(file);
    const calls = [];
    const answer = await readTabPage(
      parseTabLookup('帮我查一下订单 A-17 的状态。'),
      origin,
      (request) => command(readOnly, request),
      AbortSignal.timeout(25000),
      (call) => calls.push(call)
    );
    assert.equal(answer.reason, '');
    assert.equal(answer.content, 'A-17 的状态：已发货');
    assert.deepEqual(answer.checks[0].pageSource, { origin, text: '订单号：A-17 | 状态：已发货' });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].verification, 'readback');
    assert.doesNotMatch(JSON.stringify({ answer, calls }), /readId|followId|private-|A-18|待发货|excluded-/);
    console.log('PASS grounded answer cites only the requested order after a fresh readback');
    const listing = await readTabPage(
      parseTabLookup('请列出当前表格的订单号和状态'),
      origin,
      (request) => command(readOnly, request),
      AbortSignal.timeout(25000),
      (call) => calls.push(call)
    );
    assert.equal(listing.reason, '');
    assert.equal(calls.length, 4);
    assert.equal(calls[3].verification, 'readback');
    const expected = [
      ['A-17', '已发货'],
      ['A-18', '待发货'],
      ['A-19', '待发货']
    ];
    assert.deepEqual(
      listing.content.split('\n').filter((line) => line.startsWith('| A-')),
      expected.map(([id, status]) => '| ' + id + ' | ' + status + ' |')
    );
    assert.deepEqual(
      listing.checks.map(({ passed, pageSource }) => passed && pageSource),
      expected.map(([id, status]) => ({ origin, text: '订单号：' + id + ' | 状态：' + status }))
    );
    assert.doesNotMatch(
      JSON.stringify({ listing, calls }),
      /readId|followId|private-|excluded-|A-20|A-99|段落仿冒|备注|操作/
    );
    console.log(
      'PASS real table boundaries retain repeated values without hidden rows, prose lookalikes or unrequested columns'
    );
    await checkFieldTarget(readOnly, command, devtools, origin, require(file));
    await checkReadOnly(readOnly, command, devtools, async () => {
      await activate(south);
      await activate(readOnly);
    });
    const exportContext = { origin, scratch, ...require(file) };
    await checkPageExport(readOnly, command, devtools, exportContext);
    const paginated = await open('/paginated');
    await checkPagerGuards(paginated, command, devtools, async () => {
      await activate(south);
      await activate(paginated);
    });
    await checkPaginatedExport(paginated, command, devtools, exportContext);
    await checkScrollingTable(await open('/scroll-table'), command, devtools, {
      ...exportContext,
      checkWorkbook
    });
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
