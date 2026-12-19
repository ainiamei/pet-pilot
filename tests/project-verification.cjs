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
    const job = (rounds) =>
      orchestrate(browser, rounds, {
        workspace: dir,
        ai: { requireApprovalForSensitive: false, harnessLearningEnabled: false }
      });
    return { file, read, job };
  }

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
