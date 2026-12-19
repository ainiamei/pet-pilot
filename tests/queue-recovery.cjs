const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');

module.exports = function registerQueueRecovery({ test, scratch, orchestrate, DurableTasks }) {
  test('18. a queued read-only question with a file mention cannot replace the original task', async ({
    browser
  }) => {
    const workspace = fs.mkdtempSync(path.join(scratch, 'queue-read-'));
    fs.writeFileSync(path.join(workspace, 'source.txt'), '冬至');
    const original = { assistantMessageId: 'older', userMessageId: 'request', actionAttempted: true };
    let offered, context;
    const run = orchestrate(
      browser,
      [
        (messages, tools) => {
          offered = tools.length;
          context = JSON.stringify(messages);
          return '文件记录了冬至。';
        }
      ],
      { workspace, dependencies: { readOnlyChatWorker: true } }
    );
    run.session.checkpoint = structuredClone(original);
    const result = await run.run('chat', '解释 @file:source.txt 的内容');
    assert.equal(offered, 0);
    assert.match(context, /冬至/);
    assert.deepEqual(result.checkpoint, original);
    assert.equal(result.messages.at(-1).runStatus, 'answered');
  });

  test('18. the real queue holds dependent writes across restart until both source files verify', async ({
    browser
  }) => {
    const workspace = fs.mkdtempSync(path.join(scratch, 'queue-run-'));
    const queueFile = path.join(workspace, 'tasks.json');
    const file = (name) => path.join(workspace, name);
    const write = (name, text) => [['write_file', { path: name, content: text }]];
    const calls = [];
    const run = orchestrate(
      browser,
      [
        write('first.txt', 'one'),
        '两个文件都已交付。',
        [['read_file', { path: 'second.txt' }]],
        write('second.txt', 'two'),
        '已补交。',
        write('delivery.txt', 'delivered'),
        '已交付。'
      ],
      { workspace, ai: { requireApprovalForSensitive: false, harnessLearningEnabled: false } }
    );
    const { session, orchestrator } = run;
    const deps = {
      available: () => !orchestrator.isBusy(),
      session: () => session,
      stop() {
        assert.fail('unexpected stop');
      },
      changed() {},
      execute(job) {
        calls.push([job.id, Boolean(job.resume)]);
        return job.resume
          ? orchestrator.resumeTask(session.id, job.resume)
          : orchestrator.sendMessage({
              sessionId: session.id,
              executionId: job.id,
              prompt: job.prompt,
              mode: job.mode
            });
      }
    };
    let queue = new DurableTasks(queueFile, deps);
    function add(prompt) {
      return queue.enqueue({
        sessionId: session.id,
        source: 'chat',
        mode: 'safe_code',
        prompt,
        label: prompt,
        workspaceDir: workspace
      });
    }
    async function until(job, status) {
      for (let i = 0; i < 400; i++) {
        queue.drain();
        if (queue.list().find((row) => row.id === job.id).status === status) return;
        await wait(10);
      }
      assert.fail(JSON.stringify({ queue: queue.list(), reply: session.messages.at(-1)?.content }));
    }
    const first = add('请生成 first.txt 和 second.txt。');
    const next = add('创建 delivery.txt。');
    await until(first, 'waiting');
    assert.equal(session.messages.at(-1).runStatus, 'partially_completed');
    const previous = fs.statSync(file('first.txt'), { bigint: true }).mtimeNs;
    const checkpoint = session.checkpoint.assistantMessageId;
    queue.close();
    queue = new DurableTasks(queueFile, deps);
    queue.drain();
    await wait(25);
    assert.equal(queue.getQueuedTurns(session.id).turns[0].hold, 'predecessor');
    assert.equal(fs.existsSync(file('delivery.txt')), false);
    assert.equal(queue.resume(session.id, checkpoint), true);
    await until(first, 'completed');
    await until(next, 'completed');
    assert.deepEqual(calls, [
      [first.id, false],
      [first.id, true],
      [next.id, false]
    ]);
    assert.equal(fs.statSync(file('first.txt'), { bigint: true }).mtimeNs, previous);
    assert.equal(fs.readFileSync(file('second.txt'), 'utf8'), 'two');
    assert.equal(fs.readFileSync(file('delivery.txt'), 'utf8'), 'delivered');
    assert.equal(session.checkpoint, undefined);
    queue.close();
  });
};
