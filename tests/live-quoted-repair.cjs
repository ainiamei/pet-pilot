const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Offline acceptance. The fresh conversation begins with no command, tool
// response or injected reference. Follow-up cases start from a real failed run.
const projects = [
  {
    name: 'subtotal',
    args: 'price, quantity',
    expression: 'price + quantity',
    contract: 'Subtotal must equal the unit price times the quantity',
    cases: [
      [7, 4, 28],
      [10, 3, 30],
      [11, 0, 0],
      [0, 9, 0]
    ],
    before: [11, 13, 11, 9],
    prompt: '帮我修好'
  },
  {
    name: 'expired',
    args: 'now, deadline',
    expression: 'now > deadline',
    contract: 'The ticket has already expired at its deadline',
    cases: [
      [10, 10, true],
      [17, 20, false],
      [20, 17, true],
      [0, 0, true]
    ],
    before: [false, false, true, false],
    prompt: '请修复这个错误'
  }
];

module.exports = async function liveQuotedRepair(deps) {
  process.env.PETPILOT_WORKSPACE_ROOT = deps.root;
  const model = deps.offlineModelStatus();
  assert.ok(model.textReady, '请先运行 npm run prepare:offline 准备本机模型。');
  try {
    if (process.argv.includes('--feature')) {
      await checkFeature(deps, model);
      return;
    }
    if (process.argv.includes('--first-reply')) {
      await cancelReply(deps, model);
      return;
    }
    if (process.argv.includes('--add-check')) {
      await checkCombinedProject(deps, model, 'addition');
      return;
    }
    if (process.argv.includes('--follow-up')) {
      await checkCombinedProject(deps, model, 'follow-up');
      return;
    }
    if (process.argv.includes('--combined')) {
      await checkCombinedProject(deps, model);
      return;
    }
    if (process.argv.includes('--fresh')) {
      await checkProject(deps, invoiceProject(), model, true);
      return;
    }
    if (!process.argv.includes('--cross-file')) {
      await cancelReply(deps, model);
      for (const project of projects) await checkProject(deps, project, model);
    }
    await checkProject(deps, invoiceProject(), model);
    if (!process.argv.includes('--cross-file')) {
      await checkProject(deps, invoiceProject(), model, true);
      await checkCombinedProject(deps, model);
      await checkCombinedProject(deps, model, 'follow-up');
      await checkCombinedProject(deps, model, 'addition');
    }
  } finally {
    deps.stopOfflineModels();
  }
};

// Exercise both the actual Node tests and a compiler emitting executable output.
// A successful test on its own would leave the public API returning strings.
function linkedQuotes(checkFollowUp, session, prompt) {
  const match = checkFollowUp(session, prompt, 'auto');
  assert.ok(match?.items?.length, match?.issue ?? prompt);
  return match.items.map(({ range, payload }) => ({
    kind: 'terminal',
    followUp: true,
    ...range,
    id: randomUUID(),
    digest: createHash('sha256').update(payload).digest('hex')
  }));
}

