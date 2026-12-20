const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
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
        assert.ok(
          Number.isSafeInteger(log.firstOutputMs) &&
            log.firstOutputMs >= 0 &&
            log.firstOutputMs < log.durationMs
        );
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

  const revisedCommand = 'node fixed.cjs --limit=2';
  const revised = ['run_shell', { command: revisedCommand }];
  const revisedCustom = ['verify_project', { action: 'verify', customCommand: revisedCommand }];
  const correction = '不要运行 node worker.cjs，改为运行 ' + revisedCommand + '。';
  function steer(job, note) {
    return job.orchestrator.steerActiveRun(job.session.id, note, last(job.session).id);
  }

  function amended(browser, rounds, options = {}) {
    const dir = fs.mkdtempSync(path.join(scratch, 'revised-script-'));
    const file = path.join(dir, 'attempts.txt');
    for (const name of ['worker.cjs', 'fixed.cjs']) {
      fs.writeFileSync(
        path.join(dir, name),
        [
          "const target = require('node:path').basename(process.argv[1]);",
          "require('node:fs').appendFileSync('attempts.txt', [target, ...process.argv.slice(2)].join(' ') + '\\n');",
          "console.log('SCRIPT_RESULT',target);"
        ].join('\n')
      );
    }
    return {
      ...orchestrate(browser, rounds, {
        workspace: dir,
        ai: { approvalPolicy: 'never', requireApprovalForSensitive: false, harnessLearningEnabled: false },
        ...options
      }),
      file
    };
  }

  function restart(browser, session, rounds) {
    const restored = JSON.parse(JSON.stringify(session));
    const next = orchestrate(browser, rounds, {
      session: restored,
      ai: { approvalPolicy: 'never', requireApprovalForSensitive: false, harnessLearningEnabled: false }
    });
    return next.orchestrator.resumeTask(restored.id, restored.checkpoint.assistantMessageId);
  }

  for (const [before, after] of [
    [shell, revisedCustom],
    [custom, revised]
  ]) {
    test(
      '18. ' +
        before[0] +
        ' retires a pending script approval and requires its replacement to be approved separately',
      async ({ browser }) => {
        const approvals = [];
        let accepted;
        const job = amended(browser, [[before, shell], [shell, custom, after, revised], '已汇报。'], {
          ai: {
            approvalPolicy: 'untrusted',
            requireApprovalForSensitive: true,
            harnessLearningEnabled: false
          },
          onPresenceChange(state) {
            if (!state.pendingApproval) return;
            const { id } = state.pendingApproval;
            approvals.push(id);
            if (approvals.length === 1) accepted = steer(job, correction);
            job.orchestrator.resolveApproval(id, true);
          }
        });
        const result = await job.run('safe_code', request);
        assert.ok(accepted?.ok);
        assert.equal(approvals.length, 2, JSON.stringify(last(result).toolCalls));
        assert.notEqual(approvals[0], approvals[1]);
        assert.equal(fs.readFileSync(job.file, 'utf8'), 'fixed.cjs --limit=2\n');
        assert.deepEqual(
          result.terminalLogs.map((entry) => entry.command),
          [revisedCommand]
        );
        assert.equal(last(result).runStatus, 'completed', last(result).content);
      }
    );
  }

  for (const tool of [revised, revisedCustom]) {
    test(
      '18. ' + tool[0] + ' rejects a changed script file after approval was requested',
      async ({ browser }) => {
        let prompted = false;
        const job = amended(
          browser,
          [
            () => {
              steer(job, correction);
              return '旧回答';
            },
            [tool],
            '已完成。'
          ],
          {
            ai: {
              approvalPolicy: 'untrusted',
              requireApprovalForSensitive: true,
              harnessLearningEnabled: false
            },
            onPresenceChange(state) {
              if (!state.pendingApproval) return;
              prompted = true;
              fs.appendFileSync(
                path.join(job.session.workspaceDir, 'fixed.cjs'),
                '\nconsole.log("changed");'
              );
              job.orchestrator.resolveApproval(state.pendingApproval.id, true);
            }
          }
        );
        const result = await job.run('safe_code', request);
        assert.ok(prompted);
        assert.equal(last(result).runStatus, 'needs_verification');
        assert.ok(!fs.existsSync(job.file));
        assert.ok(!result.terminalLogs?.length);
      }
    );
  }

  test('18. a targeted withdrawal allows the replacement but cannot supersede a general read-only instruction', async ({
    browser
  }) => {
    for (const readOnly of [true, false]) {
      const job = amended(browser, [
        () => {
          if (readOnly) steer(job, '改为只读模式。');
          steer(job, '不要执行原命令，改为运行 ' + revisedCommand + '。');
          return [shell];
        },
        [shell, revised],
        '已完成。'
      ]);
      const result = await job.run('safe_code', request);
      if (readOnly) {
        assert.ok(!fs.existsSync(job.file));
        assert.equal(last(result).runStatus, 'needs_verification');
      } else {
        assert.equal(fs.readFileSync(job.file, 'utf8'), 'fixed.cjs --limit=2\n');
        assert.equal(last(result).runStatus, 'completed');
      }
    }
  });

  test('18. a changed argument survives a restart before and after the actual worker runs', async ({
    browser
  }) => {
    const updated = ['run_shell', { command: command + ' --limit=2' }];
    let accepted;
    const interrupt = () => {
      throw new Error('interrupted model');
    };
    const job = amended(browser, [
      () => {
        accepted = steer(job, '请改为运行 node worker.cjs --limit=2。');
        return [shell];
      },
      interrupt
    ]);
    const initial = await job.run('safe_code', request);
    assert.ok(accepted?.ok && last(initial).steeringNotes[0].appliedAt);
    assert.ok(!fs.existsSync(job.file));
    const interrupted = await restart(browser, initial, [[custom, updated], interrupt]);
    assert.ok(interrupted.checkpoint);
    assert.equal(fs.readFileSync(job.file, 'utf8'), 'worker.cjs --limit=2\n');
    const result = await restart(browser, interrupted, [[shell, updated], '已汇报。']);
    assert.equal(last(result).runStatus, 'completed', last(result).content);
    assert.equal(fs.readFileSync(job.file, 'utf8'), 'worker.cjs --limit=2\n');
    assert.equal(result.terminalLogs.length, 1);
  });

  test('18. an explicit cancellation blocks a new stale batch and survives a restart', async ({
    browser
  }) => {
    const job = amended(browser, [
      () => {
        steer(job, '不要再执行 node worker.cjs，只说明原因。');
        return [shell];
      },
      [shell, custom],
      '已执行，退出码 0。'
    ]);
    const initial = await job.run('safe_code', request);
    assert.ok(!fs.existsSync(job.file));
    assert.notEqual(last(initial).runStatus, 'completed');
    assert.doesNotMatch(last(initial).content, /已执行，退出码 0/);
    const result = await restart(browser, initial, [[custom, shell, revised], '已执行，退出码 0。']);
    assert.ok(!fs.existsSync(job.file));
    assert.notEqual(last(result).runStatus, 'completed');
    assert.match(last(result).content, /取消|撤回/);
  });

  test('18. steering an active script skips stale tools and never counts its output toward a replacement', async ({
    browser
  }) => {
    let accepted;
    const commands = new LiveCommands((event) => {
      // A new target alone doesn't retract an operation already underway.
      if (!accepted && event.output.includes('SCRIPT_RESULT'))
        accepted = steer(job, '改为运行 ' + revisedCommand + '。');
    });
    const job = amended(browser, [[shell, custom], [revisedCustom, shell], '新脚本已成功执行。'], {
      dependencies: { liveCommands: commands }
    });
    const initial = await job.run('safe_code', request);
    assert.ok(accepted?.ok);
    assert.equal(last(initial).toolCalls.length, 3);
    assert.equal(last(initial).runStatus, 'needs_verification', last(initial).content);
    assert.doesNotMatch(last(initial).content, /新脚本已成功执行/);
    assert.equal(initial.checkpoint.project.receipts[0].exitCode, 0);
    const result = await restart(browser, initial, [[revised, shell, custom], '已成功。']);
    assert.equal(last(result).runStatus, 'needs_verification');
    assert.equal(fs.readFileSync(job.file, 'utf8'), 'worker.cjs\n');
    assert.deepEqual(
      result.terminalLogs.map((entry) => entry.command),
      [command]
    );
  });

  test('18. explicitly cancelling a running script and naming a replacement never starts a second script', async ({
    browser
  }) => {
    let accepted;
    const liveCommands = new LiveCommands((event) => {
      if (!accepted && event.output.includes('SCRIPT_RESULT')) accepted = steer(job, correction);
    });
    const job = amended(browser, [[custom], [revised, shell], '已经替换成功。'], {
      dependencies: { liveCommands }
    });
    fs.appendFileSync(
      path.join(job.session.workspaceDir, 'worker.cjs'),
      "\nsetTimeout(()=>require('node:fs').appendFileSync('attempts.txt','late\\n'),1500);\n"
    );
    const result = await job.run('safe_code', request);
    assert.ok(accepted?.ok);
    assert.equal(result.terminalLogs.length, 1);
    assert.equal(result.terminalLogs[0].exitCode, 130);
    assert.equal(result.terminalLogs[0].withdrawn, true);
    assert.equal(result.terminalLogs[0].stopConfirmed, true);
    assert.equal(fs.readFileSync(job.file, 'utf8'), 'worker.cjs\n');
    assert.equal(last(result).runStatus, 'needs_verification');
    assert.doesNotMatch(last(result).content, /已经替换成功/);
  });

  test('18. live script withdrawal prevents the final write and blocks both old and different scripts', async ({
    browser
  }) => {
    // Use a real Python process where installed and a Node equivalent on Windows.
    const python =
      process.platform !== 'win32' && spawnSync('python3', ['--version'], { timeout: 2500 }).status === 0;
    const file = python ? 'worker.py' : 'worker.cjs';
    const original = python ? 'python3 worker.py' : command;
    const start = ['run_shell', { command: original }];
    let accepted;
    const liveCommands = new LiveCommands((event) => {
      if (!accepted && event.output.includes('SCRIPT_READY')) {
        accepted = steer(job, '不要再执行 ' + original + '，只说明原因。');
      }
    });
    const job = amended(browser, [[start], [start, revisedCustom], '撤销原脚本。'], {
      dependencies: { liveCommands }
    });
    fs.writeFileSync(
      path.join(job.session.workspaceDir, file),
      python
        ? [
            'import time',
            "with open('attempts.txt', 'a', encoding='utf-8') as log:",
            "    log.write('start\\n')",
            '    log.flush()',
            "    print('SCRIPT_READY', flush=True)",
            '    time.sleep(1.2)',
            "    log.write('end\\n')"
          ].join('\n')
        : [
            "const write = text => require('node:fs').appendFileSync('attempts.txt', text + '\\n');",
            "write('start');",
            "console.log('SCRIPT_READY');",
            "setTimeout(() => write('end'), 1200);"
          ].join('\n')
    );
    const result = await job.run('safe_code', '运行 ' + original + ' 并汇报执行结果。');
    assert.ok(accepted?.ok);
    assert.equal(fs.readFileSync(job.file, 'utf8'), 'start\n');
    assert.equal(result.terminalLogs.length, 1);
    assert.equal(result.terminalLogs[0].aborted, true);
    assert.equal(result.terminalLogs[0].withdrawn, true);
    assert.equal(result.terminalLogs[0].exitCode, 130);
    assert.notEqual(last(result).runStatus, 'completed');
  });

  test('18. live questions and formatting instructions let the original script finish exactly once', async ({
    browser
  }) => {
    let accepted;
    const run = fixture(browser, custom, script, (event, file) => {
      if (accepted || !event.output.includes('FIRST_READY')) return;
      accepted = ['如果我说停止脚本，会怎样？', '汇报格式改为表格，只列退出码。'].map((note) =>
        steer(run, note)
      );
      fs.writeFileSync(file('continue.txt'), 'ack');
    });
    const result = await run.run('safe_code', request);
    assert.ok(accepted?.every((receipt) => receipt.ok));
    assert.equal(fs.readFileSync(run.file('attempts.txt'), 'utf8'), '1');
    assert.equal(result.terminalLogs.length, 1);
    assert.equal(result.terminalLogs[0].exitCode, 0);
    assert.match(result.terminalLogs[0].output, /SECOND_FINISHED/);
    assert.equal(last(result).runStatus, 'completed', last(result).content);
  });

  test('18. a formatting note keeps the original target and its one real exit', async ({ browser }) => {
    const job = amended(browser, [
      () => {
        steer(job, '汇报格式改成表格，只列退出码。');
        return '旧回答';
      },
      [shell, custom],
      '已汇报。'
    ]);
    const result = await job.run('safe_code', request);
    assert.equal(last(result).runStatus, 'completed', last(result).content);
    assert.equal(fs.readFileSync(job.file, 'utf8'), 'worker.cjs\n');
  });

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
