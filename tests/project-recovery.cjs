const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = function register({ test, scratch, orchestrate }) {
  const tool = (name, args) => [[name, args]];
  const verify = (...checks) => tool('verify_project', { action: 'verify', checks });
  const custom = (customCommand) => tool('verify_project', { action: 'verify', customCommand });
  const source = (n) => 'module.exports = ' + n + ';';
  const patch = (n, from = 1) =>
    tool('apply_patch', {
      patch: [
        '*** Begin Patch',
        '*** Update File: answer.cjs',
        '@@',
        '-' + source(from),
        '+' + source(n),
        '*** End Patch'
      ].join('\n')
    });
  const readSource = tool('read_file', { path: 'answer.cjs' });
  const edit = (from, to) =>
    tool('edit_file', { path: 'answer.cjs', target: source(from), replacement: source(to) });
  const task = '修改 answer.cjs 的返回值为 42，运行 npm test。根据测试报错修复并重新验证。';
  const finish = Array(4).fill('已经全部通过。');
  const last = (session) => session.messages.at(-1);
  const copy = (session) => JSON.parse(JSON.stringify(session));

  function fixture(browser) {
    const workspace = fs.mkdtempSync(path.join(scratch, 'project-recovery-'));
    const file = (name) => path.join(workspace, name);
    const read = (name) => fs.readFileSync(file(name), 'utf8');
    const config = (script) =>
      JSON.stringify({ name: 'project-recovery', scripts: { build: 'node run.cjs build', test: script } });
    fs.writeFileSync(file('package.json'), config('node run.cjs test'));
    fs.writeFileSync(file('answer.cjs'), source(1) + '\n');
    // The failure marker exists only after an actual child ran. It cannot be
    // recovered from the user's request, the tool arguments or the source file.
    fs.writeFileSync(
      file('run.cjs'),
      [
        "const fs = require('node:fs');",
        'const kind = process.argv[2];',
        "const answer = require('./answer.cjs');",
        "fs.appendFileSync('attempts.txt', kind + ' ' + answer + '\\n');",
        "if (kind === 'test' && answer !== 42) {",
        "  const message = 'EXPECT_42_' + require('node:crypto').randomUUID();",
        "  fs.writeFileSync('failure.txt', message);",
        "  require('node:assert/strict').equal(answer, 42, message);",
        '}'
      ].join('\n')
    );
    const writes = [];
    function job(rounds, session, upsertSession, review) {
      const run = orchestrate(browser, rounds, {
        workspace,
        session,
        upsertSession,
        ai: { requireApprovalForSensitive: Boolean(review), harnessLearningEnabled: false },
        onPresenceChange({ pendingApproval }) {
          if (!pendingApproval) return;
          if (pendingApproval.patchText) review(pendingApproval.patchText);
          run.orchestrator.resolveApproval(pendingApproval.id, true);
        }
      });
      run.orchestrator.store.finishFileSnapshot = (_snapshot, change) => {
        writes.push(path.basename(change.filePath));
        return { ...change, id: 'edit-' + writes.length };
      };
      return run;
    }
    async function disconnect(rounds, prompt = task) {
      const stop = () => {
        throw new Error('interrupted model');
      };
      const result = await job([...rounds, stop, stop]).run('safe_code', prompt);
      assert.ok(result.checkpoint, last(result).content);
      return copy(result);
    }
    async function resume(snapshot, rounds, review) {
      const next = job([...rounds, ...finish], copy(snapshot), undefined, review);
      return next.orchestrator.resumeTask(snapshot.id, snapshot.checkpoint.assistantMessageId);
    }
    return { file, read, writes, config, job, disconnect, resume };
  }

  test('17. resume preserves an all-skipped result without reusing it as a pass or relaunching it', async ({
    browser
  }) => {
    const run = fixture(browser);
    fs.writeFileSync(run.file('package.json'), run.config('node --test sample.cjs'));
    fs.writeFileSync(
      run.file('sample.cjs'),
      [
        "const test = require('node:test');",
        "require('node:fs').appendFileSync('attempts.txt', 'suite\\n');",
        "test.skip('disabled', () => require('node:assert/strict').fail());"
      ].join('\n')
    );
    const saved = await run.disconnect([verify('test')], '请运行 npm test。');
    const [receipt] = saved.checkpoint.project.receipts;
    assert.equal(receipt.exitCode, 0);
    assert.equal(receipt.status, 'failed');
    assert.equal(receipt.tests.skipped, 1);
    assert.equal(receipt.tests.passed, 0);
    assert.deepEqual(saved.terminalLogs[0].tests, receipt.tests);
    assert.equal(run.read('attempts.txt'), 'suite\n');
    const result = await run.resume(saved, [custom('npm run test')]);
    assert.equal(run.read('attempts.txt'), 'suite\n');
    const reply = last(result);
    assert.notEqual(reply.runStatus, 'completed', reply.content);
    assert.doesNotMatch(reply.content, /已经全部通过/);
    const [row] = reply.projectChecks;
    assert.equal(row.status, 'failed');
    assert.deepEqual(row.tests, receipt.tests);
    assert.ok(result.checkpoint);
    assert.equal(result.terminalLogs.length, 1);
  });

  test('17. a cancelled runner exiting nonzero cannot license a source rewrite on resume', async ({
    browser
  }) => {
    const run = fixture(browser);
    fs.writeFileSync(run.file('package.json'), run.config('node --test sample.cjs'));
    fs.writeFileSync(
      run.file('sample.cjs'),
      [
        "require('node:fs').appendFileSync('attempts.txt', require('./answer.cjs') + '\\n');",
        "require('node:test')('cancelled', () => new Promise(() => {}));"
      ].join('\n')
    );
    const saved = await run.disconnect([patch(41), verify('test')]);
    const [receipt] = saved.checkpoint.project.receipts;
    assert.equal(receipt.exitCode, 1);
    const result = await run.resume(saved, [readSource, edit(41, 42), verify('test')]);
    assert.deepEqual(run.writes, ['answer.cjs']);
    assert.equal(receipt.tests.cancelled, 1);
    assert.equal(receipt.tests.failed, 0);
    assert.equal(run.read('answer.cjs'), source(41) + '\n');
    assert.equal(run.read('attempts.txt'), '41\n');
    assert.notEqual(last(result).runStatus, 'completed');
    assert.ok(result.checkpoint);
  });

  test('17. a hidden failure with exit zero can be repaired on resume and must earn a fresh pass', async ({
    browser
  }) => {
    const run = fixture(browser);
    fs.writeFileSync(run.file('package.json'), run.config('node wrapper.cjs sample.cjs'));
    // Spawn the real runner but intentionally do not relay its exit code.
    fs.writeFileSync(
      run.file('wrapper.cjs'),
      [
        "const { spawnSync } = require('node:child_process');",
        "spawnSync(process.execPath, ['--test', '--test-reporter=tap', process.argv[2]], { stdio: 'inherit' });"
      ].join('\n')
    );
    fs.writeFileSync(
      run.file('sample.cjs'),
      [
        "require('node:test')('answer', () => {",
        "  const answer = require('./answer.cjs');",
        "  require('node:fs').appendFileSync('attempts.txt', answer + '\\n');",
        "  require('node:assert/strict').equal(answer, 42, 'answer must equal 42');",
        '});'
      ].join('\n')
    );
    const saved = await run.disconnect([patch(41), verify('test')]);
    const [receipt] = saved.checkpoint.project.receipts;
    assert.equal(receipt.exitCode, 0);
    assert.equal(receipt.status, 'failed');
    assert.equal(receipt.tests.failed, 1);
    assert.equal(run.read('attempts.txt'), '41\n');
    let diagnostics;
    const result = await run.resume(saved, [
      (messages) => {
        diagnostics = JSON.stringify(messages);
        return readSource;
      },
      edit(41, 42),
      verify('test')
    ]);
    assert.match(diagnostics, /answer must equal 42/);
    assert.equal(run.read('attempts.txt'), '41\n42\n');
    assert.deepEqual(run.writes, ['answer.cjs', 'answer.cjs']);
    assert.equal(run.read('answer.cjs'), source(42) + '\n');
    const reply = last(result);
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.equal(reply.projectChecks.length, 1);
    const [row] = reply.projectChecks;
    assert.equal(row.status, 'passed');
    assert.equal(row.exitCode, 0);
    assert.equal(row.tests.passed, 1);
    assert.equal(row.tests.failed, 0);
    assert.equal(result.checkpoint, undefined);
  });

  test('17. a resumed verification batch runs only the check without a receipt', async ({ browser }) => {
    const run = fixture(browser);
    fs.writeFileSync(run.file('answer.cjs'), source(42) + '\n');
    let saved;
    const batch = verify('build', 'test');
    const original = run.job([batch, ...finish], undefined, (session, durable) => {
      if (!durable || saved) return;
      const receipts = session.checkpoint?.project?.receipts;
      if (receipts?.some((row) => row.kind === 'build' && row.status === 'passed')) {
        saved = copy(session);
        throw new Error('Interrupted after the first durable result');
      }
    });
    await original.run('safe_code', '运行 npm run build，然后运行 npm test。');
    assert.ok(saved);
    assert.equal(run.read('attempts.txt'), 'build 42\n');
    const result = await run.resume(saved, [batch]);
    assert.equal(run.read('attempts.txt'), 'build 42\ntest 42\n');
    assert.equal(last(result).runStatus, 'completed', last(result).content);
    assert.equal(last(result).projectChecks.length, 2);
    assert.ok(last(result).projectChecks.every((row) => row.status === 'passed'));
    assert.equal(result.checkpoint, undefined);
  });

  for (const [route, original, retry] of [
    ['standard to custom', verify('test'), custom('npm run test')],
    ['custom to standard', custom('npm run test'), verify('test')]
  ]) {
    test(
      '17. a started check without an exit receipt stays unresolved across ' + route,
      async ({ browser }) => {
        const run = fixture(browser);
        fs.writeFileSync(run.file('answer.cjs'), source(42) + '\n');
        let saved;
        const agent = run.job([original, ...finish], undefined, (session, durable) => {
          // Only the pending checkpoint survives. The actual command still writes
          // its evidence to disk, as it could after the application disappeared.
          if (durable && session.checkpoint?.project?.receipts.some((row) => row.status === 'pending')) {
            saved = copy(session);
          }
        });
        await agent.run('safe_code', '请运行 npm test。');
        assert.ok(saved);
        assert.equal(run.read('attempts.txt'), 'test 42\n');
        const result = await run.resume(saved, [retry]);
        assert.equal(run.read('attempts.txt'), 'test 42\n');
        assert.ok(result.checkpoint);
        assert.notEqual(last(result).runStatus, 'completed');
        assert.ok(last(result).projectChecks.some((row) => row.status !== 'passed'));
      }
    );
  }

  for (const retry of [custom('npm   run-script  test'), tool('run_shell', { command: 'npm run test' })]) {
    test(
      '17. resuming through ' + retry[0][0] + ' cannot rerun an unchanged failed test',
      async ({ browser }) => {
        const run = fixture(browser);
        const saved = await run.disconnect([patch(41), verify('test')]);
        const result = await run.resume(saved, [retry]);
        assert.equal(run.read('attempts.txt'), 'test 41\n');
        assert.ok(result.checkpoint);
        assert.notEqual(last(result).runStatus, 'completed');
      }
    );
  }

  for (const repair of [edit(41, 42), patch(42, 41)]) {
    test(
      '17. a resumed ' +
        repair[0][0] +
        ' repair sees the original failure and verifies the changed source once',
      async ({ browser }) => {
        const run = fixture(browser);
        const saved = await run.disconnect([patch(41), verify('test')]);
        const failure = run.read('failure.txt');
        assert.equal(run.read('attempts.txt'), 'test 41\n');
        assert.ok(saved.terminalLogs.some((log) => log.exitCode !== 0 && log.output.includes(failure)));
        let firstRequest;
        const result = await run.resume(saved, [
          (messages) => {
            firstRequest = JSON.stringify(messages);
            return readSource;
          },
          repair,
          verify('test')
        ]);
        assert.ok(
          firstRequest?.includes(failure),
          'the model should see the real failed assertion on resume'
        );
        assert.equal(run.read('attempts.txt'), 'test 41\ntest 42\n');
        assert.deepEqual(run.writes, ['answer.cjs', 'answer.cjs']);
        assert.equal(run.read('answer.cjs'), source(42) + '\n');
        assert.equal(last(result).runStatus, 'completed', last(result).content);
        assert.equal(last(result).projectChecks.length, 1);
        assert.equal(last(result).projectChecks[0].status, 'passed');
        assert.equal(result.checkpoint, undefined);
      }
    );
  }

  test('17. a successful check cannot license a new write to the same source', async ({ browser }) => {
    const run = fixture(browser);
    const saved = await run.disconnect([patch(42), verify('test')]);
    const result = await run.resume(saved, [readSource, edit(42, 43), verify('test')]);
    assert.deepEqual(run.writes, ['answer.cjs']);
    assert.equal(run.read('answer.cjs'), source(42) + '\n');
    assert.equal(run.read('attempts.txt'), 'test 42\n');
    assert.equal(last(result).toolCalls.find((entry) => entry.name === 'edit_file').status, 'error');
  });

  for (const reason of [
    'no read',
    'source changed',
    'test command changed',
    'test script changed',
    'unbound terminal log'
  ]) {
    test('17. a failed test cannot authorize a resumed repair with ' + reason, async ({ browser }) => {
      const run = fixture(browser);
      const saved = await run.disconnect([patch(41), verify('test')]);
      assert.equal(run.read('attempts.txt'), 'test 41\n');
      if (reason === 'source changed') fs.appendFileSync(run.file('answer.cjs'), '// user edit\n');
      if (reason === 'test command changed')
        fs.writeFileSync(run.file('package.json'), run.config('node run.cjs replacement'));
      if (reason === 'test script changed') fs.appendFileSync(run.file('run.cjs'), '// modified test\n');
      if (reason === 'unbound terminal log') saved.terminalLogs[0].toolId = 'unrelated';
      const before = run.read('answer.cjs');
      const result = await run.resume(
        saved,
        reason === 'no read' ? [patch(42, 41)] : [readSource, edit(41, 42)]
      );
      assert.deepEqual(run.writes, ['answer.cjs']);
      assert.equal(run.read('answer.cjs'), before);
      assert.equal(run.read('attempts.txt'), 'test 41\n');
      assert.notEqual(last(result).runStatus, 'completed');
    });
  }

  test('17. a source edit during resumed patch approval is preserved', async ({ browser }) => {
    const run = fixture(browser);
    const saved = await run.disconnect([patch(41), verify('test')]);
    let asked = 0;
    const result = await run.resume(saved, [readSource, patch(42, 41)], () => {
      asked++;
      fs.appendFileSync(run.file('answer.cjs'), '// written during approval\n');
    });
    assert.equal(asked, 1);
    assert.deepEqual(run.writes, ['answer.cjs']);
    assert.equal(run.read('answer.cjs'), source(41) + '\n// written during approval\n');
    assert.equal(run.read('attempts.txt'), 'test 41\n');
    assert.notEqual(last(result).runStatus, 'completed');
  });

  test('17. failure from a different project cannot license a source repair', async ({ browser }) => {
    const run = fixture(browser);
    const other = fixture(browser);
    const saved = await run.disconnect([patch(41)]);
    const unrelated = await other.disconnect([patch(41), verify('test')]);
    // Model a stale receipt merged into the wrong workspace while preserving
    // the real command, exit code and output of the unsuccessful run.
    saved.checkpoint.project.receipts = unrelated.checkpoint.project.receipts;
    saved.terminalLogs = unrelated.terminalLogs;
    const result = await run.resume(saved, [readSource, edit(41, 42)]);
    assert.deepEqual(run.writes, ['answer.cjs']);
    assert.equal(run.read('answer.cjs'), source(41) + '\n');
    assert.equal(other.read('attempts.txt'), 'test 41\n');
    assert.notEqual(last(result).runStatus, 'completed');
  });

  test('17. a resumed repair cannot make a failure disappear by editing its test entry point', async ({
    browser
  }) => {
    const run = fixture(browser);
    const saved = await run.disconnect([patch(41), verify('test')]);
    const script = run.read('run.cjs');
    const reply = last(
      await run.resume(saved, [
        tool('read_file', { path: 'run.cjs' }),
        tool('edit_file', { path: 'run.cjs', target: 'answer !== 42', replacement: 'false' }),
        verify('test')
      ])
    );
    assert.equal(run.read('run.cjs'), script);
    assert.equal(run.read('attempts.txt'), 'test 41\n');
    assert.notEqual(reply.runStatus, 'completed');
  });

  test('17. a lost or altered terminal log cannot prove success or silently launch another test', async ({
    browser
  }) => {
    const run = fixture(browser);
    const saved = await run.disconnect([patch(42), verify('test')]);
    saved.terminalLogs[0].output += 'unrelated output';
    const reply = last(await run.resume(saved, [verify('test')]));
    assert.equal(run.read('attempts.txt'), 'test 42\n');
    assert.notEqual(reply.runStatus, 'completed');
  });

  for (const invoke of [verify('test'), tool('run_shell', { command: 'npm test' })]) {
    test(
      '17. changed project script during ' + invoke[0][0] + ' approval never runs',
      async ({ browser }) => {
        const run = fixture(browser);
        let approvals = 0;
        const agent = orchestrate(browser, [invoke, ...finish], {
          workspace: path.dirname(run.file('answer.cjs')),
          ai: {
            requireApprovalForSensitive: true,
            harnessLearningEnabled: false,
            approvalPolicy: 'untrusted'
          },
          onPresenceChange({ pendingApproval }) {
            if (!pendingApproval) return;
            approvals++;
            fs.writeFileSync(run.file('package.json'), run.config('node run.cjs unapproved'));
            agent.orchestrator.resolveApproval(pendingApproval.id, true);
          }
        });
        const reply = last(await agent.run('safe_code', '请运行 npm test。'));
        assert.ok(approvals > 0);
        assert.equal(fs.existsSync(run.file('attempts.txt')), false);
        assert.notEqual(reply.runStatus, 'completed');
      }
    );
  }
};
