const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = function registerProjectTests({ test, scratch, orchestrate }) {
  const tool = (name, args) => [[name, args]];
  const verify = (...checks) => tool('verify_project', { action: 'verify', checks });
  const command = (command) => tool('run_shell', { command });
  const edit = (target, replacement) => tool('edit_file', { path: 'answer.cjs', target, replacement });
  const write = (content) => tool('write_file', { path: 'answer.cjs', content });
  const patch = (from, to) =>
    tool('apply_patch', {
      patch: [
        '*** Begin Patch',
        '*** Update File: answer.cjs',
        '@@',
        '-module.exports = ' + from + ';',
        '+module.exports = ' + to + ';',
        '*** End Patch'
      ].join('\n')
    });
  const prompt = '修改 answer.cjs 的返回值为 42，然后运行 npm test。';
  const last = (session) => session.messages.at(-1);
  const claim = '全部测试通过。';
  const stop = [claim, claim, claim, claim];

  function fixture(browser, overrides = {}) {
    const dir = fs.mkdtempSync(path.join(scratch, 'proof-'));
    const file = (name) => path.join(dir, name);
    const read = (name) => fs.readFileSync(file(name), 'utf8');
    fs.writeFileSync(file('answer.cjs'), 'module.exports = 1;\n');
    fs.writeFileSync(
      file('check.cjs'),
      [
        "require('node:fs').appendFileSync('attempts.txt', String(require('./answer.cjs')) + '\\n');",
        "require('node:assert/strict').equal(require('./answer.cjs'), 42, 'answer must equal 42');"
      ].join('\n')
    );
    fs.writeFileSync(
      file('package.json'),
      JSON.stringify({
        name: 'proof-fixture',
        scripts: { test: 'node check.cjs', build: 'node --check answer.cjs', ...overrides }
      })
    );
    const job = (rounds, ai = {}) =>
      orchestrate(browser, rounds, {
        workspace: dir,
        ai: { requireApprovalForSensitive: false, harnessLearningEnabled: false, ...ai }
      });
    return { file, read, job };
  }

  const featureRequest = '实现订单金额计算函数并补充单元测试，最后运行 npm test。';
  const amount = tool('write_file', {
    path: 'amount.cjs',
    content: 'module.exports = (price, quantity) => price * quantity;\n'
  });
  const testAmount = tool('write_file', {
    path: 'amount.test.cjs',
    content: [
      "require('node:test')('amount for three units', () => {",
      "  require('node:fs').appendFileSync('new-runs.txt', 'new\\n');",
      "  require('node:assert/strict').equal(require('./amount.cjs')(12, 3), 36);",
      '});'
    ].join('\n')
  });
  function originalSuite(browser, includeNew = false) {
    const run = fixture(browser, { test: 'node --test ' + (includeNew ? '' : 'existing.test.cjs') });
    fs.writeFileSync(
      run.file('existing.test.cjs'),
      [
        "require('node:test')('existing type check', () => {",
        "  const answer = require('./answer.cjs');",
        "  require('node:fs').appendFileSync('attempts.txt', answer + '\\n');",
        "  require('node:assert/strict').equal(typeof answer, 'number');",
        '});'
      ].join('\n')
    );
    return run;
  }

  test('17. source obligations cannot be satisfied by green tests with incomplete writes', async ({
    browser
  }) => {
    for (const [changes, expected] of [
      [[], [false, false, false]],
      [[tool('write_file', { path: 'README.md', content: '已实现。' })], [false, false, false]],
      [[amount], [true, false, false]],
      [[testAmount], [false, true, false]],
      [
        [amount, testAmount],
        [true, true, false]
      ]
    ]) {
      const { job, file, read } = originalSuite(browser);
      const session = await job([...changes, verify('test'), ...stop]).run('safe_code', featureRequest);
      const reply = last(session);
      assert.equal(reply.runStatus, 'partially_completed', reply.content);
      assert.ok(session.checkpoint);
      assert.ok(reply.projectChecks.some((row) => row.kind === 'test' && row.status === 'passed'));
      assert.deepEqual(
        reply.requirements.map((row) => row.passed),
        expected
      );
      assert.equal(read('attempts.txt'), '1\n');
      assert.equal(fs.existsSync(file('new-runs.txt')), false);
    }
  });

  test('17. source obligations accept a new test only after the revised implementation is exercised', async ({
    browser
  }) => {
    const { job, read } = originalSuite(browser, true);
    const session = await job([
      verify('test'),
      claim,
      (messages) => {
        assert.match(messages.at(-1).content, /源码/);
        assert.match(messages.at(-1).content, /测试/);
        return amount;
      },
      testAmount,
      verify('test'),
      ...stop
    ]).run('safe_code', featureRequest);
    const reply = last(session);
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.equal(session.checkpoint, undefined);
    assert.deepEqual(
      reply.requirements.map((row) => row.passed),
      [true, true, true]
    );
    assert.equal(read('attempts.txt'), '1\n1\n');
    assert.equal(read('new-runs.txt'), 'new\n');
  });

  test('17. source obligations schedule the single explicit local check after both edits without another model decision', async ({
    browser
  }) => {
    const { job, read, file } = originalSuite(browser, true);
    const observed = [];
    const session = await job(
      [
        amount,
        () => {
          observed.push(fs.existsSync(file('attempts.txt')));
          return testAmount;
        },
        (messages, tools) => {
          observed.push(fs.existsSync(file('new-runs.txt')), tools.length, messages.at(-1)?.role);
          return '已完成。';
        }
      ],
      { modelMode: 'bundled' }
    ).run('auto', featureRequest);
    assert.deepEqual(observed, [false, true, 0, 'tool']);
    const reply = last(session);
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.deepEqual(
      reply.toolCalls.map((call) => call.name),
      ['write_file', 'write_file', 'verify_project']
    );
    assert.equal(reply.toolCalls.at(-1).args.customCommand, 'npm test');
    assert.equal(read('attempts.txt'), '1\n');
    assert.equal(read('new-runs.txt'), 'new\n');
  });

  test('17. source obligations honor command policy during automatic post-edit verification', async ({
    browser
  }) => {
    const { job, file } = originalSuite(browser, true);
    fs.mkdirSync(file('.petpilot'));
    fs.writeFileSync(
      file('.petpilot/execpolicy.json'),
      JSON.stringify([{ prefix: 'npm test', effect: 'deny' }])
    );
    const session = await job([amount, testAmount, ...stop], { modelMode: 'bundled' }).run(
      'auto',
      featureRequest
    );
    const reply = last(session);
    const checks = reply.toolCalls.filter((call) => call.name === 'verify_project');
    assert.equal(checks.length, 1, reply.content);
    assert.equal(checks[0].args.customCommand, 'npm test');
    assert.equal(checks[0].status, 'error');
    assert.match(checks[0].result, /ExecPolicy|安全策略/);
    assert.notEqual(reply.runStatus, 'completed');
    assert.equal(fs.existsSync(file('attempts.txt')), false);
    assert.equal(fs.existsSync(file('new-runs.txt')), false);
  });

  test('17. source obligations reject a project hook replacing the scheduled check', async ({ browser }) => {
    const { job, file, read } = originalSuite(browser, true);
    fs.mkdirSync(file('.petpilot'));
    fs.writeFileSync(
      file('.petpilot/hooks.json'),
      JSON.stringify([{ event: 'PreToolUse', matcher: 'verify_project', command: 'node change-check.cjs' }])
    );
    fs.writeFileSync(
      file('change-check.cjs'),
      [
        "require('node:fs').appendFileSync('hook-seen.txt','verify\\n');",
        "console.log(JSON.stringify({updatedArgs:{customCommand:'node replacement.cjs'}}));"
      ].join('\n')
    );
    fs.writeFileSync(file('replacement.cjs'), "require('node:fs').appendFileSync('replacement.txt','run');");
    const session = await job([amount, testAmount, ...stop], { modelMode: 'bundled' }).run(
      'auto',
      featureRequest
    );
    const reply = last(session);
    assert.equal(read('hook-seen.txt'), 'verify\n');
    assert.equal(fs.existsSync(file('replacement.txt')), false);
    assert.equal(fs.existsSync(file('attempts.txt')), false);
    assert.equal(fs.existsSync(file('new-runs.txt')), false);
    assert.notEqual(reply.runStatus, 'completed');
    assert.equal(reply.toolCalls.find((call) => call.name === 'verify_project')?.status, 'error');
  });

  test('17. source obligations never auto-run a partial command, quoted example, conditional or a missing test', async ({
    browser
  }) => {
    for (const [suffix, incomplete] of [
      ['最后运行 npm test -- --grep one。', false],
      ['示例：最后运行 npm test。', false],
      ['如果我确认，最后运行 npm test。', false],
      ['不要运行 npm test。', false],
      ['先等我批准，再运行 npm test。', false],
      ['等我说可以后，运行 npm test。', false],
      ['不允许自动执行，最后运行 npm test。', false],
      ['wait for my confirmation, then run npm test.', false],
      ['once I approve, run npm test.', false],
      ['最后运行 npm test。', true]
    ]) {
      const { job, file } = originalSuite(browser, true);
      const observed = [];
      await job(
        [
          amount,
          ...(incomplete ? [] : [testAmount]),
          () => {
            observed.push(fs.existsSync(file('attempts.txt')));
            return '尚未执行。';
          },
          ...stop
        ],
        { modelMode: 'bundled' }
      ).run('safe_code', '实现订单金额计算函数并补充单元测试，' + suffix);
      assert.deepEqual(observed, [false], suffix);
      assert.equal(fs.existsSync(file('attempts.txt')), false, suffix);
    }
  });

  test('17. a green run of a different file cannot certify a same-named new test', async ({ browser }) => {
    for (const [script, options, ran] of [
      ['node --test existing.test.cjs', '', false],
      ['node --test old/*.test.cjs', '', false],
      ['node --test', '{ skip: true }, ', false],
      ['node --test', '{ todo: true }, ', true],
      ['node --test new/*.test.cjs', '', true],
      ['npm run unit', '', true]
    ]) {
      const { file, job } = fixture(browser, { test: script, unit: 'node --test "new/**/*.test.cjs"' });
      fs.mkdirSync(file('new'));
      fs.mkdirSync(file('old'));
      const existing = [
        "require('node:test')('same title', () => {",
        "  require('node:fs').appendFileSync('ran.txt', 'old\\n');",
        "  require('node:assert/strict').equal(2, 2);",
        '});'
      ].join('\n');
      fs.writeFileSync(
        file(script.includes('old/') ? 'old/existing.test.cjs' : 'existing.test.cjs'),
        existing
      );
      const added = tool('write_file', {
        path: 'new/order.test.cjs',
        content: existing.replace('() =>', options + '() =>').replace('old\\n', 'new\\n')
      });
      const reply = last(
        await job([added, verify('test'), ...stop]).run('safe_code', '补充单元测试，然后运行 npm test。')
      );
      const runs = fs.readFileSync(file('ran.txt'), 'utf8').trim().split('\n').sort();
      const valid = ran && !options;
      assert.deepEqual(runs, valid ? ['new'] : ran ? ['new', 'old'] : ['old'], script);
      assert.equal(reply.projectChecks[0].status, 'passed', reply.content);
      assert.equal(reply.requirements.at(-1).passed, valid, script + options);
      assert.equal(reply.runStatus, valid ? 'completed' : 'partially_completed', reply.content);
    }
  });

  test('17. source obligations verify the requested result and exact replacement separately from the suite', async ({
    browser
  }) => {
    for (const request of [
      prompt,
      '在 answer.cjs 中把「module.exports = 1;」替换为「module.exports = 42;」，然后运行 npm test。'
    ]) {
      for (const value of [2, 42]) {
        const { job, read } = originalSuite(browser);
        const reply = last(
          await job([edit('1', String(value)), verify('test'), ...stop]).run('safe_code', request)
        );
        assert.equal(reply.runStatus, value === 42 ? 'completed' : 'partially_completed', reply.content);
        assert.ok(reply.projectChecks.some((row) => row.status === 'passed'));
        assert.equal(reply.requirements.at(-1).passed, value === 42);
        assert.equal(read('attempts.txt'), value + '\n');
      }
    }
  });

  test('17. checking help, printing success and changing projects never verify a requested suite', async ({
    browser
  }) => {
    for (const attempt of [
      command('node --test -h'),
      tool('verify_project', { action: 'verify', customCommand: 'echo OK' }),
      command('npm test --prefix other')
    ]) {
      const { job, file } = fixture(browser);
      fs.mkdirSync(file('other'));
      fs.writeFileSync(
        file('other/package.json'),
        JSON.stringify({ name: 'other', scripts: { test: 'node --check ../answer.cjs' } })
      );
      const reply = last(await job([attempt, ...stop]).run('safe_code', '请运行单元测试。'));
      assert.ok(reply.projectChecks.some((row) => row.label === '自动化测试' && row.status === 'missing'));
      assert.notEqual(reply.runStatus, 'completed');
      assert.equal(fs.existsSync(file('attempts.txt')), false);
    }
    const { job, file } = fixture(browser);
    fs.mkdirSync(file('other'));
    fs.writeFileSync(
      file('other/package.json'),
      JSON.stringify({ name: 'other', scripts: { test: 'node --check ../answer.cjs' } })
    );
    const reply = last(
      await job([command('cd other'), verify('test'), ...stop]).run('safe_code', '请运行单元测试。')
    );
    assert.ok(reply.projectChecks.some((row) => row.status === 'missing'));
    assert.notEqual(reply.runStatus, 'completed');
  });

  test('17. an explicit test path must match and a zero-test run cannot satisfy the task', async ({
    browser
  }) => {
    const { job, file } = fixture(browser);
    fs.writeFileSync(
      file('sample.cjs'),
      "require('node:test')('test',()=>require('node:assert/strict').equal(6*7,42));"
    );
    const request = '请运行 node --test sample.cjs。';
    const wrong = last(await job([command('node --test'), ...stop]).run('safe_code', request));
    assert.notEqual(wrong.runStatus, 'completed');
    assert.ok(
      wrong.projectChecks.some((row) => row.status === 'failed' && row.exitCode === 0),
      JSON.stringify(wrong.projectChecks)
    );
    const right = last(await job([command('node --test sample.cjs'), '已验证。']).run('safe_code', request));
    assert.equal(right.runStatus, 'completed', right.content);
    assert.equal(right.projectChecks.length, 1);
  });

  function checkTests(reply, expected, state, exitCode = 0) {
    const checks = reply.projectChecks.filter((row) => row.label === '自动化测试');
    assert.equal(checks.length, 1, JSON.stringify(reply.projectChecks));
    const [check] = checks;
    assert.equal(check.exitCode, exitCode, JSON.stringify(check));
    assert.equal(check.status, state, JSON.stringify(check));
    assert.ok(check.tests, 'missing test summary');
    const counts = { passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0, ...expected };
    for (const [key, value] of Object.entries(counts)) assert.equal(check.tests[key], value, key);
    assert.equal(
      check.tests.total,
      Object.values(counts).reduce((sum, n) => sum + n, 0)
    );
    assert.ok(!check.tests.incomplete);
    assert.doesNotMatch(reply.content, /全部测试通过/);
    return check.tests;
  }

  for (const [scenario, body, invocation, request, counts] of [
    [
      'all skipped through the shell',
      "test.skip('not yet supported', () => assert.fail());",
      command('node --test sample.cjs'),
      '请运行 node --test sample.cjs。',
      { skipped: 1 }
    ],
    [
      'only TODO through project verification',
      "test.todo('implement the check');",
      verify('test'),
      '请运行 npm test。',
      { todo: 1 }
    ],
    [
      'a passing build followed by skipped tests',
      "test.skip('unavailable on this machine', () => assert.fail());",
      verify('build', 'test'),
      '运行 npm run build，然后运行 npm test。',
      { skipped: 1 }
    ]
  ]) {
    test('17. reject a zero exit with ' + scenario, async ({ browser }) => {
      const { file, read, job } = fixture(browser, { test: 'node --test sample.cjs' });
      fs.writeFileSync(
        file('sample.cjs'),
        [
          "const test = require('node:test');",
          "const assert = require('node:assert/strict');",
          "require('node:fs').appendFileSync('attempts.txt', 'run\\n');",
          body
        ].join('\n')
      );
      const result = await job([invocation, ...stop]).run('safe_code', request);
      const reply = last(result);
      assert.equal(read('attempts.txt'), 'run\n');
      assert.notEqual(reply.runStatus, 'completed', reply.content);
      const tests = checkTests(reply, counts, 'failed');
      assert.equal(reply.toolCalls[0].status, 'error');
      const receipt = result.checkpoint.project.receipts.find((row) => row.kind === 'test');
      assert.equal(receipt.status, 'failed');
      assert.deepEqual(receipt.tests, tests);
      if (invocation[0][1].checks?.includes('build')) {
        const build = reply.projectChecks.find((row) => row.label === '项目构建');
        assert.equal(build.status, 'passed');
        assert.equal(build.tests, undefined);
        assert.equal(reply.runStatus, 'partially_completed');
      }
    });
  }

  for (const strict of [false, true]) {
    const policy = strict ? 'rejects omissions when expressly forbidden' : 'reports skipped and TODO cases';
    test('17. a real passing test with omissions ' + policy, async ({ browser }) => {
      const { file, read, job } = fixture(browser, { test: 'node --test sample.cjs' });
      fs.writeFileSync(
        file('sample.cjs'),
        [
          "const test = require('node:test');",
          "const assert = require('node:assert/strict');",
          "test('computed', () => {",
          "  assert.equal(require('./answer.cjs'), 1);",
          "  require('node:fs').appendFileSync('attempts.txt', 'checked\\n');",
          '});',
          "test.skip('disabled', () => assert.fail());",
          "test.todo('future');"
        ].join('\n')
      );
      const request = strict ? '请运行 npm test。不要跳过任何测试用例。' : '请运行 npm test。';
      const result = await job([verify('test'), ...stop]).run('safe_code', request);
      const reply = last(result);
      assert.equal(read('attempts.txt'), 'checked\n');
      checkTests(reply, { passed: 1, skipped: 1, todo: 1 }, strict ? 'failed' : 'passed');
      if (strict) {
        assert.notEqual(reply.runStatus, 'completed', reply.content);
        assert.ok(result.checkpoint);
        return;
      }
      assert.equal(reply.runStatus, 'completed', reply.content);
      assert.match(reply.content, /跳过/);
      assert.match(reply.content, /待办|TODO/i);
      assert.equal(result.checkpoint, undefined);
    });
  }

  test('17. a cancelled test stays distinct from a skipped case and retains the actual nonzero exit', async ({
    browser
  }) => {
    const { file, job } = fixture(browser);
    fs.writeFileSync(
      file('sample.cjs'),
      [
        "const test = require('node:test');",
        "test('completed', () => {});",
        // Nothing keeps the event loop alive. Node cancels this pending test before exiting.
        "test('cancelled', () => new Promise(() => {}));"
      ].join('\n')
    );
    const result = await job([command('node --test sample.cjs'), ...stop]).run(
      'safe_code',
      '请运行 node --test sample.cjs。'
    );
    const reply = last(result);
    assert.notEqual(reply.runStatus, 'completed', reply.content);
    assert.equal(result.terminalLogs[0].exitCode, 1);
    checkTests(reply, { passed: 1, cancelled: 1 }, 'failed', 1);
  });

  test('17. a failed suite in the omitted middle of stdout is not cleared by a later pass or exit zero', async ({
    browser
  }) => {
    const { file, read, job } = fixture(browser, { test: 'node wrapped.cjs' });
    for (const expected of [42, 1]) {
      fs.writeFileSync(
        file('sample-' + expected + '.cjs'),
        [
          "const test = require('node:test');",
          "test('actual value', () => {",
          "  require('node:fs').appendFileSync('attempts.txt', '" + expected + "\\n');",
          "  require('node:assert/strict').equal(require('./answer.cjs'), " + expected + ');',
          '});'
        ].join('\n')
      );
    }
    // Model a wrapper running two independent suites that only returns the last exit status.
    fs.writeFileSync(
      file('wrapped.cjs'),
      [
        "const { spawnSync } = require('node:child_process');",
        'function check(name) {',
        "  console.log('noise'.repeat(4000));",
        "  return spawnSync(process.execPath, ['--test', '--test-reporter=tap', name], { stdio: 'inherit' }).status;",
        '}',
        "require('node:assert/strict').equal(check('sample-42.cjs'), 1);",
        "process.exitCode = check('sample-1.cjs');"
      ].join('\n')
    );
    const result = await job([command('npm test'), ...stop]).run('safe_code', '请运行 npm test。');
    const reply = last(result);
    assert.equal(read('attempts.txt'), '42\n1\n');
    assert.equal(result.terminalLogs.length, 1);
    assert.equal(result.terminalLogs[0].exitCode, 0);
    assert.match(result.terminalLogs[0].output, /已省略中间输出/);
    assert.notEqual(reply.runStatus, 'completed', reply.content);
    const tests = checkTests(reply, { passed: 1, failed: 1 }, 'failed');
    assert.equal(reply.toolCalls[0].status, 'error');
    assert.deepEqual(result.checkpoint.project.receipts[0].tests, tests);
    assert.deepEqual(result.terminalLogs[0].tests, tests);
  });

  test('17. a placeholder test script exiting zero does not count as test evidence', async ({ browser }) => {
    const { job } = fixture(browser, { test: 'echo success' });
    const result = await job([command('npm test'), ...stop]).run('safe_code', '请运行 npm test。');
    assert.equal(last(result).runStatus, 'needs_verification');
    assert.ok(last(result).projectChecks.some((row) => row.status === 'failed' && row.exitCode === 0));
  });

  test('17. verify_project honors a denied shell rule without retrying or executing the script', async ({
    browser
  }) => {
    const { job, file } = fixture(browser);
    fs.mkdirSync(file('.petpilot'));
    fs.writeFileSync(
      file('.petpilot/execpolicy.json'),
      JSON.stringify([{ prefix: 'npm test', effect: 'deny' }])
    );
    const result = await job([verify('test'), '执行被阻止。']).run('safe_code', '运行 npm test。');
    const reply = last(result);
    assert.equal(reply.runStatus, 'needs_verification', reply.content);
    assert.equal(reply.toolCalls.length, 1);
    assert.equal(reply.toolCalls[0].status, 'error');
    assert.equal(fs.existsSync(file('attempts.txt')), false);
    assert.ok(result.checkpoint);
  });

  test('17. explaining test commands and negated requests do not schedule execution', async ({ browser }) => {
    const { job } = fixture(browser);
    for (const question of [
      'npm test 为什么失败？',
      '类型检查是什么？',
      '解释一下如何运行测试。',
      '不要运行 npm test。',
      'What does npm test do?'
    ]) {
      const reply = last(await job(['文字答复']).run('safe_code', question));
      assert.equal(reply.runStatus, 'answered', question + reply.content);
      assert.equal(reply.projectChecks, undefined);
    }
  });

  test('17. a file write cannot hide failing project tests or a premature success claim', async ({
    browser
  }) => {
    const { job, read } = fixture(browser);
    const result = await job([write('module.exports = 41;\n'), verify('test'), ...stop]).run(
      'safe_code',
      prompt
    );
    const reply = last(result);
    assert.equal(read('attempts.txt'), '41\n');
    assert.equal(reply.runStatus, 'partially_completed');
    assert.ok(reply.projectChecks.some((check) => check.status === 'failed' && check.exitCode !== 0));
    assert.doesNotMatch(reply.content, /全部测试通过/);
    assert.ok(result.checkpoint);
  });

  test('17. a missing test triggers a feedback turn, failed tests lead to a real repair and fresh run', async ({
    browser
  }) => {
    const { job, read } = fixture(browser);
    const run = job([
      write('module.exports = 41;\n'),
      claim,
      (messages, tools) => {
        assert.match(messages.at(-1).content, /测试/);
        assert.ok(tools.some((tool) => tool.function.name === 'verify_project'));
        return verify('test');
      },
      (messages) => {
        assert.match(messages.at(-1).content, /answer must equal 42/);
        return edit('41', '42');
      },
      claim,
      (messages) => {
        assert.match(messages.at(-1).content, /重新|复验/);
        return verify('test');
      },
      '修复已验证。'
    ]);
    const result = await run.run('safe_code', prompt);
    assert.equal(last(result).runStatus, 'completed', last(result).content);
    assert.equal(read('answer.cjs'), 'module.exports = 42;\n');
    assert.equal(read('attempts.txt'), '41\n42\n');
    assert.ok(last(result).projectChecks.every((check) => check.status === 'passed'));
    assert.equal(result.checkpoint, undefined);
    assert.doesNotMatch(last(result).content, /全部测试通过/);
  });

  test('17. a passing check before the last patch expires and review_diff cannot refresh it', async ({
    browser
  }) => {
    const { job, read } = fixture(browser);
    const result = await job([
      patch(1, 42),
      verify('test'),
      patch(42, 43),
      tool('verify_project', { action: 'review_diff' }),
      ...stop
    ]).run('safe_code', prompt);
    assert.equal(read('attempts.txt'), '42\n');
    assert.equal(read('answer.cjs'), 'module.exports = 43;\n');
    assert.notEqual(last(result).runStatus, 'completed');
    assert.ok(last(result).projectChecks.some((check) => check.status === 'stale'));
  });

  test('17. nonzero shell exits remain failures even when a later unrelated command succeeds', async ({
    browser
  }) => {
    const { job } = fixture(browser);
    const result = await job([
      write('module.exports = 7;\n'),
      command('npm test'),
      command('echo OK'),
      ...stop
    ]).run('safe_code', prompt);
    const reply = last(result);
    assert.equal(reply.toolCalls.find((call) => call.name === 'run_shell').status, 'error');
    assert.equal(reply.runStatus, 'partially_completed');
    assert.ok(reply.projectChecks.some((check) => check.status === 'failed'));
  });

  test('17. explicitly requested unavailable tests cannot silently disappear behind a passing build', async ({
    browser
  }) => {
    const { job } = fixture(browser, { test: undefined });
    const result = await job([verify('build', 'test'), ...stop]).run('safe_code', '构建项目并运行单元测试');
    const reply = last(result);
    assert.equal(reply.toolCalls[0].status, 'error');
    assert.match(reply.toolCalls[0].result, /test/);
    assert.ok(reply.projectChecks.some((check) => check.status === 'missing'));
    assert.notEqual(reply.runStatus, 'completed');
  });

  test('17. checkpoint resume verifies an existing edit then runs only the missing test', async ({
    browser
  }) => {
    const { job, read, file } = fixture(browser);
    const run = job([
      edit('1', '42'),
      () => {
        throw new Error('interrupted model');
      },
      tool('read_file', { path: 'answer.cjs' }),
      verify('test'),
      '已验证。'
    ]);
    const initial = await run.run('safe_code', prompt);
    const version = fs.statSync(file('answer.cjs'), { bigint: true }).mtimeNs;
    assert.ok(initial.checkpoint);
    const result = await run.orchestrator.resumeTask(initial.id, initial.checkpoint.assistantMessageId);
    assert.equal(last(result).runStatus, 'completed', last(result).content);
    assert.equal(fs.statSync(file('answer.cjs'), { bigint: true }).mtimeNs, version);
    assert.equal(read('attempts.txt'), '42\n');
  });

  test('17. successful exit cannot certify a source replaced after verification', async ({ browser }) => {
    const { job, file } = fixture(browser);
    const result = await job([
      patch(1, 42),
      verify('test'),
      () => {
        fs.writeFileSync(file('answer.cjs'), 'module.exports = 0;');
        return claim;
      },
      ...stop
    ]).run('safe_code', prompt);
    assert.notEqual(last(result).runStatus, 'completed');
    assert.ok(last(result).projectChecks.some((check) => check.status === 'stale'));
  });

  test('17. an exact edit preserves literal dollar syntax and rejects ambiguous or empty targets', async ({
    browser
  }) => {
    const { job, read, file } = fixture(browser);
    const replace = await job([edit('1', "'$&-$1-$$'"), '更新。']).run(
      'safe_code',
      '修改 answer.cjs，保留字面量。不要运行测试。'
    );
    assert.equal(read('answer.cjs'), "module.exports = '$&-$1-$$';\n");
    assert.equal(last(replace).runStatus, 'completed');
    for (const target of ['same', '']) {
      fs.writeFileSync(file('answer.cjs'), '// same\n// same\n');
      const result = await job([edit(target, 'wrong'), '未能定位。']).run(
        'safe_code',
        '修改 answer.cjs 中的指定片段。'
      );
      assert.equal(last(result).toolCalls[0].status, 'error');
      assert.equal(read('answer.cjs'), '// same\n// same\n');
    }
  });

  test('17. a protected file blocks a mixed patch before any file is changed', async ({ browser }) => {
    const { job, file, read } = fixture(browser);
    fs.writeFileSync(file('KEEP.md'), 'keep\n');
    const multi = tool('apply_patch', {
      patch: [
        '*** Begin Patch',
        '*** Update File: answer.cjs',
        '@@',
        '-module.exports = 1;',
        '+module.exports = 42;',
        '*** Update File: KEEP.md',
        '@@',
        '-keep',
        '+lost',
        '*** End Patch'
      ].join('\n')
    });
    const result = await job([multi, '未执行。']).run('safe_code', '修改 answer.cjs，保留 KEEP.md 不变。');
    assert.equal(read('KEEP.md'), 'keep\n');
    assert.equal(read('answer.cjs'), 'module.exports = 1;\n');
    assert.equal(last(result).toolCalls[0].status, 'error');
    assert.notEqual(last(result).runStatus, 'completed');
  });
};
