const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = function registerProjectRevisionTurns({ test, scratch, orchestrate, LiveCommands }) {
  const last = (session) => session.messages.at(-1);
  const shell = (command) => ['run_shell', { command }];
  const verify = (...checks) => ['verify_project', { action: 'verify', checks }];
  const correction = '不用运行 npm test，改为运行 npm run lint。';
  const prompt = '运行 npm test。';
  const steer = (job, text = correction) =>
    job.orchestrator.steerActiveRun(job.session.id, text, last(job.session).id);

  function fixture(browser, rounds, options = {}) {
    const workspace = fs.mkdtempSync(path.join(scratch, 'project-revision-'));
    fs.writeFileSync(
      path.join(workspace, 'check.cjs'),
      [
        "const log = text => require('node:fs').appendFileSync('checks.txt', text + '\\n');",
        'const check = process.argv[2];',
        'if (check === ' + JSON.stringify(options.slow ?? null) + ') {',
        ...(options.resistStop ? ["  process.on('SIGTERM', () => {});"] : []),
        "  log(check + ':start');",
        "  console.log('CHECK_READY');",
        "  setTimeout(() => log(check + ':end'), 1200);",
        '} else log(check);'
      ].join('\n')
    );
    fs.writeFileSync(
      path.join(workspace, 'package.json'),
      JSON.stringify({
        name: 'revision-fixture',
        scripts: {
          test: 'node check.cjs test',
          lint: 'node check.cjs lint',
          build: 'node check.cjs build',
          typecheck: 'node check.cjs typecheck'
        }
      })
    );
    const log = path.join(workspace, 'checks.txt');
    return {
      ...orchestrate(browser, rounds, {
        workspace,
        ai: { harnessLearningEnabled: false, requireApprovalForSensitive: false, ...options.ai },
        onPresenceChange: options.phase,
        dependencies: {
          onSessionUpdate: (session) => options.update?.(last(session)),
          liveCommands: options.liveCommands
        }
      }),
      executed: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '')
    };
  }

  function liveRun(browser, rounds, note, slow = 'test', approve = false, stallMs = 0) {
    let accepted;
    const approvals = [];
    const liveCommands = new LiveCommands((event) => {
      if (!accepted && event.output.includes('CHECK_READY')) {
        accepted = steer(run, note);
        // Hold the Electron main thread past both the fixture's delayed
        // write and the original two-second pipe deadline.
        if (stallMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stallMs);
      }
    });
    const run = fixture(browser, rounds, {
      slow,
      resistStop: stallMs > 0,
      liveCommands,
      ai: { approvalPolicy: approve ? 'untrusted' : 'never', requireApprovalForSensitive: approve },
      phase({ pendingApproval }) {
        if (!pendingApproval) return;
        approvals.push(pendingApproval.id);
        run.orchestrator.resolveApproval(pendingApproval.id, true);
      }
    });
    return {
      ...run,
      approvals,
      async start(request = prompt) {
        const result = await run.run('safe_code', request);
        assert.ok(accepted?.ok, JSON.stringify(last(result).toolCalls));
        return result;
      }
    };
  }

  function assertInterrupted(result, command, withdrawn = true) {
    const logs = result.terminalLogs.filter((log) => log.command === command);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].exitCode, 130);
    assert.equal(logs[0].aborted, true);
    assert.equal(logs[0].withdrawn === true, withdrawn);
    assert.match(logs[0].output, /CHECK_READY/);
  }

  for (const batch of [false, true]) {
    const tool = batch ? verify('build', 'test', 'lint') : shell('npm test');
    const replacement = batch ? verify('build', 'lint') : verify('build');
    test(
      '18. live ' + tool[0] + ' replacement cancels the worker before separately approving the new check',
      async ({ browser }) => {
        let approvalsBeforeReplacement;
        const run = liveRun(
          browser,
          [
            [tool, shell('npm run typecheck')],
            [shell('npm run test')],
            ...(batch ? [[shell('npm run build')]] : []),
            () => {
              approvalsBeforeReplacement = run.approvals.length;
              return [replacement];
            },
            '已执行新的检查。'
          ],
          batch ? correction : '改跑 npm run build。',
          'test',
          true
        );
        const result = await run.start(batch ? '运行 npm run build，再运行 npm test。' : prompt);
        const reply = last(result);
        assert.equal(run.executed(), batch ? 'build\ntest:start\nlint\n' : 'test:start\nbuild\n');
        assertInterrupted(result, 'npm test');
        assert.equal(approvalsBeforeReplacement, batch ? 2 : 1);
        assert.equal(run.approvals.length, approvalsBeforeReplacement + 1);
        assert.equal(new Set(run.approvals).size, run.approvals.length);
        assert.deepEqual(
          reply.projectChecks.map((row) => [row.label, row.status]),
          batch
            ? [
                ['项目构建', 'passed'],
                ['静态检查', 'passed']
              ]
            : [['项目构建', 'passed']]
        );
        assert.equal(reply.runStatus, 'completed', reply.content);
      }
    );
  }

  if (process.platform !== 'win32') {
    test('18. stalled withdrawal prevents a late write and runs the separately approved replacement once', async ({
      browser
    }) => {
      const run = liveRun(
        browser,
        [
          [verify('build', 'test', 'lint')],
          [shell('npm test')],
          [verify('build', 'lint')],
          '已完成新的检查。'
        ],
        correction,
        'test',
        true,
        2250
      );
      const result = await run.start('运行 npm run build，再运行 npm test。');
      assert.equal(run.executed(), 'build\ntest:start\nlint\n');
      assertInterrupted(result, 'npm test');
      assert.equal(result.terminalLogs.find((log) => log.command === 'npm test').stopConfirmed, true);
      assert.equal(run.approvals.length, 3);
      assert.equal(new Set(run.approvals).size, 3);
      assert.equal(last(result).runStatus, 'completed', last(result).content);
    });
  }

  test('18. live withdrawal of another check and a question about stopping leave this worker running', async ({
    browser
  }) => {
    const run = liveRun(
      browser,
      [[shell('npm test')], '测试已通过。'],
      '停止类型检查。如果停止测试，会发生什么？'
    );
    const result = await run.start();
    assert.equal(run.executed(), 'test:start\ntest:end\n');
    assert.equal(result.terminalLogs.length, 1);
    assert.equal(result.terminalLogs[0].exitCode, 0);
    assert.equal(last(result).runStatus, 'completed', last(result).content);
  });

  for (const [command, note] of [
    ['npm test', '取消测试'],
    ['npm t', '不要跑测试了。']
  ]) {
    test(
      '18. live ' + command + ' cancellation is a final answer without a passing claim or a resume action',
      async ({ browser }) => {
        const run = liveRun(
          browser,
          [[shell(command)], [verify('test')], '所有测试已通过，退出码 0。'],
          note
        );
        const result = await run.start();
        const reply = last(result);
        assert.equal(run.executed(), 'test:start\n');
        assertInterrupted(result, command);
        assert.equal(reply.runStatus, 'answered', reply.content);
        assert.equal(reply.projectChecks, undefined);
        assert.match(reply.content, /停止|取消|撤回/);
        assert.doesNotMatch(reply.content, /测试通过|已通过|退出码\s*0/);
        assert.equal(result.checkpoint, undefined);
      }
    );
  }

  test('18. a withdrawn check followed by a read-only question preserves the explanation and blocks subsequent writes', async ({
    browser
  }) => {
    const run = liveRun(
      browser,
      [
        [shell('npm test')],
        [shell('npm run build'), ['write_file', { path: 'unexpected.txt', content: 'unexpected' }]],
        '测试已通过。类型检查通过分析代码确认类型是否匹配。'
      ],
      '停止检查，现在只读。请解释类型检查的用途。'
    );
    const result = await run.start();
    assert.equal(run.executed(), 'test:start\n');
    assertInterrupted(result, 'npm test');
    assert.equal(result.terminalLogs.length, 1);
    assert.equal(last(result).runStatus, 'answered', last(result).content);
    assert.match(last(result).content, /通过分析代码确认类型是否匹配/);
    assert.doesNotMatch(last(result).content, /测试已通过/);
    assert.equal(fs.existsSync(path.join(result.workspaceDir, 'unexpected.txt')), false);
    assert.equal(last(result).toolCalls.filter((call) => /限定只读/.test(call.result)).length, 2);
    assert.equal(result.checkpoint, undefined);
  });

  test('18. live typecheck withdrawal stops only that check and prevents a stale retry', async ({
    browser
  }) => {
    const run = liveRun(
      browser,
      [[verify('typecheck')], [shell('npm run typecheck')], '类型检查已取消。'],
      '停止类型检查。',
      'typecheck'
    );
    const result = await run.start('运行 npm run typecheck。');
    assert.equal(run.executed(), 'typecheck:start\n');
    assertInterrupted(result, 'npm run typecheck');
    assert.equal(last(result).projectChecks, undefined);
    assert.equal(last(result).runStatus, 'answered', last(result).content);
  });

  test('18. live stop instruction stops the entire turn and resuming cannot replay the worker', async ({
    browser
  }) => {
    const run = liveRun(browser, [[shell('npm test')], [verify('test')], '已完成。'], '停止');
    const result = await run.start();
    assert.equal(last(result).runStatus, 'stopped', last(result).content);
    assertInterrupted(result, 'npm test', false);
    assert.equal(last(result).steeringNotes[0].control, 'stop');
    const resumed = await restart(browser, result, [[verify('test')], '已完成。']);
    assert.equal(run.executed(), 'test:start\n');
    assert.notEqual(last(resumed).runStatus, 'completed');
    assertInterrupted(resumed, 'npm test', false);
  });

  async function restart(browser, saved, rounds) {
    const session = JSON.parse(JSON.stringify(saved));
    const next = orchestrate(browser, rounds, {
      session,
      ai: { approvalPolicy: 'never', requireApprovalForSensitive: false, harnessLearningEnabled: false }
    });
    return next.orchestrator.resumeTask(session.id, session.checkpoint.assistantMessageId);
  }

  test('18. live withdrawal survives a model disconnect and permits just the replacement after restart', async ({
    browser
  }) => {
    const disconnect = () => {
      throw new Error('interrupted model');
    };
    const run = liveRun(
      browser,
      [[verify('test')], disconnect, disconnect],
      '不要跑测试了，改跑 npm run lint。'
    );
    const interrupted = await run.start();
    assert.ok(interrupted.checkpoint?.steeringNotes?.[0]?.appliedAt);
    const resumed = await restart(browser, interrupted, [
      [shell('npm test')],
      [verify('lint')],
      '静态检查通过。'
    ]);
    assert.equal(run.executed(), 'test:start\nlint\n', JSON.stringify(last(resumed).toolCalls));
    assertInterrupted(resumed, 'npm test');
    assert.equal(last(resumed).runStatus, 'completed', last(resumed).content);
    assert.deepEqual(
      last(resumed).projectChecks.map((row) => [row.label, row.status]),
      [['静态检查', 'passed']]
    );
  });

  for (const old of [shell('npm test'), verify('test')]) {
    test(
      '18. revising ' +
        old[0] +
        ' at approval retires the stale command and requires separate approval for lint',
      async ({ browser }) => {
        const approvals = [];
        let accepted;
        const run = fixture(
          browser,
          [
            [old],
            [
              shell('npm run test'),
              verify('build', 'test'),
              ['verify_project', { action: 'verify', customCommand: 'npm run build && npm test' }]
            ],
            [verify('lint')],
            '已执行静态检查。'
          ],
          {
            ai: { approvalPolicy: 'untrusted', requireApprovalForSensitive: true },
            phase(state) {
              if (!state.pendingApproval) return;
              const { id } = state.pendingApproval;
              approvals.push(id);
              if (approvals.length === 1) accepted = steer(run);
              run.orchestrator.resolveApproval(id, true);
            }
          }
        );
        const result = await run.run('safe_code', prompt);
        const reply = last(result);
        assert.ok(accepted?.ok);
        assert.equal(approvals.length, 2, JSON.stringify(reply.toolCalls));
        assert.notEqual(approvals[0], approvals[1]);
        assert.equal(run.executed(), 'lint\n');
        assert.deepEqual(
          result.terminalLogs.map((log) => log.command),
          ['npm run lint']
        );
        assert.deepEqual(
          reply.projectChecks.map((row) => [row.label, row.status]),
          [['静态检查', 'passed']]
        );
        assert.equal(reply.runStatus, 'completed', reply.content);
      }
    );
  }

  test('18. steering between two checks preserves the completed check and withdraws the rest before launch', async ({
    browser
  }) => {
    let sent = false;
    const run = fixture(browser, [[verify('build', 'test')], [verify('lint')], '构建和静态检查已通过。'], {
      update(message) {
        if (
          sent ||
          !message?.projectChecks?.some((row) => row.label === '项目构建' && row.status === 'passed')
        )
          return;
        sent = true;
        assert.ok(steer(run).ok);
      }
    });
    const result = await run.run('safe_code', '运行 npm run build，再运行 npm test。');
    const reply = last(result);
    assert.ok(sent);
    assert.equal(run.executed(), 'build\nlint\n');
    assert.deepEqual(
      reply.projectChecks.map((row) => row.label),
      ['项目构建', '静态检查']
    );
    assert.equal(reply.runStatus, 'completed', reply.content);
  });

  test('18. canceling the only pending check clears the row and a repeated shell call stays blocked', async ({
    browser
  }) => {
    const run = fixture(browser, [
      () => {
        assert.ok(steer(run, '取消测试。').ok);
        return '旧回答';
      },
      [shell('npm test')],
      '测试已取消。'
    ]);
    const result = await run.run('safe_code', prompt);
    const reply = last(result);
    assert.equal(run.executed(), '');
    assert.match(reply.toolCalls[0].result, /已撤回/);
    assert.equal(reply.projectChecks, undefined);
    assert.equal(reply.runStatus, 'answered', reply.content);
    assert.equal(result.checkpoint, undefined);
  });

  test('18. a resumed edit rejects the withdrawn suite even through a default verification batch', async ({
    browser
  }) => {
    const run = fixture(browser, [
      [['write_file', { path: 'answer.cjs', content: 'module.exports = 42;\n' }]],
      () => {
        assert.ok(steer(run).ok);
        return '旧检查';
      },
      () => {
        throw new Error('interrupted model');
      },
      [['read_file', { path: 'answer.cjs' }]],
      [verify()],
      [verify('lint')],
      '已更新并复验。'
    ]);
    const initial = await run.run('safe_code', '创建 answer.cjs，再运行 npm test。');
    assert.ok(initial.checkpoint?.steeringNotes?.[0]?.appliedAt);
    const result = await run.orchestrator.resumeTask(initial.id, initial.checkpoint.assistantMessageId);
    const reply = last(result);
    assert.equal(run.executed(), 'lint\n', JSON.stringify(reply.toolCalls));
    assert.deepEqual(
      reply.projectChecks.map((row) => row.label),
      ['静态检查']
    );
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.equal(result.checkpoint, undefined);
  });
};