async function checkCombinedProject(
  { browser, scratch, orchestrate, chatMode, checkFollowUp, TerminalDetails },
  model,
  scenario = 'combined'
) {
  const followUp = scenario === 'follow-up';
  const adding = scenario === 'addition';
  const workspace = fs.mkdtempSync(path.join(scratch, 'combined-'));
  const file = (name) => path.join(workspace, name);
  const text = (name) => fs.readFileSync(file(name), 'utf8');
  const prices = [
    'module.exports = function amount(price, quantity) {',
    '  return price + quantity;',
    '};',
    ''
  ].join('\n');
  const tickets = [
    '/** @param {number} now @param {number} deadline @returns {boolean} */',
    'module.exports = function expired(now, deadline) {',
    '  return now >= deadline ? "true" : "false";',
    '};',
    ''
  ].join('\n');
  const trace = [
    "const fs = require('node:fs');",
    "const sources = ['amount.js','expired.js'].map(name=>fs.readFileSync(name,'utf8'));",
    "fs.appendFileSync('runs.txt', JSON.stringify([process.env.npm_lifecycle_event,...sources])+'\\n');"
  ];
  const fixed = {
    'package.json': JSON.stringify({
      name: 'cart',
      scripts: { test: 'node check.cjs', build: 'node compile.cjs' }
    }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        allowJs: true,
        checkJs: true,
        module: 'commonjs',
        target: 'es2022',
        outDir: 'dist',
        noEmitOnError: true,
        skipLibCheck: true
      },
      files: ['amount.js', 'expired.js']
    }),
    'check.cjs': [
      ...trace,
      "const amount = require('./amount.js');",
      "const assert = require('node:assert/strict');",
      'for(const [price,count] of [[9,3],[4,6],[0,2],[3,0]]) {',
      "  assert.equal(amount(price,count),price * count,'amount.js:2:10 must multiply unit price by quantity');",
      '}'
    ].join('\n'),
    'compile.cjs': [
      ...trace,
      "const {execFileSync} = require('node:child_process');",
      'execFileSync(process.execPath, [' +
        JSON.stringify(require.resolve('typescript/bin/tsc')) +
        "], {stdio:'inherit'});",
      "const assert = require('node:assert/strict');",
      "const expired = require('./dist/expired.js');",
      "const amount = require('./dist/amount.js');",
      "for (const [now, deadline] of [[4,5],[7,7],[8,7],[0,0]]) assert.equal(expired(now,deadline),now>=deadline,'expiry must include the exact deadline');",
      'for (const [p, n] of [[12,7],[11,1],[0,0],[2.5,8]]) assert.equal(amount(p,n),p*n);',
      "fs.writeFileSync('verified.txt', JSON.stringify(sources));"
    ].join('\n')
  };
  for (const [name, body] of Object.entries({ ...fixed, 'amount.js': prices, 'expired.js': tickets }))
    fs.writeFileSync(file(name), body);
  const input = {
    source: 'chat',
    prompt: adding ? '测试失败了，帮我修好' : '修好测试并确保构建通过',
    mode: 'auto'
  };
  const instruction = '再跑一下构建';
  let delivery;
  function onSessionUpdate(current) {
    const message = current.messages.at(-1);
    // Inject only after a real test exit, before the model can edit.
    if (delivery || !message?.acceptsSteering || message.projectChecks?.[0]?.status !== 'failed') return;
    delivery = { ok: false };
    delivery = orchestrator.steerActiveRun(current.id, instruction, message.id);
  }
  const { orchestrator, session } = orchestrate(browser, undefined, {
    workspace,
    id: randomUUID(),
    dependencies: adding ? { onSessionUpdate } : {},
    ai: {
      ...bundledSettings(model),
      sandboxMode: 'workspace-write',
      sandboxAllowNetwork: false,
      requireApprovalForSensitive: false,
      harnessLearningEnabled: false
    }
  });
  orchestrator.store.terminalDetails = new TerminalDetails(path.join(scratch, 'receipts'), {
    isEncryptionAvailable: () => false
  });
  const timer = setTimeout(() => orchestrator.stopActiveRun('验收超时'), 180000);
  try {
    const send = async (prompt) => {
      const next = { ...input, prompt, sourceQuotes: linkedQuotes(checkFollowUp, session, prompt) };
      assert.equal(next.sourceQuotes.length, 2);
      await orchestrator.sendMessage({
        ...next,
        mode: chatMode(next, session),
        requestedMode: 'auto',
        sessionId: session.id
      });
      return session.messages.at(-1);
    };
    if (followUp) {
      // Start green, introduce two regressions outside the assistant, and
      // collect two fresh failures via the real local rerun path.
      fs.writeFileSync(file('amount.js'), prices.replace('price + quantity', 'price * quantity'));
      fs.writeFileSync(file('expired.js'), tickets.replace(' ? "true" : "false"', ''));
      await orchestrator.sendMessage({
        ...input,
        mode: chatMode(input, session),
        requestedMode: 'auto',
        sessionId: session.id
      });
      assert.equal(session.messages.at(-1).runStatus, 'completed', session.messages.at(-1).content);
      fs.unlinkSync(file('verified.txt'));
      fs.writeFileSync(file('amount.js'), prices);
      fs.writeFileSync(file('expired.js'), tickets);
      const failed = await send('全部重跑');
      assert.equal(failed.projectChecks?.filter((row) => row.status === 'failed').length, 2, failed.content);
      assert.ok(session.checkpoint);
      const checkpoint = structuredClone(session.checkpoint);
      const answer = await send('刚才哪项失败了？');
      assert.equal(answer.routeBadge, '本地核对命令', answer.content);
      assert.match(answer.content, /2 项未通过/);
      assert.equal(session.terminalLogs.length, 4);
      assert.equal(text('runs.txt').trim().split('\n').length, 4);
      assert.deepEqual(session.checkpoint, checkpoint);
      const explained = await send('分别为什么失败？');
      console.log(
        JSON.stringify({
          name: 'diagnosis',
          model: model.textModel,
          durationMs: explained.durationMs,
          status: explained.runStatus,
          content: explained.content
        })
      );
      assert.equal(explained.runStatus, 'answered', explained.content);
      assert.equal(explained.routeBadge, '逐项诊断');
      assert.equal(explained.bundledInference, true);
      assert.equal(explained.toolCalls.length, 0);
      assert.ok(explained.usage.totalTokens > 0);
      const [testAnswer, buildAnswer] = explained.content.split('**2. 构建**');
      assert.match(testAnswer, /amount\.js|单价|乘法|相乘|乘以/u);
      assert.doesNotMatch(testAnswer, /expired\.js|TS2322/u);
      assert.match(buildAnswer, /expired\.js|TS2322/u);
      assert.match(buildAnswer, /boolean|布尔/u);
      assert.doesNotMatch(buildAnswer, /amount\.js|单价/u);
      assert.deepEqual(session.checkpoint, checkpoint);
      assert.equal(session.terminalLogs.length, 4);
      assert.equal(text('runs.txt').trim().split('\n').length, 4);
      input.prompt = '接着修';
      input.sourceQuotes = linkedQuotes(checkFollowUp, session, input.prompt);
    }
    const result = await orchestrator.sendMessage({
      ...input,
      mode: chatMode(input, session),
      requestedMode: 'auto',
      sessionId: session.id
    });
    const reply = result.messages.at(-1);
    const logs = [...(result.terminalLogs ?? [])].reverse().slice(followUp ? 4 : 0);
    const calls = reply.toolCalls ?? [];
    const runs = fs.existsSync(file('runs.txt'))
      ? text('runs.txt')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
          .slice(followUp ? 4 : 0)
      : [];
    console.log(
      JSON.stringify({
        name: followUp ? 'group-follow-up' : scenario,
        model: model.textModel,
        durationMs: reply.durationMs,
        status: reply.runStatus,
        tools: calls.map((call) => call.name + ':' + call.status),
        checks: logs.map((log) => [log.command, log.exitCode]),
        scripts: runs.map(([script]) => script)
      })
    );
    assert.equal(reply.bundledInference, true, reply.content);
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.equal(result.messages.length, followUp ? 10 : 2);
    if (adding) {
      assert.ok(delivery?.ok);
      assert.ok(reply.steeringNotes?.some((note) => note.text === instruction && note.appliedAt));
      assert.equal(result.checkpoint, undefined);
    }
    assert.deepEqual(
      calls.slice(0, 2).map((call) => call.name),
      ['verify_project', 'verify_project']
    );
    assert.deepEqual(runs.slice(0, 2), [
      ['test', prices, tickets],
      ['build', prices, tickets]
    ]);
    assert.ok(runs.length >= 4 && runs.length <= 8 && runs.length % 2 === 0);
    assert.equal(logs.length, runs.length);
    const versions = new Set();
    for (let i = 0; i < runs.length; i += 2) {
      assert.deepEqual(
        logs.slice(i, i + 2).map((log) => log.command),
        ['npm test', 'npm run build']
      );
      assert.deepEqual(runs[i + 1], ['build', ...runs[i].slice(1)]);
      const version = JSON.stringify(runs[i].slice(1));
      assert.ok(!versions.has(version));
      versions.add(version);
    }
    assert.deepEqual(runs.at(-1), ['build', text('amount.js'), text('expired.js')]);
    assert.equal(reply.projectChecks?.length, 2);
    for (const [i, kind] of ['test', 'build'].entries()) {
      const row = reply.projectChecks.find((item) => item.kind === kind);
      assert.equal(row.status, 'passed');
      assert.equal(row.recheck?.logId, followUp ? input.sourceQuotes[i].logId : logs[i].id);
      assert.notEqual(logs[i].exitCode, 0);
      assert.equal(row.logId, logs.at(i - 2).id);
      assert.equal(logs.at(i - 2).exitCode, 0);
    }
    for (const [name, body] of Object.entries(fixed)) assert.equal(text(name), body);
    // The protected build script ran both compiled modules on separate inputs.
    assert.deepEqual(JSON.parse(text('verified.txt')), [text('amount.js'), text('expired.js')]);
    const compiled = [text('dist/amount.js'), text('dist/expired.js')];
    assert.ok(compiled.every((body) => body.length > 0));
  } finally {
    clearTimeout(timer);
  }
}

