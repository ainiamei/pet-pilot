const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setImmediate: nextTick } = require('node:timers/promises');

module.exports = function registerQueuedSteering({
  test,
  scratch,
  orchestrate,
  DurableTasks,
  requestSteering,
  readSteeringReceipt
}) {
  test('18. a queued correction retires the real pending approval and runs only the new project check once', async ({
    browser
  }) => {
    const workspaceDir = fs.mkdtempSync(path.join(scratch, 'queued-revision-'));
    const file = (name) => path.join(workspaceDir, name);
    fs.writeFileSync(
      file('package.json'),
      JSON.stringify({
        name: 'queued-revision-fixture',
        scripts: { test: 'node record.cjs test', lint: 'node record.cjs lint' }
      })
    );
    fs.writeFileSync(
      file('record.cjs'),
      "require('node:fs').appendFileSync('attempts.txt', process.argv[2] + '\\n');"
    );
    const original = '请运行 npm test。';
    const correction = '不用运行 npm test，改为运行 npm run lint。';
    const command = (command) => [['run_shell', { command }]];
    const decisions = [];
    const runs = [];
    let receipt;
    const job = orchestrate(browser, [command('npm test'), command('npm run lint'), '静态检查已通过。'], {
      workspace: workspaceDir,
      ai: { approvalPolicy: 'untrusted', requireApprovalForSensitive: true, harnessLearningEnabled: false },
      onPresenceChange({ pendingApproval }) {
        if (!pendingApproval) return;
        if (!receipt) {
          const { session } = job;
          const reply = session.messages.at(-1);
          const { id, sessionId, version } = queue.getQueuedTurns(session.id).turns[0];
          receipt = queue.changeQueuedTurn({
            id,
            sessionId,
            version,
            action: 'steer',
            assistantMessageId: reply.id,
            executionId: reply.executionId
          });
        }
        decisions.push(job.orchestrator.resolveApproval(pendingApproval.id, true));
      }
    });
    const store = { getSessions: () => [job.session] };
    const { promise, resolve, reject } = Promise.withResolvers();
    const queue = new DurableTasks(file('queue.json'), {
      session: () => job.session,
      available: () => true,
      changed() {},
      stop: () => assert.fail('The running turn was stopped'),
      steer: (request) => requestSteering(store, [job.orchestrator], request),
      readSteering: (request) => readSteeringReceipt(store, request),
      execute(task) {
        runs.push(task.prompt);
        const turn = job.orchestrator.sendMessage({
          sessionId: task.sessionId,
          prompt: task.prompt,
          mode: task.mode,
          executionId: task.id
        });
        turn.then(resolve, reject);
        return turn;
      }
    });
    const watchdog = setTimeout(() => reject(new Error('The queue did not settle')), 20000);
    try {
      queue.start();
      for (const prompt of [original, correction]) {
        queue.enqueue({
          source: 'chat',
          sessionId: job.session.id,
          label: prompt,
          mode: 'safe_code',
          prompt,
          workspaceDir
        });
      }
      const result = await promise;
      await nextTick();
      await nextTick();
      assert.ok(receipt?.ok, JSON.stringify(receipt));
      assert.deepEqual(receipt.turns, []);
      assert.deepEqual(decisions, [false, true]);
      assert.deepEqual(runs, [original]);
      assert.equal(fs.readFileSync(file('attempts.txt'), 'utf8').trim(), 'lint');
      const reply = result.messages.at(-1);
      assert.equal(reply.runStatus, 'completed', reply.content);
      assert.deepEqual(
        reply.steeringNotes.map((note) => [note.text, Boolean(note.appliedAt)]),
        [[correction, true]]
      );
      assert.deepEqual(
        reply.projectChecks.map((check) => [check.label, check.status]),
        [['静态检查', 'passed']]
      );
      assert.equal(queue.list().find((row) => row.label === original)?.status, 'completed');
    } finally {
      clearTimeout(watchdog);
      queue.close();
    }
  });
};
