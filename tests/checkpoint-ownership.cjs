const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');

module.exports = function registerCheckpointOwnership({
  test,
  scratch,
  orchestrate,
  DurableTasks,
  SemanticBrowserEngine
}) {
  const prompts = { A: '登录后生成 original.txt', B: '创建 replacement.txt', C: '解释 DNS' };
  const write = (name) => [['write_file', { path: name, content: 'saved' }]];

  function fixture() {
    const workspace = fs.mkdtempSync(path.join(scratch, 'ownership-'));
    const file = (name) => path.join(workspace, name);
    const writes = [];
    const browser = new SemanticBrowserEngine();
    let loggedIn = false;
    let gate;
    let ready = 0;
    let legacy = 0;
    let queue;
    browser.getActiveTaskUrl = () =>
      loggedIn ? 'https://fixture.invalid/account' : 'https://fixture.invalid/login';
    browser.readAuthSurface = async () => {
      if (gate) await gate();
      return {
        url: browser.getActiveTaskUrl(),
        tabId: 'tab-1',
        profile: 'personal',
        password: !loggedIn,
        verification: false,
        challengeFrame: false,
        heading: loggedIn ? '工作台' : '登录'
      };
    };
    function resume(sessionId, assistantId, automatic = false) {
      return queue.resume(sessionId, assistantId, {
        automatic,
        legacy: () => {
          legacy++;
          void front.resumeTask(sessionId, assistantId);
          return true;
        }
      });
    }
    const base = {
      workspace,
      ai: { requireApprovalForSensitive: false, harnessLearningEnabled: false, autoMemoryEnabled: false }
    };
    const {
      session,
      orchestrator: front,
      run
    } = orchestrate(
      browser,
      [
        [['request_user_takeover', { surface: 'browser', reason: '请登录。' }]],
        [['read_file', { path: 'original.txt' }]],
        write('original.txt'),
        '已完成。'
      ],
      {
        ...base,
        dependencies: {
          onTakeoverReady: (sessionId, assistantId) => {
            ready++;
            return resume(sessionId, assistantId, true);
          }
        }
      }
    );
    const { orchestrator: other } = orchestrate(browser, [write('replacement.txt'), '已完成。'], {
      ...base,
      session
    });
    const { orchestrator: chat } = orchestrate(browser, ['C answered'], {
      ...base,
      session,
      dependencies: { readOnlyChatWorker: true }
    });
    for (const worker of [front, other]) {
      worker.store.finishFileSnapshot = (_snapshot, change) => {
        writes.push(path.basename(change.filePath));
        return { ...change, id: 'write-' + writes.length };
      };
    }
    const deps = {
      available: () => true,
      session: () => session,
      changed() {},
      stop() {
        assert.fail('unexpected running stop');
      },
      retireTakeover: (sessionId, messageId) => front.cancelTakeover(sessionId, messageId),
      execute(job) {
        const worker = job.label === 'A' ? front : job.label === 'B' ? other : chat;
        return job.resume
          ? worker.resumeTask(session.id, job.resume, job.id)
          : worker.sendMessage({
              sessionId: session.id,
              executionId: job.id,
              prompt: job.prompt,
              mode: job.mode
            });
      }
    };
    function restart() {
      queue?.close();
      queue = new DurableTasks(file('tasks.json'), deps);
      return queue;
    }
    const row = (job) => queue.list().find((item) => item.id === job.id);
    const add = (label) =>
      queue.enqueue({
        label,
        sessionId: session.id,
        prompt: prompts[label],
        mode: label === 'C' ? 'chat' : 'safe_code',
        source: 'chat',
        workspaceDir: workspace
      });
    async function until(condition) {
      for (let i = 0; i < 500; i++) {
        queue.drain();
        if (condition()) return;
        await wait(10);
      }
      assert.fail(JSON.stringify({ queue: queue.list(), last: session.messages.at(-1)?.content }));
    }
    async function waiting(followers = '') {
      const A = add('A');
      const B = followers.includes('B') && add('B');
      const C = followers.includes('C') && add('C');
      await until(() => row(A).status === 'waiting' && (!C || row(C).status === 'completed'));
      const id = session.checkpoint.assistantMessageId;
      assert.equal(row(A).checkpointMessageId, id);
      if (C) assert.equal(session.messages.at(-1).executionId, C.id);
      assert.equal(queue.canReopenCheckpoint(session.id, id), true);
      assert.equal(front.takeoverTimers.get(session.id).messageId, id);
      return { A, B, id };
    }
    const cancel = (job) =>
      queue.cancel(job.id, { sessionId: session.id, queueVersion: row(job).queueVersion });
    const change = (job, action) =>
      queue.changeQueuedTurn({ id: job.id, sessionId: session.id, version: row(job).queueVersion, action });
    function blocked(id) {
      assert.equal(resume(session.id, id, true), false);
      assert.equal(resume(session.id, id), false);
      assert.equal(queue.canReopenCheckpoint(session.id, id), false);
      assert.equal(legacy, 0);
      assert.equal(front.takeoverTimers.has(session.id), false);
      assert.equal(fs.existsSync(file('original.txt')), false);
    }
    return {
      queue: restart(),
      session,
      front,
      run,
      writes,
      file,
      row,
      until,
      waiting,
      cancel,
      change,
      blocked,
      restart,
      resume,
      login(callback) {
        loggedIn = true;
        gate = callback;
      },
      ready: () => ready,
      legacy: () => legacy
    };
  }

  test('18. cancelling takeover preserves history without a legacy resume after restart', async () => {
    const f = fixture();
    const { A, id } = await f.waiting();
    assert.equal(f.cancel(A), true);
    assert.equal(f.row(A).status, 'cancelled');
    assert.equal(f.row(A).checkpointMessageId, undefined);
    assert.equal(f.session.checkpoint.assistantMessageId, id);
    f.blocked(id);
    f.restart();
    f.blocked(id);
    assert.deepEqual(f.writes, []);
  });

  test('18. an in-flight login check cannot resurrect A after chat C and withdrawal of B', async () => {
    const f = fixture();
    const { A, B, id } = await f.waiting('BC');
    let release;
    f.login(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    await f.until(() => Boolean(release));
    assert.equal(f.cancel(A), true);
    assert.equal(f.change(B, 'cancel').ok, true);
    assert.equal(f.queue.ownsSession(f.session.id), false);
    release();
    await wait(30);
    assert.equal(f.ready(), 0);
    f.blocked(id);
    assert.deepEqual(f.writes, []);
  });

  test('18. after cancelling A, B needs confirmation to replace its checkpoint and writes only B', async () => {
    const f = fixture();
    const { A, B, id } = await f.waiting('BC');
    assert.equal(f.cancel(A), true);
    f.queue.drain();
    f.blocked(id);
    const [held] = f.queue.getQueuedTurns(f.session.id).turns;
    assert.equal(held.hold, 'predecessor');
    assert.equal(held.replacesCheckpoint, true);
    assert.deepEqual(f.writes, []);
    assert.equal(f.change(B, 'release').ok, true);
    await f.until(() => f.row(B).status === 'completed');
    f.blocked(id);
    assert.deepEqual(f.writes, ['replacement.txt']);
    assert.equal(fs.readFileSync(f.file('replacement.txt'), 'utf8'), 'saved');
  });

  test('18. verified takeover after chat C resumes the original execution exactly once', async () => {
    const f = fixture();
    const { A, id } = await f.waiting('C');
    assert.equal(f.resume('wrong-session', id), false);
    assert.equal(f.resume(f.session.id, f.session.messages.at(-1).id), false);
    const original = f.session.checkpoint.userMessageId;
    f.session.checkpoint.userMessageId = f.session.messages.at(-2).id;
    assert.equal(f.resume(f.session.id, id), false);
    f.session.checkpoint.userMessageId = original;
    f.login();
    await f.until(() => f.row(A).status === 'completed');
    assert.equal(f.ready(), 1);
    assert.equal(f.legacy(), 0);
    assert.equal(f.resume(f.session.id, id), false);
    assert.equal(f.session.messages.at(-1).executionId, A.id);
    assert.deepEqual(f.writes, ['original.txt']);
    assert.equal(fs.readFileSync(f.file('original.txt'), 'utf8'), 'saved');
  });

  test('18. a resumed job rechecks execution ownership at dispatch', async () => {
    const f = fixture();
    const { A, id } = await f.waiting();
    const reply = f.session.messages.at(-1);
    reply.executionId = 'orphan';
    assert.equal(f.resume(f.session.id, id), false);
    reply.executionId = A.id;
    assert.equal(f.resume(f.session.id, id), true);
    f.queue.drain();
    reply.executionId = 'replaced-after-dispatch';
    await f.until(() => f.row(A).status === 'failed');
    f.blocked(id);
    assert.deepEqual(f.writes, []);
  });

  test('18. unqueued legacy checkpoints can still resume explicitly', async () => {
    const f = fixture();
    await f.run('safe_code', prompts.A);
    const id = f.session.checkpoint.assistantMessageId;
    f.login();
    assert.equal(f.resume(f.session.id, id), true);
    await f.until(() => !f.front.isBusy());
    assert.equal(f.legacy(), 1);
    assert.deepEqual(f.writes, ['original.txt']);
  });

  test('18. approval includes the execution of the running assistant before publication', async ({
    browser
  }) => {
    const workspace = fs.mkdtempSync(path.join(scratch, 'approval-owner-'));
    const approvals = [];
    const { session, orchestrator } = orchestrate(
      browser,
      [[['apply_patch', { patch: '*** Begin Patch\n*** Add File: demo.txt\n+created\n*** End Patch' }]]],
      {
        workspace,
        ai: {
          requireApprovalForSensitive: true,
          approvalPolicy: 'on-request',
          sandboxMode: 'workspace-write',
          harnessLearningEnabled: false
        },
        onPresenceChange({ pendingApproval }) {
          if (!pendingApproval) return;
          approvals.push(pendingApproval.executionId);
          orchestrator.resolveApproval(pendingApproval.id, false);
        }
      }
    );
    await orchestrator.sendMessage({
      sessionId: session.id,
      prompt: '创建 demo.txt',
      mode: 'safe_code',
      executionId: 'job-A'
    });
    assert.deepEqual(approvals, ['job-A']);
    assert.equal(fs.existsSync(path.join(workspace, 'demo.txt')), false);
  });
};
