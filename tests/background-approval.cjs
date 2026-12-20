const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');

module.exports = function registerBackgroundApproval({ test, scratch, orchestrate, DurableTasks }) {
  const prompt = '请用 apply_patch 创建 demo.txt，内容为 hello。';
  const patch = '*** Begin Patch\n*** Add File: demo.txt\n+hello\n*** End Patch';
  const apply = ['apply_patch', { patch }];
  const write = (name) => ['write_file', { path: name, content: 'ok' }];

  function fixture(browser, batch, { approve = false, sandboxMode = 'workspace-write' } = {}) {
    const workspace = fs.mkdtempSync(path.join(scratch, 'background-approval-'));
    const target = path.join(workspace, 'demo.txt');
    const approvals = [];
    let calls = 0;
    const model = () => {
      if (++calls === 1) return batch;
      return approve ? '已写入。' : '未写入。';
    };
    const run = orchestrate(browser, [model, model, model], {
      workspace,
      ai: {
        requireApprovalForSensitive: true,
        approvalPolicy: 'on-request',
        sandboxMode,
        harnessLearningEnabled: false
      },
      onPresenceChange({ pendingApproval }) {
        if (!pendingApproval) return;
        approvals.push({ request: pendingApproval, exists: fs.existsSync(target) });
        // Reject any unexpected prompt immediately so a regression cannot stall the suite.
        run.orchestrator.resolveApproval(pendingApproval.id, approve);
      }
    });
    return { ...run, target, workspace, approvals, calls: () => calls };
  }

  async function expectStopped(run) {
    const started = performance.now();
    const result = await run.run('background', prompt);
    assert.ok(performance.now() - started < 5000, 'Background approval must not wait for a timeout');
    const reply = result.messages.at(-1);
    assert.equal(reply.runStatus, 'needs_verification');
    assert.equal(reply.requiresForegroundApproval, true);
    assert.match(reply.content, /前台审批.*代码与受控浏览器/);
    assert.equal(reply.toolCalls.at(-1).status, 'error');
    assert.equal(reply.toolCalls.at(-1).result, reply.content);
    assert.equal(run.calls(), 1);
    assert.deepEqual(run.approvals, []);
    assert.equal(run.orchestrator.pendingApprovals.size, 0);
    assert.equal(fs.existsSync(run.target), false);
    assert.equal(fs.existsSync(path.join(run.workspace, 'bypass.txt')), false);
    return result;
  }

  test('18. background patch review stops before any write or fallback call', async ({ browser }) => {
    const run = fixture(browser, [apply, write('bypass.txt')]);
    const result = await expectStopped(run);
    assert.equal(result.checkpoint, undefined);
    assert.equal(result.messages.at(-1).toolCalls.length, 1);
  });

  test('18. background file approval also stops after one model round', async ({ browser }) => {
    const run = fixture(browser, [write('demo.txt'), write('bypass.txt')], { sandboxMode: 'read-only' });
    const result = await expectStopped(run);
    assert.equal(result.checkpoint, undefined);
  });

  test('18. background approval preserves an earlier write and its checkpoint', async ({ browser }) => {
    const run = fixture(browser, [write('prior.txt'), apply, write('bypass.txt')]);
    const result = await expectStopped(run);
    assert.equal(fs.readFileSync(path.join(run.workspace, 'prior.txt'), 'utf8'), 'ok');
    assert.equal(result.checkpoint?.actionAttempted, true);
  });

  test('18. background approval keeps registered checks even before the first write', async ({ browser }) => {
    const checks = ['set_task_checks', { checks: [{ type: 'file_output', path: 'demo.txt' }] }];
    const run = fixture(browser, [checks, apply]);
    const result = await expectStopped(run);
    assert.equal(result.checkpoint?.actionAttempted, false);
    assert.equal(result.checkpoint?.checks[0].path, run.target);
  });

  for (const priorWrite of [false, true]) {
    test(`18. board reports blocked approval with prior write=${priorWrite}, even after a crash`, async ({
      browser
    }) => {
      const run = fixture(browser, priorWrite ? [write('prior.txt'), apply] : [apply]);
      const { session, orchestrator, workspace } = run;
      const deps = {
        available: () => true,
        session: () => session,
        changed() {},
        stop() {
          assert.fail('unexpected stop');
        },
        execute: (job) =>
          orchestrator.sendMessage({
            sessionId: job.sessionId,
            executionId: job.id,
            prompt: job.prompt,
            mode: job.mode
          })
      };
      const file = path.join(workspace, 'tasks.json');
      const queue = new DurableTasks(file, deps);
      queue.enqueue({ sessionId: session.id, source: 'chat', mode: 'background', prompt, label: prompt });
      queue.drain();
      const running = fs.readFileSync(file);
      assert.equal(queue.list()[0].status, 'running');
      for (let i = 0; i < 400 && queue.list()[0].status === 'running'; i++) await wait(10);
      const reply = session.messages.at(-1);
      const checkpoint = structuredClone(session.checkpoint);
      assert.equal(Boolean(checkpoint), priorWrite);
      function verifyBlocked(board) {
        const [row] = board.list();
        assert.equal(row.status, 'failed');
        assert.equal(row.detail, reply.content);
        assert.match(row.detail, /前台审批.*代码与受控浏览器/);
        assert.doesNotMatch(row.detail, /交付已保留/);
        assert.equal(board.resume(session.id, reply.id), false);
        assert.deepEqual(session.checkpoint, checkpoint);
        assert.equal(fs.existsSync(run.target), false);
        assert.equal(run.calls(), 1);
      }
      verifyBlocked(queue);
      if (priorWrite) {
        assert.throws(() => orchestrator.resumeTask(session.id, reply.id), /前台审批/);
        assert.equal(fs.readFileSync(path.join(workspace, 'prior.txt'), 'utf8'), 'ok');
      }
      queue.close();
      // Simulate a crash between persisting the chat result and updating the queue.
      fs.writeFileSync(file, running);
      const recovered = new DurableTasks(file, deps);
      recovered.drain();
      verifyBlocked(recovered);
      recovered.close();
    });
  }

  test('18. background dry run can still preview a patch without writing', async ({ browser }) => {
    const run = fixture(browser, [['apply_patch', { patch, dryRun: true }]]);
    const reply = (await run.run('background', prompt)).messages.at(-1);
    assert.equal(reply.toolCalls[0].status, 'done');
    assert.match(reply.toolCalls[0].result, /补丁预检通过/);
    assert.deepEqual(run.approvals, []);
    assert.equal(fs.existsSync(run.target), false);
  });

  for (const remote of [false, true]) {
    for (const approve of [true, false]) {
      test(`18. ${remote ? 'remote' : 'foreground'} patch review honors ${approve ? 'approval' : 'denial'}`, async ({
        browser
      }) => {
        const run = fixture(browser, [apply], { approve });
        await run.orchestrator.sendMessage({ sessionId: run.session.id, prompt, mode: 'safe_code', remote });
        assert.equal(run.approvals.length, 1);
        const [{ request, exists }] = run.approvals;
        assert.equal(request.toolName, 'apply_patch');
        assert.equal(request.patchText, patch);
        assert.equal(exists, false);
        assert.equal(fs.existsSync(run.target), approve);
        if (approve) assert.equal(fs.readFileSync(run.target, 'utf8').trim(), 'hello');
      });
    }
  }
};