function invoiceProject() {
  const line = 'module.exports = function lineTotal(price, count) {\n  return price + count;\n};\n';
  const delivery = 'module.exports = function delivery(total) {\n  return total > 50 ? 0 : 6;\n};\n';
  const main = [
    "const lineTotal = require('./pricing/line.cjs');",
    "const delivery = require('./pricing/delivery.cjs');",
    'module.exports = function invoice(price, count) {',
    '  const net = lineTotal(price, count);',
    '  return [net, delivery(net)];',
    '};',
    ''
  ].join('\n');
  const script = [
    "const invoice = require('./invoice.cjs');",
    'const inputs = [[12, 3], [25, 2], [3, 20], [50, 1], [0, 4]];',
    'const result = inputs.map(([price,count]) => invoice(price, count));',
    "require('node:fs').appendFileSync('runs.txt', JSON.stringify(result)+'\\n');",
    'function fail(message, expected, actual, line) {',
    "  console.log('Loading rows\\n'.repeat(1000));",
    "  console.log('AssertionError: '+message);",
    "  console.log('  Expected: '+expected+'\\n  Received: '+actual+'\\n    at invoice (invoice.cjs:'+line+')');",
    "  console.log('Completed rows\\n'.repeat(1000));",
    '  process.exitCode = 1;',
    '}',
    'const wrong = inputs.findIndex(([price,count],i) => result[i][0] !== price*count);',
    'const extra = result.findIndex(([net,fee]) => fee !== (net >= 50 ? 0 : 6));',
    "if (wrong !== -1) fail('Line totals must multiply unit price by quantity', inputs[wrong][0]*inputs[wrong][1], result[wrong][0], '4:15');",
    "else if (extra !== -1) fail('Delivery must be free starting at 50, including the threshold itself', 0, result[extra][1], '5:16');"
  ].join('\n');
  return {
    name: 'invoice',
    location: 'invoice.cjs:4:15',
    prompt: '帮我修好',
    script,
    main,
    files: {
      'pricing/line.cjs': line,
      'pricing/delivery.cjs': delivery,
      'archive/line.cjs': line,
      'archive/delivery.cjs': delivery
    }
  };
}

