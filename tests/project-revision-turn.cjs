const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = function registerProjectRevisionTurns({ test, scratch, orchestrate }) {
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
      "require('node:fs').appendFileSync('checks.txt', process.argv[2] + '\\n');"
    );
    fs.writeFileSync(
      path.join(workspace, 'package.json'),
      JSON.stringify({
        name: 'revision-fixture',
        scripts: { test: 'node check.cjs test', lint: 'node check.cjs lint', build: 'node check.cjs build' }
      })
    );
    const log = path.join(workspace, 'checks.txt');
    return {
      ...orchestrate(browser, rounds, {
        workspace,
        ai: { harnessLearningEnabled: false, requireApprovalForSensitive: false, ...options.ai },
        onPresenceChange: options.phase,
        dependencies: { onSessionUpdate: (session) => options.update?.(last(session)) }
      }),
      executed: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '')
    };
  }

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
