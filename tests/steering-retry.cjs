const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');

module.exports = function register({ test, scratch, orchestrate, DurableTasks }) {
  for (const addSecond of [false, true]) {
    test(
      '18. both automatic retries keep all prior corrections exactly once, second correction ' + addSecond,
      async ({ browser }) => {
        const workspace = fs.mkdtempSync(path.join(scratch, 'retry-notes-'));
        const first = '请保留原始计量单位';
        const second = '按日期倒序';
        const prompt = '说明如何核对表格';
        const seen = [];
        const steer = (note) => {
          const { session, orchestrator } = run;
          assert.equal(orchestrator.steerActiveRun(session.id, note, session.messages.at(-1).id).ok, true);
          return '过时的回答';
        };
        const fail = () => {
          throw new Error('fetch failed');
        };
        const run = orchestrate(
          browser,
          [
            () => steer(first),
            fail,
            ...(addSecond ? [() => steer(second)] : []),
            fail,
            '按要求核对。',
            '下一轮。'
          ],
          { workspace }
        );
        const { session, orchestrator } = run;
        const infer = orchestrator.modelRouter.streamChatWithTools;
        orchestrator.modelRouter.streamChatWithTools = (...args) => {
          seen.push(args[1].map(({ content }) => content).join('\n'));
          return infer(...args);
        };
        const executions = [];
        const queue = new DurableTasks(path.join(workspace, 'jobs.json'), {
          available: () => !orchestrator.isBusy(),
          session: () => session,
          changed() {},
          stop() {
            assert.fail('unexpected stop');
          },
          execute(job) {
            executions.push(job.id);
            return orchestrator.sendMessage({
              sessionId: session.id,
              executionId: job.id,
              mode: job.mode,
              prompt: job.prompt
            });
          }
        });
        try {
          const job = queue.enqueue({
            source: 'chat',
            mode: 'chat',
            sessionId: session.id,
            prompt,
            label: prompt,
            workspaceDir: workspace
          });
          for (let attempt = 0; attempt < 3; attempt++) {
            const next = queue.jobs.find((row) => row.id === job.id);
            assert.equal(next.status, 'queued');
            // Advance only this job's backoff, keeping the real scheduler and durable writes.
            if (attempt) {
              assert.ok(next.retryAt > Date.now());
              next.retryAt = 0;
            }
            queue.drain();
            for (let i = 0; i < 200 && queue.active.size; i++) await wait(10);
            assert.equal(queue.active.size, 0);
          }
          assert.equal(queue.list()[0].status, 'completed');
          assert.deepEqual(executions, [job.id, job.id, job.id]);
          const count = (text, part) => text.split(part).length - 1;
          const last = seen.at(-1);
          for (const body of seen.slice(1)) assert.equal(count(body, first), 1, body);
          assert.equal(count(last, second), Number(addSecond), last);
          assert.equal(count(last, prompt), 1, last);
          assert.ok(!last.includes('过时的回答'));
          assert.equal(session.messages.flatMap((m) => m.steeringNotes ?? []).length, 1 + Number(addSecond));
          await orchestrator.sendMessage({
            mode: 'chat',
            prompt: '继续解释',
            executionId: 'another-job',
            sessionId: session.id
          });
          const history = seen.at(-1);
          assert.equal(count(history, first), 1, history);
          assert.equal(count(history, second), Number(addSecond), history);
          assert.equal(count(history, prompt), 1, history);
          assert.ok(!history.includes('Mid-Turn Steering'), history);
        } finally {
          queue.close();
        }
      }
    );
  }
};