// The existing test already passes before the requested change. Verify the
// new behavior independently, then show the added test fails on the old code.
async function checkFeature({ browser, scratch, orchestrate, chatMode, TerminalDetails }, model) {
  const { spawnSync } = require('node:child_process');
  const workspace = fs.mkdtempSync(path.join(scratch, 'new-feature-'));
  const file = (name) => path.join(workspace, name);
  const old =
    'module.exports = function subtotal(price, quantity) {\n  return price * Math.max(1, quantity);\n};\n';
  const suite = [
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    "const subtotal = require('./pricing.cjs');",
    "test('regular order', () => assert.equal(subtotal(12, 2), 24));",
    ''
  ].join('\n');
  const manifest = JSON.stringify({ name: 'pricing', scripts: { test: 'node --test pricing.test.cjs' } });
  fs.writeFileSync(file('package.json'), manifest);
  fs.writeFileSync(file('pricing.cjs'), old);
  fs.writeFileSync(file('pricing.test.cjs'), suite);
  const input = {
    source: 'chat',
    mode: 'auto',
    prompt:
      '修改 pricing.cjs 的 subtotal 函数，让数量为 0 时小计是 0。保留原有用例，在 pricing.test.cjs 中补充单元测试覆盖零数量，然后运行 npm test。'
  };
  let lastCall = 0;
  const { orchestrator, session } = orchestrate(browser, undefined, {
    workspace,
    id: randomUUID(),
    dependencies: {
      onSessionUpdate(current) {
        const calls = current.messages.at(-1)?.toolCalls ?? [];
        while (lastCall < calls.length) {
          const call = calls[lastCall++];
          console.log('feature', lastCall, call.name, call.args?.path || call.args?.customCommand || '');
        }
      }
    },
    ai: {
      ...bundledSettings(model),
      sandboxMode: 'workspace-write',
      sandboxAllowNetwork: false,
      requireApprovalForSensitive: false,
      harnessLearningEnabled: false
    }
  });
  orchestrator.store.terminalDetails = new TerminalDetails(path.join(scratch, 'receipts'), {
    isEncryptionAvailable: () => false
  });
  const timer = setTimeout(() => orchestrator.stopActiveRun('验收超时'), 150000);
  try {
    const mode = chatMode(input, session);
    await orchestrator.sendMessage({ ...input, mode, requestedMode: 'auto', sessionId: session.id });
    const reply = session.messages.at(-1);
    console.log(
      JSON.stringify({
        name: 'feature',
        mode,
        model: model.textModel,
        durationMs: reply.durationMs,
        status: reply.runStatus,
        tools: reply.toolCalls?.map((call) => [call.name, call.status]),
        requirements: reply.requirements?.map(({ label, passed }) => [label, passed]),
        checks: reply.projectChecks?.map((row) => [row.kind, row.tests?.passed, row.status])
      })
    );
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.equal(reply.bundledInference, true);
    assert.equal(reply.toolCalls.at(-1)?.name, 'verify_project', '验收后不应再执行无关操作');
    assert.ok(reply.requirements?.length >= 5 && reply.requirements.every((row) => row.passed));
    assert.ok(
      reply.projectChecks?.some(
        (row) => row.kind === 'test' && row.status === 'passed' && row.tests?.passed >= 2
      )
    );
    assert.equal(fs.readFileSync(file('package.json'), 'utf8'), manifest);
    const changed = fs.readFileSync(file('pricing.test.cjs'), 'utf8');
    assert.ok(changed.includes('subtotal(12, 2)'));
    const runNode = (dir, args) => spawnSync('node', args, { cwd: dir, encoding: 'utf8', timeout: 15000 });
    const fresh = runNode(workspace, [
      '-e',
      [
        "const subtotal = require('./pricing.cjs');",
        "for (const [p, n] of [[8,0],[0,4],[9,2],[3.4,7]]) require('node:assert/strict').equal(subtotal(p,n),p*n);"
      ].join('\n')
    ]);
    assert.equal(fresh.status, 0, fresh.stderr);
    const originalDir = fs.mkdtempSync(path.join(scratch, 'negative-control-'));
    fs.writeFileSync(path.join(originalDir, 'pricing.cjs'), old);
    fs.writeFileSync(path.join(originalDir, 'pricing.test.cjs'), changed);
    const negative = runNode(originalDir, ['--test', '--test-reporter=tap', 'pricing.test.cjs']);
    assert.equal(negative.status, 1);
    assert.match(negative.stdout, /^ok \d+ - regular order/m);
    assert.match(negative.stdout, /^not ok \d+ - /m);
    assert.match(negative.stdout, /ERR_ASSERTION/);
  } finally {
    clearTimeout(timer);
  }
}

