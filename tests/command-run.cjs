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
