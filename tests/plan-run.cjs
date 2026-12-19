const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

module.exports = function registerPlanRuns({ test, scratch, orchestrate }) {
  const read = ['read_file', { path: 'source.txt' }];
  const write = ['write_file', { path: 'output.txt', content: 'premature' }];
  const plan = (title) => ['update_plan', { steps: [{ title, status: 'pending' }] }];

  function fixture(browser, rounds) {
    const workspace = fs.mkdtempSync(path.join(scratch, 'plan-run-'));
    const file = (name) => path.join(workspace, name);
    fs.writeFileSync(file('source.txt'), 'K-482');
    const job = orchestrate(browser, rounds, {
      workspace,
      ai: { harnessLearningEnabled: false, requireApprovalForSensitive: false, approvalPolicy: 'never' }
    });
    return { ...job, file };
  }

  function assertProposal(result, summary) {
    const reply = result.messages.at(-1);
    assert.equal(reply.runStatus, 'answered', reply.content);
    assert.ok(reply.content.includes(summary), reply.content);
    assert.equal(result.checkpoint, undefined);
    const approval = reply.quickActions?.find((item) => item.kind === 'approve_plan');
    assert.equal(approval?.targetMode, 'safe_code');
    assert.ok(approval.prompt.includes(summary));
    return approval.prompt;
  }

  test('18. plan reads the source, refuses a premature write and offers the pending work for approval', async ({
    browser
  }) => {
    const summary = '建议核对 K-482 后写入 output.txt，回读确认内容。';
    const job = fixture(browser, [[read], [write], [plan('创建 output.txt')], summary]);
    const goal = '请根据 source.txt 创建 output.txt，保留原件。';
    const result = await job.run('plan', goal);
    assert.equal(fs.readFileSync(job.file('source.txt'), 'utf8'), 'K-482');
    assert.equal(fs.existsSync(job.file('output.txt')), false);
    const calls = result.messages.at(-1).toolCalls;
    assert.deepEqual(
      calls.map(({ status }) => status),
      ['done', 'error', 'done']
    );
    assert.match(calls[0].result, /K-482/);
    assert.match(calls[1].result, /只读规划/);
    assert.equal(result.plan[0].status, 'pending');
    assert.ok(assertProposal(result, summary).includes(goal));
  });

  test('18. plan refuses to start workspace diagnostics or language servers before approval', async ({
    browser
  }) => {
    const summary = '建议批准后再运行诊断。';
    const job = fixture(browser, [
      [
        ['lsp_query', { action: 'definition', file: 'source.txt' }],
        ['code_diagnostics', { files: ['source.txt'] }]
      ],
      [read],
      summary
    ]);
    const result = await job.run('plan', '先拟定诊断 source.txt 的方案');
    const calls = result.messages.at(-1).toolCalls;
    assert.deepEqual(
      calls.map(({ status }) => status),
      ['error', 'error', 'done']
    );
    for (const call of calls.slice(0, 2)) assert.match(call.result, /只读规划/);
    assert.match(calls[2].result, /K-482/);
    assertProposal(result, summary);
  });

  test('18. /plan keeps a mid-turn correction in the approval without running the stale write', async ({
    browser
  }) => {
    const correction = '改为创建 revised.txt，保留原件。';
    const summary = '待批准后，在新文件中记录核验结果。';
    let accepted;
    let sawCorrection;
    const job = fixture(browser, [
      () => {
        accepted = job.orchestrator.steerActiveRun(
          job.session.id,
          correction,
          job.session.messages.at(-1).id
        );
        return [write];
      },
      (messages) => {
        sawCorrection = JSON.stringify(messages).includes(correction);
        return [plan('创建 revised.txt')];
      },
      summary
    ]);
    const result = await job.run('auto', '/plan 创建 output.txt');
    assert.ok(accepted?.ok && sawCorrection);
    assert.equal(fs.existsSync(job.file('output.txt')), false);
    assert.equal(fs.existsSync(job.file('revised.txt')), false);
    assert.deepEqual(
      result.messages.at(-1).toolCalls.map((call) => call.name),
      ['update_plan']
    );
    const prompt = assertProposal(result, summary);
    assert.ok(prompt.includes(correction));
    assert.doesNotMatch(prompt, /\/plan/);
  });

  test('18. plan treats /image as a proposal even when the direct image route would reject attachments', async ({
    browser
  }) => {
    const summary = '建议确认配色和构图后再绘图。';
    const job = fixture(browser, [summary]);
    // An attachment also prevents the image backend from starting if the fast path regresses.
    const result = await job.orchestrator.sendMessage({
      sessionId: job.session.id,
      prompt: '/image 一朵蓝色花',
      mode: 'plan',
      attachments: [job.file('source.txt')]
    });
    assert.equal(result.messages.at(-1).artifacts?.length ?? 0, 0);
    assert.match(assertProposal(result, summary), /一朵蓝色花/);
  });

  test('18. desktop plan runs local compaction and read tools without launching lifecycle hooks', async ({
    browser
  }) => {
    const events = ['PreToolUse', 'PostToolUse', 'PreCompact', 'Stop'];
    const summary = '建议先检查工作区的源文件。';
    const job = fixture(browser, [
      [read],
      [plan('核对' + '文'.repeat(56000))],
      [read],
      [plan('再次核对')],
      summary
    ]);
    fs.mkdirSync(job.file('.petpilot'));
    fs.writeFileSync(
      job.file('.petpilot/hooks.json'),
      JSON.stringify({
        hooks: events.map((event) => ({ event, command: 'echo ' + event }))
      })
    );
    const calls = [];
    const spawn = childProcess.spawn;
    const home = os.homedir;
    try {
      os.homedir = () => scratch;
      childProcess.spawn = (_cmd, _args, options) => {
        calls.push(options?.env?.PETPILOT_HOOK_EVENT);
        const child = new EventEmitter();
        queueMicrotask(() => child.emit('close', 0));
        return child;
      };
      const result = await job.run('plan', '调研 source.txt 后制定计划。');
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(calls, []);
      assert.ok(job.phases.some((step) => /已压缩/.test(step.statusText)));
      assert.ok(
        result.messages.at(-1).toolCalls.some((call) => call.name === 'read_file' && call.status === 'done')
      );
      assertProposal(result, summary);
    } finally {
      childProcess.spawn = spawn;
      os.homedir = home;
    }
  });
};