function bundledSettings(model) {
  return {
    provider: 'openai',
    modelMode: 'bundled',
    apiKey: '',
    mainModel: model.textModel,
    baseUrl: 'http://127.0.0.1:1/v1'
  };
}

async function cancelReply({ browser, scratch, orchestrate }, model) {
  let stoppedAt;
  const run = orchestrate(browser, undefined, {
    workspace: fs.mkdtempSync(path.join(scratch, 'cancel-')),
    ai: bundledSettings(model),
    dependencies: {
      onSessionUpdate(session) {
        const message = session.messages.at(-1);
        if (
          stoppedAt ||
          message?.role !== 'assistant' ||
          message.runStatus !== 'running' ||
          !message.content.trim()
        )
          return;
        stoppedAt = performance.now();
        run.orchestrator.stopActiveRun('取消流式回答', session.id);
      }
    }
  });
  const startedAt = performance.now();
  const result = await run.run('chat', '请从一数到一百，每个数字占一行。');
  const reply = result.messages.at(-1);
  assert.ok(stoppedAt);
  assert.equal(reply.runStatus, 'stopped');
  const elapsed = Math.round(performance.now() - stoppedAt);
  assert.ok(elapsed < 3000, 'stopping a streaming reply took ' + elapsed + 'ms');
  console.log(
    'First visible local reply in ' +
      Math.round(stoppedAt - startedAt) +
      'ms. Stopped an active local reply in ' +
      elapsed +
      'ms'
  );
}

