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
    if (process.argv.includes('--fresh')) {
      await checkProject(deps, invoiceProject(), model, true);
      return;
    }
    if (!process.argv.includes('--cross-file')) {
      await cancelReply(deps, model);
      for (const project of projects) await checkProject(deps, project, model);
    }
    await checkProject(deps, invoiceProject(), model);
    if (!process.argv.includes('--cross-file')) await checkProject(deps, invoiceProject(), model, true);
  } finally {
    deps.stopOfflineModels();
  }
};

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
  const result = await run.run('chat', '请从一数到一百，每个数字占一行。');
  const reply = result.messages.at(-1);
  assert.ok(stoppedAt);
  assert.equal(reply.runStatus, 'stopped');
  const elapsed = Math.round(performance.now() - stoppedAt);
  assert.ok(elapsed < 3000, 'stopping a streaming reply took ' + elapsed + 'ms');
  console.log('Stopped an active local reply in ' + elapsed + 'ms');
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
    const match = checkFollowUp(history, prompt, 'auto');
    assert.ok(match?.range?.detail, match?.issue ?? '缺少失败详情');
    const quote = {
      kind: 'terminal',
      followUp: true,
      ...match.range,
      id: randomUUID(),
      digest: createHash('sha256').update(match.payload).digest('hex')
    };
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
