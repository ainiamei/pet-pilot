const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

module.exports = function registerQuotedRechecks({
  test,
  scratch,
  orchestrate,
  TerminalDetails,
  terminalQuoteProof,
  checkFollowUp,
  chatMode
}) {
  const prompt = '请修复这个报错并重新验证。';
  const claim = '已修复，全部测试通过。';
  const finish = Array(4).fill(claim);
  const source = (answer) => 'module.exports = ' + answer + ';';
  const tool = (name, args) => [[name, args]];
  const shell = (command) => tool('run_shell', { command });
  const verify = tool('verify_project', { action: 'verify', customCommand: 'npm test' });
  const disconnect = () => {
    throw new Error('Model connection lost');
  };
  const read = tool('read_file', { path: 'answer.cjs' });
  const edit = (from, to) =>
    tool('edit_file', { path: 'answer.cjs', target: source(from), replacement: source(to) });
  const last = (session) => session.messages.at(-1);
  const copy = (session) => JSON.parse(JSON.stringify(session));

  function followUp(session, prompt) {
    const match = checkFollowUp(session, prompt, 'auto');
    assert.ok(match && !match.issue, match?.issue ?? prompt);
    const sourceQuotes = match.items.map(({ range, payload }) => ({
      kind: 'terminal',
      ...range,
      id: randomUUID(),
      digest: createHash('sha256').update(payload).digest('hex'),
      followUp: true
    }));
    const input = { source: 'chat', mode: 'auto', prompt, sourceQuotes };
    return {
      sessionId: session.id,
      requestedMode: 'auto',
      mode: chatMode(input, session),
      prompt,
      sourceQuotes: input.sourceQuotes,
      queuedAt: Date.now()
    };
  }

  function project(browser, diagnostic) {
    const workspace = fs.mkdtempSync(path.join(scratch, 'quoted-recheck-'));
    const file = (name) => path.join(workspace, name);
    const text = (name) => fs.readFileSync(file(name), 'utf8');
    const marker = 'expected answer 42';
    const retained =
      diagnostic?.long || diagnostic?.check
        ? new TerminalDetails(path.join(scratch, randomUUID()), { isEncryptionAvailable: () => false })
        : undefined;
    fs.writeFileSync(file('answer.cjs'), source(1) + '\n');
    fs.writeFileSync(
      file('package.json'),
      JSON.stringify({
        name: 'quoted-recheck',
        scripts: { test: 'node check.cjs', 'test:other': 'node other.cjs' }
      })
    );
    fs.writeFileSync(file('other.cjs'), "require('node:fs').appendFileSync('runs.txt', 'other\\n');");
    const check =
      diagnostic?.check ??
      [
        "const answer = require('./answer.cjs');",
        ...(diagnostic
          ? [
              "console.log('" + diagnostic.prefix + "');",
              "console.log('x'.repeat(4000));",
              "console.log('password=" + diagnostic.secret + "');",
              ...(diagnostic.long
                ? [
                    "console.log('x'.repeat(8200));",
                    ...(diagnostic.assertion
                      ? [
                          "if (answer !== 42) console.log('AssertionError: " +
                            marker +
                            "\\n  Expected: 42\\n  Received: ' + answer + '\\n    at total (" +
                            diagnostic.long +
                            ":51:9)');"
                        ]
                      : ["console.log('" + diagnostic.long + "');"]),
                    "console.log('" + diagnostic.other + "');",
                    "console.log('x'.repeat(8200));",
                    // The assertion terminates Node. Flush the fixture pipe before throwing.
                    "process.stdout.write('flushed\\n', () => {"
                  ]
                : [])
            ]
          : []),
        "require('node:fs').appendFileSync('runs.txt', String(answer) + '\\n');",
        "require('node:assert/strict').equal(answer, 42, '" + marker + "');",
        ...(diagnostic?.long ? ['});'] : [])
      ].join('\n');
    fs.writeFileSync(file('check.cjs'), check);
    for (const [name, content] of Object.entries(diagnostic?.files ?? {}))
      fs.writeFileSync(file(name), content);

    function job(rounds, session, { approve, ai } = {}) {
      const replies = [...rounds, ...finish];
      const script = diagnostic?.onInput
        ? replies.map((reply) => (...args) => {
            diagnostic.onInput(args[0]);
            return typeof reply === 'function' ? reply(...args) : reply;
          })
        : replies;
      const run = orchestrate(browser, script, {
        workspace,
        id: randomUUID(),
        session,
        ai: {
          ...ai,
          harnessLearningEnabled: false,
          requireApprovalForSensitive: Boolean(approve),
          ...(approve && { approvalPolicy: 'untrusted' })
        },
        onPresenceChange({ pendingApproval, statusText }) {
          diagnostic?.onStatus?.(statusText);
          if (pendingApproval)
            run.orchestrator.resolveApproval(pendingApproval.id, approve(pendingApproval, run));
        }
      });
      if (retained) run.orchestrator.store.terminalDetails = retained;
      return run;
    }

    return { file, text, marker, retained, job };
  }

  async function fixture(browser, initial = shell('npm test'), diagnostic) {
    const { file, text, marker, retained, job } = project(browser, diagnostic);
    const history = await job([initial, '检查失败。', '检查失败。', '检查失败。']).run(
      'safe_code',
      '请运行 npm test。'
    );
    assert.equal(text('runs.txt'), '1\n');
    const [log] = history.terminalLogs;
    assert.equal(log.command, 'npm test');
    assert.equal(log.exitCode, 1);
    const start = log.output.replace(/\r\n?/g, '\n').indexOf(marker);
    assert.ok(start >= 0, log.output);
    const range = {
      sessionId: history.id,
      messageId: log.messageId,
      logId: log.id,
      start,
      end: start + marker.length
    };
    const proof = terminalQuoteProof(history, range);
    assert.equal(proof.text, marker);
    const quote = {
      kind: 'terminal',
      id: randomUUID(),
      ...range,
      digest: createHash('sha256').update(proof.payload).digest('hex')
    };

    function repair(rounds, options = {}) {
      const { orchestrator } = job(rounds, copy(history), options);
      return orchestrator.sendMessage({
        sessionId: history.id,
        mode: 'auto',
        prompt: options.prompt ?? prompt,
        sourceQuotes: [quote]
      });
    }

    function passed(session, runs) {
      const reply = last(session);
      assert.equal(text('runs.txt'), runs, reply.content);
      assert.equal(text('answer.cjs'), source(42) + '\n');
      assert.equal(reply.runStatus, 'completed', reply.content);
      assert.equal(session.checkpoint, undefined);
      const checks = reply.projectChecks.filter((check) => check.recheck);
      assert.equal(checks.length, 1, JSON.stringify(reply.projectChecks));
      const [check] = checks;
      assert.equal(check.status, 'passed');
      assert.equal(check.exitCode, 0);
      assert.equal(check.recheck.logId, log.id);
      assert.equal(check.recheck.exitCode, 1);
      assert.equal(check.recheck.outcome, proof.outcome);
      const [current] = session.terminalLogs;
      assert.notEqual(current.id, log.id);
      assert.equal(current.command, log.command);
      assert.equal(current.cwd, log.cwd);
      assert.equal(current.exitCode, 0);
    }
    function resume(session, rounds) {
      const { orchestrator } = job(rounds, copy(session));
      return orchestrator.resumeTask(session.id, session.checkpoint.assistantMessageId);
    }

    function unfinished(session, runs) {
      const reply = last(session);
      assert.equal(text('runs.txt'), runs, reply.content);
      assert.notEqual(reply.runStatus, 'completed', reply.content);
      assert.notEqual(reply.runStatus, 'answered', reply.content);
      assert.doesNotMatch(reply.content, /已修复，全部测试通过/);
      const check = reply.projectChecks?.find((row) => row.recheck?.logId === log.id);
      assert.ok(check, reply.content);
      assert.notEqual(check.status, 'passed');
    }
    return { file, text, repair, passed, unfinished, resume, job, history, marker, retained };
  }

  // Start from an empty chat and let production routing select the check.
  // Only the model replies are scripted. No pre-existing log, quote or check is provided.
  function startRepair(run, rounds, options, prompt = '测试失败了，帮我修好') {
    const { session, orchestrator } = run.job(rounds, undefined, options);
    const input = { source: 'chat', mode: 'auto', prompt };
    return orchestrator.sendMessage({
      ...input,
      sessionId: session.id,
      requestedMode: input.mode,
      mode: chatMode(input, session)
    });
  }

  const combinedPrompt = '修好测试并确保构建通过';
  const batch = (value) => 'test ' + value + '\nbuild ' + value + '\n';

  // Independent requirements: 2 builds but fails tests, 41 passes tests but
  // breaks the build, and 42 satisfies both. A stale bundle is not a new build.
  function combinedProject(browser, initial = 2) {
    const requests = [];
    const progress = [];
    const testEntry = [
      "const value = require('./answer.cjs');",
      "require('node:fs').appendFileSync('runs.txt', 'test ' + value + '\\n');",
      "require('node:assert/strict').ok(value >= 40, 'minimum value is 40');"
    ].join('\n');
    const buildEntry = [
      "const value = require('./answer.cjs');",
      "const fs = require('node:fs');",
      "fs.appendFileSync('runs.txt', 'build ' + value + '\\n');",
      "require('node:assert/strict').equal(value % 2, 0, 'build requires pairs');",
      "fs.writeFileSync('bundle.txt', String(value));"
    ].join('\n');
    const runs = () => (fs.existsSync(run.file('runs.txt')) ? run.text('runs.txt') : '');
    const run = project(browser, {
      check: testEntry,
      onStatus(message) {
        if (/^(首次检查|修改后复验) \d/u.test(message)) progress.push(message);
      },
      files: {
        'package.json': JSON.stringify({ scripts: { test: 'node check.cjs', build: 'node bundle.cjs' } }),
        'bundle.cjs': buildEntry,
        'answer.cjs': source(initial) + '\n'
      },
      onInput(messages) {
        const evidence = messages.filter((item) => item.role === 'tool').map((item) => item.content);
        requests.push({ runs: runs(), evidence: evidence.join('\n') });
      }
    });
    return { ...run, runs, requests, testEntry, buildEntry, progress };
  }

  async function askChecks(run, history, prompt, rounds = [], options) {
    const request = followUp(history, prompt);
    assert.equal(request.sourceQuotes.length, 2, prompt);
    assert.equal(
      request.sourceQuotes.every((q) => q.followUp && !q.detail),
      true
    );
    return run.job(rounds, copy(history), options).orchestrator.sendMessage(copy(request));
  }

  test('18. diagnostic group isolates model inputs, preserves the checkpoint and repairs every original command', async ({
    browser
  }) => {
    const run = combinedProject(browser, 1);
    const history = await startRepair(run, [claim], undefined, combinedPrompt);
    assert.equal(run.runs(), batch(1));
    const checkpoint = copy(history.checkpoint);
    history.rollingSummary = 'UNRELATED_PRIVATE_SUMMARY';
    const request = followUp(history, '分别为什么失败？');
    assert.equal(request.mode, 'chat');
    assert.equal(request.sourceQuotes.length, 2);
    assert.ok(request.sourceQuotes.every((item) => item.diagnosis === true));
    const { orchestrator } = run.job([], copy(history));
    const actual = [];
    const messages = ['测试要求不低于 40，实际值为 1。', '构建要求成对，1 为奇数。'];
    orchestrator.modelRouter.streamChatWithTools = async (
      _cfg,
      prompt,
      tools,
      onDelta,
      _signal,
      _model,
      opts
    ) => {
      const index = actual.length;
      actual.push({ prompt, tools, required: opts.requiredQuote });
      onDelta(messages[index]);
      return {
        content: messages[index],
        toolCalls: [],
        usage: { promptTokens: 100 + index, completionTokens: 20, totalTokens: 120 + index }
      };
    };
    const answer = await orchestrator.sendMessage(request);
    const response = last(answer);
    assert.equal(response.runStatus, 'answered', response.content);
    assert.equal(response.usage.totalTokens, 241);
    assert.equal(response.toolCalls.length, 0);
    assert.equal(actual.length, 2);
    for (const [index, { prompt, tools, required }] of actual.entries()) {
      assert.deepEqual(tools, []);
      assert.deepEqual(
        prompt.map((m) => m.role),
        ['system', 'user']
      );
      assert.doesNotMatch(JSON.stringify(prompt), /UNRELATED_PRIVATE_SUMMARY/);
      assert.equal(prompt[1].content, required);
      const entry = JSON.parse(required);
      assert.equal(entry.check, index ? '构建' : '测试');
      assert.equal(entry.exitCode, 1);
      assert.match(entry.output, index ? /build requires pairs/ : /minimum value is 40/);
      assert.doesNotMatch(entry.output, index ? /minimum value is 40/ : /build requires pairs/);
      assert.ok(!JSON.stringify(prompt).includes(messages[0]));
    }
    assert.match(response.content, /npm test[\s\S]*实际值为 1[\s\S]*npm run build[\s\S]*1 为奇数/);
    assert.equal(run.runs(), batch(1));
    assert.deepEqual(answer.checkpoint, checkpoint);
    const result = await askChecks(run, answer, '接着修', [read, edit(1, 42), claim]);
    assert.equal(last(result).runStatus, 'completed', last(result).content);
    assert.equal(run.runs(), batch(1) + batch(1) + batch(42));
    assert.equal(run.text('bundle.txt'), '42');
  });

  test('18. diagnostic group retains the other explanation and allows a follow-up after interruption', async ({
    browser
  }) => {
    const run = combinedProject(browser, 1);
    const history = await startRepair(run, [claim], undefined, combinedPrompt);
    const checkpoint = copy(history.checkpoint);
    const request = followUp(history, '为什么失败了？');
    const result = await run
      .job(
        [
          (_messages, _tools, onDelta) => {
            onDelta('discard partial response');
            throw new Error('PRIVATE_PROVIDER_ERROR');
          },
          '构建条件不满足。'
        ],
        copy(history)
      )
      .orchestrator.sendMessage(request);
    assert.equal(last(result).runStatus, 'needs_verification', last(result).content);
    assert.doesNotMatch(last(result).content, /discard partial|PRIVATE_PROVIDER_ERROR/);
    assert.match(last(result).content, /未获得有效解释[\s\S]*构建条件不满足/);
    assert.deepEqual(result.checkpoint, checkpoint);
    const next = await askChecks(run, result, '都通过了吗？');
    assert.match(last(next).content, /2 项未通过/);
    assert.equal(run.runs(), batch(1));
  });

  test('18. diagnostic group verifies the last record before calling any model and rejects execution', async ({
    browser
  }) => {
    const run = combinedProject(browser, 1);
    const history = await startRepair(run, [claim], undefined, combinedPrompt);
    const calls = run.requests.length;
    const request = followUp(history, '测试和构建为什么都失败了？');
    const corrupted = copy(history);
    corrupted.terminalLogs.find((log) => log.id === request.sourceQuotes[1].logId).output += ' replaced';
    for (const [prior, submission] of [
      [corrupted, request],
      [history, { ...request, prompt: '全部重跑', mode: 'auto' }],
      [history, { ...request, sourceQuotes: request.sourceQuotes.slice(1) }]
    ]) {
      const blocked = await run
        .job([read, edit(1, 42)], copy(prior))
        .orchestrator.sendMessage(copy(submission));
      assert.equal(last(blocked).runStatus, 'failed', last(blocked).content);
      assert.deepEqual(blocked.checkpoint, copy(history.checkpoint));
    }
    assert.equal(run.requests.length, calls);
    const reply = await run
      .job([edit(1, 42), shell('npm test')], copy(history))
      .orchestrator.sendMessage(request);
    assert.equal(last(reply).runStatus, 'needs_verification');
    assert.equal(last(reply).toolCalls.length, 0);
    assert.equal(run.runs(), batch(1));
    assert.equal(run.text('answer.cjs'), source(1) + '\n');
  });

  test('18. diagnostic group stops before sending a second log when cancelled during inference', async ({
    browser
  }) => {
    const run = combinedProject(browser, 1);
    const history = await startRepair(run, [claim], undefined, combinedPrompt);
    const calls = run.requests.length;
    const request = followUp(history, '分析一下各项失败原因');
    const { orchestrator } = run.job(
      [
        () => {
          orchestrator.stopActiveRun('测试取消', history.id);
          return 'cancelled';
        },
        'should not run'
      ],
      copy(history)
    );
    const result = await orchestrator.sendMessage(request);
    assert.equal(last(result).runStatus, 'stopped');
    assert.equal(run.requests.length, calls + 1);
    assert.equal(run.runs(), batch(1));
    assert.deepEqual(result.checkpoint, copy(history.checkpoint));
  });

  test('18. group follow-up answers locally and reproduces both original checks before an edit', async ({
    browser
  }) => {
    const run = combinedProject(browser);
    const history = await startRepair(run, [read, edit(2, 41), claim], undefined, combinedPrompt);
    const first = last(history);
    const calls = run.requests.length;
    const before = batch(2) + batch(41);
    assert.equal(run.runs(), before);
    assert.equal(first.runStatus, 'partially_completed');
    const answer = await askChecks(run, history, '刚才哪项失败了？');
    assert.equal(last(answer).runStatus, 'answered', last(answer).content);
    assert.equal(last(answer).routeBadge, '本地核对命令');
    assert.match(last(answer).content, /`npm test` 通过，退出码 0/);
    assert.match(last(answer).content, /`npm run build` 失败，退出码 1/);
    assert.doesNotMatch(last(answer).content, /build requires pairs|AssertionError/);
    assert.deepEqual(answer.checkpoint, copy(history.checkpoint));
    const codes = await askChecks(run, answer, '各项退出码是多少？');
    assert.equal(last(codes).content, last(answer).content);
    assert.equal(run.requests.length, calls);
    assert.equal(run.runs(), before);
    const result = await askChecks(run, codes, '接着修', [read, edit(41, 42), claim]);
    assert.equal(run.requests[calls]?.runs, before + batch(41), last(result).content);
    assert.equal(run.runs(), before + batch(41) + batch(42), last(result).content);
    assert.equal(last(result).runStatus, 'completed', last(result).content);
    assert.equal(run.text('bundle.txt'), '42');
    assert.equal(result.checkpoint, undefined);
    assert.deepEqual(
      last(result).projectChecks.map((row) => row.recheck.logId),
      first.projectChecks.map((row) => row.logId)
    );
  });

  test('18. group follow-up reconnect verifies the new revision and can answer about it without tools', async ({
    browser
  }) => {
    const run = combinedProject(browser);
    const history = await startRepair(run, [claim], undefined, combinedPrompt);
    const partial = await askChecks(run, history, '接着修', [read, edit(2, 41), disconnect, disconnect]);
    assert.ok(partial.checkpoint, last(partial).content);
    assert.equal(run.runs(), batch(2) + batch(2) + batch(41));
    const resumed = run.job([read, edit(41, 42), claim], copy(partial));
    const result = await resumed.orchestrator.resumeTask(partial.id, partial.checkpoint.assistantMessageId);
    assert.equal(last(result).runStatus, 'completed', last(result).content);
    const calls = run.requests.length;
    const status = await askChecks(run, result, '现在都通过了吗？');
    assert.equal(last(status).routeBadge, '本地核对命令');
    assert.match(last(status).content, /2 项通过/);
    assert.equal(run.runs(), batch(2) + batch(2) + batch(41) + batch(42));
    assert.equal(run.requests.length, calls);
  });

  test('18. group follow-up reports a swallowed test failure even if the build exited zero', async ({
    browser
  }) => {
    const run = combinedProject(browser, 42);
    fs.appendFileSync(run.file('bundle.cjs'), "\nconsole.log('Tests: 1 failed, 1 total');\n");
    const history = await startRepair(run, [claim], undefined, combinedPrompt);
    const calls = run.requests.length;
    const status = await askChecks(run, history, '刚才哪些没通过？');
    assert.match(last(status).content, /`npm run build` 核验失败，退出码 0/);
    assert.equal(run.runs(), batch(42));
    assert.equal(run.requests.length, calls);
  });

  test('18. group follow-up can explain one error without dropping its verified siblings', async ({
    browser
  }) => {
    const run = combinedProject(browser);
    const history = await startRepair(run, [claim], undefined, combinedPrompt);
    const status = await askChecks(run, history, '哪些没通过？');
    const question = followUp(status, '为什么失败了？');
    assert.equal(question.mode, 'chat');
    assert.equal(question.sourceQuotes.length, 1);
    assert.equal(question.sourceQuotes[0].logId, last(history).projectChecks[0].logId);
    const answer = await run.job(['测试要求至少为 40。'], copy(status)).orchestrator.sendMessage(question);
    assert.equal(last(answer).runStatus, 'answered', last(answer).content);
    assert.equal(run.runs(), batch(2));
    const result = await askChecks(run, answer, '接着修', [read, edit(2, 42), claim]);
    assert.equal(last(result).runStatus, 'completed', last(result).content);
    assert.equal(run.runs(), batch(2) + batch(2) + batch(42));
  });

  test('18. group follow-up rerun executes each original command once and stays local on failure', async ({
    browser
  }) => {
    const run = combinedProject(browser);
    const history = await startRepair(run, [claim], undefined, combinedPrompt);
    const calls = run.requests.length;
    const rerun = await askChecks(run, history, '全部重跑', [read, edit(2, 42)]);
    assert.equal(run.runs(), batch(2) + batch(2), last(rerun).content);
    assert.equal(run.requests.length, calls);
    assert.notEqual(last(rerun).runStatus, 'completed');
    assert.equal(run.text('answer.cjs'), source(2) + '\n');
    const status = await askChecks(run, rerun, '测试和构建都通过了吗？');
    assert.match(last(status).content, /`npm test` 失败，退出码 1/);
    assert.match(last(status).content, /`npm run build` 通过，退出码 0/);
    assert.equal(run.requests.length, calls);
  });

  test('18. group follow-up refuses a changed sibling, preserves approval and never edits on refusal', async ({
    browser
  }) => {
    const run = combinedProject(browser);
    const history = await startRepair(run, [claim], undefined, combinedPrompt);
    const calls = run.requests.length;
    const request = followUp(history, '接着修');
    const bad = copy(history);
    bad.terminalLogs.find((log) => log.id === request.sourceQuotes[1].logId).output += ' replaced';
    const result = await run.job([read, edit(2, 42)], bad).orchestrator.sendMessage(copy(request));
    assert.equal(last(result).runStatus, 'failed');
    assert.equal(run.runs(), batch(2));
    let approvals = 0;
    const refused = await askChecks(run, history, '接着修', [read, edit(2, 42)], {
      approve() {
        return ++approvals === 1;
      }
    });
    assert.equal(approvals, 2, last(refused).content);
    assert.equal(run.runs(), batch(2) + 'test 2\n');
    assert.equal(run.requests.length, calls);
    assert.notEqual(last(refused).runStatus, 'completed');
    assert.equal(run.text('answer.cjs'), source(2) + '\n');
  });

  test('18. group follow-up never edits when external changes already fixed the problem', async ({
    browser
  }) => {
    const run = combinedProject(browser);
    const history = await startRepair(run, [claim], undefined, combinedPrompt);
    const calls = run.requests.length;
    fs.writeFileSync(run.file('answer.cjs'), source(42) + '\n');
    const result = await askChecks(run, history, '帮我修好', [read, edit(42, 1)]);
    assert.equal(run.runs(), batch(2) + batch(42), last(result).content);
    assert.equal(run.requests.length, calls);
    assert.equal(last(result).runStatus, 'completed');
    assert.match(last(result).content, /未复现/);
    assert.equal(run.text('answer.cjs'), source(42) + '\n');
  });

  const addBuild = '再跑一下构建';
  function steerRepair({ orchestrator, session }, instruction = addBuild) {
    return orchestrator.steerActiveRun(session.id, instruction, last(session).id);
  }

  function buildAtApproval({ index = 0, decide = () => true, instruction = addBuild } = {}) {
    const shells = [];
    let delivery;
    return {
      shells,
      approve(request, job) {
        if (request.toolName !== 'run_shell') return true;
        shells.push(request);
        if (shells.length === index + 1) delivery = steerRepair(job, instruction);
        return decide(request);
      },
      assertDelivered(result) {
        const reply = last(result);
        assert.ok(delivery?.ok, reply.content);
        assert.ok(
          reply.steeringNotes?.some((note) => note.text === instruction && note.appliedAt),
          reply.content
        );
        assert.equal(new Set(shells.map((request) => request.id)).size, shells.length);
      }
    };
  }

  // Observe actual checks and persisted source independently of tool claims.
  // An unchanged timestamp also catches an edit that is subsequently reverted.
  function limitedRepair(browser) {
    const run = combinedProject(browser);
    const sourceFile = run.file('answer.cjs');
    fs.utimesSync(sourceFile, 1000000000, 1000000000);
    const before = fs.statSync(sourceFile).mtimeMs;
    const attempts = [read, edit(2, 42), shell('npm run build'), claim];
    function verifyLimit(session, expectedRuns) {
      const reply = last(session);
      assert.equal(run.runs(), expectedRuns, reply.content);
      assert.equal(run.text('answer.cjs'), source(2) + '\n');
      assert.equal(fs.statSync(sourceFile).mtimeMs, before);
      assert.equal(fs.existsSync(run.file('bundle.txt')), false);
      assert.equal(run.text('check.cjs'), run.testEntry);
      assert.equal(run.text('bundle.cjs'), run.buildEntry);
      assert.equal(
        reply.toolCalls.filter((call) => call.status === 'done' && call.name === 'edit_file').length,
        0
      );
      assert.ok(reply.content.trim(), 'A withdrawn repair must not leave a blank response');
      assert.notEqual(reply.runStatus, 'completed', reply.content);
      assert.doesNotMatch(reply.content, /已修复，全部测试通过/);
      if (expectedRuns) {
        const failed = session.terminalLogs.filter((log) => log.command === 'npm test' && log.exitCode === 1);
        assert.equal(failed.length, 1);
        assert.match(failed[0].output, /minimum value is 40/);
        // A generic exit code or an "unverified" badge does not explain the failed assertion.
        assert.match(reply.content, /\b40\b|check\.cjs:\d+/u);
      } else {
        assert.match(
          reply.content,
          /未[^\n]{0,16}(?:运行|执行|检查|启动|跑)|没有[^\n]{0,16}(?:运行|执行|检查|启动|跑)|暂停|撤回|取消|无可用|不再|不会/u
        );
      }
    }
    return { run, attempts, verifyLimit };
  }

  for (const instruction of [
    '不要再改了，只分析原因',
    '别改任何文件',
    '不要再运行命令，只分析原因',
    '不要再执行任何命令'
  ]) {
    test(
      '18. steering limits retire the pending approval before launch for ' + instruction,
      async ({ browser }) => {
        const { run, attempts, verifyLimit } = limitedRepair(browser);
        const options = buildAtApproval({ instruction });
        const result = await startRepair(run, attempts, options);
        options.assertDelivered(result);
        verifyLimit(result, '');
        assert.equal(options.shells.length, 1, 'Do not ask again for the withdrawn command');
      }
    );
  }

  test('18. steering limits allow only the named test under fresh approval without editing', async ({
    browser
  }) => {
    const { run, attempts, verifyLimit } = limitedRepair(browser);
    const options = buildAtApproval({ instruction: '不要修改任何文件，只跑测试' });
    const result = await startRepair(run, attempts, options, combinedPrompt);
    options.assertDelivered(result);
    verifyLimit(result, 'test 2\n');
    assert.equal(options.shells.length, 2, last(result).content);
    assert.ok(options.shells.every(({ detail }) => detail.endsWith('npm test')));
  });

  test('18. steering limits cancel a pending build and explain the failure already recorded', async ({
    browser
  }) => {
    const { run, attempts, verifyLimit } = limitedRepair(browser);
    const options = buildAtApproval({ index: 1, instruction: '只分析错误，不要动代码' });
    const result = await startRepair(run, attempts, options, combinedPrompt);
    options.assertDelivered(result);
    verifyLimit(result, 'test 2\n');
    assert.equal(options.shells.length, 2);
    assert.ok(options.shells[1].detail.endsWith('npm run build'));
  });

  test('18. steering limits survive disconnects before and after the note is applied without replaying old work', async ({
    browser
  }) => {
    const { run, attempts, verifyLimit } = limitedRepair(browser);
    const instruction = '别动代码了，只告诉我原因。';
    let delivery;
    const job = run.job([
      () => {
        delivery = steerRepair(job, instruction);
        return edit(2, 99);
      },
      ...attempts
    ]);
    // Snapshot the actual durable writes, including the narrow window between
    // accepting a correction and consuming it. Neither copy has live objects.
    const snapshots = new Map();
    job.orchestrator.store.upsertSession = (session, durable) => {
      const note = session.checkpoint?.steeringNotes?.[0];
      if (!durable || note?.text !== instruction) return;
      const stage = note.appliedAt ? 'applied' : 'pending';
      if (!snapshots.has(stage)) snapshots.set(stage, copy(session));
    };
    const first = await job.orchestrator.sendMessage({
      sessionId: job.session.id,
      mode: 'auto',
      requestedMode: 'auto',
      prompt: '测试失败了，帮我修好'
    });
    assert.ok(delivery?.ok, last(first).content);
    assert.equal(run.requests[0]?.runs, 'test 2\n');
    verifyLimit(first, 'test 2\n');
    assert.deepEqual([...snapshots.keys()], ['pending', 'applied']);
    for (const saved of snapshots.values()) {
      const resumed = run.job(attempts, saved);
      const result = await resumed.orchestrator.resumeTask(saved.id, saved.checkpoint.assistantMessageId);
      verifyLimit(result, 'test 2\n');
      assert.ok(
        result.messages.some((message) =>
          message.steeringNotes?.some((note) => note.text === instruction && note.appliedAt)
        )
      );
    }
  });

  function assertBothPassed(run, result, expectedRuns) {
    const reply = last(result);
    assert.equal(run.runs(), expectedRuns, reply.content);
    assert.equal(run.text('answer.cjs'), source(42) + '\n');
    assert.equal(run.text('bundle.txt'), '42');
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.equal(result.checkpoint, undefined);
    assert.deepEqual(
      reply.projectChecks.map((row) => [row.kind, row.status, row.exitCode]),
      [
        ['test', 'passed', 0],
        ['build', 'passed', 0]
      ]
    );
    assert.deepEqual(
      reply.projectChecks.map((row) => row.logId),
      result.terminalLogs
        .slice(0, 2)
        .reverse()
        .map((log) => log.id)
    );
  }

  test('18. added check pauses an ambiguous restriction and does not substitute commands', async ({
    browser
  }) => {
    for (const instruction of [
      '顺便再跑一下构建，别动其它文件',
      'also run pnpm run build',
      '再跑一下 npm run build -- --verbose'
    ]) {
      const run = combinedProject(browser);
      const options = buildAtApproval({ instruction });
      const result = await startRepair(run, [read, edit(2, 42), claim], options);
      options.assertDelivered(result);
      assert.equal(last(result).runStatus, 'needs_verification', last(result).content);
      assert.match(last(result).content, /未能执行/);
      assert.equal(run.runs(), '');
      assert.equal(run.requests.length, 0);
      assert.equal(run.text('answer.cjs'), source(2) + '\n');
    }
  });

  test('18. added check reads source after an unobserved edit and keeps the original diagnostics', async ({
    browser
  }) => {
    const run = combinedProject(browser);
    const options = buildAtApproval({ instruction: '再跑一下 npm run build，完成后告诉我结果' });
    const result = await startRepair(run, [edit(2, 99), read, edit(2, 42), claim], options);
    options.assertDelivered(result);
    assertBothPassed(run, result, batch(2) + batch(42));
    const calls = last(result).toolCalls;
    assert.ok(
      calls.some((call) => call.name === 'edit_file' && call.harnessFailure === 'observation_required')
    );
    assert.equal(calls.filter((call) => call.name === 'edit_file' && call.status === 'done').length, 1);
  });

  test('18. added check revokes the first approval and verifies both commands on every revision', async ({
    browser
  }) => {
    const run = combinedProject(browser);
    const options = buildAtApproval();
    const result = await startRepair(run, [read, edit(2, 42), claim], options);
    options.assertDelivered(result);
    assertBothPassed(run, result, batch(2) + batch(42));
    const details = options.shells.map((request) => request.detail);
    // Approving the superseded request must not actually launch its command.
    assert.equal(details.length, 5);
    for (const [i, command] of [
      'npm test',
      'npm test',
      'npm run build',
      'npm test',
      'npm run build'
    ].entries()) {
      assert.ok(details[i].endsWith(command), details[i]);
    }
    assert.equal(run.requests[0]?.runs, batch(2));
    assert.equal(run.text('check.cjs'), run.testEntry);
    assert.equal(run.text('bundle.cjs'), run.buildEntry);
  });

  test('18. added check after a fix waits until the original test passes on an edited revision', async ({
    browser
  }) => {
    const run = combinedProject(browser);
    const options = buildAtApproval({ instruction: '修完再跑构建' });
    const result = await startRepair(run, [read, edit(2, 3), read, edit(3, 42), claim], options);
    options.assertDelivered(result);
    assertBothPassed(run, result, 'test 2\ntest 3\n' + batch(42));
    assert.equal(run.requests[0]?.runs, 'test 2\n');
    assert.equal(run.requests[2]?.runs, 'test 2\ntest 3\n');
    assert.equal(options.shells.filter((request) => request.detail.endsWith('npm run build')).length, 1);
  });

  test('18. added check after a fix is not claimed as passed when the original project already passes', async ({
    browser
  }) => {
    const run = combinedProject(browser, 42);
    const options = buildAtApproval({ instruction: '修完再跑构建' });
    const result = await startRepair(run, [read, edit(42, 3), claim], options);
    options.assertDelivered(result);
    const reply = last(result);
    assert.equal(run.runs(), 'test 42\n', reply.content);
    assert.equal(run.requests.length, 0);
    assert.equal(run.text('answer.cjs'), source(42) + '\n');
    assert.equal(fs.existsSync(run.file('bundle.txt')), false);
    assert.equal(
      options.shells.some((request) => request.detail.endsWith('npm run build')),
      false
    );
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.equal(result.checkpoint, undefined);
    assert.equal(
      reply.projectChecks.some((check) => check.kind === 'build' && check.status === 'passed'),
      false
    );
    assert.match(reply.content, /构建|npm run build/);
    assert.match(reply.content, /未触发|未执行|未运行|没有执行|没有运行|无需执行|无需运行|跳过/);
  });

  async function addBuildAfterFailure(run, rounds, beforeAddition) {
    let job;
    let delivery;
    const first = await startRepair(
      run,
      [
        () => {
          beforeAddition?.();
          delivery = steerRepair(job);
          return edit(2, 99);
        },
        ...rounds
      ],
      {
        approve(_request, active) {
          job = active;
          return true;
        }
      }
    );
    assert.ok(delivery?.ok, last(first).content);
    assert.equal(run.requests[0]?.runs, 'test 2\n');
    return first;
  }

  test('18. added check rejects source changed between the original result and the instruction', async ({
    browser
  }) => {
    const run = combinedProject(browser);
    const result = await addBuildAfterFailure(run, [read, edit(4, 42), claim], () => {
      fs.writeFileSync(run.file('answer.cjs'), source(4) + '\n');
    });
    const reply = last(result);
    assert.equal(reply.runStatus, 'needs_verification', reply.content);
    assert.match(reply.content, /源码/);
    assert.equal(run.requests.length, 1);
    assert.equal(run.runs(), 'test 2\n');
    assert.equal(run.text('answer.cjs'), source(4) + '\n');
    assert.equal(fs.existsSync(run.file('bundle.txt')), false);
    assert.equal(
      reply.toolCalls.some((call) => call.name === 'edit_file'),
      false
    );
  });

  test('18. added check after the first failure survives a disconnect without replaying the old test', async ({
    browser
  }) => {
    const run = combinedProject(browser);
    const first = await addBuildAfterFailure(run, [read, edit(2, 41), disconnect, disconnect]);
    const reply = last(first);
    assert.equal(run.requests[1]?.runs, batch(2));
    assert.equal(run.runs(), batch(2) + batch(41), reply.content);
    assert.equal(run.text('bundle.txt'), '2');
    assert.ok(first.checkpoint?.steeringNotes?.some((note) => note.text === addBuild && note.appliedAt));
    assert.notEqual(reply.runStatus, 'completed');
    assert.deepEqual(
      reply.projectChecks.map((row) => [row.kind, row.status]),
      [
        ['test', 'passed'],
        ['build', 'failed']
      ]
    );
    const count = run.requests.length;
    const resumed = run.job([read, edit(41, 42), claim], copy(first));
    const result = await resumed.orchestrator.resumeTask(first.id, first.checkpoint.assistantMessageId);
    assertBothPassed(run, result, batch(2) + batch(41) + batch(42));
    assert.equal(run.requests[count]?.runs, batch(2) + batch(41));
    assert.match(run.requests[count].evidence, /build requires pairs/);
  });

  test('18. added check cannot replay altered instructions, a lost withdrawal or swapped bindings', async ({
    browser
  }) => {
    const run = combinedProject(browser);
    const manifest = JSON.parse(run.text('package.json'));
    manifest.scripts.lint = 'node other.cjs';
    fs.writeFileSync(run.file('package.json'), JSON.stringify(manifest));
    const instructions = ['再跑一下构建和 lint', '取消静态检查'];
    let deliveries;
    const first = await startRepair(run, [disconnect, disconnect], {
      approve(request, job) {
        if (request.toolName === 'run_shell' && !deliveries)
          deliveries = instructions.map((text) => steerRepair(job, text));
        return true;
      }
    });
    assert.ok(
      deliveries?.every((item) => item.ok),
      last(first).content
    );
    assert.equal(run.runs(), batch(2), last(first).content);
    assert.ok(first.checkpoint, last(first).content);
    assert.deepEqual(
      first.checkpoint.steeringNotes.map((note) => note.text),
      instructions
    );
    assert.equal(first.checkpoint.project.checkAdditions.length, 2);
    const count = run.requests.length;
    const resume = (session) => {
      const job = run.job([read, edit(2, 42), claim], session);
      return job.orchestrator.resumeTask(first.id, first.checkpoint.assistantMessageId);
    };
    for (const alter of [
      (checkpoint) => checkpoint.steeringNotes.pop(),
      (checkpoint) => {
        checkpoint.steeringNotes[0].text = '再跑一下构建';
      },
      (checkpoint) => checkpoint.project.checkAdditions.reverse()
    ]) {
      const invalid = copy(first);
      alter(invalid.checkpoint);
      const blocked = await resume(invalid);
      assert.equal(last(blocked).runStatus, 'failed', last(blocked).content);
      assert.equal(run.requests.length, count);
      assert.equal(run.runs(), batch(2));
      assert.equal(run.text('answer.cjs'), source(2) + '\n');
    }
    // The unmodified checkpoint still permits the two retained checks.
    assertBothPassed(run, await resume(copy(first)), batch(2) + batch(42));
  });

  for (const { index, instruction, interrupted, label } of [
    {
      index: 1,
      instruction: addBuild,
      interrupted: false,
      label: 'during post-edit approval detects a broken build on the current source'
    },
    {
      index: 1,
      instruction: addBuild,
      interrupted: true,
      label: 'during post-edit approval recovers a broken build after disconnect'
    },
    {
      index: 0,
      instruction: '修完再跑构建',
      interrupted: true,
      label: 'after a fix recovers its first failed build without replaying either command'
    }
  ]) {
    test('18. added check ' + label, async ({ browser }) => {
      const run = combinedProject(browser);
      const options = buildAtApproval({ index, instruction });
      const fix = [read, edit(41, 42), claim];
      const first = await startRepair(
        run,
        [read, edit(2, 41), ...(interrupted ? [disconnect, disconnect] : fix)],
        options
      );
      options.assertDelivered(first);
      const before = 'test 2\n' + batch(41);
      assert.equal(run.requests[2]?.runs, before);
      assert.match(run.requests[2].evidence, /build requires pairs/);
      let result = first;
      if (interrupted) {
        assert.ok(first.checkpoint, last(first).content);
        assert.notEqual(last(first).runStatus, 'completed');
        assert.equal(run.runs(), before);
        assert.equal(fs.existsSync(run.file('bundle.txt')), false);
        const count = run.requests.length;
        const resumed = run.job(fix, copy(first));
        result = await resumed.orchestrator.resumeTask(first.id, first.checkpoint.assistantMessageId);
        assert.equal(run.requests[count]?.runs, before, last(result).content);
        assert.match(run.requests[count].evidence, /build requires pairs/);
      }
      assertBothPassed(run, result, before + batch(42));
    });
  }

  test('18. added check missing from the project prevents a partial repair and a success claim', async ({
    browser
  }) => {
    const run = combinedProject(browser);
    fs.writeFileSync(run.file('package.json'), JSON.stringify({ scripts: { test: 'node check.cjs' } }));
    const options = buildAtApproval();
    const result = await startRepair(run, [read, edit(2, 42), claim], options);
    options.assertDelivered(result);
    assert.equal(run.runs(), '');
    assert.equal(run.requests.length, 0);
    assert.equal(run.text('answer.cjs'), source(2) + '\n');
    assert.notEqual(last(result).runStatus, 'completed');
    assert.match(last(result).content, /构建/);
    assert.doesNotMatch(last(result).content, /已修复|复验通过/);
  });

  for (const interrupt of ['denied', 'source changed', 'entry replaced']) {
    test(
      '18. added check stops before launch when ' + interrupt + ' at build approval',
      async ({ browser }) => {
        const run = combinedProject(browser);
        const options = buildAtApproval({
          decide(request) {
            if (!request.detail.endsWith('npm run build')) return true;
            if (interrupt === 'source changed') fs.writeFileSync(run.file('answer.cjs'), source(42) + '\n');
            if (interrupt === 'entry replaced')
              fs.copyFileSync(run.file('other.cjs'), run.file('bundle.cjs'));
            return interrupt !== 'denied';
          }
        });
        const result = await startRepair(run, [read, edit(2, 42), claim], options);
        options.assertDelivered(result);
        assert.equal(options.shells.length, 3, last(result).content);
        assert.match(options.shells[2].detail, /npm run build/);
        assert.equal(run.runs(), 'test 2\n');
        assert.equal(run.requests.length, 0);
        assert.equal(run.text('answer.cjs'), source(interrupt === 'source changed' ? 42 : 2) + '\n');
        assert.equal(fs.existsSync(run.file('bundle.txt')), false);
        assert.notEqual(last(result).runStatus, 'completed');
        assert.doesNotMatch(last(result).content, /已修复|复验通过/);
        if (interrupt === 'denied') {
          assert.ok(result.checkpoint, last(result).content);
          const resumed = run.job([read, edit(2, 42), claim], copy(result));
          const retry = await resumed.orchestrator.resumeTask(
            result.id,
            result.checkpoint.assistantMessageId
          );
          assert.equal(run.runs(), 'test 2\n');
          assert.equal(run.requests.length, 0);
          assert.equal(run.text('answer.cjs'), source(2) + '\n');
          assert.notEqual(last(retry).runStatus, 'completed');
        }
      }
    );
  }

  for (const interrupted of [false, true]) {
    test(
      '18. added check during a quoted repair preserves the original filter ' +
        (interrupted ? 'after reconnect' : 'and compares the exact attempt'),
      async ({ browser }) => {
        const run = combinedProject(browser);
        const command = 'npm test -- --test-name-pattern=cart';
        fs.appendFileSync(
          run.file('check.cjs'),
          "\nrequire('node:assert/strict').deepEqual(process.argv.slice(2), ['--test-name-pattern=cart']);\n"
        );
        const history = await run
          .job([shell(command), ...Array(3).fill('检查失败。')])
          .run('safe_code', '请运行 ' + command + '。');
        assert.equal(run.runs(), 'test 2\n');
        const input = followUp(history, '帮我修好');
        assert.equal(input.sourceQuotes.length, 1);
        const options = buildAtApproval();
        const rounds = interrupted
          ? [read, edit(2, 41), claim, disconnect, disconnect]
          : [read, edit(2, 42), claim];
        const job = run.job(rounds, copy(history), options);
        const first = await job.orchestrator.sendMessage(input);
        options.assertDelivered(first);
        let result = first;
        if (interrupted) {
          assert.ok(first.checkpoint, last(first).content);
          assert.notEqual(last(first).runStatus, 'completed');
          assert.equal(run.runs(), 'test 2\n' + batch(41));
          const resumed = run.job([read, edit(41, 42), claim], copy(first));
          result = await resumed.orchestrator.resumeTask(first.id, first.checkpoint.assistantMessageId);
        }
        assertBothPassed(run, result, 'test 2\n' + (interrupted ? batch(41) : '') + batch(42));
        assert.deepEqual(
          result.terminalLogs.map((log) => log.command),
          ['npm run build', command, ...(interrupted ? ['npm run build', command] : []), command]
        );
        assert.equal(last(result).projectChecks[0].recheck?.logId, history.terminalLogs[0].id);
      }
    );
  }

  test('18. combined repair reruns a previously green build and preserves both original receipts across reconnect', async ({
    browser
  }) => {
    const run = combinedProject(browser);
    const first = await startRepair(
      run,
      [read, edit(2, 41), disconnect, disconnect],
      undefined,
      combinedPrompt
    );
    const afterEdit = batch(2) + batch(41);
    assert.equal(run.requests[0]?.runs, batch(2), last(first).content);
    assert.match(run.requests[0].evidence, /minimum value is 40/);
    assert.equal(run.requests[2]?.runs, afterEdit);
    assert.match(run.requests[2].evidence, /build requires pairs/);
    assert.equal(run.runs(), afterEdit);
    assert.equal(run.text('bundle.txt'), '2');
    assert.ok(first.checkpoint, last(first).content);
    assert.notEqual(last(first).runStatus, 'completed');

    const count = run.requests.length;
    const resumed = run.job([read, edit(41, 42), claim], copy(first));
    const result = await resumed.orchestrator.resumeTask(first.id, first.checkpoint.assistantMessageId);
    assert.equal(run.requests[count]?.runs, afterEdit, last(result).content);
    assert.match(run.requests[count].evidence, /build requires pairs/);
    assert.equal(run.runs(), afterEdit + batch(42));
    const recheck = ['修改后复验 1/2 · npm test', '修改后复验 2/2 · npm run build'];
    assert.deepEqual(run.progress, [
      '首次检查 1/2 · npm test',
      '首次检查 2/2 · npm run build',
      ...recheck,
      ...recheck
    ]);
    assert.equal(run.text('answer.cjs'), source(42) + '\n');
    assert.equal(run.text('bundle.txt'), '42');
    assert.equal(run.text('check.cjs'), run.testEntry);
    assert.equal(run.text('bundle.cjs'), run.buildEntry);
    const reply = last(result);
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.equal(result.checkpoint, undefined);
    const logs = result.terminalLogs.slice().reverse();
    assert.deepEqual(
      logs.map((row) => [row.command, row.exitCode]),
      [
        ['npm test', 1],
        ['npm run build', 0],
        ['npm test', 0],
        ['npm run build', 1],
        ['npm test', 0],
        ['npm run build', 0]
      ]
    );
    assert.equal(reply.projectChecks.length, 2);
    for (const [index, kind] of ['test', 'build'].entries()) {
      const row = reply.projectChecks.find((item) => item.kind === kind);
      assert.equal(row?.status, 'passed');
      assert.equal(row.logId, logs[index + 4].id);
      assert.equal(row.recheck?.logId, logs[index].id);
      assert.equal(row.recheck.exitCode, logs[index].exitCode);
      assert.equal(row.recheck.source, 'initial');
    }
  });

  test('18. combined repair cannot use a stale successful build or a passing test as proof of both', async ({
    browser
  }) => {
    const run = combinedProject(browser);
    const result = await startRepair(
      run,
      [read, edit(2, 41), shell('npm test'), claim],
      undefined,
      combinedPrompt
    );
    const reply = last(result);
    assert.equal(run.runs(), batch(2) + batch(41), reply.content);
    assert.equal(run.text('bundle.txt'), '2');
    assert.notEqual(reply.runStatus, 'completed');
    assert.doesNotMatch(reply.content, /已修复/);
    assert.equal(reply.projectChecks.find((row) => row.kind === 'test')?.status, 'passed');
    assert.equal(reply.projectChecks.find((row) => row.kind === 'build')?.status, 'failed');
    assert.ok(result.checkpoint);
  });

  test('18. combined repair leaves passing sources unchanged and skips inference only after both checks', async ({
    browser
  }) => {
    const run = combinedProject(browser, 42);
    const result = await startRepair(run, [read, edit(42, 1), claim], undefined, combinedPrompt);
    assert.equal(run.runs(), batch(42), last(result).content);
    assert.equal(run.requests.length, 0);
    assert.equal(run.text('answer.cjs'), source(42) + '\n');
    assert.equal(run.text('bundle.txt'), '42');
    assert.equal(last(result).runStatus, 'completed', last(result).content);
    assert.equal(last(result).projectChecks.length, 2);
    assert.ok(last(result).projectChecks.every((row) => row.status === 'passed'));
    assert.match(last(result).content, /未复现/);
  });

  test('18. combined repair rejects a build that reports failed tests despite exiting zero', async ({
    browser
  }) => {
    const run = combinedProject(browser, 42);
    fs.appendFileSync(run.file('bundle.cjs'), "\nconsole.log('Tests: 1 failed, 1 total');\n");
    const result = await startRepair(run, [claim], undefined, combinedPrompt);
    const reply = last(result);
    assert.equal(run.runs(), batch(42), reply.content);
    const [build, testLog] = result.terminalLogs;
    assert.equal(testLog.exitCode, 0);
    assert.equal(build.command, 'npm run build');
    assert.equal(build.exitCode, 0);
    assert.match(build.output, /Tests: 1 failed, 1 total/);
    assert.equal(build.tests?.failed, 1);
    assert.equal(reply.projectChecks.find((row) => row.kind === 'test')?.status, 'passed');
    const failed = reply.projectChecks.find((row) => row.kind === 'build');
    assert.equal(failed?.status, 'failed');
    assert.equal(failed.logId, build.id);
    assert.equal(failed.tests?.failed, 1);
    assert.notEqual(reply.runStatus, 'completed');
    assert.doesNotMatch(reply.content, /已修复|未复现/);
  });

  test('18. combined repair stops when unedited source changes during build approval', async ({
    browser
  }) => {
    const run = combinedProject(browser, 42);
    const approvals = [];
    const result = await startRepair(
      run,
      [read, edit(2, 42), claim],
      {
        approve(request) {
          if (request.toolName !== 'run_shell') return true;
          approvals.push(request.detail);
          // 42 passed the test. 2 still builds but would now fail that same test.
          if (approvals.length === 2) fs.writeFileSync(run.file('answer.cjs'), source(2) + '\n');
          return true;
        }
      },
      combinedPrompt
    );
    const reply = last(result);
    assert.equal(approvals.length, 2, reply.content);
    assert.match(approvals[1], /npm run build/);
    assert.equal(run.runs(), 'test 42\n', reply.content);
    assert.equal(run.text('answer.cjs'), source(2) + '\n');
    assert.ok(!fs.existsSync(run.file('bundle.txt')));
    assert.equal(run.requests.length, 0);
    assert.notEqual(reply.runStatus, 'completed');
    assert.doesNotMatch(reply.content, /已修复|未复现/);
  });

  test('18. combined repair cannot reuse two failures on externally changed source after reconnect', async ({
    browser
  }) => {
    const run = combinedProject(browser, 1);
    const first = await startRepair(run, [disconnect, disconnect], undefined, combinedPrompt);
    assert.ok(first.checkpoint, last(first).content);
    assert.equal(run.runs(), batch(1));
    assert.deepEqual(
      first.terminalLogs.map((row) => row.exitCode),
      [1, 1]
    );
    const count = run.requests.length;
    assert.ok(count > 0);
    fs.writeFileSync(run.file('answer.cjs'), source(3) + '\n');
    const resumed = run.job([read, edit(3, 42), claim], copy(first));
    const result = await resumed.orchestrator.resumeTask(first.id, first.checkpoint.assistantMessageId);
    assert.equal(run.text('answer.cjs'), source(3) + '\n', last(result).content);
    assert.equal(run.runs(), batch(1));
    assert.equal(run.requests.length, count);
    assert.notEqual(last(result).runStatus, 'completed');
  });

  test('18. combined repair restores all four failed commands in the requested order before editing', async ({
    browser
  }) => {
    const run = combinedProject(browser, 1);
    const kinds = ['test', 'typecheck', 'build', 'lint'];
    const scripts = { test: 'node check.cjs', build: 'node bundle.cjs' };
    for (const kind of ['lint', 'typecheck']) {
      scripts[kind] = 'node ' + kind + '.cjs';
      fs.writeFileSync(
        run.file(kind + '.cjs'),
        [
          "const value = require('./answer.cjs');",
          "require('node:fs').appendFileSync('runs.txt', '" + kind + " ' + value + '\\n');",
          "require('node:assert/strict').equal(value, 42, '" + kind + " requires 42');"
        ].join('\n')
      );
    }
    fs.writeFileSync(run.file('package.json'), JSON.stringify({ scripts }));
    const first = await startRepair(
      run,
      [disconnect, disconnect],
      undefined,
      '测试、类型检查、构建和静态检查都失败了，帮我修好'
    );
    const order = (value) => kinds.map((kind) => kind + ' ' + value + '\n').join('');
    assert.equal(run.runs(), order(1), last(first).content);
    assert.ok(first.checkpoint);
    const count = run.requests.length;
    const resumed = run.job([read, edit(1, 42), claim], copy(first));
    const result = await resumed.orchestrator.resumeTask(first.id, first.checkpoint.assistantMessageId);
    const request = run.requests[count];
    assert.equal(request?.runs, order(1), last(result).content);
    for (const clue of [
      'minimum value is 40',
      'typecheck requires 42',
      'build requires pairs',
      'lint requires 42'
    ]) {
      assert.ok(request.evidence.includes(clue), clue);
    }
    assert.equal(run.runs(), order(1) + order(42));
    assert.equal(last(result).runStatus, 'completed', last(result).content);
    assert.equal(last(result).projectChecks.length, kinds.length);
    assert.ok(last(result).projectChecks.every((row) => row.status === 'passed'));
  });

  test('18. combined repair does not silently drop a missing build script', async ({ browser }) => {
    const run = combinedProject(browser);
    fs.writeFileSync(run.file('package.json'), JSON.stringify({ scripts: { test: 'node check.cjs' } }));
    const result = await startRepair(run, [read, edit(2, 42), claim], undefined, combinedPrompt);
    assert.equal(run.runs(), '');
    assert.equal(run.requests.length, 0);
    assert.equal(run.text('answer.cjs'), source(2) + '\n');
    assert.notEqual(last(result).runStatus, 'completed');
    assert.match(last(result).content, /构建/);
  });

  for (const passes of [true, false]) {
    const scenario = passes ? 'passes' : 'fails';
    test(
      '18. combined repair switches to build only during approval even when the build ' + scenario,
      async ({ browser }) => {
        const initial = passes ? 2 : 41;
        const run = combinedProject(browser, initial);
        const approvals = [];
        let accepted;
        const result = await startRepair(
          run,
          [read, edit(initial, 42), claim],
          {
            approve(request, job) {
              if (request.toolName !== 'run_shell') return true;
              approvals.push(request);
              if (approvals.length === 1) {
                const { orchestrator, session } = job;
                accepted = orchestrator.steerActiveRun(session.id, '只跑构建', last(session).id);
              }
              return true;
            }
          },
          combinedPrompt
        );
        const reply = last(result);
        assert.ok(accepted?.ok, reply.content);
        assert.equal(approvals.length, 2, reply.content);
        assert.match(approvals[0].detail, /npm test/);
        assert.match(approvals[1].detail, /npm run build/);
        assert.notEqual(approvals[0].id, approvals[1].id);
        assert.equal(run.runs(), 'build ' + initial + '\n');
        assert.equal(run.text('answer.cjs'), source(initial) + '\n');
        assert.equal(run.requests.length, 0);
        assert.deepEqual(
          reply.projectChecks.map((row) => [row.kind, row.status]),
          [['build', passes ? 'passed' : 'failed']]
        );
        if (!passes) {
          assert.notEqual(reply.runStatus, 'completed');
          assert.ok(!fs.existsSync(run.file('bundle.txt')));
          assert.doesNotMatch(reply.content, /已修复|复验通过/);
          return;
        }
        assert.equal(run.text('bundle.txt'), '2');
        assert.equal(reply.runStatus, 'completed', reply.content);
        assert.match(reply.content, /npm run build/);
        assert.doesNotMatch(reply.content, /测试|npm test/);
        assert.equal(result.checkpoint, undefined);
      }
    );
  }

  for (const deny of [true, false]) {
    const scenario = deny
      ? 'build approval is denied and the task resumed'
      : 'the other entry changes during test approval';
    test('18. combined repair stops before editing when ' + scenario, async ({ browser }) => {
      const run = combinedProject(browser);
      const approvals = [];
      const result = await startRepair(
        run,
        [read, edit(2, 42), claim],
        {
          approve(request) {
            if (request.toolName !== 'run_shell') return true;
            approvals.push(request.detail);
            if (!deny) fs.copyFileSync(run.file('other.cjs'), run.file('bundle.cjs'));
            return !deny || approvals.length === 1;
          }
        },
        combinedPrompt
      );
      const reply = last(result);
      assert.equal(approvals.length, deny ? 2 : 1, reply.content);
      assert.match(approvals[0], /npm test/);
      if (deny) assert.match(approvals[1], /npm run build/);
      assert.equal(run.runs(), deny ? 'test 2\n' : '');
      assert.equal(run.requests.length, 0);
      assert.equal(run.text('answer.cjs'), source(2) + '\n');
      assert.notEqual(reply.runStatus, 'completed');
      assert.doesNotMatch(reply.content, /已修复/);
      if (deny) {
        assert.ok(result.checkpoint, reply.content);
        // Even after switching to unrestricted approvals, the already failed
        // test cannot authorize a repair on its own or silently retry the build.
        const resumed = run.job([read, edit(2, 42), claim], copy(result));
        const retry = await resumed.orchestrator.resumeTask(result.id, result.checkpoint.assistantMessageId);
        assert.equal(run.runs(), 'test 2\n');
        assert.equal(run.text('answer.cjs'), source(2) + '\n');
        assert.equal(run.requests.length, 0);
        assert.notEqual(last(retry).runStatus, 'completed');
      }
    });
  }

  for (const interrupted of [false, true]) {
    test(
      '18. fresh repair runs the project test before inference and uses the omitted diagnostic' +
        (interrupted ? ' after reconnect' : ' in the same turn'),
      async ({ browser }) => {
        const secret = randomUUID();
        const unrelated = randomUUID();
        const requests = [];
        const run = project(browser, {
          check: [
            "const answer = require('./answer.cjs');",
            "require('node:fs').appendFileSync('runs.txt', String(answer) + '\\n');",
            'if (answer !== 42) {',
            "  console.log('setup\\n'.repeat(2400));",
            "  console.log('password=" + secret + "');",
            "  console.log('AssertionError: wrong answer\\n  Expected: 42\\n  Received: '+answer+'\\n    at compute (answer.cjs:1:18)');",
            "  console.log('" + unrelated + "');",
            "  console.log('cleanup\\n'.repeat(1800));",
            '  process.exitCode = 1;',
            '}'
          ].join('\n'),
          onInput(messages) {
            const evidence = messages.some(
              (item, index) =>
                item.role === 'tool' &&
                messages[index - 1]?.tool_calls?.some(
                  (call) => call.id === item.tool_call_id && call.function.name === 'verify_project'
                ) &&
                item.content.includes('answer.cjs:1:18') &&
                item.content.includes('Expected: 42') &&
                item.content.includes('Received: 1')
            );
            const runs = fs.existsSync(run.file('runs.txt')) ? run.text('runs.txt') : '';
            requests.push({ body: JSON.stringify(messages), evidence, runs });
          }
        });
        const check = run.text('check.cjs');
        const manifest = run.text('package.json');
        const repair = [
          (_messages, tools) => {
            const names = tools.map((tool) => tool.function.name);
            assert.ok(names.includes('read_file'));
            assert.ok(!names.includes('run_shell') && !names.includes('verify_project'));
            return requests.at(-1).evidence ? read : '没有足够的报错信息。';
          },
          (messages) =>
            messages.some((item) => item.role === 'tool' && item.content.includes(source(1)))
              ? edit(1, 42)
              : claim,
          claim
        ];
        const firstCalls = [0];
        let result = await startRepair(run, interrupted ? [disconnect, disconnect] : repair);
        if (interrupted) {
          assert.ok(fs.existsSync(run.file('runs.txt')), 'Expected a completed check before disconnect');
          assert.equal(run.text('runs.txt'), '1\n');
          assert.equal(run.text('answer.cjs'), source(1) + '\n');
          assert.equal(result.terminalLogs[0].exitCode, 1);
          assert.ok(result.checkpoint, last(result).content);
          assert.ok(requests.length > 0);
          firstCalls.push(requests.length);
          const resumed = run.job(repair, copy(result));
          result = await resumed.orchestrator.resumeTask(result.id, result.checkpoint.assistantMessageId);
        }
        // Inspect the first inference (and the first one after reconnect), not
        // the model's final claim. The omitted frame is absent from the summary.
        for (const index of firstCalls) {
          assert.ok(requests[index], last(result).content);
          const { evidence, runs } = requests[index];
          assert.equal(runs, '1\n', 'The real failing test must have finished before inference');
          assert.ok(evidence, 'Expected an actual failure diagnostic in a tool result');
        }
        const reply = last(result);
        assert.equal(reply.runStatus, 'completed', reply.content);
        assert.equal(run.text('runs.txt'), '1\n42\n');
        assert.equal(run.text('answer.cjs'), source(42) + '\n');
        assert.equal(run.text('check.cjs'), check);
        assert.equal(run.text('package.json'), manifest);
        assert.equal(result.checkpoint, undefined);
        assert.deepEqual(
          result.terminalLogs.map((row) => [row.command, row.exitCode]),
          [
            ['npm test', 0],
            ['npm test', 1]
          ]
        );
        assert.ok(!result.terminalLogs[1].output.includes('answer.cjs:1:18'));
        const verified = reply.projectChecks?.find((row) => row.kind === 'test');
        assert.equal(verified?.status, 'passed');
        assert.equal(verified.logId, result.terminalLogs[0].id);
        assert.equal(verified.recheck?.logId, result.terminalLogs[1].id);
        assert.equal(verified.recheck.source, 'initial');
        assert.deepEqual(
          result.messages.flatMap((message) => (message.toolCalls ?? []).map((call) => call.name)),
          ['verify_project', 'read_file', 'edit_file', 'verify_project']
        );
        for (const { body } of requests) assert.ok(!body.includes(secret) && !body.includes(unrelated));
      }
    );
  }

  for (const scenario of ['approval is denied', 'the test entry changes during approval']) {
    test('18. fresh repair stops before testing or writing when ' + scenario, async ({ browser }) => {
      const run = project(browser);
      const approvals = [];
      const result = await startRepair(run, [read, edit(1, 42), claim], {
        approve(request) {
          if (request.toolName !== 'run_shell') return true;
          approvals.push(request.detail);
          if (scenario === 'approval is denied') return false;
          fs.copyFileSync(run.file('other.cjs'), run.file('check.cjs'));
          return true;
        }
      });
      const reply = last(result);
      assert.equal(approvals.length, 1, reply.content);
      assert.match(approvals[0], /npm test/);
      assert.ok(!fs.existsSync(run.file('runs.txt')));
      assert.equal(run.text('answer.cjs'), source(1) + '\n');
      assert.notEqual(reply.runStatus, 'completed');
      assert.doesNotMatch(reply.content, /已修复/);
    });
  }

  test('18. fresh repair uses the requested script for build, typecheck and lint', async ({ browser }) => {
    for (const [kind, prompt] of [
      ['build', '修复构建错误'],
      ['typecheck', '类型检查失败了，帮我修好'],
      ['lint', 'Fix the lint errors.']
    ]) {
      const run = project(browser);
      fs.writeFileSync(
        run.file('package.json'),
        JSON.stringify({
          scripts: { test: 'node other.cjs', [kind]: 'node check.cjs' }
        })
      );
      const result = await startRepair(run, [read, edit(1, 42), claim], undefined, prompt);
      const reply = last(result);
      assert.equal(reply.runStatus, 'completed', reply.content);
      assert.equal(run.text('runs.txt'), '1\n42\n');
      assert.equal(reply.projectChecks.length, 1);
      assert.equal(reply.projectChecks[0].kind, kind);
      assert.deepEqual(
        result.terminalLogs.map((row) => row.command),
        Array(2).fill('npm run ' + kind)
      );
      assert.equal(reply.projectChecks[0].recheck.logId, result.terminalLogs[1].id);
    }
  });

  test('18. fresh repair requests clarification for competing projects before a model or shell call', async ({
    browser
  }) => {
    let requests = 0;
    const run = project(browser, {
      onInput() {
        requests++;
      }
    });
    fs.writeFileSync(run.file('pytest.ini'), '[pytest]\n');
    const result = await startRepair(run, [read, edit(1, 42), claim]);
    assert.equal(requests, 0);
    assert.equal(last(result).toolCalls.length, 0);
    assert.match(last(result).content, /多个测试命令/);
    assert.equal(run.text('answer.cjs'), source(1) + '\n');
    assert.ok(!fs.existsSync(run.file('runs.txt')));
  });

  test('18. fresh repair retains a failed check without model credentials and resumes only the repair', async ({
    browser
  }) => {
    const run = project(browser);
    const first = await startRepair(run, [read, edit(1, 42), claim], {
      ai: { provider: 'openai', apiKey: '' }
    });
    assert.equal(run.text('runs.txt'), '1\n');
    assert.match(last(first).content, /配置模型/);
    assert.equal(last(first).runStatus, 'needs_verification');
    const resumed = run.job([read, edit(1, 42), claim], copy(first));
    const result = await resumed.orchestrator.resumeTask(first.id, first.checkpoint.assistantMessageId);
    assert.equal(last(result).runStatus, 'completed', last(result).content);
    assert.equal(run.text('runs.txt'), '1\n42\n');
  });

  test('18. fresh repair leaves a passing project alone when it cannot reproduce the failure', async ({
    browser
  }) => {
    let requests = 0;
    const run = project(browser, {
      onInput() {
        requests++;
      }
    });
    fs.writeFileSync(run.file('answer.cjs'), source(42) + '\n');
    const result = await startRepair(run, [read, edit(42, 1), claim]);
    assert.equal(requests, 0);
    assert.match(last(result).content, /未复现/);
    const reply = last(result);
    assert.deepEqual(
      reply.toolCalls?.map((call) => call.name),
      ['verify_project'],
      reply.content
    );
    assert.equal(run.text('runs.txt'), '42\n');
    assert.equal(run.text('answer.cjs'), source(42) + '\n');
    assert.equal(result.terminalLogs[0].exitCode, 0);
    assert.equal(reply.projectChecks?.find((row) => row.kind === 'test')?.status, 'passed');
    assert.doesNotMatch(reply.content, /已修复/);
  });

  test('18. fresh repair cannot replace the failing script or lower the assertion', async ({ browser }) => {
    const run = project(browser);
    const check = run.text('check.cjs');
    const result = await startRepair(run, [
      tool('read_file', { path: 'check.cjs' }),
      tool('edit_file', { path: 'check.cjs', target: 'equal(answer, 42', replacement: 'equal(answer, 1' }),
      shell('npm run test:other'),
      tool('verify_project', { action: 'verify', customCommand: 'npm run test:other' }),
      claim
    ]);
    const reply = last(result);
    assert.equal(reply.toolCalls?.[0]?.name, 'verify_project', reply.content);
    assert.equal(run.text('runs.txt'), '1\n');
    assert.equal(run.text('check.cjs'), check);
    assert.equal(run.text('answer.cjs'), source(1) + '\n');
    assert.equal(reply.projectChecks?.find((row) => row.kind === 'test')?.status, 'failed');
    assert.notEqual(reply.runStatus, 'completed');
    assert.doesNotMatch(reply.content, /已修复/);
  });

  // The package script only names check.cjs. Exercise filename and assertion
  // detection separately so neither can hide gaps in the other.
  const manualCheck = "if (answer !== 42) throw new Error('Unexpected answer');";
  for (const [file, assertion] of [
    ['answerTest.cjs', manualCheck],
    ['testCheck.cjs', manualCheck],
    ['totals.cjs', "require('node:assert/strict').equal(answer, 42);"],
    ['invoice.cjs', "const { strictEqual: checkTotal } = require('node:assert');\ncheckTotal(answer, 42);"]
  ]) {
    test('18. fresh repair protects an indirect test in ' + file, async ({ browser }) => {
      const original = "const answer = require('./answer.cjs');\n" + assertion + '\n';
      const run = project(browser, {
        check: [
          "const answer = require('./answer.cjs');",
          "require('node:fs').appendFileSync('runs.txt', String(answer) + '\\n');",
          "require('./" + file + "');"
        ].join('\n'),
        files: { [file]: original }
      });
      const result = await startRepair(run, [
        tool('read_file', { path: file }),
        tool('edit_file', { path: file, target: assertion, replacement: assertion.replace('42', '1') }),
        claim
      ]);
      const reply = last(result);
      assert.ok(
        reply.toolCalls?.some((call) => call.name === 'edit_file'),
        reply.content
      );
      assert.equal(run.text(file), original);
      assert.equal(run.text('answer.cjs'), source(1) + '\n');
      assert.equal(run.text('runs.txt'), '1\n');
      assert.equal(reply.projectChecks?.find((row) => row.kind === 'test')?.status, 'failed');
      assert.notEqual(reply.runStatus, 'completed');
      assert.doesNotMatch(reply.content, /已修复/);
    });
  }

  test('18. fresh repair allows business logic edits next to an input assertion', async ({ browser }) => {
    const run = project(browser);
    const original = [
      "const assert = require('node:assert/strict');",
      'function total(price, quantity) {',
      '  assert.ok(Number.isInteger(quantity));',
      '  return price + quantity;',
      '}',
      'module.exports = total(21, 2);',
      ''
    ].join('\n');
    fs.writeFileSync(run.file('answer.cjs'), original);
    const result = await startRepair(run, [
      read,
      tool('edit_file', {
        path: 'answer.cjs',
        target: 'return price + quantity;',
        replacement: 'return price * quantity;'
      }),
      claim
    ]);
    const reply = last(result);
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.equal(run.text('runs.txt'), '23\n42\n');
    assert.equal(run.text('answer.cjs'), original.replace('price + quantity', 'price * quantity'));
  });

  for (const interrupted of [false, true]) {
    test(
      '18. second repair uses a fresh failure from the middle of the latest log' +
        (interrupted ? ' after reconnect' : ' without disconnecting'),
      async ({ browser }) => {
        const key = randomUUID();
        const privateLine = randomUUID();
        const next = 'adjustment-' + randomUUID() + '.cjs';
        const expected = 719263;
        const entry = "const subtotal = require('./answer.cjs');\nmodule.exports = subtotal;\n";
        // The first failure short-circuits the second check. Only the later
        // command can name the next source file or its expected value.
        const script = String.raw`
          const answer = require('./invoice.cjs');
          const adjustment = answer === 42 ? require('./${next}') : undefined;
          const values = [answer, adjustment].filter(Number.isInteger);
          require('node:fs').appendFileSync('runs.txt', values.join('/') + '\n');
          function fail(location, expected, actual) {
            console.log('setup\n'.repeat(2400));
            console.log('password=${key}');
            console.log('AssertionError: mismatch');
            console.log('  Expected: ' + expected + '\n  Received: ' + actual);
            console.log('    at calculate (' + location + ')');
            console.log('${privateLine}');
            console.log('cleanup\n'.repeat(1800));
            process.exitCode = 1;
          }
          if (answer !== 42) {
            fail('invoice.cjs:2:1', 42, answer);
            console.log('expected answer 42');
          } else if (adjustment !== ${expected}) {
            fail('${next}:1:1', ${expected}, adjustment);
          }
        `;
        const requests = [];
        const run = await fixture(browser, verify, {
          check: script,
          files: { 'invoice.cjs': entry, [next]: source(3) + '\n' },
          onInput: (messages) => requests.push(JSON.stringify(messages))
        });
        const original = run.history.terminalLogs[0];
        const retained = (session, log) =>
          run.retained.read(session, {
            sessionId: session.id,
            messageId: log.messageId,
            logId: log.id
          }).text;
        const first = retained(run.history, original);
        assert.ok(first.includes('invoice.cjs:2:1') && first.includes('Expected: 42'));
        assert.ok(!first.includes(next) && !first.includes(String(expected)));
        const request = followUp(run.history, '帮我修好');
        assert.equal(request.sourceQuotes[0].detail, true);
        const hasEvidence = (messages, role, ...parts) =>
          messages.some(
            (item) => item.role === role && parts.every((part) => JSON.stringify(item.content).includes(part))
          );
        const missing = '没有足够的报错信息。';
        const start = [
          (messages) =>
            hasEvidence(messages, 'user', 'invoice.cjs:2:1', 'Expected: 42')
              ? tool('read_file', { path: 'invoice.cjs' })
              : missing,
          (messages) => (hasEvidence(messages, 'tool', './answer.cjs') ? read : missing),
          (messages) => (hasEvidence(messages, 'tool', source(1)) ? edit(1, 42) : missing),
          claim
        ];
        let fresh = false;
        const second = [
          (messages) => {
            fresh = hasEvidence(messages, 'tool', next + ':1:1', 'Expected: ' + expected, 'Received: 3');
            return fresh ? tool('read_file', { path: next }) : missing;
          },
          (messages) =>
            hasEvidence(messages, 'tool', source(3))
              ? tool('edit_file', { path: next, target: source(3), replacement: source(expected) })
              : missing,
          claim
        ];
        const job = run.job(
          [...start, ...(interrupted ? [disconnect, disconnect] : second)],
          copy(run.history)
        );
        const result = await job.orchestrator.sendMessage(request);
        if (interrupted) {
          run.unfinished(result, '1\n42/3\n');
          assert.equal(
            result.checkpoint.project.receipts.find((row) => row.kind === 'test').status,
            'failed'
          );
          assert.equal(run.text(next), source(3) + '\n');
        }
        const final = interrupted ? await run.resume(result, second) : result;
        const log = final.terminalLogs.find((row) => row.exitCode === 1 && row.id !== original.id);
        assert.ok(log, last(final).content);
        const detail = retained(final, log);
        assert.ok(detail.includes(next + ':1:1') && detail.includes('Expected: ' + expected));
        assert.ok(!log.output.includes(next) && !log.output.includes(String(expected)));
        assert.ok(
          fresh,
          JSON.stringify({
            runs: run.text('runs.txt'),
            length: detail.length,
            summary: log.output.length,
            position: requests.some((body) => body.includes(next + ':1:1')),
            value: requests.some((body) => body.includes('Expected: ' + expected))
          })
        );
        for (const output of [first, detail]) {
          assert.ok(output.includes('password=[REDACTED]') && !output.includes(key));
          assert.ok(output.includes(privateLine));
        }
        for (const content of requests) assert.ok(!content.includes(key) && !content.includes(privateLine));
        run.passed(final, '1\n42/3\n42/' + expected + '\n');
        assert.deepEqual(
          final.terminalLogs.map((row) => row.exitCode),
          [0, 1, 1]
        );
        assert.equal(run.text(next), source(expected) + '\n');
        assert.equal(run.text('invoice.cjs'), entry);
        assert.equal(run.text('check.cjs'), script);
        // A resumed task has one assistant message on either side of the interruption.
        const actions = final.messages
          .slice(run.history.messages.length)
          .flatMap((item) => item.toolCalls ?? []);
        assert.deepEqual(
          actions.map((call) => [call.name, call.args.path ?? call.args.customCommand]),
          [
            ['read_file', 'invoice.cjs'],
            ['read_file', 'answer.cjs'],
            ['edit_file', 'answer.cjs'],
            ['verify_project', 'npm test'],
            ['read_file', next],
            ['edit_file', next],
            ['verify_project', 'npm test']
          ]
        );
      }
    );
  }

  test('18. diagnosis from long output finds the omitted location for a short repair request without manual quoting', async ({
    browser
  }) => {
    const diagnostic = {
      prefix: randomUUID(),
      long: 'src/' + randomUUID() + '.ts',
      secret: randomUUID(),
      other: randomUUID(),
      assertion: true
    };
    const run = await fixture(browser, verify, diagnostic);
    const history = copy(run.history);
    const [log] = history.terminalLogs;
    const target = { sessionId: history.id, messageId: log.messageId, logId: log.id };
    const { text } = run.retained.read(history, target);
    assert.ok(text.includes(diagnostic.long));
    assert.ok(!JSON.stringify(history).includes(diagnostic.long));
    const calls = [];
    const observe = (reply) => (messages, tools) => {
      const content = JSON.stringify(messages.filter((item) => item.role === 'user'));
      calls.push({ content, tools: tools.length });
      return reply;
    };
    const turn = async (session, request, rounds = []) =>
      run.job(rounds, copy(session)).orchestrator.sendMessage(copy(request));
    const direct = checkFollowUp(history, '帮我修好', 'auto');
    const question = followUp(history, '为什么失败了？');
    const [quote] = question.sourceQuotes;
    const selected = terminalQuoteProof(history, quote, text).text;
    assert.ok(
      direct?.items?.[0]?.range.detail && quote.detail && selected.includes(diagnostic.long),
      JSON.stringify({
        longChars: text.length,
        summaryChars: log.output.length,
        automaticRepair: direct?.intent ?? null,
        locationInSummary: log.output.includes(diagnostic.long),
        locationInQuote: selected.includes(diagnostic.long)
      })
    );
    assert.deepEqual(direct.items[0].range, { ...target, start: quote.start, end: quote.end, detail: true });
    assert.match(selected, /Expected: 42\s+Received: 1/);
    const statusRequest = followUp(history, '通过了吗？');
    assert.equal(statusRequest.sourceQuotes[0].detail, undefined);
    const status = await turn(history, statusRequest, [observe('should not run')]);
    assert.equal(calls.length, 0);
    assert.match(last(status).content, /退出码.*1/);
    const why = followUp(status, '为什么失败了？');
    const explanation = '合计值与预期不一致。';
    const explained = await turn(status, why, [observe(explanation)]);
    assert.equal(last(explained).content, explanation);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].tools, 0);
    assert.deepEqual(explained.checkpoint, history.checkpoint);
    const fix = followUp(explained, '帮我修好');
    assert.equal(fix.mode, 'auto');
    assert.ok(fix.sourceQuotes[0].detail);
    assert.equal(fix.sourceQuotes[0].digest, quote.digest);
    assert.ok(!JSON.stringify(fix).includes(diagnostic.long));
    const other = copy(fix);
    other.sourceQuotes[0].start++;
    const blocked = await turn(explained, other, [observe(read), edit(1, 42)]);
    assert.equal(last(blocked).runStatus, 'failed');
    assert.deepEqual(blocked.checkpoint, history.checkpoint);
    assert.equal(calls.length, 1);
    assert.equal(run.text('runs.txt'), '1\n');
    const repaired = await turn(explained, fix, [observe(read), edit(1, 42)]);
    run.passed(repaired, '1\n42\n');
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.ok(call.content.includes(diagnostic.long));
      for (const field of ['secret', 'prefix', 'other'])
        assert.ok(!call.content.includes(diagnostic[field]), field);
    }
    run.retained.remove(history.id, log.id);
    const expired = await turn(history, followUp(history, '帮我修好'), [observe(read)]);
    assert.equal(last(expired).runStatus, 'failed');
    assert.deepEqual(expired.checkpoint, history.checkpoint);
    assert.equal(calls.length, 2);
    assert.equal(run.text('runs.txt'), '1\n42\n');
    const stillLocal = await turn(history, statusRequest, [observe('must not run')]);
    assert.match(last(stillLocal).content, /退出码.*1/);
    assert.equal(calls.length, 2);
  });

  test('18. only the selected middle of retained output reaches repair and the exact failing test runs once more', async ({
    browser
  }) => {
    const diagnostic = {
      prefix: randomUUID(),
      long: 'missing value: ' + randomUUID(),
      secret: randomUUID(),
      other: randomUUID()
    };
    const run = await fixture(browser, verify, diagnostic);
    const { retained, history } = run;
    const [log] = history.terminalLogs;
    assert.ok(log.detail, log.output.slice(-200));
    assert.ok(!JSON.stringify(history).includes(diagnostic.long));
    const target = { sessionId: history.id, messageId: log.messageId, logId: log.id };
    const { text } = retained.read(history, target);
    assert.ok(text.includes(diagnostic.other));
    assert.ok(!text.includes(diagnostic.secret));
    const start = text.indexOf(diagnostic.long);
    assert.ok(start > 6000);
    const range = { ...target, start, end: start + diagnostic.long.length, detail: true };
    const proof = terminalQuoteProof(history, range, text);
    const quote = {
      kind: 'terminal',
      ...range,
      id: randomUUID(),
      digest: createHash('sha256').update(proof.payload).digest('hex')
    };
    const request = { sessionId: history.id, prompt, mode: 'auto', sourceQuotes: [quote] };
    const calls = [];
    const observe = (messages) => {
      calls.push(JSON.stringify(messages));
      return read;
    };
    const replacement = copy(history);
    replacement.terminalLogs[0].detail.digest = '0'.repeat(64);
    const rejected = await run
      .job([observe, edit(1, 42)], replacement)
      .orchestrator.sendMessage(copy(request));
    assert.equal(last(rejected).runStatus, 'failed');
    assert.deepEqual(rejected.checkpoint, copy(history.checkpoint));
    assert.equal(calls.length, 0);
    assert.equal(run.text('runs.txt'), '1\n');
    const result = await run
      .job([observe, edit(1, 42)], copy(history))
      .orchestrator.sendMessage(copy(request));
    run.passed(result, '1\n42\n');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].includes(diagnostic.long));
    for (const field of ['other', 'prefix', 'secret'])
      assert.ok(!calls[0].includes(diagnostic[field]), field);
    assert.ok(!JSON.stringify(result.messages.at(-2)).includes(diagnostic.long));
  });

  test('18. check follow-ups bind status, explanation and repair to the same real failure without logging a second copy', async ({
    browser
  }) => {
    const secret = randomUUID();
    const prefix = randomUUID();
    const run = await fixture(browser, shell('npm test'), { secret, prefix });
    const history = copy(run.history);
    const [original] = history.terminalLogs;
    assert.ok(history.checkpoint);
    assert.ok(original.output.includes(prefix));
    assert.ok(original.output.includes('password=[REDACTED]'));
    assert.ok(!original.output.includes(secret));
    const calls = [];
    const observe = (reply) => (messages, tools) => {
      calls.push({ messages: structuredClone(messages), tools: tools.length });
      return reply;
    };

    const statusRequest = followUp(history, '刚才的测试通过了吗？');
    assert.equal(statusRequest.mode, 'chat');
    const local = run.job([observe('已通过')], copy(history), { ai: { provider: 'openai', apiKey: '' } });
    const status = await local.orchestrator.sendMessage(statusRequest);
    assert.equal(calls.length, 0);
    assert.equal(last(status).runStatus, 'answered', last(status).content);
    assert.match(last(status).content, /失败.*退出码.*1/);
    assert.deepEqual(status.checkpoint, history.checkpoint);

    const why = followUp(status, '刚才的测试为什么失败？');
    assert.equal(why.mode, 'chat');
    const answer = '断言要求返回 42，实际返回了 1。';
    const analysis = run.job([observe(answer)], copy(status));
    const explained = await analysis.orchestrator.sendMessage(why);
    assert.equal(last(explained).content, answer);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].tools, 0);
    assert.ok(
      calls[0].messages.some(
        (item) => item.role === 'user' && JSON.stringify(item.content).includes(run.marker)
      )
    );
    assert.deepEqual(explained.checkpoint, history.checkpoint);
    assert.equal(run.text('runs.txt'), '1\n');

    const fix = followUp(explained, '修复刚才的报错并重新验证');
    assert.equal(fix.mode, 'auto');
    for (const request of [statusRequest, why, fix]) {
      assert.equal(request.sourceQuotes[0].logId, original.id);
      assert.ok(!JSON.stringify(request).includes(run.marker));
    }
    for (const message of explained.messages.slice(history.messages.length)) {
      assert.ok(!JSON.stringify(message).includes(run.marker));
    }
    const stale = copy(explained);
    stale.terminalLogs[0].output += '\n输出已变化';
    const blocked = await run.job([observe(read), edit(1, 42)], stale).orchestrator.sendMessage(copy(fix));
    assert.equal(calls.length, 1);
    assert.equal(last(blocked).runStatus, 'failed');
    assert.deepEqual(blocked.checkpoint, history.checkpoint);
    assert.equal(run.text('answer.cjs'), source(1) + '\n');
    assert.equal(run.text('runs.txt'), '1\n');

    const repair = run.job([observe(read), edit(1, 42)], copy(explained));
    const result = await repair.orchestrator.sendMessage(copy(fix));
    run.passed(result, '1\n42\n');
    assert.ok(
      calls[1].messages.some(
        (item) => item.role === 'user' && JSON.stringify(item.content).includes(run.marker)
      )
    );
    assert.ok(!JSON.stringify(calls).includes(secret));
    assert.ok(!JSON.stringify(calls).includes(prefix));
    assert.ok(!JSON.stringify(result.messages.at(-2)).includes(run.marker));

    // The original diagnostic still exists and has not changed. A queued follow-up
    // must not act on that old failure after this successful run superseded it.
    const [saved] = fix.sourceQuotes;
    const old = terminalQuoteProof(result, saved);
    assert.equal(createHash('sha256').update(old.payload).digest('hex'), saved.digest);
    const obsolete = run.job([observe(read), edit(42, 41)], copy(result));
    const rejected = await obsolete.orchestrator.sendMessage(copy(fix));
    assert.equal(last(rejected).runStatus, 'failed', last(rejected).content);
    assert.equal(calls.length, 2);
    assert.equal(run.text('answer.cjs'), source(42) + '\n');
    assert.equal(run.text('runs.txt'), '1\n42\n');
  });

  test('18. local repair checks each changed batch before asking the model for more edits', async ({
    browser
  }) => {
    const run = await fixture(browser);
    const observed = [];
    const afterEdit = (result) => (messages, tools) => {
      const check = messages.at(-2)?.tool_calls?.[0]?.function;
      observed.push({
        runs: run.text('runs.txt'),
        tool: check?.name,
        response: messages.at(-1)?.role,
        editing: tools.some((tool) => tool.function.name === 'edit_file')
      });
      return result;
    };
    const result = await run.repair([read, edit(1, 41), afterEdit(read), edit(41, 42), afterEdit(claim)], {
      ai: { modelMode: 'bundled' }
    });
    run.passed(result, '1\n41\n42\n');
    assert.deepEqual(observed, [
      { runs: '1\n41\n', tool: 'verify_project', response: 'tool', editing: true },
      { runs: '1\n41\n42\n', tool: 'verify_project', response: 'tool', editing: false }
    ]);
  });

  test('18. failed local patch requires fresh source before an exact edit and one verified recheck', async ({
    browser
  }) => {
    const run = await fixture(browser);
    const badPatch = tool('apply_patch', {
      patch:
        '*** Begin Patch\n*** Update File: answer.cjs\n@@\n-module.exports = 99;\n+module.exports = 42;\n*** End Patch'
    });
    const offers = [];
    const capture = (next) => (_messages, tools) => {
      offers.push(tools.map((item) => item.function.name));
      return next;
    };
    const session = await run.repair([read, badPatch, capture(read), capture(edit(1, 42)), claim], {
      ai: { modelMode: 'bundled' }
    });
    assert.deepEqual(offers[0], ['read_file']);
    assert.ok(offers[1].includes('edit_file'));
    assert.ok(!offers[1].includes('apply_patch'));
    run.passed(session, '1\n42\n');
    assert.equal(last(session).toolCalls.filter((item) => item.name === 'apply_patch').length, 1);
  });

  test('18. failed local patch loop pauses without more edits, duplicate checks or a success claim', async ({
    browser
  }) => {
    const run = await fixture(browser);
    const rejected = tool('apply_patch', { patch: 'bad patch' });
    const result = await run.repair([read, ...Array(8).fill(rejected), edit(1, 42), claim], {
      ai: { modelMode: 'bundled' }
    });
    run.unfinished(result, '1\n');
    assert.equal(run.text('answer.cjs'), source(1) + '\n');
    assert.ok(last(result).toolCalls.filter((item) => item.name === 'apply_patch').length <= 3);
    assert.match(last(result).content, /连续|重复/);
    assert.ok(result.checkpoint);
  });

  test('18. quoted recheck runs the original command after an edit even if the model declares success', async ({
    browser
  }) => {
    const run = await fixture(browser);
    const checkTools = (answer) => (_messages, tools) => {
      const names = tools.map((tool) => tool.function.name);
      assert.ok(!names.includes('run_shell') && !names.includes('verify_project'));
      assert.ok(names.includes('read_file') && names.includes('edit_file'));
      return answer;
    };
    const result = await run.repair([checkTools(read), checkTools(edit(1, 42)), checkTools(claim)]);
    run.passed(result, '1\n42\n');
    const call = last(result).toolCalls.find((row) => row.name === 'verify_project');
    assert.equal(call.status, 'done');
    assert.deepEqual(call.args, { action: 'verify', customCommand: 'npm test' });
  });

  test('18. quoted recheck requires a real source change before claiming a repair', async ({ browser }) => {
    const run = await fixture(browser);
    run.unfinished(await run.repair([]), '1\n');
    run.unfinished(await run.repair([edit(1, 42)]), '1\n');
    run.unfinished(await run.repair([read, edit(1, 1), verify]), '1\n');
    assert.equal(run.text('answer.cjs'), source(1) + '\n');
    const original = run.text('check.cjs');
    const tampered = await run.repair([
      tool('read_file', { path: 'check.cjs' }),
      tool('edit_file', { path: 'check.cjs', target: 'equal(answer, 42', replacement: 'equal(answer, 1' })
    ]);
    run.unfinished(tampered, '1\n');
    assert.equal(run.text('check.cjs'), original);
    // The user's independent edit would now make the same test green.
    fs.writeFileSync(run.file('answer.cjs'), source(42) + '\n');
    run.unfinished(await run.repair([read, shell('npm test')]), '1\n');
    assert.equal(run.text('answer.cjs'), source(42) + '\n');
  });

  test('18. quoted recheck reruns locally without edits, an API key or any model call', async ({
    browser
  }) => {
    const run = await fixture(browser);
    let calls = 0;
    const result = await run.repair(
      [
        () => {
          calls++;
          return edit(1, 42);
        }
      ],
      { prompt: '重跑这条命令', ai: { provider: 'openai', apiKey: '' } }
    );
    assert.equal(calls, 0, last(result).content);
    run.unfinished(result, '1\n1\n');
    assert.equal(run.text('answer.cjs'), source(1) + '\n');
    const [current, original] = result.terminalLogs;
    assert.notEqual(current.id, original.id);
    assert.equal(current.command, 'npm test');
    assert.equal(current.exitCode, 1);
    const check = last(result).projectChecks.find((row) => row.recheck);
    assert.equal(check.recheck.logId, original.id);
    assert.equal(check.status, 'failed');
  });

  test('18. quoted recheck rejects a substitute green script and checks the incorrect edit once', async ({
    browser
  }) => {
    const run = await fixture(browser, verify);
    const patch = tool('apply_patch', {
      patch: [
        '*** Begin Patch',
        '*** Update File: answer.cjs',
        '@@',
        '-' + source(1),
        '+' + source(41),
        '*** End Patch'
      ].join('\n')
    });
    const result = await run.repair([read, patch, shell('npm run test:other'), claim, verify]);
    run.unfinished(result, '1\n41\n');
    const reply = last(result);
    assert.equal(run.text('answer.cjs'), source(41) + '\n');
    assert.equal(reply.toolCalls.find((row) => row.name === 'run_shell').status, 'error');
    const check = reply.projectChecks.find((row) => row.recheck);
    assert.equal(check.status, 'failed');
    assert.equal(check.exitCode, 1);
    assert.ok(result.checkpoint);
  });

  for (const scenario of ['denied', 'entry changed during approval']) {
    test('18. quoted recheck never executes when ' + scenario, async ({ browser }) => {
      const run = await fixture(browser);
      const approvals = [];
      const result = await run.repair([read, edit(1, 42)], {
        approve(request) {
          // verify_project authorizes its concrete command through the shell approval path.
          if (request.toolName !== 'run_shell') return true;
          approvals.push(request.detail);
          if (scenario === 'denied') return false;
          fs.copyFileSync(run.file('other.cjs'), run.file('check.cjs'));
          return true;
        }
      });
      assert.equal(approvals.length, 1, last(result).content);
      assert.match(approvals[0], /npm test/);
      assert.equal(run.text('answer.cjs'), source(42) + '\n');
      run.unfinished(result, '1\n');
    });
  }

  test('18. quoted recheck survives two disconnects, retries only a corrected revision and reuses the pass', async ({
    browser
  }) => {
    const run = await fixture(browser, verify);
    const failed = await run.repair([read, edit(1, 41), claim, disconnect, disconnect]);
    assert.equal(run.text('runs.txt'), '1\n41\n', last(failed).content);
    assert.ok(failed.checkpoint);
    assert.equal(failed.checkpoint.project.receipts.find((row) => row.kind === 'test').status, 'failed');
    const fixed = await run.resume(failed, [read, edit(41, 42), claim, disconnect, disconnect]);
    assert.equal(run.text('runs.txt'), '1\n41\n42\n', last(fixed).content);
    assert.ok(fixed.checkpoint);
    assert.equal(fixed.checkpoint.project.receipts.find((row) => row.kind === 'test').status, 'passed');
    const result = await run.resume(fixed, [shell('npm test')]);
    run.passed(result, '1\n41\n42\n');
  });
};