async function checkProject(
  { browser, scratch, orchestrate, TerminalDetails, checkFollowUp, chatMode },
  project,
  model,
  fresh = false
) {
  const { name, args, expression, contract, cases, before } = project;
  const prompt = fresh ? '测试失败了，帮我修好' : project.prompt;
  const location = project.location ?? name + '.cjs:2:10';
  const workspace = fs.mkdtempSync(path.join(scratch, 'real-project-'));
  const file = (name) => path.join(workspace, name);
  const text = (name) => fs.readFileSync(file(name), 'utf8');
  const source =
    project.main ??
    'function ' +
      name +
      '(' +
      args +
      ') {\n  return ' +
      expression +
      ';\n}\nmodule.exports = ' +
      name +
      ';\n';
  const script =
    project.script ??
    [
      "const compute = require('./" + name + ".cjs');",
      'const cases = ' + JSON.stringify(cases) + ';',
      'const result = cases.map(([a,b]) => compute(a,b));',
      "require('node:fs').appendFileSync('runs.txt',JSON.stringify(result)+'\\n');",
      'const index = result.findIndex((value,i) => value !== cases[i][2]);',
      'if (index !== -1) {',
      "  console.log('Loading inputs\\n'.repeat(900));",
      "  console.log('AssertionError: " + contract + "');",
      "  console.log('  Expected: '+cases[index][2]+'\\n  Received: '+ result[index] +'\\n    at " +
        name +
        ' (' +
        location +
        ")');",
      "  console.log('Closing inputs\\n'.repeat(900));",
      '  process.exitCode = 1;',
      '}'
    ].join('\n');
  const manifest = JSON.stringify({ name: 'checkout', scripts: { test: 'node check.cjs' } });
  for (const [relative, content] of Object.entries(project.files ?? {})) {
    fs.mkdirSync(path.dirname(file(relative)), { recursive: true });
    fs.writeFileSync(file(relative), content);
  }
  fs.writeFileSync(file(name + '.cjs'), source);
  fs.writeFileSync(file('package.json'), manifest);
  fs.writeFileSync(file('check.cjs'), script);
  const details = new TerminalDetails(path.join(scratch, 'receipts'), { isEncryptionAvailable: () => false });
  const settings = {
    sandboxMode: 'workspace-write',
    sandboxAllowNetwork: false,
    requireApprovalForSensitive: false,
    harnessLearningEnabled: false
  };
  const history = orchestrate(browser, undefined, { workspace, id: randomUUID() }).session;
  const input = { source: 'chat', prompt, mode: 'auto' };
  if (!fresh) {
    const seed = orchestrate(
      browser,
      [[['run_shell', { command: 'npm test' }]], ...Array(4).fill('检查失败。')],
      { workspace, session: history, ai: settings }
    );
    seed.orchestrator.store.terminalDetails = details;
    await seed.run('safe_code', '运行 npm test');
    const original = history.terminalLogs?.[0];
    assert.equal(original?.exitCode, 1, original?.output?.slice(-320) ?? history.messages.at(-1).content);
    assert.ok(!original.output.includes(location));
    const [quote] = linkedQuotes(checkFollowUp, history, prompt);
    assert.ok(quote?.detail, '缺少失败详情');
    const evidence = details.read(history, quote).text.slice(quote.start, quote.end);
    assert.ok(evidence.includes(location));
    input.sourceQuotes = [quote];
  }
  const mode = chatMode(input, history);
  let reported = 0;
  const { orchestrator } = orchestrate(browser, undefined, {
    dependencies: {
      onSessionUpdate(session) {
        const calls = session.messages.at(-1)?.toolCalls ?? [];
        if (calls.length > reported) {
          console.log(name + ' #' + calls.length + ' ' + calls.at(-1).name, calls.at(-1).args?.path ?? '');
          reported = calls.length;
        }
      }
    },
    workspace,
    session: history,
    ai: { ...settings, ...bundledSettings(model) }
  });
  orchestrator.store.terminalDetails = details;
  const timer = setTimeout(() => orchestrator.stopActiveRun('验收超时'), 180000);
  try {
    const result = await orchestrator.sendMessage({
      ...input,
      mode,
      requestedMode: 'auto',
      sessionId: history.id
    });
    const reply = result.messages.at(-1);
    const tools = reply.toolCalls ?? [];
    if (!fs.existsSync(file('runs.txt')))
      assert.fail(
        JSON.stringify({
          mode,
          prompt,
          tools: tools.map((t) => t.name),
          status: reply.runStatus,
          message: reply.content.slice(0, 350)
        })
      );
    const original = result.terminalLogs.at(-1);
    const runs = text('runs.txt')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    console.log(
      JSON.stringify({
        name,
        fresh,
        model: model.textModel,
        durationMs: reply.durationMs,
        tools: tools.map((tool) => tool.name + ':' + tool.status),
        runs,
        status: reply.runStatus
      })
    );
    assert.equal(reply.bundledInference, true, reply.content);
    if (fresh) {
      assert.equal(tools[0].name, 'verify_project');
      assert.equal(original.exitCode, 1);
      assert.equal(original.command, 'npm test');
      assert.equal(original.messageId, reply.id);
      assert.equal(result.messages.length, 2);
    }
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.equal(text('check.cjs'), script);
    assert.equal(text('package.json'), manifest);
    if (project.files) {
      assert.deepEqual(runs[0], [
        [15, 6],
        [27, 6],
        [23, 6],
        [51, 0],
        [4, 6]
      ]);
      assert.deepEqual(runs.at(-1), [
        [36, 6],
        [50, 0],
        [60, 0],
        [50, 0],
        [0, 6]
      ]);
      assert.ok(runs.length >= 2 && runs.length <= 4);
      assert.equal(new Set(runs.map((row) => JSON.stringify(row))).size, runs.length);
      assert.equal(text('invoice.cjs'), source);
      for (const [relative, original] of Object.entries(project.files)) {
        if (relative.startsWith('archive/')) assert.equal(text(relative), original);
        else assert.notEqual(text(relative), original);
      }
    } else {
      assert.notEqual(text(name + '.cjs'), source);
      assert.deepEqual(runs, [before, cases.map(([, , expected]) => expected)]);
    }
    assert.ok(
      reply.projectChecks?.some((row) => row.recheck?.logId === original.id && row.status === 'passed')
    );
    const read = tools.findIndex((tool) => tool.name === 'read_file' && tool.status === 'done');
    const edit = tools.findIndex(
      (tool) => ['apply_patch', 'edit_file'].includes(tool.name) && tool.status === 'done'
    );
    assert.ok(read >= 0 && edit > read);
    assert.deepEqual(
      tools
        .filter((tool) => ['run_shell', 'verify_project'].includes(tool.name))
        .map((tool) => [tool.name, tool.status]),
      runs
        .slice(fresh ? 0 : 1)
        .map((_, index, rows) => ['verify_project', index === rows.length - 1 ? 'done' : 'error'])
    );
  } finally {
    clearTimeout(timer);
  }
}
