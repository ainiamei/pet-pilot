const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = function registerCommandRuns({ test, scratch, orchestrate, LiveCommands }) {
  const last = (session) => session.messages.at(-1);

  function fixture(browser, tool, script, observe, requiresApproval = false, onPresenceChange) {
    const dir = fs.mkdtempSync(path.join(scratch, 'command-run-'));
    const file = (name) => path.join(dir, name);
    fs.writeFileSync(file('worker.cjs'), script);
    const events = [];
    const commands = new LiveCommands((event) => {
      events.push(event);
      observe(event, file);
    });
    const rounds = [[tool], '已检查执行结果。', '处理结束。', '处理结束。'];
    const run = orchestrate(browser, rounds, {
      workspace: dir,
      ai: {
        approvalPolicy: requiresApproval ? 'untrusted' : 'never',
        requireApprovalForSensitive: requiresApproval,
        harnessLearningEnabled: false
      },
      onPresenceChange,
      dependencies: { liveCommands: commands }
    });
    return { ...run, events, commands, file };
  }

  // Progress, not an elapsed-time assertion, is the only way for the worker to succeed.
  const script = [
    "const fs = require('node:fs');",
    "fs.appendFileSync('attempts.txt', '1');",
    "console.log('FIRST_READY');",
    'const deadline = setTimeout(() => process.exit(74), 9000);',
    'const timer = setInterval(() => {',
    "  if (!fs.existsSync('continue.txt')) return;",
    '  clearTimeout(deadline); clearInterval(timer);',
    "  console.error('SECOND_FINISHED');",
    '}, 25);'
  ].join('\n');
  const command = 'node worker.cjs';
  for (const tool of [
    ['run_shell', { command }],
    ['verify_project', { action: 'verify', customCommand: command }]
  ]) {
    test(
      '18. ' + tool[0] + ' delivers live output before the real process may finish',
      async ({ browser }) => {
        let evidence;
        const run = fixture(browser, tool, script, (event, file) => {
          if (evidence || event.closed || !event.output.includes('FIRST_READY')) return;
          const message = last(run.session);
          evidence = {
            turn: message.runStatus,
            tool: message.toolCalls[event.toolIndex].status,
            snapshot: run.commands.read(run.session.id, message.id),
            logCount: run.session.terminalLogs.length
          };
          fs.writeFileSync(file('continue.txt'), 'ack');
        });
        const result = await run.run('safe_code', '请运行工作区的 node worker.cjs 并汇报执行结果。');
        const msg = last(result);
        assert.ok(evidence, JSON.stringify(msg.toolCalls));
        assert.equal(evidence.turn, 'running');
        assert.equal(evidence.tool, 'running');
        assert.equal(evidence.logCount, 0);
        const { snapshot } = evidence;
        assert.equal(snapshot.toolId, msg.toolCalls[0].id);
        assert.equal(snapshot.toolIndex, 0);
        assert.equal(snapshot.messageId, msg.id);
        assert.equal(snapshot.command, command);
        assert.ok(!snapshot.output.includes('SECOND_FINISHED'));
        assert.equal(fs.readFileSync(run.file('attempts.txt'), 'utf8'), '1');
        assert.equal(result.terminalLogs.length, 1);
        const [log] = result.terminalLogs;
        assert.equal(log.exitCode, 0);
        assert.equal(msg.runStatus, 'completed', msg.content);
        assert.match(msg.content, /退出码 0/);
        assert.equal(log.id, snapshot.commandId);
        assert.equal(log.messageId, msg.id);
        assert.equal(log.toolIndex, 0);
        assert.equal(log.toolId, snapshot.toolId);
        assert.match(log.output, /FIRST_READY/);
        assert.match(log.output, /SECOND_FINISHED/);
        assert.ok(run.events.at(-1).closed);
        assert.equal(run.commands.read(result.id, msg.id), null);
        assert.ok(!JSON.stringify(msg).includes('commandId'));
      }
    );
  }

  const shell = ['run_shell', { command }];
  const custom = ['verify_project', { action: 'verify', customCommand: command }];
  const request = '请运行工作区的 node worker.cjs 并汇报执行结果。';

  function counter(browser, rounds, exit = 0) {
    const dir = fs.mkdtempSync(path.join(scratch, 'single-script-'));
    const file = path.join(dir, 'attempts.txt');
    fs.writeFileSync(
      path.join(dir, 'worker.cjs'),
      [
        "require('node:fs').appendFileSync('attempts.txt', '1');",
        "console.log('WORKER_REPORT');",
        'process.exitCode = ' + exit + ';'
      ].join('\n')
    );
    const run = orchestrate(browser, rounds, {
      workspace: dir,
      ai: { approvalPolicy: 'never', requireApprovalForSensitive: false, harnessLearningEnabled: false }
    });
    return { ...run, dir, file };
  }

  test('18. wrong arguments and alternate dispatch paths cannot replace or repeat a script', async ({
    browser
  }) => {
    const run = counter(browser, [
      [
        ['run_shell', { command: command + ' --dry-run' }],
        ['verify_project', { customCommand: command + ' --wrong', action: 'verify' }],
        ['background_process', { action: 'start', command }],
        custom,
        shell
      ],
      '已经完成。'
    ]);
    const nested = path.join(run.dir, 'nested');
    fs.mkdirSync(nested);
    fs.copyFileSync(path.join(run.dir, 'worker.cjs'), path.join(nested, 'worker.cjs'));
    run.session.currentCwd = nested;
    const result = await run.run('safe_code', request);
    assert.equal(last(result).runStatus, 'completed', last(result).content);
    assert.deepEqual(
      last(result).toolCalls.map((row) => row.status),
      ['error', 'error', 'error', 'done', 'error']
    );
    assert.match(last(result).toolCalls[3].result, /WORKER_REPORT/);
    assert.equal(fs.readFileSync(run.file, 'utf8'), '1');
    assert.equal(fs.existsSync(path.join(nested, 'attempts.txt')), false);
    assert.equal(result.terminalLogs.length, 1);
  });

  for (const exit of [0, 7]) {
    test(
      '18. recovery reuses script exit ' + exit + ' across tools without executing again',
      async ({ browser }) => {
        const run = counter(
          browser,
          [
            [shell],
            () => {
              throw new Error('interrupted model');
            },
            (messages) => {
              assert.ok(
                messages.some(
                  (item) =>
                    item.role === 'tool' &&
                    item.content.includes('WORKER_REPORT') &&
                    item.content.includes('退出码 ' + exit)
                )
              );
              return [custom];
            },
            '已完成。'
          ],
          exit
        );
        const interrupted = await run.run('safe_code', request);
        assert.ok(interrupted.checkpoint);
        assert.equal(interrupted.checkpoint.project.receipts[0].exitCode, exit);
        const result = await run.orchestrator.resumeTask(
          interrupted.id,
          interrupted.checkpoint.assistantMessageId
        );
        const msg = last(result);
        assert.equal(msg.runStatus, exit ? 'needs_verification' : 'completed', msg.content);
        assert.equal(msg.projectChecks[0].exitCode, exit);
        assert.equal(msg.toolCalls[0].status, 'error');
        assert.equal(fs.readFileSync(run.file, 'utf8'), '1');
        assert.equal(result.terminalLogs.length, 1);
      }
    );
  }

  for (const tool of [shell, custom]) {
    test('18. ' + tool[0] + ' rechecks the working directory when approval returns', async ({ browser }) => {
      let approvals = 0;
      const run = fixture(
        browser,
        tool,
        "require('node:fs').writeFileSync('unwanted', 'ran');",
        () => {},
        true,
        (state) => {
          if (!state.pendingApproval) return;
          approvals++;
          run.session.currentCwd = run.file('other');
          run.orchestrator.resolveApproval(state.pendingApproval.id, true);
        }
      );
      fs.mkdirSync(run.file('other'));
      fs.copyFileSync(run.file('worker.cjs'), run.file('other/worker.cjs'));
      const result = await run.run('safe_code', request);
      assert.equal(approvals, 1);
      assert.equal(last(result).runStatus, 'needs_verification', last(result).content);
      assert.equal(result.terminalLogs?.length || 0, 0);
      assert.ok(!fs.existsSync(run.file('unwanted')));
      assert.ok(!fs.existsSync(run.file('other/unwanted')));
    });
  }

  test('18. approval controls the first frame and command summaries mask common credentials', async ({
    browser
  }) => {
    const fakeKey = 'sk-proj-' + 'W'.repeat(32);
    const request = 'node worker.cjs --token=' + fakeKey;
    let approval;
    const run = fixture(
      browser,
      ['verify_project', { action: 'verify', customCommand: request }],
      "console.log('confirmed',process.argv[2]?.length);",
      () => {},
      true,
      (state) => {
        if (!state.pendingApproval) return;
        approval = { frames: run.events.length, logs: run.session.terminalLogs.length };
        run.orchestrator.resolveApproval(state.pendingApproval.id, true);
      }
    );
    const result = await run.run('safe_code', '运行自定义验收。');
    assert.deepEqual(approval, { frames: 0, logs: 0 });
    const msg = last(result);
    const log = result.terminalLogs[0];
    assert.equal(log.exitCode, 0);
    assert.match(log.output, new RegExp('confirmed ' + ('--token=' + fakeKey).length));
    assert.ok(run.events.some((e) => e.command.includes('REDACTED')));
    for (const section of [msg.toolCalls, result.terminalLogs, run.events]) {
      assert.equal(JSON.stringify(section).includes(fakeKey), false);
    }
    assert.ok(run.events.at(-1).closed);
  });

  test('18. stopping from live output kills the real worker without accepting its printed claim', async ({
    browser
  }) => {
    const run = fixture(browser, ['run_shell', { command }], script, (event) => {
      if (!event.closed && event.output.includes('FIRST_READY')) {
        run.orchestrator.stopActiveRun('测试停止', event.sessionId);
      }
    });
    const result = await run.run('safe_code', '执行 node worker.cjs。');
    const msg = last(result);
    assert.equal(msg.runStatus, 'stopped');
    assert.equal(result.terminalLogs.length, 1);
    const [log] = result.terminalLogs;
    assert.ok(log.aborted);
    assert.equal(log.exitCode, 130);
    assert.ok(!log.output.includes('SECOND_FINISHED'));
    assert.equal(fs.readFileSync(run.file('attempts.txt'), 'utf8'), '1');
    assert.equal(run.commands.read(result.id, msg.id), null);
    assert.ok(run.events.at(-1).closed);
  });
};
